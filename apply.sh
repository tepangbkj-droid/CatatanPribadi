#!/usr/bin/env bash
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
cd "${1:-$HOME/CatatanPribadi}"
[ -z "$(git status --porcelain)" ] || { echo "Ada perubahan belum di-commit."; exit 1; }
git pull --ff-only
trap 'echo "GAGAL: perubahan dibatalkan"; git reset -q --hard; git clean -qfd gps-worker tests' ERR
cp -r "$SRC/files/." .
node "$SRC/fix-450.mjs"
node "$SRC/fix-460.mjs"
node "$SRC/fix-462.mjs"
node "$SRC/version.mjs"
node tools/csp-hash.mjs
node tools/sync-copies.mjs --check
node --test "tests/*.test.mjs"
git add -A
git commit -m "fix: lampu merah saat CCTV mati, mirror Overpass, penanganan 403, v4.6.2"
trap - ERR
git push origin main
