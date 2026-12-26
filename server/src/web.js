'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { hashPassword, verifyPassword } = require('./store');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json' };
const SESSION_TTL = 7 * 24 * 3600 * 1000;

function createWebServer({ store, devices, config, cert }) {
  const sessions = new Map(); // token -> expires
  const loginFails = new Map(); // ip -> { n, until }

  const send = (res, code, body, headers = {}) => {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(code, {
      'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json' : 'text/plain',
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(data);
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });

  const cookieToken = (req) => {
    const m = (req.headers.cookie || '').match(/(?:^|;\s*)proxiable_sid=([a-f0-9]+)/);
    return m ? m[1] : null;
  };
  const authed = (req) => {
    const t = cookieToken(req);
    const exp = t && sessions.get(t);
    if (!exp) return false;
    if (exp < Date.now()) { sessions.delete(t); return false; }
    return true;
  };
  const clientIp = (req) => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  /** Host that phones should dial: configured public host, else the host the admin opened the panel with. */
  const publicHost = (req) => {
    if (store.settings.public_host) return store.settings.public_host;
    const h = String(req.headers.host || 'localhost');
    return h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  };

  const overview = (req) => {
    const host = publicHost(req);
    const list = store.devices.map((d) => devices.view(d, host));
    return {
      server: {
        public_host: host,
        public_host_configured: !!store.settings.public_host,
        tunnel_port: config.tunnelPublicPort,
        proxy_host: store.settings.proxy_host || host,
        pin: cert.pin,
        version: config.version,
        uptime: Math.round(process.uptime()),
      },
      devices: list,
    };
  };

  async function api(req, res, url) {
    const p = url.pathname;
    const method = req.method;

    if (p === '/api/login' && method === 'POST') {
      const ip = clientIp(req);
      const f = loginFails.get(ip);
      if (f && f.until > Date.now()) return send(res, 429, { error: 'too_many_attempts' });
      const body = await readBody(req);
      if (!verifyPassword(String(body.password || ''), store.settings.admin_hash)) {
        const n = (f ? f.n : 0) + 1;
        loginFails.set(ip, { n, until: n >= 5 ? Date.now() + 60000 * Math.min(n - 4, 15) : 0 });
        return send(res, 401, { error: 'invalid_password' });
      }
      loginFails.delete(ip);
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, Date.now() + SESSION_TTL);
      const secure = config.panelTls ? '; Secure' : '';
      return send(res, 200, { ok: true }, {
        'Set-Cookie': `proxiable_sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${secure}`,
      });
    }
    if (p === '/api/logout' && method === 'POST') {
      const t = cookieToken(req); if (t) sessions.delete(t);
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'proxiable_sid=; Path=/; Max-Age=0' });
    }

    if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
    // CSRF: state-changing requests must be JSON (cannot be sent cross-site without CORS preflight)
    if (method !== 'GET' && !String(req.headers['content-type'] || '').includes('application/json')) {
      return send(res, 415, { error: 'json_required' });
    }

    if (p === '/api/me' && method === 'GET') return send(res, 200, { ok: true });
    if (p === '/api/overview' && method === 'GET') return send(res, 200, overview(req));

    if (p === '/api/settings' && method === 'PATCH') {
      const b = await readBody(req);
      if (b.public_host !== undefined) store.settings.public_host = String(b.public_host).trim().slice(0, 255);
      if (b.proxy_host !== undefined) store.settings.proxy_host = String(b.proxy_host).trim().slice(0, 255);
      store.save();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/password' && method === 'POST') {
      const b = await readBody(req);
      if (!verifyPassword(String(b.old || ''), store.settings.admin_hash)) return send(res, 400, { error: 'invalid_password' });
      if (String(b.new || '').length < 6) return send(res, 400, { error: 'password_too_short' });
      store.settings.admin_hash = hashPassword(String(b.new));
      store.save();
      const current = cookieToken(req);
      for (const t of sessions.keys()) if (t !== current) sessions.delete(t);
      return send(res, 200, { ok: true });
    }

    if (p === '/api/devices' && method === 'POST') {
      const dev = devices.create(await readBody(req));
      return send(res, 200, devices.view(dev, publicHost(req)));
    }

    const m = p.match(/^\/api\/devices\/([a-z0-9]+)(?:\/([a-z-]+(?:\.svg)?))?$/);
    if (m) {
      const [, id, action] = m;
      const dev = store.device(id);
      if (!dev) return send(res, 404, { error: 'not_found' });
      if (!action && method === 'PATCH') {
        devices.update(id, await readBody(req));
        return send(res, 200, devices.view(dev, publicHost(req)));
      }
      if (!action && method === 'DELETE') { devices.remove(id); return send(res, 200, { ok: true }); }
      if (action === 'regenerate' && method === 'POST') {
        devices.regenerateKey(id);
        return send(res, 200, devices.view(dev, publicHost(req)));
      }
      if (action === 'reset-traffic' && method === 'POST') {
        dev.bytes_up = 0; dev.bytes_down = 0; store.save();
        return send(res, 200, { ok: true });
      }
      if (action === 'command' && method === 'POST') {
        const b = await readBody(req);
        if (b.cmd === 'disconnect') { devices.disconnect(id); return send(res, 200, { ok: true }); }
        if (!['reconnect', 'set_mode', 'refresh_status'].includes(b.cmd)) return send(res, 400, { error: 'bad_command' });
        const ok = devices.command(id, b);
        return send(res, ok ? 200 : 409, ok ? { ok: true } : { error: 'offline' });
      }
      if (action === 'qr.svg' && method === 'GET') {
        const svg = await QRCode.toString(devices.connectionCode(dev, publicHost(req)), {
          type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b0f14', light: '#ffffff' },
        });
        return send(res, 200, svg, { 'Content-Type': 'image/svg+xml' });
      }
    }
    return send(res, 404, { error: 'not_found' });
  }

  function serveStatic(req, res, url) {
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || !path.extname(rel)) rel = '/index.html';
    const file = path.join(PUBLIC_DIR, path.normalize(rel));
    if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden');
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'not found');
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
      });
      res.end(data);
    });
  }

  const handler = (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      api(req, res, url).catch((e) => send(res, 400, { error: e.message }));
    } else serveStatic(req, res, url);
  };

  const server = config.panelTls
    ? https.createServer({ cert: cert.cert, key: cert.key }, handler)
    : http.createServer(handler);
  return server;
}

module.exports = { createWebServer };
