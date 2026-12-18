// Perekam mandiri CCTV oleh Worker (tanpa DVR). Satu sesi = satu pasangan (subjek, kamera) dari masuk radius sampai menjauh:
//   masuk   : 3-5 segmen .ts terbaru (HLS lewat proxy internal / relay DJKA) disimpan di R2 (cctv-near/rec/<subjek>/<kamera>-<t>/NNNN.ts)
//   di dalam: tiap update GPS di radius yang sama menambah segmen BARU (dedupe), maks 15 segmen atau ~12 MB
//   keluar  : semua bagian digabung berurutan -> MP4 (ts2mp4) -> Telegram sendVideo (cctv_<kamera>_<waktu>.mp4, supports_streaming)
//   cadangan: kamera tanpa .m3u8 aktif / HTTP 404, 526 / ditolak WAF -> 5 snapshot JPEG berjeda 1,5 dtk -> album Telegram sendMediaGroup
// Bagian sementara di R2 dihapus setelah terkirim (sisa yang gagal dibersihkan pruneNearClips > 1 hari).
import GEO_STREAMS from "./cctv-streams.json";
import { proxyGet, internalPath, INTERNAL_ORIGIN } from "./proxyhook.js";
import { parseM3u8 } from "./cctv.js";
import { djkaSegments, djkaSnapshotBurst, isDjkaId } from "./djka.js";
import { sendClipVideo, sendPhotoBurst } from "./tg-video.js";
import { telegramConfig } from "./geo.js";

export const SEG_ENTER = 4, SEG_APPEND = 3, MAX_SEGMENTS = 15, MAX_BYTES = 12 * 1024 * 1024, FRAMES_ENTER = 5, FRAMES_APPEND = 2, MAX_FRAMES = 10, FRAME_GAP_MS = 1500, SEG_MAX_BYTES = 6 * 1024 * 1024;
const slug = (s) => String(s || "x").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "x";
const pad = (n) => String(n).padStart(4, "0");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let idx = null;
function streamOf(camId) {
  if (!idx) { idx = new Map(); const { i, u } = GEO_STREAMS; for (let k = 0; k < i.length; k++) idx.set(i[k], u[k]); }
  return idx.get(String(camId)) || null;
}
/** pathQuery proxy internal untuk kamera katalog (id geo), atau null bila tak ada alamat stream publik. */
/** Kamera katalog punya alamat stream HLS publik yang bisa direkam? (tanpa itu: intranet / YouTube / portal / embed). */
const DEAD_PREFIX = "/api/proxy/cctv/balitower-m/";   // sumber atcsindonesia menolak (403)
export function isDead(camId) { return String(streamOf(camId) || "").startsWith(DEAD_PREFIX); }
export function hasStream(camId) { return !!streamOf(camId); }
export function proxyPathFor(camId) {
  const u = streamOf(camId); if (!u) return null;
  return u.startsWith("/api/proxy/cctv") ? u : "/api/proxy/cctv?url=" + encodeURIComponent(u);
}
async function viaProxy(env, pq, kind, maxBytes) {
  const r = await proxyGet(env, pq);
  if (!r) return { ok: false, reason: "proxy internal belum terpasang" };
  const ct = (r.headers.get("content-type") || "").toLowerCase();
  if (!r.ok) { let reason = "HTTP " + r.status; try { const j = await r.json(); reason = "HTTP " + (j.upstreamStatus || r.status) + ": " + (j.reason || j.error || ""); } catch (e) { /* bukan JSON */ } return { ok: false, status: r.status, reason }; }
  if (kind === "text") return { ok: true, text: await r.text(), ct };
  const b = new Uint8Array(await r.arrayBuffer());
  if (b.length > maxBytes) return { ok: false, reason: "terlalu besar" };
  return { ok: true, bytes: b, ct };
}
async function proxySegments(env, pq, seen, max, maxBytes, deadline) {
  const t = await viaProxy(env, pq, "text");
  if (!t.ok || !/^#EXTM3U/.test(String(t.text).trimStart())) return { segments: [], reason: t.reason || "bukan playlist HLS" };
  let pl = parseM3u8(t.text, INTERNAL_ORIGIN + pq);
  if (pl.kind === "master" && pl.variants.length) {
    const vp = internalPath(pl.variants[0].url); if (!vp) return { segments: [], reason: "varian di luar proxy" };
    const v = await viaProxy(env, vp, "text"); if (!v.ok) return { segments: [], reason: v.reason };
    pl = parseM3u8(v.text, INTERNAL_ORIGIN + vp);
  }
  if (pl.kind !== "media" || !pl.segments.length) return { segments: [], reason: pl.reason || "tanpa segmen" };
  const have = new Set(seen), fresh = pl.segments.map((s) => ({ pq: internalPath(s.url) })).filter((s) => s.pq && !have.has(s.pq)).slice(-max), out = []; let used = 0;
  for (const s of fresh) {
    if (Date.now() >= deadline - 300) break;
    const r = await viaProxy(env, s.pq, "bytes", Math.min(SEG_MAX_BYTES, maxBytes - used)).catch(() => null);
    if (!r || !r.ok || !r.bytes.length || /text\/html/.test(r.ct || "")) break;
    out.push({ key: s.pq, bytes: r.bytes }); used += r.bytes.length;
  }
  return { segments: out, reason: out.length ? null : "segmen gagal diunduh" };
}
async function collectSegments(env, cam, seen, max, maxBytes, deadline) {
  if (cam.djka) return djkaSegments(env, cam.djkaId, { max, seen, maxBytes, deadline });
  const pq = proxyPathFor(cam.id); if (!pq) return { segments: [], reason: "tidak ada alamat stream HLS publik" };
  return proxySegments(env, pq, seen, max, maxBytes, deadline);
}
async function collectFrames(env, cam, n, gapMs) {
  if (cam.djka) return djkaSnapshotBurst(env, cam.djkaId, n, gapMs);
  const pq = proxyPathFor(cam.id), out = []; if (!pq) return out;
  for (let i = 0; i < n; i++) {                                                 // beberapa kamera ATCS/JPEG membalas gambar langsung lewat proxy
    const r = await viaProxy(env, pq, "bytes", 2 * 1024 * 1024).catch(() => null);
    if (!r || !r.ok || !/^image\//.test(r.ct || "")) break;
    out.push(r.bytes); if (i < n - 1) await sleep(gapMs);
  }
  return out;
}
export function recPrefix(entityId, camId, t0) { return `cctv-near/rec/${slug(entityId)}/${slug(camId)}-${t0}/`; }
export function newRec(entityId, camId, t0) { return { prefix: recPrefix(entityId, camId, t0), kind: null, n: 0, bytes: 0, seq: 0, seen: [], t0 }; }

/** Satu langkah sesi (masuk: first=true; tiap update GPS berikutnya: first=false). Mengubah rec; mengembalikan { added, reason }. Tidak pernah melempar. */
export async function recStep(env, cam, rec, opt) {
  opt = opt || {};
  try {
    if (!env.AUDIO) return { added: 0, reason: "R2 (AUDIO) tidak terpasang" };
    const deadline = opt.deadline || Date.now() + 9000;
    let reason = null;
    if (rec.kind !== "jpg") {
      const max = Math.min(opt.first ? SEG_ENTER : SEG_APPEND, MAX_SEGMENTS - rec.n);
      if (max > 0 && rec.bytes < MAX_BYTES) {
        const r = await collectSegments(env, cam, rec.seen, max, MAX_BYTES - rec.bytes, deadline);
        for (const s of r.segments) { await env.AUDIO.put(rec.prefix + pad(rec.seq++) + ".ts", s.bytes, { httpMetadata: { contentType: "video/mp2t" } }); rec.n++; rec.bytes += s.bytes.length; rec.seen.push(s.key); }
        rec.seen = rec.seen.slice(-40);
        if (r.segments.length) { rec.kind = "ts"; return { added: r.segments.length, reason: null }; }
        reason = r.reason; rec.lastReason = reason || rec.lastReason;
        if (rec.kind === "ts") return { added: 0, reason };                      // sudah punya video TS; tidak ada segmen baru kali ini
      } else if (rec.kind === "ts") return { added: 0, reason: "batas 15 segmen / 12 MB tercapai" };
    }
    // cadangan: frame JPEG berurutan (dimuxing jadi MJPEG AVI saat keluar)
    const want = Math.min(opt.first || rec.kind !== "jpg" ? FRAMES_ENTER : FRAMES_APPEND, MAX_FRAMES - rec.n);
    if (want <= 0) return { added: 0, reason: "batas frame tercapai" };
    const frames = await collectFrames(env, cam, want, FRAME_GAP_MS);
    for (const f of frames) { await env.AUDIO.put(rec.prefix + pad(rec.seq++) + ".jpg", f, { httpMetadata: { contentType: "image/jpeg" } }); rec.n++; rec.bytes += f.length; }
    if (frames.length) rec.kind = "jpg";
    if (!frames.length) rec.lastReason = (reason ? reason + "; " : "") + "snapshot: tidak ada gambar";
    return { added: frames.length, reason: frames.length ? null : (reason || "kamera tidak memberi stream maupun gambar") };
  } catch (e) { return { added: 0, reason: String((e && e.message) || e).slice(0, 80) }; }
}

/** Keluar radius: gabungkan semua bagian sesi lalu kirim ke Telegram. meta = { caption (HTML), baseName }. Selalu membersihkan R2. Mengembalikan { ok, kind, reason }. */
export async function recFinish(env, rec, meta) {
  const keys = [];
  try {
    if (!env.AUDIO || !rec || !rec.n) return { ok: false, kind: null, reason: "tidak ada rekaman tersimpan" };
    let cursor;
    for (let i = 0; i < 3; i++) { const l = await env.AUDIO.list({ prefix: rec.prefix, limit: 100, cursor }); (l.objects || []).forEach((o) => keys.push(o.key)); if (!l.truncated) break; cursor = l.cursor; }
    keys.sort();
    const parts = [];
    for (const k of keys) { const o = await env.AUDIO.get(k); if (o) parts.push(new Uint8Array(await o.arrayBuffer())); }
    if (!parts.length) return { ok: false, kind: null, reason: "bagian rekaman hilang" };
    const cfg = telegramConfig(env); if (cfg.missing && cfg.missing.length) return { ok: false, kind: null, reason: "Telegram belum dikonfigurasi" };
    const tg = { token: cfg.token, ids: cfg.ids };
    if (rec.kind === "jpg") {                                                  // album 5 snapshot (sendMediaGroup)
      const r = await sendPhotoBurst(tg, parts, meta.caption + `\n📸 ${parts.length} snapshot (jeda 1,5 dtk)`, { html: true });
      return { ok: r.ok, kind: "jpg", reason: r.ok ? null : "Telegram menolak album" };
    }
    let total = 0; for (const p of parts) total += p.length;
    const bytes = new Uint8Array(total); let off = 0; for (const p of parts) { bytes.set(p, off); off += p.length; }
    const r = await sendClipVideo(tg, bytes, meta.baseName, meta.caption + `\n🎞️ ${parts.length} segmen`, { html: true });
    return { ok: r.ok, kind: "ts", reason: r.ok ? null : "Telegram menolak video" };
  } catch (e) { return { ok: false, kind: rec && rec.kind, reason: String((e && e.message) || e).slice(0, 80) }; }
  finally { try { if (keys.length && env.AUDIO) await env.AUDIO.delete(keys); } catch (e) { /* dibersihkan pruneNearClips */ } }
}
