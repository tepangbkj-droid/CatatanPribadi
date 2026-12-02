package id.bukukas.app;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import com.google.android.gms.tasks.CancellationTokenSource;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Layanan foreground anti-mati: Fused Location Provider (PendingIntent -> LocationReceiver) + ForegroundService (type=location).
 *  - tetap hidup/dibangunkan setelah app digeser (onTaskRemoved + AlarmManager), HP restart, atau app di-update
 *  - interval adaptif (Motion-Aware): BERGERAK (>2 km/jam atau geser >15 m) = kirim tiap 15 dtk; DIAM = heartbeat + lokasi segar tiap 3 menit
 *  - SETIAP laporan dikirim LANGSUNG dari service ini ke gps-worker: POST /api/family/location (HttpURLConnection, Bearer token dari
 *    SharedPreferences terenkripsi yang diisi JS-bridge AndroidBridge.saveTrackingSession) — tidak bergantung WebView/JS, tetap jalan saat app di-swipe.
 *    Lama diam (stay_started_at) & status "Terakhir terlihat" dihitung SERVER di D1.
 *  - waktu diam persisten (stationarySince, radius 40 m) disimpan terenkripsi & ditulis ke Firestore
 *  - geofence tempat (keluar/masuk) + baterai lemah saat JS mati, memakai /api/notify di gps-worker
 *  - antrean offline: trip yang gagal terkirim disimpan dan diunggah berurutan setelah sinyal kembali
 *  - ACTION_PING (silent FCM "Minta update"): ambil lokasi segar lalu tulis seketika
 * Menulis dokumen bukukas_shared/{keluarga}/locations/{uid} lewat Firestore REST memakai token pengguna (aturan Firestore tetap berlaku).
 */
public class FamilyLocationService extends Service implements LocationListener {
    static final String ACTION_FUSED = "id.bukukas.app.FUSED";
    static final String ACTION_PING = "id.bukukas.app.PING";
    static final String ACTION_HEARTBEAT = "id.bukukas.app.HEARTBEAT";
    private static final String CH = "family_loc_silent";          // v4.2.8: channel baru IMPORTANCE_MIN (importance channel lama tidak bisa diturunkan setelah dibuat)
    private static final String CH_OLD = "family_loc";
    private Notification fgNotif;                                  // dibangun SEKALI, dipakai ulang di setiap startForeground()
    private static final int NID = 4412;
    private static final long JS_ALIVE_MS = 90_000, HEARTBEAT_MS = 180_000, WK_MOVING_MS = 15_000, WK_IDLE_MS = 180_000;
    private static final double POST_MOVE_KMH = 2;
    private static final float POST_MOVE_M = 15f;
    private static final double STILL_RADIUS_M = 40, MOVE_KMH = 5;
    private static final float MOVE_MIN_DIST_M = 15f;

    private FusedLocationProviderClient fused;
    private PendingIntent locPi;
    private LocationManager lm;                    // cadangan bila Google Play Services tidak ada
    private boolean useLm = false;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService qex = Executors.newSingleThreadExecutor();      // khusus mengosongkan antrean koordinat offline (jeda antar-kirim tidak menahan io)
    private final java.util.concurrent.atomic.AtomicBoolean flushing = new java.util.concurrent.atomic.AtomicBoolean(false);
    private ConnectivityManager.NetworkCallback netCb;
    private final Handler mh = new Handler(Looper.getMainLooper());
    private volatile long lastWrite = 0;
    private String idToken = ""; private long idExp = 0;
    private boolean reqMoving = false, reqStarted = false;
    private volatile long lastWk = 0, wkBackoff = 0; private Location lastWkLoc;

    @Override public IBinder onBind(Intent i) { return null; }

    // ====================== siklus hidup ======================
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // startForegroundService() mewajibkan startForeground() segera; panggil dulu (aman), baru putuskan lanjut atau berhenti
        boolean ok = Store.on(this) && hasPerm();
        try { startFg(); } catch (Exception e) { ok = false; }
        if (!ok) { stopSelf(); return START_NOT_STICKY; }
        loadStationary();
        String act = intent == null ? null : intent.getAction();
        if (!reqStarted) startUpdates(reqMoving);
        mh.removeCallbacks(idleTick); mh.postDelayed(idleTick, 60_000);
        scheduleWatchdog(this, HEARTBEAT_MS);
        registerNet();
        if (Store.locQSize(this) > 0) kickFlush(3_000);                      // proses hidup lagi dengan antrean tersisa

        if (ACTION_FUSED.equals(act) && intent != null && LocationResult.hasResult(intent)) {
            LocationResult r = LocationResult.extractResult(intent);
            if (r != null) for (Location l : r.getLocations()) onLocationChanged(l);
        } else if (ACTION_PING.equals(act)) {
            doPing();
        } else if (ACTION_HEARTBEAT.equals(act)) {
            heartbeat(true);
        }
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // App digeser dari Recent Apps: jangan mati. Jadwalkan ulang 3 detik lagi sebagai jaring pengaman (OEM agresif).
        scheduleWatchdog(this, 3_000);
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        try { stopUpdates(); } catch (Exception ignored) {}
        if (tpts != null) endTrip();
        mh.removeCallbacksAndMessages(null);
        unregisterNet();
        io.shutdown(); qex.shutdownNow();
        if (Store.on(this)) scheduleWatchdog(this, 3_000);      // dimatikan sistem, bukan oleh pengguna -> hidupkan lagi
        super.onDestroy();
    }

    /** Alarm pengawas: membangunkan BootReceiver (ACTION_WATCHDOG) -> start service + heartbeat. Dipakai juga sebagai jadwal 3 menit. */
    static void scheduleWatchdog(Context c, long delayMs) {
        try {
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            Intent i = new Intent(c, BootReceiver.class).setAction(BootReceiver.ACTION_WATCHDOG);
            PendingIntent pi = PendingIntent.getBroadcast(c, 77, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            long at = System.currentTimeMillis() + delayMs;
            if (Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            else if (Build.VERSION.SDK_INT >= 23) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            else am.setExact(AlarmManager.RTC_WAKEUP, at, pi);
        } catch (Exception ignored) {}
    }

    /** Dipakai penerima (boot/alarm/FCM) sebelum memulai layanan: hindari start tanpa izin lokasi (crash di Android 14). */
    static boolean canRun(Context c) {
        return Store.on(c) && (ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            || ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED);
    }

    private boolean hasPerm() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    /**
     * v4.2.8 (fix notifikasi berulang): setiap update lokasi memanggil startForegroundService() -> onStartCommand() -> startFg().
     * Dulu notifikasi dibangun ulang & channel IMPORTANCE_LOW tiap kali, sehingga banner "Lokasimu dibagikan ke keluarga" muncul terus.
     * Sekarang: channel khusus IMPORTANCE_MIN (tanpa suara/getar/badge), notifikasi dibangun SEKALI (setOnlyAlertOnce+setSilent+setOngoing),
     * tidak pernah memanggil nm.notify(); startForeground() dengan objek yang sama tetap dipanggil agar kontrak startForegroundService() terpenuhi
     * (OS tidak menganggapnya notifikasi baru, jadi tidak ada alert/pop-up).
     */
    private void startFg() {
        if (fgNotif == null) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 26 && nm != null) {
                try { if (nm.getNotificationChannel(CH_OLD) != null) nm.deleteNotificationChannel(CH_OLD); } catch (Exception ignored) {}
                if (nm.getNotificationChannel(CH) == null) {
                    NotificationChannel ch = new NotificationChannel(CH, "Berbagi lokasi keluarga (senyap)", NotificationManager.IMPORTANCE_MIN);
                    ch.setDescription("Penanda senyap bahwa lokasi sedang dibagikan. Tidak berbunyi dan tidak muncul sebagai pop-up.");
                    ch.setSound(null, null); ch.enableVibration(false); ch.enableLights(false);
                    ch.setShowBadge(false); ch.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
                    nm.createNotificationChannel(ch);
                }
            }
            Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
            PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            fgNotif = new NotificationCompat.Builder(this, CH).setSmallIcon(getApplicationInfo().icon)
                .setContentTitle("Buku Kas — berbagi lokasi").setContentText("Lokasimu dibagikan ke keluarga.")
                .setOngoing(true).setOnlyAlertOnce(true).setSilent(true).setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_SERVICE).setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setPriority(NotificationCompat.PRIORITY_MIN).setContentIntent(pi).build();
        }
        if (Build.VERSION.SDK_INT >= 29) startForeground(NID, fgNotif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        else startForeground(NID, fgNotif);
    }

    // ====================== permintaan lokasi (Fused + PendingIntent) ======================
    private void startUpdates(boolean moving) {
        reqStarted = true; reqMoving = moving;
        try {
            if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(this) == ConnectionResult.SUCCESS) {
                useLm = false;
                if (fused == null) fused = LocationServices.getFusedLocationProviderClient(this);
                if (locPi == null) {
                    Intent i = new Intent(this, LocationReceiver.class).setAction("id.bukukas.app.LOC_UPDATE");
                    int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                    locPi = PendingIntent.getBroadcast(this, 78, i, fl);
                }
                LocationRequest req = moving
                    ? new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 15_000L).setMinUpdateIntervalMillis(10_000L).setMinUpdateDistanceMeters(5f).build()
                    // diam: hemat daya, tapi tetap bangun bila bergeser >=15 m; heartbeat 3 menit dikerjakan terpisah (tanpa menyalakan GPS)
                    : new LocationRequest.Builder(Priority.PRIORITY_BALANCED_POWER_ACCURACY, 60_000L).setMinUpdateIntervalMillis(30_000L).setMinUpdateDistanceMeters(MOVE_MIN_DIST_M).build();
                fused.requestLocationUpdates(req, locPi);
                return;
            }
        } catch (SecurityException e) { stopSelf(); return; } catch (Exception ignored) {}
        // cadangan: LocationManager (HP tanpa Google Play Services)
        useLm = true;
        try {
            if (lm == null) lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
            lm.removeUpdates(this);
            long iv = moving ? 15_000 : 60_000; float dist = moving ? 5f : MOVE_MIN_DIST_M;
            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, iv, dist, this, Looper.getMainLooper());
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 20_000, 20f, this, Looper.getMainLooper());
        } catch (SecurityException e) { stopSelf(); }
    }

    private void stopUpdates() {
        if (fused != null && locPi != null) fused.removeLocationUpdates(locPi);
        if (lm != null) lm.removeUpdates(this);
    }

    private void applyMode(boolean moving) {
        if (moving == reqMoving && reqStarted) return;
        try { stopUpdates(); } catch (Exception ignored) {}
        startUpdates(moving);
    }

    // ====================== diam persisten (stationarySince) ======================
    private double stLat = Double.NaN, stLng = Double.NaN; private long stSince = 0; private boolean stAway = false, stMoved = false; private int stDN = 0;

    private void loadStationary() {
        if (stSince != 0) return;
        try {
            SharedPreferences p = Store.prefs(this);
            stSince = p.getLong("stSince", 0); stAway = p.getBoolean("stAway", false);
            stLat = Double.parseDouble(p.getString("stLat", "NaN")); stLng = Double.parseDouble(p.getString("stLng", "NaN"));
        } catch (Exception ignored) {}
    }
    private void saveStationary() {
        try { Store.prefs(this).edit().putLong("stSince", stSince).putBoolean("stAway", stAway).putString("stLat", String.valueOf(stLat)).putString("stLng", String.valueOf(stLng)).apply(); } catch (Exception ignored) {}
    }

    /** "Bergerak" hanya bila posisi keluar >40 m dari pusat diam; kecepatan GPS palsu (HP diam di dalam rumah) diabaikan. */
    private void stationaryCheck(Location l, long now) {
        if (Double.isNaN(stLat) || stSince == 0) { stLat = l.getLatitude(); stLng = l.getLongitude(); stSince = now; stAway = false; saveStationary(); return; }
        if (!stAway && dist(stLat, stLng, l.getLatitude(), l.getLongitude()) > STILL_RADIUS_M) { stAway = true; saveStationary(); }
    }
    /** Pusat diam baru dibuat setelah gerak berhenti (mode kembali "diam"). Tidak pernah direset oleh heartbeat. */
    private void stationarySettle(Location l, long now, String cand) {
        if (!stAway) return;
        stDN = "diam".equals(cand) ? stDN + 1 : 0;
        if (!curMode.equals("diam")) stMoved = true;
        // pusat baru: setelah gerak benar-benar terjadi lalu berhenti, atau 3 sampel diam berturut-turut di tempat baru
        if (curMode.equals("diam") && (stMoved || stDN >= 3)) { stMoved = false; stDN = 0; stLat = l.getLatitude(); stLng = l.getLongitude(); stSince = now; stAway = false; saveStationary(); }
    }

    // ====================== menerima lokasi ======================
    private Location lastLoc, jumpCand; private long lastFixAt = 0, lastGpsAt = 0;

    @Override
    public void onLocationChanged(Location loc) {
        long now = System.currentTimeMillis();
        boolean isGps = LocationManager.GPS_PROVIDER.equals(loc.getProvider()) || !LocationManager.NETWORK_PROVIDER.equals(loc.getProvider());
        double kmh = loc.hasSpeed() ? loc.getSpeed() * 3.6 : 0;
        if (now - loc.getTime() > 90_000) return;                              // titik basi
        if (loc.getAccuracy() > 45f && !(lastLoc == null)) return;             // akurasi buruk (>45 m) dibuang
        if (loc.getAccuracy() > 100f) return;
        if (!isGps && now - lastGpsAt < 60_000 && useLm) return;
        if (isGps) lastGpsAt = now;
        // lonjakan mustahil
        if (lastLoc != null) {
            double dj = dist(lastLoc.getLatitude(), lastLoc.getLongitude(), loc.getLatitude(), loc.getLongitude());
            double dts = Math.max(1, (now - lastFixAt) / 1000.0);
            if (dj > 300 && dj / dts > 70) {
                if (jumpCand != null && dist(jumpCand.getLatitude(), jumpCand.getLongitude(), loc.getLatitude(), loc.getLongitude()) < Math.max(100, loc.getAccuracy() * 2)) { jumpCand = null; anchor = null; }
                else { jumpCand = loc; return; }
            } else jumpCand = null;
        }
        lastLoc = loc; lastFixAt = now;
        stationaryCheck(loc, now);
        modeStep(stAway ? kmh : 0, now);              // di dalam radius 40 m dianggap diam
        stationarySettle(loc, now, classify(kmh));
        tripStep(loc, now);
        boolean moving = stAway || !curMode.equals("diam");
        applyMode(moving);
        // Motion-Aware Adaptive Interval ke gps-worker (independen dari JS): bergerak = tiap 15 dtk, diam = heartbeat 3 menit
        boolean postMoving = (kmh > POST_MOVE_KMH && loc.getAccuracy() <= 30f) || (lastWkLoc != null && dist(lastWkLoc.getLatitude(), lastWkLoc.getLongitude(), loc.getLatitude(), loc.getLongitude()) > POST_MOVE_M);
        workerPost(loc, !postMoving, false);
        if (jsAlive(now)) return;                                              // app (JS) hidup dan menulis/geofence sendiri ke Firestore
        long minGap = moving ? 5_000 : 15_000;
        if (now - lastWrite < minGap) return;
        lastWrite = now;
        final Location l = loc;
        io.execute(() -> {
            try { write(l, false); geofenceStep(l, now); } catch (Exception ignored) {}
        });
    }

    private boolean jsAlive(long now) {
        try { return now - Store.prefs(this).getLong("hb", 0) < JS_ALIVE_MS; } catch (Exception e) { return false; }
    }

    // ====================== heartbeat (3 menit saat diam) & Minta update ======================
    private final Runnable idleTick = new Runnable() { @Override public void run() { try { heartbeat(false); } catch (Exception ignored) {} try { io.execute(() -> sosWatch()); } catch (Exception ignored) {} try { if (Store.locQSize(FamilyLocationService.this) > 0) kickFlush(0); } catch (Exception ignored) {} mh.postDelayed(this, 60_000); } };

    /** Heartbeat (diam, tiap 3 menit): ambil lokasi SEGAR (daya seimbang), kirim ke Worker; Firestore hanya bila JS mati. Tidak mereset stationarySince. */
    private void heartbeat(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && now - lastWk < WK_IDLE_MS - 5_000) return;
        if (lastLoc == null) { doPing(); return; }          // proses baru hidup lagi: belum punya titik -> ambil titik segar
        if (!curMode.equals("diam") && now - lastFixAt > 75_000) { curMode = "diam"; modeSince = lastFixAt; stationarySettle(lastLoc, now, "diam"); }
        heartbeatFix();
    }
    private void heartbeatFix() {
        final Location fallback = lastLoc;
        try {
            if (!useLm && ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                if (fused == null) fused = LocationServices.getFusedLocationProviderClient(this);
                final CancellationTokenSource cts = new CancellationTokenSource();
                mh.postDelayed(cts::cancel, 10_000);
                fused.getCurrentLocation(Priority.PRIORITY_BALANCED_POWER_ACCURACY, cts.getToken())
                    .addOnSuccessListener(l -> finishHeartbeat(l != null && l.getAccuracy() <= 100f ? l : fallback, fallback))
                    .addOnFailureListener(e -> finishHeartbeat(fallback, fallback));
                return;
            }
        } catch (Exception ignored) {}
        finishHeartbeat(fallback, fallback);
    }
    private void finishHeartbeat(Location l, Location prev) {
        if (l == null) return;
        long now = System.currentTimeMillis();
        if (l != prev && prev != null && dist(prev.getLatitude(), prev.getLongitude(), l.getLatitude(), l.getLongitude()) > POST_MOVE_M) { onLocationChanged(l); return; }   // ternyata bergeser: jalur gerak
        if (l != prev) { lastLoc = l; lastFixAt = now; stationaryCheck(l, now); }
        workerPost(l, true, true);
        if (!jsAlive(now)) { lastWrite = now; final Location w = l; io.execute(() -> { try { write(w, true); } catch (Exception ignored) {} }); }
    }

    // ====================== Kirim langsung ke gps-worker: POST /api/family/location ======================
    private void workerPost(final Location l, final boolean idle, final boolean force) {
        final long now = System.currentTimeMillis();
        if (l == null || now < wkBackoff) return;
        if (!force && now - lastWk < (idle ? WK_IDLE_MS - 5_000 : WK_MOVING_MS - 1_000)) return;
        lastWk = now; lastWkLoc = l;
        io.execute(() -> { try { doWorkerPost(l, idle); } catch (Exception ignored) {} });
    }
    private void doWorkerPost(Location l, boolean idle) throws Exception {
        SharedPreferences p = Store.prefs(this);
        String wurl = p.getString("workerUrl", ""), fid = p.getString("fid", "");
        if (wurl.isEmpty() || fid.isEmpty() || !wurl.startsWith("https://")) return;
        Intent bi = registerReceiver(null, new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        int lvl = bi != null ? bi.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) : -1, sc = bi != null ? bi.getIntExtra(BatteryManager.EXTRA_SCALE, 100) : 100;
        int bat = lvl >= 0 && sc > 0 ? Math.round(lvl * 100f / sc) : -1, st = bi != null ? bi.getIntExtra(BatteryManager.EXTRA_STATUS, -1) : -1;
        boolean charging = st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL;
        // Offline, atau masih ada antrean lama: titik ini MASUK ANTREAN (urutan kronologis dijaga; antrean dikirim lebih dulu agar posisi lama tidak menimpa yang baru).
        boolean online = isOnline();
        if (!online || Store.locQSize(this) > 0) {
            enqueueLoc(l, idle, bat, charging);
            if (online) kickFlush(0);
            return;
        }
        android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
        android.os.PowerManager.WakeLock wl = pm == null ? null : pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "bukukas:wkpost");
        if (wl != null) wl.acquire(20_000);
        try {
            JSONObject b = locBody(p, l.getLatitude(), l.getLongitude(), Math.round(l.getAccuracy()), idle ? 0 : (l.hasSpeed() ? Math.round(l.getSpeed() * 3.6) : 0), idle, charging, bat, System.currentTimeMillis(), false);
            String url = wurl.replaceAll("/+$", "") + "/api/family/location";
            for (int attempt = 0; attempt < 2; attempt++) {
                String tok = token(p);
                if (tok == null) { p.edit().putInt("wkCode", -1).putLong("wkAt", System.currentTimeMillis()).apply(); return; }
                Pair r = post(url, b.toString(), "Bearer " + tok, "application/json", fid);
                p.edit().putInt("wkCode", r.first).putLong("wkAt", System.currentTimeMillis()).apply();      // diagnosis: kode HTTP terakhir
                if (r.first == 401 || r.first == 403) { idExp = 0; p.edit().putLong("bridgeExp", 0).apply(); continue; }   // token kedaluwarsa: segarkan lalu ulangi 1x
                if (r.first == 429) wkBackoff = System.currentTimeMillis() + 60_000;
                if (r.first >= 500 || r.first == 408) { enqueueLoc(l, idle, bat, charging); kickFlush(30_000); }      // server/jaringan bermasalah: simpan, kirim ulang nanti
                return;
            }
        } catch (java.io.IOException e) {
            enqueueLoc(l, idle, bat, charging);                                                                 // putus di tengah jalan (UnknownHost/Timeout/dsb.)
        } finally { if (wl != null && wl.isHeld()) wl.release(); }
    }

    // ====================== Antrean koordinat offline: simpan -> kirim ulang berurutan saat jaringan pulih ======================
    private static final int FLUSH_BATCH = 10;                  // titik per putaran
    private static final long FLUSH_GAP_MS = 6_000;             // jeda antar-titik (Worker membatasi 12 permintaan/menit per akun)

    private JSONObject locBody(SharedPreferences p, double lat, double lng, long acc, long kmh, boolean heartbeat, boolean charging, int bat, long at, boolean queued) throws Exception {
        JSONObject b = new JSONObject().put("lat", lat).put("lng", lng).put("accuracy", acc).put("speedKmh", kmh).put("heartbeat", heartbeat).put("charging", charging)
            .put("name", p.getString("name", "Anggota")).put("color", p.getString("color", "#6D4AFF")).put("src", "native").put("clientAt", at);
        if (bat >= 0) b.put("battery", bat);
        if (queued) b.put("queued", true);                      // titik lama yang dikirim ulang (clientAt = waktu titik dicatat)
        return b;
    }

    private void enqueueLoc(Location l, boolean idle, int bat, boolean charging) {
        if (l == null) return;
        Store.locQPush(this, l.getLatitude(), l.getLongitude(), Math.round(l.getAccuracy()), idle ? 0 : (l.hasSpeed() ? (int) Math.round(l.getSpeed() * 3.6) : 0), bat, charging, idle, System.currentTimeMillis());
    }

    /** Ada koneksi internet yang tervalidasi? Bila status jaringan tidak bisa dibaca, anggap online (biar percobaan kirim yang memutuskan). */
    private boolean isOnline() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            Network n = cm.getActiveNetwork();
            if (n == null) return false;
            NetworkCapabilities nc = cm.getNetworkCapabilities(n);
            return nc != null && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
        } catch (Exception e) { return true; }
    }

    private final Runnable flushRun = new Runnable() { @Override public void run() { try { qex.execute(() -> flushLocQueue()); } catch (Exception ignored) {} } };
    /** Jadwalkan pengosongan antrean (debounce; aman dipanggil dari thread mana pun). */
    private void kickFlush(long delayMs) {
        if (Store.locQSize(this) == 0) return;
        mh.removeCallbacks(flushRun); mh.postDelayed(flushRun, Math.max(0, delayMs));
    }

    private void registerNet() {
        if (netCb != null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            netCb = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network n) { kickFlush(2_000); }
                @Override public void onCapabilitiesChanged(Network n, NetworkCapabilities nc) { if (nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) kickFlush(1_500); }
            };
            cm.registerNetworkCallback(new NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), netCb);
        } catch (Exception e) { netCb = null; }
    }
    private void unregisterNet() {
        try { ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE); if (cm != null && netCb != null) cm.unregisterNetworkCallback(netCb); } catch (Exception ignored) {}
        netCb = null;
    }

    /** Jalan di qex. Kirim sampai FLUSH_BATCH titik tertua (kronologis); titik baru dihapus dari antrean HANYA setelah server menerima. Sisa dijadwalkan lagi. */
    private void flushLocQueue() {
        if (!flushing.compareAndSet(false, true)) return;
        android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
        android.os.PowerManager.WakeLock wl = pm == null ? null : pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "bukukas:locq");
        if (wl != null) wl.acquire(FLUSH_BATCH * (FLUSH_GAP_MS + 16_000) + 10_000);
        long retryIn = 0;
        try {
            SharedPreferences p = Store.prefs(this);
            String wurl = p.getString("workerUrl", ""), fid = p.getString("fid", "");
            if (wurl.isEmpty() || fid.isEmpty() || !wurl.startsWith("https://") || !Store.on(this)) return;
            String url = wurl.replaceAll("/+$", "") + "/api/family/location";
            int sent = 0;
            while (sent < FLUSH_BATCH) {
                long now = System.currentTimeMillis();
                if (now < wkBackoff) { retryIn = wkBackoff - now + 1_000; break; }                 // sedang dibatasi (429)
                if (!isOnline()) break;                                                              // jaringan hilang lagi: callback jaringan memicu ulang
                JSONArray one = Store.locQPeek(this, 1);
                if (one.length() == 0) break;
                JSONObject it = one.getJSONObject(0);
                int res = sendQueuedPoint(p, url, fid, it);                                          // 0 = diterima/ditolak permanen (hapus), 1 = coba lagi nanti
                if (res != 0) { retryIn = 30_000; break; }
                Store.locQDrop(this, 1); sent++;
                if (Store.locQSize(this) > 0 && sent < FLUSH_BATCH) Thread.sleep(FLUSH_GAP_MS);
            }
            if (retryIn == 0 && Store.locQSize(this) > 0 && isOnline()) retryIn = sent > 0 ? 5_000 : 30_000;   // masih ada sisa: putaran berikut
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        } catch (Exception ignored) {
        } finally {
            if (wl != null && wl.isHeld()) wl.release();
            flushing.set(false);
            if (retryIn > 0) kickFlush(retryIn);
        }
    }

    private int sendQueuedPoint(SharedPreferences p, String url, String fid, JSONObject it) {
        try {
            double qla = it.optDouble("la", Double.NaN), qln = it.optDouble("ln", Double.NaN);
            if (Double.isNaN(qla) || Double.isNaN(qln)) return 0;                                    // titik rusak: buang, jangan macetkan antrean
            JSONObject b = locBody(p, qla, qln, it.optLong("a", 0), it.optLong("s", 0), it.optBoolean("i", false), it.optBoolean("c", false), it.optInt("b", -1), it.optLong("t", System.currentTimeMillis()), true);
            for (int attempt = 0; attempt < 2; attempt++) {
                String tok = token(p);
                if (tok == null) return 1;
                Pair r = post(url, b.toString(), "Bearer " + tok, "application/json", fid);
                p.edit().putInt("wkCode", r.first).putLong("wkAt", System.currentTimeMillis()).apply();
                if (r.first >= 200 && r.first < 300) return 0;
                if (r.first == 401 || r.first == 403) { idExp = 0; p.edit().putLong("bridgeExp", 0).apply(); continue; }
                if (r.first == 429) { wkBackoff = System.currentTimeMillis() + 60_000; return 1; }
                if (r.first == 400 || r.first == 413) return 0;                                      // koordinat/ukuran ditolak permanen: buang, jangan macetkan antrean
                return 1;                                                                            // 5xx / 408 / lainnya: coba lagi nanti
            }
            return 1;
        } catch (Exception e) { return 1; }                                                          // IOException & sejenisnya: tetap di antrean
    }

    /** Silent push "Minta update": ambil titik segar berprioritas tinggi, lalu tulis seketika (abaikan JS hidup). */
    private void doPing() {
        try {
            if (useLm || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) { pingWriteLast(); return; }
            if (fused == null) fused = LocationServices.getFusedLocationProviderClient(this);
            final CancellationTokenSource cts = new CancellationTokenSource();
            mh.postDelayed(cts::cancel, 15_000);
            fused.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, cts.getToken())
                .addOnSuccessListener(l -> {
                    if (l != null) {
                        lastLoc = l; lastFixAt = System.currentTimeMillis();
                        stationaryCheck(l, lastFixAt);
                    }
                    pingWriteLast();
                })
                .addOnFailureListener(e -> pingWriteLast());
        } catch (Exception e) { pingWriteLast(); }
    }
    private void pingWriteLast() {
        if (lastLoc == null) return;
        final Location l = lastLoc; lastWrite = System.currentTimeMillis();
        workerPost(l, false, true);                                   // "Minta update": kirim ke Worker seketika
        io.execute(() -> { try { write(l, false); } catch (Exception ignored) {} });
    }

    // ====================== Riwayat perjalanan (Trip) saat app mati ======================
    // mulai: gerak >15 m selama >30 dtk; selesai: diam >= 4 menit; titik akurasi >45 m dibuang
    private static final long TRIP_END_MS = 4 * 60_000, TRIP_GAP_MS = 8 * 60_000;
    private final Runnable endCheck = () -> checkTripEnd();
    private void checkTripEnd() { if (tpts != null && System.currentTimeMillis() - tMove >= TRIP_END_MS) endTrip(); }
    private double[] anchor;                        // {lat, lng, t} titik diam terakhir
    private ArrayList<double[]> tpts;               // {lat, lng, t}
    private double tDist, tMax; private long tStart, tMove, movSince = 0;

    private static double dist(double a1, double o1, double a2, double o2) {
        float[] r = new float[1]; Location.distanceBetween(a1, o1, a2, o2, r); return r[0];
    }

    private void tripStep(Location l, long now) {
        if (l.getAccuracy() > 45f) return;
        double la = l.getLatitude(), lo = l.getLongitude(), v = l.hasSpeed() ? l.getSpeed() : 0;
        if (tpts != null) {
            double[] last = tpts.get(tpts.size() - 1);
            if (now - (long) last[2] > TRIP_GAP_MS || now - tMove >= TRIP_END_MS) { endTrip(); anchor = new double[]{ la, lo, now }; return; }
            double d = dist(last[0], last[1], la, lo);
            if (d >= 15 || now - (long) last[2] >= 30_000) { tpts.add(new double[]{ la, lo, now }); if (d >= 15) tDist += d; }
            tMax = Math.max(tMax, v);
            if (v >= 0.8 || d >= 25) tMove = now;
            mh.removeCallbacks(endCheck); mh.postDelayed(endCheck, TRIP_END_MS + 10_000);
            return;
        }
        if (anchor == null) { anchor = new double[]{ la, lo, now }; return; }
        double d = dist(anchor[0], anchor[1], la, lo);
        if (d > 15 || v >= 1.4) { if (movSince == 0) movSince = now; } else movSince = 0;
        if ((movSince != 0 && now - movSince >= 30_000 && d > 15) || d >= 80) {          // bergerak >15 m selama >30 dtk
            tpts = new ArrayList<>(); tpts.add(anchor); tpts.add(new double[]{ la, lo, now });
            tStart = (long) anchor[2]; tDist = d; tMax = v; tMove = now; movSince = 0;
            mh.removeCallbacks(endCheck); mh.postDelayed(endCheck, TRIP_END_MS + 10_000);
        } else if (d < 15) { anchor = new double[]{ la, lo, now }; }
    }

    private void endTrip() {
        mh.removeCallbacks(endCheck);
        final ArrayList<double[]> pts = tpts; final double dd = tDist, mx = tMax; final long st = tStart;
        tpts = null; anchor = null;
        if (pts == null || pts.size() < 2) return;
        final long en = (long) pts.get(pts.size() - 1)[2];
        if (dd < 150 || en - st < 90_000) return;
        io.execute(() -> { try { saveTrip(pts, dd, mx, st, en); } catch (Exception ignored) {} });
    }

    private void saveTrip(List<double[]> in, double dd, double mx, long st, long en) throws Exception {
        SharedPreferences p = Store.prefs(this);
        String pid = p.getString("pid", ""), fid = p.getString("fid", ""), uid = p.getString("uid", "");
        if (pid.isEmpty() || fid.isEmpty() || uid.isEmpty()) return;
        List<double[]> pts = in;
        if (in.size() > 250) {
            int step = (int) Math.ceil(in.size() / 250.0);
            pts = new ArrayList<>();
            for (int i = 0; i < in.size(); i++) if (i % step == 0 || i == in.size() - 1) pts.add(in.get(i));
        }
        JSONArray flat = new JSONArray(), ts = new JSONArray();
        for (double[] q : pts) {
            flat.put(dbl(Math.round(q[0] * 1e5) / 1e5)); flat.put(dbl(Math.round(q[1] * 1e5) / 1e5));
            ts.put(lng(Math.max(0, Math.round((q[2] - st) / 1000.0))));
        }
        double avg = dd / Math.max((en - st) / 1000.0, 1);
        String mode = avg < 2.3 ? "jalan" : avg < 6 ? "sepeda" : "kendara";
        JSONObject nul = new JSONObject().put("nullValue", JSONObject.NULL);
        JSONObject f = new JSONObject();
        f.put("name", str(p.getString("name", "Anggota"))).put("mode", str(mode))
         .put("startAt", lng(st)).put("endAt", lng(en)).put("dist", lng(Math.round(dd)))
         .put("maxKmh", lng(Math.round(mx * 3.6))).put("avgKmh", lng(Math.round(avg * 3.6)))
         .put("pts", new JSONObject().put("arrayValue", new JSONObject().put("values", flat)))
         .put("ts", new JSONObject().put("arrayValue", new JSONObject().put("values", ts)))
         .put("startPlace", nul).put("endPlace", nul).put("startName", nul).put("endName", nul);
        String docName = "projects/" + pid + "/databases/(default)/documents/bukukas_shared/" + fid + "/locations/" + uid + "/trips/t" + st;
        JSONObject w = new JSONObject().put("update", new JSONObject().put("name", docName).put("fields", f));
        String body = new JSONObject().put("writes", new JSONArray().put(w)).toString();
        if (!sendCommit(pid, body)) queueTrip(body);                         // offline -> antre
    }
    private static JSONObject lng(long v) throws Exception { return new JSONObject().put("integerValue", String.valueOf(v)); }

    // ====================== Antrean offline (trip yang gagal diunggah) ======================
    private static final int QMAX = 20;
    private synchronized void queueTrip(String body) {
        try {
            SharedPreferences p = Store.prefs(this);
            JSONArray q = new JSONArray(p.getString("tripQ", "[]"));
            q.put(body);
            JSONArray cut = new JSONArray();
            for (int i = Math.max(0, q.length() - QMAX); i < q.length(); i++) cut.put(q.get(i));
            p.edit().putString("tripQ", cut.toString()).apply();
        } catch (Exception ignored) {}
    }
    /** Dipanggil setelah penulisan sukses (sinyal kembali): unggah berurutan, sisakan yang masih gagal. */
    private synchronized void flushQueue() {
        try {
            SharedPreferences p = Store.prefs(this);
            JSONArray q = new JSONArray(p.getString("tripQ", "[]"));
            if (q.length() == 0) return;
            String pid = p.getString("pid", "");
            JSONArray keep = new JSONArray();
            boolean broke = false;
            for (int i = 0; i < q.length(); i++) {
                if (broke) { keep.put(q.get(i)); continue; }
                if (!sendCommit(pid, q.getString(i))) { broke = true; keep.put(q.get(i)); }
            }
            p.edit().putString("tripQ", keep.toString()).apply();
        } catch (Exception ignored) {}
    }
    private boolean sendCommit(String pid, String body) {
        try {
            String tok = token(Store.prefs(this));
            if (tok == null) return false;
            Pair r = post("https://firestore.googleapis.com/v1/projects/" + pid + "/databases/(default)/documents:commit", body, "Bearer " + tok, "application/json", null);
            if (r.first == 401 || r.first == 403) idExp = 0;
            return r.first >= 200 && r.first < 300;
        } catch (Exception e) { return false; }
    }

    // ====================== Mode gerak ======================
    private volatile String curMode = "diam"; private volatile long modeSince = 0;
    private String candMode = ""; private int candN = 0;
    private static String classify(double kmh) { return kmh < 3 ? "diam" : kmh < 8 ? "jalan" : kmh < 22 ? "sepeda" : "kendara"; }
    private void modeStep(double kmh, long now) {
        String m = classify(kmh);
        if (modeSince == 0) { curMode = m; modeSince = now; return; }
        if (m.equals(curMode)) { candN = 0; return; }
        if (m.equals(candMode)) candN++; else { candMode = m; candN = 1; }
        if (candN >= 2) { curMode = m; modeSince = now; candN = 0; }
    }

    // ====================== Pemantau SOS (cadangan FCM): bukukas_shared/{fid}/active_sos/current ======================
    // Tiap ~60 dtk (idleTick) membaca dokumen active_sos lewat Firestore REST memakai token pengguna. Bila status ACTIVE (<10 menit, id baru)
    // -> AppMessagingService.fireSos (layar menyala + sirine USAGE_ALARM + Full-Screen Intent). Status CLEARED -> sirine dimatikan.
    private volatile long sosWatchAt = 0;
    private void sosWatch() {
        long now = System.currentTimeMillis();
        if (now - sosWatchAt < 25_000) return;
        sosWatchAt = now;
        try {
            SharedPreferences p = Store.prefs(this);
            String pid = p.getString("pid", ""), fid = p.getString("fid", "");
            if (pid.isEmpty() || fid.isEmpty()) return;
            String tok = token(p);
            HttpURLConnection c = (HttpURLConnection) new URL("https://firestore.googleapis.com/v1/projects/" + pid + "/databases/(default)/documents/bukukas_shared/" + fid + "/active_sos/current").openConnection();
            c.setConnectTimeout(10_000); c.setReadTimeout(15_000); c.setRequestProperty("Authorization", "Bearer " + tok);
            if (c.getResponseCode() != 200) { c.disconnect(); return; }
            java.util.Scanner sc = new java.util.Scanner(c.getInputStream(), "UTF-8").useDelimiter("\\A");
            JSONObject j = new JSONObject(sc.hasNext() ? sc.next() : "{}"); c.disconnect();
            JSONObject f = j.optJSONObject("fields"); if (f == null) return;
            String status = sv(f, "status"), alarmId = sv(f, "alarmId");
            if ("CLEARED".equals(status) || "RESOLVED".equals(status)) {      // v4.2.6: Worker menulis RESOLVED; ingat id yang di-ack supaya FCM/polling terlambat tidak membunyikan ulang
                long ackAt = 0; try { ackAt = Long.parseLong(f.has("ackedAt") ? f.getJSONObject("ackedAt").optString("integerValue", "0") : "0"); } catch (Exception ignored) {}
                SosAlarm.markAcked(this, alarmId, ackAt);
                if (SosAlarm.isActive()) SosAlarm.stopAll(this);
                return;
            }
            long alarmMs = 0; try { alarmMs = Long.parseLong(f.has("alarmMs") ? f.getJSONObject("alarmMs").optString("integerValue", "0") : "0"); } catch (Exception ignored) {}
            if (!"ACTIVE".equals(status) || alarmId.isEmpty() || now - alarmMs > 10 * 60_000L) return;
            if (alarmId.equals(p.getString("lastSosId", ""))) return;
            java.util.HashMap<String, String> d = new java.util.HashMap<>();
            for (String k : new String[]{ "alarmId", "source", "sourceType", "senderUid", "senderId", "senderDeviceId", "kind", "title", "body", "name", "lat", "lng", "address" }) d.put(k, sv(f, k));
            d.put("alarmMs", String.valueOf(alarmMs));
            if (SosAlarm.isOwnSos(this, d)) return;            // v4.2.6: SOS HP milik sendiri tidak membunyikan alarm penerima
            d.put("tag", "sos-" + alarmId);
            AppMessagingService.fireSos(this, d);
        } catch (Exception ignored) {}
    }
    private static String sv(JSONObject f, String k) { JSONObject o = f.optJSONObject(k); return o == null ? "" : o.optString("stringValue", ""); }

    // ====================== Geofence native (saat app/JS mati) ======================
    private static final long FENCE_CONFIRM_MS = 60_000;
    private final java.util.HashMap<String, int[]> fenceCand = new java.util.HashMap<>();   // placeId -> {arah, n}
    private final java.util.HashMap<String, Long> fenceSince = new java.util.HashMap<>();
    private JSONArray placesCache; private long placesAt = 0;

    private JSONArray places(SharedPreferences p, String tok) {
        long now = System.currentTimeMillis();
        if (placesCache != null && now - placesAt < 5 * 60_000) return placesCache;
        try {
            String pid = p.getString("pid", ""), fid = p.getString("fid", "");
            HttpURLConnection c = (HttpURLConnection) new URL("https://firestore.googleapis.com/v1/projects/" + pid + "/databases/(default)/documents/bukukas_shared/" + fid + "/places?pageSize=100").openConnection();
            c.setConnectTimeout(10_000); c.setReadTimeout(15_000); c.setRequestProperty("Authorization", "Bearer " + tok);
            if (c.getResponseCode() != 200) { c.disconnect(); return placesCache; }
            java.util.Scanner s = new java.util.Scanner(c.getInputStream(), "UTF-8").useDelimiter("\\A");
            JSONObject j = new JSONObject(s.hasNext() ? s.next() : "{}"); c.disconnect();
            JSONArray out = new JSONArray(), docs = j.optJSONArray("documents");
            if (docs != null) for (int i = 0; i < docs.length(); i++) {
                JSONObject d = docs.getJSONObject(i), f = d.getJSONObject("fields");
                String name = d.getString("name"); String id = name.substring(name.lastIndexOf('/') + 1);
                out.put(new JSONObject().put("id", id).put("name", f.getJSONObject("name").optString("stringValue", "Tempat"))
                    .put("lat", num(f.optJSONObject("lat"))).put("lng", num(f.optJSONObject("lng"))).put("radius", f.has("radius") ? num(f.optJSONObject("radius")) : 120));
            }
            placesCache = out; placesAt = now; return out;
        } catch (Exception e) { return placesCache; }
    }
    private static double num(JSONObject o) { if (o == null) return 0; return o.has("doubleValue") ? o.optDouble("doubleValue") : o.optDouble("integerValue", 0); }

    private void geofenceStep(Location l, long now) {
        try {
            if (l.getAccuracy() > 80f) return;
            SharedPreferences p = Store.prefs(this);
            String tok = token(p); if (tok == null) return;
            JSONArray pl = places(p, tok); if (pl == null || pl.length() == 0) return;
            String insideCsv = p.getString("fenceIn", null);
            java.util.HashSet<String> inside = new java.util.HashSet<>();
            if (insideCsv != null && !insideCsv.isEmpty()) for (String s : insideCsv.split(",")) inside.add(s);
            boolean first = insideCsv == null;
            for (int i = 0; i < pl.length(); i++) {
                JSONObject o = pl.getJSONObject(i); String id = o.getString("id"); double r = o.getDouble("radius");
                double d = dist(l.getLatitude(), l.getLongitude(), o.getDouble("lat"), o.getDouble("lng"));
                boolean was = inside.contains(id);
                boolean nowIn = was ? d <= r * 1.15 + Math.min(l.getAccuracy(), 50f) * 0.3 : d <= r;
                if (first) { if (nowIn) inside.add(id); continue; }
                if (nowIn == was) { fenceCand.remove(id); fenceSince.remove(id); continue; }
                int dir = nowIn ? 1 : 0; int[] c = fenceCand.get(id);
                if (c == null || c[0] != dir) { c = new int[]{ dir, 0 }; fenceCand.put(id, c); fenceSince.put(id, now); }
                c[1]++;
                if (c[1] >= 2 && now - fenceSince.get(id) >= FENCE_CONFIRM_MS) {          // anti-jitter: 2 ping & >=60 dtk
                    fenceCand.remove(id); fenceSince.remove(id);
                    if (nowIn) inside.add(id); else inside.remove(id);
                    // v4.2.5: keluar/tiba lingkaran kini dievaluasi & dikirim REAL-TIME oleh Worker dari laporan /api/family/location (Telegram + Web Push + FCM),
                    // jadi service ini TIDAK lagi memanggil /api/notify untuk geofence (mencegah pesan ganda). Status inside lokal tetap dijaga.
                }
            }
            p.edit().putString("fenceIn", android.text.TextUtils.join(",", inside)).apply();
        } catch (Exception ignored) {}
    }

    // ====================== Notifikasi ke keluarga lewat gps-worker ======================
    private void notifyWorker(String type, String place, Location l, int battery) {
        try {
            SharedPreferences p = Store.prefs(this);
            String wurl = p.getString("workerUrl", ""), fid = p.getString("fid", "");
            String tok = token(p);
            if (wurl.isEmpty() || tok == null) return;
            JSONObject b = new JSONObject().put("type", type).put("who", p.getString("name", "Anggota")).put("atMs", System.currentTimeMillis());
            if (place != null) b.put("placeName", place);
            if (battery >= 0) b.put("battery", battery);
            if (l != null) b.put("lat", l.getLatitude()).put("lng", l.getLongitude());
            post(wurl.replaceAll("/+$", "") + "/api/notify", b.toString(), "Bearer " + tok, "application/json", fid);
        } catch (Exception ignored) {}
    }

    // ====================== Tulis ke Firestore ======================
    private boolean lowSent = false;

    private void write(Location l, boolean idle) throws Exception {
        SharedPreferences p = Store.prefs(this);
        String pid = p.getString("pid", ""), fid = p.getString("fid", ""), uid = p.getString("uid", "");
        if (pid.isEmpty() || fid.isEmpty() || uid.isEmpty()) return;
        String tok = token(p);
        if (tok == null) return;
        BatteryManager bm = (BatteryManager) getSystemService(BATTERY_SERVICE);
        Intent bi = registerReceiver(null, new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        int bat = bm != null ? bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) : -1;
        int st = bi != null ? bi.getIntExtra(BatteryManager.EXTRA_STATUS, -1) : -1;
        boolean charging = st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL;
        double kmh = idle ? 0 : (l.hasSpeed() ? l.getSpeed() * 3.6 : 0);
        String mode = curMode;
        long still = stSince > 0 ? stSince : System.currentTimeMillis();
        long since = mode.equals("diam") ? still : (modeSince > 0 ? modeSince : System.currentTimeMillis());

        JSONObject f = new JSONObject();
        f.put("name", str(p.getString("name", "Anggota"))).put("color", str(p.getString("color", "#6D4AFF")))
         .put("sharing", new JSONObject().put("booleanValue", true))
         .put("lat", dbl(l.getLatitude())).put("lng", dbl(l.getLongitude()))
         .put("accuracy", new JSONObject().put("integerValue", String.valueOf(Math.round(l.getAccuracy()))))
         .put("speedKmh", new JSONObject().put("integerValue", String.valueOf(Math.round(kmh))))
         .put("mode", str(mode)).put("modeSince", new JSONObject().put("integerValue", String.valueOf(since)))
         .put("stationarySince", new JSONObject().put("integerValue", String.valueOf(still)))
         .put("stationaryLat", dbl(Double.isNaN(stLat) ? l.getLatitude() : stLat)).put("stationaryLng", dbl(Double.isNaN(stLng) ? l.getLongitude() : stLng))
         .put("charging", new JSONObject().put("booleanValue", charging));
        if (bat >= 0) f.put("battery", new JSONObject().put("integerValue", String.valueOf(bat)));
        JSONArray paths = new JSONArray();
        for (java.util.Iterator<String> it = f.keys(); it.hasNext(); ) paths.put(it.next());
        String docName = "projects/" + pid + "/databases/(default)/documents/bukukas_shared/" + fid + "/locations/" + uid;
        JSONObject w = new JSONObject()
            .put("update", new JSONObject().put("name", docName).put("fields", f))
            .put("updateMask", new JSONObject().put("fieldPaths", paths))
            .put("updateTransforms", new JSONArray().put(new JSONObject().put("fieldPath", "updatedAt").put("setToServerValue", "REQUEST_TIME")));
        JSONObject body = new JSONObject().put("writes", new JSONArray().put(w));
        int code = post("https://firestore.googleapis.com/v1/projects/" + pid + "/databases/(default)/documents:commit", body.toString(), "Bearer " + tok, "application/json", null).first;
        if (code == 401 || code == 403) { idExp = 0; return; }
        if (code >= 200 && code < 300) {
            flushQueue();                                                    // sinyal ada -> kosongkan antrean offline
            if (bat >= 0 && bat <= 15 && !charging && !lowSent) { lowSent = true; notifyWorker("lowbat", null, l, bat); }
            if (bat > 25 || charging) lowSent = false;
        }
    }

    private String token(SharedPreferences p) throws Exception {
        String bt = p.getString("bridgeTok", ""); long bx = p.getLong("bridgeExp", 0);          // token dari AndroidBridge.saveTrackingSession (JS)
        if (!bt.isEmpty() && bx - System.currentTimeMillis() > 120_000) return bt;
        if (!idToken.isEmpty() && idExp - System.currentTimeMillis() > 120_000) return idToken;
        String rt = p.getString("rt", ""), key = p.getString("apiKey", "");
        if (rt.isEmpty() || key.isEmpty()) return null;
        String form = "grant_type=refresh_token&refresh_token=" + java.net.URLEncoder.encode(rt, "UTF-8");
        Pair r = post("https://securetoken.googleapis.com/v1/token?key=" + java.net.URLEncoder.encode(key, "UTF-8"), form, null, "application/x-www-form-urlencoded", null);
        if (r.first < 200 || r.first >= 300) return null;
        JSONObject j = new JSONObject(r.second);
        idToken = j.optString("id_token", "");
        idExp = System.currentTimeMillis() + j.optLong("expires_in", 3600) * 1000;
        String newRt = j.optString("refresh_token", "");
        if (!newRt.isEmpty() && !newRt.equals(rt)) p.edit().putString("rt", newRt).apply();
        return idToken.isEmpty() ? null : idToken;
    }

    private static final class Pair { final int first; final String second; Pair(int a, String b) { first = a; second = b; } }

    /** family != null -> dianggap panggilan ke gps-worker: tambah Origin APK (diizinkan Worker) + X-Family. */
    private Pair post(String url, String body, String auth, String ctype, String family) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("POST"); c.setConnectTimeout(10_000); c.setReadTimeout(15_000); c.setDoOutput(true);
        c.setRequestProperty("Content-Type", ctype);
        if (auth != null) c.setRequestProperty("Authorization", auth);
        if (family != null) { c.setRequestProperty("Origin", "https://localhost"); c.setRequestProperty("X-Family", family); }
        try (OutputStream os = c.getOutputStream()) { os.write(body.getBytes(StandardCharsets.UTF_8)); }
        int code = c.getResponseCode();
        java.io.InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
        String txt = "";
        if (is != null) { java.util.Scanner s = new java.util.Scanner(is, "UTF-8").useDelimiter("\\A"); txt = s.hasNext() ? s.next() : ""; }
        c.disconnect();
        return new Pair(code, txt);
    }

    private static JSONObject str(String v) throws Exception { return new JSONObject().put("stringValue", v); }
    private static JSONObject dbl(double v) throws Exception { return new JSONObject().put("doubleValue", v); }

    @Override public void onStatusChanged(String p, int s, Bundle e) {}
    @Override public void onProviderEnabled(String p) {}
    @Override public void onProviderDisabled(String p) {}
}
