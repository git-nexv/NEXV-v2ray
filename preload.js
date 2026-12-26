'use strict';
const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.value;
}
const on = channel => callback => {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('nexv', {
  getState: () => call('state:get'),
  getLogs: () => call('logs:get'),
  clearLogs: () => call('logs:clear'),
  connect: id => call('core:connect', id),
  disconnect: () => call('core:disconnect'),
  toggle: () => call('core:toggle'),
  realDelay: () => call('core:realDelay'),
  addInput: text => call('profiles:add', text),
  importClipboard: () => call('profiles:clipboard'),
  importFile: () => call('profiles:importFile'),
  select: id => call('profiles:select', id),
  rename: (id, name) => call('profiles:rename', id, name),
  remove: ids => call('profiles:delete', ids),
  copyLink: id => call('profiles:copy', id),
  ping: ids => call('profiles:ping', ids),
  updateSubs: id => call('subs:update', id),
  renameSub: (id, name) => call('subs:rename', id, name),
  deleteSub: id => call('subs:delete', id),
  copySub: id => call('subs:copy', id),
  updateSettings: patch => call('settings:update', patch),
  openSharing: () => call('app:openSharing'),
  openExternal: url => call('app:openExternal', url),
  openData: () => call('app:openData'),
  copy: text => call('app:copy', text),
  coreVersion: () => call('app:coreVersion'),
  checkUpdate: () => call('update:check'),
  installUpdate: () => call('update:install'),
  onUpdate: on('update'),
  minimize: () => call('win:minimize'),
  maximize: () => call('win:maximize'),
  close: () => call('win:close'),
  onMaximized: on('maximized'),
  onState: on('state'),
  onStatus: on('status'),
  onTraffic: on('traffic'),
  onPing: on('ping'),
  onLog: on('log'),
  onToast: on('toast'),
  onTheme: on('theme')
});
