'use strict';
const api = window.nexv;
const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const params = new URLSearchParams(location.search);

let S = null;              // snapshot from main process
let page = 'home';
let search = '';
let delayMs = null;
const pinging = new Set();
let pingRenderTimer = null;
const openGroups = new Set(JSON.parse(localStorage.getItem('openGroups') || '[]'));
const groupKey = id => id || 'manual';
function toggleGroup(id) {
  const k = groupKey(id);
  if (openGroups.has(k)) openGroups.delete(k); else openGroups.add(k);
  localStorage.setItem('openGroups', JSON.stringify([...openGroups]));
  renderServers();
}

const PROTO = { vless: 'VLESS', vmess: 'VMESS', trojan: 'TROJAN', ss: 'SS', custom: 'JSON' };
const MODE_LABEL = { proxy: 'System Proxy', tun: 'TUN', manual: 'Manual' };
const PAGE_TITLE = { home: 'Home', servers: 'Servers', routing: 'Routing', settings: 'Settings', logs: 'Logs' };

// ---------------------------------------------------------------- helpers
function fillIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach(el => { el.outerHTML = icon(el.dataset.icon); });
}
function bytes(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return `${(n / 1024 ** i).toFixed(i && n / 1024 ** i < 100 ? 1 : 0)} ${u[i]}`;
}
function clock(ms) {
  const s = Math.floor(ms / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(v => String(v).padStart(2, '0')).join(':');
}
function latencyHtml(ms, id) {
  if (id && pinging.has(id)) return '<span class="latency">…</span>';
  if (ms == null) return '<span class="latency"></span>';
  if (ms < 0) return '<span class="latency bad">Timeout</span>';
  return `<span class="latency ${ms < 300 ? 'good' : ms < 800 ? 'mid' : 'bad'}">${ms} ms</span>`;
}
function describe(p) {
  const parts = [PROTO[p.protocol] || p.protocol];
  if (p.security && p.security !== 'none') parts.push(p.security.toUpperCase());
  if (p.network) parts.push(p.network.toUpperCase());
  return parts.join(' · ');
}
function toast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 3200);
}
async function attempt(fn, success) {
  try { const r = await fn(); if (success) toast(typeof success === 'function' ? success(r) : success); return r; }
  catch (e) { toast(e.message); return undefined; }
}
const selected = () => S?.profiles.find(p => p.id === S.selectedId);

// ---------------------------------------------------------------- popover menu & modal
function openMenu(anchor, items) {
  const menu = $('#menu');
  menu.innerHTML = '';
  for (const item of items) {
    if (item === '-') { menu.append(document.createElement('hr')); continue; }
    const b = document.createElement('button');
    b.className = item.danger ? 'danger' : '';
    b.innerHTML = `${item.icon ? icon(item.icon) : ''}<span>${esc(item.label)}</span>${item.kbd ? `<kbd>${esc(item.kbd)}</kbd>` : ''}`;
    b.onclick = () => { closeMenu(); item.run(); };
    menu.append(b);
  }
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - mw, innerWidth - mw - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(innerHeight - mh - 8, r.bottom + mh + 6 > innerHeight ? r.top - mh - 6 : r.bottom + 6))}px`;
  anchor.classList.add('open');
  menu._anchor = anchor;
}
function closeMenu() {
  const menu = $('#menu');
  menu.hidden = true;
  menu._anchor?.classList.remove('open');
}
window.addEventListener('resize', closeMenu);
document.querySelectorAll('.page').forEach(p => p.addEventListener('scroll', closeMenu));
document.addEventListener('mousedown', e => { if (!$('#menu').hidden && !e.target.closest('#menu')) closeMenu(); });

function modal({ title, text = '', value = '', placeholder = '', multiline = false, ok = 'OK', submit }) {
  $('#modalTitle').textContent = title;
  $('#modalText').textContent = text;
  $('#modalText').hidden = !text;
  $('#modalError').textContent = '';
  $('#modalOk').textContent = ok;
  const field = document.createElement(multiline ? 'textarea' : 'input');
  field.value = value;
  field.placeholder = placeholder;
  field.spellcheck = false;
  $('#modalField').replaceChildren(field);
  $('#modal').hidden = false;
  setTimeout(() => { field.focus(); field.select?.(); });
  $('#modalForm').onsubmit = async e => {
    e.preventDefault();
    $('#modalOk').disabled = true;
    try { await submit(field.value); $('#modal').hidden = true; }
    catch (err) { $('#modalError').textContent = err.message; }
    finally { $('#modalOk').disabled = false; }
  };
  field.onkeydown = e => { if (multiline && e.key === 'Enter' && e.ctrlKey) $('#modalForm').requestSubmit(); };
}
$('#modalCancel').onclick = () => { $('#modal').hidden = true; };
$('#modal').onmousedown = e => { if (e.target.id === 'modal') $('#modal').hidden = true; };

// ---------------------------------------------------------------- import actions
const importActions = {
  clipboard: () => attempt(() => api.importClipboard(), r => r.kind === 'subscription' ? `Subscription added · ${r.count} servers` : `Imported ${r.count} server${r.count === 1 ? '' : 's'}`),
  paste: () => modal({
    title: 'Add Servers', text: 'Paste one or more share links (one per line), a subscription URL, or an Xray JSON config.',
    placeholder: 'vless://…\nvmess://…\nhttps://example.com/sub/…', multiline: true, ok: 'Add',
    submit: async v => { const r = await api.addInput(v); toast(r.kind === 'subscription' ? `Subscription added · ${r.count} servers` : `Added ${r.count} server${r.count === 1 ? '' : 's'}`); }
  }),
  subscription: () => modal({
    title: 'Add Subscription', text: 'Enter the subscription URL from your provider. Servers update automatically.',
    placeholder: 'https://…', ok: 'Add',
    submit: async v => {
      if (!/^https?:\/\//i.test(v.trim())) throw Error('Enter a URL that starts with http:// or https://');
      const r = await api.addInput(v.trim()); toast(`Subscription added · ${r.count} servers`);
    }
  }),
  file: () => attempt(() => api.importFile(), r => r.count ? `Imported ${r.count} server${r.count === 1 ? '' : 's'}` : null)
};
function addMenu(anchor) {
  openMenu(anchor, [
    { label: 'Import from Clipboard', icon: 'clipboard', kbd: 'Ctrl+V', run: importActions.clipboard },
    { label: 'Add Links Manually…', icon: 'link', run: importActions.paste },
    { label: 'Add Subscription…', icon: 'cloud', run: importActions.subscription },
    { label: 'Import from File…', icon: 'file', run: importActions.file }
  ]);
}
$$('[data-action]').forEach(b => { b.onclick = () => importActions[b.dataset.action](); });

// ---------------------------------------------------------------- navigation & toolbar
function go(p) {
  page = p;
  $$('#nav button').forEach(b => b.classList.toggle('active', b.dataset.page === p));
  $$('.page').forEach(s => s.classList.toggle('active', s.id === `page-${p}`));
  $('#pageTitle').textContent = PAGE_TITLE[p];
  renderToolbar();
  if (S) renderCurrentPage();
  if (p === 'logs') loadLogs();
}
$$('#nav button').forEach(b => { b.title = b.textContent.trim(); b.onclick = () => go(b.dataset.page); });

function renderToolbar() {
  const bar = $('#toolbarActions');
  bar.innerHTML = '';
  const button = (html, title, run, cls = 'icon-btn') => {
    const b = document.createElement('button');
    b.className = cls; b.title = title; b.innerHTML = html; b.onclick = () => run(b);
    bar.append(b); return b;
  };
  if (page === 'home' || page === 'servers') {
    if (page === 'servers' && S?.profiles.length) {
      button(icon('speed'), 'Test latency of all servers', () => pingAll());
      if (S.subscriptions.length) button(icon('refresh'), 'Update all subscriptions', b => updateSubs(null, b));
    }
    button(`${icon('plus')}Add`, 'Add servers', b => addMenu(b), 'btn');
  }
  if (page === 'logs') {
    button(icon('copy'), 'Copy logs', () => attempt(() => api.copy($('#logs').innerText), 'Logs copied'));
    button(icon('trash'), 'Clear logs', async () => { await api.clearLogs(); $('#logs').innerHTML = ''; });
  }
}

// ---------------------------------------------------------------- home
function renderStatus() {
  if (!S) return;
  const st = S.status;
  const p = selected();
  const connected = st.state === 'connected';
  const busy = st.state === 'connecting' || st.state === 'disconnecting';
  const power = $('#power');
  power.className = `power ${connected ? 'connected' : busy ? 'connecting' : ''}`;
  power.disabled = busy || (!connected && !p);
  power.setAttribute('aria-label', connected ? 'Disconnect' : 'Connect');

  const title = { connected: 'Connected', connecting: 'Connecting…', disconnecting: 'Disconnecting…', disconnected: 'Not Connected' }[st.state];
  $('#homeTitle').textContent = title;
  const sub = $('#homeSub');
  sub.classList.toggle('error', !!st.error && !connected && !busy);
  sub.textContent = st.error && !connected && !busy ? st.error
    : connected ? `${MODE_LABEL[st.mode]} · ${S.profiles.find(x => x.id === st.profileId)?.name || ''}`
    : busy ? 'Please wait' : p ? 'Tap the button to connect' : 'Add a server to get started';

  $('#brandStatus').textContent = connected ? 'Connected' : busy ? 'Connecting…' : 'Not connected';
  $('#miniStatus').className = `mini-status ${connected ? 'connected' : busy ? 'connecting' : ''}`;
  $('#miniStatusText').textContent = connected ? `Connected · ${MODE_LABEL[st.mode]}` : busy ? title : 'Disconnected';
  $('#modeLabel').textContent = connected ? MODE_LABEL[st.mode] : '—';
  if (!connected) { delayMs = null; $('#delay').textContent = '—'; }

  const ep = $('#endpoints');
  ep.innerHTML = '';
  if (connected) {
    for (const [label, value] of [['SOCKS5', st.socks], ['HTTP', st.http]]) {
      const b = document.createElement('button');
      b.className = 'endpoint'; b.title = 'Copy address';
      b.innerHTML = `${esc(label)} <b>${esc(value)}</b>`;
      b.onclick = () => attempt(() => api.copy(value), `${label} address copied`);
      ep.append(b);
    }
  }
  renderDuration();
  renderTraffic();
}

function renderHome() {
  const p = selected();
  $('#cardProto').className = `proto ${p?.protocol || ''}`;
  $('#cardProto').textContent = p ? PROTO[p.protocol] || p.protocol : '—';
  $('#cardName').textContent = p ? p.name : 'No server selected';
  $('#cardMeta').textContent = p ? `${describe(p)}${p.address ? ` · ${p.address}` : ''}` : 'Add a server to get started';
  $('#cardLatency').outerHTML = latencyHtml(p?.ping, p?.id).replace('class="latency', 'id="cardLatency" class="latency');
  $$('#modeSeg button').forEach(b => b.classList.toggle('active', b.dataset.value === S.settings.mode));
  $$('#routingSeg button').forEach(b => b.classList.toggle('active', b.dataset.value === S.settings.routing));
  $('#navCount').textContent = S.profiles.length || '';
  $('#versionLabel').textContent = `Version ${S.version}`;
  renderStatus();
}

function renderTraffic() {
  const t = S.traffic;
  $('#upRate').textContent = `${bytes(t.upRate)}/s`;
  $('#downRate').textContent = `${bytes(t.downRate)}/s`;
  $('#upTotal').textContent = `${bytes(t.up)} total`;
  $('#downTotal').textContent = `${bytes(t.down)} total`;
}
function renderDuration() {
  $('#duration').textContent = S.status.state === 'connected' && S.status.since ? clock(Date.now() - S.status.since) : '00:00:00';
}
setInterval(() => { if (S) renderDuration(); }, 1000);

$('#power').onclick = () => attempt(() => api.toggle());
$('#serverCard').onclick = () => go('servers');
$('#delayTile').onclick = async () => {
  if (S.status.state !== 'connected') return toast('Connect first to measure real latency.');
  $('#delay').textContent = '…';
  delayMs = await api.realDelay();
  $('#delay').textContent = delayMs < 0 ? 'Timeout' : `${delayMs} ms`;
};
$$('#modeSeg button').forEach(b => { b.onclick = () => attempt(() => api.updateSettings({ mode: b.dataset.value })); });
$$('#routingSeg button').forEach(b => { b.onclick = () => attempt(() => api.updateSettings({ routing: b.dataset.value })); });

// ---------------------------------------------------------------- servers
function usageHtml(sub) {
  const bits = [];
  const i = sub.info;
  if (i && (i.total || i.upload || i.download)) {
    const used = (i.upload || 0) + (i.download || 0);
    if (i.total) {
      const pct = Math.min(100, (used / i.total) * 100);
      bits.push(`<span class="usage-bar"><i class="${pct > 95 ? 'full' : pct > 80 ? 'warn' : ''}" style="width:${pct.toFixed(1)}%"></i></span>`);
      bits.push(`<span>${bytes(used)} of ${bytes(i.total)}</span>`);
    } else bits.push(`<span>${bytes(used)} used</span>`);
  }
  if (i?.expire) {
    const days = Math.ceil((i.expire * 1000 - Date.now()) / 86400000);
    bits.push(`<span>${days < 0 ? 'Expired' : days === 0 ? 'Expires today' : `Expires in ${days} day${days === 1 ? '' : 's'}`}</span>`);
  }
  if (sub.updatedAt) bits.push(`<span>Updated ${new Date(sub.updatedAt).toLocaleString()}</span>`);
  if (sub.error) bits.push(`<span class="err">${esc(sub.error)}</span>`);
  return bits.length ? `<div class="usage">${bits.join('')}</div>` : '';
}

function renderServers() {
  if (page !== 'servers') return;
  const q = search.toLowerCase();
  const match = p => !q || p.name.toLowerCase().includes(q) || (p.address || '').toLowerCase().includes(q) || p.protocol.includes(q);
  const groups = [];
  const manual = S.profiles.filter(p => !p.subId);
  if (manual.length) groups.push({ id: null, name: 'My Servers', items: manual });
  for (const sub of S.subscriptions) groups.push({ id: sub.id, name: sub.name, sub, items: S.profiles.filter(p => p.subId === sub.id) });

  const root = $('#serverGroups');
  root.innerHTML = '';
  $('#serversEmpty').hidden = S.profiles.length > 0 || S.subscriptions.length > 0;
  const live = S.status.state === 'connected' ? S.status.profileId : null;

  for (const g of groups) {
    const items = g.items.filter(match);
    if (q && !items.length) continue;
    const el = document.createElement('div');
    const open = !!q || openGroups.has(groupKey(g.id));
    el.className = `group${open ? ' open' : ''}`;
    el.innerHTML = `<div class="group-head"><button class="group-toggle" title="${open ? 'Collapse' : 'Expand'}">${icon('chevron')}</button><div class="group-title"><b>${esc(g.name)}<span>${g.items.length}</span></b>${g.sub ? usageHtml(g.sub) : ''}</div></div><div class="list card"></div>`;
    const head = el.querySelector('.group-head');
    head.querySelector('.group-toggle').onclick = () => toggleGroup(g.id);
    head.querySelector('.group-title').onclick = () => toggleGroup(g.id);
    const headBtn = (ic, title, run) => { const b = document.createElement('button'); b.className = 'icon-btn'; b.title = title; b.innerHTML = icon(ic); b.onclick = () => run(b); head.append(b); return b; };
    headBtn('speed', 'Test latency', () => pingAll(g.items.map(p => p.id)));
    if (g.sub) {
      headBtn('refresh', 'Update subscription', b => updateSubs(g.id, b));
      headBtn('more', 'More', b => openMenu(b, [
        ...(g.sub.webPage || g.sub.supportUrl ? [{ label: 'Open Provider Page', icon: 'globe', run: () => api.openExternal(g.sub.webPage || g.sub.supportUrl) }] : []),
        { label: 'Rename…', icon: 'edit', run: () => modal({ title: 'Rename Subscription', value: g.sub.name, ok: 'Rename', submit: v => api.renameSub(g.id, v) }) },
        { label: 'Copy URL', icon: 'copy', run: () => attempt(() => api.copySub(g.id), 'Subscription URL copied') },
        '-',
        { label: 'Delete Subscription', icon: 'trash', danger: true, run: () => confirmDo(`Delete "${g.sub.name}" and its ${g.items.length} servers?`, () => api.deleteSub(g.id)) }
      ]));
    } else {
      headBtn('more', 'More', b => openMenu(b, [
        { label: 'Delete All My Servers', icon: 'trash', danger: true, run: () => confirmDo(`Delete ${g.items.length} servers?`, () => api.remove(g.items.map(p => p.id))) }
      ]));
    }
    root.append(el);
    if (!open) continue;
    const list = el.querySelector('.list');
    if (!items.length) list.innerHTML = '<div class="row"><div class="row-text"><small>No servers in this subscription.</small></div></div>';
    for (const p of items) {
      const row = document.createElement('div');
      row.className = `row${p.id === S.selectedId ? ' selected' : ''}`;
      row.innerHTML = `<span class="check">${p.id === S.selectedId ? icon('check') : ''}</span>
        <span class="proto ${esc(p.protocol)}">${esc(PROTO[p.protocol] || p.protocol)}</span>
        <div class="row-text"><b>${esc(p.name)}</b><small>${esc(describe(p))}${p.address ? ` · ${esc(p.address)}:${esc(p.port)}` : ''}</small></div>
        ${p.id === live ? '<span class="live">LIVE</span>' : ''}${latencyHtml(p.ping, p.id)}
        <button class="icon-btn" title="More">${icon('more')}</button>`;
      row.onclick = e => { if (!e.target.closest('.icon-btn')) api.select(p.id); };
      row.ondblclick = e => { if (!e.target.closest('.icon-btn')) attempt(() => api.connect(p.id)); };
      row.querySelector('.icon-btn').onclick = e => openMenu(e.currentTarget, [
        { label: p.id === live ? 'Reconnect' : 'Connect', icon: 'power', run: () => attempt(() => api.connect(p.id)) },
        { label: 'Test Latency', icon: 'speed', run: () => pingAll([p.id]) },
        ...(p.link ? [{ label: 'Copy Share Link', icon: 'copy', run: () => attempt(() => api.copyLink(p.id), 'Link copied') }] : []),
        { label: 'Rename…', icon: 'edit', run: () => modal({ title: 'Rename Server', value: p.name, ok: 'Rename', submit: v => api.rename(p.id, v) }) },
        '-',
        { label: 'Delete', icon: 'trash', danger: true, run: () => attempt(() => api.remove([p.id])) }
      ]);
      list.append(row);
    }
  }
}

function confirmDo(question, run) {
  modal({ title: 'Are you sure?', text: question, ok: 'Delete', submit: () => run() });
  $('#modalField').replaceChildren();
}

async function pingAll(ids) {
  const targets = ids || S.profiles.map(p => p.id);
  targets.forEach(id => pinging.add(id));
  renderServers();
  await attempt(() => api.ping(targets));
}

async function updateSubs(id, button) {
  button?.classList.add('spin');
  const results = await attempt(() => api.updateSubs(id));
  button?.classList.remove('spin');
  if (!results) return;
  const failed = results.filter(r => r.error);
  const total = results.reduce((n, r) => n + (r.count || 0), 0);
  toast(failed.length ? `Update failed: ${failed[0].error}` : `Updated · ${total} servers`);
}

$('#search').oninput = e => { search = e.target.value; renderServers(); };

// ---------------------------------------------------------------- forms
function switchField(key, title, desc, opts = {}) {
  return `<label class="field${opts.disabled ? ' disabled' : ''}"><div class="field-text"><b>${title}</b>${desc ? `<small>${desc}</small>` : ''}</div>
    <span class="switch"><input type="checkbox" data-key="${key}" ${S.settings[key] ? 'checked' : ''}><i></i></span></label>`;
}
function numberField(key, title, desc) {
  return `<div class="field"><div class="field-text"><b>${title}</b>${desc ? `<small>${desc}</small>` : ''}</div><input type="number" min="1" max="65535" data-key="${key}" value="${esc(S.settings[key])}"></div>`;
}
function selectField(key, title, desc, options) {
  return `<div class="field"><div class="field-text"><b>${title}</b>${desc ? `<small>${desc}</small>` : ''}</div><select data-key="${key}">${options.map(([v, l]) => `<option value="${v}" ${S.settings[key] === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>`;
}
function textField(key, title, desc, value) {
  return `<div class="field"><div class="field-text"><b>${title}</b>${desc ? `<small>${desc}</small>` : ''}</div><input type="text" data-key="${key}" value="${esc(value ?? S.settings[key])}" spellcheck="false"></div>`;
}

function bindForm(root) {
  root.querySelectorAll('[data-key]').forEach(input => {
    input.onchange = async () => {
      const key = input.dataset.key;
      let value;
      if (input.type === 'checkbox') value = input.checked;
      else if (input.type === 'number') {
        value = Number(input.value);
        if (!Number.isInteger(value) || value < 1 || value > 65535) { toast('Enter a port between 1 and 65535.'); input.value = S.settings[key]; return; }
      } else if (key === 'dns') value = input.value.split(/[\s,]+/).filter(Boolean);
      else value = input.value;
      await attempt(() => api.updateSettings({ [key]: value }));
    };
  });
}

let coreVersion = '';
function updateFieldHtml() {
  const u = S.update || { state: 'idle' };
  const text = {
    idle: 'Check GitHub for a newer version',
    checking: 'Checking for updates…',
    latest: 'You have the latest version',
    downloading: `Downloading ${esc(u.version)}… ${Math.round((u.progress || 0) * 100)}%`,
    ready: u.manual ? "Drag the selected app to Applications and choose Replace." : `Version ${esc(u.version)} is ready. ${IS_MAC && S.settings.autoUpdate ? 'Installs on quit, or restart now.' : 'Restart NEXV Ray to install it.'}`,
    installing: 'Installing…',
    error: `Update failed: ${esc(u.error)}`
  }[u.state];
  const bar = u.state === 'downloading' ? `<span class="usage-bar" style="margin-top:6px;display:block"><i style="width:${((u.progress || 0) * 100).toFixed(1)}%"></i></span>` : '';
  const btn = u.state === 'ready' ? `<button class="btn primary" id="updateBtn">${icon('refresh')}${u.manual ? 'Open Finder &amp; Quit' : 'Restart &amp; Update'}</button>`
    : `<button class="btn" id="updateBtn" ${['checking', 'downloading', 'installing'].includes(u.state) ? 'disabled' : ''}>${icon('refresh')}Update</button>`;
  return `<div class="field-text"><b>Software update</b><small>${text}</small>${bar}</div>${btn}`;
}
function bindUpdate() {
  const b = $('#updateBtn');
  if (!b) return;
  b.onclick = () => S.update?.state === 'ready' ? attempt(() => api.installUpdate()) : attempt(() => api.checkUpdate());
}
api.onUpdate(u => { if (!S) return; S.update = u; const f = $('#updateField'); if (f) { f.innerHTML = updateFieldHtml(); bindUpdate(); } });
function hotspotDetails(hs) {
  if (!S.settings.hotspot || !hs || hs.state !== 'On') return '';
  const rows = [['Network name', hs.ssid], ['Password', hs.pass], ['Devices', String(hs.clients ?? 0)]];
  const connected = S.status.state === 'connected';
  let note = 'Not connected: devices use your normal internet.';
  if (connected && S.status.mode === 'tun') note = S.hotspot && S.hotspot.vpnShared === false
    ? 'Windows refused to share the VPN with the hotspot: devices get your normal internet, not the tunnel.'
    : 'Devices on the hotspot go through the VPN automatically.';
  else if (connected) {
    rows.push(['Proxy for devices', `${hs.ip}:${S.settings.httpPort} (HTTP) · ${hs.ip}:${S.settings.socksPort} (SOCKS5)`]);
    note = 'In System Proxy / Manual mode, set the proxy above on each device. Windows may take up to a minute to start routing to new devices after they join.';
  }
  return `<div class="hotspot-info">${rows.map(([k, v]) => `<span>${esc(k)}</span><b>${esc(v)}</b>`).join('')}<span></span><small>${esc(note)} · IP shown is this PC on the hotspot network.</small></div>`;
}
function macHotspotDetails(hs) {
  if (!S.settings.hotspot || !hs || hs.state !== 'On') return '';
  const connected = S.status.state === 'connected';
  const rows = [['Internet Sharing', hs.sharing ? 'On' : 'Off']];
  if (connected && hs.ip) rows.push(['Proxy for devices', `${hs.ip}:${S.settings.httpPort} (HTTP) · ${hs.ip}:${S.settings.socksPort} (SOCKS5)`]);
  let note = 'Connect to a server first, then set the proxy shown here on each device.';
  if (connected) note = hs.ip ? 'Set the HTTP proxy on each device. Only apps using the proxy will use NEXV Ray.' : 'Join a network or turn on Internet Sharing to get a proxy address.';
  if (!hs.sharing) note += ' Without Internet Sharing, devices on the same Wi-Fi as this Mac can use the proxy too.';
  return `<div class="hotspot-info">${rows.map(([k, v]) => `<span>${esc(k)}</span><b>${esc(v)}</b>`).join('')}<span></span><small>${esc(note)} Anyone on the same network can use this proxy while sharing is on.</small></div>`;
}
function renderSettings() {
  const root = $('#settingsBody');
  if (root.contains(document.activeElement) && document.activeElement.matches('input[type=text],input[type=number]')) return;
  const hs = S.hotspot;
  root.innerHTML = `
    <h4>Connection</h4>
    <div class="group-card card">
      ${selectField('mode', 'Connection mode', params.get('platform') === 'darwin' ? 'How Mac traffic reaches the tunnel' : 'How Windows traffic reaches the tunnel', [['proxy', 'System Proxy'], ['tun', 'TUN — whole device'], ['manual', 'Manual — local proxy only']])}
      ${params.get('platform') === 'darwin' ? '' : switchField('killSwitch', 'Kill switch', 'Only NEXV Ray may reach the internet; if the tunnel drops, everything is blocked. Works in every mode and asks for administrator permission.')}
      ${switchField('connectOnLaunch', 'Connect on launch', 'Connect to the selected server when the app opens')}
    </div>
    <p class="hint">System Proxy covers browsers and most apps. TUN routes every app, including games and terminals, ${params.get('platform') === 'darwin' ? 'and asks for your password only the first time.' : 'and asks for administrator permission.'}</p>
    ${params.get('platform') === 'darwin' ? `    <h4>Personal Hotspot</h4>
    <div class="group-card card">
      ${switchField('hotspot', 'Share proxy on this network', 'Any device on this network can use the proxy. Enable only on a trusted network.')}
      ${macHotspotDetails(hs)}
      ${S.settings.hotspot && hs?.ip && S.status.state === 'connected' ? '<div class="field"><button class="btn" id="copyProxy">Copy HTTP address</button></div>' : ''}
      <div class="field"><div class="field-text"><b>Wi-Fi hotspot</b><small>Turn on Internet Sharing in System Settings. To share over Wi-Fi, this Mac needs its internet from Ethernet or USB.</small></div><button class="btn" id="openSharing">Open Sharing Settings</button></div>
    </div>
` : `    <h4>Hotspot</h4>
    <div class="group-card card">
      ${switchField('hotspot', 'Share this PC’s internet', hs && /ing$/.test(hs.state) ? `${hs.state}…` : 'Turns on Windows Mobile Hotspot. While NEXV Ray is connected, the hotspot is shared through the VPN.', { disabled: hs && /ing$/.test(hs.state) })}
      ${hotspotDetails(hs)}
    </div>
`}
    <h4>Local Proxy</h4>
    <div class="group-card card">
      ${numberField('socksPort', 'SOCKS5 port')}
      ${numberField('httpPort', 'HTTP port')}
      ${switchField('allowLan', 'Allow connections from LAN', 'Let other devices on your network use this proxy')}
    </div>
    <h4>General</h4>
    <div class="group-card card">
      ${selectField('theme', 'Appearance', '', [['system', 'Match system'], ['light', 'Light'], ['dark', 'Dark']])}
      ${IS_MAC ? selectField('glassTint', 'Glass tint', '', [['graphite','Graphite'],['ice','Ice blue'],['jade','Jade'],['violet','Violet']]) +
        selectField('glassDepth', 'Transparency', '', [['clear','Clear'],['balanced','Balanced'],['solid','Opaque']]) : ''}
      ${switchField('launchAtLogin', 'Launch at login', 'Start minimized in the notification area')}
      ${IS_MAC ? switchField('macHideOnClose', 'Keep running in the Dock', 'Close hides only the window. Click the Dock icon to reopen. Quit disconnects and exits.') : switchField('closeToTray', 'Keep running in the notification area', 'Closing the window keeps the connection active')}
      ${switchField('autoUpdateSubs', 'Update subscriptions automatically', 'Refresh subscriptions older than 12 hours on launch')}
    </div>
    <h4>Advanced</h4>
    <div class="group-card card">
      ${selectField('logLevel', 'Core log level', '', [['warning', 'Warning'], ['info', 'Info'], ['debug', 'Debug'], ['error', 'Error'], ['none', 'None']])}
      ${textField('pingUrl', 'Latency test URL', 'Used for the real latency test through the tunnel')}
      <div class="field"><div class="field-text"><b>App data</b><small>Profiles, subscriptions and settings stored on this PC</small></div><button class="btn" id="openData">${icon('folder')}Open Folder</button></div>
    </div>
    <h4>About</h4>
    <div class="group-card card">
      <div class="field"><div class="field-text"><b>NEXV Ray</b><small>Version ${esc(S.version)}</small></div></div>
      <div class="field" id="updateField">${updateFieldHtml()}</div>
      ${IS_MAC ? switchField('autoUpdate', 'Install updates automatically', 'Checks on launch and every six hours. Installs on quit when Applications is writable.') : switchField('autoUpdate', 'Download updates automatically', 'Checks GitHub and downloads new versions on launch')}
      <div class="field"><div class="field-text"><b>Xray-core</b><small id="coreVersion">${esc(coreVersion || 'Checking…')}</small></div></div>
    </div>`;
  bindForm(root);
  $('#openData').onclick = () => api.openData();
  if ($('#copyProxy')) $('#copyProxy').onclick = () => attempt(() => api.copy(hs.ip + ':' + S.settings.httpPort), 'HTTP address copied');
  if ($('#openSharing')) $('#openSharing').onclick = () => api.openSharing();
  bindUpdate();
  if (!coreVersion) api.coreVersion().then(v => { coreVersion = v; const el = $('#coreVersion'); if (el) el.textContent = v; });
}

function renderRouting() {
  const root = $('#routingBody');
  if (root.contains(document.activeElement) && document.activeElement.matches('textarea,input')) return;
  const presets = [
    ['global', 'globe', 'Global', 'Send all traffic through the server, except local network addresses.'],
    ['smart', 'shield', 'Bypass Iran', 'Iranian websites and IPs connect directly; everything else uses the server.'],
    ['direct', 'arrows', 'Direct', 'Connect everything directly. Only your Proxy rules below use the server.']
  ];
  const r = S.settings.rules;
  root.innerHTML = `
    <h4>Routing Mode</h4>
    <div class="presets">${presets.map(([id, ic, t, d]) => `<button class="preset card${S.settings.routing === id ? ' active' : ''}" data-preset="${id}">${icon(ic)}<b>${t}</b><small>${d}</small></button>`).join('')}</div>
    <h4>Filters</h4>
    <div class="group-card card">
      ${switchField('blockAds', 'Block ads and trackers', 'Uses the geosite ad list shipped with Xray')}
      ${textField('dns', 'DNS servers', 'Separate with commas', S.settings.dns.join(', '))}
    </div>
    <h4>Custom Rules</h4>
    <div class="rules">
      <label>Direct<textarea data-rule="direct" spellcheck="false" placeholder="example.ir&#10;geosite:apple&#10;192.168.0.0/16">${esc(r.direct.join('\n'))}</textarea></label>
      <label>Proxy<textarea data-rule="proxy" spellcheck="false" placeholder="google.com&#10;geosite:youtube">${esc(r.proxy.join('\n'))}</textarea></label>
      <label>Block<textarea data-rule="block" spellcheck="false" placeholder="ads.example.com&#10;geoip:cn">${esc(r.block.join('\n'))}</textarea></label>
    </div>
    <p class="hint">One rule per line: a domain (matches subdomains too), an IP or CIDR range, or a geosite:/geoip: tag. Block wins over Direct, and Direct wins over Proxy. Changes apply when you leave the box.</p>`;
  root.querySelectorAll('[data-preset]').forEach(b => { b.onclick = () => attempt(() => api.updateSettings({ routing: b.dataset.preset })); });
  root.querySelectorAll('[data-rule]').forEach(t => {
    t.onchange = () => {
      const rules = { ...S.settings.rules, [t.dataset.rule]: t.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean) };
      attempt(() => api.updateSettings({ rules }), 'Rules saved');
    };
  });
  bindForm(root);
}

// ---------------------------------------------------------------- logs
function logLine(entry) {
  const div = document.createElement('div');
  if (entry.level === 'error') div.className = 'error';
  const time = document.createElement('time');
  time.textContent = new Date(entry.t).toLocaleTimeString();
  div.append(time, entry.line);
  return div;
}
async function loadLogs() {
  const entries = await api.getLogs();
  const el = $('#logs');
  el.replaceChildren(...entries.map(logLine));
  if (!entries.length) el.innerHTML = '<span class="muted">No log entries yet. Logs appear here while connected.</span>';
  const pageEl = $('#page-logs');
  pageEl.scrollTop = pageEl.scrollHeight;
}
api.onLog(entry => {
  if (page !== 'logs') return;
  const pageEl = $('#page-logs');
  const atBottom = pageEl.scrollHeight - pageEl.scrollTop - pageEl.clientHeight < 40;
  const el = $('#logs');
  el.querySelector('.muted')?.remove();
  el.append(logLine(entry));
  while (el.childElementCount > 800) el.firstChild.remove();
  if (atBottom) pageEl.scrollTop = pageEl.scrollHeight;
});

// ---------------------------------------------------------------- state wiring
function applyTheme() {
  if (IS_MAC) {
    document.documentElement.dataset.tint = S?.settings.glassTint || 'graphite';
    document.documentElement.dataset.depth = S?.settings.glassDepth || 'balanced';
  }
  const t = S?.settings.theme || 'system';
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

function renderCurrentPage() {
  if (page === 'servers') renderServers();
  if (page === 'settings') renderSettings();
  if (page === 'routing') renderRouting();
}

function renderAll() {
  applyTheme();
  renderHome();
  renderCurrentPage();
  renderToolbar();
}

api.onState(state => { S = state; renderAll(); });
api.onStatus(status => {
  S.status = status;
  renderStatus();
  renderServers();
  if (status.state === 'connected' && delayMs == null) setTimeout(() => $('#delayTile').click(), 600);
});
api.onTraffic(t => { S.traffic = t; renderTraffic(); });
api.onPing(({ id, ms }) => {
  if (ms === null) { pinging.add(id); return; }
  pinging.delete(id);
  const p = S.profiles.find(x => x.id === id);
  if (p) p.ping = ms;
  clearTimeout(pingRenderTimer);
  pingRenderTimer = setTimeout(() => { renderServers(); renderHome(); }, 60);
});
api.onToast(toast);

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeMenu(); $('#modal').hidden = true; }
  const typing = e.target.closest('input, textarea, select');
  if (!typing && e.ctrlKey && e.key.toLowerCase() === 'v') { e.preventDefault(); importActions.clipboard(); }
  if (!typing && (e.ctrlKey || e.metaKey) && /^[1-5]$/.test(e.key)) go(['home', 'servers', 'routing', 'settings', 'logs'][Number(e.key) - 1]);
});

const IS_MAC = params.get('platform') === 'darwin';
if (IS_MAC) {
  const toggle = $('#sidebarToggle');
  const compact = matchMedia('(max-width: 900px)');
  const preference = () => compact.matches ? 'sidebarCompact' : 'sidebarWide';
  function setSidebar(expanded) {
    $('.app').classList.toggle('collapsed', !expanded);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.title = expanded ? 'Collapse sidebar' : 'Expand sidebar';
    toggle.setAttribute('aria-label', toggle.title);
  }
  function restoreSidebar() {
    const saved = localStorage.getItem(preference());
    setSidebar(saved === null ? !compact.matches : saved === 'true');
  }
  toggle.hidden = false;
  toggle.onclick = () => {
    const expanded = toggle.getAttribute('aria-expanded') !== 'true';
    setSidebar(expanded);
    localStorage.setItem(preference(), String(expanded));
  };
  compact.addEventListener('change', restoreSidebar);
  restoreSidebar();
  requestAnimationFrame(() => $('.app').classList.add('sidebar-ready'));

  const lens = $('#power');
  lens.addEventListener('pointermove', e => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const rect = lens.getBoundingClientRect();
    lens.style.setProperty('--shine', (e.clientX - rect.left) / rect.width * 60 + 20 + '%');
  });
  lens.addEventListener('pointerleave', () => lens.style.removeProperty('--shine'));
}
function setMaximized(max) {
  document.documentElement.classList.toggle('maximized', !!max);
  const b = $('#winMax');
  b.title = max ? 'Restore' : 'Maximize';
  b.innerHTML = icon(max ? 'winRestore' : 'winMax');
}
$('#winMin').onclick = () => api.minimize();
$('#winMax').onclick = async () => setMaximized(await api.maximize());
$('#winClose').onclick = () => api.close();
$('.toolbar').ondblclick = e => { if (!e.target.closest('.no-drag')) $('#winMax').click(); };
api.onMaximized(setMaximized);
fillIcons();
api.getState().then(state => { S = state; renderAll(); }).catch(e => toast(e.message));
