# AJM Reborn POS — Windows Desktop Full Offline

Cabang ini menyiapkan aplikasi Windows desktop agar operasional kasir tidak membutuhkan koneksi internet setelah aplikasi selesai dipasang.

## Perilaku offline

- Database utama tetap berada di penyimpanan lokal aplikasi (localStorage pada profil Electron).
- Mode koneksi dipaksa ke **Offline** setiap kali aplikasi dibuka; transaksi, stok, pelanggan, mekanik, work order, kas/keuangan, dan laporan tetap memakai data lokal.
- Pengaturan Google Drive dan Supabase disembunyikan agar tidak ada sinkronisasi cloud yang berjalan tanpa sengaja.
- Pemeriksaan dan unduhan pembaruan otomatis di latar belakang dinonaktifkan. Pembaruan aplikasi hanya dilakukan secara manual saat pengguna memang menghendakinya.
- Electron membuat backup lokal otomatis ke folder **Documents/AJM Reborn POS/Backup**. File terbaru dan arsip harian disimpan di sana.
- Seluruh library JavaScript untuk UI, barcode/QR, scanner, Excel, PDF, dan cetak dibundel ke folder `vendor` saat proses build. Aplikasi tidak mengambil library dari CDN saat berjalan.

## Build Windows

Build membutuhkan internet hanya pada komputer/runner yang menyiapkan paket (untuk mengunduh dependensi dan library saat build), bukan pada komputer kasir saat aplikasi digunakan.

```sh
npm install
npm run build:win
```

Hasil build:
- Installer: `dist/AJM-Reborn-POS-1.0.21-x64.exe`
- Portable: `dist/AJM-Reborn-POS-Portable-1.0.21-x64.exe`

## Printer

- **Bluetooth Classic Windows:** memakai jembatan SerialPort Electron yang sudah ada. Aplikasi memprioritaskan COM5; jika COM5 tidak tersedia, pemilih port tetap digunakan. Pilih port Bluetooth **Outgoing**.
- **USB melalui QZ Tray:** jalur QZ Tray dan local print signer tetap dipertahankan. QZ Tray / AJM Auto Print Service perlu sudah terpasang di komputer.
- **Bluetooth BLE pada browser/perangkat yang mendukung Web Bluetooth:** kode dan alur yang sudah ada tidak diubah.

Catatan: build ini tidak mengganti jalur cetak dengan `window.print()` dan tidak mengubah pengaturan ukuran kertas/struk yang sudah ada.

## Catatan penting

Edisi full offline ini ditujukan untuk aplikasi Windows Electron. Google Drive, Supabase, dan auto-update latar belakang tidak aktif pada cabang ini. Pembaruan versi baru harus diunduh dan dipasang secara manual. Data lokal tetap berada pada profil aplikasi yang sama; backup JSON lokal disediakan sebagai perlindungan tambahan.
