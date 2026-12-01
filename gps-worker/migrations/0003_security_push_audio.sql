-- Migrasi 0003: keamanan, push, rekaman suara, lokasi keluarga real-time.
-- Jalankan SEKALI:  npx wrangler d1 migrations apply gps-db --remote   (workflow deploy sudah melakukannya).
-- Tabel runtime lama (processed_alarms, push_subs, audio) TETAP dipakai kode; kolom/tabel bernama baru diisi otomatis lewat TRIGGER,
-- jadi tidak ada kode yang rusak dan data lama ikut disalin (backfill).

CREATE TABLE IF NOT EXISTS used_totp_codes (
  code_step TEXT PRIMARY KEY,                -- "tujuan:langkah-30-detik", mis. "command:58213004" (anti-replay TOTP)
  used_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS security_audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  action     TEXT NOT NULL,
  status     TEXT NOT NULL,                  -- ok | fail
  ip_address TEXT,
  user_agent TEXT,
  detail     TEXT,                           -- JSON: pelaku & ringkasan; TANPA kode TOTP/token/IMEI/nomor SIM
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sal_time ON security_audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key    TEXT PRIMARY KEY,
  fail_count    INTEGER NOT NULL DEFAULT 0,
  window_start  INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  user_agent TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_recordings (
  id           TEXT PRIMARY KEY,
  r2_key       TEXT NOT NULL,
  filename     TEXT,
  mime_type    TEXT,
  duration_sec REAL,
  size_bytes   INTEGER,
  created_at   INTEGER NOT NULL
);

-- Lokasi anggota keluarga: stay_started_at & last_seen_at dihitung SERVER.
CREATE TABLE IF NOT EXISTS family_locations (
  fid TEXT NOT NULL, uid TEXT NOT NULL, name TEXT, color TEXT, lat REAL, lng REAL, accuracy REAL, speed_kmh REAL, mode TEXT,
  battery INTEGER, charging INTEGER, still_lat REAL, still_lng REAL,
  stay_started_at INTEGER, away_n INTEGER NOT NULL DEFAULT 0, place_id TEXT, place_name TEXT, moved_at INTEGER, fix_at INTEGER,
  last_seen_at INTEGER NOT NULL, wake_at INTEGER NOT NULL DEFAULT 0, sharing INTEGER NOT NULL DEFAULT 1, src TEXT,
  PRIMARY KEY (fid, uid)
);
CREATE INDEX IF NOT EXISTS idx_fl_hb ON family_locations(last_seen_at);

-- processed_alarms (tabel lama): tambah kolom bernama baru, salin data, lalu jaga sinkron lewat trigger.
ALTER TABLE processed_alarms ADD COLUMN device_alarm_id TEXT;
ALTER TABLE processed_alarms ADD COLUMN alarm_type TEXT;
ALTER TABLE processed_alarms ADD COLUMN alarm_name TEXT;
ALTER TABLE processed_alarms ADD COLUMN occurred_at INTEGER;
ALTER TABLE processed_alarms ADD COLUMN notified_at INTEGER;
UPDATE processed_alarms SET device_alarm_id = alarm_id, alarm_type = type, alarm_name = name, occurred_at = alarm_ms, notified_at = created_at WHERE device_alarm_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_pa_dev ON processed_alarms(device_alarm_id);
CREATE TRIGGER IF NOT EXISTS trg_pa_fill AFTER INSERT ON processed_alarms
BEGIN
  UPDATE processed_alarms SET device_alarm_id = NEW.alarm_id, alarm_type = NEW.type, alarm_name = NEW.name, occurred_at = NEW.alarm_ms, notified_at = NEW.created_at WHERE rowid = NEW.rowid;
END;

-- push_subs / audio (tabel lama) -> push_subscriptions / voice_recordings.
INSERT OR IGNORE INTO push_subscriptions(endpoint, p256dh, auth, user_agent, created_at) SELECT endpoint, p256dh, auth, ua, created_at FROM push_subs;
CREATE TRIGGER IF NOT EXISTS trg_push_sync AFTER INSERT ON push_subs
BEGIN
  INSERT OR REPLACE INTO push_subscriptions(endpoint, p256dh, auth, user_agent, created_at) VALUES (NEW.endpoint, NEW.p256dh, NEW.auth, NEW.ua, NEW.created_at);
END;
CREATE TRIGGER IF NOT EXISTS trg_push_del AFTER DELETE ON push_subs
BEGIN
  DELETE FROM push_subscriptions WHERE endpoint = OLD.endpoint;
END;
INSERT OR IGNORE INTO voice_recordings(id, r2_key, filename, mime_type, duration_sec, size_bytes, created_at) SELECT id, r2_key, note, mime, duration_sec, size, created_at FROM audio;
CREATE TRIGGER IF NOT EXISTS trg_audio_sync AFTER INSERT ON audio
BEGIN
  INSERT OR REPLACE INTO voice_recordings(id, r2_key, filename, mime_type, duration_sec, size_bytes, created_at) VALUES (NEW.id, NEW.r2_key, NEW.note, NEW.mime, NEW.duration_sec, NEW.size, NEW.created_at);
END;
CREATE TRIGGER IF NOT EXISTS trg_audio_del AFTER DELETE ON audio
BEGIN
  DELETE FROM voice_recordings WHERE id = OLD.id;
END;
