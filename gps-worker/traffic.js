// =====================================================================================
// traffic.js — lapisan lalu lintas TomTom (dipanggil dari entry.js).
//
//   GET /api/traffic-tile/:z/:x/:y.png
//       Proxy tile "flow relative0" TomTom. API key (env.TOMTOM_API_KEY) hanya ada di Worker.
//       Cache edge 180 dtk (cf.cacheTtl) + Cache-Control 180 dtk di browser -> hemat kuota TomTom.
//   GET /traffic/corridor-check?points=lat,lon;lat,lon;...   (alias: /api/traffic/corridor-check)
//       Cek banyak titik koridor sekaligus (maks 8): status terburuk lancar | tersendat | padat, cache 180 dtk (Cache API edge).
//   GET /api/traffic-status?lat=..&lng=..
//       Flow Segment Data (absolute/10): currentSpeed vs freeFlowSpeed di titik GPS
//       -> { level: lancar | padat | macet | ditutup | unknown, ... }
//
// Secret: TOMTOM_API_KEY (wrangler secret put TOMTOM_API_KEY). Tidak ada variabel baru di [vars].
// =====================================================================================

const TILE_TTL_S = 180;
const STATUS_TTL_S = 120;
const MAX_Z = 22;                 // TomTom flow tile mendukung zoom 0..22
const UPSTREAM_TIMEOUT_MS = 8000;

// Ambang kelancaran = currentSpeed / freeFlowSpeed
const RATIO_LANCAR = 0.75;        // >= 0.75 lancar
const RATIO_PADAT = 0.45;         // 0.45 .. 0.75 padat, < 0.45 macet

function noKey(env) { return !env.TOMTOM_API_KEY || !String(env.TOMTOM_API_KEY).trim(); }

async function fetchTimeout(url, init) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), UPSTREAM_TIMEOUT_MS);
  try { return await fetch(url, { ...init, signal: ctl.signal }); }
  finally { clearTimeout(t); }
}

// h = { corsHeaders(env,req), jsonRes(obj,status,env,req,extra), sourceForbidden(env,req), appCheck(env,req,path) } dari entry.js
export async function handleTrafficTile(req, env, ctx, h) {
  const m = /^\/api\/traffic-tile\/(\d{1,2})\/(\d{1,8})\/(\d{1,8})\.png$/.exec(new URL(req.url).pathname);
  if (!m) return h.jsonRes({ ok: false, error: "format: /api/traffic-tile/{z}/{x}/{y}.png" }, 400, env, req);
  const z = +m[1], x = +m[2], y = +m[3];
  if (z > MAX_Z || x >= 2 ** z || y >= 2 ** z) return h.jsonRes({ ok: false, error: "koordinat tile di luar rentang" }, 400, env, req);
  // Longgar: <img> sering tanpa Origin/Referer. Hanya tolak bila Origin/Referer ADA tetapi bukan milik aplikasi.
  if (h.sourceForbidden(env, req)) return h.jsonRes({ ok: false, error: "asal permintaan tidak diizinkan" }, 403, env, req);
  if (noKey(env)) return h.jsonRes({ ok: false, error: "TOMTOM_API_KEY belum diisi di Worker" }, 503, env, req);

  const url = `https://api.tomtom.com/traffic/map/4/tile/flow/relative0/${z}/${x}/${y}.png?key=${encodeURIComponent(env.TOMTOM_API_KEY)}&tileSize=256`;
  let up;
  try {
    up = await fetchTimeout(url, { headers: { accept: "image/png" }, cf: { cacheTtl: TILE_TTL_S, cacheEverything: true } });
  } catch (e) {
    return h.jsonRes({ ok: false, error: "TomTom tidak merespons" }, 504, env, req);
  }
  if (!up.ok) {
    // 403 = key salah / kuota harian habis. Jangan cache, jangan bocorkan URL (ada key).
    const st = up.status === 403 || up.status === 429 ? 429 : 502;
    return h.jsonRes({ ok: false, error: "TomTom HTTP " + up.status }, st, env, req, { "x-traffic-upstream": String(up.status) });
  }
  return new Response(up.body, {
    status: 200,
    headers: {
      ...h.corsHeaders(env, req),
      "content-type": "image/png",
      "cache-control": "public, max-age=" + TILE_TTL_S,
    },
  });
}

function classify(fs) {
  const cur = Number(fs.currentSpeed), free = Number(fs.freeFlowSpeed);
  if (fs.roadClosure) return { level: "ditutup", label: "Ditutup", ratio: 0 };
  if (!(free > 0) || !Number.isFinite(cur)) return { level: "unknown", label: "Tidak diketahui", ratio: null };
  const ratio = Math.min(1.5, cur / free);
  if (ratio >= RATIO_LANCAR) return { level: "lancar", label: "Lancar", ratio };
  if (ratio >= RATIO_PADAT) return { level: "padat", label: "Padat", ratio };
  return { level: "macet", label: "Macet", ratio };
}

export async function handleTrafficStatus(req, env, ctx, h) {
  const deny = h.appCheck(env, req, "");               // JSON via fetch() selalu membawa Origin -> pakai pemeriksaan ketat
  if (deny) return h.jsonRes({ ok: false, error: deny.error }, deny.status, env, req);
  const u = new URL(req.url);
  const lat = parseFloat(u.searchParams.get("lat")), lng = parseFloat(u.searchParams.get("lng"));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return h.jsonRes({ ok: false, error: "lat/lng tidak valid" }, 400, env, req);
  }
  if (noKey(env)) return h.jsonRes({ ok: false, error: "TOMTOM_API_KEY belum diisi di Worker" }, 503, env, req);

  const qlat = lat.toFixed(4), qlng = lng.toFixed(4);   // ~11 m: permintaan berdekatan berbagi cache edge
  const url = `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json?key=${encodeURIComponent(env.TOMTOM_API_KEY)}&point=${qlat},${qlng}&unit=KMPH`;
  const cache = { "cache-control": "public, max-age=60" };
  let up;
  try {
    up = await fetchTimeout(url, { headers: { accept: "application/json" }, cf: { cacheTtl: STATUS_TTL_S, cacheEverything: true } });
  } catch (e) {
    return h.jsonRes({ ok: false, error: "TomTom tidak merespons" }, 504, env, req);
  }
  if (up.status === 400 || up.status === 404) {
    // titik terlalu jauh dari ruas jalan yang dipantau
    return h.jsonRes({ ok: true, level: "unknown", label: "Tidak diketahui", reason: "no_road", lat: +qlat, lng: +qlng, at: Date.now() }, 200, env, req, cache);
  }
  if (!up.ok) {
    return h.jsonRes({ ok: false, error: "TomTom HTTP " + up.status }, up.status === 403 || up.status === 429 ? 429 : 502, env, req);
  }
  let j;
  try { j = await up.json(); } catch (e) { return h.jsonRes({ ok: false, error: "respons TomTom bukan JSON" }, 502, env, req); }
  const fs = j && j.flowSegmentData;
  if (!fs) return h.jsonRes({ ok: true, level: "unknown", label: "Tidak diketahui", reason: "no_data", lat: +qlat, lng: +qlng, at: Date.now() }, 200, env, req, cache);

  const c = classify(fs);
  const cT = Number(fs.currentTravelTime), fT = Number(fs.freeFlowTravelTime);
  return h.jsonRes({
    ok: true,
    level: c.level,
    label: c.label,
    ratio: c.ratio == null ? null : Math.round(c.ratio * 100) / 100,
    currentSpeed: Number(fs.currentSpeed),
    freeFlowSpeed: Number(fs.freeFlowSpeed),
    delaySec: Number.isFinite(cT) && Number.isFinite(fT) ? Math.max(0, Math.round(cT - fT)) : null,
    confidence: typeof fs.confidence === "number" ? fs.confidence : null,
    roadClosure: !!fs.roadClosure,
    frc: fs.frc || null,
    lat: +qlat, lng: +qlng,
    at: Date.now(),
  }, 200, env, req, cache);
}

// ---------------------------------------------------------------------------------------------
// GET /traffic/corridor-check?points=lat,lon;lat,lon;...
//   ratio = currentSpeed / freeFlowSpeed per titik (endpoint & API key TomTom yang sama dengan /api/traffic-status).
//   ratio >= 0.75 -> "lancar"; 0.45 <= ratio < 0.75 -> "tersendat"; ratio < 0.45 -> "padat".
//   Respons: status terburuk + ratio + currentSpeed + freeFlowSpeed + titik paling padat (lat, lon) + status cache.
//   Cache 180 dtk per kombinasi titik (dibulatkan 4 desimal ~11 m) lewat caches.default -> kuota TomTom hemat.
// ---------------------------------------------------------------------------------------------
const CORRIDOR_TTL_S = 180;
const CORRIDOR_MAX_POINTS = 8;
const CORR_LANCAR = 0.75, CORR_TERSENDAT = 0.45;
const CORR_RANK = { lancar: 0, tersendat: 1, padat: 2 };

function corridorStatus(ratio) {
  return ratio >= CORR_LANCAR ? "lancar" : ratio >= CORR_TERSENDAT ? "tersendat" : "padat";
}

function parseCorridorPoints(raw) {
  const out = [];
  for (const part of String(raw || "").split(";")) {
    const t = part.trim();
    if (!t) continue;
    const m = /^(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/.exec(t);
    if (!m) return null;
    const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return null;
    out.push({ lat: +lat.toFixed(4), lon: +lon.toFixed(4) });
  }
  return out;
}

async function corridorPoint(env, p) {
  const url = `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json?key=${encodeURIComponent(env.TOMTOM_API_KEY)}&point=${p.lat},${p.lon}&unit=KMPH`;
  let up;
  try { up = await fetchTimeout(url, { headers: { accept: "application/json" }, cf: { cacheTtl: CORRIDOR_TTL_S, cacheEverything: true } }); }
  catch (e) { return { p, err: "timeout" }; }
  if (up.status === 400 || up.status === 404) return { p, err: "no_road" };
  if (!up.ok) return { p, err: "http_" + up.status, quota: up.status === 403 || up.status === 429 };
  let j; try { j = await up.json(); } catch (e) { return { p, err: "bad_json" }; }
  const fs = j && j.flowSegmentData;
  const cur = Number(fs && fs.currentSpeed), free = Number(fs && fs.freeFlowSpeed);
  if (!fs || !(free > 0) || !Number.isFinite(cur)) return { p, err: "no_data" };
  if (fs.roadClosure) return { p, ratio: 0, currentSpeed: cur, freeFlowSpeed: free, closed: true };
  return { p, ratio: Math.min(1.5, cur / free), currentSpeed: cur, freeFlowSpeed: free };
}

export async function handleCorridorCheck(req, env, ctx, h) {
  const deny = h.appCheck(env, req, "");
  if (deny) return h.jsonRes({ ok: false, error: deny.error }, deny.status, env, req);
  const u = new URL(req.url);
  const pts = parseCorridorPoints(u.searchParams.get("points"));
  if (!pts || !pts.length) return h.jsonRes({ ok: false, error: "format: points=lat,lon;lat,lon (maks " + CORRIDOR_MAX_POINTS + " titik)" }, 400, env, req);
  if (pts.length > CORRIDOR_MAX_POINTS) return h.jsonRes({ ok: false, error: "maksimal " + CORRIDOR_MAX_POINTS + " titik" }, 400, env, req);
  if (noKey(env)) return h.jsonRes({ ok: false, error: "TOMTOM_API_KEY belum diisi di Worker" }, 503, env, req);

  const norm = pts.map((p) => p.lat.toFixed(4) + "," + p.lon.toFixed(4)).join(";");
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request("https://corridor-check.cache.invalid/traffic/corridor-check?points=" + encodeURIComponent(norm));
  const hdr = { "cache-control": "public, max-age=" + CORRIDOR_TTL_S };
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const j = await hit.json();
        j.cache = "HIT"; j.ageSec = Math.max(0, Math.round((Date.now() - (j.at || Date.now())) / 1000));
        return h.jsonRes(j, 200, env, req, { ...hdr, "x-cache": "HIT" });
      }
    } catch (e) { /* cache rusak: lanjut ke TomTom */ }
  }

  const rs = await Promise.all(pts.map((p) => corridorPoint(env, p)));
  const okRs = rs.filter((r) => r.ratio != null);
  if (!okRs.length) {
    const quota = rs.some((r) => r.quota);
    // tidak ada data sama sekali: jangan di-cache agar percobaan berikutnya langsung ke TomTom lagi
    return h.jsonRes({ ok: false, error: quota ? "kuota TomTom habis" : "tidak ada data lalu lintas untuk titik tersebut", reasons: rs.map((r) => r.err) }, quota ? 429 : 502, env, req);
  }
  let worst = okRs[0];
  for (const r of okRs) if (r.ratio < worst.ratio) worst = r;
  let status = "lancar";
  for (const r of okRs) { const s = corridorStatus(r.ratio); if (CORR_RANK[s] > CORR_RANK[status]) status = s; }
  const body = {
    ok: true,
    status,                                                    // status terburuk di antara semua titik
    ratio: Math.round(worst.ratio * 100) / 100,                // ratio titik terburuk
    currentSpeed: Math.round(worst.currentSpeed),
    freeFlowSpeed: Math.round(worst.freeFlowSpeed),
    worstPoint: { lat: worst.p.lat, lon: worst.p.lon },        // titik paling padat
    closed: okRs.some((r) => r.closed),
    points: rs.map((r) => ({ lat: r.p.lat, lon: r.p.lon, ratio: r.ratio == null ? null : Math.round(r.ratio * 100) / 100, status: r.ratio == null ? "unknown" : corridorStatus(r.ratio), currentSpeed: r.currentSpeed == null ? null : Math.round(r.currentSpeed), freeFlowSpeed: r.freeFlowSpeed == null ? null : Math.round(r.freeFlowSpeed) })),
    checked: okRs.length, total: pts.length,
    cache: "MISS", ageSec: 0, ttlSec: CORRIDOR_TTL_S,
    at: Date.now(),
  };
  if (cache) {
    try {
      const store = new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "cache-control": "public, max-age=" + CORRIDOR_TTL_S } });
      const put = cache.put(cacheKey, store);
      if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
    } catch (e) { /* abaikan */ }
  }
  return h.jsonRes(body, 200, env, req, { ...hdr, "x-cache": "MISS" });
}
