// Muxer MJPEG AVI murni (tanpa library): kumpulan frame JPEG -> satu berkas AVI (video/x-msvideo) yang bisa dikirim lewat Telegram sendVideo.
// Struktur: RIFF 'AVI ' { LIST hdrl { avih, LIST strl { strh, strf } }, LIST movi { 00dc... }, idx1 }.
export function jpegSize(b) {
  if (!b || b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return null;
}
const u32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const u16 = (n) => [n & 255, (n >>> 8) & 255];
const cc = (s) => [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)];
/** frames: Uint8Array[] (JPEG). Frame yang bukan JPEG atau berbeda ukuran dari frame pertama dibuang. fps pecahan boleh (2.5).
 *  Mengembalikan { bytes, width, height, frames, durationSec } atau null bila tak ada frame sah. */
export function muxMjpegAvi(frames, opt) {
  opt = opt || {};
  const fps = Math.max(1, Math.min(30, Number(opt.fps) || 2.5)), rate = Math.round(fps * 1000), scale = 1000;
  let w = 0, h = 0; const ok = [];
  for (const f of frames || []) {
    const sz = jpegSize(f); if (!sz || !sz.w || !sz.h) continue;
    if (!w) { w = sz.w; h = sz.h; }
    if (sz.w === w && sz.h === h) ok.push(f);
  }
  if (!ok.length) return null;
  const n = ok.length, maxFrame = Math.max(...ok.map((f) => f.length)), usPerFrame = Math.round(1e6 / fps);
  // --- hdrl ---
  const avih = [...cc("avih"), ...u32(56), ...u32(usPerFrame), ...u32(Math.round(maxFrame * fps)), ...u32(0), ...u32(0x10), ...u32(n), ...u32(0), ...u32(1), ...u32(maxFrame), ...u32(w), ...u32(h), ...u32(0), ...u32(0), ...u32(0), ...u32(0)];
  const strh = [...cc("strh"), ...u32(56), ...cc("vids"), ...cc("MJPG"), ...u32(0), ...u16(0), ...u16(0), ...u32(0), ...u32(scale), ...u32(rate), ...u32(0), ...u32(n), ...u32(maxFrame), ...u32(0xffffffff), ...u32(0), ...u16(0), ...u16(0), ...u16(w), ...u16(h)];
  const strf = [...cc("strf"), ...u32(40), ...u32(40), ...u32(w), ...u32(h), ...u16(1), ...u16(24), ...cc("MJPG"), ...u32(w * h * 3), ...u32(0), ...u32(0), ...u32(0), ...u32(0)];
  const strl = [...cc("LIST"), ...u32(4 + strh.length + strf.length), ...cc("strl"), ...strh, ...strf];
  const hdrl = [...cc("LIST"), ...u32(4 + avih.length + strl.length), ...cc("hdrl"), ...avih, ...strl];
  // --- movi + idx1 ---
  let moviSize = 4; const idx = []; let off = 4;                       // offset idx1 dihitung dari fourcc 'movi'
  for (const f of ok) { const pad = f.length & 1; idx.push({ off, size: f.length }); off += 8 + f.length + pad; moviSize += 8 + f.length + pad; }
  const idx1Size = idx.length * 16;
  const total = 12 + hdrl.length + 8 + moviSize + 8 + idx1Size;
  const out = new Uint8Array(total); let p = 0;
  const put = (arr) => { out.set(arr, p); p += arr.length; };
  put([...cc("RIFF"), ...u32(total - 8), ...cc("AVI ")]); put(hdrl);
  put([...cc("LIST"), ...u32(moviSize), ...cc("movi")]);
  for (const f of ok) { put([...cc("00dc"), ...u32(f.length)]); out.set(f, p); p += f.length; if (f.length & 1) out[p++] = 0; }
  put([...cc("idx1"), ...u32(idx1Size)]);
  for (const e of idx) put([...cc("00dc"), ...u32(0x10), ...u32(e.off), ...u32(e.size)]);
  return { bytes: out, width: w, height: h, frames: n, durationSec: Math.max(1, Math.round(n / fps)) };
}
