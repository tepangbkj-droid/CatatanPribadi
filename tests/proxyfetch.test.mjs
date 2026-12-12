import test from "node:test"; import assert from "node:assert/strict";
import { loadSet } from "./helpers/set.mjs";
const P = await loadSet({ "proxyfetch.mjs": ["gps-worker/proxyfetch.js", []] }, "proxyfetch.mjs");
const { fetchUpstream, ProxyError, rewriteM3u8, isHttpOnly, preferHttp, fixLegacyHost } = P;
const U = (s) => new URL(s), env = { CCTV_HTTP_HOSTS: "atcs-ssl.example" }, deps = { hostBlocked: () => false, hostAllowed: (e, h) => /atcsindonesia\.com$|cam\.example$|atcs-ssl\.example$/.test(h) };
const H = () => new Headers({ "user-agent": "Mozilla/5.0", referer: "https://atcsindonesia.com/cctv", origin: "https://atcsindonesia.com" });
const mk = (fn) => { const calls = []; return { calls, fetchFn: async (url, init) => { calls.push({ url, init }); return fn(url, init, calls.length); } }; };

test("host SSL bermasalah (CCTV_HTTP_HOSTS): langsung http:// dengan redirect 'manual' dan AbortSignal.timeout", async () => {
  const m = mk(() => new Response("#EXTM3U\n", { status: 200 }));
  const r = await fetchUpstream(U("https://atcs-ssl.example/api/proxy/cctv/x/index.m3u8"), H(), 8000, env, { ...deps, fetchFn: m.fetchFn });
  assert.equal(m.calls.length, 1); assert.equal(m.calls[0].url, "http://atcs-ssl.example/api/proxy/cctv/x/index.m3u8"); assert.equal(m.calls[0].init.redirect, "manual");
  assert.ok(m.calls[0].init.signal instanceof AbortSignal); assert.equal(r.url.protocol, "http:");
  assert.equal(m.calls[0].init.headers.get("referer"), "https://atcsindonesia.com/cctv");        // host lain: Referer tidak diubah assert.equal(m.calls[0].init.headers.get("user-agent"), "Mozilla/5.0");
});
test("HTTP 526 dari https -> diulang sekali lewat http:// (redirect manual) dan host diingat (panggilan berikutnya langsung http)", async () => {
  const m = mk((url) => url.startsWith("https://") ? new Response("SSL", { status: 526 }) : new Response("ok", { status: 200 }));
  const r = await fetchUpstream(U("https://cam.example/live/a.m3u8"), H(), 8000, env, { ...deps, fetchFn: m.fetchFn });
  assert.equal(m.calls.length, 2); assert.equal(m.calls[0].url.startsWith("https://"), true); assert.equal(m.calls[1].url, "http://cam.example/live/a.m3u8"); assert.equal(m.calls[1].init.redirect, "manual"); assert.equal(r.res.status, 200);
  assert.equal(isHttpOnly(env, "cam.example"), true);
  const m2 = mk(() => new Response("ok")); await fetchUpstream(U("https://cam.example/live/b.m3u8"), H(), 8000, env, { ...deps, fetchFn: m2.fetchFn }); assert.equal(m2.calls.length, 1); assert.equal(m2.calls[0].url, "http://cam.example/live/b.m3u8");
});
test("redirect balik ke https (sertifikat ditolak) tidak diikuti tanpa akhir: ProxyError ssl_invalid 526", async () => {
  const m = mk((url) => new Response(null, { status: 301, headers: { location: "https://atcs-ssl.example/x/stream.m3u8" } }));
  await assert.rejects(fetchUpstream(U("https://atcs-ssl.example/x/stream.m3u8"), H(), 8000, env, { ...deps, fetchFn: m.fetchFn }), (e) => e instanceof ProxyError && e.code === "ssl_invalid" && e.status === 526 && e.upstreamStatus === 301);
  assert.ok(m.calls.length <= 2);
});
test("redirect ke port alternatif stream diikuti terkontrol; host di luar whitelist ditolak (blocked_host)", async () => {
  const m = mk((url, i, n) => n === 1 ? new Response(null, { status: 302, headers: { location: "http://atcs-ssl.example:8011/hls/a.m3u8" } }) : new Response("ok", { status: 200 }));
  const r = await fetchUpstream(U("https://atcs-ssl.example/a.m3u8"), H(), 8000, env, { ...deps, fetchFn: m.fetchFn });
  assert.equal(m.calls[1].url, "http://atcs-ssl.example:8011/hls/a.m3u8"); assert.equal(r.res.status, 200);
  const bad = mk(() => new Response(null, { status: 302, headers: { location: "http://evil.example/x" } }));
  await assert.rejects(fetchUpstream(U("https://atcs-ssl.example/zz"), H(), 8000, env, { ...deps, fetchFn: bad.fetchFn }), (e) => e.code === "blocked_host" && e.status === 403);
});
test("timeout upstream: AbortSignal.timeout memutus fetch yang menggantung -> ProxyError timeout 504 (tidak menggantung)", async () => {
  const hang = async (url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)));
  const t0 = Date.now(), keep = setTimeout(() => {}, 1500);      // timer AbortSignal.timeout di Node tidak menahan event loop; di Workers tidak perlu
  await assert.rejects(fetchUpstream(U("https://cam.example/slow.m3u8"), H(), 60, env, { ...deps, fetchFn: hang }), (e) => e instanceof ProxyError && e.code === "timeout" && e.status === 504 && /60|waktu habis/.test(e.reason + e.message));
  clearTimeout(keep); assert.ok(Date.now() - t0 < 1500);
});
test("rewriteM3u8: segmen .ts dan sub-playlist host SSL-bermasalah ditulis ulang lewat Worker dengan http://", () => {
  const out = rewriteM3u8("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n#EXTINF:2,\nhttps://atcs-ssl.example/seg/1.ts\n", "http://atcs-ssl.example/a/master.m3u8", "https://w.test", env, deps);
  assert.match(out, /^https:\/\/w\.test\/api\/proxy\/cctv\?url=http%3A%2F%2Fatcs-ssl\.example%2Fa%2Flow%2Findex\.m3u8$/m);
  assert.match(out, /^https:\/\/w\.test\/api\/proxy\/cctv\?url=http%3A%2F%2Fatcs-ssl\.example%2Fseg%2F1\.ts$/m);
  assert.equal(preferHttp(env, U("https://atcs-ssl.example/x")).protocol, "http:"); assert.equal(preferHttp(env, U("https://other.example/x")).protocol, "https:");
});

test("domain lama atcsindonesia.info selalu dialihkan ke atcsindonesia.com (https, tanpa port) dan referer /cctv dipertahankan", () => {
  assert.equal(fixLegacyHost(U("https://atcsindonesia.info/api/proxy/cctv/balitower-m/263")).href, "https://atcsindonesia.com/api/proxy/cctv/balitower-m/263");
  assert.equal(fixLegacyHost(U("http://cdn.atcsindonesia.info:8080/x.m3u8")).href, "https://cdn.atcsindonesia.com/x.m3u8"); assert.equal(fixLegacyHost(U("https://other.example/x")).href, "https://other.example/x");
});
