'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('ajmDesktopPrinter', Object.freeze({
  connectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-connect'),
  writeBluetooth: bytes => ipcRenderer.invoke('ajm:bluetooth-write', Array.from(bytes)),
  disconnectBluetooth: () => ipcRenderer.invoke('ajm:bluetooth-disconnect')
}));
