CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS admin_security (id INTEGER PRIMARY KEY CHECK (id=1), totp_secret_enc TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, recovery_hashes TEXT, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, last_step INTEGER NOT NULL DEFAULT 0, pass_salt TEXT, pass_hash TEXT);
INSERT OR IGNORE INTO admin_security(id) VALUES(1);
