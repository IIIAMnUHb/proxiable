#!/usr/bin/env node
'use strict';
/*
 * Reference/test implementation of the phone side of the protocol.
 * Usage: node tools/fake-phone.js <connection-code>
 * Acts like the Android app: dials targets from the machine it runs on.
 */
const tls = require('tls');
const net = require('net');
const crypto = require('crypto');
const { T, MuxStream, bridge } = require('../src/protocol');

const code = process.argv[2];
if (!code) { console.error('usage: fake-phone.js <code>'); process.exit(1); }
const [hostPort, key, pin] = Buffer.from(code, 'base64').toString().split('|');
const i = hostPort.lastIndexOf(':');
const host = hostPort.slice(0, i).replace(/^\[|\]$/g, '');
const port = parseInt(hostPort.slice(i + 1), 10);

const frame = (type, id, payload) => {
  const len = payload ? payload.length : 0;
  const b = Buffer.alloc(7 + len);
  b[0] = type; b.writeUInt32BE(id, 1); b.writeUInt16BE(len, 5);
  if (len) payload.copy(b, 7);
  return b;
};

const sock = tls.connect({
  host, port, rejectUnauthorized: false,
  checkServerIdentity: () => undefined,
}, () => {
  const fp = crypto.createHash('sha256').update(sock.getPeerCertificate().raw).digest('hex').slice(0, 32);
  if (fp !== pin) { console.error('certificate pin mismatch!'); process.exit(2); }
  sock.write(frame(T.HELLO, 0, Buffer.from(JSON.stringify({
    key, v: 1, app: 'fake-phone', mode: 'auto', device: { model: 'Node fake phone', android: '-' },
  }))));
});

// minimal "session" object that MuxStream expects
const session = {
  closed: false, bytesIn: 0, bytesOut: 0, streams: new Map(),
  _send: (t, id, p) => sock.write(frame(t, id, p)),
  _afterDrain: (cb) => (sock.writableNeedDrain ? sock.once('drain', cb) : cb()),
  _removeStream: (id) => session.streams.delete(id),
};

let buf = Buffer.alloc(0);
sock.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  while (buf.length >= 7) {
    const len = buf.readUInt16BE(5);
    if (buf.length < 7 + len) break;
    const type = buf[0], id = buf.readUInt32BE(1), p = Buffer.from(buf.subarray(7, 7 + len));
    buf = buf.subarray(7 + len);
    onFrame(type, id, p);
  }
});
sock.on('close', () => { console.log('disconnected'); process.exit(0); });
sock.on('error', (e) => console.error(e.message));

function onFrame(type, id, p) {
  const s = session.streams.get(id);
  switch (type) {
    case T.HELLO_OK: console.log('connected:', p.toString());
      setInterval(() => session._send(T.STATUS, 0, Buffer.from(JSON.stringify({
        net: 'wifi', carrier: 'Test', battery: 77, charging: true, mode: 'auto',
      }))), 10000).unref();
      session._send(T.STATUS, 0, Buffer.from(JSON.stringify({ net: 'wifi', carrier: 'Test', battery: 77, mode: 'auto' })));
      break;
    case T.HELLO_FAIL: console.error('rejected:', p.toString()); process.exit(3); break;
    case T.PING: session._send(T.PONG, id, p); break;
    case T.CONTROL: console.log('control:', p.toString()); break;
    case T.OPEN: {
      const target = p.toString();
      const j = target.lastIndexOf(':');
      const th = target.slice(0, j).replace(/^\[|\]$/g, ''), tp = parseInt(target.slice(j + 1), 10);
      const ms = new MuxStream(session, id);
      session.streams.set(id, ms);
      let opened = false;
      const up = net.connect(tp, th, () => {
        opened = true;
        session._send(T.OPEN_OK, id);
        bridge(up, ms);
      });
      up.once('error', (e) => {
        if (opened) return;
        ms.remoteReset = true; ms.destroy();
        session._send(T.OPEN_FAIL, id, Buffer.from(e.code || e.message));
      });
      break;
    }
    case T.DATA: if (s) s._onData(p); break;
    case T.FIN: if (s) s._onFin(); break;
    case T.RST: if (s) s._onReset(); break;
    case T.WINDOW: if (s) s._onWindow(p.readUInt32BE(0)); break;
    default: break;
  }
}
