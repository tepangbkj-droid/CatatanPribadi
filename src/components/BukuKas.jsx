// src/components/BukuKas.jsx
// Buku Kas keluarga: sinkron otomatis antar perangkat (polling 5 dtk saat tab aktif + sinkron saat fokus).
//
// Pemakaian:
//   <BukuKas
//     apiBase="https://gps-worker.NAMAKAMU.workers.dev"     // "" bila API satu origin dengan aplikasi
//     getToken={() => auth.currentUser.getIdToken()}          // token Bearer (Firebase/Google ID token)
//     selfEmail={auth.currentUser?.email}
//     names={{ "istri@gmail.com": "Sari" }}                   // opsional: nama tampilan per email
//   />

import { useEffect, useMemo, useState } from "react";
import { useBukuKasSync } from "../hooks/useBukuKasSync";
import { useBukuKasPresets } from "../hooks/useBukuKasPresets";
import { summarize, wibDate } from "../utils/bukukasSummary";

const rupiah = (n) => new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(Number(n) || 0);
const todayWib = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

function displayName(email, names, me) {
  if (!email) return "Anggota";
  const key = String(email).toLowerCase();
  if (names && (names[email] || names[key])) return names[email] || names[key];
  const local = key.split("@")[0].replace(/[._-]+/g, " ").trim();
  const nice = local ? local.replace(/\b\w/g, (c) => c.toUpperCase()) : "Anggota";
  return me && key === String(me).toLowerCase() ? `${nice} (Anda)` : nice;
}

function agoText(ts, now) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 10) return "Baru saja";
  if (s < 60) return `${s} dtk lalu`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} mnt lalu`;
  return `${Math.floor(m / 60)} jam lalu`;
}

function formatDate(iso) {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });
}

const shortDate = (iso) => { const d = new Date(`${iso}T00:00:00`); return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("id-ID", { day: "numeric", month: "short" }); };
const cardBase = "rounded-2xl bg-white p-4 ring-1 ring-slate-300 dark:bg-slate-900 dark:ring-slate-700";
const focusRing = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600";

// Kartu ringkasan minggu ini / bulan ini (dihitung di klien dari baris yang sudah tersinkron).
function SummaryCard({ rows }) {
  const [period, setPeriod] = useState("week");
  const s = useMemo(() => summarize(rows, period, wibDate()), [rows, period]);
  const r = s.range;
  const label = period === "week" ? "Minggu ini" : "Bulan ini";
  const delta = s.expenseDeltaPct;
  return (
    <section className={`mx-4 mt-4 ${cardBase}`} aria-label={`Ringkasan ${label.toLowerCase()}`}>
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-bold">Ringkasan {label.toLowerCase()}</h2>
          <p className="text-xs text-slate-600 dark:text-slate-400">{shortDate(r.start)} – {shortDate(r.end)} • {s.count} transaksi</p>
        </div>
        <div className="inline-flex overflow-hidden rounded-full ring-1 ring-slate-300 dark:ring-slate-600" role="group" aria-label="Periode ringkasan">
          {[["week", "Minggu"], ["month", "Bulan"]].map(([v, t]) => (
            <button key={v} type="button" aria-pressed={period === v} onClick={() => setPeriod(v)}
              className={`min-h-11 min-w-16 px-3 text-sm font-semibold ${focusRing} ${period === v ? "bg-sky-700 text-white" : "bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200"}`}>{t}</button>
          ))}
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-xl bg-emerald-50 p-2 dark:bg-emerald-950"><dt className="text-xs text-emerald-900 dark:text-emerald-200">Masuk</dt><dd className="truncate text-sm font-bold text-emerald-900 dark:text-emerald-100">{rupiah(s.income)}</dd></div>
        <div className="rounded-xl bg-rose-50 p-2 dark:bg-rose-950"><dt className="text-xs text-rose-900 dark:text-rose-200">Keluar</dt><dd className="truncate text-sm font-bold text-rose-900 dark:text-rose-100">{rupiah(s.expense)}</dd></div>
        <div className="rounded-xl bg-slate-100 p-2 dark:bg-slate-800"><dt className="text-xs text-slate-700 dark:text-slate-300">Selisih</dt><dd className={`truncate text-sm font-bold ${s.balance < 0 ? "text-rose-800 dark:text-rose-300" : "text-slate-900 dark:text-slate-100"}`}>{rupiah(s.balance)}</dd></div>
      </dl>
      <p className="mt-3 text-sm text-slate-800 dark:text-slate-200">
        Rata-rata keluar {rupiah(s.dailyAvgExpense)}/hari
        {delta === null ? "" : delta === 0 ? " • sama dengan periode lalu" : ` • ${Math.abs(delta)}% ${delta > 0 ? "lebih besar" : "lebih kecil"} dari ${period === "week" ? "minggu" : "bulan"} lalu`}
      </p>
      {s.topCategories.length > 0 && (
        <ul className="mt-2 space-y-2" aria-label="Pengeluaran terbesar">
          {s.topCategories.map((c) => (
            <li key={c.name}>
              <div className="flex items-baseline justify-between gap-2 text-sm"><span className="truncate font-medium">{c.name}</span><span className="shrink-0 text-slate-700 dark:text-slate-300">{rupiah(c.amount)} • {c.pct}%</span></div>
              <div className="mt-1 h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700" role="presentation"><div className="h-full rounded-full bg-rose-600" style={{ width: `${Math.max(3, c.pct)}%` }} /></div>
            </li>
          ))}
        </ul>
      )}
      {s.count === 0 && <p className="mt-2 text-sm text-slate-700 dark:text-slate-300">Belum ada transaksi pada periode ini.</p>}
    </section>
  );
}

function SyncBadge({ phase, lastSyncedAt, error, now, online, onRetry }) {
  const base = "inline-flex min-h-8 items-center gap-2 rounded-full px-3 text-xs font-semibold";
  if (!online) {
    return <span className={`${base} bg-amber-100 text-amber-900`} role="status"><span className="h-2 w-2 rounded-full bg-amber-600" aria-hidden="true" />Offline • menunggu jaringan</span>;
  }
  if (phase === "error") {
    return (
      <button type="button" onClick={onRetry} className={`${base} bg-red-100 text-red-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-red-700`} role="status" title={error ? error.message : ""}>
        <span className="h-2 w-2 rounded-full bg-red-600" aria-hidden="true" />Gagal sinkron • ketuk untuk ulangi
      </button>
    );
  }
  if (phase === "syncing" || phase === "idle") {
    return (
      <span className={`${base} bg-sky-100 text-sky-900`} role="status">
        <span className="h-3 w-3 animate-spin rounded-full border-2 border-sky-300 border-t-sky-700 motion-reduce:animate-none" aria-hidden="true" />Menyinkronkan…
      </span>
    );
  }
  return (
    <span className={`${base} bg-emerald-100 text-emerald-900`} role="status">
      <span className="h-2 w-2 rounded-full bg-emerald-600" aria-hidden="true" />Tersinkron • {agoText(lastSyncedAt, now)}
    </span>
  );
}

export default function BukuKas({ apiBase = "", getToken, selfEmail = null, names, className = "" }) {
  const { rows, phase, error, lastSyncedAt, me, syncNow, addTx, deleteTx } = useBukuKasSync({ apiBase, getToken, selfEmail });

  const { presets, status: presetStatus, error: presetError, max: presetMax, reload: reloadPresets, createPreset, updatePreset, removePreset, applyPreset } = useBukuKasPresets({ apiBase, getToken, addTx });
  const [busyPreset, setBusyPreset] = useState("");       // id preset yang sedang disimpan (cegah ketuk ganda)
  const [askPreset, setAskPreset] = useState(null);       // preset bernominal 0: tanya jumlah dulu
  const [askAmount, setAskAmount] = useState("");
  const [undo, setUndo] = useState(null);                 // { id, text } — batalkan transaksi 1-tap terakhir
  const [manage, setManage] = useState(false);
  const [pf, setPf] = useState({ id: "", type: "expense", label: "", amount: "", categoryName: "" });
  const [pfError, setPfError] = useState("");
  const [pfSaving, setPfSaving] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [type, setType] = useState("expense");
  const [amount, setAmount] = useState("");
  const [category, setCategory] = useState("");
  const [note, setNote] = useState("");
  const [date, setDate] = useState(todayWib());
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  // detik berjalan agar teks "Baru saja" -> "12 dtk lalu" ikut diperbarui
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener("online", on); window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);

  useEffect(() => { if (!undo) return undefined; const t = setTimeout(() => setUndo(null), 7000); return () => clearTimeout(t); }, [undo]);

  const quickAdd = async (p, amount) => {
    if (busyPreset) return;
    setBusyPreset(p.id); setFormError("");
    try {
      const row = await applyPreset(p, amount != null ? { amount } : undefined);
      setAskPreset(null); setAskAmount("");
      if (row && row.id) setUndo({ id: row.id, text: `${p.type === "income" ? "Pemasukan" : "Pengeluaran"} ${rupiah(row.amount)} • ${p.label} tersimpan` });
    } catch (err) { setFormError(err && err.message ? err.message : "Gagal menyimpan."); }
    finally { setBusyPreset(""); }
  };
  const tapPreset = (p) => { if (Number(p.amount) > 0) quickAdd(p); else { setAskPreset(p); setAskAmount(""); } };
  const submitAsk = (e) => {
    e.preventDefault();
    const v = Number(String(askAmount).replace(/[^\d.]/g, ""));
    if (!Number.isFinite(v) || v <= 0) { setFormError("Isi jumlah lebih dari 0."); return; }
    quickAdd(askPreset, v);
  };
  const doUndo = async () => { const u = undo; setUndo(null); if (u) { try { await deleteTx(u.id); } catch (e) { /* banner error tampil */ } } };

  const editPreset = (p) => { setPf({ id: p.id, type: p.type, label: p.label, amount: p.amount ? String(p.amount) : "", categoryName: p.categoryName || "" }); setPfError(""); setManage(true); };
  const resetPf = () => { setPf({ id: "", type: "expense", label: "", amount: "", categoryName: "" }); setPfError(""); };
  const savePf = async (e) => {
    e.preventDefault();
    const label = pf.label.trim();
    if (!label) { setPfError("Nama preset wajib diisi."); return; }
    const amt = pf.amount === "" ? 0 : Number(String(pf.amount).replace(/[^\d.]/g, ""));
    if (!Number.isFinite(amt) || amt < 0) { setPfError("Jumlah tidak valid (kosongkan bila ingin ditanya saat dipakai)."); return; }
    setPfSaving(true); setPfError("");
    try {
      const body = { type: pf.type, label, amount: amt, categoryName: pf.categoryName.trim() };
      if (pf.id) await updatePreset(pf.id, body); else await createPreset(body);
      resetPf();
    } catch (err) { setPfError(err && err.message ? err.message : "Gagal menyimpan preset."); }
    finally { setPfSaving(false); }
  };
  const delPreset = async (p) => {
    if (!window.confirm(`Hapus preset \"${p.label}\"?`)) return;
    try { await removePreset(p.id); if (pf.id === p.id) resetPf(); } catch (err) { setPfError(err && err.message ? err.message : "Gagal menghapus preset."); }
  };
  const presetFromForm = () => {
    const v = Number(String(amount).replace(/[^\d.]/g, ""));
    setPf({ id: "", type, label: (category || note || "").trim().slice(0, 40), amount: Number.isFinite(v) && v > 0 ? String(v) : "", categoryName: category.trim() });
    setPfError(""); setManage(true);
  };

  const totals = useMemo(() => {
    let inc = 0, exp = 0;
    rows.forEach((r) => { if (r.type === "income") inc += Number(r.amount) || 0; else if (r.type === "expense") exp += Number(r.amount) || 0; });
    return { inc, exp, bal: inc - exp };
  }, [rows]);

  const submit = async (e) => {
    e.preventDefault();
    const value = Number(String(amount).replace(/[^\d.]/g, ""));
    if (!Number.isFinite(value) || value <= 0) { setFormError("Isi jumlah lebih dari 0."); return; }
    setFormError("");
    setSaving(true);
    try {
      await addTx({ type, amount: value, category: category.trim(), note: note.trim(), tx_date: date });
      setAmount(""); setNote(""); // kategori & tanggal dipertahankan untuk input beruntun
    } catch (err) {
      setFormError(err && err.message ? err.message : "Gagal menyimpan.");
    } finally { setSaving(false); }
  };

  const remove = async (r) => {
    if (!window.confirm(`Hapus ${r.type === "income" ? "pemasukan" : "pengeluaran"} ${rupiah(r.amount)}${r.note ? ` (${r.note})` : ""}?`)) return;
    try { await deleteTx(r.id); } catch (e) { /* pesan error tampil di banner */ }
  };

  const field = "min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3 text-base text-slate-900 placeholder:text-slate-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-600";

  return (
    <section className={`mx-auto w-full max-w-xl bg-slate-50 pb-8 text-slate-900 ${className}`} aria-label="Buku Kas Keluarga">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/95 px-4 pb-3 pt-3 backdrop-blur" style={{ paddingTop: "max(0.75rem, env(safe-area-inset-top))" }}>
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-lg font-bold">Buku Kas Keluarga</h1>
          <button type="button" onClick={() => syncNow()} aria-label="Sinkronkan sekarang" className="flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-slate-700 active:bg-slate-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-600">
            <svg viewBox="0 0 24 24" className={`h-5 w-5 ${phase === "syncing" ? "animate-spin motion-reduce:animate-none" : ""}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 01-15.5 6.2L3 16M3 12A9 9 0 0118.5 5.8L21 8M3 21v-5h5M21 3v5h-5" />
            </svg>
          </button>
        </div>
        <div className="mt-2" aria-live="polite">
          <SyncBadge phase={phase} lastSyncedAt={lastSyncedAt} error={error} now={now} online={online} onRetry={() => syncNow()} />
        </div>
        {phase === "error" && error && <p className="mt-2 text-sm text-red-800" role="alert">{error.message}</p>}
      </header>

      <div className="grid grid-cols-3 gap-2 px-4 pt-4 text-center">
        <div className="rounded-xl bg-emerald-50 p-2 ring-1 ring-emerald-200"><p className="text-xs text-emerald-900">Pemasukan</p><p className="truncate text-sm font-bold text-emerald-900">{rupiah(totals.inc)}</p></div>
        <div className="rounded-xl bg-rose-50 p-2 ring-1 ring-rose-200"><p className="text-xs text-rose-900">Pengeluaran</p><p className="truncate text-sm font-bold text-rose-900">{rupiah(totals.exp)}</p></div>
        <div className="rounded-xl bg-white p-2 ring-1 ring-slate-300"><p className="text-xs text-slate-700">Saldo</p><p className={`truncate text-sm font-bold ${totals.bal < 0 ? "text-rose-800" : "text-slate-900"}`}>{rupiah(totals.bal)}</p></div>
      </div>

      <SummaryCard rows={rows} />

      {presetStatus !== "unavailable" && (
        <section className={`mx-4 mt-4 ${cardBase}`} aria-label="Transaksi cepat">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-bold">Transaksi cepat</h2>
            <button type="button" onClick={() => { setManage((m) => !m); resetPf(); }} aria-expanded={manage}
              className={`min-h-11 rounded-full px-4 text-sm font-semibold ${focusRing} bg-slate-100 text-slate-800 ring-1 ring-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-600`}>{manage ? "Selesai" : "Kelola"}</button>
          </div>
          {presetStatus === "loading" && <p className="mt-2 text-sm text-slate-700 dark:text-slate-300" role="status">Memuat preset…</p>}
          {presetStatus === "error" && (
            <p className="mt-2 text-sm text-red-800 dark:text-red-300" role="alert">{presetError ? presetError.message : "Gagal memuat preset."}{" "}
              <button type="button" onClick={reloadPresets} className={`min-h-11 font-semibold underline ${focusRing}`}>Coba lagi</button></p>
          )}
          {presetStatus === "ready" && presets.length === 0 && !manage && <p className="mt-2 text-sm text-slate-700 dark:text-slate-300">Belum ada preset. Ketuk Kelola untuk membuat, mis. “Parkir 2.000” atau “Bensin 30.000”.</p>}
          {presets.length > 0 && (
            <ul className="mt-3 grid grid-cols-2 gap-2">
              {presets.map((p) => {
                const inc = p.type === "income", busy = busyPreset === p.id;
                return (
                  <li key={p.id}>
                    <button type="button" disabled={!!busyPreset} onClick={() => (manage ? editPreset(p) : tapPreset(p))}
                      aria-label={manage ? `Ubah preset ${p.label}` : `${inc ? "Catat pemasukan" : "Catat pengeluaran"} ${p.label} ${Number(p.amount) > 0 ? rupiah(p.amount) : "(tanya jumlah)"}`}
                      className={`flex min-h-14 w-full flex-col items-start justify-center rounded-xl px-3 py-2 text-left ring-1 disabled:opacity-60 ${focusRing} ${inc ? "bg-emerald-50 ring-emerald-300 dark:bg-emerald-950 dark:ring-emerald-800" : "bg-rose-50 ring-rose-300 dark:bg-rose-950 dark:ring-rose-800"}`}>
                      <span className={`w-full truncate text-sm font-semibold ${inc ? "text-emerald-900 dark:text-emerald-100" : "text-rose-900 dark:text-rose-100"}`}>{busy ? "Menyimpan…" : p.label}</span>
                      <span className="text-xs text-slate-700 dark:text-slate-300">{inc ? "+" : "−"}{Number(p.amount) > 0 ? rupiah(p.amount) : "Tanya jumlah"}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {askPreset && !manage && (
            <form onSubmit={submitAsk} className="mt-3 flex items-end gap-2" noValidate>
              <div className="min-w-0 flex-1">
                <label htmlFor="bk-ask" className="mb-1 block text-sm font-medium">Jumlah untuk {askPreset.label} (Rp)</label>
                <input id="bk-ask" autoFocus className={`${field} dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100`} inputMode="numeric" autoComplete="off" placeholder="mis. 25000" value={askAmount} onChange={(e) => setAskAmount(e.target.value)} />
              </div>
              <button type="submit" disabled={!!busyPreset} className={`min-h-12 rounded-xl bg-sky-700 px-4 text-sm font-semibold text-white disabled:opacity-60 ${focusRing}`}>Simpan</button>
              <button type="button" onClick={() => { setAskPreset(null); setAskAmount(""); }} className={`min-h-12 rounded-xl px-3 text-sm font-semibold text-slate-800 ring-1 ring-slate-300 dark:text-slate-200 dark:ring-slate-600 ${focusRing}`}>Batal</button>
            </form>
          )}
          {manage && (
            <form onSubmit={savePf} className="mt-3 space-y-3 border-t border-slate-200 pt-3 dark:border-slate-700" noValidate>
              <p className="text-sm font-semibold">{pf.id ? "Ubah preset" : `Preset baru (${presets.length}/${presetMax})`}</p>
              <div className="grid grid-cols-2 gap-2" role="group" aria-label="Jenis preset">
                {[["expense", "Pengeluaran"], ["income", "Pemasukan"]].map(([v, t]) => (
                  <button key={v} type="button" aria-pressed={pf.type === v} onClick={() => setPf({ ...pf, type: v })}
                    className={`min-h-12 rounded-xl text-sm font-semibold ${focusRing} ${pf.type === v ? (v === "income" ? "bg-emerald-700 text-white" : "bg-rose-700 text-white") : "bg-slate-100 text-slate-800 ring-1 ring-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-600"}`}>{t}</button>
                ))}
              </div>
              <div>
                <label htmlFor="pf-label" className="mb-1 block text-sm font-medium">Nama tombol</label>
                <input id="pf-label" className={`${field} dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100`} maxLength={40} placeholder="mis. Parkir" value={pf.label} onChange={(e) => setPf({ ...pf, label: e.target.value })} />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="pf-amt" className="mb-1 block text-sm font-medium">Jumlah (Rp)</label>
                  <input id="pf-amt" className={`${field} dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100`} inputMode="numeric" autoComplete="off" placeholder="kosong = tanya" value={pf.amount} onChange={(e) => setPf({ ...pf, amount: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="pf-cat" className="mb-1 block text-sm font-medium">Kategori</label>
                  <input id="pf-cat" className={`${field} dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100`} maxLength={40} placeholder="opsional" value={pf.categoryName} onChange={(e) => setPf({ ...pf, categoryName: e.target.value })} />
                </div>
              </div>
              {pfError && <p className="text-sm text-red-800 dark:text-red-300" role="alert">{pfError}</p>}
              <div className="flex gap-2">
                <button type="submit" disabled={pfSaving} className={`min-h-12 flex-1 rounded-xl bg-sky-700 text-sm font-semibold text-white disabled:opacity-60 ${focusRing}`}>{pfSaving ? "Menyimpan…" : pf.id ? "Simpan perubahan" : "Tambah preset"}</button>
                {pf.id && <button type="button" onClick={() => delPreset(presets.find((x) => x.id === pf.id) || { id: pf.id, label: pf.label })} className={`min-h-12 rounded-xl px-4 text-sm font-semibold text-red-800 ring-1 ring-red-300 dark:text-red-300 dark:ring-red-800 ${focusRing}`}>Hapus</button>}
                {pf.id && <button type="button" onClick={resetPf} className={`min-h-12 rounded-xl px-3 text-sm font-semibold text-slate-800 ring-1 ring-slate-300 dark:text-slate-200 dark:ring-slate-600 ${focusRing}`}>Batal</button>}
              </div>
            </form>
          )}
        </section>
      )}

      {undo && (
        <div className="fixed inset-x-4 bottom-4 z-20 mx-auto flex max-w-xl items-center justify-between gap-3 rounded-xl bg-slate-900 px-4 py-2 text-sm text-white shadow-lg" role="status" style={{ marginBottom: "env(safe-area-inset-bottom)" }}>
          <span className="min-w-0 truncate">{undo.text}</span>
          <button type="button" onClick={doUndo} className={`min-h-11 shrink-0 px-2 font-bold text-sky-300 ${focusRing}`}>Batalkan</button>
        </div>
      )}

      <form onSubmit={submit} className="m-4 space-y-3 rounded-2xl bg-white p-4 ring-1 ring-slate-300" noValidate>
        <div className="grid grid-cols-2 gap-2" role="group" aria-label="Jenis transaksi">
          {[["expense", "Pengeluaran"], ["income", "Pemasukan"]].map(([v, label]) => (
            <button key={v} type="button" aria-pressed={type === v} onClick={() => setType(v)}
              className={`min-h-12 rounded-xl text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-600 ${type === v ? (v === "income" ? "bg-emerald-700 text-white" : "bg-rose-700 text-white") : "bg-slate-100 text-slate-800 ring-1 ring-slate-300"}`}>
              {label}
            </button>
          ))}
        </div>
        <div>
          <label htmlFor="bk-amount" className="mb-1 block text-sm font-medium">Jumlah (Rp)</label>
          <input id="bk-amount" className={field} inputMode="numeric" autoComplete="off" placeholder="mis. 25000" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label htmlFor="bk-cat" className="mb-1 block text-sm font-medium">Kategori</label>
            <input id="bk-cat" className={field} maxLength={120} placeholder="mis. Makan" value={category} onChange={(e) => setCategory(e.target.value)} />
          </div>
          <div>
            <label htmlFor="bk-date" className="mb-1 block text-sm font-medium">Tanggal</label>
            <input id="bk-date" type="date" className={field} value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
        </div>
        <div>
          <label htmlFor="bk-note" className="mb-1 block text-sm font-medium">Catatan</label>
          <input id="bk-note" className={field} maxLength={1000} placeholder="opsional" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        {formError && <p className="text-sm text-red-800" role="alert">{formError}</p>}
        <button type="submit" disabled={saving} className="min-h-12 w-full rounded-xl bg-sky-700 text-base font-semibold text-white active:bg-sky-800 disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700">
          {saving ? "Menyimpan…" : "Simpan transaksi"}
        </button>
        {presetStatus === "ready" && presets.length < presetMax && (
          <button type="button" onClick={presetFromForm} className={`min-h-12 w-full rounded-xl text-sm font-semibold text-slate-800 ring-1 ring-slate-300 ${focusRing}`}>Simpan isian ini sebagai preset</button>
        )}
      </form>

      <ul className="space-y-2 px-4" aria-label="Daftar transaksi keluarga">
        {rows.length === 0 && (
          <li className="rounded-xl bg-white p-6 text-center text-sm text-slate-700 ring-1 ring-slate-300">
            {phase === "idle" || phase === "syncing" ? "Memuat transaksi keluarga…" : "Belum ada transaksi. Catat yang pertama di atas."}
          </li>
        )}
        {rows.map((r) => {
          const inc = r.type === "income";
          return (
            <li key={r.id} className="flex items-start gap-3 rounded-xl bg-white p-3 ring-1 ring-slate-300">
              <span className={`mt-1 h-3 w-3 shrink-0 rounded-full ${inc ? "bg-emerald-600" : "bg-rose-600"}`} aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="truncate text-sm font-semibold">{r.category || (inc ? "Pemasukan" : "Pengeluaran")}</p>
                  <p className={`shrink-0 text-sm font-bold ${inc ? "text-emerald-800" : "text-rose-800"}`}>{inc ? "+" : "−"}{rupiah(r.amount)}</p>
                </div>
                {r.note && <p className="truncate text-sm text-slate-700">{r.note}</p>}
                <p className="mt-0.5 text-xs text-slate-600">
                  {formatDate(r.tx_date)} • Dicatat oleh <span className="font-medium text-slate-800">{displayName(r.created_by, names, me)}</span>
                  {r.updated_by && r.updated_by !== r.created_by && r.version > 1 ? ` • diubah ${displayName(r.updated_by, names, me)}` : ""}
                  {r._pending ? " • menyimpan…" : ""}
                </p>
              </div>
              <button type="button" onClick={() => remove(r)} disabled={!!r._pending} aria-label={`Hapus transaksi ${r.category || ""} ${rupiah(r.amount)}`}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-slate-600 active:bg-slate-100 disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-red-700">
                <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
