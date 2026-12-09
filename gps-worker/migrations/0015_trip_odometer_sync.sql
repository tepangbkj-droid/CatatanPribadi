-- 0015: sinkron odometer/trip real-time (GS10G).
-- Idempoten: hanya CREATE ... IF NOT EXISTS (tidak ada ALTER pada vehicle_trips, jadi aman dijalankan ulang dan tidak menyentuh riwayat lama).
-- vehicle_trips (migrasi 0014) tetap tabel utama: dist_m, max_kmh, moving_sec, started_at, ended_at kini diperbarui tiap <= 30 dtk selama sesi berjalan.
-- Kolom tambahan sesi aktif (rata-rata, GPS terakhir yang dihitung) disimpan di tabel samping ini.
CREATE TABLE IF NOT EXISTS vehicle_trip_live (
  trip_id TEXT PRIMARY KEY,
  avg_kmh REAL NOT NULL DEFAULT 0,
  last_gps_ms INTEGER NOT NULL DEFAULT 0,
  last_lat REAL,
  last_lng REAL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vehicle_trip_live_upd ON vehicle_trip_live(updated_at);
