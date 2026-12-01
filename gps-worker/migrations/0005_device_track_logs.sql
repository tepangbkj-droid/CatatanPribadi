-- Migrasi 0005: log titik GPS GS10G untuk riwayat harian, playback, dan jarak tempuh nyata.
-- Jalankan: npx wrangler d1 migrations apply gps-db --remote   (workflow deploy sudah melakukannya).
-- Tabel lain yang disebut spesifikasi (webauthn_credentials, webauthn_challenges -> 0004;
-- processed_alarms, push_subscriptions, security_audit_logs, voice_recordings -> 0003) sudah ada dan tidak diulang di sini.
CREATE TABLE IF NOT EXISTS device_track_logs (
  t          INTEGER PRIMARY KEY,           -- waktu GPS (ms epoch); PRIMARY KEY = deduplikasi otomatis
  lat        REAL NOT NULL,
  lng        REAL NOT NULL,
  speed      REAL NOT NULL DEFAULT 0,       -- km/jam (sudah melewati aturan anti-drift)
  heading    REAL,
  acc        INTEGER NOT NULL DEFAULT 0,    -- 1 = kunci kontak (ACC) hidup
  satellites INTEGER,                       -- kunci portal "16"
  gsm        INTEGER,                       -- kunci portal "17"
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dtl_created ON device_track_logs(created_at);
