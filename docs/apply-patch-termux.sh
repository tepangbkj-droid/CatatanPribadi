#!/data/data/com.termux/files/usr/bin/bash
# Menerapkan paket patch ke ~/CatatanPribadi dengan aman (cek dulu, jangan push otomatis).
set -e
REPO="$HOME/CatatanPribadi"
ZIP="${1:-$HOME/patch-catatanpribadi.zip}"
WORK="$HOME/patch-catatanpribadi"
[ -d "$REPO/.git" ] || { echo "Repo tidak ditemukan: $REPO"; exit 1; }
[ -f "$ZIP" ] || { echo "Zip tidak ditemukan: $ZIP"; exit 1; }
rm -rf "$WORK"; mkdir -p "$WORK"; unzip -q -o "$ZIP" -d "$HOME"          # zip berisi patch-catatanpribadi/CatatanPribadi-main/...
SRC="$WORK/CatatanPribadi-main"
[ -d "$SRC" ] || { echo "Struktur zip tidak sesuai (butuh patch-catatanpribadi/CatatanPribadi-main/)"; exit 1; }
cd "$REPO"
git status --short | head -20
echo "--- menimpa file dari patch ---"
cp -rv "$SRC"/. "$REPO"/
node tools/csp-hash.mjs
node tools/csp-hash.mjs --check
node tools/sync-copies.mjs --check || node tools/sync-copies.mjs
node --test "tests/*.test.mjs"
echo "--- periksa sebelum push ---"
git status --short
git diff --stat | tail -25
echo "Jika sudah benar: git add -A && git commit -m 'v4.3.0' && git push"
echo "Worker: deploy via GitHub Actions / Cloudflare Dashboard (bukan wrangler dev/deploy di Termux)."
