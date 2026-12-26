'use strict';
/*
 * Per-device proxy listener. One port speaks both SOCKS5 and HTTP(S) proxy:
 * the first byte decides (0x05 = SOCKS5, anything else = HTTP).
 * Every accepted connection becomes a stream through the phone's tunnel.
 */
const net = require('net');
const crypto = require('crypto');
const { bridge } = require('./protocol');

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Buffered reader over a socket for handshake parsing. */
class Reader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiter = null;
    this.ended = false;
    this.onData = (c) => { this.buf = Buffer.concat([this.buf, c]); this._wake(); };
    this.onEnd = () => { this.ended = true; this._wake(); };
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
  }
  _wake() { const w = this.waiter; this.waiter = null; if (w) w(); }
  async _wait() {
    if (this.ended) throw new Error('client closed');
    await new Promise((r) => { this.waiter = r; });
  }
  async read(n) {
    while (this.buf.length < n) await this._wait();
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async readUntil(marker, limit) {
    for (;;) {
      const i = this.buf.indexOf(marker);
      if (i >= 0) {
        const out = this.buf.subarray(0, i + marker.length);
        this.buf = this.buf.subarray(i + marker.length);
        return out;
      }
      if (this.buf.length > limit) throw new Error('header too large');
      await this._wait();
    }
  }
  /** Stop parsing; return whatever is buffered beyond the handshake. */
  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
    return this.buf;
  }
}

function ipAllowed(remote, allowList) {
  if (!allowList || !allowList.length) return true;
  const ip = String(remote || '').replace(/^::ffff:/, '');
  const bl = new net.BlockList();
  for (const entry of allowList) {
    const [addr, bits] = entry.split('/');
    const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
    try {
      if (bits) bl.addSubnet(addr, parseInt(bits, 10), type);
      else bl.addAddress(addr, type);
    } catch { /* skip invalid */ }
  }
  return bl.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

/**
 * Creates the TCP server for one device.
 * ctx: { getDevice(), getSession(), onConnection(delta) }
 */
function createProxyServer(ctx) {
  const server = net.createServer((client) => {
    client.setNoDelay(true);
    client.on('error', () => {});
    const dev = ctx.getDevice();
    if (!dev || !dev.enabled || !ipAllowed(client.remoteAddress, dev.allowed_ips)) {
      client.destroy();
      return;
    }
    handle(client, dev, ctx).catch(() => client.destroy());
  });
  server.on('error', (e) => console.error(`[proxy] listener error: ${e.message}`));
  return server;
}

async function handle(client, dev, ctx) {
  const r = new Reader(client);
  const idle = setTimeout(() => client.destroy(), 30000);
  try {
    const first = await r.read(1);
    if (first[0] === 0x05) await socks5(client, r, dev, ctx);
    else { r.buf = Buffer.concat([first, r.buf]); await http(client, r, dev, ctx); }
  } finally {
    clearTimeout(idle);
  }
}

function authRequired(dev) { return !!(dev.proxy_user || dev.proxy_pass); }
function checkAuth(dev, user, pass) {
  return safeEqual(user, dev.proxy_user || '') & safeEqual(pass, dev.proxy_pass || '');
}

async function connectViaPhone(ctx, host, port) {
  const session = ctx.getSession();
  if (!session) throw Object.assign(new Error('device offline'), { code: 'OFFLINE' });
  return session.open(host, port);
}

function splice(client, remote, leftover, ctx) {
  ctx.onConnection(+1);
  if (leftover && leftover.length) remote.write(leftover);
  bridge(client, remote, () => ctx.onConnection(-1));
}

async function socks5(client, r, dev, ctx) {
  const n = (await r.read(1))[0];
  const methods = await r.read(n);
  const need = authRequired(dev);
  const wanted = need ? 0x02 : 0x00;
  if (!methods.includes(wanted)) {
    client.end(Buffer.from([0x05, 0xff]));
    return;
  }
  client.write(Buffer.from([0x05, wanted]));
  if (need) {
    const ver = (await r.read(1))[0];
    if (ver !== 0x01) throw new Error('bad auth version');
    const user = (await r.read((await r.read(1))[0])).toString();
    const pass = (await r.read((await r.read(1))[0])).toString();
    if (!checkAuth(dev, user, pass)) {
      client.end(Buffer.from([0x01, 0x01]));
      return;
    }
    client.write(Buffer.from([0x01, 0x00]));
  }
  const [ver, cmd, , atyp] = await r.read(4);
  if (ver !== 0x05) throw new Error('bad version');
  let host;
  if (atyp === 0x01) host = Array.from(await r.read(4)).join('.');
  else if (atyp === 0x03) host = (await r.read((await r.read(1))[0])).toString();
  else if (atyp === 0x04) {
    const b = await r.read(16);
    host = Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(':');
  } else throw new Error('bad atyp');
  const port = (await r.read(2)).readUInt16BE(0);
  const reply = (code) => Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
  if (cmd !== 0x01) { client.end(reply(0x07)); return; } // only CONNECT
  let remote;
  try {
    remote = await connectViaPhone(ctx, host, port);
  } catch (e) {
    client.end(reply(e.code === 'OFFLINE' ? 0x01 : /refused/i.test(e.message) ? 0x05 : 0x04));
    return;
  }
  client.write(reply(0x00));
  splice(client, remote, r.detach(), ctx);
}

async function http(client, r, dev, ctx) {
  const head = (await r.readUntil(Buffer.from('\r\n\r\n'), 65536)).toString('latin1');
  const lines = head.split('\r\n');
  const [method, target, version] = lines[0].split(' ');
  if (!method || !target) throw new Error('bad request');
  const headers = lines.slice(1).filter(Boolean);
  const getHeader = (name) => {
    const h = headers.find((l) => l.toLowerCase().startsWith(name.toLowerCase() + ':'));
    return h ? h.slice(h.indexOf(':') + 1).trim() : null;
  };
  const respond = (status, extra = '') =>
    client.end(`HTTP/1.1 ${status}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);

  if (authRequired(dev)) {
    const auth = getHeader('proxy-authorization') || '';
    const m = auth.match(/^Basic\s+(.+)$/i);
    const decoded = m ? Buffer.from(m[1], 'base64').toString() : '';
    const i = decoded.indexOf(':');
    if (i < 0 || !checkAuth(dev, decoded.slice(0, i), decoded.slice(i + 1))) {
      respond('407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="proxiable"\r\n');
      return;
    }
  }

  let host, port, rewritten = null;
  if (method.toUpperCase() === 'CONNECT') {
    const m = target.match(/^\[?([^\]]+?)\]?:(\d+)$/);
    if (!m) return respond('400 Bad Request');
    host = m[1]; port = parseInt(m[2], 10);
  } else {
    let url;
    try { url = new URL(target); } catch { return respond('400 Bad Request'); }
    if (url.protocol !== 'http:') return respond('400 Bad Request');
    host = url.hostname.replace(/^\[|\]$/g, '');
    port = url.port ? parseInt(url.port, 10) : 80;
    const keep = headers.filter((l) => !/^(proxy-authorization|proxy-connection|connection|keep-alive):/i.test(l));
    rewritten = `${method} ${url.pathname}${url.search} ${version || 'HTTP/1.1'}\r\n` +
      keep.join('\r\n') + '\r\nConnection: close\r\n\r\n';
  }

  let remote;
  try {
    remote = await connectViaPhone(ctx, host, port);
  } catch (e) {
    respond(e.code === 'OFFLINE' ? '503 Device Offline' : '502 Bad Gateway');
    return;
  }
  const leftover = r.detach();
  if (rewritten) {
    remote.write(Buffer.from(rewritten, 'latin1'));
  } else {
    client.write('HTTP/1.1 200 Connection established\r\n\r\n');
  }
  splice(client, remote, leftover, ctx);
}

module.exports = { createProxyServer, ipAllowed };
