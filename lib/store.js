'use strict';
// Small JSON store kept in the user's AppData folder.

const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  mode: 'proxy',            // proxy (system proxy) | tun | manual
  routing: 'smart',         // global | smart (bypass Iran) | direct
  socksPort: 10808,
  httpPort: 10809,
  allowLan: false,
  blockAds: false,
  killSwitch: false,
  hotspot: false,
  dns: ['1.1.1.1', '8.8.8.8'],
  rules: { direct: [], proxy: [], block: [] },
  logLevel: 'warning',
  theme: 'system',          // system | light | dark
  glassTint: 'graphite',
  glassDepth: 'balanced',
  launchAtLogin: false,
  connectOnLaunch: false,
  closeToTray: true,
  macKeepRunning: false,
  autoUpdateSubs: true,
  autoUpdate: true,
  pingUrl: 'https://www.gstatic.com/generate_204'
};

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'nexv-data.json');
    this.data = this.load();
  }

  load() {
    let data = {};
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    data.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    data.settings.rules = { ...DEFAULT_SETTINGS.rules, ...(data.settings.rules || {}) };
    data.profiles = Array.isArray(data.profiles) ? data.profiles : [];
    data.subscriptions = Array.isArray(data.subscriptions) ? data.subscriptions : [];
    data.selectedId = data.selectedId || null;
    data.state = data.state || {};
    // Migrate profiles saved by NEXV Ray 2.0.
    const legacy = path.join(this.dir, 'profiles.json');
    if (!data.migrated && fs.existsSync(legacy)) {
      try {
        for (const p of JSON.parse(fs.readFileSync(legacy, 'utf8'))) data.profiles.push({ ...p, subId: null });
      } catch { /* ignore broken legacy file */ }
      data.migrated = true;
    }
    return data;
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  get settings() { return this.data.settings; }
  get profiles() { return this.data.profiles; }
  get subscriptions() { return this.data.subscriptions; }
}

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

module.exports = { Store, DEFAULT_SETTINGS, newId };
