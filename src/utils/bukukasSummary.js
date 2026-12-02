// src/utils/bukukasSummary.js
// Ringkasan mingguan / bulanan Buku Kas (murni, tanpa React) — dihitung dari baris yang sudah ada di klien.
// Semua tanggal memakai string "YYYY-MM-DD" (zona WIB, sama dengan tx_date di server). Minggu = Senin..Minggu.

const pad = (n) => String(n).padStart(2, "0");
export const wibDate = (ms = Date.now()) => new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);

/** period: "week" | "month". Mengembalikan rentang periode ini dan periode sebelumnya (inklusif). */
export function periodRange(period, today = wibDate()) {
  if (period === "week") {
    const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Senin = 0
    const start = addDays(today, -dow);
    return { start, end: addDays(start, 6), prevStart: addDays(start, -7), prevEnd: addDays(start, -1) };
  }
  const [y, m] = today.split("-").map(Number);
  const last = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate(); // mm 1-12 -> hari terakhir bulan itu
  const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
  return { start: `${y}-${pad(m)}-01`, end: `${y}-${pad(m)}-${pad(last(y, m))}`, prevStart: `${py}-${pad(pm)}-01`, prevEnd: `${py}-${pad(pm)}-${pad(last(py, pm))}` };
}

/** rows: [{type:'income'|'expense', amount, category, tx_date}] */
export function summarize(rows, period, today = wibDate()) {
  const r = periodRange(period, today);
  let income = 0, expense = 0, count = 0, prevIncome = 0, prevExpense = 0;
  const cats = new Map();
  for (const x of rows || []) {
    const d = x && x.tx_date, a = Number(x && x.amount) || 0;
    if (!d || a <= 0 || (x.type !== "income" && x.type !== "expense")) continue;
    if (d >= r.start && d <= r.end) {
      count += 1;
      if (x.type === "income") income += a;
      else { expense += a; const k = (x.category || "").trim() || "Tanpa kategori"; cats.set(k, (cats.get(k) || 0) + a); }
    } else if (d >= r.prevStart && d <= r.prevEnd) {
      if (x.type === "income") prevIncome += a; else prevExpense += a;
    }
  }
  const topCategories = [...cats.entries()].sort((p, q) => q[1] - p[1]).slice(0, 3).map(([name, amount]) => ({ name, amount, pct: expense ? Math.round((amount / expense) * 100) : 0 }));
  const elapsed = Math.max(1, daysBetween(r.start, today < r.end ? today : r.end) + 1);
  return {
    range: r, income, expense, balance: income - expense, count, prevIncome, prevExpense, topCategories,
    expenseDeltaPct: prevExpense > 0 ? Math.round(((expense - prevExpense) / prevExpense) * 100) : null, // null = tidak ada pembanding
    dailyAvgExpense: Math.round(expense / elapsed),
  };
}
