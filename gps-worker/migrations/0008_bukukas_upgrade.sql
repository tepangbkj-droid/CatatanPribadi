-- 0008: upgrade Buku Kas v4 (Modul 1 servis/BBM, anti-replay nonce, cache briefing).
-- Jalankan: npx wrangler d1 execute gps-db --remote --file=migrations/0008_bukukas_upgrade.sql
CREATE TABLE IF NOT EXISTS vehicle_maintenance (
  id TEXT PRIMARY KEY,                              -- selalu 'vehicle_primary' (alias; IMEI asli tidak pernah disimpan di sini)
  last_odometer_km REAL,                            -- akumulasi jarak tempuh Haversine sejak pemasangan (km)
  last_lat REAL, last_lng REAL,                     -- titik terakhir yang dihitung (untuk delta berikutnya)
  fuel_trip_km REAL NOT NULL DEFAULT 0,             -- km sejak isi bensin terakhir
  oil_engine_rem_km REAL NOT NULL DEFAULT 2000,     -- sisa km ganti oli mesin
  oil_gear_rem_km REAL NOT NULL DEFAULT 4000,       -- sisa km ganti oli gearbox
  cvt_brake_rem_km REAL NOT NULL DEFAULT 8000,      -- sisa km servis CVT / kampas rem
  fuel_alert_at INTEGER NOT NULL DEFAULT 0,         -- epoch ms alert BBM terakhir
  service_alert_at INTEGER NOT NULL DEFAULT 0,      -- epoch ms alert servis terakhir
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO vehicle_maintenance(id, last_odometer_km, updated_at) VALUES ('vehicle_primary', 0, 0);

CREATE TABLE IF NOT EXISTS request_nonces (nonce TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_request_nonces_at ON request_nonces(at);
