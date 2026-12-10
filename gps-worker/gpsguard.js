// Penjaga fix GS10G di server (murni, tanpa I/O): satu paket baru dibandingkan dengan fix terakhir yang sah.
//   hold  : paket ditolak, posisi/kecepatan lama dipertahankan (satelit < 4, 0,0, waktu mundur, GPS spike)
//   pin   : mesin mati dan bergeser < PIN_M dari titik parkir -> koordinat dikunci, hanya waktu data yang diperbarui
//   accept: diterima; saat mesin hidup dan bergerak koordinat dihaluskan EMA ringan (jalur & jarak lebih rapi)
// Spike: kecepatan implisit > 140 km/jam, atau > 400 m dalam < 5 dtk. Tiga spike berturut-turut = perpindahan nyata (GPS cold start / sinyal pulih) -> diterima.
export const MAX_KMH = 140, JUMP_M = 400, JUMP_DT_S = 5, PIN_M = 15, MIN_SATS = 4, SPIKE_ACCEPT_AFTER = 3, EMA_MIN_KMH = 5;
const rad = Math.PI / 180;
export function hav(aLat, aLng, bLat, bLng) {
  const dLa = (bLat - aLat) * rad, dLo = (bLng - aLng) * rad;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}
const okLL = (la, ln) => Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180 && !(la === 0 && ln === 0);
/** prev = fix sah terakhir { lat, lng, gpsMs, spikeN? } | null; next = { lat, lng, gpsMs, satellites?, speed? }; engineRunning = true | false | undefined. */
export function guardFix(prev, next, engineRunning) {
  const nlat = Number(next.lat), nlng = Number(next.lng);
  if (!okLL(nlat, nlng)) return { action: "hold", reason: "bad_coord" };
  const sats = next.satellites;
  if (sats !== null && sats !== undefined && sats !== "" && Number(sats) < MIN_SATS) return { action: "hold", reason: "few_sats" };
  if (!prev || !okLL(Number(prev.lat), Number(prev.lng))) return { action: "accept", lat: nlat, lng: nlng, spikeN: 0 };
  const pMs = Number(prev.gpsMs) || 0, nMs = Number(next.gpsMs) || 0;
  if (pMs && nMs && nMs < pMs) return { action: "hold", reason: "out_of_order" };
  const dt = pMs && nMs ? (nMs - pMs) / 1000 : 0, d = hav(prev.lat, prev.lng, nlat, nlng);
  if (dt > 0 && (d / dt * 3.6 > MAX_KMH || (dt < JUMP_DT_S && d > JUMP_M)) && d > 50) {
    const n = (Number(prev.spikeN) || 0) + 1;
    if (n < SPIKE_ACCEPT_AFTER) return { action: "hold", reason: "spike", spikeN: n };
    return { action: "accept", lat: nlat, lng: nlng, spikeN: 0, relocated: true };
  }
  if (engineRunning === false && d < PIN_M) return { action: "pin", lat: prev.lat, lng: prev.lng, spikeN: 0 };       // parkir: titik tidak "menari"
  if (engineRunning === true && dt > 0 && dt <= 60 && Number(next.speed) >= EMA_MIN_KMH) {
    const a = Number(next.speed) >= 30 ? 0.7 : 0.55;                                                               // lag kecil: sudut belokan tidak terpotong
    return { action: "accept", lat: prev.lat + a * (nlat - prev.lat), lng: prev.lng + a * (nlng - prev.lng), spikeN: 0, smoothed: true };
  }
  return { action: "accept", lat: nlat, lng: nlng, spikeN: 0 };
}
