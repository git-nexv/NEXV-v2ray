'use strict';
// Share-link and subscription parsing. Pure functions, no Electron dependencies.

const SCHEMES = ['vless', 'vmess', 'trojan', 'ss'];

function b64decode(input) {
  let s = String(input).trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
}

function looksLikeBase64(text) {
  const s = String(text).trim().replace(/\s+/g, '');
  return s.length > 0 && s.length % 4 !== 1 && /^[A-Za-z0-9+/=_-]+$/.test(s);
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function parseVmess(raw) {
  const data = JSON.parse(b64decode(raw.slice('vmess://'.length)));
  const tls = String(data.tls || '').toLowerCase();
  return {
    name: data.ps || `${data.add}:${data.port}`,
    protocol: 'vmess',
    address: String(data.add || ''),
    port: Number(data.port),
    uuid: data.id,
    alterId: Number(data.aid || 0),
    cipher: data.scy || 'auto',
    network: data.net || 'tcp',
    headerType: data.type || 'none',
    security: tls === 'tls' || tls === 'reality' ? tls : 'none',
    sni: data.sni || '',
    host: data.host || '',
    path: data.path || '',
    alpn: data.alpn || '',
    fingerprint: data.fp || '',
    serviceName: data.net === 'grpc' ? (data.path || '') : '',
    allowInsecure: false
  };
}

function parseShadowsocks(raw) {
  // Accept both SIP002 (ss://base64(method:pass)@host:port#name) and legacy (ss://base64(method:pass@host:port)#name).
  const hashAt = raw.indexOf('#');
  const name = hashAt >= 0 ? safeDecode(raw.slice(hashAt + 1)) : '';
  let body = raw.slice('ss://'.length, hashAt >= 0 ? hashAt : undefined);
  const queryAt = body.indexOf('?');
  if (queryAt >= 0) body = body.slice(0, queryAt);
  body = body.replace(/\/$/, '');
  if (!body.includes('@')) body = b64decode(body);
  const at = body.lastIndexOf('@');
  if (at < 0) throw Error('Invalid Shadowsocks link.');
  let userInfo = safeDecode(body.slice(0, at));
  const endpoint = new URL(`http://${body.slice(at + 1)}`);
  if (!userInfo.includes(':')) userInfo = b64decode(userInfo);
  const split = userInfo.indexOf(':');
  const address = endpoint.hostname.replace(/^\[|\]$/g, '');
  const port = Number(endpoint.port);
  return {
    name: name || `${address}:${port}`,
    protocol: 'ss',
    address,
    port,
    method: userInfo.slice(0, split),
    password: userInfo.slice(split + 1),
    network: 'tcp',
    security: 'none'
  };
}

function parseUrlLink(raw) {
  const u = new URL(raw);
  const protocol = u.protocol.slice(0, -1).toLowerCase();
  const q = u.searchParams;
  const address = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || 443);
  const credential = safeDecode(u.username);
  return {
    name: safeDecode(u.hash.slice(1)) || `${address}:${port}`,
    protocol,
    address,
    port,
    uuid: protocol === 'vless' ? credential : undefined,
    password: protocol === 'trojan' ? credential : undefined,
    encryption: q.get('encryption') || 'none',
    flow: q.get('flow') || '',
    network: (q.get('type') || 'tcp').toLowerCase(),
    headerType: q.get('headerType') || 'none',
    security: (q.get('security') || (protocol === 'trojan' ? 'tls' : 'none')).toLowerCase(),
    sni: q.get('sni') || q.get('peer') || '',
    host: q.get('host') || '',
    path: q.get('path') || '',
    alpn: q.get('alpn') || '',
    fingerprint: q.get('fp') || '',
    publicKey: q.get('pbk') || '',
    shortId: q.get('sid') || '',
    spiderX: q.get('spx') || '',
    serviceName: q.get('serviceName') || '',
    mode: q.get('mode') || '',
    allowInsecure: ['1', 'true'].includes(String(q.get('allowInsecure') || q.get('insecure')).toLowerCase())
  };
}

function parseLink(raw) {
  raw = String(raw).trim();
  const scheme = raw.slice(0, raw.indexOf('://')).toLowerCase();
  if (!SCHEMES.includes(scheme)) throw Error('Unsupported link type.');
  let profile;
  if (scheme === 'vmess') profile = parseVmess(raw);
  else if (scheme === 'ss') profile = parseShadowsocks(raw);
  else profile = parseUrlLink(raw);
  if (!profile.address || !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) {
    throw Error('Link has no valid address or port.');
  }
  if ((profile.protocol === 'vless' || profile.protocol === 'vmess') && !profile.uuid) throw Error('Link has no user id.');
  profile.link = raw;
  return profile;
}

// Accepts a raw xray/v2ray JSON config and keeps its outbounds as a "custom" profile.
function parseJsonConfig(text, fallbackName) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const configs = Array.isArray(data) ? data : [data];
  const result = [];
  for (const cfg of configs) {
    if (!cfg || !Array.isArray(cfg.outbounds) || !cfg.outbounds.length) continue;
    const main = cfg.outbounds.find(o => !['freedom', 'blackhole', 'dns'].includes(o.protocol)) || cfg.outbounds[0];
    const vnext = main.settings?.vnext?.[0] || main.settings?.servers?.[0] || {};
    result.push({
      name: cfg.remarks || fallbackName || `${main.protocol} config`,
      protocol: 'custom',
      address: vnext.address || '',
      port: Number(vnext.port) || 0,
      network: main.streamSettings?.network || 'tcp',
      security: main.streamSettings?.security || 'none',
      config: cfg
    });
  }
  return result.length ? result : null;
}

// Parses anything a user may paste: links, a base64 subscription body, or a JSON config.
function parseMany(text, fallbackName) {
  let content = String(text || '').trim();
  if (!content) return [];
  if (content.startsWith('{') || content.startsWith('[')) {
    const json = parseJsonConfig(content, fallbackName);
    if (json) return json;
  }
  if (!/:\/\//.test(content) && looksLikeBase64(content)) {
    try { content = b64decode(content); } catch { /* keep as is */ }
  }
  const found = [];
  for (const line of content.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean)) {
    if (!/^(vless|vmess|trojan|ss):\/\//i.test(line)) continue;
    try { found.push(parseLink(line)); } catch (e) { /* skip invalid lines */ }
  }
  return found;
}

// Parses the "subscription-userinfo" header: upload=1; download=2; total=3; expire=1700000000
function parseUserInfo(header) {
  if (!header) return null;
  const info = {};
  for (const part of String(header).split(';')) {
    const [k, v] = part.split('=').map(s => s && s.trim());
    if (k && v && /^\d+$/.test(v)) info[k.toLowerCase()] = Number(v);
  }
  return Object.keys(info).length ? info : null;
}

module.exports = { parseLink, parseMany, parseUserInfo, b64decode };
