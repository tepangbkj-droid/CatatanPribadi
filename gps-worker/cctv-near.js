// =====================================================================================
// Pemantau "dekat CCTV" (keluarga + kendaraan) -> Telegram. Jalan di server, aplikasi boleh tertutup.
//
//   1. Subjek MENDEKATI / MELINTAS kamera (radius CCTV_NEAR_RADIUS_M, bawaan 200 m) -> Telegram: nama kamera, jarak, tombol "Cek CCTV Live"
//      (tautan aplikasi ?cctv=1&lat=&lon=, membuka panel CCTV terdekat; video tidak diputar otomatis).
//   2. Subjek sudah MENJAUH (radius + 120 m, atau lewat 12 menit) -> Telegram: klip CCTV yang ditangkap saat subjek dekat
//      (hanya kamera HLS di katalog server; selain itu pesan "hanya live, tanpa rekaman").
//
// Deteksi melintas: jarak kamera ke RUAS posisi sebelumnya -> posisi sekarang (bukan hanya titik), sehingga motor 40 km/j yang lewat di antara
// dua siklus cron 1 menit tetap terdeteksi. Fix berakurasi buruk (> 80 m), basi (> 3 menit), dan lompatan tak wajar (> 200 km/j) diabaikan.
// Data kamera: cctv-geo.json (id, nama, lat/lon saja; tanpa URL stream/token), dibuat oleh tools/build-cctv-geo.mjs. cctv-data.json TIDAK dimuat.
//
// Env (opsional): CCTV_NEAR_ENABLED="0" matikan, CCTV_NEAR_RADIUS_M (80-500), APP_URL. State per subjek: tabel kv D1 (kunci "cnear:<subjek>").
// =====================================================================================
import GEO from "./cctv-geo.json";
import { telegram, telegramConfig } from "./geo.js";
import { proximityClip, readStoredClip, deleteStoredClip } from "./cctv.js";
import { sendClipVideo, sendPhotoBurst } from "./tg-video.js";
import { DJKA_CAMERAS, djkaClip, djkaSnapshotBurst } from "./djka.js";
import { smoothFix, HARD_REJECT } from "./gpsfix.js";

const R_DEFAULT = 60, R_DJKA_DEFAULT = 150, LEAVE_EXTRA_M = 120, PEND_MAX_MS = 12 * 60000, NOTIFY_CD_MS = 10 * 60000;   // 60 m CCTV jalan/ATCS, 150 m stasiun DJKA; 1 rekaman / 10 menit per (subjek, kamera)
const CLIP_OPT = { maxSegments: 4, maxBytes: 5 * 1024 * 1024 };                                                       // 3-4 segmen .ts terbaru (~10-12 dtk)
const MAX_FIX_ACC_M = 80, MAX_FIX_AGE_MS = 180000, MAX_SEG_MS = 4 * 60000, MAX_KMH = 200, MIN_GAP_MS = 20000, MAX_CAMS = 2, MAX_PEND = 6;
const APP_URL_DEFAULT = "https://tepangbkj-droid.github.io/CatatanPribadi/";
const M_LAT = 111320;
const stMem = new Map();                       // id -> { st, saved }: state di memori isolate; D1 hanya ditulis saat ada kejadian atau tiap >= 60 dtk (hemat tulis)
const PERSIST_MS = 60000, MEM_TTL_MS = 10 * 60000;

const rad = Math.PI / 180;
export function haversine(aLat, aLng, bLat, bLng) {
  const dLa = (bLat - aLat) * rad, dLo = (bLng - aLng) * rad;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}
/** Jarak (m) titik P ke ruas A-B, bidang datar lokal (cukup akurat < 5 km). B = null -> jarak titik biasa. */
export function distToSegmentM(pLat, pLng, aLat, aLng, bLat, bLng) {
  const kx = M_LAT * Math.cos(pLat * rad);
  const ax = (aLng - pLng) * kx, ay = (aLat - pLat) * M_LAT;
  if (bLat == null) return Math.hypot(ax, ay);
  const bx = (bLng - pLng) * kx, by = (bLat - pLat) * M_LAT;
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}
const okLat = (v) => Number.isFinite(v) && Math.abs(v) <= 90, okLng = (v) => Number.isFinite(v) && Math.abs(v) <= 180;
const esc = (s) => String(s == null ? "" : s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const camLat = (k) => GEO.la[k] / 1e5, camLng = (k) => GEO.ln[k] / 1e5;

async function stGet(env, id) {
  try { const r = await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind("cnear:" + id).first(); return r ? JSON.parse(r.v) : null; } catch (e) { return null; }
}
async function stSet(env, id, v) {
  await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind("cnear:" + id, JSON.stringify(v), Date.now()).run();
}
function appLink(env, lat, lng) {
  try {
    const raw = String(env.APP_URL || ""), u = new URL(/^https:\/\//.test(raw) ? raw : APP_URL_DEFAULT);
    u.searchParams.set("cctv", "1"); u.searchParams.set("lat", lat.toFixed(5)); u.searchParams.set("lon", lng.toFixed(5));
    return u.toString();
  } catch (e) { return APP_URL_DEFAULT; }
}
const wibTime = (env, ms) => new Date(ms + (Number(env.TIMEZONE) || 7) * 3600000).toISOString().slice(11, 16);

/** Kirim klip sebagai VIDEO (MP4) ke semua chat Telegram yang terdaftar; jatuh ke .ts bila konversi gagal. */
async function sendClip(env, bytes, baseName, caption) {
  const c = telegramConfig(env); if (c.missing.length) return false;
  const r = await sendClipVideo({ token: c.token, ids: c.ids }, bytes, baseName, caption, { html: true });
  return r.ok;
}

/** Rekam kamera peron DJKA saat subjek masuk radius: klip MP4 (3-4 segmen .ts terbaru) -> Telegram; gagal -> album 3 snapshot; gagal -> kabar teks. */
async function recordDjka(env, c, kindIcon, who, at, lat, lng) {
  const head = `${kindIcon} ${who} • ${esc(c.title)} • ±${Math.round(c.d)} m • 🕒 ${wibTime(env, at)} WIB`;
  const links = `<a href="https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}">Peta</a> · <a href="${esc(appLink(env, c.lat, c.lng))}">CCTV Live</a>`;
  const clip = await djkaClip(env, c.djkaId, CLIP_OPT);
  if (clip.bytes && clip.bytes.length) {
    const base = "djka-" + String(c.djkaId).replace(/[^a-z0-9]+/gi, "-").slice(0, 30) + "-" + at;
    if (await sendClip(env, clip.bytes, base, `📹 <b>Rekaman CCTV Stasiun DJKA</b>\n${head}\n🎞️ ${clip.segments} segmen (~${clip.segments * 3} dtk)\n${links}`)) return "clip";
  }
  const frames = await djkaSnapshotBurst(env, c.djkaId, 3, 1500), cfg = telegramConfig(env);
  if (frames.length && !cfg.missing.length) {
    const r = await sendPhotoBurst({ token: cfg.token, ids: cfg.ids }, frames, `📸 <b>Snapshot CCTV Stasiun DJKA</b> (klip tidak tersedia: ${esc(clip.reason || "gagal")})\n${head}\n${links}`, { html: true });
    if (r.ok) return "snapshot";
  }
  await telegram(env, `⚠️ Rekaman <b>${esc(c.title)}</b> gagal (klip dan snapshot tidak tersedia).\n${links}`, { html: true });
  return "none";
}

/** Murni (mudah diuji): kamera yang tersentuh ruas prev->cur dalam radius R, terurut jarak. */
export function camerasNear(prev, cur, R, Rd) {
  const pts = prev ? [prev, cur] : [cur];
  const minLat = Math.min(...pts.map((p) => p.lat)) - R / M_LAT, maxLat = Math.max(...pts.map((p) => p.lat)) + R / M_LAT;
  const kx = M_LAT * Math.cos(cur.lat * rad), minLng = Math.min(...pts.map((p) => p.lng)) - R / kx, maxLng = Math.max(...pts.map((p) => p.lng)) + R / kx;
  const out = [], n = GEO.n || GEO.i.length;
  for (let k = 0; k < n; k++) {
    const la = camLat(k); if (la < minLat || la > maxLat) continue;
    const ln = camLng(k); if (ln < minLng || ln > maxLng) continue;
    const d = distToSegmentM(la, ln, cur.lat, cur.lng, prev ? prev.lat : null, prev ? prev.lng : null);
    // distToSegmentM(P=kamera, A=cur, B=prev): ruas yang sama, arah tak berpengaruh
    if (d <= R) out.push({ k, id: GEO.i[k], title: GEO.t[k], lat: la, lng: ln, d });
  }
  if (Rd > 0) {                                                       // CCTV peron Stasiun DJKA (radius sendiri, katalog djka-stations.json)
    for (const c of DJKA_CAMERAS) {
      if (Math.abs(c.lat - cur.lat) > 0.02 && (!prev || Math.abs(c.lat - prev.lat) > 0.02)) continue;
      const d = distToSegmentM(c.lat, c.lng, cur.lat, cur.lng, prev ? prev.lat : null, prev ? prev.lng : null);
      if (d <= Rd) out.push({ k: "djka:" + c.id, id: "djka:" + c.id, title: c.title, lat: c.lat, lng: c.lng, d, djka: true, djkaId: c.id });
    }
  }
  return out.sort((a, b) => a.d - b.d);
}

/**
 * ent = { entityId, kind: "family" | "vehicle", name, lat, lng, acc?, at? }. Tidak pernah melempar. Mengembalikan ringkasan untuk log/uji.
 */
export async function cctvProximityTick(env, ent) {
  try {
    if (!env.DB || String(env.CCTV_NEAR_ENABLED) === "0" || !ent) return { skipped: "off" };
    let lat = Number(ent.lat), lng = Number(ent.lng); const now = Date.now(), at = Number(ent.at) > 0 ? Math.min(Number(ent.at), now) : now;
    if (!okLat(lat) || !okLng(lng) || (!lat && !lng)) return { skipped: "no_position" };
    if ((Number(ent.acc) || 0) > MAX_FIX_ACC_M) return { skipped: "low_accuracy" };
    if (now - at > MAX_FIX_AGE_MS) return { skipped: "stale" };
    const id = String(ent.entityId || "x").slice(0, 60);
    {                                                                                  // filter yang sama dengan geofence (gpsfix.js)
      const sm = smoothFix("cn:" + id, { lat, lng, acc: Number(ent.acc) || 0, ts: at, speedKmh: ent.speedKmh });
      if (sm && HARD_REJECT.includes(sm.rejected)) return { skipped: "filtered_" + sm.rejected };
      if (sm && !sm.rejected) { lat = sm.lat; lng = sm.lng; }
    }
    const R = Math.max(30, Math.min(500, Number(env.CCTV_NEAR_RADIUS_M) || R_DEFAULT)), Rd = Math.max(R, Math.min(400, Number(env.CCTV_NEAR_DJKA_RADIUS_M) || R_DJKA_DEFAULT));
    const hit = stMem.get(id), fromMem = !!(hit && now - hit.t < MEM_TTL_MS);
    const st = (fromMem ? hit.st : await stGet(env, id)) || { p: null, cd: {}, pend: {} };
    const prev = st.p;
    if (prev && at <= prev.at) return { skipped: "duplicate" };
    if (prev && at - prev.at < MIN_GAP_MS) return { skipped: "throttled" };          // ping rapat: ruas dihitung dari fix lama
    if (prev) {                                                                          // buang lompatan GPS tak wajar (bukan gerak nyata)
      const dist = haversine(prev.lat, prev.lng, lat, lng), kmh = dist / ((at - prev.at) / 1000) * 3.6;
      if (dist > 300 && kmh > MAX_KMH) return { skipped: "outlier" };
    }
    const cur = { lat, lng }, seg = prev && at - prev.at <= MAX_SEG_MS ? { lat: prev.lat, lng: prev.lng } : null;
    const who = esc(ent.name || (ent.kind === "vehicle" ? "Kendaraan" : "Anggota")), res = { near: [], gone: [] };
    st.cd = st.cd || {}; st.pend = st.pend || {};

    // 1) mendekati / melintas kamera baru
    st.in = st.in || {};
    const fresh = camerasNear(seg, cur, R, Rd).filter((c) => now - (st.cd[c.id] || 0) > NOTIFY_CD_MS && !st.in[c.id]).slice(0, MAX_CAMS);   // kamera yang sudah "di dalam radius" (mis. motor parkir) tidak memicu ulang tiap 15 menit
    if (fresh.length && Object.keys(st.pend).length < MAX_PEND) {
      const lines = [], buttons = [];
      let clipBudget = 1;                                                                 // maks 1 tangkapan per siklus (hemat waktu cron & subrequest)
      for (const c of fresh) {
        st.cd[c.id] = now;
        let clip = null;
        if (c.djka) { res.near.push({ id: c.id, d: Math.round(c.d), djka: true }); lines.push(`🚆 <b>${esc(c.title)}</b> · ±${Math.round(c.d)} m (Stasiun DJKA)`); buttons.push([{ text: "📹 Cek CCTV Live: " + c.title.slice(0, 28), url: appLink(env, c.lat, c.lng) }]); continue; }
        if (clipBudget > 0) { clip = await proximityClip(env, c.lat, c.lng, now, CLIP_OPT); if (clip) clipBudget--; }
        st.pend[c.id] = { t: now, la: c.lat, ln: c.lng, title: c.title, d: Math.round(c.d), clip: clip ? clip.key : null, who: ent.name || "" };
        const passed = seg && haversine(cur.lat, cur.lng, c.lat, c.lng) > c.d + 40;
        lines.push(`📹 <b>${esc(c.title)}</b> · ±${Math.round(c.d)} m${passed ? " (baru melintas)" : ""}`);
        buttons.push([{ text: "📹 Cek CCTV Live: " + c.title.slice(0, 28), url: appLink(env, c.lat, c.lng) }]);
        res.near.push({ id: c.id, d: Math.round(c.d), clip: !!clip });
      }
      buttons.push([{ text: "🗺️ Buka Peta", url: `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}` }]);
      const kind = ent.kind === "vehicle" ? "🏍️" : "👤";
      await telegram(env, `${kind} ${who} dekat CCTV\n${lines.join("\n")}\n🕒 ${wibTime(env, at)} WIB · ketuk tombol untuk melihat kamera langsung.\n<i>Rekaman dikirim setelah menjauh (jika kamera mendukung).</i>`, { html: true, buttons }).catch((e) => console.error("cctv-near tg", e && e.message));
      // Rekam otomatis CCTV peron Stasiun DJKA (maks 1 stasiun per siklus cron): klip 3-4 segmen -> MP4 -> Telegram; cadangan burst 3 snapshot.
      const dj = fresh.find((c) => c.djka);
      if (dj) { try { res.near.forEach((n) => { if (n.id === dj.id) n.rec = "pending"; }); const rec = await recordDjka(env, dj, kind, who, at, lat, lng); res.near.forEach((n) => { if (n.id === dj.id) n.rec = rec; }); } catch (e) { console.error("cctv-near djka", e && e.message); } }
    }

    // 2) sudah menjauh -> kirim klip (atau kabar tanpa rekaman)
    for (const key of Object.keys(st.pend)) {
      const p = st.pend[key], d = haversine(lat, lng, p.la, p.ln);
      if (!(d >= R + LEAVE_EXTRA_M || now - p.t > PEND_MAX_MS)) continue;
      delete st.pend[key];
      let sent = false;
      const cap = `📹 Rekaman <b>${esc(p.title)}</b> saat ${esc(p.who || who)} dekat (±${p.d} m), ${wibTime(env, p.t)} WIB.`;
      if (p.clip) {
        try { const bytes = await readStoredClip(env, p.clip); if (bytes) sent = await sendClip(env, bytes, `cctv-${key}-${p.t}`, cap); } catch (e) { console.error("cctv-near clip", e && e.message); }
        await deleteStoredClip(env, p.clip);
      }
      if (!sent) await telegram(env, `📹 ${esc(p.who || who)} sudah menjauh dari <b>${esc(p.title)}</b>.\n${p.clip ? "Klip gagal dikirim." : "Kamera ini hanya siaran langsung, rekaman tidak tersedia."}`, { html: true, buttons: [[{ text: "📹 Cek CCTV Live", url: appLink(env, p.la, p.ln) }]] }).catch(() => {});
      res.gone.push({ id: key, clip: sent });
    }

    for (const k of Object.keys(st.cd)) if (now - st.cd[k] > 3600000) delete st.cd[k];
    { const inNow = {}; for (const c of camerasNear(null, cur, R, Rd)) inNow[c.id] = 1; for (const c of fresh) inNow[c.id] = inNow[c.id] || (haversine(lat, lng, c.lat, c.lng) <= (c.djka ? Rd : R) ? 1 : 0); st.in = inNow; }
    st.p = { lat, lng, at };
    const dirty = res.near.length > 0 || res.gone.length > 0 || !fromMem, lastSaved = hit ? hit.saved : 0;
    if (stMem.size > 300) stMem.delete(stMem.keys().next().value);
    if (dirty || now - lastSaved >= PERSIST_MS) { await stSet(env, id, st); stMem.set(id, { st, t: now, saved: now }); }
    else stMem.set(id, { st, t: now, saved: lastSaved });
    return res;
  } catch (e) { console.error("cctvProximityTick", e && e.message); return { skipped: "error" }; }
}
