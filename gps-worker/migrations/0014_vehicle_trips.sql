-- Migrasi 0014: sesi perjalanan motor di server, terikat engineRunning (gps-worker/engine.js). Idempoten (id = "r" + cap waktu telemetri ON).
-- Dijalankan otomatis oleh workflow deploy (wrangler d1 migrations apply). track.js juga membuatnya sendiri bila belum ada (CREATE TABLE IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS vehicle_trips (
  id          TEXT PRIMARY KEY,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  start_lat   REAL, start_lng REAL,
  end_lat     REAL, end_lng   REAL,
  dist_m      REAL NOT NULL DEFAULT 0,
  max_kmh     INTEGER NOT NULL DEFAULT 0,
  moving_sec  INTEGER NOT NULL DEFAULT 0,
  route       TEXT,
  end_reason  TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vt_start ON vehicle_trips(started_at);
