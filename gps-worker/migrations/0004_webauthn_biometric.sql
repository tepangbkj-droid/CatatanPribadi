-- Migrasi 0004: sidik jari (WebAuthn passkey) untuk perintah mesin GS10G.
-- Jalankan: npx wrangler d1 migrations apply gps-db --remote   (workflow deploy sudah melakukannya).
CREATE TABLE IF NOT EXISTS webauthn_credentials (
  credential_id TEXT PRIMARY KEY,            -- base64url
  email         TEXT NOT NULL,
  public_key    TEXT NOT NULL,               -- SPKI (ECDSA P-256), base64url
  sign_count    INTEGER NOT NULL DEFAULT 0,
  rp_id         TEXT NOT NULL,
  label         TEXT,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_wac_email ON webauthn_credentials(email);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  challenge  TEXT PRIMARY KEY,               -- acak 32 byte, sekali pakai, TTL 60 dtk
  purpose    TEXT NOT NULL,                  -- register | command
  email      TEXT NOT NULL,
  rp_id      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wch_exp ON webauthn_challenges(expires_at);
