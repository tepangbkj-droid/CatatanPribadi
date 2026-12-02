# CHANGELOG — Audit SOS v4.2.6

Basis: `CatatanPribadi-main (24) (29).zip` (SW 4.2.5). Fitur lama tidak diubah (Geofence Real-Time, Kunci Parkir Pintar, Briefing BMKG, Kartu Tren Arus Kas, `.tabbar`, `iopModal`, Web Push di `sw.js` tanpa `firebase-messaging-sw.js`).

## 1. SOS GPS tracker berhenti spam / nyangkut
- **Jendela waktu** (`iopgps.js` + `sosstate.js`): SOS kendaraan hanya boleh bunyi bila `alarmTime` paling lama 10 menit lalu (var `IOPGPS_SOS_WINDOW_MIN`, dijepit 5–10). Dulu 120 menit. Tanpa waktu kejadian = tidak pernah membunyikan (dulu jatuh ke `now`).
- **Dedup**: `deviceAlarmId` unik (cache isolate + `INSERT OR IGNORE`) tetap; alarm basi / sudah di-ack dicatat langsung **ditutup** (`dismissed_at`) sehingga tidak tampil "nyangkut".
- **Ack persisten di D1**: tabel baru `sos_ack_state` (`last_ack_at` + `acked_alarm_ids`). `dismissEmergency()` (tombol Telegram, `/api/device/alarms/dismiss`) dan `/api/sos/ack` mengisinya. Alarm dengan id terdaftar atau waktu ≤ `last_ack_at` tidak pernah memicu ulang.
- **Cooldown** atomik per jenis alarm, bawaan 5 menit (var `IOPGPS_SOS_COOLDOWN_MIN`, dijepit 3–5), juga untuk alarm GEO/anti-maling di `notifyAlarm()`.
- SOS aktif di layar keluarga kini berlaku maks 30 menit (var `SOS_ACTIVE_TTL_MIN`), bukan 7 hari.

## 2. Pemisahan jalur SOS + zero self-notification
- `sourceType`: `family_hp` (tombol HP) vs `vehicle_gps` (alarm hardware GS10G). Label notifikasi: `Sumber: HP <Nama>` / `Sumber: Motor GS10G`.
- `POST /api/sos` (alias `/api/family/sos`) menerima `senderUid` (selalu dari token terverifikasi), `senderDeviceId`, `pushEndpoint`, `fcmToken`.
- `sos.js`: SOS HP mengecualikan email + endpoint Web Push pengirim; `fcm.js` `broadcast()` mengecualikan uid **dan** token FCM pengirim. SOS kendaraan tidak mengecualikan siapa pun.
- Payload Web Push/FCM/Firestore `active_sos` membawa `sourceType`, `senderUid`, `senderDeviceId`.
- Android: `AppMessagingService`, `SosAlarm.isOwnSos()`, `fireSos()` dan `FamilyLocationService.sosWatch()` mengabaikan SOS bila `senderUid` = uid perangkat. `SosAlarm.markAcked()/wasAcked()` mencegah bunyi ulang id yang sudah di-ack; status Firestore `RESOLVED` kini dikenali.
- `sw.js`: identitas HP (uid/deviceId) dikirim klien ke SW; push SOS milik sendiri atau id yang sudah di-ack dibuang (notifikasi senyap yang langsung ditutup).
- Klien: pengirim kini langsung melihat layar **SOS AKTIF** (perekam video) — bukan layar/sirine penerima; tidak ada lagi `triggerEmergencyAlarm` native di HP pengirim.

## 3. Layar putih "Memuat…" + sinkron Konfirmasi Aman
- Penyebab: overlay SOS dirender di handler `load`, setelah modul utama mengimpor Firebase (gstatic) dan skrip sinkron Leaflet/CDN selesai. Perbaikan: **skrip boot inline kecil di `<head>`** menampilkan layar merah seketika dari `?sos=1`; modul menjalankan `sosBootRun()` di `DOMContentLoaded` (bukan `load`); `iopShowSosOverlay()` menutup `#globalLoading` dan placeholder boot sebelum merender.
- `sw.js` kini menavigasi jendela yang sedang terbuka ke tautan darurat (bukan hanya `postMessage` yang bisa hilang saat halaman masih memuat).
- **Konfirmasi Aman / Batalkan SOS**: sirene web + native dihentikan dan overlay ditutup **dulu**, `ackedAt` disimpan di `localStorage` (`sos_ack_mem`), lalu `POST /api/sos/ack` / `/api/sos/cancel` (fallback rute lama), dengan antrean retry offline (`sos_ack_pending`). Server menyiarkan `SOS_CLEARED` (FCM) + menutup `active_sos` Firestore ke seluruh HP keluarga.
- Id yang sudah di-ack tidak pernah dibuka otomatis lagi (polling, Firestore, push, deep link) — jaminan ≥ 60 dtk, praktisnya 24 jam; buka manual tetap bisa.
- Tombol baru **"↩️ Salah pencet? Batalkan SOS"** di layar SOS AKTIF pengirim.

## 4. Versi & CSP
- `sw.js` VERSION dan `APP_VERSION` di `index.html`: **4.2.6**.
- `node tools/csp-hash.mjs` dijalankan; `--check` → "CSP hash OK (4 skrip inline)". Hash script-src terbaru:
- `'sha256-3RERphiaTy7R+SEovX/cshawuNWbO0E5lKboT6+4B0Q='`
- `'sha256-7a0Rn4nneqmhY/eNfZXECWxOTU3WGg2JAI6VHQ2nyOk='`
- `'sha256-spjkjH6zRShrbqtNTFA7zQG2Y+bFrcg/y72UZbA9ICk='`
- `'sha256-x/W/sfDBHIYEMRzY0McGCGw+s6pTxZeSV43wPfC/qu0='`

## File berubah / baru
`index.html`, `sw.js`, `gps-worker/{entry,family,fcm,iopgps,sos}.js`, `gps-worker/schema.sql`, **baru:** `gps-worker/sosstate.js`, `gps-worker/migrations/0012_sos_ack_audit.sql`, `native/java/{AppMessagingService,SosAlarm,FamilyLocationService,MainActivity}.java`.
(`gps-worker/index.js` tidak perlu diubah: `cronTick` lama nonaktif selama `LEGACY_TRACKER != "1"`, dan `pushExcept` sudah ada.)

## Deploy
```bash
# 1) D1 (workflow deploy-gps-worker.yml sudah menjalankan schema.sql; migrasi di bawah opsional & idempoten)
cd gps-worker
npx wrangler d1 execute gps-db --remote --file=migrations/0012_sos_ack_audit.sql
# 2) Worker
npx wrangler deploy
# 3) Web: unggah index.html + sw.js (APP_VERSION & VERSION = 4.2.6) → banner "Perbarui" muncul
# 4) APK: build ulang (perubahan Java) — HP lama tetap aman karena filter ganda di server + SW
```
Var opsional (wrangler.toml / dashboard): `IOPGPS_SOS_WINDOW_MIN` (5–10), `IOPGPS_SOS_COOLDOWN_MIN` (3–5), `SOS_ACTIVE_TTL_MIN` (5–240).

## Verifikasi yang sudah dijalankan
- `node --check` semua `gps-worker/*.js`, `sw.js`, dan semua `<script>` inline `index.html` → OK.
- Uji logika `sosstate.js` (window, ack id/waktu, cooldown, klem env) dan SQL upsert cooldown/ack di SQLite → PASS.
- **Belum teruji:** kompilasi Java (tidak ada Android SDK di sandbox) dan uji end-to-end di perangkat/Cloudflare. Mohon uji: SOS dari HP A (A tidak menerima apa pun, HP B menerima), alarm SOS GS10G lama di portal (tidak berbunyi), ack lalu polling (tidak muncul lagi).
