'use strict';
/*
 * Proxiable tunnel protocol (see docs/PROTOCOL.md).
 *
 * Frame: [type:u8][stream:u32 BE][length:u16 BE][payload]
 * One TLS connection per phone; many logical streams multiplexed over it,
 * each with credit-based flow control (WINDOW frames).
 */
const { Duplex } = require('stream');
const { EventEmitter } = require('events');

const T = {
  HELLO: 0x01, HELLO_OK: 0x02, HELLO_FAIL: 0x03,
  PING: 0x04, PONG: 0x05, STATUS: 0x06, CONTROL: 0x07,
  OPEN: 0x10, OPEN_OK: 0x11, OPEN_FAIL: 0x12,
  DATA: 0x13, FIN: 0x14, RST: 0x15, WINDOW: 0x16,
};
const HEADER = 7;
const MAX_PAYLOAD = 16384;
const INITIAL_WINDOW = 512 * 1024;
const CREDIT_BATCH = 32 * 1024;
const PROTOCOL_VERSION = 1;

function encodeFrame(type, id, payload) {
  const len = payload ? payload.length : 0;
  if (len > 0xffff) throw new Error('payload too large');
  const buf = Buffer.allocUnsafe(HEADER + len);
  buf.writeUInt8(type, 0);
  buf.writeUInt32BE(id >>> 0, 1);
  buf.writeUInt16BE(len, 5);
  if (len) payload.copy(buf, HEADER);
  return buf;
}

class MuxStream extends Duplex {
  constructor(session, id) {
    super({ allowHalfOpen: true, highWaterMark: 256 * 1024 });
    this.session = session;
    this.id = id;
    this.sendWindow = INITIAL_WINDOW;
    this.credit = 0;      // consumed bytes not yet reported to peer
    this.heldCredit = 0;  // bytes pushed while our readable buffer was full
    this.localFin = false;
    this.remoteFin = false;
    this.remoteReset = false;
    this._pendingWrite = null;
  }

  _write(chunk, _enc, cb) { this._writeFrom(chunk, 0, cb); }

  _writeFrom(chunk, offset, cb) {
    while (offset < chunk.length) {
      if (this.destroyed || this.session.closed) return cb(new Error('stream closed'));
      if (this.sendWindow <= 0) {
        this._pendingWrite = () => this._writeFrom(chunk, offset, cb);
        return;
      }
      const n = Math.min(MAX_PAYLOAD, this.sendWindow, chunk.length - offset);
      this.session._send(T.DATA, this.id, chunk.subarray(offset, offset + n));
      this.session.bytesOut += n;
      this.sendWindow -= n;
      offset += n;
    }
    this.session._afterDrain(cb);
  }

  _final(cb) {
    if (!this.localFin && !this.session.closed) {
      this.localFin = true;
      this.session._send(T.FIN, this.id);
    }
    cb();
  }

  _read() {
    if (this.heldCredit) {
      this._addCredit(this.heldCredit);
      this.heldCredit = 0;
    }
  }

  _destroy(err, cb) {
    if (!this.session.closed && !this.remoteReset && !(this.localFin && this.remoteFin)) {
      this.session._send(T.RST, this.id);
    }
    this.session._removeStream(this.id);
    cb(err);
  }

  _addCredit(n) {
    this.credit += n;
    if (this.credit >= CREDIT_BATCH && !this.session.closed) {
      const p = Buffer.allocUnsafe(4);
      p.writeUInt32BE(this.credit, 0);
      this.credit = 0;
      this.session._send(T.WINDOW, this.id, p);
    }
  }

  _onData(buf) {
    if (this.remoteFin) return;
    this.session.bytesIn += buf.length;
    if (this.push(buf)) this._addCredit(buf.length);
    else this.heldCredit += buf.length;
  }

  _onWindow(n) {
    this.sendWindow += n;
    const p = this._pendingWrite;
    if (p && this.sendWindow > 0) { this._pendingWrite = null; p(); }
  }

  _onFin() {
    if (this.remoteFin) return;
    this.remoteFin = true;
    this.push(null); // with autoDestroy the stream is released after 'end' + 'finish'
  }

  _onReset() {
    this.remoteReset = true;
    this.destroy(new Error('stream reset by peer'));
  }

}

/** Server side of a phone connection. Emits: hello(json), status(json), close(). */
class Session extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.streams = new Map();
    this.pendingOpens = new Map();
    this.nextId = 1;
    this.closed = false;
    this.buf = Buffer.alloc(0);
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.lastRecv = Date.now();
    this.rtt = null;
    this.helloDone = false;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.on('data', (c) => this._onSocketData(c));
    socket.on('error', () => {});
    socket.on('close', () => this.close());

    this.pingTimer = setInterval(() => this._tick(), 15000);
  }

  _tick() {
    if (Date.now() - this.lastRecv > 60000) return this.close('timeout');
    const p = Buffer.allocUnsafe(8);
    p.writeDoubleBE(Date.now(), 0);
    this._send(T.PING, 0, p);
  }

  _send(type, id, payload) {
    if (this.closed) return false;
    return this.socket.write(encodeFrame(type, id, payload));
  }

  _afterDrain(cb) {
    if (this.socket.writableNeedDrain) {
      const onDrain = () => { this.socket.off('close', onDrain); cb(); };
      this.socket.once('drain', onDrain);
      this.socket.once('close', onDrain);
    } else cb();
  }

  sendJSON(type, obj) { this._send(type, 0, Buffer.from(JSON.stringify(obj))); }

  _removeStream(id) { this.streams.delete(id); }

  _onSocketData(chunk) {
    this.lastRecv = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let off = 0;
    while (this.buf.length - off >= HEADER) {
      const len = this.buf.readUInt16BE(off + 5);
      if (this.buf.length - off < HEADER + len) break;
      const type = this.buf.readUInt8(off);
      const id = this.buf.readUInt32BE(off + 1);
      const payload = this.buf.subarray(off + HEADER, off + HEADER + len);
      off += HEADER + len;
      try { this._onFrame(type, id, payload); } catch (e) { this.close('protocol error: ' + e.message); return; }
      if (this.closed) return;
    }
    this.buf = off === this.buf.length ? Buffer.alloc(0) : Buffer.from(this.buf.subarray(off));
    if (!this.helloDone && this.buf.length > 65536) this.close('garbage');
  }

  _onFrame(type, id, payload) {
    if (!this.helloDone) {
      if (type !== T.HELLO) throw new Error('expected HELLO');
      this.helloDone = true;
      this.emit('hello', JSON.parse(payload.toString('utf8')));
      return;
    }
    switch (type) {
      case T.PING: this._send(T.PONG, id, Buffer.from(payload)); break;
      case T.PONG:
        if (payload.length === 8) this.rtt = Math.max(0, Date.now() - payload.readDoubleBE(0));
        break;
      case T.STATUS:
        try { this.emit('status', JSON.parse(payload.toString('utf8'))); } catch { /* ignore */ }
        break;
      case T.OPEN_OK: {
        const p = this.pendingOpens.get(id);
        if (p) { this.pendingOpens.delete(id); p.resolve(); }
        break;
      }
      case T.OPEN_FAIL: {
        const p = this.pendingOpens.get(id);
        if (p) { this.pendingOpens.delete(id); p.reject(new Error(payload.toString('utf8') || 'open failed')); }
        break;
      }
      case T.DATA: {
        const s = this.streams.get(id);
        if (s) s._onData(Buffer.from(payload));
        else this._send(T.RST, id);
        break;
      }
      case T.FIN: { const s = this.streams.get(id); if (s) s._onFin(); break; }
      case T.RST: {
        const s = this.streams.get(id);
        if (s) s._onReset();
        const p = this.pendingOpens.get(id);
        if (p) { this.pendingOpens.delete(id); p.reject(new Error('reset')); }
        break;
      }
      case T.WINDOW: {
        const s = this.streams.get(id);
        if (s && payload.length === 4) s._onWindow(payload.readUInt32BE(0));
        break;
      }
      default: break; // unknown frames are ignored for forward compatibility
    }
  }

  /** Ask the phone to connect to host:port. Resolves to a Duplex stream. */
  open(host, port, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error('device offline'));
    let id = this.nextId;
    this.nextId = (this.nextId % 0x7fffffff) + 1;
    const stream = new MuxStream(this, id);
    this.streams.set(id, stream);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingOpens.delete(id)) {
          stream.destroy();
          reject(new Error('timeout'));
        }
      }, timeoutMs);
      this.pendingOpens.set(id, {
        resolve: () => { clearTimeout(timer); resolve(stream); },
        reject: (e) => { clearTimeout(timer); stream.remoteReset = true; stream.destroy(); reject(e); },
      });
      const target = host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
      this._send(T.OPEN, id, Buffer.from(target, 'utf8'));
    });
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason || 'closed';
    clearInterval(this.pingTimer);
    for (const p of this.pendingOpens.values()) p.reject(new Error('device disconnected'));
    this.pendingOpens.clear();
    for (const s of this.streams.values()) { s.remoteReset = true; s.destroy(new Error('device disconnected')); }
    this.streams.clear();
    this.socket.destroy();
    this.emit('close', this.closeReason);
  }
}

module.exports = { T, Session, MuxStream, PROTOCOL_VERSION, encodeFrame, MAX_PAYLOAD, INITIAL_WINDOW };

/**
 * Pipes two duplex streams into each other with proper half-close:
 * EOF on one side ends the other (flushing pending data), errors kill both.
 * onDone is called once both are closed.
 */
function bridge(a, b, onDone, idleMs = 10 * 60 * 1000) {
  let closed = 0;
  let dead = false;
  const kill = () => { if (dead) return; dead = true; a.destroy(); b.destroy(); };
  a.on('error', kill);
  b.on('error', kill);
  const onClose = () => { if (++closed === 2 && onDone) onDone(); };
  a.on('close', onClose);
  b.on('close', onClose);
  for (const s of [a, b]) if (typeof s.setTimeout === 'function') s.setTimeout(idleMs, kill);
  a.pipe(b);
  b.pipe(a);
}
module.exports.bridge = bridge;
