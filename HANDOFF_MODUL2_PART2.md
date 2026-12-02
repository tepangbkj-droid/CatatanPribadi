# HANDOFF Modul 2 — Bagian 2 (semua sisa butir dari Bagian 1 + Modul 1 selesai)

Versi app/SW: **4.2.3**. `node tools/csp-hash.mjs --check` OK. Semua `<script>` inline, semua file Worker, `sw.js`, bmkg/cctv-public/map-pro lolos `node --check`;
`BukuKas.jsx` + hook lolos parser TypeScript (sintaks). **Belum diuji di browser/perangkat sungguhan; Java tidak disentuh dan tetap belum dikompilasi** (build APK lewat workflow dulu).

## Yang dikerjakan

1. **UI Kunci Parkir Pintar + deep link** (`index.html`)
   - Panel Kendaraan › Keamanan: saklar ON/OFF, status ("Siaga / Menunggu posisi stabil / Terkunci • radius N m • N peringatan"), chip radius 10/15/25/50/100 m, tombol "Kunci ulang titik parkir". Memakai `status.parkingLock` dan `POST /api/device/parking-lock`. Hanya tampil bila `canCommand`.
   - `?parking=1&engine=cutoff` (dari Telegram/notifikasi) → tab Kendaraan lalu langkah 1 modal Matikan Mesin. Tidak ada yang berjalan otomatis: sidik jari/TOTP tetap wajib. Akun tanpa hak perintah mendapat toast penolakan. Juga ditangani pesan SW `parking-open` bila app sudah terbuka.
2. **`sw.js`**
   - `requireInteraction: true` + getar khusus + tombol "Matikan Mesin"/"Buka Peta" untuk `kind: 'parking_lock'`.
   - **Bug yang ditemukan & diperbaiki:** ketukan notifikasi apa pun (selain SOS) dulu selalu membuka `?sos=1` (layar merah + sirene), jadi alarm parkir tidak pernah membuka `url` payload seperti yang dicatat di handoff Modul 1. Sekarang `parking_lock` punya jalur sendiri.
3. **Preset 1-tap Buku Kas — UI**
   - **Form Kas yang hidup (`index.html`, modal Tambah transaksi):** chip "Transaksi cepat" (urut favorit dari server). Nominal > 0: ketuk sekali langsung tersimpan + snackbar **Batalkan** 7 dtk; nominal 0: mengisi form lalu fokus ke Jumlah. "Kelola" (hapus preset), "Simpan isian ini sebagai preset". Fitur otomatis tersembunyi bila API 503/404 (migrasi 0010 belum jalan). `saveTransaction` kini mengembalikan id transaksi.
   - **`src/components/BukuKas.jsx`** (+ `src/hooks/useBukuKasPresets.js`, `src/utils/bukukasSummary.js`): preset lengkap (tambah/ubah/hapus, tanya nominal, Batalkan) dan **kartu ringkasan Minggu/Bulan** (masuk/keluar/selisih, rata-rata harian, perbandingan periode lalu, 3 kategori terbesar). Logika ringkasan diuji (batas minggu Senin–Minggu, kabisat, pergantian tahun).
   - ⚠ **`src/components/*.jsx` tidak terhubung ke app yang berjalan** (tak ada bundler/`package.json` di root) dan rute `/api/buku-kas` yang dipanggil hook sinkronnya **tidak ada di Worker** repo ini. Kartu ringkasan hanya ada di komponen React itu; **form Kas di `index.html` belum punya kartu ringkasan mingguan/bulanan**. Bila komponen React itu memang akan dipakai, sambungkan dulu ke backend yang ada (Firestore) atau tambahkan rute D1.
4. **Worker `family.js` — titik antrean offline Android** (saran dari Bagian 1)
   - `queued:true` memakai `clientAt` sebagai waktu fix (durasi diam/bergerak selama replay benar). Titik yang tidak lebih baru dari `fix_at` → 200 `ignored:"stale"` (posisi tidak mundur); > 7 jam → 200 `ignored:"too_old"`; `clientAt` hilang/masa depan → 400 `bad_clientAt` (Java membuang titik 400). `last_seen_at` tetap waktu server. Diuji dengan DB tiruan.
5. **UI/UX**
   - Touch target ≥ 44 px: chip/segmen kendaraan, tombol modal bawah (`#iopModal`), `.link-btn`, `.nb-x` (30→44), tombol panel cuaca/pill peta (hanya `pointer:coarse`), tombol CCTV.
   - Dark mode: `bmkg-layers.js` dan `cctv-public.js` (sebelumnya sama sekali tak sadar tema) kini punya override `html[data-theme="dark"]` + `prefers-color-scheme`; peringatan hujan inline (`#DBEAFE`) jadi kelas `.nv-rain`; `.nb-dock`/`.nb-x`.
   - Emoji → SVG: sprite baru (close, check, pause, stop-sq, expand, undo, cloud-rain, thermo, wind) dan pemetaan ✕ ✖ ✓ ✔ ✅ ⏸ ⏹ ⏳ ⏱ ⏰ ⛶ ↩ 🌦 🌧 🌡 💧 💨 🔴. **Sengaja tidak dipetakan:** emoji data pengguna (ikon kategori/tabungan, suasana hati, ikon aktivitas/peristiwa), serta 📱 💡 🧾 yang dipakai sebagai ikon kategori.

## Terapkan
```
# Worker (family.js berubah; migrasi 0010 dari Bagian 1 bila belum)
cd gps-worker && npx wrangler d1 execute gps-db --remote --file=migrations/0010_bukukas_presets.sql && npx wrangler deploy
```
Frontend: deploy seperti biasa (SW 4.2.3 mengganti cache lama). Setelah mengubah `<script>` inline lagi: `node tools/csp-hash.mjs`.

## Belum / saran
- Uji manual di perangkat: alur ketuk notifikasi parkir (app tertutup vs terbuka), preset 1-tap + Batalkan, kontras dark mode peta/CCTV.
- `.link-btn{min-height:44px}` berlaku global; periksa tampilan chip di header sempit.
- Kartu ringkasan mingguan/bulanan untuk form Kas `index.html` (lihat peringatan butir 3).
