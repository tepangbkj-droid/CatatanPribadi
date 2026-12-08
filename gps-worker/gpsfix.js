// Penyaring posisi di server (filter yang sama dengan aplikasi: gps-filter.js -> gpsfilter.js). State per subjek di memori isolate
// (tanpa tulis D1): isolate baru = fix pertama lolos mentah, lalu penyaringan berjalan. Dipakai geofence dan pemantau dekat-CCTV
// supaya satu lompatan GPS / fix buruk tidak memicu alarm "keluar" palsu.
import { GpsFilter } from "./gpsfilter.js";
const mem = new Map(), TTL_MS = 30 * 60000, MAX = 200;
export const HARD_REJECT = ["lompatan", "akurasi", "invalid"];
/** fix = { lat, lng, acc?, ts, speedKmh? } -> keluaran filter ({ lat, lng, acc, speedKmh, held, rejected }). */
export function smoothFix(key, fix) {
  const now = Date.now();
  let e = mem.get(key);
  if (!e || now - e.at > TTL_MS) { e = { f: GpsFilter.create({ defaultAcc: 12, maxAcc: 150 }), at: now }; if (mem.size >= MAX) mem.delete(mem.keys().next().value); mem.set(key, e); }
  e.at = now;
  return e.f.push(fix);
}
