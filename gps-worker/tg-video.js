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
