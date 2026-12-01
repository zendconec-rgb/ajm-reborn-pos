'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ajmDesktopPrinter', Object.freeze({
  connectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-connect'),
  writeBluetooth: bytes => ipcRenderer.invoke('ajm:bluetooth-write', Array.from(bytes)),
  disconnectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-disconnect')
}));

let backupInProgress = false;
let backupRequestedAgain = false;

async function createLocalBackup() {
  if (backupInProgress) { backupRequestedAgain = true; return; }
  backupInProgress = true;
  try {
    const snapshot = {};
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key !== null) snapshot[key] = window.localStorage.getItem(key);
    }
    const result = await ipcRenderer.invoke('ajm:write-local-backup', JSON.stringify(snapshot));
    console.info('[AJM Backup] Backup saved:', result.filePath);
    return result;
  } catch (error) {
    console.error('[AJM Backup] Backup failed:', error);
    throw error;
  } finally {
    backupInProgress = false;
    if (backupRequestedAgain) { backupRequestedAgain = false; createLocalBackup().catch(() => {}); }
  }
}

ipcRenderer.on('ajm:request-local-backup', async () => {
  try {
    const result = await createLocalBackup();
    ipcRenderer.send('ajm:local-backup-finished', result);
  } catch (error) {
    ipcRenderer.send('ajm:local-backup-finished', { success: false, error: error && error.message ? error.message : String(error) });
  }
});

// Initial backup, then a rolling snapshot every minute while the app is open.
setTimeout(() => createLocalBackup().catch(() => {}), 15000);
setInterval(() => createLocalBackup().catch(() => {}), 60 * 1000);
