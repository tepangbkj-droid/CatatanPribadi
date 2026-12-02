# CHANGELOG — Fix notifikasi "Buku Kas — berbagi lokasi" muncul berulang (v4.2.8)

## Penyebab
1. `FamilyLocationService` dipanggil via `startForegroundService()` pada **setiap** update lokasi (`LocationReceiver` ACTION_FUSED, watchdog `BootReceiver`, FCM ping, `AndroidBridge`). Tiap panggilan masuk `onStartCommand()` → `startFg()` yang **membangun notifikasi baru** lalu `startForeground()` lagi — tanpa `setOnlyAlertOnce`/`setSilent`, di channel `IMPORTANCE_LOW`. Beberapa OEM menampilkannya sebagai banner/pop-up setiap kali.
2. Importance channel tidak bisa diturunkan setelah dibuat, jadi channel lama (`family_loc`, `famloc_sharing`) tetap "keras" pada HP yang sudah terpasang.
3. `sw.js` dan `index.html` **tidak** menampilkan notifikasi untuk heartbeat lokasi (diaudit: `showNotification` hanya untuk push SOS / Kunci Parkir / Geofence / transaksi; Worker tidak mengirim push untuk `/api/family/location`). Tidak ada perubahan perilaku di sana selain versi.

## Perbaikan
- `native/java/FamilyLocationService.java`: channel baru `family_loc_silent` (`IMPORTANCE_MIN`, tanpa suara/getar/lampu/badge, lockscreen SECRET); channel lama dihapus; notifikasi dibangun **sekali** (`fgNotif`) dengan `setOngoing`, `setOnlyAlertOnce`, `setSilent`, `PRIORITY_MIN`; tidak ada `nm.notify()`. `startForeground()` dengan objek sama tetap dipanggil tiap `onStartCommand` (wajib oleh kontrak `startForegroundService()`; OS tidak menganggapnya notifikasi baru).
- `native/android-src/LocationShareService.java`: hal yang sama (channel `famloc_sharing_silent`, `IMPORTANCE_MIN`, cache notifikasi, `setOnlyAlertOnce`).
- `sw.js`: `VERSION` 4.2.7 → **4.2.8**. `index.html`: `APP_VERSION` → **4.2.8** (wajib sama dengan SW) + hash CSP dihitung ulang.
- Alarm SOS (`AppMessagingService`, `SosAlarmService`), Geofence real-time, Kunci Parkir, Web Push di `sw.js`, `.tabbar`, `iopModal` **tidak disentuh**.

## File berubah
- native/java/FamilyLocationService.java
- native/android-src/LocationShareService.java
- sw.js
- index.html

## Hash CSP (`node tools/csp-hash.mjs` → `--check`: "CSP hash OK (4 skrip inline)")
- sha256-5RjQW+5xVzDoveahWsEB/KMIKeR8jtvBWi1oyG7fVcE=
- sha256-7a0Rn4nneqmhY/eNfZXECWxOTU3WGg2JAI6VHQ2nyOk=
- sha256-wLFhjPW69ogLmlTSaa77DDbVw9aL0ZcYZHscZwUzznY=
- sha256-x/W/sfDBHIYEMRzY0McGCGw+s6pTxZeSV43wPfC/qu0=

## Catatan
- Kode Java belum dikompilasi di sesi ini (tidak ada JDK/Android SDK); API yang dipakai (`setSilent`) tersedia di androidx.core ≥ 1.7 (Capacitor 6 memakai 1.12).
- `native/www/index.html` sudah berbeda dari `index.html` root sebelum sesi ini; salin ulang lewat alur build Anda bila perlu.
- Plugin `@capacitor-community/background-geolocation` (JS `backgroundTitle`) memasang notifikasi foreground-nya sendiri di channel miliknya; tidak diubah. Bila masih ada penanda kedua, itu dari plugin tersebut.
- Pengguna yang sudah memasang APK lama perlu menginstal APK baru agar channel lama terhapus.
