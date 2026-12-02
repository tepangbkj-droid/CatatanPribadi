package id.bukukas.app;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;
import org.json.JSONArray;
import org.json.JSONObject;

/** Penyimpanan terenkripsi (Android Keystore) untuk refresh token, konfigurasi keluarga, dan keadaan diam/geofence/antrean offline. */
final class Store {
    private Store() {}

    private static SharedPreferences cached;

    static synchronized SharedPreferences prefs(Context c) throws Exception {
        if (cached != null) return cached;
        Context app = c.getApplicationContext();
        MasterKey key = new MasterKey.Builder(app).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build();
        cached = EncryptedSharedPreferences.create(app, "family_loc_secure", key,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
        return cached;
    }

    static void save(Context c, String apiKey, String pid, String fid, String uid, String rt, String name, String color, String workerUrl) throws Exception {
        prefs(c).edit().putString("apiKey", apiKey).putString("pid", pid).putString("fid", fid).putString("uid", uid)
            .putString("rt", rt).putString("name", name).putString("color", color).putString("workerUrl", workerUrl == null ? "" : workerUrl)
            .putBoolean("on", true).apply();
    }

    static void clear(Context c) { try { prefs(c).edit().clear().apply(); } catch (Exception ignored) {} }

    static void beat(Context c) { try { prefs(c).edit().putLong("hb", System.currentTimeMillis()).apply(); } catch (Exception ignored) {} }

    static boolean on(Context c) { try { return prefs(c).getBoolean("on", false); } catch (Exception e) { return false; } }
    // ====================== Antrean koordinat offline (lokasi yang gagal dikirim ke gps-worker) ======================
    // Disimpan terenkripsi di key "locQ" sebagai JSON array objek ringkas {la, ln, a, s, b, c, i, t}:
    //   la/ln = koordinat, a = akurasi (m), s = km/jam, b = baterai (-1 = tak diketahui), c = mengisi daya, i = heartbeat (diam), t = epoch ms titik dicatat.
    // Batas aman: maks LOC_Q_MAX titik (yang tertua dibuang lebih dulu, ~13 KB), titik lebih tua dari LOC_Q_TTL_MS dibuang,
    // dan titik yang nyaris sama dengan titik terakhir di antrean (< LOC_Q_MIN_M & < LOC_Q_KEEPALIVE_MS) tidak disimpan.
    static final int LOC_Q_MAX = 120;
    static final long LOC_Q_TTL_MS = 6L * 3600_000L, LOC_Q_KEEPALIVE_MS = 10L * 60_000L;
    static final double LOC_Q_MIN_M = 25;
    private static final String LOC_Q = "locQ";

    private static JSONArray locQRead(SharedPreferences p) {
        try { return new JSONArray(p.getString(LOC_Q, "[]")); } catch (Exception e) { return new JSONArray(); }   // JSON rusak -> mulai kosong
    }
    private static double locQDist(double a1, double o1, double a2, double o2) {
        double k = Math.PI / 180, x = (o2 - o1) * k * Math.cos((a1 + a2) / 2 * k), y = (a2 - a1) * k;
        return Math.sqrt(x * x + y * y) * 6371000;
    }

    /** Tambah satu titik ke ujung antrean. @return true bila disimpan (false = duplikat/tidak valid/penyimpanan gagal). */
    static synchronized boolean locQPush(Context c, double lat, double lng, int acc, int kmh, int bat, boolean charging, boolean idle, long at) {
        try {
            if (Double.isNaN(lat) || Double.isNaN(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat == 0 && lng == 0)) return false;
            SharedPreferences p = prefs(c);
            JSONArray q = locQRead(p), keep = new JSONArray();
            long cutoff = at - LOC_Q_TTL_MS;
            for (int i = 0; i < q.length(); i++) { JSONObject o = q.optJSONObject(i); if (o != null && o.optLong("t", 0) >= cutoff) keep.put(o); }
            JSONObject last = keep.length() > 0 ? keep.optJSONObject(keep.length() - 1) : null;
            if (last != null && at - last.optLong("t", 0) < LOC_Q_KEEPALIVE_MS
                && locQDist(last.optDouble("la"), last.optDouble("ln"), lat, lng) < LOC_Q_MIN_M) return false;
            keep.put(new JSONObject().put("la", Math.round(lat * 1e6) / 1e6).put("ln", Math.round(lng * 1e6) / 1e6)
                .put("a", acc).put("s", kmh).put("b", bat).put("c", charging).put("i", idle).put("t", at));
            JSONArray out = new JSONArray();
            for (int i = Math.max(0, keep.length() - LOC_Q_MAX); i < keep.length(); i++) out.put(keep.get(i));   // kapasitas penuh: buang yang tertua
            p.edit().putString(LOC_Q, out.toString()).apply();
            return true;
        } catch (Exception e) { return false; }
    }

    /** Jumlah titik yang masih mengantre (0 bila kosong/gagal baca). */
    static synchronized int locQSize(Context c) {
        try { return locQRead(prefs(c)).length(); } catch (Exception e) { return 0; }
    }

    /** Ambil sampai n titik TERTUA (tanpa menghapusnya); titik kedaluwarsa dilewati. */
    static synchronized JSONArray locQPeek(Context c, int n) {
        JSONArray out = new JSONArray();
        try {
            JSONArray q = locQRead(prefs(c));
            long cutoff = System.currentTimeMillis() - LOC_Q_TTL_MS;
            for (int i = 0; i < q.length() && out.length() < n; i++) { JSONObject o = q.optJSONObject(i); if (o != null && o.optLong("t", 0) >= cutoff) out.put(o); }
        } catch (Exception ignored) {}
        return out;
    }

    /** Hapus n titik tertua dari antrean (dipanggil SETELAH titik itu terkirim). Titik kedaluwarsa ikut dibersihkan. */
    static synchronized void locQDrop(Context c, int n) {
        try {
            SharedPreferences p = prefs(c);
            JSONArray q = locQRead(p), out = new JSONArray();
            long cutoff = System.currentTimeMillis() - LOC_Q_TTL_MS;
            int skipped = 0;
            for (int i = 0; i < q.length(); i++) {
                JSONObject o = q.optJSONObject(i);
                if (o == null || o.optLong("t", 0) < cutoff) continue;
                if (skipped < n) { skipped++; continue; }
                out.put(o);
            }
            p.edit().putString(LOC_Q, out.toString()).apply();
        } catch (Exception ignored) {}
    }
}
