// src/hooks/useBukuKasPresets.js
// Preset transaksi 1-tap Buku Kas (dibagi satu keluarga). API: gps-worker /api/bukukas/presets (migrasi 0010).
//
//   const { presets, status, error, createPreset, updatePreset, removePreset, applyPreset } =
//     useBukuKasPresets({ apiBase, getToken, addTx });
//
// status: "loading" | "ready" | "error" | "unavailable" (migrasi 0010 belum dijalankan / API tidak ada).
// applyPreset(preset, { amount?, date? }) menulis transaksi lewat addTx (hook sinkron yang sudah ada) lalu mencatat pemakaian
// preset di server (hanya untuk urutan favorit; kegagalan pencatatan pemakaian tidak membatalkan transaksi).

import { useCallback, useEffect, useRef, useState } from "react";

const TIMEOUT_MS = 12000;
const byOrder = (a, b) => (a.sortOrder - b.sortOrder) || (b.useCount - a.useCount) || 0;
const wibToday = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

export function useBukuKasPresets({ apiBase = "", getToken, addTx } = {}) {
  const [presets, setPresets] = useState([]);
  const [status, setStatus] = useState("loading");
  const [error, setError] = useState(null);
  const [max, setMax] = useState(30);
  const cfg = useRef({ apiBase, getToken, addTx });
  cfg.current = { apiBase, getToken, addTx };
  const alive = useRef(true);

  const call = useCallback(async (path, method = "GET", body) => {
    const { apiBase: base, getToken: tok } = cfg.current;
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (tok) { const t = await tok(); if (t) headers.Authorization = `Bearer ${t}`; }
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${base}${path}`, { method, headers, cache: "no-store", credentials: base ? "omit" : "same-origin", body: body !== undefined ? JSON.stringify(body) : undefined, signal: ctl.signal });
    } catch (e) {
      const err = new Error(ctl.signal.aborted ? "Server tidak merespons (timeout)" : "Tidak bisa terhubung ke server"); err.status = 0; throw err;
    } finally { clearTimeout(to); }
    let json = null; try { json = await res.json(); } catch (e) { /* bukan JSON */ }
    if (!res.ok || (json && json.ok === false)) {
      const err = new Error(res.status === 401 ? "Sesi berakhir, silakan masuk lagi" : (json && (json.error || json.message)) || `Server membalas ${res.status}`);
      err.status = res.status; err.code = (json && json.code) || `http_${res.status}`; throw err;
    }
    return json || {};
  }, []);

  const reload = useCallback(async () => {
    try {
      const j = await call("/api/bukukas/presets");
      if (!alive.current) return;
      setPresets((j.presets || []).slice().sort(byOrder)); if (j.max) setMax(j.max);
      setStatus("ready"); setError(null);
    } catch (e) {
      if (!alive.current) return;
      if (e.status === 503 || e.status === 404) { setStatus("unavailable"); setError(e); } // migrasi belum dijalankan / rute belum ada
      else { setStatus("error"); setError(e); }
    }
  }, [call]);

  useEffect(() => { alive.current = true; reload(); return () => { alive.current = false; }; }, [reload]);

  const createPreset = useCallback(async (p) => {
    const j = await call("/api/bukukas/presets", "POST", p);
    if (j.preset) setPresets((prev) => [...prev, j.preset].sort(byOrder));
    return j.preset;
  }, [call]);

  const updatePreset = useCallback(async (id, patch) => {
    const j = await call("/api/bukukas/presets", "PUT", { id, ...patch });
    if (j.preset) setPresets((prev) => prev.map((x) => (x.id === id ? j.preset : x)).sort(byOrder));
    return j.preset;
  }, [call]);

  const removePreset = useCallback(async (id) => {
    await call(`/api/bukukas/presets?id=${encodeURIComponent(id)}`, "DELETE");
    setPresets((prev) => prev.filter((x) => x.id !== id));
  }, [call]);

  const applyPreset = useCallback(async (preset, { amount, date } = {}) => {
    const value = Math.round(Number(amount != null ? amount : preset.amount));
    if (!Number.isFinite(value) || value <= 0) throw new Error("Nominal belum diisi");
    const add = cfg.current.addTx;
    if (!add) throw new Error("addTx tidak tersedia");
    const row = await add({ type: preset.type, amount: value, category: preset.categoryName || preset.label, note: preset.note || "", tx_date: date || wibToday() });
    call("/api/bukukas/presets/use", "POST", { id: preset.id }).then(() => {
      if (alive.current) setPresets((prev) => prev.map((x) => (x.id === preset.id ? { ...x, useCount: (x.useCount || 0) + 1 } : x)).sort(byOrder));
    }).catch(() => { /* urutan favorit saja; abaikan */ });
    return row;
  }, [call]);

  return { presets, status, error, max, reload, createPreset, updatePreset, removePreset, applyPreset };
}
