#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { Store, randomToken, hashPassword } = require('./store');
const { loadOrCreateCert } = require('./tls');
const { DeviceManager } = require('./devices');
const { createWebServer } = require('./web');
const pkg = require('../package.json');

function arg(name, env, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i > 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (process.env[env]) return process.env[env];
  return def;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`Proxiable server ${pkg.version}

Options (flag / environment variable / default):
  --data DIR                PROXIABLE_DATA                 ./data
  --panel-host HOST         PROXIABLE_PANEL_HOST           0.0.0.0
  --panel-port PORT         PROXIABLE_PANEL_PORT           8080
  --panel-tls 1             PROXIABLE_PANEL_TLS            0   (serve panel over HTTPS with the self-signed cert)
  --tunnel-host HOST        PROXIABLE_TUNNEL_HOST          0.0.0.0
  --tunnel-port PORT        PROXIABLE_TUNNEL_PORT          7000
  --tunnel-public-port PORT PROXIABLE_TUNNEL_PUBLIC_PORT   same as tunnel port (if behind NAT/port-forward)
  --proxy-host HOST         PROXIABLE_PROXY_HOST           0.0.0.0
  --proxy-port-start PORT   PROXIABLE_PROXY_PORT_START     20000
  --admin-password PASS     PROXIABLE_ADMIN_PASSWORD       (generated on first start)
  --reset-password          set a new random admin password and exit`);
  process.exit(0);
}

async function main() {
  const tunnelPort = parseInt(arg('tunnel-port', 'PROXIABLE_TUNNEL_PORT', '7000'), 10);
  const config = {
    version: pkg.version,
    dataDir: path.resolve(arg('data', 'PROXIABLE_DATA', './data')),
    panelHost: arg('panel-host', 'PROXIABLE_PANEL_HOST', '0.0.0.0'),
    panelPort: parseInt(arg('panel-port', 'PROXIABLE_PANEL_PORT', '8080'), 10),
    panelTls: ['1', 'true', 'yes'].includes(String(arg('panel-tls', 'PROXIABLE_PANEL_TLS', '0'))),
    tunnelHost: arg('tunnel-host', 'PROXIABLE_TUNNEL_HOST', '0.0.0.0'),
    tunnelPort,
    tunnelPublicPort: parseInt(arg('tunnel-public-port', 'PROXIABLE_TUNNEL_PUBLIC_PORT', String(tunnelPort)), 10),
    proxyHost: arg('proxy-host', 'PROXIABLE_PROXY_HOST', '0.0.0.0'),
    proxyPortStart: parseInt(arg('proxy-port-start', 'PROXIABLE_PROXY_PORT_START', '20000'), 10),
  };
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });

  const store = new Store(config.dataDir);
  const envPass = arg('admin-password', 'PROXIABLE_ADMIN_PASSWORD', '');
  const reset = process.argv.includes('--reset-password');
  if (!store.settings.admin_hash || envPass || reset) {
    const pass = envPass || randomToken(14);
    store.settings.admin_hash = hashPassword(pass);
    store.save();
    if (!envPass) {
      console.log('==================================================');
      console.log(`  Admin password: ${pass}`);
      console.log('  (change it in the panel: Settings)');
      console.log('==================================================');
    }
    if (reset) process.exit(0);
  }

  const cert = await loadOrCreateCert(config.dataDir);
  const devices = new DeviceManager({ store, config, cert });
  devices.start();

  const web = createWebServer({ store, devices, config, cert });
  web.listen(config.panelPort, config.panelHost, () =>
    console.log(`[panel] ${config.panelTls ? 'https' : 'http'}://${config.panelHost}:${config.panelPort}`));

  const shutdown = () => { try { store.save(); } catch { /* ignore */ } process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
