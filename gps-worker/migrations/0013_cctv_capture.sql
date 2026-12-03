-- 0013: Geofence-Triggered CCTV Capture (v4.2.10).
-- Saat motor melintas <= 120 m dari kamera CCTV publik, Worker mengambil 2 segmen HLS (.ts) terakhir (maks 3 MB) -> R2 "AUDIO" (cctv-captures/...) + Telegram.
--   cctv_capture_state    : satu baris pengaturan mode tangkap.
--       mode "off"            = nonaktif
--       mode "parking_or_sos" = (bawaan) hanya saat Kunci Parkir Pintar aktif DAN motor bergerak, ATAU saat ada darurat/SOS kendaraan aktif (hemat kuota Worker & R2)
--       mode "always_moving"  = setiap kali motor bergerak melewati kamera
--   cctv_capture_cooldown : cooldown 10 menit PER KAMERA (klaim atomik di D1, aman walau isolate cron berganti-ganti).
--   cctv_capture_logs     : log ringan. trigger_mode = "parking_or_sos:sos" | "parking_or_sos:parking" | "always_moving". Dibersihkan otomatis > 7 hari (baris + objek R2).
-- Jalankan SEKALI: npx wrangler d1 migrations apply gps-db --remote   (Worker juga membuat tabel ini otomatis saat pertama dipakai bila migrasi belum sempat dijalankan.)
-- Tidak ada IMEI / nomor SIM / token IOPGPS di tabel mana pun di sini.
CREATE TABLE IF NOT EXISTS cctv_capture_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'parking_or_sos' CHECK (mode IN ('off','parking_or_sos','always_moving')),
  updated_at INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT
);
INSERT OR IGNORE INTO cctv_capture_state (id, mode, updated_at) VALUES (1, 'parking_or_sos', 0);

CREATE TABLE IF NOT EXISTS cctv_capture_cooldown (
  camera_id TEXT PRIMARY KEY,
  last_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cctv_capture_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  camera_id TEXT NOT NULL,
  camera_name TEXT,
  lat REAL,                       -- posisi motor saat kejadian
  lng REAL,
  r2_key TEXT,                    -- NULL = klip tidak berhasil diambil (kamera offline/tidak didukung); notifikasi tetap dikirim
  stream_url TEXT,                -- URL stream publik kamera TANPA query string
  trigger_mode TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cctv_capture_logs_at ON cctv_capture_logs(created_at);
