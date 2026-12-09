# v4.3.0 — Mesin hidup, sesi berkendara, km server, anti-alarm palsu (Gear 125 + GS10G)

## 1. Akar masalah (baris pada kode ASLI sebelum perubahan)
1. `gps-worker/smart.js:90` `guardTick`: titik parkir (`anchor`) hanya dibuang bila `st.acc === true`. Kabel ACC tidak terbaca (Aki 14.1 V, ACC Mati) -> anchor lama tak pernah dibuang -> `MOTOR DIANGKUT PAKSA? ... ±19353 m` padahal motor diam (anchor nyangkut di lokasi lama).
2. `smart.js` towing: dikirim dari SATU sampel tanpa cek satelit, tanpa penolakan lompatan, tanpa konfirmasi 2 titik, tanpa cek HP keluarga.
3. `smart.js:56` `maintenanceTick`: `st.acc !== true` -> odometer/BBM/servis tidak bertambah saat ACC tak terbaca. `smart.js:231` `watchdogTick`: `st.acc === true` -> guard KRL/LRT memakai ACC mentah.
4. `gps-worker/parkinglock.js:75`: `st.acc !== false` -> saat ACC tak terbaca, Kunci Parkir menganggap mesin mati dan bisa membunyikan alarm ketika motor dipakai.
5. `gps-worker/iopgps.js:731` `autoParkTick`: `st.acc === true` -> Mode Parkir otomatis menyala setelah 5 menit walau motor dipakai (ACC tak terbaca). `iopgps.js:762` `voltageTick`: `st.acc === false` untuk aki lemah.
6. `gps-worker/geo.js:278` keluar geofence: margin `max(10 m, 10% radius) + akurasi/2` (= 220 m utk radius 200 m), `geo.js:290` konfirmasi langsung (GEO_CONFIRM_N=1), `geo.js:210-211` cooldown 300/120 dtk dan terpisah KELUAR vs TIBA -> spam "KELUAR" 16:09 lalu "TIBA" 16:11.
7. `gps-worker/track.js:14` `MAX_KMH = 220` dan tanpa filter satelit/langkah minimum: jarak mudah tercemar titik buruk.
8. `index.html` `gpsFeedRide` (~5420): sesi berkendara otomatis dinyalakan oleh KECEPATAN GPS (`GPS_MOVING_KMH`), bukan mesin.
9. `gps-worker/replay.js` BUKAN riwayat perjalanan: itu modul anti-replay (nonce/timestamp) untuk perintah mesin. Tidak diubah. Riwayat/km ada di `track.js`.
10. Di repo ini TIDAK ADA mode bernama "Mengendarai" maupun Activity Recognition MIUI/HyperOS. `FamilyLocationService.java` hanya mengklasifikasi HP dari kecepatan (label "kendara", ~baris 641) tanpa memicu sesi apa pun, sehingga TIDAK diubah; pemicu otomatis yang nyata adalah `gpsFeedRide` (poin 8). Bila di repo Anda ada kode Activity Recognition, itu bukan di zip yang saya terima.

## 2. Yang diubah / ditambah
- BARU `gps-worker/engine.js`: `engineEval` (ON: ACC=1 atau >= 13.4 V pada data <= 90 dtk; OFF: acc!==1 dan < 12.9 V bertahan >= 60 dtk; data > 180 dtk/offline tidak menebak, ditahan lalu ditutup setelah 15 menit), `engineTick` (kv `iop_engine`: `engineRunning`, `engineOffCandidateSince`, `lastValidTelemetryTs`, `engineSince`), `engineLabel` (jujur: "ACC Mati · Charging 14.1 V"), `trustedNear` (HP allowlist <= 120 dtk, akurasi <= 60 m, jarak <= 120 m ke GS10G).
- `iopgps.js`: `refreshState` memanggil `engineTick` + `rideTransition`; `iopTick` tetap menggeser waktu saat portal gagal; `autoParkTick`/`voltageTick` memakai `engineRunning`; `device.engineRunning/engineLabel/ride`, `/pos` membawa `engineRunning, engineSince, voltageV, satellites`; rute baru `GET /api/device/trips`; `mileage.server`.
- `track.js`: filter jarak (satelit >= 5, langkah >= 15 m, <= 140 km/jam), sesi `vehicle_trips` idempoten (`id = "r" + engineSince`), `rideLive`, `listTrips`, `tripTotals` (hari ini WIB + kumulatif dari server). Migrasi `0014_vehicle_trips.sql` (+ `schema.sql`, dan dibuat sendiri bila belum ada).
- `smart.js`: `guardTick` (anchor dibuang saat mesin hidup / lebih tua dari `engineSince`; towing butuh sampel valid, bukan lompatan > 1000 m < 30 dtk, 2 titik konsisten >= 35 dtk, tanpa pendamping tepercaya; bila dibawa HP tepercaya titik parkir ikut pindah), `maintenanceTick` & `watchdogTick` memakai `engineRunning`. Watchdog KRL/LRT (> 35 km/jam saat mesin mati) tetap aktif.
- `parkinglock.js`: `engineRunning`, tolak lompatan tunggal, pendamping tepercaya = aman.
- `geo.js`: keluar = jarak > radius + max(80 m, akurasi) dan (2 polling beruntun ATAU >= 90 dtk); cooldown >= 10 menit per area (KELUAR+TIBA berbagi); motor keluar bareng HP tepercaya = log tenang (`quiet: accompanied:<nama>`), bukan alarm.
- `index.html`: `gpsFeedRide` hanya mengikuti `engineRunning` (+ kunci idempoten `tc_ride_engine_since`); kartu "Mesin / ACC" memakai `engineLabel`; satuan `km/jam`. `travel-journey.js`: sesi motor mengikuti `engineRunning` (`TravelJourney.engine`), id `'v'+engineSince`. `sw.js` 4.3.0.
- Tes: `tests/engine.test.mjs`, `tests/smart-guard.test.mjs`, `tests/track-trips.test.mjs` (38 tes seluruhnya lulus). Belum ada tes otomatis untuk `geo.js` (histeresis/cooldown), `parkinglock.js`, dan `watchdogTick`.

## 3. Daftar uji lapangan
1. Nyalakan motor (ACC=0, Aki 14.1 V) -> dalam 1 siklus: `device.engineRunning=true`, label "ACC Mati · Charging 14.1 V", mode berkendara aktif sekali, km naik, trip tersimpan saat mati (setelah >= 60 dtk, maks ~2 menit karena cron 1 menit).
2. Keluar parkiran bareng HP Tebby/Shintya -> tanpa "MOTOR DIANGKUT PAKSA?"; saat parkir lagi titik parkir baru = posisi sekarang.
3. Naik KRL/LRT/GrabCar saat motor diam -> sesi tidak mulai; watchdog > 35 km/jam tetap bekerja.
4. Motor digeser, mesin mati, HP keluarga jauh -> alert terkirim setelah 2 titik valid (>= 35 dtk).
5. Motor parkir di Rawasari (radius 200 m): tidak ada "KELUAR/TIBA" beruntun dalam 10 menit.

## 4. Termux (Android ARM64): cek lokal vs deploy
`workerd` bisa bermasalah di Termux, jadi JANGAN `wrangler dev`/`deploy` dari Termux. Cek lokal hanya Node murni; deploy lewat GitHub Actions / Dashboard. `deploy.sh` tidak ada di zip yang saya terima: jalankan sesuai skrip Anda sendiri bila ada.
```
cd ~/CatatanPribadi
node --test "tests/*.test.mjs"          # 38 tes, tanpa workerd
node tools/csp-hash.mjs && node tools/csp-hash.mjs --check
node tools/sync-copies.mjs --check
git status && git diff --stat
git add -A && git commit -m "v4.3.0: engineRunning, sesi berkendara server, anti alarm palsu" && git push
# Worker: GitHub Actions (workflow deploy) / Cloudflare Dashboard. Migrasi 0014 dijalankan workflow; track.js juga membuat tabel sendiri.
# Cek D1 (butuh login wrangler, tanpa menyentuh secret):
npx wrangler d1 execute <NAMA_DB> --remote --command "SELECT COUNT(*) n, MAX(t) last_t FROM device_track_logs"
npx wrangler d1 execute <NAMA_DB> --remote --command "SELECT id,started_at,ended_at,dist_m,end_reason FROM vehicle_trips ORDER BY started_at DESC LIMIT 5"
npx wrangler tail <NAMA_WORKER> --format pretty   # lihat log; tidak mencetak secret
```
