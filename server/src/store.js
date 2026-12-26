'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789';
function randomToken(len) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHA[bytes[i] % ALPHA.length];
  return s;
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored || '').split('$');
  if (alg !== 'scrypt') return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

/** Tiny JSON-file database with atomic writes. */
class Store {
  constructor(dir) {
    this.file = path.join(dir, 'db.json');
    this.data = { settings: {}, devices: [] };
    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data.settings ||= {};
      this.data.devices ||= [];
    }
    this._timer = null;
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Debounced save, for frequently changing counters. */
  saveSoon() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.save(); }, 5000);
  }

  get settings() { return this.data.settings; }
  get devices() { return this.data.devices; }
  device(id) { return this.data.devices.find((d) => d.id === id); }
  deviceByKey(key) { return this.data.devices.find((d) => d.key === key); }
}

module.exports = { Store, randomToken, hashPassword, verifyPassword };
