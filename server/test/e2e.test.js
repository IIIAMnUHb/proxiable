'use strict';
// End-to-end: server + reference phone (tools/fake-phone.js) + SOCKS5/HTTP clients.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error('timeout');
    await sleep(100);
  }
}

function request(port, method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({ port, method, path: p, headers: {
      'content-type': 'application/json', ...(cookie ? { cookie } : {}),
    } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s ? JSON.parse(s) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Minimal SOCKS5 CONNECT client; returns raw socket after handshake. */
function socks5(port, user, pass, host, dport) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let stage = 0; let buf = Buffer.alloc(0);
    s.on('error', reject);
    s.on('connect', () => s.write(Buffer.from([5, 1, 2])));
    s.on('data', function onData(c) {
      buf = Buffer.concat([buf, c]);
      if (stage === 0 && buf.length >= 2) {
        buf = buf.subarray(2); stage = 1;
        s.write(Buffer.concat([Buffer.from([1, user.length]), Buffer.from(user), Buffer.from([pass.length]), Buffer.from(pass)]));
      }
      if (stage === 1 && buf.length >= 2) {
        if (buf[1] !== 0) return reject(new Error('auth failed'));
        buf = buf.subarray(2); stage = 2;
        const pb = Buffer.alloc(2); pb.writeUInt16BE(dport);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host), pb]));
      }
      if (stage === 2 && buf.length >= 10) {
        s.off('data', onData);
        if (buf[1] !== 0) return reject(new Error(`socks error ${buf[1]}`));
        resolve(s);
      }
    });
  });
}

test('phone tunnel relays SOCKS5 and HTTP traffic intact', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxiable-test-'));
  const [panel, tunnel, proxyStart] = [await freePort(), await freePort(), await freePort()];
  const payload = crypto.randomBytes(8 * 1024 * 1024);
  const digest = crypto.createHash('sha256').update(payload).digest('hex');

  // origin server the phone will reach
  const origin = http.createServer((req, res) => {
    if (req.method === 'POST') {
      const h = crypto.createHash('sha256');
      req.on('data', (c) => h.update(c));
      req.on('end', () => res.end(h.digest('hex')));
    } else res.end(payload);
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  const originPort = origin.address().port;

  const server = spawn(process.execPath, [path.join(ROOT, 'src/index.js'), '--data', dir,
    '--panel-port', panel, '--tunnel-port', tunnel, '--proxy-port-start', proxyStart],
  { env: { ...process.env, PROXIABLE_ADMIN_PASSWORD: 'secret123' }, stdio: 'ignore' });
  let phone;
  t.after(() => { server.kill(); if (phone) phone.kill(); origin.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const login = await waitFor(() => request(panel, 'POST', '/api/login', { password: 'secret123' }));
  assert.strictEqual(login.status, 200);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.strictEqual((await request(panel, 'POST', '/api/login', { password: 'nope' })).status, 401);
  assert.strictEqual((await request(panel, 'GET', '/api/overview')).status, 401);

  const dev = (await request(panel, 'POST', '/api/devices', { name: 'T1' }, cookie)).body;
  assert.ok(dev.code && dev.proxy_port);

  // offline device -> SOCKS general failure
  await assert.rejects(socks5(dev.proxy_port, dev.proxy_user, dev.proxy_pass, '127.0.0.1', originPort));

  phone = spawn(process.execPath, [path.join(ROOT, 'tools/fake-phone.js'), dev.code], { stdio: 'ignore' });
  await waitFor(async () => (await request(panel, 'GET', '/api/overview', null, cookie)).body.devices[0].online);

  // wrong proxy password
  await assert.rejects(socks5(dev.proxy_port, dev.proxy_user, 'bad', '127.0.0.1', originPort), /auth failed/);

  // 4 parallel downloads through SOCKS5
  const download = async () => {
    const s = await socks5(dev.proxy_port, dev.proxy_user, dev.proxy_pass, '127.0.0.1', originPort);
    s.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    const chunks = [];
    for await (const c of s) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const body = raw.subarray(raw.indexOf('\r\n\r\n') + 4);
    return crypto.createHash('sha256').update(body).digest('hex');
  };
  const results = await Promise.all([download(), download(), download(), download()]);
  for (const r of results) assert.strictEqual(r, digest);

  // upload through HTTP CONNECT
  const up = await new Promise((resolve, reject) => {
    const s = net.connect(dev.proxy_port, '127.0.0.1');
    const auth = Buffer.from(`${dev.proxy_user}:${dev.proxy_pass}`).toString('base64');
    s.write(`CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    let buf = Buffer.alloc(0); let sent = false;
    s.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      if (!sent && buf.includes('\r\n\r\n')) {
        assert.match(buf.toString(), /^HTTP\/1.1 200/);
        sent = true; buf = Buffer.alloc(0);
        s.write(`POST / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${payload.length}\r\n\r\n`);
        s.write(payload);
      }
    });
    s.on('end', () => resolve(buf.toString().split('\r\n\r\n')[1]));
    s.on('error', reject);
  });
  assert.strictEqual(up, digest);

  const ov = (await request(panel, 'GET', '/api/overview', null, cookie)).body.devices[0];
  assert.ok(ov.bytes_down >= payload.length * 4, 'download counted');
  assert.ok(ov.bytes_up >= payload.length, 'upload counted');
});
