const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('apokelipsis', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (partial) => ipcRenderer.invoke('settings:set', partial),
  checkUpdates: () => ipcRenderer.invoke('update:check'),
  lookupSkin: (name) => ipcRenderer.invoke('skin:lookup', name),
  serverStatus: () => ipcRenderer.invoke('server:status'),
  chooseSkin: () => ipcRenderer.invoke('skin:choose'),
  clearSkin: () => ipcRenderer.invoke('skin:clear'),
  openFolder: () => ipcRenderer.invoke('folder:open'),
  launch: () => ipcRenderer.invoke('game:launch'),
  onProgress: (cb) => ipcRenderer.on('progress', (_e, data) => cb(data)),
  onGameError: (cb) => ipcRenderer.on('game:error', (_e, data) => cb(data))
});
