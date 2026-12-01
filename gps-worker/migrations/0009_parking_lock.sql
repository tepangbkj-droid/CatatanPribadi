-- 0009: Kunci Parkir Pintar (Virtual Parking Lock) — log kejadian pergeseran motor saat mesin mati.
-- Status saklar (kv "parking_lock") memakai tabel kv yang sudah ada, jadi tidak butuh tabel baru untuk saklarnya.
-- Jalankan: npx wrangler d1 execute gps-db --remote --file=migrations/0009_parking_lock.sql
CREATE TABLE IF NOT EXISTS parking_lock_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,            -- epoch ms
  dist_m REAL NOT NULL,           -- jarak dari titik parkir (m)
  lat REAL, lng REAL,
  seq INTEGER NOT NULL DEFAULT 1, -- urutan peringatan dalam satu sesi parkir
  push_web INTEGER NOT NULL DEFAULT 0,
  push_fcm INTEGER NOT NULL DEFAULT 0,
  telegram_ok INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_parking_lock_events_at ON parking_lock_events(at);
