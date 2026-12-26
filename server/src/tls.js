'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const selfsigned = require('selfsigned');

/**
 * Loads (or creates on first start) the TLS certificate the tunnel uses.
 * Phones pin the SHA-256 of the certificate (first 16 bytes), which is part of
 * the connection code, so a self-signed certificate is perfectly safe here.
 */
async function loadOrCreateCert(dir) {
  const certFile = path.join(dir, 'tunnel-cert.pem');
  const keyFile = path.join(dir, 'tunnel-key.pem');
  if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
    const notAfter = new Date();
    notAfter.setFullYear(notAfter.getFullYear() + 20);
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'proxiable-tunnel' }], {
      keyType: 'ec', curve: 'P-256', algorithm: 'sha256', notAfterDate: notAfter,
    });
    fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
    fs.writeFileSync(certFile, pems.cert);
  }
  const cert = fs.readFileSync(certFile, 'utf8');
  const key = fs.readFileSync(keyFile, 'utf8');
  const der = new crypto.X509Certificate(cert).raw;
  const pin = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  return { cert, key, pin };
}

module.exports = { loadOrCreateCert };
