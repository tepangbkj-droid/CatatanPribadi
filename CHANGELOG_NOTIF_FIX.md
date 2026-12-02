# CHANGELOG — v4.2.8 (notifikasi berbagi lokasi) + v4.2.9 (geofence palsu saat app dibuka)

## Penyebab
1. `FamilyLocationService` dipanggil via `startForegroundService()` pada **setiap** update lokasi (`LocationReceiver` ACTION_FUSED, watchdog `BootReceiver`, FCM ping, `AndroidBridge`). Tiap panggilan masuk `onStartCommand()` → `startFg()` yang **membangun notifikasi baru** lalu `startForeground()` lagi — tanpa `setOnlyAlertOnce`/`setSilent`, di channel `IMPORTANCE_LOW`. Beberapa OEM menampilkannya sebagai banner/pop-up setiap kali.
2. Importance channel tidak bisa diturunkan setelah dibuat, jadi channel lama (`family_loc`, `famloc_sharing`) tetap "keras" pada HP yang sudah terpasang.
3. `sw.js` dan `index.html` **tidak** menampilkan notifikasi untuk heartbeat lokasi (diaudit: `showNotification` hanya untuk push SOS / Kunci Parkir / Geofence / transaksi; Worker tidak mengirim push untuk `/api/family/location`). Tidak ada perubahan perilaku di sana selain versi.

## Perbaikan
- `native/java/FamilyLocationService.java`: channel baru `family_loc_silent` (`IMPORTANCE_MIN`, tanpa suara/getar/lampu/badge, lockscreen SECRET); channel lama dihapus; notifikasi dibangun **sekali** (`fgNotif`) dengan `setOngoing`, `setOnlyAlertOnce`, `setSilent`, `PRIORITY_MIN`; tidak ada `nm.notify()`. `startForeground()` dengan objek sama tetap dipanggil tiap `onStartCommand` (wajib oleh kontrak `startForegroundService()`; OS tidak menganggapnya notifikasi baru).
- `native/android-src/LocationShareService.java`: hal yang sama (channel `famloc_sharing_silent`, `IMPORTANCE_MIN`, cache notifikasi, `setOnlyAlertOnce`).
- `sw.js`: `VERSION` 4.2.7 → **4.2.9**. `index.html`: `APP_VERSION` → **4.2.9** (wajib sama dengan SW) + hash CSP dihitung ulang.
- Alarm SOS (`AppMessagingService`, `SosAlarmService`), Geofence real-time, Kunci Parkir, Web Push di `sw.js`, `.tabbar`, `iopModal` **tidak disentuh**.

## v4.2.9 — Alert geofence palsu (16:14 "TIBA Tempat Gawe" + "KELUAR Rumah adik" sekaligus)
**Penyebab:** alert asli server (13:11 KELUAR Rumah adik, 14:02 TIBA Tempat Gawe; berformat "Jarak ± … + Buka Peta") benar. Pasangan 16:14 (tanpa jarak/tombol peta) berasal dari **klien `index.html`** jalur `/api/notify`: `locCheckPlaces()` membandingkan posisi baru dengan `loc_inside` di localStorage yang sudah basi (tersimpan saat di Rumah adik), jadi begitu app dibuka di tempat kerja terdeteksi "keluar dari Rumah adik" dan "tiba di Tempat Gawe" sekaligus. Penjaga `locServerGeo()` belum aktif saat app baru dibuka, dan dedup server hanya mencakup 5 menit.
**Perbaikan:** `locCheckPlaces()` kini menyinkronkan status secara senyap (tanpa alert) bila status tersimpan lebih tua dari 10 menit (`loc_inside_at`). Alert asli server tidak berubah.

## File berubah
- native/java/FamilyLocationService.java
- native/android-src/LocationShareService.java
- sw.js
- index.html

## Hash CSP (`node tools/csp-hash.mjs` → `--check`: "CSP hash OK (4 skrip inline)")
- sha256-3s8KxnL9yXRkrWDvSifMmiHUgz9EY/ZKndrO4THxaKY=
- sha256-7a0Rn4nneqmhY/eNfZXECWxOTU3WGg2JAI6VHQ2nyOk=
- sha256-wLFhjPW69ogLmlTSaa77DDbVw9aL0ZcYZHscZwUzznY=
- sha256-x/W/sfDBHIYEMRzY0McGCGw+s6pTxZeSV43wPfC/qu0=
