// Ashen Oath — preload bridge between the game page and the desktop updater (electron/updater.js).
// Plain CommonJS because sandboxed preloads cannot be ES modules.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('AshenOathUpdater', {
  getState: () => ipcRenderer.invoke('updater:get-state'),
  check: () => ipcRenderer.invoke('updater:check'),
  install: (relaunch) => ipcRenderer.invoke('updater:install', !!relaunch),
  openRelease: () => ipcRenderer.invoke('updater:open-release'),
  onState: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('updater:state', handler);
    return () => ipcRenderer.removeListener('updater:state', handler);
  },
});
