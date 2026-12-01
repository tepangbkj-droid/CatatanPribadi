package id.bukukas.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.google.android.gms.tasks.OnCompleteListener;
import com.google.android.gms.tasks.Task;
import com.google.firebase.messaging.FirebaseMessaging;
import org.json.JSONObject;

/**
 * "Aktifkan Notifikasi SOS" di WebView Android (yang tidak punya window.PushManager / Web Push):
 *   1) siapkan channel SOS (AppMessagingService.createChannels),
 *   2) minta izin POST_NOTIFICATIONS (Android 13+) bila belum diberikan dan pengguna menekan tombol (bukan mode diam),
 *   3) ambil token FCM perangkat: FirebaseMessaging.getInstance().getToken(),
 *   4) bila diminta, arahkan ke pengaturan "Layar penuh" (Android 14+, USE_FULL_SCREEN_INTENT) agar layar merah SOS bisa menembus layar kunci,
 *   5) kirim hasil ke JS lewat window.__onNativeEmergencyConfig(requestId, ok, token, error, extraJson).
 * JS (index.html) lalu mengirim token ke POST /api/push/register-fcm di gps-worker. Penanganan pesan SOS_EMERGENCY itu sendiri
 * (WakeLock, sirine USAGE_ALARM, notifikasi PRIORITY_MAX + Full-Screen Intent ke /?sos=1) ada di AppMessagingService + SosAlarm.
 */
final class EmergencyConfig {
    static final int REQ_NOTIF = 7731;

    private static String pendingId;
    private static boolean pendingFullScreen;
    private static Activity pendingAct;
    private static WebView pendingWv;

    private EmergencyConfig() {}

    private static void send(final Activity act, final WebView wv, final String id, final boolean ok, final String token, final String error, final JSONObject extra) {
        if (wv == null || !BiometricHelper.validRequestId(id)) return;
        final String js = "window.__onNativeEmergencyConfig&&window.__onNativeEmergencyConfig('" + id + "'," + (ok ? "true" : "false") + ","
            + JSONObject.quote(token == null ? "" : token) + "," + JSONObject.quote(error == null ? "" : error) + "," + JSONObject.quote(extra == null ? "{}" : extra.toString()) + ")";
        Runnable r = new Runnable() { @Override public void run() { try { wv.evaluateJavascript(js, null); } catch (Throwable ignored) {} } };
        if (act != null) act.runOnUiThread(r); else wv.post(r);
    }

    private static boolean notifGranted(Context c) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        try { return NotificationManagerCompat.from(c).areNotificationsEnabled(); } catch (Throwable t) { return true; }
    }

    private static boolean fullScreenAllowed(Context c) {
        try {
            if (Build.VERSION.SDK_INT < 34) return true;
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            return nm != null && nm.canUseFullScreenIntent();
        } catch (Throwable t) { return true; }
    }

    /** opts: { silent: boolean, fullScreen: boolean }. silent = jangan memunculkan dialog izin / pengaturan (sinkron otomatis di latar). */
    static void sync(final Activity act, final WebView wv, final String requestId, String optsJson) {
        if (!BiometricHelper.validRequestId(requestId)) return;
        boolean silent = false, fullScreen = false;
        try { JSONObject o = new JSONObject(optsJson == null || optsJson.isEmpty() ? "{}" : optsJson); silent = o.optBoolean("silent", false); fullScreen = o.optBoolean("fullScreen", false); } catch (Throwable ignored) {}
        final boolean fSilent = silent, fFull = fullScreen;
        if (act == null) { send(null, wv, requestId, false, "", "no_activity", null); return; }
        act.runOnUiThread(new Runnable() { @Override public void run() {
            try {
                AppMessagingService.createChannels(act);
                if (!notifGranted(act)) {
                    if (fSilent) { send(act, wv, requestId, false, "", "notif_permission", null); return; }
                    if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(act, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                        pendingId = requestId; pendingFullScreen = fFull; pendingAct = act; pendingWv = wv;
                        ActivityCompat.requestPermissions(act, new String[]{ Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTIF);
                        return;                                                      // dilanjutkan di onPermissionResult()
                    }
                    send(act, wv, requestId, false, "", "notif_blocked", null);         // notifikasi dimatikan manual di pengaturan app
                    try {
                        Intent st = Build.VERSION.SDK_INT >= 26
                            ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, act.getPackageName())
                            : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + act.getPackageName()));
                        act.startActivity(st);
                    } catch (Throwable ignored) {}
                    return;
                }
                fetchToken(act, wv, requestId, fFull, fSilent);
            } catch (Throwable t) { send(act, wv, requestId, false, "", "error", null); }
        } });
    }

    /** Dipanggil MainActivity.onRequestPermissionsResult. */
    static void onPermissionResult(int requestCode, int[] grantResults) {
        if (requestCode != REQ_NOTIF) return;
        final String id = pendingId; final boolean full = pendingFullScreen; final Activity act = pendingAct; final WebView wv = pendingWv;
        pendingId = null; pendingAct = null; pendingWv = null;
        if (id == null || act == null) return;
        boolean granted = grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (!granted) { send(act, wv, id, false, "", "notif_denied", null); return; }
        fetchToken(act, wv, id, full, false);
    }

    private static void fetchToken(final Activity act, final WebView wv, final String requestId, final boolean wantFullScreen, final boolean silent) {
        try {
            FirebaseMessaging.getInstance().getToken().addOnCompleteListener(new OnCompleteListener<String>() {
                @Override public void onComplete(@NonNull Task<String> task) {
                    try {
                        String tok = task.isSuccessful() ? task.getResult() : null;
                        if (tok == null || tok.length() < 50) { send(act, wv, requestId, false, "", "fcm_token_failed", null); return; }
                        boolean fsi = fullScreenAllowed(act);
                        if (!fsi && wantFullScreen && !silent && Build.VERSION.SDK_INT >= 34) {
                            try { act.startActivity(new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + act.getPackageName()))); } catch (Throwable ignored) {}
                        }
                        JSONObject extra = new JSONObject();
                        extra.put("notifications", true); extra.put("fullScreen", fsi);
                        send(act, wv, requestId, true, tok, "", extra);
                    } catch (Throwable t) { send(act, wv, requestId, false, "", "error", null); }
                }
            });
        } catch (Throwable t) {
            // FirebaseApp belum diinisialisasi: secret GOOGLE_SERVICES_JSON kosong saat build APK
            send(act, wv, requestId, false, "", "firebase_not_configured", null);
        }
    }
}
