'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseLink, parseMany, parseUserInfo } = require('../lib/parser');
const { buildConfig } = require('../lib/xray-config');
const { DEFAULT_SETTINGS } = require('../lib/store');

const UUID = '11111111-2222-3333-4444-555555555555';
const reality = `vless://${UUID}@example.com:443?type=tcp&security=reality&pbk=PUBKEY&sid=ab12&sni=www.microsoft.com&fp=chrome&flow=xtls-rprx-vision#My%20Reality`;
const ws = `vless://${UUID}@cdn.example.com:443?type=ws&security=tls&path=%2Fws&host=cdn.example.com#WS`;
const vmess = 'vmess://' + Buffer.from(JSON.stringify({ v: '2', ps: 'VM 1', add: '1.2.3.4', port: '8080', id: UUID, aid: '0', net: 'ws', path: '/v', host: 'h.example.com', tls: '' })).toString('base64');
const trojan = 'trojan://secret@t.example.com:443?sni=t.example.com#Trojan';
const ssSip002 = 'ss://' + Buffer.from('chacha20-ietf-poly1305:pass').toString('base64url') + '@5.6.7.8:8388#SS%201';
const ssLegacy = 'ss://' + Buffer.from('aes-256-gcm:p@ss@9.9.9.9:443').toString('base64') + '#Legacy';

test('parses VLESS REALITY', () => {
  const p = parseLink(reality);
  assert.equal(p.name, 'My Reality');
  assert.equal(p.security, 'reality');
  assert.equal(p.publicKey, 'PUBKEY');
  assert.equal(p.flow, 'xtls-rprx-vision');
  assert.equal(p.port, 443);
});

test('parses VMess, Trojan and both Shadowsocks formats', () => {
  assert.equal(parseLink(vmess).network, 'ws');
  assert.equal(parseLink(vmess).security, 'none');
  assert.equal(parseLink(trojan).security, 'tls');
  assert.equal(parseLink(trojan).password, 'secret');
  const a = parseLink(ssSip002);
  assert.deepEqual([a.method, a.password, a.address, a.port, a.name], ['chacha20-ietf-poly1305', 'pass', '5.6.7.8', 8388, 'SS 1']);
  const b = parseLink(ssLegacy);
  assert.deepEqual([b.method, b.password, b.address, b.port], ['aes-256-gcm', 'p@ss', '9.9.9.9', 443]);
});

test('parses a base64 subscription body and skips junk', () => {
  const body = Buffer.from([reality, 'not a link', vmess, 'vless://broken'].join('\n')).toString('base64');
  const list = parseMany(body);
  assert.equal(list.length, 2);
});

test('parses a JSON config as a custom profile', () => {
  const list = parseMany(JSON.stringify({ remarks: 'Mine', outbounds: [{ protocol: 'vless', settings: { vnext: [{ address: 'x.com', port: 443 }] } }, { protocol: 'freedom' }] }));
  assert.equal(list[0].protocol, 'custom');
  assert.equal(list[0].name, 'Mine');
});

test('parses subscription-userinfo header', () => {
  assert.deepEqual(parseUserInfo('upload=10; download=20; total=100; expire=1700000000'), { upload: 10, download: 20, total: 100, expire: 1700000000 });
});

test('builds a config with stats, routing and TUN interface binding', () => {
  const s = { ...DEFAULT_SETTINGS, routing: 'smart', blockAds: true, rules: { direct: ['example.ir', '10.0.0.0/8'], proxy: ['geosite:google'], block: [] } };
  const cfg = buildConfig(parseLink(ws), s, { apiPort: 12345, tun: true, iface: 'Wi-Fi', resolvedAddress: '1.1.1.1' });
  const proxy = cfg.outbounds[0];
  assert.equal(proxy.settings.vnext[0].address, '1.1.1.1');
  assert.equal(proxy.streamSettings.tlsSettings.serverName, 'cdn.example.com');
  assert.equal(proxy.streamSettings.sockopt.interface, 'Wi-Fi');
  assert.equal(cfg.outbounds[1].streamSettings.sockopt.interface, 'Wi-Fi');
  assert.ok(cfg.routing.rules.some(r => r.domain?.includes('domain:example.ir') && r.outboundTag === 'direct'));
  assert.ok(cfg.routing.rules.some(r => r.ip?.includes('10.0.0.0/8')));
  assert.ok(cfg.routing.rules.some(r => r.ip?.includes('geoip:ir')));
  assert.equal(cfg.routing.rules.at(-1).outboundTag, 'proxy');
  assert.ok(cfg.inbounds.some(i => i.tag === 'api' && i.port === 12345));
});

test('Shadowsocks profiles use the shadowsocks outbound protocol', () => {
  const cfg = buildConfig(parseLink(ssSip002), DEFAULT_SETTINGS);
  assert.equal(cfg.outbounds[0].protocol, 'shadowsocks');
});

test('direct routing sends the catch-all rule to the direct outbound', () => {
  const cfg = buildConfig(parseLink(trojan), { ...DEFAULT_SETTINGS, routing: 'direct' });
  assert.equal(cfg.routing.rules.at(-1).outboundTag, 'direct');
  assert.equal(cfg.inbounds.length, 2);
});

test('hotspot mode binds the proxy inbounds to the LAN', () => {
  const cfg = buildConfig(parseLink(trojan), { ...DEFAULT_SETTINGS, hotspot: true, allowLan: true }, { apiPort: 1, lan: true });
  assert.ok(cfg.inbounds.filter(i => i.tag !== 'api').every(i => i.listen === '0.0.0.0'));
  const plain = buildConfig(parseLink(trojan), { ...DEFAULT_SETTINGS, hotspot: false, allowLan: false }, { apiPort: 1 });
  assert.ok(plain.inbounds.filter(i => i.tag !== 'api').every(i => i.listen === '127.0.0.1'));
});

test('the hotspot scripts and ICS command are present in assets/bin', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const bin = path.join(__dirname, '..', 'assets', 'bin');
  const hotspot = fs.readFileSync(path.join(bin, 'nexv-hotspot.ps1'), 'utf8');
  const ics = fs.readFileSync(path.join(bin, 'nexv-ics.ps1'), 'utf8');
  assert.match(hotspot, /GetConnectionProfiles/);
  assert.match(hotspot, /Get-HotspotGateway/);
  // TUN mode must be able to anchor the tethering NAT to the tunnel profile.
  assert.match(hotspot, /-Share/);
  assert.match(hotspot, /allowTun/);
  assert.match(ics, /EnableSharing\(0\)/);
  assert.match(ics, /EnableSharing\(1\)/);
  assert.match(ics, /Wi-Fi Direct/);
  // The script must report what actually stuck, not just exit silently.
  assert.match(ics, /ResultFile/);
  assert.match(ics, /ICS_OK/);
});

