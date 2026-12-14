import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; import { resolve } from "node:path";
import { loadSet, STUB_INDEX } from "./helpers/set.mjs"; import { ROOT } from "./helpers/load.mjs"; import { jpeg } from "./avi.test.mjs";
// End-to-end tanpa header Origin/Referer browser: cctv-near (cron) -> cctvrec -> proxy internal entry.js -> upstream ATCS, lalu tg-video + ts2mp4 SUNGGUHAN -> Telegram (fetch ditangkap).
const SEG = new Uint8Array(readFileSync(resolve(ROOT, "tests/fixtures/seg-h264-96x72.ts")));       // segmen MPEG-TS H.264 nyata (ffmpeg), 96x72
const REAL = new Set(["proxyhook.js", "proxyfetch.js", "atcsresolve.js"]), OVERRIDE = { withFirebaseEnv: "export const withFirebaseEnv = (env) => env;" };
const src = readFileSync(resolve(ROOT, "gps-worker/entry.js"), "utf8"), mods = {}, rep = [];
for (const m of src.matchAll(/^import\s+(.+?)\s+from\s+"\.\/([\w-]+\.js)";$/gm)) {
  const [, spec, file] = m, name = file.replace(/\.js$/, ".mjs"); rep.push([`"./${file}"`, `"./${name}"`]);
  if (REAL.has(file)) { mods[name] = ["gps-worker/" + file, []]; continue; }
  const names = []; const nm = spec.match(/\{([^}]*)\}/); if (nm) nm[1].split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean).forEach((n) => names.push(n));
  mods[name] = (mods[name] || "") + (/^\w+\s*(,|$)/.test(spec) ? "export default {};\n" : "") + names.map((n) => OVERRIDE[n] || `export const ${n} = async () => ({});`).join("\n");
}
mods["entry.mjs"] = ["gps-worker/entry.js", rep];
mods["parse.mjs"] = `export function parseM3u8(text, base){const L=String(text||"").split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);if(!L.length||!L[0].startsWith("#EXTM3U"))return{kind:"invalid"};return{kind:"media",segments:L.filter(l=>!l.startsWith("#")).map(l=>({url:new URL(l,base).toString()}))}}
export async function proximityClip(){return null} export async function readStoredClip(){return null} export async function deleteStoredClip(){} export async function getAutoSwitch(){return true}`;
mods["streams.mjs"] = `export default { i: ["cam-hls", "cam-jpg"], u: ["/api/proxy/cctv/balitower-m/263", "/api/proxy/cctv/balitower-m/264"] };`;
mods["geo.mjs"] = (mods["geo.mjs"] || "").split("\n").filter((l) => !/export const (telegram|telegramConfig) /.test(l)).join("\n") + `
export async function telegram(e,t){globalThis.__text.push(t);return{ok:true}} export function telegramConfig(){return{missing:[],token:"TKN",ids:["42"]}}`;
mods["gpsfix.mjs"] = "export const HARD_REJECT=[]; export function smoothFix(){return null}";
mods["djkastub.mjs"] = `export const DJKA_CAMERAS = []; export async function djkaSegments(){return{segments:[],reason:"x"}} export async function djkaSnapshotBurst(){return[]} export function isDjkaId(){return false}`;
mods["ts2mp4.mjs"] = ["gps-worker/ts2mp4.js", []];
mods["tg-video.mjs"] = ["gps-worker/tg-video.js", [['"./ts2mp4.js"', '"./ts2mp4.mjs"']]];
mods["cctvrec.mjs"] = ["gps-worker/cctvrec.js", [['import GEO_STREAMS from "./cctv-streams.json";', 'import GEO_STREAMS from "./streams.mjs";'], ['"./proxyhook.js"', '"./proxyhook.mjs"'], ['"./cctv.js"', '"./parse.mjs"'], ['"./djka.js"', '"./djkastub.mjs"'], ['"./tg-video.js"', '"./tg-video.mjs"'], ['"./geo.js"', '"./geo.mjs"']]];
const GEO = { n: 2, i: ["cam-hls", "cam-jpg"], t: ["Utan Kayu Utara 001", "Rawa Sari 013"], la: [-620000, -620000], ln: [10685000, 10685000] };
mods["near.mjs"] = ["gps-worker/cctv-near.js", [['import GEO from "./cctv-geo.json";', `const GEO = ${JSON.stringify(GEO)};`], ['"./geo.js"', '"./geo.mjs"'], ['"./cctv.js"', '"./parse.mjs"'], ['"./tg-video.js"', '"./tg-video.mjs"'], ['"./gpsfix.js"', '"./gpsfix.mjs"'], ['"./djka.js"', '"./djkastub.mjs"'], ['"./cctvrec.js"', '"./cctvrec.mjs"']]];
{ const have = new Set([...(mods["index.mjs"] || "").matchAll(/export (?:const|default) (\w+)?/g)].map((m) => m[1] || "default")); let extra = "";      // stub index.js = hasil otomatis (untuk entry.js) + STUB_INDEX (untuk cctv-near / cctvrec)
  for (const blk of STUB_INDEX.split(/\n(?=export )/)) { const nm = (blk.match(/^export (?:async )?(?:function|const) (\w+)/) || [])[1]; if (nm && !have.has(nm)) extra += blk + "\n"; else if (!nm) extra += blk + "\n"; }
  mods["index.mjs"] = (mods["index.mjs"] || "") + "\n" + extra; }
mods["harness.mjs"] = `import entry from "./entry.mjs"; export { entry }; export * from "./near.mjs";`;
globalThis.__text = [];
const H = await loadSet(mods, "harness.mjs");
const r2 = new Map(), AUDIO = { put: async (k, v) => { r2.set(k, new Uint8Array(v)); }, get: async (k) => r2.has(k) ? { arrayBuffer: async () => { const v = r2.get(k); return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength); } } : null,
  list: async ({ prefix }) => ({ objects: [...r2.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }), delete: async (ks) => { for (const k of [].concat(ks)) r2.delete(k); } };
const kv = new Map(), env = { TIMEZONE: "7", ALLOW_ORIGIN: "https://app.test", AUDIO, DB: { prepare: (sql) => ({ bind: (...a) => ({ first: async () => { if (/SELECT v FROM kv/.test(sql)) { const v = kv.get(a[0]); return v ? { v } : null; } return null; }, run: async () => { if (/INSERT INTO kv/.test(sql)) kv.set(a[0], a[1]); } }) }) } };
const sent = [], upstream = [], statuses = [];
globalThis.fetch = async (url, init) => { url = String(url); init = init || {};
  if (url.startsWith("https://api.telegram.org/")) { sent.push({ method: url.split("/").pop(), fd: init.body }); return new Response("{}", { status: 200 }); }
  upstream.push({ url, h: new Headers(init.headers) });
  if (url.endsWith("/balitower-m/263")) return new Response("#EXTM3U\n" + [1, 2, 3, 4, 5].map((i) => "#EXTINF:2,\nseg" + i + ".ts").join("\n") + "\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } });
  if (/\/balitower-m\/seg\d\.ts$/.test(url)) return new Response(SEG, { headers: { "content-type": "video/mp2t" } });
  if (url.endsWith("/balitower-m/264")) return new Response(jpeg(320, 180, 9), { headers: { "content-type": "image/jpeg" } });       // kamera hanya gambar (snapshot/MJPEG)
  return new Response("?", { status: 404 }); };
const T = () => Date.now() - 170000, ent = (id, at, o) => ({ entityId: id, kind: "vehicle", name: "Motor GS10G", lat: -6.2, lng: 106.85, speedKmh: 33, acc: 0, at, ...o });
const FAR = { lat: -6.19 };

test("cron tanpa Origin/Referer: playlist + 4 segmen .ts diunduh lewat proxy internal (tanpa HTTP 403), dibungkus MP4 oleh ts2mp4 dan dikirim sendVideo dengan caption lengkap", async () => {
  const t0 = T(); const a = await H.cctvProximityTick(env, ent("vehicle:gs10g", t0));
  const hls = a.near.find((n) => n.id === "cam-hls"); assert.equal(hls.rec, "ts"); assert.equal(hls.n, 4); assert.equal(hls.reason, undefined);
  assert.ok(upstream.length >= 5 && upstream.every((u) => u.h.get("referer") === "https://atcsindonesia.com/cctv"));              // Referer ATCS ikut ke upstream; tak ada panggilan yang ditolak
  const b = await H.cctvProximityTick(env, ent("vehicle:gs10g", t0 + 60000, FAR));
  assert.ok(b.gone.every((g) => g.clip)); const vid = sent.find((s) => s.method === "sendVideo"); assert.ok(vid, "sendVideo harus dipanggil");
  const file = vid.fd.get("video"); assert.match(file.name, /^cctv_cam-hls_\d+\.mp4$/); const bytes = new Uint8Array(await file.arrayBuffer());
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), "ftyp"); assert.equal(vid.fd.get("supports_streaming"), "true");
  const cap = vid.fd.get("caption"); assert.match(cap, /Utan Kayu Utara 001/); assert.match(cap, /Motor GS10G/); assert.match(cap, /33 km\/jam/); assert.match(cap, /maps\.google\.com\/\?q=-6\.2/); assert.match(cap, /masuk .* keluar .* WIB/);
  assert.ok(!globalThis.__text.join("\n").match(/403|Origin\/Referer/)); assert.equal(r2.size, 0);
});
test("kamera hanya gambar (playlist gagal): 5 frame JPEG berjeda 1,5 dtk dikirim sebagai album sendMediaGroup, bukan 'snapshot: tidak ada gambar'", async () => {
  sent.length = 0; globalThis.__text.length = 0;
  const t0 = T(); const a = await H.cctvProximityTick(env, ent("u:ibu", t0, { kind: "family", name: "Ibu", entityId: "u:ibu", speedKmh: undefined }));
  const jpg = a.near.find((n) => n.id === "cam-jpg"); assert.equal(jpg.rec, "jpg"); assert.equal(jpg.n, 5);
  await H.cctvProximityTick(env, ent("u:ibu", t0 + 60000, { kind: "family", name: "Ibu", entityId: "u:ibu", ...FAR }));
  const album = sent.find((s) => s.method === "sendMediaGroup"); assert.ok(album); const media = JSON.parse(album.fd.get("media")); assert.equal(media.length, 5); assert.match(media[0].caption, /Rawa Sari 013/); assert.match(media[0].caption, /Ibu/);
  assert.equal(album.fd.get("p0").type, "image/jpeg"); assert.ok(!globalThis.__text.join("\n").includes("tidak ada gambar"));
});
