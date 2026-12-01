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
let bluetoothWriteQueue = Promise.resolve();
let bluetoothLastError = null;
let backupCloseInProgress = false;
let allowWindowClose = false;

// Save periodic and shutdown snapshots outside the Electron profile.
ipcMain.handle('ajm:write-local-backup', async (event, rawSnapshot) => {
  if (!event.sender || !mainWindow || event.sender.id !== mainWindow.webContents.id) throw new Error('Permintaan backup tidak valid.');
  if (typeof rawSnapshot !== 'string' || rawSnapshot.length > 100 * 1024 * 1024) throw new Error('Data backup tidak valid atau terlalu besar.');
  const data = JSON.parse(rawSnapshot);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Format data backup tidak valid.');
  const backupDir = path.join(app.getPath('documents'), 'AJM Reborn POS', 'Backup');
  await fs.promises.mkdir(backupDir, { recursive: true });
  const now = new Date();
  const day = [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('-');
  const backup = { application: 'AJM Reborn POS', backupVersion: 2, createdAt: now.toISOString(), source: 'localStorage', data };
  const json = JSON.stringify(backup, null, 2);
  const writeAtomic = async target => {
    const temp = target + '.tmp-' + process.pid;
    await fs.promises.writeFile(temp, json, { encoding: 'utf8' });
    await fs.promises.rename(temp, target);
  };
  const latestPath = path.join(backupDir, 'AJM-Backup-Terbaru.json');
  const dailyPath = path.join(backupDir, 'AJM-Backup-' + day + '.json');
  await writeAtomic(latestPath);
  await writeAtomic(dailyPath);

  // Retain today's archive and the previous 29 calendar days (30 daily files max).
  // The latest backup is kept separately and is never removed by this cleanup.
  const retentionCutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  retentionCutoff.setDate(retentionCutoff.getDate() - 29);
  const cutoffDay = [
    retentionCutoff.getFullYear(),
    String(retentionCutoff.getMonth() + 1).padStart(2, '0'),
    String(retentionCutoff.getDate()).padStart(2, '0')
  ].join('-');
  try {
    const entries = await fs.promises.readdir(backupDir, { withFileTypes: true });
    const expiredDailyBackups = entries.filter(entry => {
      if (!entry.isFile()) return false;
      const match = /^AJM-Backup-(\d{4}-\d{2}-\d{2})\.json$/.exec(entry.name);
      return Boolean(match && match[1] < cutoffDay);
    });
    await Promise.all(expiredDailyBackups.map(entry =>
      fs.promises.unlink(path.join(backupDir, entry.name)).catch(error => {
        if (error.code !== 'ENOENT') console.warn('[AJM Backup] Could not remove expired archive:', entry.name, error);
      })
    ));
  } catch (error) {
    // Cleanup must never prevent a successful new backup.
    console.warn('[AJM Backup] Retention cleanup failed:', error);
  }

  return { success: true, filePath: latestPath, dailyPath, createdAt: backup.createdAt };
});

function requestLocalQZSigner(route, method = 'GET', payload = null) {
  return new Promise((resolve, reject) => {
    const body = payload === null ? null : Buffer.from(JSON.stringify(payload), 'utf8');
    const request = http.request({
      hostname: APP_HOST,
      port: 18777,
      path: route,
      method,
      timeout: 10000,
      headers: body ? {
        'Content-Type': 'application/json',
        'Content-Length': body.length
      } : {}
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const result = Buffer.concat(chunks).toString('utf8').trim();
        if ((response.statusCode || 500) < 200 || (response.statusCode || 500) >= 300) {
          reject(new Error(result || 'Layanan QZ signer mengembalikan HTTP ' + response.statusCode));
          return;
        }
        if (!result) {
          reject(new Error('Layanan QZ signer memberikan respons kosong untuk ' + route));
          return;
        }
        resolve(result);
      });
    });
    request.on('timeout', () => request.destroy(new Error('Waktu tunggu layanan QZ signer habis. Pastikan AJM Auto Print Service berjalan.')));
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

ipcMain.handle('ajm:qz-signer-certificate', async event => {
  if (!event.sender || !mainWindow || event.sender.id !== mainWindow.webContents.id) {
    throw new Error('Permintaan sertifikat QZ tidak valid.');
  }
  return requestLocalQZSigner('/certificate', 'GET');
});

ipcMain.handle('ajm:qz-signer-sign', async (event, toSign) => {
  if (!event.sender || !mainWindow || event.sender.id !== mainWindow.webContents.id) {
    throw new Error('Permintaan tanda tangan QZ tidak valid.');
  }
  if (typeof toSign !== 'string' || !toSign.length || toSign.length > 1000000) {
    throw new Error('Data yang akan ditandatangani tidak valid.');
  }
  return requestLocalQZSigner('/sign', 'POST', { toSign });
});

ipcMain.handle('ajm:check-for-updates', async (event) => {
  if (!event.sender || !mainWindow || event.sender.id !== mainWindow.webContents.id) throw new Error('Permintaan pemeriksaan update tidak valid.');
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) {
    return { supported: false, currentVersion: app.getVersion(), message: 'Pemeriksaan update otomatis hanya tersedia pada aplikasi Windows Installer.' };
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    return {
      supported: true,
      currentVersion: app.getVersion(),
      updateAvailable: Boolean(result && result.updateInfo && result.updateInfo.version && result.updateInfo.version !== app.getVersion()),
      version: result && result.updateInfo ? result.updateInfo.version : null
    };
  } catch (error) {
    return { supported: true, currentVersion: app.getVersion(), error: error && error.message ? error.message : String(error) };
  }
});

ipcMain.handle('ajm:bluetooth-connect', async () => {
  const allPorts = (await SerialPort.list()).filter(p => /^COM\d+$/i.test(p.path));
  const bluetoothPorts = allPorts.filter(p => {
    const meta = [p.friendlyName, p.manufacturer, p.pnpId].filter(Boolean).join(' ');
    return /bluetooth|bthenum|bthmodem|standard serial over bluetooth/i.test(meta);
  });
  const ports = bluetoothPorts.length ? bluetoothPorts : allPorts;

  if (!ports.length) {
    throw new Error('Windows belum menyediakan port serial Bluetooth. Pasangkan printer di Settings > Bluetooth & devices, lalu buat COM Port jenis Outgoing di More Bluetooth settings > COM Ports.');
  }

  const describe = p => {
    const meta = [p.friendlyName, p.manufacturer].filter(Boolean).join(' / ');
    const pnp = p.pnpId ? ' [' + p.pnpId + ']' : '';
    return p.path + (meta ? ' — ' + meta : '') + pnp;
  };
  const labels = ports.map(describe);
  labels.push('Batal');

  const choice = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Pilih Bluetooth Printer (Outgoing)',
    message: 'Pilih COM Port Bluetooth jenis OUTGOING untuk printer. Jangan pilih Incoming. Jika muncul Access denied, port sedang dipakai aplikasi lain atau port yang dipilih bukan Outgoing.',
    detail: 'Tutup aplikasi printer/serial lain sebelum menghubungkan.',
    buttons: labels,
    cancelId: labels.length - 1,
    defaultId: 0,
    noLink: true
  });
  if (choice.response >= ports.length) return null;

  if (bluetoothSerialPort?.isOpen) {
    const previousPort = bluetoothSerialPort;
    bluetoothSerialPort = null;
    await new Promise(resolve => {
      try { previousPort.close(() => resolve()); }
      catch (error) { console.warn('[AJM Bluetooth] Close previous port:', error); resolve(); }
    });
  }

  const selected = ports[choice.response];
  const port = new SerialPort({
    path: selected.path,
    baudRate: 9600,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    rtscts: false,
    autoOpen: false,
    highWaterMark: 4096
  });

  bluetoothLastError = null;
  bluetoothWriteQueue = Promise.resolve();
  port.on('error', error => {
    bluetoothLastError = error;
    console.error('[AJM Bluetooth] Serial port error:', error);
    if (bluetoothSerialPort === port && !port.isOpen) bluetoothSerialPort = null;
  });
  port.on('close', () => {
    if (bluetoothSerialPort === port) bluetoothSerialPort = null;
  });

  const openPort = () => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Waktu membuka ' + selected.path + ' habis.')), 12000);
    port.open(error => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    });
  });

  try {
    await openPort();
  } catch (firstError) {
    const message = String(firstError?.message || firstError);
    try {
      if (port.isOpen) await new Promise(resolve => port.close(() => resolve()));
    } catch (_) {}
    if (/access denied|拒绝访问|permission denied|busy|in use/i.test(message)) {
      throw new Error(
        'Windows menolak akses ke ' + selected.path + '. Ini biasanya karena port sedang dipakai aplikasi lain atau yang dipilih adalah COM Incoming. ' +
        'Tutup aplikasi printer lain, lalu di Windows buka Settings > Bluetooth & devices > Devices > More Bluetooth settings > COM Ports. ' +
        'Pastikan printer memiliki port Outgoing, lalu pilih port Outgoing itu di AJM.'
      );
    }
    throw new Error('Gagal membuka ' + selected.path + ': ' + message);
  }

  bluetoothSerialPort = port;
  return { path: selected.path, name: selected.friendlyName || selected.manufacturer || selected.path };
});

ipcMain.handle('ajm:bluetooth-write', async (_event, bytes) => {
  if (!bluetoothSerialPort?.isOpen) throw new Error('Printer Bluetooth belum terhubung.');
  if (!Array.isArray(bytes) && !Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new Error('Data cetak Bluetooth tidak valid.');
  }

  const data = Buffer.from(bytes);
  if (!data.length) return true;
  const port = bluetoothSerialPort;

  const task = bluetoothWriteQueue.then(() => new Promise((resolve, reject) => {
    if (bluetoothSerialPort !== port || !port.isOpen) {
      reject(new Error('Koneksi Bluetooth terputus sebelum data dikirim.'));
      return;
    }
    try {
      port.write(data, error => error ? reject(error) : resolve());
    } catch (error) {
      reject(error);
    }
  }));

  bluetoothWriteQueue = task.catch(() => {});
  await task;
  return true;
});

ipcMain.handle('ajm:bluetooth-disconnect', async () => {
  const port = bluetoothSerialPort;
  bluetoothSerialPort = null;
  if (port?.isOpen) {
    await bluetoothWriteQueue.catch(() => {});
    await new Promise(resolve => {
      try { port.close(() => resolve()); }
      catch (error) { console.warn('[AJM Bluetooth] Close error:', error); resolve(); }
    });
  }
  bluetoothLastError = null;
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

  const sendUpdateStatus = (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ajm:update-status', status);
  };

  autoUpdater.on('checking-for-update', () => sendUpdateStatus({ state: 'checking', currentVersion: app.getVersion() }));
  autoUpdater.on('update-available', (info) => sendUpdateStatus({ state: 'available', currentVersion: app.getVersion(), version: info.version }));
  autoUpdater.on('update-not-available', (info) => sendUpdateStatus({ state: 'current', currentVersion: app.getVersion(), version: info.version }));
  autoUpdater.on('download-progress', (progress) => sendUpdateStatus({ state: 'downloading', percent: Math.round(progress.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => sendUpdateStatus({ state: 'downloaded', currentVersion: app.getVersion(), version: info.version }));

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
    let completed = false;
    const finishClose = () => {
      if (completed) return;
      completed = true;
      allowWindowClose = true;
      if (win && !win.isDestroyed()) win.close();
    };
    const timeout = setTimeout(() => {
      console.warn('[AJM Backup] Final backup timed out; closing with latest periodic backup.');
      ipcMain.removeListener('ajm:local-backup-finished', onFinished);
      finishClose();
    }, 8000);
    const onFinished = (_event, result) => {
      clearTimeout(timeout);
      if (result && result.success) console.info('[AJM Backup] Final backup saved:', result.filePath);
      else console.error('[AJM Backup] Final backup failed:', result && result.error);
      finishClose();
    };
    ipcMain.once('ajm:local-backup-finished', onFinished);
    try { win.webContents.send('ajm:request-local-backup'); }
    catch (error) {
      clearTimeout(timeout);
      ipcMain.removeListener('ajm:local-backup-finished', onFinished);
      console.error('[AJM Backup] Could not request final snapshot:', error);
      finishClose();
    }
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
