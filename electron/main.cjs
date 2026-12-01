'use strict';

const { app, BrowserWindow, dialog, shell, session, ipcMain } = require('electron');
const { SerialPort } = require('serialport');
const { autoUpdater } = require('electron-updater');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const APP_HOST = '127.0.0.1';
const SIGNER_HOST = 'http://127.0.0.1:18777';
let mainWindow = null;
let localServer = null;
let appOrigin = '';
let updateCheckTimer = null;
let updatePromptOpen = false;
let bluetoothSerialPort = null;
let backupCloseInProgress = false;
let allowWindowClose = false;

// Save the complete renderer localStorage snapshot into a dated JSON file.
// This runs independently of Supabase, so offline cashier data is included.
ipcMain.handle('ajm:write-local-backup', async (event, rawSnapshot) => {
  if (!event.sender || !mainWindow || event.sender.id !== mainWindow.webContents.id) {
    throw new Error('Permintaan backup tidak valid.');
  }
  if (typeof rawSnapshot !== 'string' || rawSnapshot.length > 100 * 1024 * 1024) {
    throw new Error('Data backup tidak valid atau terlalu besar.');
  }
  const data = JSON.parse(rawSnapshot);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Format data backup tidak valid.');
  }
  const backupDir = path.join(app.getPath('documents'), 'AJM Reborn POS', 'Backup');
  await fs.promises.mkdir(backupDir, { recursive: true });
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-') + '_' + [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0')
  ].join('-');
  const filePath = path.join(backupDir, 'AJM-Backup-' + stamp + '.json');
  const backup = {
    application: 'AJM Reborn POS',
    backupVersion: 1,
    createdAt: now.toISOString(),
    source: 'localStorage',
    data
  };
  await fs.promises.writeFile(filePath, JSON.stringify(backup, null, 2), { encoding: 'utf8', flag: 'wx' });
  return { success: true, filePath };
});

ipcMain.handle('ajm:bluetooth-connect', async () => {
  const ports = (await SerialPort.list()).filter(p => /^COM\d+$/i.test(p.path));
  if (!ports.length) throw new Error('Port COM Bluetooth tidak ditemukan. Pasangkan printer di Windows dan aktifkan Outgoing COM Port.');
  const labels = ports.map(p => `${p.path} — ${p.friendlyName || p.manufacturer || 'Perangkat serial'}`);
  labels.push('Batal');
  const choice = await dialog.showMessageBox(mainWindow, { type: 'question', title: 'Pilih Printer Bluetooth', message: 'Pilih port COM Bluetooth printer yang sudah dipasangkan di Windows.', buttons: labels, cancelId: labels.length - 1, defaultId: 0, noLink: true });
  if (choice.response >= ports.length) return null;
  if (bluetoothSerialPort?.isOpen) await new Promise(resolve => bluetoothSerialPort.close(() => resolve()));
  const selected = ports[choice.response];
  const port = new SerialPort({ path: selected.path, baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false });
  await new Promise((resolve, reject) => port.open(err => err ? reject(err) : resolve()));
  bluetoothSerialPort = port;
  port.on('close', () => { if (bluetoothSerialPort === port) bluetoothSerialPort = null; });
  return { path: selected.path, name: selected.friendlyName || selected.manufacturer || selected.path };
});
ipcMain.handle('ajm:bluetooth-write', async (_event, bytes) => {
  if (!bluetoothSerialPort?.isOpen) throw new Error('Printer Bluetooth belum terhubung.');
  const data = Buffer.from(bytes);
  await new Promise((resolve, reject) => bluetoothSerialPort.write(data, err => err ? reject(err) : bluetoothSerialPort.drain(drainErr => drainErr ? reject(drainErr) : resolve())));
  return true;
});
ipcMain.handle('ajm:bluetooth-disconnect', async () => {
  if (bluetoothSerialPort?.isOpen) await new Promise((resolve, reject) => bluetoothSerialPort.close(err => err ? reject(err) : resolve()));
  bluetoothSerialPort = null;
  return true;
});

function configureAutoUpdates() {
  // electron-updater supports the installed NSIS build. Portable builds remain
  // manual-update editions because they do not have a stable installation target.
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = true;
  autoUpdater.logger = console;

  autoUpdater.on('update-downloaded', async (info) => {
    if (updatePromptOpen || !mainWindow || mainWindow.isDestroyed()) return;
    updatePromptOpen = true;
    try {
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Pembaruan AJM Reborn POS siap dipasang',
        message: 'Versi ' + info.version + ' sudah berhasil diunduh.',
        detail: 'Simpan transaksi yang sedang dikerjakan. Aplikasi akan ditutup dan dibuka kembali untuk menyelesaikan pembaruan.',
        buttons: ['Pasang & Restart', 'Nanti'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      });
      if (result.response === 0) autoUpdater.quitAndInstall(false, true);
    } finally {
      updatePromptOpen = false;
    }
  });

  autoUpdater.on('error', (error) => {
    console.error('[AJM Auto Update]', error);
  });

  const check = () => {
    if (!app.isQuitting) autoUpdater.checkForUpdates().catch(error => {
      console.error('[AJM Auto Update] Check failed:', error);
    });
  };

  // Allow the POS screen to finish loading before checking in the background.
  setTimeout(check, 20000);
  updateCheckTimer = setInterval(check, 6 * 60 * 60 * 1000);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function startLocalAppServer() {
  return new Promise((resolve, reject) => {
    const htmlPath = path.join(app.getAppPath(), 'index.html');
    localServer = http.createServer((req, res) => {
      const route = (req.url || '').split('?')[0];
      if (req.method !== 'GET' || !['/', '/index.html', '/favicon.ico'].includes(route)) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        return res.end('Not found');
      }
      if (route === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });
      fs.createReadStream(htmlPath).on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end('AJM Reborn POS could not load its application file.');
      }).pipe(res);
    });
    localServer.once('error', reject);
    localServer.listen(18778, APP_HOST, () => {
      const address = localServer.address();
      appOrigin = 'http://' + APP_HOST + ':' + address.port;
      resolve(appOrigin + '/');
    });
  });
}

function configurePermissions() {
  const ses = session.defaultSession;

  // Device access is granted only for the local AJM origin and only after
  // Chromium has shown the USB/serial device picker to the user.
  if (typeof ses.setDevicePermissionHandler === 'function') {
    ses.setDevicePermissionHandler(details => {
      const origin = details && details.origin ? details.origin : '';
      const deviceType = details && details.deviceType;
      return origin.startsWith(appOrigin) && (deviceType === 'usb' || deviceType === 'serial');
    });
  }

  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = details && details.requestingUrl ? details.requestingUrl : webContents.getURL();
    const isApp = origin.startsWith(appOrigin);
    const allowed = new Set(['bluetooth', 'bluetoothScanning', 'serial', 'usb', 'notifications']);
    if (isApp && allowed.has(permission)) return callback(true);
    if (isApp && permission === 'media') {
      const types = (details && details.mediaTypes) || [];
      return callback(types.includes('video'));
    }
    callback(false);
  });

  // Existing Windows printing uses the local QZ Tray signer on port 18777.
  // Web security remains enabled; only this local signer's CORS origin is extended.
  ses.webRequest.onHeadersReceived(
    { urls: [SIGNER_HOST + '/*'] },
    (details, callback) => {
      const headers = { ...(details.responseHeaders || {}) };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'access-control-allow-origin') delete headers[key];
      }
      headers['Access-Control-Allow-Origin'] = [appOrigin];
      headers['Access-Control-Allow-Methods'] = ['GET, POST, OPTIONS'];
      headers['Access-Control-Allow-Headers'] = ['Content-Type'];
      headers['Vary'] = ['Origin'];
      callback({ responseHeaders: headers });
    }
  );
}

function attachDeviceChoosers(win) {
  const wc = win.webContents;

  wc.on('select-bluetooth-device', async (event, devices, callback) => {
    event.preventDefault();
    if (!devices || devices.length === 0) return callback('');
    const labels = devices.map(d => (d.deviceName || 'Perangkat Bluetooth') + (d.deviceId ? ' — ' + d.deviceId : ''));
    labels.push('Batal');
    const result = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Pilih Printer Bluetooth',
      message: 'Pilih perangkat Bluetooth yang ingin dihubungkan.',
      buttons: labels,
      cancelId: labels.length - 1,
      defaultId: 0,
      noLink: true
    });
    callback(result.response < devices.length ? devices[result.response].deviceId : '');
  });

  wc.on('select-usb-device', async (event, details, callback) => {
    event.preventDefault();
    const devices = (details && details.deviceList) || [];
    if (!devices.length) return callback('');
    const labels = devices.map(d => (d.productName || 'Perangkat USB') + ' — Vendor ' + (d.vendorId || '?') + ' / Produk ' + (d.productId || '?'));
    labels.push('Batal');
    const result = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Pilih Perangkat USB',
      message: 'Pilih perangkat USB yang akan digunakan.',
      buttons: labels,
      cancelId: labels.length - 1,
      defaultId: 0,
      noLink: true
    });
    callback(result.response < devices.length ? devices[result.response].deviceId : '');
  });

  wc.on('select-serial-port', async (event, portList, _webContents, callback) => {
    event.preventDefault();
    const ports = portList || [];
    if (!ports.length) return callback('');
    const labels = ports.map(p => (p.portName || 'Port serial') + (p.displayName ? ' — ' + p.displayName : ''));
    labels.push('Batal');
    const result = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Pilih Port Scanner',
      message: 'Pilih port serial untuk scanner barcode.',
      buttons: labels,
      cancelId: labels.length - 1,
      defaultId: 0,
      noLink: true
    });
    callback(result.response < ports.length ? ports[result.response].portId : '');
  });
}

async function createWindow() {
  const startUrl = await startLocalAppServer();
  configurePermissions();

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f1f5f9',
    title: 'AJM Reborn POS',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });

  attachDeviceChoosers(mainWindow);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(appOrigin)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(appOrigin)) {
      event.preventDefault();
      if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (allowWindowClose) return;
    event.preventDefault();
    if (backupCloseInProgress) return;
    backupCloseInProgress = true;
    const win = mainWindow;
    const finishClose = () => {
      allowWindowClose = true;
      if (win && !win.isDestroyed()) win.close();
    };
    const timeout = setTimeout(async () => {
      ipcMain.removeListener('ajm:local-backup-finished', onFinished);
      const choice = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Backup AJM Reborn POS',
        message: 'Backup otomatis belum selesai.',
        detail: 'Data lokal tetap berada di penyimpanan aplikasi. Anda dapat mencoba backup lagi atau menutup aplikasi tanpa membuat backup baru.',
        buttons: ['Coba Lagi', 'Tutup Tanpa Backup', 'Batal'],
        defaultId: 0,
        cancelId: 2,
        noLink: true
      });
      backupCloseInProgress = false;
      if (choice.response === 0) win.close();
      else if (choice.response === 1) finishClose();
    }, 15000);
    const onFinished = async (_event, result) => {
      clearTimeout(timeout);
      if (result && result.success) {
        console.info('[AJM Backup] Backup tersimpan:', result.filePath);
        finishClose();
        return;
      }
      const choice = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Backup AJM Reborn POS gagal',
        message: 'Backup otomatis gagal dibuat.',
        detail: (result && result.error) || 'Periksa ruang penyimpanan dan izin folder Dokumen.',
        buttons: ['Coba Lagi', 'Tutup Tanpa Backup', 'Batal'],
        defaultId: 0,
        cancelId: 2,
        noLink: true
      });
      backupCloseInProgress = false;
      if (choice.response === 0) win.close();
      else if (choice.response === 1) finishClose();
    };
    ipcMain.once('ajm:local-backup-finished', onFinished);
    win.webContents.send('ajm:request-local-backup');
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  await mainWindow.loadURL(startUrl);
}

app.whenReady().then(async () => {
  await createWindow();
  configureAutoUpdates();
}).catch(err => {
  dialog.showErrorBox('AJM Reborn POS', 'Aplikasi gagal dibuka:\n' + err.message);
  app.quit();
});

app.on('window-all-closed', () => {
  if (localServer) localServer.close();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  if (localServer) localServer.close();
  if (bluetoothSerialPort?.isOpen) { try { bluetoothSerialPort.close(); } catch (_) {} }
});
