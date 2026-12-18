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
import { proximityClip, readStoredClip, deleteStoredClip, getAutoSwitch } from "./cctv.js";
import { sendClipVideo } from "./tg-video.js";
import { DJKA_CAMERAS } from "./djka.js";
import { recStep, recFinish, newRec, hasStream, isDead } from "./cctvrec.js";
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

// Kamera yang berulang kali gagal direkam (offline permanen / geo-block / intranet) masuk masa istirahat 6 jam (D1 kv "cnear:off") dan tidak memicu rekaman maupun pesan galat.
const OFF_KEY = "cnear:off", OFF_FAILS = 2, OFF_TTL_MS = 6 * 3600 * 1000;
let offMemo = null;
async function offLoad(env, now) {
  if (offMemo && now - offMemo.t < 30000) return offMemo.m;
  let m = {};
  try { const row = await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(OFF_KEY).first(); if (row && row.v) m = JSON.parse(row.v) || {}; } catch (e) { m = {}; }
  for (const k of Object.keys(m)) if (!(m[k].until > now) && !(m[k].fails > 0 && now - (m[k].at || 0) < OFF_TTL_MS)) delete m[k];
  offMemo = { m, t: now }; return m;
}
async function offSave(env, m, now) {
  offMemo = { m, t: now };
  try { await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(OFF_KEY, JSON.stringify(m), now).run(); } catch (e) { /* tabel belum ada */ }
}
export function _resetNearMemo() { offMemo = null; }
const isOff = (m, id, now) => !!(m[id] && m[id].until > now);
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
    const off = await offLoad(env, now);
    // hanya kamera yang BISA direkam (stream HLS publik / peron DJKA); intranet, portal, YouTube, dan kamera yang sedang masa istirahat offline dilewati
    const fresh = camerasNear(seg, cur, R, Rd).filter((c) => (c.djka || hasStream(c.id)) && !(env.CCTV_SKIP_DEAD === "1" && isDead(c.id)) && !isOff(off, c.id, now) && now - (st.cd[c.id] || 0) > NOTIFY_CD_MS && !st.in[c.id]).slice(0, MAX_CAMS);   // kamera yang sudah "di dalam radius" (mis. motor parkir) tidak memicu ulang tiap 15 menit
    const captureOn = await getAutoSwitch(env, ent.kind === "vehicle" ? "motor" : "family");        // auto_cctv_capture_motor / auto_cctv_capture_family (D1 kv; bawaan ON)
    if (fresh.length && captureOn && Object.keys(st.pend).length < MAX_PEND) {
      const lines = [], buttons = [], kind = ent.kind === "vehicle" ? "🏍️" : "👤";
      const jobs = fresh.map((c) => {
        st.cd[c.id] = now;
        const rec = newRec(id, c.id, now);
        st.pend[c.id] = { t: now, la: c.lat, ln: c.lng, title: c.title, d: Math.round(c.d), minD: Math.round(c.d), who: ent.name || "", icon: kind, spd: Number(ent.speedKmh) >= 0 ? Math.round(Number(ent.speedKmh)) : null, elat: lat, elng: lng, djka: !!c.djka, djkaId: c.djkaId || null, rec };
        lines.push(`${c.djka ? "🚆" : "📹"} <b>${esc(c.title)}</b> · ±${Math.round(c.d)} m${c.djka ? " (Stasiun DJKA)" : ""}`);
        buttons.push([{ text: "📹 Cek CCTV Live: " + c.title.slice(0, 28), url: appLink(env, c.lat, c.lng) }]);
        // Rekam mandiri sejak masuk radius (semua kamera aktif, termasuk ATCS/JakCCTV/DJKA): segmen HLS -> R2; tanpa HLS -> frame JPEG (AVI)
        const camRef = { id: c.id, djka: !!c.djka, djkaId: c.djkaId };
        return recStep(env, camRef, rec, { first: true, deadline: Date.now() + 9000 })
          .then(async (r) => { if (!rec.n) { await new Promise((ok) => setTimeout(ok, 1500)); r = await recStep(env, camRef, rec, { first: true, deadline: Date.now() + 9000 }); } return r; })      // HLS dan snapshot sama-sama gagal: 1x ulang
          .then((r) => { res.near.push({ id: c.id, d: Math.round(c.d), djka: !!c.djka, rec: rec.kind || "none", n: rec.n, reason: r.reason || undefined }); });
      });
      await Promise.all(jobs);
      let offChanged = false;                                                      // catat hasil: 2x gagal beruntun = istirahat 6 jam; sukses menghapus catatan
      for (const c of fresh) { const p = st.pend[c.id]; if (!p) continue; if (p.rec.n > 0) { if (off[c.id]) { delete off[c.id]; offChanged = true; } } else { const f = ((off[c.id] && off[c.id].fails) || 0) + 1; off[c.id] = { fails: f, at: now, until: f >= OFF_FAILS ? now + OFF_TTL_MS : 0 }; offChanged = true; } }
      if (offChanged) await offSave(env, off, now);
      buttons.push([{ text: "🗺️ Buka Peta", url: `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}` }]);
      await telegram(env, `${kind} ${who} dekat CCTV\n${lines.join("\n")}\n🕒 ${wibTime(env, at)} WIB · merekam otomatis; video dikirim setelah menjauh.`, { html: true, buttons }).catch((e) => console.error("cctv-near telegram", e && e.message));
    }

    // 2) masih di radius -> tambah segmen/frame baru (1 kamera per siklus); sudah menjauh -> gabungkan semua bagian dan kirim video
    let appendBudget = captureOn ? 1 : 0;
    for (const key of Object.keys(st.pend)) {
      const p = st.pend[key], d = haversine(lat, lng, p.la, p.ln);
      if (p.minD === undefined || d < p.minD) { p.minD = Math.round(d); p.elat = lat; p.elng = lng; if (Number(ent.speedKmh) >= 0) p.spd = Math.round(Number(ent.speedKmh)); }
      const exited = d >= (p.djka ? Rd : R) + LEAVE_EXTRA_M || now - p.t > PEND_MAX_MS;
      if (!exited) {
        if (p.rec && p.t !== now && appendBudget > 0 && d <= (p.djka ? Rd : R)) { appendBudget--; await recStep(env, { id: key, djka: !!p.djka, djkaId: p.djkaId }, p.rec, { first: false, deadline: Date.now() + 6000 }); res.near.push({ id: key, d: Math.round(d), rec: p.rec.kind || "none", n: p.rec.n, append: true }); }
        continue;
      }
      delete st.pend[key];
      const icon = p.icon || (ent.kind === "vehicle" ? "🏍️" : "👤"), who2 = esc(p.who || ent.name || "");
      const ml = p.elat != null ? ` · <a href="https://maps.google.com/?q=${Number(p.elat).toFixed(6)},${Number(p.elng).toFixed(6)}">Peta</a>` : "";
      const cap = `📹 <b>Rekaman CCTV</b> · ${esc(p.title)}\n${icon} ${who2} · terdekat ±${p.minD != null ? p.minD : p.d} m${p.spd != null ? " · " + p.spd + " km/jam" : ""}${ml}\n🕒 masuk ${wibTime(env, p.t)} → keluar ${wibTime(env, at)} WIB`;
      let sent = false, why = "";
      if (p.rec && p.rec.n) { const r = await recFinish(env, p.rec, { caption: cap, baseName: `cctv_${String(key).replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}_${at}` }); sent = r.ok; why = r.reason || ""; }
      else if (p.clip) {                                                              // sisa klip format lama (sebelum pembaruan)
        try { const bytes = await readStoredClip(env, p.clip); if (bytes) sent = await sendClip(env, bytes, `cctv_${String(key).replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}_${p.t}`, cap); } catch (e) { console.error("cctv-near clip", e && e.message); }
        await deleteStoredClip(env, p.clip);
      } else if (p.rec) {                                                             // sesi berjalan tetapi kamera tak memberi video maupun gambar
        why = p.rec.lastReason || "kamera tidak memberi stream maupun gambar";
      }
      if (!sent) await telegram(env, `📹 ${who2} sudah menjauh dari <b>${esc(p.title)}</b>.\n⚠️ Rekaman (video HLS dan snapshot) gagal setelah 1x ulang${why ? ": " + esc(why) : ""}.`, { html: true, buttons: [[{ text: "📹 Cek CCTV Live", url: appLink(env, p.la, p.ln) }]] }).catch(() => {});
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
