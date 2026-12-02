'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'vendor');
fs.mkdirSync(out, { recursive: true });
const assets = [
  ['tailwind.min.js', 'https://cdn.tailwindcss.com'],
  ['lucide.min.js', 'https://unpkg.com/lucide@latest'],
  ['qz-tray.min.js', 'https://cdn.jsdelivr.net/npm/qz-tray@2.3.0/qz-tray.min.js'],
  ['qrcode.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js'],
  ['JsBarcode.all.min.js', 'https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js'],
  ['zxing-library.min.js', 'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js'],
  ['zxing-browser.min.js', 'https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/umd/index.min.js'],
  ['supabase.min.js', 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2'],
  ['xlsx.full.min.js', 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js'],
  ['html2canvas.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js'],
  ['jspdf.umd.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js']
];
function download(url, destination, redirects = 5) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    client.get(url, response => {
      if ([301,302,303,307,308].includes(response.statusCode) && response.headers.location && redirects) {
        response.resume(); return resolve(download(new URL(response.headers.location, url).toString(), destination, redirects - 1));
      }
      if (response.statusCode !== 200) { response.resume(); return reject(new Error('HTTP ' + response.statusCode + ' for ' + url)); }
      const file = fs.createWriteStream(destination);
      response.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
    }).on('error', reject);
  });
}
(async () => {
  for (const [name, url] of assets) {
    const destination = path.join(out, name);
    await download(url, destination);
    const size = fs.statSync(destination).size;
    if (size < 1000) throw new Error('Downloaded asset is unexpectedly small: ' + name);
    console.log('Bundled', name, size, 'bytes');
  }
})().catch(error => { console.error(error); process.exit(1); });
