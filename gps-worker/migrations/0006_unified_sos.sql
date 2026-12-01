-- 0006: jalur SOS terpadu (HP keluarga + GPS GS10G). Aman dijalankan berulang (IF NOT EXISTS).
-- Tabel lain yang dipakai fitur ini SUDAH dibuat migrasi sebelumnya: processed_alarms, webauthn_credentials, webauthn_challenges,
-- security_audit_logs, voice_recordings, family_locations (lihat schema.sql, 0003, 0004, 0005).
CREATE TABLE IF NOT EXISTS processed_alarms (
  alarm_id TEXT PRIMARY KEY, imei TEXT NOT NULL, type TEXT, name TEXT, alarm_ms INTEGER NOT NULL, gps_ms INTEGER,
  lat REAL, lng REAL, address TEXT, emergency INTEGER NOT NULL DEFAULT 0, dismissed_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_processed_alarms_active ON processed_alarms(emergency, dismissed_at, alarm_ms);
CREATE TABLE IF NOT EXISTS sos_dispatch_log (
  alarm_id TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL,
  telegram_ok INTEGER DEFAULT 0, web_sent INTEGER DEFAULT 0, fcm_sent INTEGER DEFAULT 0, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_sos_dispatch_at ON sos_dispatch_log(at);
