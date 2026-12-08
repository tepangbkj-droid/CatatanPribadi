// =====================================================================================
// ts2mp4.js — konversi klip MPEG-TS (segmen HLS) berisi H.264 menjadi MP4 ("faststart") tanpa ffmpeg, murni JavaScript.
// Tujuan: Telegram memutar hasilnya langsung lewat sendVideo (berkas .ts hanya tampil sebagai dokumen).
//
//   const r = tsToMp4(uint8array)   // -> { mp4: Uint8Array, width, height, durationSec, frames } | null
//
// Lingkup: hanya TRACK VIDEO H.264 (stream_type 0x1B). Audio diabaikan (kamera CCTV publik umumnya tanpa audio). Tidak mengubah piksel:
// ini remux (salin bitstream), jadi cepat dan hemat CPU Worker. Mulai dari bingkai IDR pertama agar klip bisa diputar dari awal.
// Mengembalikan null bila bukan H.264 / tidak ada IDR / SPS tak terbaca; pemanggil lalu jatuh kembali ke pengiriman .ts.
// =====================================================================================

const TS = 188;

function u32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
function u16(n) { return [(n >>> 8) & 255, n & 255]; }
function str(s) { return [...s].map((c) => c.charCodeAt(0)); }
function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const o = new Uint8Array(n); let off = 0;
  for (const p of parts) { o.set(p, off); off += p.length; }
  return o;
}
function box(type, ...payload) {
  const body = concat(payload.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p))));
  return concat([Uint8Array.from([...u32(8 + body.length), ...str(type)]), body]);
}
const fullBox = (type, ver, flags, ...p) => box(type, [ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...p);

// ---------- demux TS ----------
function findSync(d) {
  for (let i = 0; i < Math.min(d.length, 4 * TS); i++) if (d[i] === 0x47 && (d.length < i + 2 * TS || d[i + TS] === 0x47)) return i;
  return -1;
}
function readPts(d, o) {
  return ((d[o] & 0x0e) * 536870912) + (d[o + 1] * 4194304) + ((d[o + 2] & 0xfe) * 16384) + (d[o + 3] * 128) + (d[o + 4] >>> 1);   // 33 bit, tanpa operator bit 32-bit
}
/** Kembalikan daftar PES video { pts, dts, data } berurutan waktu kedatangan. */
export function demuxVideoPes(d) {
  const start = findSync(d); if (start < 0) return null;
  let pmtPid = -1, vPid = -1;
  const pes = []; let cur = null;
  const flush = () => { if (cur && cur.chunks.length) { cur.data = concat(cur.chunks); pes.push(cur); } cur = null; };
  for (let p = start; p + TS <= d.length; p += TS) {
    if (d[p] !== 0x47) continue;
    const pusi = (d[p + 1] & 0x40) !== 0, pid = ((d[p + 1] & 0x1f) << 8) | d[p + 2], afc = (d[p + 3] >> 4) & 3;
    let o = p + 4;
    if (afc === 2 || afc === 0) continue;
    if (afc === 3) o += 1 + d[o];
    if (o >= p + TS) continue;
    if (pid === 0 && pmtPid < 0 && pusi) {                         // PAT
      const t = o + 1 + d[o];                                      // pointer_field
      const secLen = ((d[t + 1] & 0x0f) << 8) | d[t + 2];
      for (let i = t + 8; i + 4 <= t + 3 + secLen - 4; i += 4) { const prog = (d[i] << 8) | d[i + 1]; if (prog !== 0) { pmtPid = ((d[i + 2] & 0x1f) << 8) | d[i + 3]; break; } }
    } else if (pid === pmtPid && vPid < 0 && pusi) {               // PMT
      const t = o + 1 + d[o];
      const secLen = ((d[t + 1] & 0x0f) << 8) | d[t + 2], progInfo = ((d[t + 10] & 0x0f) << 8) | d[t + 11];
      let i = t + 12 + progInfo; const end = t + 3 + secLen - 4;
      while (i + 5 <= end) { const type = d[i], ePid = ((d[i + 1] & 0x1f) << 8) | d[i + 2], esLen = ((d[i + 3] & 0x0f) << 8) | d[i + 4]; if (type === 0x1b) { vPid = ePid; break; } i += 5 + esLen; }
    } else if (pid === vPid && vPid >= 0) {
      if (pusi) {
        flush();
        if (d[o] === 0 && d[o + 1] === 0 && d[o + 2] === 1) {
          const flags = d[o + 7], hl = d[o + 8]; let pts = null, dts = null;
          if (flags & 0x80) pts = readPts(d, o + 9);
          if (flags & 0x40) dts = readPts(d, o + 14);
          cur = { pts, dts: dts == null ? pts : dts, chunks: [d.subarray(o + 9 + hl, p + TS)] };
          continue;
        }
      }
      if (cur) cur.chunks.push(d.subarray(o, p + TS));
    }
  }
  flush();
  return vPid < 0 ? null : pes;
}

// ---------- H.264 ----------
export function splitAnnexB(d) {
  const nals = []; let i = 0, s = -1; const n = d.length;
  while (i + 2 < n) {
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) { if (s >= 0) { let e = i; while (e > s && d[e - 1] === 0) e--; if (e > s) nals.push(d.subarray(s, e)); } s = i + 3; i += 3; }
    else i++;
  }
  if (s >= 0 && s < n) { let e = n; while (e > s && d[e - 1] === 0) e--; if (e > s) nals.push(d.subarray(s, e)); }
  return nals;
}
function unescapeRbsp(b) { const o = []; for (let i = 0; i < b.length; i++) { if (i >= 2 && b[i] === 3 && b[i - 1] === 0 && b[i - 2] === 0) continue; o.push(b[i]); } return Uint8Array.from(o); }
export function parseSps(nal) {
  try {
    const b = unescapeRbsp(nal.subarray(1)); let pos = 0;
    const bit = () => { const v = (b[pos >> 3] >> (7 - (pos & 7))) & 1; pos++; return v; };
    const bits = (n) => { let v = 0; for (let k = 0; k < n; k++) v = v * 2 + bit(); return v; };
    const ue = () => { let z = 0; while (bit() === 0 && z < 32) z++; return z ? (2 ** z - 1) + bits(z) : 0; };
    const se = () => { const k = ue(); return (k & 1) ? (k + 1) / 2 : -k / 2; };
    const profile = bits(8); bits(8); bits(8); ue();
    let chroma = 1;
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chroma = ue(); if (chroma === 3) bit(); ue(); ue(); bit();
      if (bit()) { for (let k = 0; k < (chroma !== 3 ? 8 : 12); k++) { if (bit()) { let last = 8, next = 8; const size = k < 6 ? 16 : 64; for (let j = 0; j < size; j++) { if (next !== 0) { next = (last + se() + 256) % 256; } last = next === 0 ? last : next; } } } }
    }
    ue();
    const poc = ue(); if (poc === 0) ue(); else if (poc === 1) { bit(); se(); se(); const n = ue(); for (let k = 0; k < n; k++) se(); }
    ue(); bit();
    const wMbs = ue() + 1, hMap = ue() + 1, frameMbsOnly = bit(); if (!frameMbsOnly) bit(); bit();
    let cl = 0, cr = 0, ct = 0, cb = 0;
    if (bit()) { cl = ue(); cr = ue(); ct = ue(); cb = ue(); }
    const cux = chroma === 0 ? 1 : (chroma === 3 ? 1 : 2), cuy = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
    const width = wMbs * 16 - (cl + cr) * cux, height = (2 - frameMbsOnly) * hMap * 16 - (ct + cb) * (chroma === 0 ? (2 - frameMbsOnly) : cuy);
    if (!(width > 0 && height > 0 && width < 8192 && height < 8192)) return null;
    return { width, height, profile };
  } catch (e) { return null; }
}

// ---------- mux MP4 ----------
export function tsToMp4(data) {
  const pes = demuxVideoPes(data); if (!pes || !pes.length) return null;
  let sps = null, pps = null; const samples = [];
  for (const u of pes) {
    if (u.pts == null) continue;
    const nals = splitAnnexB(u.data); let idr = false; const keep = [];
    for (const n of nals) {
      const t = n[0] & 0x1f;
      if (t === 7) { if (!sps) sps = Uint8Array.from(n); }
      else if (t === 8) { if (!pps) pps = Uint8Array.from(n); }
      else if (t === 5) { idr = true; keep.push(n); }
      else if (t === 1 || t === 2 || t === 3 || t === 4) keep.push(n);          // irisan non-IDR; AUD(9)/SEI(6)/filler(12) dibuang
    }
    if (!keep.length) continue;
    if (!samples.length && !idr) continue;                                          // mulai dari IDR pertama
    const parts = []; for (const n of keep) { parts.push(Uint8Array.from(u32(n.length))); parts.push(n); }
    samples.push({ data: concat(parts), pts: u.pts, dts: u.dts, sync: idr });
  }
  if (!sps || !pps || samples.length < 2) return null;
  const info = parseSps(sps); if (!info) return null;
  // timeline 90 kHz (PTS/DTS 33 bit bisa melingkar: dibuka lipatannya)
  const WRAP = 2 ** 33; let prevD = samples[0].dts, offD = 0;
  for (const s of samples) { if (s.dts + offD < prevD - WRAP / 2) offD += WRAP; s.dts += offD; prevD = s.dts; s.pts += offD; if (s.pts < s.dts - WRAP / 2) s.pts += WRAP; }
  const base = samples[0].dts; for (const s of samples) { s.dts -= base; s.pts -= base; }
  for (let i = 0; i < samples.length; i++) {
    const nx = samples[i + 1]; let dur = nx ? nx.dts - samples[i].dts : 0;
    if (!(dur > 0)) dur = i ? samples[i - 1].dur : 3000;
    samples[i].dur = Math.max(1, Math.min(dur, 90000));
  }
  const total = samples.reduce((a, s) => a + s.dur, 0), TSC = 90000;
  const minCtts = Math.min(...samples.map((s) => s.pts - s.dts)), needCtts = samples.some((s) => s.pts !== s.dts);
  const firstOffset = Math.max(0, samples[0].pts - samples[0].dts);

  const avcC = box("avcC", [1, sps[1], sps[2], sps[3], 0xff, 0xe1], u16(sps.length), sps, [1], u16(pps.length), pps);
  const avc1 = box("avc1", [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], u16(info.width), u16(info.height),
    [0, 0x48, 0, 0, 0, 0x48, 0, 0, 0, 0, 0, 0, 0, 1], new Array(32).fill(0), [0, 0x18, 0xff, 0xff], avcC);
  const stsd = fullBox("stsd", 0, 0, u32(1), avc1);
  const runs = []; for (const s of samples) { const l = runs[runs.length - 1]; if (l && l.d === s.dur) l.n++; else runs.push({ n: 1, d: s.dur }); }
  const stts = fullBox("stts", 0, 0, u32(runs.length), ...runs.map((r) => [...u32(r.n), ...u32(r.d)]));
  const syncIdx = []; samples.forEach((s, i) => { if (s.sync) syncIdx.push(i + 1); });
  const stss = fullBox("stss", 0, 0, u32(syncIdx.length), ...syncIdx.map((i) => u32(i)));
  const cRuns = []; for (const s of samples) { const o = s.pts - s.dts - 0, l = cRuns[cRuns.length - 1]; if (l && l.o === o) l.n++; else cRuns.push({ n: 1, o }); }
  const ctts = needCtts ? fullBox("ctts", 0, 0, u32(cRuns.length), ...cRuns.map((r) => [...u32(r.n), ...u32(Math.max(0, r.o))])) : null;
  const stsc = fullBox("stsc", 0, 0, u32(1), u32(1), u32(samples.length), u32(1));
  const stsz = fullBox("stsz", 0, 0, u32(0), u32(samples.length), ...samples.map((s) => u32(s.data.length)));
  const durMs = total / TSC;
  const build = (mdatOff) => {
    const stco = fullBox("stco", 0, 0, u32(1), u32(mdatOff));
    const stbl = box("stbl", stsd, stts, stss, ...(ctts ? [ctts] : []), stsc, stsz, stco);
    const dinf = box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)));
    const minf = box("minf", fullBox("vmhd", 0, 1, [0, 0, 0, 0, 0, 0, 0, 0]), dinf, stbl);
    const mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(TSC), u32(total), [0x55, 0xc4, 0, 0]);
    const hdlr = fullBox("hdlr", 0, 0, u32(0), str("vide"), new Array(12).fill(0), [...str("VideoHandler"), 0]);
    const mdia = box("mdia", mdhd, hdlr, minf);
    const edts = box("edts", fullBox("elst", 0, 0, u32(1), u32(Math.round(durMs * 1000)), u32(firstOffset), [0, 1, 0, 0]));   // elst: media_time = offset PTS awal (B-frame)
    const tkhd = fullBox("tkhd", 0, 7, u32(0), u32(0), u32(1), u32(0), u32(Math.round(durMs * 1000)), new Array(8).fill(0), [0, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0], u32(info.width * 65536), u32(info.height * 65536));
    const trak = box("trak", tkhd, edts, mdia);
    const mvhd = fullBox("mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(Math.round(durMs * 1000)), [0, 1, 0, 0, 1, 0], new Array(10).fill(0),
      [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0], new Array(24).fill(0), u32(2));
    return box("moov", mvhd, trak);
  };
  const ftyp = box("ftyp", str("isom"), u32(512), str("isom"), str("iso2"), str("avc1"), str("mp41"));
  const moov0 = build(0), mdatOff = ftyp.length + moov0.length + 8;
  const moov = build(mdatOff);
  const mdat = box("mdat", ...samples.map((s) => s.data));
  return { mp4: concat([ftyp, moov, mdat]), width: info.width, height: info.height, durationSec: Math.max(1, Math.round(durMs)), frames: samples.length };
}
