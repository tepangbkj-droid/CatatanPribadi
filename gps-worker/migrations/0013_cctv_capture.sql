-- 0013: Geofence-Triggered CCTV Capture (v4.3.0). Aman dijalankan berulang.
--   wrangler d1 execute <DB> --remote --file=gps-worker/migrations/0013_cctv_capture.sql
-- Mode tangkap disimpan di tabel kv (state) sebagai string JSON:
--   "off"            : nonaktif
--   "parking_or_sos" : otomatis hanya saat Kunci Parkir Pintar aktif DAN motor bergerak, atau saat SOS aktif (hemat kuota; default)
--   "always_moving"  : setiap motor bergerak melewati kamera CCTV publik (radius 120 m, cooldown 10 menit per kamera)
INSERT OR IGNORE INTO kv (k, v, updated_at) VALUES ('cctv_capture_mode', '"parking_or_sos"', 0);

-- Log ringan tangkapan. lat/lng = posisi MOTOR saat tangkapan. r2_key NULL = klip tidak tersedia (hanya tautan live dikirim).
-- Dibersihkan otomatis > 7 hari oleh cron (pruneCctvCaptures: baris D1 + objek R2). Cooldown per kamera memakai kv "cctv_cd:<camera_id>".
CREATE TABLE IF NOT EXISTS cctv_capture_logs (
  id TEXT PRIMARY KEY,
  camera_id TEXT NOT NULL,
  camera_name TEXT,
  lat REAL,
  lng REAL,
  r2_key TEXT,
  stream_url TEXT,
  trigger_mode TEXT NOT NULL CHECK (trigger_mode IN ('parking_or_sos','always_moving')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ccl_time ON cctv_capture_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ccl_cam ON cctv_capture_logs(camera_id, created_at DESC);
