-- 0011: Geofence real-time di server (v4.2.5).
--  * places.active : lingkaran bisa dinonaktifkan dari aplikasi tanpa dihapus (1 = aktif, 0 = mati). Dikirim lewat POST /api/places/sync.
--  * geofence_state: state terakhir (inside/outside) + waktu alert terakhir per (fid, entity_id, geofence_id) -> anti-spam / deduplikasi.
--      entity_id = "u:<uid anggota>" untuk HP keluarga, "gps-tracker" untuk motor GS10G.
-- Jalankan SEKALI: npx wrangler d1 migrations apply gps-db --remote
-- (Worker juga membuat tabel & kolom ini otomatis saat pertama dipanggil bila migrasi belum sempat dijalankan.)
ALTER TABLE places ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS geofence_state (
  fid TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  geofence_id TEXT NOT NULL,
  entity_kind TEXT,                          -- family | vehicle
  entity_name TEXT,
  inside INTEGER NOT NULL,                   -- 1 = di dalam lingkaran, 0 = di luar
  cand INTEGER, cand_n INTEGER NOT NULL DEFAULT 0, cand_since INTEGER NOT NULL DEFAULT 0,   -- konfirmasi transisi (GEO_CONFIRM_N > 1)
  last_change_at INTEGER NOT NULL DEFAULT 0, -- epoch ms transisi terakhir
  last_exit_alert_at INTEGER NOT NULL DEFAULT 0,
  last_enter_alert_at INTEGER NOT NULL DEFAULT 0,
  last_alert_at INTEGER NOT NULL DEFAULT 0,
  last_lat REAL, last_lng REAL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (fid, entity_id, geofence_id)
);
CREATE INDEX IF NOT EXISTS idx_gfs_entity ON geofence_state(fid, entity_id);
