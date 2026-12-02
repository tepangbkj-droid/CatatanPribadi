-- 0010: Preset transaksi 1-tap Buku Kas (template pemasukan & pengeluaran rutin, dibagi per keluarga).
-- Jalankan: npx wrangler d1 migrations apply gps-db --remote   (dari folder gps-worker)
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
