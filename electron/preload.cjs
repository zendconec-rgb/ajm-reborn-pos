'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('ajmDesktopPrinter', Object.freeze({
  connectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-connect'),
  writeBluetooth: bytes => ipcRenderer.invoke('ajm:bluetooth-write', Array.from(bytes)),
  disconnectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-disconnect')
}));

// Electron requests a final snapshot before the window is allowed to close.
ipcRenderer.on('ajm:request-local-backup', async () => {
  try {
    const snapshot = {};
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key !== null) snapshot[key] = window.localStorage.getItem(key);
    }
    const result = await ipcRenderer.invoke('ajm:write-local-backup', JSON.stringify(snapshot));
    ipcRenderer.send('ajm:local-backup-finished', result);
  } catch (error) {
    ipcRenderer.send('ajm:local-backup-finished', {
      success: false,
      error: error && error.message ? error.message : String(error)
    });
  }
});
