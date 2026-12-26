'use strict';
const tls = require('tls');
const { Session, T, PROTOCOL_VERSION } = require('./protocol');
const { createProxyServer } = require('./proxy');
const { randomToken } = require('./store');

const MODES = ['mobile', 'wifi', 'auto'];

/** Owns phone sessions, per-device proxy listeners and live statistics. */
class DeviceManager {
  constructor({ store, config, cert }) {
    this.store = store;
    this.config = config;
    this.cert = cert;
    this.live = new Map(); // id -> { session, listener, conns, rateUp, rateDown, ... }
    this.statTimer = setInterval(() => this._sample(), 1000);
  }

  _live(id) {
    let l = this.live.get(id);
    if (!l) {
      l = { session: null, listener: null, listenPort: null, conns: 0, rateUp: 0, rateDown: 0,
        lastIn: 0, lastOut: 0, connectedAt: null, remote: null, listenError: null };
      this.live.set(id, l);
    }
    return l;
  }

  start() {
    for (const d of this.store.devices) this._ensureListener(d);
    this.tunnel = tls.createServer({ cert: this.cert.cert, key: this.cert.key, minVersion: 'TLSv1.2' },
      (sock) => this._onTunnel(sock));
    this.tunnel.on('tlsClientError', () => {});
    this.tunnel.listen(this.config.tunnelPort, this.config.tunnelHost, () =>
      console.log(`[tunnel] listening on ${this.config.tunnelHost}:${this.config.tunnelPort} (TLS)`));
  }

  // ---------- proxy listeners ----------
  _ensureListener(dev) {
    const l = this._live(dev.id);
    if (l.listener && l.listenPort === dev.proxy_port) return;
    this._closeListener(dev.id);
    const server = createProxyServer({
      getDevice: () => this.store.device(dev.id),
      getSession: () => { const x = this.live.get(dev.id); return x && x.session; },
      onConnection: (delta) => { l.conns += delta; },
    });
    l.listener = server;
    l.listenPort = dev.proxy_port;
    l.listenError = null;
    server.on('error', (e) => { l.listenError = e.code || e.message; });
    server.listen(dev.proxy_port, this.config.proxyHost, () =>
      console.log(`[proxy] ${dev.name}: ${this.config.proxyHost}:${dev.proxy_port}`));
  }

  _closeListener(id) {
    const l = this.live.get(id);
    if (l && l.listener) { l.listener.close(); l.listener = null; l.listenPort = null; }
  }

  // ---------- tunnel ----------
  _onTunnel(sock) {
    const session = new Session(sock);
    const remote = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    const helloTimer = setTimeout(() => session.close('no hello'), 10000);
    session.once('hello', (hello) => {
      clearTimeout(helloTimer);
      const dev = this.store.deviceByKey(String(hello.key || ''));
      if (!dev) {
        session._send(T.HELLO_FAIL, 0, Buffer.from('unknown key'));
        return setTimeout(() => session.close('unknown key'), 200);
      }
      if (!dev.enabled) {
        session._send(T.HELLO_FAIL, 0, Buffer.from('device disabled'));
        return setTimeout(() => session.close('disabled'), 200);
      }
      const l = this._live(dev.id);
      if (l.session) l.session.close('replaced by new connection');
      l.session = session;
      l.connectedAt = Date.now();
      l.remote = remote;
      l.lastIn = 0; l.lastOut = 0; l.rateIn = null; l.rateOut = null;
      dev.last_seen = Date.now();
      dev.last_ip = remote;
      dev.info = { ...(dev.info || {}), ...(hello.device || {}), app: hello.app, protocol: hello.v };
      if (MODES.includes(hello.mode)) dev.mode = hello.mode;
      this.store.save();
      session.sendJSON(T.HELLO_OK, { name: dev.name, mode: dev.mode, v: PROTOCOL_VERSION });
      console.log(`[tunnel] ${dev.name} connected from ${remote}`);

      session.on('status', (st) => {
        const d = this.store.device(dev.id);
        if (!d) return;
        d.status = { ...st, at: Date.now() };
        if (MODES.includes(st.mode)) d.mode = st.mode;
        d.last_seen = Date.now();
        this.store.saveSoon();
      });
      session.on('close', (reason) => {
        this._accountTraffic(dev.id, session);
        if (l.session === session) { l.session = null; l.rateUp = 0; l.rateDown = 0; }
        const d = this.store.device(dev.id);
        if (d) { d.last_seen = Date.now(); this.store.saveSoon(); }
        console.log(`[tunnel] ${dev.name} disconnected (${reason})`);
      });
    });
  }

  _accountTraffic(id, session) {
    const l = this.live.get(id);
    const d = this.store.device(id);
    if (!l || !d) return;
    // bytesOut = server->phone = what proxy clients uploaded
    d.bytes_up = (d.bytes_up || 0) + (session.bytesOut - l.lastOut);
    d.bytes_down = (d.bytes_down || 0) + (session.bytesIn - l.lastIn);
    l.lastOut = session.bytesOut;
    l.lastIn = session.bytesIn;
  }

  _sample() {
    let changed = false;
    for (const [id, l] of this.live) {
      if (!l.session) continue;
      const { bytesOut, bytesIn } = l.session;
      l.rateUp = bytesOut - (l.rateOut ?? bytesOut);
      l.rateDown = bytesIn - (l.rateIn ?? bytesIn);
      l.rateOut = bytesOut; l.rateIn = bytesIn;
      if (bytesOut !== l.lastOut || bytesIn !== l.lastIn) { this._accountTraffic(id, l.session); changed = true; }
    }
    if (changed) this.store.saveSoon();
  }

  // ---------- CRUD ----------
  _freePort() {
    const used = new Set(this.store.devices.map((d) => d.proxy_port));
    let p = this.config.proxyPortStart;
    while (used.has(p) || p === this.config.tunnelPort || p === this.config.panelPort) p++;
    return p;
  }

  create(input) {
    const dev = {
      id: randomToken(10),
      name: String(input.name || '').trim().slice(0, 64) || `Phone ${this.store.devices.length + 1}`,
      key: randomToken(16),
      proxy_port: this._freePort(),
      proxy_user: randomToken(8),
      proxy_pass: randomToken(12),
      allowed_ips: [],
      enabled: true,
      mode: 'auto',
      note: '',
      created: Date.now(),
      bytes_up: 0,
      bytes_down: 0,
    };
    this._applyEdits(dev, input);
    this.store.devices.push(dev);
    this.store.save();
    this._ensureListener(dev);
    return dev;
  }

  _applyEdits(dev, input) {
    if (input.name !== undefined) dev.name = String(input.name).trim().slice(0, 64) || dev.name;
    if (input.note !== undefined) dev.note = String(input.note).slice(0, 500);
    if (input.proxy_user !== undefined) dev.proxy_user = String(input.proxy_user).slice(0, 255);
    if (input.proxy_pass !== undefined) dev.proxy_pass = String(input.proxy_pass).slice(0, 255);
    if (input.enabled !== undefined) dev.enabled = !!input.enabled;
    if (input.allowed_ips !== undefined) {
      const list = Array.isArray(input.allowed_ips) ? input.allowed_ips : String(input.allowed_ips).split(/[\s,]+/);
      dev.allowed_ips = list.map((s) => String(s).trim()).filter(Boolean).slice(0, 100);
    }
    if (input.proxy_port !== undefined && input.proxy_port !== '' && input.proxy_port !== null) {
      const p = parseInt(input.proxy_port, 10);
      if (!(p > 0 && p < 65536)) throw new Error('invalid port');
      if (p === this.config.tunnelPort || p === this.config.panelPort) throw new Error('port is reserved');
      if (this.store.devices.some((d) => d.id !== dev.id && d.proxy_port === p)) throw new Error('port already used');
      dev.proxy_port = p;
    }
  }

  update(id, input) {
    const dev = this.store.device(id);
    if (!dev) throw new Error('not found');
    this._applyEdits(dev, input);
    if (input.mode !== undefined && MODES.includes(input.mode)) {
      dev.mode = input.mode;
      this.command(id, { cmd: 'set_mode', mode: input.mode });
    }
    this.store.save();
    this._ensureListener(dev);
    if (!dev.enabled) this.disconnect(id);
    return dev;
  }

  regenerateKey(id) {
    const dev = this.store.device(id);
    if (!dev) throw new Error('not found');
    dev.key = randomToken(16);
    this.store.save();
    this.disconnect(id);
    return dev;
  }

  remove(id) {
    const i = this.store.devices.findIndex((d) => d.id === id);
    if (i < 0) throw new Error('not found');
    this.disconnect(id);
    this._closeListener(id);
    this.live.delete(id);
    this.store.devices.splice(i, 1);
    this.store.save();
  }

  disconnect(id) {
    const l = this.live.get(id);
    if (l && l.session) l.session.close('disconnected by admin');
  }

  command(id, cmd) {
    const l = this.live.get(id);
    if (!l || !l.session) return false;
    l.session.sendJSON(T.CONTROL, cmd);
    return true;
  }

  connectionCode(dev, host) {
    return Buffer.from(`${host}:${this.config.tunnelPublicPort}|${dev.key}|${this.cert.pin}`).toString('base64');
  }

  view(dev, host) {
    const l = this.live.get(dev.id) || {};
    const online = !!l.session;
    if (online) this._accountTraffic(dev.id, l.session);
    return {
      ...dev,
      online,
      code: this.connectionCode(dev, host),
      connected_at: online ? l.connectedAt : null,
      remote_ip: online ? l.remote : null,
      rtt: online ? l.session.rtt : null,
      connections: l.conns || 0,
      rate_up: online ? l.rateUp : 0,
      rate_down: online ? l.rateDown : 0,
      listen_error: l.listenError || null,
    };
  }
}

module.exports = { DeviceManager, MODES };
