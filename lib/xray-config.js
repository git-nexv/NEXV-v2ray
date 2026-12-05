'use strict';
// Builds an Xray-core JSON config from a stored profile and the user's settings.

const net = require('net');

const IRAN_DIRECT = { domains: ['geosite:category-ir', 'regexp:\\.ir$'], ips: ['geoip:ir'] };
const isIp = value => net.isIP(String(value).replace(/\/\d+$/, '')) !== 0;

// Turns user rule lines ("example.com", "geoip:ir", "10.0.0.0/8") into domain and ip lists.
function splitRules(lines) {
  const domains = [], ips = [];
  for (let raw of lines || []) {
    raw = String(raw).trim();
    if (!raw || raw.startsWith('#')) continue;
    if (raw.startsWith('geoip:') || isIp(raw)) ips.push(raw);
    else if (/^(geosite|domain|full|regexp|keyword|ext):/.test(raw)) domains.push(raw);
    else domains.push(`domain:${raw.replace(/^\*\./, '')}`);
  }
  return { domains, ips };
}

function addRules(rules, list, outboundTag) {
  const { domains, ips } = splitRules(list);
  if (domains.length) rules.push({ type: 'field', domain: domains, outboundTag });
  if (ips.length) rules.push({ type: 'field', ip: ips, outboundTag });
}

function streamSettings(p, opts) {
  const network = p.network || 'tcp';
  const security = p.security || 'none';
  const original = p.address;
  const fallbackName = !isIp(original) ? original : '';
  const stream = { network, security };
  const alpn = p.alpn ? String(p.alpn).split(',').map(s => s.trim()).filter(Boolean) : undefined;

  if (security === 'tls') {
    stream.tlsSettings = {
      serverName: p.sni || p.host || fallbackName,
      fingerprint: p.fingerprint || 'chrome',
      allowInsecure: !!p.allowInsecure,
      ...(alpn ? { alpn } : {})
    };
  } else if (security === 'reality') {
    stream.realitySettings = {
      serverName: p.sni || fallbackName,
      fingerprint: p.fingerprint || 'chrome',
      publicKey: p.publicKey,
      shortId: p.shortId || '',
      spiderX: p.spiderX || ''
    };
  }

  const host = p.host || (opts.resolvedAddress ? fallbackName : '');
  if (network === 'ws') stream.wsSettings = { path: p.path || '/', ...(host ? { headers: { Host: host } } : {}) };
  if (network === 'grpc') stream.grpcSettings = { serviceName: p.serviceName || '', multiMode: p.mode === 'multi' };
  if (network === 'httpupgrade') stream.httpupgradeSettings = { path: p.path || '/', host };
  if (network === 'xhttp' || network === 'splithttp') {
    stream.network = 'xhttp';
    stream.xhttpSettings = { path: p.path || '/', host, ...(p.mode ? { mode: p.mode } : {}) };
  }
  if (network === 'h2' || network === 'http') {
    stream.network = 'http';
    stream.httpSettings = { path: p.path || '/', ...(host ? { host: host.split(',').map(s => s.trim()) } : {}) };
  }
  if (network === 'tcp' && p.headerType === 'http') {
    stream.tcpSettings = {
      header: {
        type: 'http',
        request: { path: (p.path || '/').split(','), headers: host ? { Host: host.split(',') } : {} }
      }
    };
  }
  return stream;
}

function buildOutbound(p, opts) {
  const address = opts.resolvedAddress || p.address;
  const protocol = p.protocol === 'ss' ? 'shadowsocks' : p.protocol;
  const outbound = { tag: 'proxy', protocol, settings: {}, streamSettings: streamSettings(p, opts) };
  if (p.protocol === 'vless') {
    outbound.settings.vnext = [{ address, port: p.port, users: [{ id: p.uuid, encryption: p.encryption || 'none', ...(p.flow ? { flow: p.flow } : {}) }] }];
  } else if (p.protocol === 'vmess') {
    outbound.settings.vnext = [{ address, port: p.port, users: [{ id: p.uuid, alterId: p.alterId || 0, security: p.cipher || 'auto' }] }];
  } else if (p.protocol === 'trojan') {
    outbound.settings.servers = [{ address, port: p.port, password: p.password }];
  } else if (p.protocol === 'ss') {
    outbound.settings.servers = [{ address, port: p.port, method: p.method, password: p.password }];
  } else {
    throw Error(`Unsupported protocol: ${p.protocol}`);
  }
  return outbound;
}

function customOutbounds(p) {
  const outbounds = JSON.parse(JSON.stringify(p.config.outbounds));
  const main = outbounds.find(o => !['freedom', 'blackhole', 'dns'].includes(o.protocol)) || outbounds[0];
  main.tag = 'proxy';
  outbounds.splice(outbounds.indexOf(main), 1);
  return [main, ...outbounds.filter(o => o.tag !== 'direct' && o.tag !== 'block')];
}

function bindInterface(outbound, iface) {
  outbound.streamSettings = outbound.streamSettings || {};
  outbound.streamSettings.sockopt = { ...(outbound.streamSettings.sockopt || {}), interface: iface };
}

/**
 * @param profile stored profile
 * @param s settings: { socksPort, httpPort, allowLan, routing, blockAds, rules, dns, logLevel }
 * @param opts { apiPort, tun: bool, iface: physical interface alias, resolvedAddress }
 */
function buildConfig(profile, s, opts = {}) {
  const listen = s.allowLan || opts.lan ? '0.0.0.0' : '127.0.0.1';
  const sniffing = { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true };
  const proxy = profile.protocol === 'custom' ? customOutbounds(profile) : [buildOutbound(profile, opts)];
  const direct = { tag: 'direct', protocol: 'freedom', settings: { domainStrategy: 'UseIP' } };
  const block = { tag: 'block', protocol: 'blackhole', settings: {} };
  if (opts.tun && opts.iface) {
    bindInterface(proxy[0], opts.iface);
    bindInterface(direct, opts.iface);
  }

  const rules = [];
  if (opts.apiPort) rules.push({ type: 'field', inboundTag: ['api'], outboundTag: 'api' });
  addRules(rules, s.rules?.block, 'block');
  if (s.blockAds) rules.push({ type: 'field', domain: ['geosite:category-ads-all'], outboundTag: 'block' });
  addRules(rules, s.rules?.direct, 'direct');
  addRules(rules, s.rules?.proxy, 'proxy');
  rules.push({ type: 'field', ip: ['geoip:private'], outboundTag: 'direct' });
  if (s.routing === 'smart') {
    rules.push({ type: 'field', domain: IRAN_DIRECT.domains, outboundTag: 'direct' });
    rules.push({ type: 'field', ip: IRAN_DIRECT.ips, outboundTag: 'direct' });
  }
  if (s.routing === 'direct') rules.push({ type: 'field', network: 'tcp,udp', outboundTag: 'direct' });
  else rules.push({ type: 'field', network: 'tcp,udp', outboundTag: 'proxy' });

  const inbounds = [
    { tag: 'socks-in', listen, port: s.socksPort, protocol: 'socks', settings: { auth: 'noauth', udp: true }, sniffing },
    { tag: 'http-in', listen, port: s.httpPort, protocol: 'http', settings: {}, sniffing }
  ];
  const config = {
    log: { loglevel: s.logLevel || 'warning' },
    dns: { servers: (s.dns && s.dns.length ? s.dns : ['1.1.1.1', '8.8.8.8']) },
    inbounds,
    outbounds: [...proxy, direct, block],
    routing: { domainStrategy: s.routing === 'smart' ? 'IPIfNonMatch' : 'AsIs', rules }
  };
  if (opts.apiPort) {
    inbounds.push({ tag: 'api', listen: '127.0.0.1', port: opts.apiPort, protocol: 'dokodemo-door', settings: { address: '127.0.0.1' } });
    config.api = { tag: 'api', services: ['StatsService'] };
    config.stats = {};
    config.policy = { system: { statsOutboundUplink: true, statsOutboundDownlink: true } };
  }
  return config;
}

// One Xray instance that exposes a separate local HTTP port per profile, for real latency tests.
function buildTestConfig(items, opts = {}) {
  const inbounds = [], outbounds = [], rules = [];
  items.forEach(({ profile, port, resolvedAddress }, i) => {
    let out;
    try {
      out = profile.protocol === 'custom' ? customOutbounds(profile)[0] : buildOutbound(profile, { resolvedAddress });
    } catch { return; }
    out = { ...out, tag: `p${i}` };
    if (opts.iface) bindInterface(out, opts.iface);
    inbounds.push({ tag: `in${i}`, listen: '127.0.0.1', port, protocol: 'http', settings: {} });
    outbounds.push(out);
    rules.push({ type: 'field', inboundTag: [`in${i}`], outboundTag: `p${i}` });
  });
  outbounds.push({ tag: 'block', protocol: 'blackhole', settings: {} });
  return { log: { loglevel: 'none' }, dns: { servers: ['1.1.1.1', '8.8.8.8'] }, inbounds, outbounds, routing: { rules } };
}

module.exports = { buildConfig, buildTestConfig, splitRules };
