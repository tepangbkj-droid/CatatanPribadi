# Update CatatanPribadi — Modul 1 (Backend: Kunci Parkir Pintar + hardening proxy Telegram)

## Cara pasang
1. Ekstrak ZIP ke root proyek (timpa file dengan path yang sama).
2. Migrasi D1:  `cd gps-worker && npx wrangler d1 execute gps-db --remote --file=migrations/0009_parking_lock.sql`
3. Deploy worker: `npx wrangler deploy` (dari folder gps-worker) dan deploy ulang `telegram-proxy-worker.js`.
4. Telegram proxy sekarang fail-closed: pastikan 5 variabel ini terisi: ALLOW_ORIGIN, BOT_TOKEN, CHAT_ID, FIREBASE_PROJECT_ID, FAMILY_ID. Kalau ada yang kosong, worker membalas 503.

## File baru
- `gps-worker/parkinglock.js` — logika Kunci Parkir Pintar. Saklar disimpan di kv `parking_lock`. Titik parkir dikunci setelah mesin mati >= 60 dtk (rata-rata 3 sampel GPS). Alarm bila bergeser > radius (default 15 m, bisa 10–100 m) selama 2 tick berturut-turut. Jeda 3 menit antar-alarm, maks 10 alarm per sesi. Alarm dikirim lewat Web Push (VAPID), FCM native, dan Telegram, dengan tombol Buka Peta dan Matikan Mesin.
- `gps-worker/migrations/0009_parking_lock.sql` — tabel `parking_lock_events` (log kejadian).

## File diubah
- `gps-worker/smart.js` — import `parkingLockTick`, dipanggil dari `smartTick` (cron per menit), dibungkus `run()` supaya kegagalannya tidak mengganggu modul lain.
- `gps-worker/iopgps.js` — rute baru `GET/POST /api/device/parking-lock` (aksi: on / off / radius / reanchor; hanya role yang boleh perintah, rate limit 10/menit, tercatat di security audit) dan field `parkingLock` di `/api/device/status`.
- `telegram-proxy-worker.js` — fail-closed bila konfigurasi kosong, batas body JSON 16 KB, teks dipotong 4096, `reply_markup`/`message_thread_id`/`chat_id` dari klien dibuang, timeout upstream 20 dtk, header keamanan, Content-Length wajib untuk upload non-JSON.

## Temuan audit (tanpa perubahan kode)
- CSP `connect-src` di `index.html` sudah tidak memakai wildcard `https:` (daftar host eksplisit). `img-src`, `media-src`, `frame-src` masih `https:` dengan sengaja: ada >23 ribu kamera CCTV dari ratusan host, jadi tidak bisa didaftar. Risiko eksfiltrasi lewat `connect-src` sudah tertutup.
- Challenge WebAuthn sudah sekali pakai (DELETE atomik, TTL 60 dtk), dan rate limit sudah ada di endpoint perintah mesin (4/menit), SOS, dan Buku Kas. Tidak perlu diubah.
- Kunci `AIzaSy...` di `index.html` adalah Firebase Web API key (publik by design, dilindungi Firestore Rules + restriksi domain di Google Cloud). Kunci AI (Groq/OpenRouter/Gemini/Claude) diisi pengguna saat runtime, bukan tertanam.
- Tombol Telegram "Matikan Mesin" sengaja hanya membuka aplikasi (`/?parking=1&engine=cutoff`). Pemutusan mesin tetap wajib sidik jari/TOTP.

## BELUM dikerjakan — catatan handoff (lanjutkan di giliran berikutnya)
Urutan yang disarankan, tiap modul utuh:
1. **UI toggle Kunci Parkir Pintar** di panel kendaraan `index.html` (baca `status.parkingLock`, POST ke `/api/device/parking-lock`) + penanganan deep link `?parking=1&engine=cutoff` yang membuka `iopModal` Matikan Mesin. Setelah mengubah script inline: `node tools/csp-hash.mjs`.
2. **Buku Kas**: preset transaksi 1-tap + kartu ringkasan mingguan/bulanan (`gps-worker/bukukas.js`, `src/components/BukuKas.jsx`, migrasi `0010_bukukas_presets.sql`).
3. **Preview CCTV sepanjang rute + cuaca tujuan** (`valhallaRouting.js`, `map-pro.js`, `cctv-public.js`, `bmkg-layers.js`).
4. **Offline Coordinate Queue Android** (`FamilyLocationService.java`, `Store.java`).
5. **UI/UX**: sisa warna putih hardcoded di dark mode, emoji → SVG, bottom-sheet modal dengan touch target >= 44 px.
6. Opsional: `requireInteraction` untuk `kind: 'parking_lock'` di `sw.js`.

Catatan teknis: `sw.js` sudah menampilkan push `kind` non-SOS apa adanya dan membuka `url` dari payload, jadi alarm parkir muncul tanpa mengubah `sw.js`. FCM memakai channel `family_alerts` yang sudah ada.


---
## Pembaruan 4.2.3 — butir 1–6 di atas SELESAI (lihat `HANDOFF_MODUL2_PART2.md`)
UI Kunci Parkir Pintar + deep link, preset 1-tap Buku Kas (form Kas asli + komponen React), ringkasan mingguan/bulanan (komponen React), `clientAt` antrean offline di `family.js`, `requireInteraction` parking_lock + perbaikan rute klik notifikasi di `sw.js`, dark mode/touch target/emoji→SVG. Satu-satunya yang masih terbuka: kartu ringkasan untuk form Kas `index.html`.
