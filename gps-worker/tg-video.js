// Kirim klip CCTV ke Telegram sebagai VIDEO yang bisa diputar langsung (MP4 lewat sendVideo). Bila konversi TS->MP4 gagal
// (bukan H.264 / tanpa IDR), jatuh kembali ke berkas .ts lewat sendDocument supaya klip tidak hilang.
// cfg = { token, ids: [chat_id, ...] }. Mengembalikan { ok, sent, asVideo }.
import { tsToMp4 } from "./ts2mp4.js";

export async function sendClipVideo(cfg, bytes, baseName, caption, opts) {
  opts = opts || {};
  if (!cfg || !cfg.token || !cfg.ids || !cfg.ids.length) return { ok: false, sent: 0, asVideo: false };
  let conv = null;
  try { conv = tsToMp4(bytes); } catch (e) { console.error("ts2mp4", e && e.message); }
  const post = async (id, method, field, blob, name, extra) => {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
    try {
      const fd = new FormData(); fd.append("chat_id", String(id)); fd.append("caption", String(caption).slice(0, 1000));
      if (opts.html) fd.append("parse_mode", "HTML");
      for (const k of Object.keys(extra || {})) fd.append(k, String(extra[k]));
      fd.append(field, blob, name);
      const r = await fetch(`https://api.telegram.org/bot${cfg.token}/${method}`, { method: "POST", body: fd, signal: ctl.signal });
      if (!r.ok) console.error("telegram", method, r.status);
      return r.ok;
    } catch (e) { console.error("telegram", method, e && e.name); return false; } finally { clearTimeout(to); }
  };
  let asVideo = false;
  const rs = await Promise.all(cfg.ids.map(async (id) => {
    if (conv) {
      const ok = await post(id, "sendVideo", "video", new Blob([conv.mp4], { type: "video/mp4" }), baseName + ".mp4", { supports_streaming: "true", width: conv.width, height: conv.height, duration: conv.durationSec });
      if (ok) { asVideo = true; return true; }
    }
    return post(id, "sendDocument", "document", new Blob([bytes], { type: "video/mp2t" }), baseName + ".ts");
  }));
  const sent = rs.filter(Boolean).length;
  return { ok: sent > 0, sent, asVideo };
}

// Cadangan bila klip tidak bisa dibuat (kamera tanpa HLS publik / WAF menolak): 1-10 snapshot berurutan sebagai album (sendMediaGroup) atau satu foto.
// frames = [Uint8Array JPEG]. Mengembalikan { ok, sent }.
export async function sendPhotoBurst(cfg, frames, caption, opts) {
  opts = opts || {};
  frames = (frames || []).filter((f) => f && f.length).slice(0, 10);
  if (!cfg || !cfg.token || !cfg.ids || !cfg.ids.length || !frames.length) return { ok: false, sent: 0 };
  const post = async (id) => {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 15000);
    try {
      const fd = new FormData(); fd.append("chat_id", String(id));
      let method = "sendPhoto";
      if (frames.length === 1) { fd.append("caption", String(caption).slice(0, 1000)); if (opts.html) fd.append("parse_mode", "HTML"); fd.append("photo", new Blob([frames[0]], { type: "image/jpeg" }), "frame.jpg"); }
      else {
        method = "sendMediaGroup";
        fd.append("media", JSON.stringify(frames.map((_, i) => ({ type: "photo", media: "attach://p" + i, ...(i === 0 ? { caption: String(caption).slice(0, 1000), ...(opts.html ? { parse_mode: "HTML" } : {}) } : {}) }))));
        frames.forEach((f, i) => fd.append("p" + i, new Blob([f], { type: "image/jpeg" }), "p" + i + ".jpg"));
      }
      const r = await fetch(`https://api.telegram.org/bot${cfg.token}/${method}`, { method: "POST", body: fd, signal: ctl.signal });
      if (!r.ok) console.error("telegram", method, r.status);
      return r.ok;
    } catch (e) { console.error("telegram photoBurst", e && e.name); return false; } finally { clearTimeout(to); }
  };
  const rs = await Promise.all(cfg.ids.map(post)), sent = rs.filter(Boolean).length;
  return { ok: sent > 0, sent };
}

// Kirim video MJPEG AVI (hasil avi.js muxMjpegAvi) lewat sendVideo (video/x-msvideo, supports_streaming). Gagal sebagai video -> sendDocument agar tidak hilang.
// info = { width, height, durationSec }. Mengembalikan { ok, sent, asVideo }.
export async function sendAviVideo(cfg, bytes, baseName, caption, info, opts) {
  opts = opts || {}; info = info || {};
  if (!cfg || !cfg.token || !cfg.ids || !cfg.ids.length || !bytes || !bytes.length) return { ok: false, sent: 0, asVideo: false };
  const post = async (id, method, field, name, extra) => {
    try {
      const fd = new FormData(); fd.append("chat_id", String(id)); fd.append("caption", String(caption).slice(0, 1000));
      if (opts.html) fd.append("parse_mode", "HTML");
      for (const k of Object.keys(extra || {})) fd.append(k, String(extra[k]));
      fd.append(field, new Blob([bytes], { type: "video/x-msvideo" }), name);
      const r = await fetch(`https://api.telegram.org/bot${cfg.token}/${method}`, { method: "POST", body: fd, signal: AbortSignal.timeout(15000) });
      if (!r.ok) console.error("telegram", method, r.status);
      return r.ok;
    } catch (e) { console.error("telegram", method, e && e.name); return false; }
  };
  let asVideo = false;
  const rs = await Promise.all(cfg.ids.map(async (id) => {
    if (await post(id, "sendVideo", "video", baseName + ".avi", { supports_streaming: "true", width: info.width || 0, height: info.height || 0, duration: info.durationSec || 0 })) { asVideo = true; return true; }
    return post(id, "sendDocument", "document", baseName + ".avi");
  }));
  const sent = rs.filter(Boolean).length;
  return { ok: sent > 0, sent, asVideo };
}
