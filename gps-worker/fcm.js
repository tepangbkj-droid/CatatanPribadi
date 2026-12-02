// =====================================================================================
// fcm.js — kirim FCM (HTTP v1) langsung dari gps-worker memakai service account Firebase.
// Kredensial dibaca (berurutan) dari secret berikut; nilai pertama yang ADA dan bisa dibaca dipakai:
//   FIREBASE_SERVICE_ACCOUNT_JSON | FIREBASE_SERVICE_ACCOUNT | GOOGLE_SERVICE_ACCOUNT_JSON | GOOGLE_SERVICE_ACCOUNT   (seluruh file JSON service account)
//   cadangan lama: SA_CLIENT_EMAIL + SA_PRIVATE_KEY (+ FIREBASE_PROJECT_ID; bila kosong dipakai project_id dari JSON)
// Parser tahan salinan dari HP: kutip pembungkus ekstra, kutip pintar “ ”, BOM, newline mentah di dalam "private_key", "\n" literal / "\\n" ganda.
// Token perangkat dibaca dari Firestore: bukukas_shared/{fid}/fcm/{uid}.
// =====================================================================================
const enc = new TextEncoder();
const b64url = (buf) => { let s = ""; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"); };
function b64Body(body) {
  const b = atob(body), u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer;
}

export const SA_ENV_NAMES = ["FIREBASE_SERVICE_ACCOUNT_JSON", "FIREBASE_SERVICE_ACCOUNT", "GOOGLE_SERVICE_ACCOUNT_JSON", "GOOGLE_SERVICE_ACCOUNT"];

// Escape newline/tab MENTAH yang berada di dalam string JSON (hasil salin-tempel) supaya JSON.parse tidak gagal.
function escapeRawControlInStrings(t) {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === "\\") { out += ch; esc = true; continue; }
      if (ch === "\"") { out += ch; inStr = false; continue; }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      out += ch;
    } else { if (ch === "\"") inStr = true; out += ch; }
  }
  return out;
}

// Ubah isi secret (string / objek) menjadi objek service account. Melempar { reason } bila tidak bisa dibaca.
function parseSaValue(v) {
  if (v && typeof v === "object") return v;
  let t = String(v == null ? "" : v).replace(/^\uFEFF/, "").trim();
  if (!t) throw { reason: "kosong" };
  t = t.replace(/[\u201C\u201D\u201E\u201F\u00AB\u00BB]/g, "\"").replace(/[\u2018\u2019]/g, "'");
  // pembungkus kutip ekstra: '{...}'  atau  "{...}"  (JSON di dalam string)
  for (let i = 0; i < 3; i++) {
    if (t.length > 1 && /^["']/.test(t) && t[t.length - 1] === t[0] && /^["']\s*\\?\s*\{/.test(t)) {
      const inner = t.slice(1, -1).trim();
      if (t[0] === "\"") { try { const un = JSON.parse(t); if (typeof un === "string") { t = un.trim(); continue; } } catch (e) { /* lanjut: potong saja */ } }
      t = inner; continue;
    }
    break;
  }
  const tries = [t, escapeRawControlInStrings(t)];
  for (const x of tries) {
    try { const o = JSON.parse(x); if (typeof o === "string") { try { return JSON.parse(escapeRawControlInStrings(o)); } catch (e) { /* lanjut */ } } else if (o && typeof o === "object") return o; } catch (e) { /* coba berikutnya */ }
  }
  // cadangan terakhir: ambil field penting dengan regex (JSON rusak ringan, mis. koma/kurung hilang)
  const grab = (k) => { const m = t.match(new RegExp("\"" + k + "\"\\s*:\\s*\"([\\s\\S]*?)\"\\s*(?:,\\s*\"|\\}|$)")); return m ? m[1] : ""; };
  const o = { client_email: grab("client_email"), private_key: grab("private_key"), project_id: grab("project_id") };
  if (o.client_email && o.private_key) return o;
  throw { reason: "JSON service account tidak bisa dibaca (salin ulang seluruh isi file .json)" };
}

// "\n" literal (satu atau dua garis miring), CRLF, newline mentah, spasi nyasar -> badan base64 PKCS#8 murni.
function normalizePrivateKey(k) {
  let t = String(k == null ? "" : k).trim().replace(/^["']+|["']+$/g, "");
  t = t.replace(/\\+r/g, "").replace(/\\+n/g, "\n");
  if (/BEGIN RSA PRIVATE KEY/.test(t)) throw { reason: "private_key berformat PKCS#1 (butuh PKCS#8 \"BEGIN PRIVATE KEY\" dari file service account Firebase)" };
  const m = t.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  const body = (m ? m[1] : t.replace(/-----[^-]+-----/g, "")).replace(/[^A-Za-z0-9+/=]/g, "");
  if (body.length < 600) throw { reason: "private_key kosong / terpotong (panjang " + body.length + ")" };
  return body;
}
const wrapPem = (body) => "-----BEGIN PRIVATE KEY-----\n" + (body.match(/.{1,64}/g) || []).join("\n") + "\n-----END PRIVATE KEY-----\n";

const saCache = { sig: null, val: null };
/** Sinkron. Hasil: { ok, email, keyBody, projectId, source, error }. error = alasan singkat (TANPA isi kunci). */
export function serviceAccount(env) {
  const raws = SA_ENV_NAMES.map((n) => [n, env[n]]).concat([["SA_CLIENT_EMAIL", env.SA_CLIENT_EMAIL], ["SA_PRIVATE_KEY", env.SA_PRIVATE_KEY], ["FIREBASE_PROJECT_ID", env.FIREBASE_PROJECT_ID]]);
  const sig = raws.map(([n, v]) => n + "=" + (v && typeof v === "object" ? JSON.stringify(v) : String(v == null ? "" : v))).join("\u0001");
  if (saCache.sig === sig && saCache.val) return saCache.val;
  let val;
  const tried = [];
  for (const [name, raw] of raws.slice(0, SA_ENV_NAMES.length)) {
    if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) continue;
    try {
      const o = parseSaValue(raw);
      if (!o.client_email) throw { reason: "client_email tidak ada" };
      if (!o.private_key) throw { reason: "private_key tidak ada" };
      const keyBody = normalizePrivateKey(o.private_key);
      val = { ok: true, email: String(o.client_email).trim(), keyBody, projectId: String(env.FIREBASE_PROJECT_ID || o.project_id || "").trim(), source: name, error: "" };
      break;
    } catch (e) { tried.push(name + ": " + ((e && e.reason) || "gagal")); }
  }
  if (!val && env.SA_CLIENT_EMAIL && env.SA_PRIVATE_KEY) {
    try { val = { ok: true, email: String(env.SA_CLIENT_EMAIL).trim(), keyBody: normalizePrivateKey(env.SA_PRIVATE_KEY), projectId: String(env.FIREBASE_PROJECT_ID || "").trim(), source: "SA_CLIENT_EMAIL+SA_PRIVATE_KEY", error: "" }; }
    catch (e) { tried.push("SA_PRIVATE_KEY: " + ((e && e.reason) || "gagal")); }
  }
  if (!val) val = { ok: false, email: "", keyBody: "", projectId: String(env.FIREBASE_PROJECT_ID || "").trim(), source: "", error: tried.length ? tried.join(" | ").slice(0, 200) : "secret service account belum diisi (" + SA_ENV_NAMES.join(" / ") + ")" };
  if (val.ok && !val.projectId) val = { ...val, ok: false, error: "project id kosong: JSON tanpa project_id dan FIREBASE_PROJECT_ID belum diisi" };
  saCache.sig = sig; saCache.val = val;
  return val;
}
export const projectIdOf = (env) => serviceAccount(env).projectId;
export const fcmReady = (env) => serviceAccount(env).ok;

/** Env dengan FIREBASE_PROJECT_ID / SA_CLIENT_EMAIL / SA_PRIVATE_KEY yang sudah diturunkan dari JSON, agar kode lain (security.js, dll.) ikut bekerja. */
const envMemo = new WeakMap();
export function withFirebaseEnv(env) {
  if (!env || typeof env !== "object") return env;
  if (envMemo.has(env)) return envMemo.get(env);
  let out = env;
  try {
    const sa = serviceAccount(env);
    if (sa.ok && (env.SA_CLIENT_EMAIL !== sa.email || !env.SA_PRIVATE_KEY || env.FIREBASE_PROJECT_ID !== sa.projectId || !/BEGIN PRIVATE KEY/.test(String(env.SA_PRIVATE_KEY || "")))) {
      out = { ...env, SA_CLIENT_EMAIL: sa.email, SA_PRIVATE_KEY: wrapPem(sa.keyBody), FIREBASE_PROJECT_ID: sa.projectId };
    }
  } catch (e) { out = env; }
  envMemo.set(env, out);
  return out;
}

/** Diagnosis untuk /api/health: tanpa membocorkan kunci. live=true juga meminta access token ke Google. */
let diagMemo = { at: 0, live: false, v: null };
export async function fcmDiagnose(env, live) {
  const sa = serviceAccount(env);
  if (!sa.ok) return { ok: false, source: sa.source || null, error: sa.error };
  if (diagMemo.v && diagMemo.live === !!live && Date.now() - diagMemo.at < (live ? 10000 : 60000) && diagMemo.sig === sa.email + sa.keyBody.length) return diagMemo.v;
  let v;
  try {
    await crypto.subtle.importKey("pkcs8", b64Body(sa.keyBody), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    v = { ok: true, source: sa.source, error: "" };
    if (live) { tokCache = null; await accessToken(env); }
  } catch (e) {
    const m = String((e && (e.reason || e.message)) || e).slice(0, 140);
    v = { ok: false, source: sa.source, error: live && /access token|Google/i.test(m) ? m : (/Google|token/i.test(m) ? m : "kunci tidak bisa diimpor (private_key rusak): " + m) };
  }
  diagMemo = { at: Date.now(), live: !!live, v, sig: sa.email + sa.keyBody.length };
  return v;
}

let tokCache = null;
async function accessToken(env) {
  if (tokCache && tokCache.exp > Date.now() + 120000) return tokCache.v;
  const sa = serviceAccount(env);
  if (!sa.ok) throw new Error("kredensial Firebase belum valid: " + sa.error);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64url(enc.encode(JSON.stringify({
    iss: sa.email, scope: "https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })));
  const key = await crypto.subtle.importKey("pkcs8", b64Body(sa.keyBody), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = b64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(head + "." + claim)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + claim + "." + sig }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("Google menolak service account: " + String(j.error_description || j.error || r.status).slice(0, 100));
  tokCache = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return tokCache.v;
}
const fsBase = (env, fid) => `https://firestore.googleapis.com/v1/projects/${projectIdOf(env)}/databases/(default)/documents/bukukas_shared/${fid}/fcm`;

export async function listTargets(env, fid) {
  const auth = { authorization: "Bearer " + (await accessToken(env)) };
  const r = await fetch(fsBase(env, fid) + "?pageSize=300", { headers: auth });
  const j = await r.json().catch(() => ({}));
  return (j.documents || []).map((d) => ({ id: d.name.split("/").pop(), token: d.fields && d.fields.token && d.fields.token.stringValue })).filter((t) => t.token);
}

/** data: objek string->string. mode "data" = senyap (dibangunkan ke AppMessagingService), "notif" = notifikasi + data. */
export async function sendTo(env, fid, targets, data, opts) {
  opts = opts || {};
  const auth = { authorization: "Bearer " + (await accessToken(env)) };
  const strData = {}; for (const k of Object.keys(data)) strData[k] = String(data[k]);
  let sent = 0;
  await Promise.all(targets.map(async (t) => {
    // data-only + prioritas HIGH: onMessageReceived Android selalu jalan walau app di-kill. opts.ttl = 0 => "0s" (kirim sekarang atau buang).
    const message = { token: t.token, data: strData, android: { priority: "HIGH", ttl: (Number.isFinite(opts.ttl) ? Math.max(0, opts.ttl) : 120) + "s" } };
    if (opts.notification) {
      message.notification = { title: opts.notification.title, body: opts.notification.body };
      message.android.notification = { channel_id: opts.channel || "family_alerts", tag: opts.tag, notification_priority: "PRIORITY_HIGH", visibility: "PUBLIC" };
    }
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${projectIdOf(env)}/messages:send`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ message }),
    });
    if (r.ok) { sent++; return; }
    const txt = await r.text().catch(() => "");
    if (/UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/.test(txt)) {
      await fetch(`${fsBase(env, fid)}/${encodeURIComponent(t.id)}`, { method: "DELETE", headers: auth }).catch(() => {});
    }
  }));
  return sent;
}

/** Simpan/perbarui token FCM satu anggota di bukukas_shared/{fid}/fcm/{uid} (dokumen yang sama dengan yang ditulis klien lewat pushSaveToken). */
export async function saveToken(env, fid, uid, o) {
  if (!fcmReady(env)) return false;
  const f = { token: fsStr(o.token), name: fsStr(o.name), platform: fsStr(o.platform), label: fsStr(o.label), at: { integerValue: String(Date.now()) } };
  const q = Object.keys(f).map((k) => "updateMask.fieldPaths=" + k).join("&");
  const r = await fetch(`${fsBase(env, fid)}/${encodeURIComponent(uid)}?${q}`, {
    method: "PATCH", headers: { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" }, body: JSON.stringify({ fields: f }),
  });
  return r.ok;
}

export async function broadcast(env, fid, data, opts) {
  const all = await listTargets(env, fid);
  // v4.2.6: pengirim SOS HP tidak boleh menerima push atas aksinya sendiri: kecualikan uid (dokumen fcm/{uid}) DAN token FCM perangkat pengirim.
  const ex = new Set(((opts && opts.exclude) || []).map(String)), exTok = new Set(((opts && opts.excludeTokens) || []).map(String).filter(Boolean));
  const send = all.filter((t) => !ex.has(String(t.id)) && !exTok.has(String(t.token)));
  return { targets: all.length, sent: send.length ? await sendTo(env, fid, send, data, opts) : 0, excluded: all.length - send.length };
}
export async function sendToMember(env, fid, uid, data, opts) {
  const all = await listTargets(env, fid);
  const t = all.filter((x) => x.id === uid);
  return { targets: t.length, sent: t.length ? await sendTo(env, fid, t, data, opts) : 0 };
}

// ---- Dokumen SOS aktif di Firestore: bukukas_shared/{fid}/active_sos/current ----
// Klien (index.html) mendengarkannya dengan onSnapshot sehingga layar merah muncul tanpa menunggu polling. Gagal = diabaikan (polling 5 dtk menjadi cadangan).
const sosDocUrl = (env, fid) => `https://firestore.googleapis.com/v1/projects/${projectIdOf(env)}/databases/(default)/documents/bukukas_shared/${fid}/active_sos/current`;
const fsStr = (v) => ({ stringValue: String(v === undefined || v === null ? "" : v) });
export async function setActiveSos(env, fid, o) {
  if (!fcmReady(env)) return false;
  const f = { status: fsStr("ACTIVE"), alarmId: fsStr(o.alarmId), source: fsStr(o.source), kind: fsStr(o.kind), title: fsStr(o.title), body: fsStr(o.body), address: fsStr(o.address),
    lat: fsStr(o.lat), lng: fsStr(o.lng), name: fsStr(o.name), senderId: fsStr(o.senderId), senderUid: fsStr(o.senderUid), senderDeviceId: fsStr(o.senderDeviceId), sourceType: fsStr(o.sourceType), sosKind: fsStr(o.sosKind), alarmMs: { integerValue: String(Math.floor(Number(o.alarmMs) || Date.now())) } };
  const q = Object.keys(f).map((k) => "updateMask.fieldPaths=" + k).join("&");
  const r = await fetch(sosDocUrl(env, fid) + "?" + q, { method: "PATCH", headers: { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" }, body: JSON.stringify({ fields: f }) });
  return r.ok;
}
// Dokumen SOS aktif -> status "RESOLVED" (dulu "CLEARED"; klien index.html menerima keduanya). by = siapa yang mengonfirmasi (opsional).
export async function clearActiveSos(env, fid, by) {
  if (!fcmReady(env)) return false;
  const q = ["status", "ackedAt", "resolvedBy"].map((k) => "updateMask.fieldPaths=" + k).join("&");
  const r = await fetch(sosDocUrl(env, fid) + "?" + q, { method: "PATCH", headers: { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" },
    body: JSON.stringify({ fields: { status: fsStr("RESOLVED"), ackedAt: { integerValue: String(Date.now()) }, resolvedBy: fsStr(String(by || "").slice(0, 60)) } }) });
  return r.ok;
}
