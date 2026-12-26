'use strict';
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  // ---------- i18n ----------
  let lang = localStorage.getItem('proxiable.lang') ||
    ((navigator.language || 'en').toLowerCase().startsWith('ru') ? 'ru' : 'en');
  const t = (key, vars = {}) => {
    let s = (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;
    for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, v);
    return s;
  };
  function applyI18n() {
    document.documentElement.lang = lang;
    $$('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    $$('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
    $$('.lang-toggle').forEach((el) => { el.textContent = lang === 'ru' ? 'EN' : 'RU'; });
  }
  $$('.lang-toggle').forEach((el) => el.addEventListener('click', () => {
    lang = lang === 'ru' ? 'en' : 'ru';
    localStorage.setItem('proxiable.lang', lang);
    applyI18n();
    render();
  }));

  // ---------- helpers ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtBytes = (n) => {
    n = Number(n) || 0;
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
  };
  const fmtRate = (n) => {
    const bits = (Number(n) || 0) * 8;
    if (bits < 1000) return `${Math.round(bits)} bit/s`;
    if (bits < 1e6) return `${(bits / 1e3).toFixed(0)} Kbit/s`;
    return `${(bits / 1e6).toFixed(bits < 1e7 ? 1 : 0)} Mbit/s`;
  };
  const fmtDur = (sec) => {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec} ${t('unit.s')}`;
    if (sec < 3600) return `${Math.floor(sec / 60)} ${t('unit.m')}`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} ${t('unit.h')} ${Math.floor((sec % 3600) / 60)} ${t('unit.m')}`;
    return `${Math.floor(sec / 86400)} ${t('unit.d')} ${Math.floor((sec % 86400) / 3600)} ${t('unit.h')}`;
  };
  const ago = (ts) => {
    if (!ts) return '';
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
    const s = (ts - Date.now()) / 1000;
    if (Math.abs(s) < 60) return rtf.format(Math.round(s), 'second');
    if (Math.abs(s) < 3600) return rtf.format(Math.round(s / 60), 'minute');
    if (Math.abs(s) < 86400) return rtf.format(Math.round(s / 3600), 'hour');
    return rtf.format(Math.round(s / 86400), 'day');
  };
  const genPass = () => {
    const a = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const r = crypto.getRandomValues(new Uint8Array(14));
    return [...r].map((x) => a[x % a.length]).join('');
  };
  let toastTimer;
  function toast(msg, kind = '') {
    const el = $('#toast');
    el.textContent = msg;
    el.className = `toast ${kind}`;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
    toast(t('common.copied'), 'ok');
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-copy]');
    if (b) { e.preventDefault(); copyText($(b.dataset.copy).value); }
  });

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: body !== undefined || method !== 'GET' ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : (method !== 'GET' ? '{}' : undefined),
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('unauthorized'); }
    if (!res.ok) { const err = new Error(data.error || res.statusText); err.status = res.status; throw err; }
    return data;
  }

  // ---------- state ----------
  let state = { server: {}, devices: [] };
  let openId = null;
  let pollTimer = null;

  // ---------- login ----------
  function showLogin() {
    clearInterval(pollTimer);
    $('#app-view').hidden = true;
    $('#login-view').hidden = false;
    $$('dialog[open]').forEach((d) => d.close());
    $('#login-password').focus();
  }
  function showApp() {
    $('#login-view').hidden = true;
    $('#app-view').hidden = false;
    refresh();
    clearInterval(pollTimer);
    pollTimer = setInterval(refresh, 2000);
  }
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    err.hidden = true;
    try {
      await api('POST', '/api/login', { password: $('#login-password').value });
      $('#login-password').value = '';
      showApp();
    } catch (ex) {
      err.textContent = ex.status === 429 ? t('login.tooMany') : t('login.invalid');
      err.hidden = false;
    }
  });
  $('#btn-logout').addEventListener('click', async () => {
    await api('POST', '/api/logout').catch(() => {});
    showLogin();
  });

  // ---------- data ----------
  async function refresh() {
    try {
      state = await api('GET', '/api/overview');
      render();
    } catch { /* handled in api */ }
  }

  const netLabel = (st) => {
    if (!st || !st.net) return '';
    const base = t(`net.${st.net}`);
    return st.net === 'cellular' && st.radio ? `${base} · ${st.radio}` : base;
  };
  const host = () => state.server.proxy_host || state.server.public_host || location.hostname;

  function render() {
    const devs = state.devices || [];
    const online = devs.filter((d) => d.online);
    $('#st-online').innerHTML = `${online.length}<small> / ${devs.length}</small>`;
    $('#st-conns').textContent = devs.reduce((a, d) => a + d.connections, 0);
    $('#st-speed').innerHTML = `${fmtRate(devs.reduce((a, d) => a + d.rate_down, 0))}<small> / ${fmtRate(devs.reduce((a, d) => a + d.rate_up, 0))}</small>`;
    $('#st-traffic').textContent = fmtBytes(devs.reduce((a, d) => a + (d.bytes_up || 0) + (d.bytes_down || 0), 0));
    $('#host-warning').hidden = !!state.server.public_host_configured ||
      !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(state.server.public_host || '');

    const q = $('#search').value.trim().toLowerCase();
    const list = devs.filter((d) => !q || [d.name, d.note, d.status && d.status.carrier, String(d.proxy_port), d.remote_ip]
      .some((x) => String(x || '').toLowerCase().includes(q)));
    $('#empty').hidden = devs.length > 0;
    $('#device-grid').innerHTML = list.map(cardHtml).join('');
    if (openId) renderDetailsLive();
  }

  function batteryHtml(st) {
    if (!st || st.battery == null) return '';
    const lvl = Math.max(0, Math.min(100, st.battery));
    const cls = lvl < 20 ? 'low' : lvl < 50 ? 'mid' : '';
    return `<span class="battery ${cls}" title="${lvl}%"><i style="width:${lvl}%"></i></span><span>${lvl}%${st.charging ? ' ⚡' : ''}</span>`;
  }

  function cardHtml(d) {
    const st = d.status || {};
    const status = !d.enabled ? `<span class="pill pill-muted">${t('card.disabled')}</span>`
      : d.online ? `<span class="pill pill-on">${esc(netLabel(st) || 'online')}</span>`
        : `<span class="pill pill-off">${d.last_seen ? esc(t('card.lastSeen', { t: ago(d.last_seen) })) : t('card.never')}</span>`;
    return `<article class="card ${d.online ? 'is-online' : ''}" data-id="${esc(d.id)}" tabindex="0">
      <div class="card-head">
        <span class="dot ${d.online ? 'on' : ''}"></span>
        <h3>${esc(d.name)}</h3>
        ${status}
      </div>
      <div class="card-meta">
        ${st.carrier ? `<span>${esc(st.carrier)}</span>` : ''}
        ${d.online ? `<span class="mode-tag">${esc(t(`mode.${d.mode}`))}</span>` : ''}
        ${batteryHtml(d.online ? st : null)}
      </div>
      <div class="card-endpoint mono">${esc(host())}:${d.proxy_port}</div>
      <div class="card-foot">
        <div><small>↓</small> ${fmtRate(d.rate_down)}</div>
        <div><small>↑</small> ${fmtRate(d.rate_up)}</div>
        <div>${d.connections} <small>${t('card.conns')}</small></div>
        <div class="right">${fmtBytes((d.bytes_down || 0) + (d.bytes_up || 0))}</div>
      </div>
    </article>`;
  }

  $('#search').addEventListener('input', render);
  $('#device-grid').addEventListener('click', (e) => {
    const c = e.target.closest('.card');
    if (c) openDevice(c.dataset.id);
  });
  $('#device-grid').addEventListener('keydown', (e) => {
    const c = e.target.closest('.card');
    if (c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openDevice(c.dataset.id); }
  });

  // ---------- create ----------
  const openCreate = () => {
    $('#create-name').value = ''; $('#create-port').value = '';
    $('#create-error').hidden = true;
    $('#dlg-create').showModal();
  };
  $('#btn-add').addEventListener('click', openCreate);
  $('#btn-add-empty').addEventListener('click', openCreate);
  $('#create-form').addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.value === 'cancel') return;
    e.preventDefault();
    try {
      const body = { name: $('#create-name').value };
      if ($('#create-port').value) body.proxy_port = $('#create-port').value;
      const dev = await api('POST', '/api/devices', body);
      $('#dlg-create').close();
      await refresh();
      openDevice(dev.id, 'connect');
    } catch (ex) {
      $('#create-error').textContent = t('err.generic', { e: ex.message });
      $('#create-error').hidden = false;
    }
  });

  // ---------- device details ----------
  const dev = () => state.devices.find((d) => d.id === openId);
  function setTab(name) {
    $$('#dd-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('#dlg-device .tab-pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
  }
  $('#dd-tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });

  function openDevice(id, tab) {
    openId = id;
    const d = dev();
    if (!d) return;
    fillDetailsStatic(d);
    renderDetailsLive();
    setTab(tab || (d.online ? 'status' : 'connect'));
    if (!$('#dlg-device').open) $('#dlg-device').showModal();
  }
  $('#dd-close').addEventListener('click', () => $('#dlg-device').close());
  $('#dlg-device').addEventListener('close', () => { openId = null; });

  function fillDetailsStatic(d) {
    $('#dd-qr').src = `/api/devices/${encodeURIComponent(d.id)}/qr.svg?k=${encodeURIComponent(d.key)}`;
    $('#dd-code').value = d.code;
    $('#dd-code-target').textContent = t('connect.target', { addr: `${state.server.public_host}:${state.server.tunnel_port}` });
    $('#dset-name').value = d.name;
    $('#dset-port').value = d.proxy_port;
    $('#dset-user').value = d.proxy_user || '';
    $('#dset-pass').value = d.proxy_pass || '';
    $('#dset-ips').value = (d.allowed_ips || []).join(', ');
    $('#dset-note').value = d.note || '';
    $('#dset-enabled').checked = !!d.enabled;
    $('#dset-error').hidden = true;
    fillProxyStrings(d);
  }

  function fillProxyStrings(d) {
    const h = host();
    const auth = d.proxy_user || d.proxy_pass ? `${encodeURIComponent(d.proxy_user)}:${encodeURIComponent(d.proxy_pass)}@` : '';
    $('#pp-addr').textContent = `${h}:${d.proxy_port}`;
    $('#pp-user').textContent = d.proxy_user || '—';
    $('#pp-pass').textContent = d.proxy_pass || '—';
    $('#pp-socks').value = `socks5://${auth}${h}:${d.proxy_port}`;
    $('#pp-http').value = `http://${auth}${h}:${d.proxy_port}`;
    $('#pp-plain').value = `${h}:${d.proxy_port}:${d.proxy_user || ''}:${d.proxy_pass || ''}`;
    $('#pp-curl').value = `curl -x socks5h://${auth}${h}:${d.proxy_port} https://ifconfig.me`;
    const le = $('#pp-listen-error');
    le.hidden = !d.listen_error;
    le.textContent = d.listen_error ? t('proxy.listenError', { e: d.listen_error }) : '';
  }

  function renderDetailsLive() {
    const d = dev();
    if (!d) { $('#dlg-device').close(); return; }
    const st = d.status || {};
    const info = d.info || {};
    $('#dd-name').textContent = d.name;
    $('#dd-dot').className = `dot ${d.online ? 'on' : ''}`;
    $('#dd-sub').textContent = d.online ? netLabel(st) : (d.last_seen ? t('card.lastSeen', { t: ago(d.last_seen) }) : t('card.never'));
    const rows = [
      [t('status.network'), netLabel(st) || '—'],
      [t('status.carrier'), st.carrier || '—'],
      [t('status.signal'), st.signal != null ? `${st.signal}/4` : '—'],
      [t('status.exitIp'), d.remote_ip || d.last_ip || '—'],
      [t('status.battery'), st.battery != null ? `${st.battery}%${st.charging ? ` (${t('status.charging')})` : ''}` : '—'],
      [t('status.ping'), d.rtt != null ? `${d.rtt} ms` : '—'],
      [t('status.uptime'), d.connected_at ? fmtDur((Date.now() - d.connected_at) / 1000) : '—'],
      [t('status.connections'), String(d.connections)],
      [t('status.speed'), `${fmtRate(d.rate_down)} / ${fmtRate(d.rate_up)}`],
      [t('status.traffic'), `${fmtBytes(d.bytes_down)} / ${fmtBytes(d.bytes_up)}`],
      [t('status.device'), [info.manufacturer, info.model].filter(Boolean).join(' ') || '—'],
      [t('status.android'), info.android || '—'],
      [t('status.app'), info.app || '—'],
    ];
    $('#ds-grid').innerHTML = rows.map(([k, v]) => `<div class="sg-item"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
    $$('#ds-mode button').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === d.mode);
      b.disabled = !d.online;
    });
    $('#ds-reconnect').disabled = !d.online;
    $('#ds-disconnect').disabled = !d.online;
    fillProxyStrings(d);
  }

  $('#ds-mode').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || !openId) return;
    try {
      await api('PATCH', `/api/devices/${openId}`, { mode: b.dataset.mode });
      await refresh();
    } catch (ex) { toast(t('err.generic', { e: ex.message }), 'err'); }
  });
  const command = async (cmd) => {
    try { await api('POST', `/api/devices/${openId}/command`, { cmd }); toast(t('common.done'), 'ok'); setTimeout(refresh, 500); }
    catch (ex) { toast(ex.status === 409 ? t('err.offline') : t('err.generic', { e: ex.message }), 'err'); }
  };
  $('#ds-reconnect').addEventListener('click', () => command('reconnect'));
  $('#ds-disconnect').addEventListener('click', () => command('disconnect'));
  $('#ds-reset-traffic').addEventListener('click', async () => {
    if (!confirm(t('confirm.reset'))) return;
    await api('POST', `/api/devices/${openId}/reset-traffic`);
    refresh();
  });

  $('#dset-gen').addEventListener('click', () => { $('#dset-pass').value = genPass(); });
  $('#dset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#dset-error');
    err.hidden = true;
    try {
      const d = await api('PATCH', `/api/devices/${openId}`, {
        name: $('#dset-name').value,
        proxy_port: $('#dset-port').value,
        proxy_user: $('#dset-user').value,
        proxy_pass: $('#dset-pass').value,
        allowed_ips: $('#dset-ips').value,
        note: $('#dset-note').value,
        enabled: $('#dset-enabled').checked,
      });
      await refresh();
      fillDetailsStatic(d);
      toast(t('common.saved'), 'ok');
    } catch (ex) { err.textContent = t('err.generic', { e: ex.message }); err.hidden = false; }
  });
  $('#dset-regen').addEventListener('click', async () => {
    if (!confirm(t('confirm.regen'))) return;
    const d = await api('POST', `/api/devices/${openId}/regenerate`);
    await refresh();
    fillDetailsStatic(d);
    setTab('connect');
  });
  $('#dset-delete').addEventListener('click', async () => {
    const d = dev();
    if (!d || !confirm(t('confirm.delete', { name: d.name }))) return;
    await api('DELETE', `/api/devices/${openId}`);
    $('#dlg-device').close();
    refresh();
  });

  // ---------- server settings ----------
  function openSettings() {
    const s = state.server;
    $('#set-host').value = s.public_host_configured ? s.public_host : '';
    $('#set-proxy-host').value = s.proxy_host && s.proxy_host !== s.public_host ? s.proxy_host : '';
    $('#pw-old').value = ''; $('#pw-new').value = ''; $('#pw-error').hidden = true;
    $('#server-info').innerHTML = [
      [t('settings.tunnelPort'), s.tunnel_port],
      [t('settings.pin'), s.pin],
      [t('settings.version'), s.version],
      [t('settings.uptime'), fmtDur(s.uptime || 0)],
    ].map(([k, v]) => `<div><span>${esc(k)}</span><code>${esc(v)}</code></div>`).join('');
    $('#dlg-settings').showModal();
  }
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-fix-host').addEventListener('click', openSettings);
  $('#set-close').addEventListener('click', () => $('#dlg-settings').close());
  $('#host-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('PATCH', '/api/settings', { public_host: $('#set-host').value, proxy_host: $('#set-proxy-host').value });
    toast(t('common.saved'), 'ok');
    refresh();
  });
  $('#pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#pw-error');
    err.hidden = true;
    try {
      await api('POST', '/api/password', { old: $('#pw-old').value, new: $('#pw-new').value });
      $('#pw-old').value = ''; $('#pw-new').value = '';
      toast(t('common.saved'), 'ok');
    } catch (ex) {
      err.textContent = ex.message === 'invalid_password' ? t('login.invalid') : t('err.generic', { e: ex.message });
      err.hidden = false;
    }
  });

  // close dialogs by clicking on backdrop
  $$('dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));

  // ---------- boot ----------
  applyI18n();
  api('GET', '/api/me').then(showApp).catch(() => showLogin());
})();
