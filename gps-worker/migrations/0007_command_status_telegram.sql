-- Migrasi 0007: status eksekusi perintah mesin (Cut-Off / Restore) + deduplikasi update webhook Telegram.
-- Jalankan: npx wrangler d1 migrations apply gps-db --remote   (workflow deploy menjalankan schema.sql yang sudah memuat tabel ini).
-- Tabel lain yang dipakai fitur v4 SUDAH ada: processed_alarms, security_audit_logs, rate_limits (0003/0006),
-- webauthn_credentials & webauthn_challenges (0004), device_track_logs (0005), sos_dispatch_log (0006), family_locations (0003).
-- Mode Parkir Virtual, zona aman, dan pemantau aki disimpan di tabel kv (kunci iop_parking, iop_ctl, iop_autopark, iop_volt) -> tidak perlu tabel baru.
CREATE TABLE IF NOT EXISTS device_command_status (
  id           TEXT PRIMARY KEY,                 -- historyId portal (atau "C<ms>")
  action       TEXT NOT NULL,                    -- STOP_ENGINE | RESTORE_ENGINE
  expected_cut INTEGER NOT NULL,                 -- 1 = relay harus terputus (kunci "14" = 0), 0 = normal (kunci "14" = 1)
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending | done | failed | timeout
  message      TEXT,                             -- sumber konfirmasi: relay | history | alarm
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dcs_created ON device_command_status(created_at DESC);

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,                 -- anti-proses ganda bila Telegram mengirim ulang update
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tgu_at ON telegram_updates(at);
