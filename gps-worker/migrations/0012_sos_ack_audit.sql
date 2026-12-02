-- 0012: audit SOS — persistensi "Konfirmasi Aman" (ack), jendela waktu & cooldown alarm kendaraan (GPS tracker). Aman dijalankan berulang.
--   wrangler d1 execute <DB> --remote --file=gps-worker/migrations/0012_sos_ack_audit.sql
-- scope "vehicle_gps"           : last_ack_at + acked_alarm_ids (alarm dengan waktu <= last_ack_at / id terdaftar TIDAK pernah membunyikan SOS lagi)
-- scope "cd:vehicle_gps:<tipe>" : last_notify_at = cooldown per jenis alarm (3-5 menit)
CREATE TABLE IF NOT EXISTS sos_ack_state (
  scope TEXT PRIMARY KEY,
  last_ack_at INTEGER NOT NULL DEFAULT 0,
  acked_alarm_ids TEXT NOT NULL DEFAULT '[]',
  last_notify_at INTEGER NOT NULL DEFAULT 0,
  last_alarm_id TEXT,
  acked_by TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
-- Bersihkan SOS kendaraan lama yang telanjur tercatat aktif (penyebab "SOS nyangkut"): tutup semua darurat > 30 menit.
UPDATE processed_alarms SET dismissed_at = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE emergency = 1 AND dismissed_at IS NULL AND alarm_ms < (CAST(strftime('%s','now') AS INTEGER) - 1800) * 1000;
