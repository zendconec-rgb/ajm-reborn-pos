'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ajmDesktopPrinter', Object.freeze({
  connectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-connect'),
  writeBluetooth: bytes => ipcRenderer.invoke('ajm:bluetooth-write', Array.from(bytes)),
  disconnectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-disconnect')
}));

contextBridge.exposeInMainWorld('ajmQZSigner', Object.freeze({
  getCertificate: () => ipcRenderer.invoke('ajm:qz-signer-certificate'),
  signRequest: toSign => ipcRenderer.invoke('ajm:qz-signer-sign', toSign)
}));

contextBridge.exposeInMainWorld('ajmDesktopUpdater', Object.freeze({
  checkForUpdates: () => ipcRenderer.invoke('ajm:check-for-updates'),
  onStatus: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('ajm:update-status', listener);
    return () => ipcRenderer.removeListener('ajm:update-status', listener);
  }
}));

let backupPromise = null;

function createLocalBackup() {
  // If a periodic backup is already writing, the shutdown request waits for it.
  if (backupPromise) return backupPromise;
  backupPromise = (async () => {
    const snapshot = {};
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key !== null) snapshot[key] = window.localStorage.getItem(key);
    }
    const result = await ipcRenderer.invoke('ajm:write-local-backup', JSON.stringify(snapshot));
    console.info('[AJM Backup] Backup saved:', result.filePath);
    return result;
  })();
  return backupPromise.finally(() => { backupPromise = null; });
}

ipcRenderer.on('ajm:request-local-backup', async () => {
  try {
    const result = await createLocalBackup();
    ipcRenderer.send('ajm:local-backup-finished', result);
  } catch (error) {
    console.error('[AJM Backup] Backup failed:', error);
    ipcRenderer.send('ajm:local-backup-finished', {
      success: false,
      error: error && error.message ? error.message : String(error)
    });
  }
});

// Initial backup, then a rolling snapshot every minute while the app is open.
setTimeout(() => createLocalBackup().catch(() => {}), 15000);
setInterval(() => createLocalBackup().catch(() => {}), 60 * 1000);
