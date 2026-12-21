CREATE TABLE IF NOT EXISTS gps_access (email TEXT PRIMARY KEY, uid TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')), requested_at INTEGER, decided_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_gps_access_status ON gps_access(status);
