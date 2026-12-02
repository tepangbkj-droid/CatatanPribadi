# CHANGELOG Modul 2 Final — versi app/SW 4.2.4

## File diubah
- index.html, sw.js, bmkg-layers.js
- gps-worker/: sos.js, family.js, iopgps.js, fcm.js, index.js, bmkg.js, smart.js, bukukas.js
(Tidak ada file baru, tidak ada migrasi D1 baru. `tools/csp-hash.mjs` tidak diubah, hanya dijalankan.)

## 1. Tren arus kas + header
- index.html: kartu "Tren arus kas" Minggu (Senin–Minggu) / Bulan di tab Kas: masuk, keluar, selisih, rata-rata harian pengeluaran, perbandingan % vs periode lalu, 3 kategori terbesar, grafik batang SVG (bulan + garis tren). Warna lewat variabel tema (dark/light), tanpa emoji. Logika diadaptasi dari src/utils/bukukasSummary.js (diuji: batas minggu, kabisat, pergantian tahun).
- `.link-btn` tetap min-height 44px; header `.section-head`/`.rd-h`/`.tx-preset-head` kini membungkus, judul menyusut, tombol tidak mengecil. Topbar: brand menyusut dengan ellipsis, tombol ikon 44px, di ≤380px ikon merek disembunyikan.

## 2. SOS
- Pengirim dikecualikan: Web Push (email + endpoint perangkat pengirim; `pushExcept` baru di index.js), FCM (`exclude: [uid]`), APK/GAS (`senderId`), dokumen Firestore active_sos (`senderId`, klien mengabaikan miliknya), pesan SW `sos-push` (`senderUid`), dan `/api/family/state` (`own:true`, tidak memunculkan layar darurat).
- Klien mengirim `pushEndpoint` pada POST /api/family/sos (endpoint nyata di repo ini: `/api/family/sos`, bukan `/api/sos`).
- Pemisahan jalur: SOS HP → label "HP <Nama>", `kind: family_sos`, tidak masuk `activeEmergencies` (status/notifikasi kendaraan). SOS kendaraan → hanya alarm hardware GS10G, `kind: vehicle_sos`. `/api/family/state` memisah `vehicle.emergencies` dan `familySos`. Payload membawa `sosKind`.
- Notifikasi prioritas tinggi (requireInteraction, getar, layar merah + sirene saat diketuk) memakai jalur sw.js/overlay yang sudah ada.

## 3. Briefing keberangkatan
- Kartu briefing: tombol "Ubah rute" → editor Dari / Transit / Ke (cari lokasi via Nominatim, tempat tersimpan, posisi saat ini). Disimpan lewat `POST /api/briefing` ({from,via,to} atau {reset:true}), berlaku untuk keluarga.
- Tiap titik menampilkan suhu, kondisi, kelembapan, angin (km/j + arah), peringatan hujan ±6 jam, dan catatan bila memakai data pengganti.
- bmkg.js: **bug diperbaiki** — `cached()` memanggil `ctx.waitUntil` saat ctx null (dari briefing/Cron) sehingga cuaca briefing gagal; kini aman. Fallback adm4 bertingkat: adm4 petunjuk → hasil koordinat → Nominatim zoom 14 → desa lain se-kecamatan → titik bergeser ~1,6 km → pesan "adm4 tidak ditemukan". Diuji dengan fetch tiruan.
- bmkg-layers.js: kirim lat/lon + adm4 manual sebagai petunjuk, tampilkan peringatan hujan dan catatan fallback.

## 4. Kontras & toast
- Kartu kendaraan utama di light mode: teks gelap di latar terang (sebelumnya mewarisi `color:#fff`).
- Toast dipindah ke bawah (di atas tab bar), tidak menimpa header; warna kontras tinggi terang/gelap (sebelumnya di dark mode teks putih di atas latar terang).

## 5. Versi & CSP
- sw.js VERSION dan APP_VERSION = 4.2.4. `node tools/csp-hash.mjs` lalu `--check` → OK (3 skrip inline).

## Hash CSP terbaru
- `'sha256-x/W/sfDBHIYEMRzY0McGCGw+s6pTxZeSV43wPfC/qu0='`
- `'sha256-7a0Rn4nneqmhY/eNfZXECWxOTU3WGg2JAI6VHQ2nyOk='`
- `'sha256-u7Jz9YPiQ9Z6s4s1RCwRvFDhKSHgjy5EGogOjlTUyvs='`

## Deploy
```
cd gps-worker && npx wrangler deploy
```
Frontend: salin index.html, sw.js, bmkg-layers.js ke hosting seperti biasa.

## Belum diuji
Belum diuji di browser/perangkat sungguhan. Perlu dicoba: SOS dari satu HP (pengirim tidak dialarm, anggota lain ya, app terbuka vs tertutup), simpan rute briefing, tampilan header di HP ≤360px, toast, kartu kendaraan light mode.
