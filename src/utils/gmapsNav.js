// src/utils/gmapsNav.js
// Deep-link Google Maps mode motor (travelmode=two-wheeler). Tanpa API key: panduan suara turn-by-turn berjalan di aplikasi Google Maps.
// Koordinat WAJIB angka finite dalam rentang valid sebelum masuk ke URL eksternal (cegah URL injection).

const coord = (v, lim) => {
  if (!(typeof v === "number" || (typeof v === "string" && v.trim() !== ""))) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= -lim && n <= lim ? n : null;
};

/** URL resmi Google Maps Universal Cross-Platform, atau null bila koordinat tidak valid. */
export function buildGmapsMotorUrl(lat, lng) {
  const la = coord(lat, 90);
  const lo = coord(lng, 180);
  if (la === null || lo === null) return null;
  return "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(la.toFixed(6) + "," + lo.toFixed(6)) + "&travelmode=two-wheeler";
}

/**
 * Buka Google Maps. Browser/PWA: tab baru. APK WebView: navigasi https://www.google.com/maps/
 * diteruskan oleh MainActivity ke aplikasi Google Maps terpasang. Mengembalikan false bila koordinat tidak valid.
 */
export function openGmapsMotor(lat, lng) {
  const url = buildGmapsMotorUrl(lat, lng);
  if (!url) return false;
  try {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  } catch (e) {
    return false;
  }
}
