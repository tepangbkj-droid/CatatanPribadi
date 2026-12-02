// =====================================================================================
// sosstate.js — status SOS kendaraan (GPS tracker GS10G): jendela waktu, "Konfirmasi Aman" (ack) persisten di D1, dan cooldown per jenis alarm.
// Tabel: sos_ack_state (lihat migrations/0012_sos_ack_audit.sql & schema.sql)
//   scope "vehicle_gps"           : last_ack_at + acked_alarm_ids (JSON array id)
//   scope "cd:vehicle_gps:<jenis>": last_notify_at = cooldown per jenis alarm
// ATURAN EMAS: tidak ada fungsi di sini yang melempar error ke pemanggil. Kegagalan D1 (tabel belum ada, kolom/baris kosong, DB tidak terpasang)
// tidak boleh menggagalkan respons posisi/status GPS maupun pengiriman SOS. Gagal baca ack = anggap belum ada ack; gagal klaim cooldown = izinkan kirim.
// =====================================================================================

const SCOPE = "vehicle_gps";
const MAX_IDS = 60;

const clampMin = (v, def, lo, hi) => { const n = Number(v); return Math.min(hi, Math.max(lo, Number.isFinite(n) && n > 0 ? n : def)); };
// Jendela waktu SOS kendaraan: alarmTime paling lama 5-10 menit lalu (bawaan 10; IOPGPS_SOS_WINDOW_MIN).
export const sosWindowMs = (env) => clampMin(env && env.IOPGPS_SOS_WINDOW_MIN, 10, 5, 10) * 60000;
// Cooldown per jenis alarm: 3-5 menit (bawaan 5; IOPGPS_SOS_COOLDOWN_MIN).
export const sosCooldownMs = (env) => clampMin(env && env.IOPGPS_SOS_COOLDOWN_MIN, 5, 3, 5) * 60000;
// Lama SOS dianggap "aktif" di layar keluarga: 5-240 menit (bawaan 30; SOS_ACTIVE_TTL_MIN).
export const sosActiveTtlMs = (env) => clampMin(env && env.SOS_ACTIVE_TTL_MIN, 30, 5, 240) * 60000;

let tableReady = false;
async function ensureTable(env) {
  if (tableReady || !env || !env.DB) return;
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS sos_ack_state (scope TEXT PRIMARY KEY, last_ack_at INTEGER NOT NULL DEFAULT 0, acked_alarm_ids TEXT NOT NULL DEFAULT '[]', last_notify_at INTEGER NOT NULL DEFAULT 0, last_alarm_id TEXT, acked_by TEXT, updated_at INTEGER NOT NULL DEFAULT 0)").run();
    tableReady = true;
  } catch (e) { /* biarkan: query berikutnya akan gagal dengan tenang */ }
}

const parseIds = (raw) => {
  try { const a = JSON.parse(raw || "[]"); return Array.isArray(a) ? a.map((x) => String(x).slice(0, 80)).filter(Boolean) : []; } catch (e) { return []; }
};

// Status ack kendaraan: { lastAckAt:number, ids:string[] }. Tidak pernah melempar error.
export async function getVehicleAck(env) {
  const empty = { lastAckAt: 0, ids: [] };
  try {
    if (!env || !env.DB) return empty;
    await ensureTable(env);
    const r = await env.DB.prepare("SELECT last_ack_at, acked_alarm_ids FROM sos_ack_state WHERE scope=?").bind(SCOPE).first();
    if (!r) return empty;
    return { lastAckAt: Number(r.last_ack_at) || 0, ids: parseIds(r.acked_alarm_ids) };
  } catch (e) {
    console.error("sosstate getVehicleAck", e && e.message);
    return empty;
  }
}

// Catat "Konfirmasi Aman" kendaraan: ids = id alarm yang ditutup, at = waktu ack (ms), by = siapa. Tidak pernah melempar error.
export async function recordVehicleAck(env, { ids, at, by } = {}) {
  try {
    if (!env || !env.DB) return false;
    await ensureTable(env);
    const now = Number(at) || Date.now();
    const cur = await getVehicleAck(env);
    const merged = [...new Set([...(cur.ids || []), ...((Array.isArray(ids) ? ids : []).map((x) => String(x).slice(0, 80)).filter(Boolean))])].slice(-MAX_IDS);
    const lastAck = Math.max(cur.lastAckAt || 0, now);
    await env.DB.prepare("INSERT INTO sos_ack_state(scope,last_ack_at,acked_alarm_ids,acked_by,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET last_ack_at=excluded.last_ack_at, acked_alarm_ids=excluded.acked_alarm_ids, acked_by=excluded.acked_by, updated_at=excluded.updated_at")
      .bind(SCOPE, lastAck, JSON.stringify(merged), String(by || "").slice(0, 80) || null, Date.now()).run();
    return true;
  } catch (e) {
    console.error("sosstate recordVehicleAck", e && e.message);
    return false;
  }
}

// Alasan alarm kendaraan TIDAK boleh membunyikan SOS (null = boleh). Sinkron, murni, tidak menyentuh D1.
//  no_time   : portal tidak memberi waktu kejadian
//  stale     : waktu kejadian lebih tua dari jendela SOS
//  acked_id  : id alarm sudah di-ack
//  acked_time: waktu kejadian <= waktu ack terakhir
export function vehicleSuppressReason(env, a, now, ack) {
  const alarmMs = Number(a && a.alarmMs) || 0, id = a && a.id ? String(a.id).slice(0, 80) : "";
  const t = Number(now) || Date.now();
  if (!alarmMs) return "no_time";
  if (t - alarmMs > sosWindowMs(env)) return "stale";
  const ids = ack && Array.isArray(ack.ids) ? ack.ids : [];
  if (id && ids.includes(id)) return "acked_id";
  if (ack && Number(ack.lastAckAt) > 0 && alarmMs <= Number(ack.lastAckAt)) return "acked_time";
  return null;
}

// Klaim cooldown per jenis alarm secara atomik: true = boleh kirim sekarang; false = masih dalam cooldown.
// Gagal D1 => true (lebih baik SOS terkirim dua kali daripada tidak sama sekali).
export async function claimVehicleCooldown(env, kind, id, now) {
  try {
    if (!env || !env.DB) return true;
    await ensureTable(env);
    const t = Number(now) || Date.now(), cd = sosCooldownMs(env);
    const scope = ("cd:" + SCOPE + ":" + String(kind || "alarm")).replace(/[^A-Za-z0-9:_-]/g, "").slice(0, 80);
    const r = await env.DB.prepare("INSERT INTO sos_ack_state(scope,last_notify_at,last_alarm_id,updated_at) VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET last_notify_at=excluded.last_notify_at, last_alarm_id=excluded.last_alarm_id, updated_at=excluded.updated_at WHERE sos_ack_state.last_notify_at <= ?")
      .bind(scope, t, String(id || "").slice(0, 80) || null, t, t - cd).run();
    return !!(r && r.meta && r.meta.changes > 0);
  } catch (e) {
    console.error("sosstate claimVehicleCooldown", e && e.message);
    return true;
  }
}
