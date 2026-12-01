// =====================================================================================
// snap.js — POST /api/snap-roads : menempelkan jejak GPS ke jalan raya.
// Urutan: OSRM Match -> TomTom Snap to Roads (bila TOMTOM_API_KEY ada) -> polyline mentah (fallback).
// Aman: auth Firebase + anggota keluarga, allowlist host (anti-SSRF), cache 7 hari, batas titik.
// Tidak menyentuh /api/proxy/cctv/...
// =====================================================================================
import { guarded, reply, sanitizePoints, HttpError, haversineM } from "./security.js";

const ALLOWED_HOSTS = ["router.project-osrm.org", "api.tomtom.com"]; // pasti; env hanya boleh MEMILIH di antaranya
const CHUNK = 90;
const CACHE_TTL = 7 * 86400;

function hostOk(u) { try { const x = new URL(u); return x.protocol === "https:" && ALLOWED_HOSTS.includes(x.hostname); } catch (e) { return false; } }
async function safeFetch(url, ms) {
  if (!hostOk(url)) throw new Error("host tidak diizinkan"); // SSRF guard: URL dibangun dari konstanta, tetap diperiksa
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), ms || 8000);
  try { return await fetch(url, { signal: ctl.signal, headers: { "user-agent": "bukukas-gps-worker/1.0" }, redirect: "error" }); }
  finally { clearTimeout(to); }
}
async function sha(s) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(h.slice(0, 16)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const PROFILE = { kendara: "driving", motor: "driving", sepeda: "bike", jalan: "foot" };

async function osrm(chunk, profile) {
  const base = String("https://router.project-osrm.org");
  const coords = chunk.map((p) => p.lng.toFixed(6) + "," + p.lat.toFixed(6)).join(";");
  const rad = chunk.map(() => "30").join(";");
  const url = `${base}/match/v1/${profile}/${coords}?overview=full&geometries=geojson&gaps=ignore&tidy=true&radiuses=${rad}`;
  const r = await safeFetch(url, 9000);
  if (!r.ok) throw new Error("osrm " + r.status);
  const j = await r.json();
  if (j.code !== "Ok" || !j.matchings || !j.matchings.length) throw new Error("osrm " + j.code);
  const line = [];
  for (const m of j.matchings) for (const c of m.geometry.coordinates) line.push([+c[1].toFixed(6), +c[0].toFixed(6)]);
  return line;
}
async function tomtom(chunk, key) {
  const pts = chunk.map((p) => p.lng.toFixed(6) + "," + p.lat.toFixed(6)).join(";");
  const url = `https://api.tomtom.com/snapToRoads/1/snap-to-roads?key=${encodeURIComponent(key)}&points=${pts}&fields=${encodeURIComponent("{route{geometry{coordinates}}}")}&vehicleType=PassengerCar`;
  const r = await safeFetch(url, 9000);
  if (!r.ok) throw new Error("tomtom " + r.status);
  const j = await r.json();
  const line = [];
  for (const f of (j.route || [])) for (const c of ((f.geometry && f.geometry.coordinates) || [])) line.push([+c[1].toFixed(6), +c[0].toFixed(6)]);
  if (line.length < 2) throw new Error("tomtom kosong");
  return line;
}
function pathLen(line) { let d = 0; for (let i = 1; i < line.length; i++) d += haversineM({ lat: line[i - 1][0], lng: line[i - 1][1] }, { lat: line[i][0], lng: line[i][1] }); return Math.round(d); }

export async function handleSnapRoads(req, env, ctx) {
  return guarded(env, req, ctx, { name: "snap", ipLimit: 60, uidLimit: 20 }, async (who) => {
    const raw = await req.text();
    if (raw.length > 60000) throw new HttpError(413, "too_big", "payload terlalu besar");
    let b; try { b = JSON.parse(raw); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const pts = sanitizePoints(b.points, 400);
    if (pts.length < 2) throw new HttpError(400, "bad_points", "titik terlalu sedikit setelah disaring");
    const profile = PROFILE[b.mode] || "driving";
    const rawLine = pts.map((p) => [p.lat, p.lng]);

    const key = "https://snap.cache.internal/" + (await sha(profile + "|" + pts.map((p) => p.lat.toFixed(5) + "," + p.lng.toFixed(5)).join(";")));
    const cache = typeof caches !== "undefined" ? caches.default : null;
    if (cache) { const hit = await cache.match(new Request(key)); if (hit) return reply(env, req, { ...(await hit.json()), cached: true }); }

    let out = null;
    try {
      const chunks = [];
      for (let i = 0; i < pts.length - 1; i += CHUNK - 1) chunks.push(pts.slice(i, i + CHUNK));
      const parts = [];
      for (const c of chunks) {
        if (c.length < 2) continue;
        let seg;
        try { seg = await osrm(c, profile); }
        catch (e1) { if (!env.TOMTOM_API_KEY) throw e1; seg = await tomtom(c, env.TOMTOM_API_KEY); }
        parts.push(seg);
      }
      const line = [].concat(...parts);
      // pengaman: hasil snap yang melenceng jauh dari jejak asli dibuang
      const rawLen = pathLen(rawLine), snapLen = pathLen(line);
      if (line.length >= 2 && snapLen > 0 && snapLen < rawLen * 2.5 + 300) out = { ok: true, snapped: true, provider: "osrm/tomtom", line, distance: snapLen };
    } catch (e) { console.error("snap", e && e.message); }
    if (!out) out = { ok: true, snapped: false, provider: "raw", line: rawLine, distance: pathLen(rawLine) };

    if (out.snapped && cache) {
      const put = cache.put(new Request(key), new Response(JSON.stringify(out), { headers: { "content-type": "application/json", "cache-control": "public, max-age=" + CACHE_TTL } }));
      if (ctx && ctx.waitUntil) ctx.waitUntil(put);
    }
    return reply(env, req, out);
  });
}
