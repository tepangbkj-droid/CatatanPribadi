-- Jalankan: wrangler d1 execute gps-db --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS push_subs (
  endpoint   TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  label      TEXT,
  ua         TEXT,
  created_at INTEGER NOT NULL,
  last_ok    INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_push_email ON push_subs(email);

CREATE TABLE IF NOT EXISTS alarm_seen (id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS positions (
  t INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, speed REAL, heading REAL, up INTEGER,
  PRIMARY KEY (t, lat, lon)
);

CREATE TABLE IF NOT EXISTS command_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, email TEXT NOT NULL,
  action TEXT NOT NULL, command TEXT, ok INTEGER NOT NULL, via TEXT, reply TEXT
);

CREATE TABLE IF NOT EXISTS audio (
  id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, created_at INTEGER NOT NULL, email TEXT,
  size INTEGER, mime TEXT, duration_sec REAL, note TEXT, source TEXT
);
CREATE INDEX IF NOT EXISTS idx_audio_time ON audio(created_at DESC);

-- ====== Upgrade pelacakan keluarga + keamanan (tambahan; aman dijalankan ulang) ======
CREATE TABLE IF NOT EXISTS rate_limit (k TEXT PRIMARY KEY, n INTEGER NOT NULL, w INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  fid TEXT, ip TEXT, ua TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC);

-- Daftar "Tempat" disalin dari Firestore (oleh aplikasi) agar cron bisa menjalankan geofence untuk GPS tracker.
CREATE TABLE IF NOT EXISTS places (
  fid TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, icon TEXT, lat REAL NOT NULL, lng REAL NOT NULL, radius INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,   -- v4.2.5 (migrasi 0011): 0 = lingkaran dinonaktifkan. DB lama: ALTER TABLE places ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
  PRIMARY KEY (fid, id)
);

CREATE TABLE IF NOT EXISTS geo_state (
  fid TEXT NOT NULL, unit TEXT NOT NULL, place_id TEXT NOT NULL, inside INTEGER NOT NULL,
  cand INTEGER, cand_n INTEGER NOT NULL DEFAULT 0, cand_since INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (fid, unit, place_id)
);

-- ====== GS10G / IOPGPS: alarm yang sudah diproses (deduplikasi + banner darurat) ======
CREATE TABLE IF NOT EXISTS processed_alarms (
  alarm_id TEXT PRIMARY KEY, imei TEXT NOT NULL, type TEXT, name TEXT, alarm_ms INTEGER NOT NULL, gps_ms INTEGER,
  lat REAL, lng REAL, address TEXT, emergency INTEGER NOT NULL DEFAULT 0, dismissed_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pa_time ON processed_alarms(alarm_ms DESC);
CREATE INDEX IF NOT EXISTS idx_pa_emg ON processed_alarms(emergency, dismissed_at);

-- ====== GS10G / IOPGPS: sesi login otomatis (satu baris id=1: token aktif, penanda jeda login, hitungan gagal) ======
CREATE TABLE IF NOT EXISTS iopgps_session (
  id INTEGER PRIMARY KEY CHECK (id = 1), user_token TEXT, last_login_attempt_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, env_token_signature TEXT
);
-- Tabel lama: jalankan sekali  ALTER TABLE iopgps_session ADD COLUMN env_token_signature TEXT;  (Worker juga menambahkannya otomatis)
INSERT OR IGNORE INTO iopgps_session (id, user_token, last_login_attempt_at, updated_at, fail_count) VALUES (1, NULL, 0, 0, 0);

-- ====== v3: keamanan, lokasi keluarga real-time, push, rekaman (aman dijalankan ulang) ======
CREATE TABLE IF NOT EXISTS used_totp_codes (code_step TEXT PRIMARY KEY, used_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS security_audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, status TEXT NOT NULL, ip_address TEXT, user_agent TEXT, detail TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sal_time ON security_audit_logs(created_at DESC);
CREATE TABLE IF NOT EXISTS rate_limits (bucket_key TEXT PRIMARY KEY, fail_count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL, blocked_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS family_locations (fid TEXT NOT NULL, uid TEXT NOT NULL, name TEXT, color TEXT, lat REAL, lng REAL, accuracy REAL, speed_kmh REAL, mode TEXT, battery INTEGER, charging INTEGER, still_lat REAL, still_lng REAL, stay_started_at INTEGER, away_n INTEGER NOT NULL DEFAULT 0, place_id TEXT, place_name TEXT, moved_at INTEGER, fix_at INTEGER, last_seen_at INTEGER NOT NULL, wake_at INTEGER NOT NULL DEFAULT 0, sharing INTEGER NOT NULL DEFAULT 1, src TEXT, PRIMARY KEY (fid, uid));
CREATE INDEX IF NOT EXISTS idx_fl_hb ON family_locations(last_seen_at);
CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, user_agent TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS voice_recordings (id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, filename TEXT, mime_type TEXT, duration_sec REAL, size_bytes INTEGER, created_at INTEGER NOT NULL);

-- WebAuthn / sidik jari (lihat migrations/0004_webauthn_biometric.sql)
CREATE TABLE IF NOT EXISTS webauthn_credentials (credential_id TEXT PRIMARY KEY, email TEXT NOT NULL, public_key TEXT NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, rp_id TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_wac_email ON webauthn_credentials(email);
CREATE TABLE IF NOT EXISTS webauthn_challenges (challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, email TEXT NOT NULL, rp_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_wch_exp ON webauthn_challenges(expires_at);

-- ====== v4 (migrasi 0007): verifikasi eksekusi perintah mesin + deduplikasi update Telegram ======
CREATE TABLE IF NOT EXISTS device_command_status (id TEXT PRIMARY KEY, action TEXT NOT NULL, expected_cut INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_dcs_created ON device_command_status(created_at DESC);
CREATE TABLE IF NOT EXISTS telegram_updates (update_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_tgu_at ON telegram_updates(at);

-- ---- v4 (Buku Kas upgrade; sama dengan migrations/0008_bukukas_upgrade.sql) ----
CREATE TABLE IF NOT EXISTS vehicle_maintenance (id TEXT PRIMARY KEY, last_odometer_km REAL, last_lat REAL, last_lng REAL, fuel_trip_km REAL NOT NULL DEFAULT 0, oil_engine_rem_km REAL NOT NULL DEFAULT 2000, oil_gear_rem_km REAL NOT NULL DEFAULT 4000, cvt_brake_rem_km REAL NOT NULL DEFAULT 8000, fuel_alert_at INTEGER NOT NULL DEFAULT 0, service_alert_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO vehicle_maintenance(id, last_odometer_km, updated_at) VALUES ('vehicle_primary', 0, 0);
CREATE TABLE IF NOT EXISTS request_nonces (nonce TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_request_nonces_at ON request_nonces(at);

-- Modul 2: preset transaksi 1-tap Buku Kas (sama dengan migrations/0010_bukukas_presets.sql; idempoten)
CREATE TABLE IF NOT EXISTS bukukas_presets (
  id TEXT PRIMARY KEY,                                   -- acak, 8-40 karakter [A-Za-z0-9_-]
  fid TEXT NOT NULL,                                     -- familyId (preset dibagi ke seluruh anggota keluarga)
  type TEXT NOT NULL CHECK (type IN ('income','expense')),
  label TEXT NOT NULL,                                   -- nama tombol, mis. "Bensin Motor"
  amount INTEGER NOT NULL DEFAULT 0 CHECK (amount >= 0), -- Rupiah; 0 = nominal diisi saat dipakai
  category_id TEXT,                                      -- id kategori di Firestore (opsional)
  category_name TEXT,                                    -- nama kategori (cadangan bila id berubah)
  note TEXT,                                             -- catatan bawaan
  icon TEXT,                                             -- emoji / slug ikon singkat
  sort_order INTEGER NOT NULL DEFAULT 0,
  use_count INTEGER NOT NULL DEFAULT 0,                  -- dipakai untuk mengurutkan favorit
  last_used_at INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,                              -- uid pembuat (hanya pembuat/pemilik yang boleh ubah-hapus)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bk_presets_fid ON bukukas_presets(fid, sort_order, use_count DESC);

-- v4.2.5 (migrasi 0011): state geofence real-time di server (anti-spam). entity_id = "u:<uid>" (HP keluarga) atau "gps-tracker" (motor).
CREATE TABLE IF NOT EXISTS geofence_state (fid TEXT NOT NULL, entity_id TEXT NOT NULL, geofence_id TEXT NOT NULL, entity_kind TEXT, entity_name TEXT, inside INTEGER NOT NULL, cand INTEGER, cand_n INTEGER NOT NULL DEFAULT 0, cand_since INTEGER NOT NULL DEFAULT 0, last_change_at INTEGER NOT NULL DEFAULT 0, last_exit_alert_at INTEGER NOT NULL DEFAULT 0, last_enter_alert_at INTEGER NOT NULL DEFAULT 0, last_alert_at INTEGER NOT NULL DEFAULT 0, last_lat REAL, last_lng REAL, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (fid, entity_id, geofence_id));
CREATE INDEX IF NOT EXISTS idx_gfs_entity ON geofence_state(fid, entity_id);

-- v4.2.6 (migrasi 0012): audit SOS — status Konfirmasi Aman (ack) + cooldown SOS kendaraan. scope "vehicle_gps" = ack; "cd:vehicle_gps:<tipe>" = cooldown.
CREATE TABLE IF NOT EXISTS sos_ack_state (scope TEXT PRIMARY KEY, last_ack_at INTEGER NOT NULL DEFAULT 0, acked_alarm_ids TEXT NOT NULL DEFAULT '[]', last_notify_at INTEGER NOT NULL DEFAULT 0, last_alarm_id TEXT, acked_by TEXT, updated_at INTEGER NOT NULL DEFAULT 0);

-- v4.3.0 (migrasi 0013): Geofence-Triggered CCTV Capture. Mode di kv "cctv_capture_mode" (JSON string; default "parking_or_sos"); cooldown di kv "cctv_cd:<camera_id>".
INSERT OR IGNORE INTO kv (k, v, updated_at) VALUES ('cctv_capture_mode', '"parking_or_sos"', 0);
CREATE TABLE IF NOT EXISTS cctv_capture_logs (id TEXT PRIMARY KEY, camera_id TEXT NOT NULL, camera_name TEXT, lat REAL, lng REAL, r2_key TEXT, stream_url TEXT, trigger_mode TEXT NOT NULL CHECK (trigger_mode IN ('parking_or_sos','always_moving')), created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ccl_time ON cctv_capture_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ccl_cam ON cctv_capture_logs(camera_id, created_at DESC);
CREATE TABLE IF NOT EXISTS vehicle_trips (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER, start_lat REAL, start_lng REAL, end_lat REAL, end_lng REAL, dist_m REAL NOT NULL DEFAULT 0, max_kmh INTEGER NOT NULL DEFAULT 0, moving_sec INTEGER NOT NULL DEFAULT 0, route TEXT, end_reason TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_vt_start ON vehicle_trips(started_at);

-- Tabel dari migrasi 0006 & 0009 (workflow deploy hanya menjalankan schema.sql, bukan migrations/)
CREATE TABLE IF NOT EXISTS sos_dispatch_log (alarm_id TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL, telegram_ok INTEGER DEFAULT 0, web_sent INTEGER DEFAULT 0, fcm_sent INTEGER DEFAULT 0, detail TEXT);
CREATE INDEX IF NOT EXISTS idx_sos_dispatch_at ON sos_dispatch_log(at);
CREATE TABLE IF NOT EXISTS parking_lock_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, dist_m REAL NOT NULL, lat REAL, lng REAL, seq INTEGER NOT NULL DEFAULT 1, push_web INTEGER NOT NULL DEFAULT 0, push_fcm INTEGER NOT NULL DEFAULT 0, telegram_ok INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_parking_lock_events_at ON parking_lock_events(at);

-- Migrasi 0015 (sinkron odometer/trip real-time)
CREATE TABLE IF NOT EXISTS vehicle_trip_live (trip_id TEXT PRIMARY KEY, avg_kmh REAL NOT NULL DEFAULT 0, last_gps_ms INTEGER NOT NULL DEFAULT 0, last_lat REAL, last_lng REAL, updated_at INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_vehicle_trip_live_upd ON vehicle_trip_live(updated_at);

CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS admin_security (id INTEGER PRIMARY KEY CHECK (id=1), totp_secret_enc TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, recovery_hashes TEXT, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, last_step INTEGER NOT NULL DEFAULT 0, pass_salt TEXT, pass_hash TEXT);
INSERT OR IGNORE INTO admin_security(id) VALUES(1);

CREATE TABLE IF NOT EXISTS gps_access (email TEXT PRIMARY KEY, uid TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')), requested_at INTEGER, decided_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_gps_access_status ON gps_access(status);
