package id.bukukas.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.Intent;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;
import java.lang.ref.WeakReference;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import org.json.JSONObject;

/**
 * Jembatan JS -> native. Web memanggil window.AndroidBridge.saveTrackingSession(authToken, apiBaseUrl, memberId, familyId, name, color)
 * saat login / membuka peta / token diperbarui. Nilai disimpan di SharedPreferences TERENKRIPSI (Store), sehingga FamilyLocationService
 * bisa POST /api/family/location sendiri walau WebView mati. Hanya https yang diterima; token tidak pernah dicatat ke log.
 */
public class AndroidBridge {
    private final Context app;
    private final WeakReference<FragmentActivity> actRef;
    private final WebView webView;

    public AndroidBridge(Context c) { this(c, null, null); }

    /** Dipakai MainActivity: butuh Activity (BiometricPrompt, izin notifikasi) dan WebView (balasan lewat evaluateJavascript). */
    public AndroidBridge(Context c, FragmentActivity activity, WebView wv) {
        this.app = c.getApplicationContext();
        this.actRef = new WeakReference<>(activity);
        this.webView = wv;
    }

    private FragmentActivity act() { return actRef.get(); }

    // ===== Sidik jari native (BiometricPrompt) =====
    // Hasil dikirim ke JS: window.__onNativeBiometricResult(requestId, ok, error, payload)

    /** BiometricManager.from(context).canAuthenticate(BIOMETRIC_STRONG) == BIOMETRIC_SUCCESS */
    @JavascriptInterface
    public boolean isBiometricAvailable() {
        try { return BiometricHelper.available(app); } catch (Throwable t) { return false; }
    }

    /** Dialog sidik jari asli Android. Sukses: __onNativeBiometricResult(id, true, '') ; gagal/batal: (id, false, 'cancelled' | 'lockout' | 'error' ...). */
    @JavascriptInterface
    public void authenticateBiometric(String requestId, String title, String subtitle) {
        BiometricHelper.authenticate(act(), webView, requestId, title, subtitle);
    }

    /**
     * Sidik jari + kunci Keystore ES256 yang diverifikasi gps-worker (format WebAuthn).
     * mode = "register" (paramsJson dari /api/auth/biometric/register-options) atau "assert" (dari /api/auth/biometric/challenge);
     * paramsJson = {"challenge":"..","rpId":"..","origin":"https://.."}. payload JSON dikirim sebagai argumen ke-4 callback.
     */
    @JavascriptInterface
    public void authenticateBiometricWebAuthn(String requestId, String title, String subtitle, String mode, String paramsJson) {
        if ("register".equals(mode)) BiometricHelper.register(act(), webView, requestId, title, subtitle, paramsJson);
        else if ("assert".equals(mode)) BiometricHelper.assertWebAuthn(act(), webView, requestId, title, subtitle, paramsJson);
        else BiometricHelper.sendResult(act(), webView, requestId, false, "bad_mode", "");
    }

    @JavascriptInterface
    public boolean hasBiometricKey() { try { return BiometricHelper.hasKey(app); } catch (Throwable t) { return false; } }

    @JavascriptInterface
    public void clearBiometricKey() { try { BiometricHelper.clearKey(app); } catch (Throwable ignored) {} }

    // ===== Notifikasi & layar darurat SOS tanpa Web Push =====
    // Hasil dikirim ke JS: window.__onNativeEmergencyConfig(requestId, ok, fcmToken, error, extraJson)

    /** optsJson = {"silent":bool,"fullScreen":bool}. Ambil token FCM (FirebaseMessaging.getInstance().token) setelah izin notifikasi beres. */
    @JavascriptInterface
    public void syncEmergencyConfig(String requestId, String optsJson) {
        EmergencyConfig.sync(act(), webView, requestId, optsJson);
    }

    @JavascriptInterface
    public boolean saveTrackingSession(String authToken, String apiBaseUrl, String memberId, String familyId, String name, String color) {
        try {
            if (authToken == null || authToken.length() < 40 || authToken.length() > 4096) return false;
            if (apiBaseUrl == null || !apiBaseUrl.startsWith("https://") || apiBaseUrl.length() > 200) return false;
            if (memberId == null || !memberId.matches("[A-Za-z0-9_-]{6,128}")) return false;
            if (familyId != null && !familyId.isEmpty() && !familyId.matches("[a-z0-9]{3,40}")) return false;
            long exp = 0;
            try {
                String[] parts = authToken.split("\\.");
                JSONObject j = new JSONObject(new String(Base64.decode(parts[1], Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING), "UTF-8"));
                exp = j.optLong("exp", 0) * 1000L;
            } catch (Exception ignored) {}
            if (exp <= System.currentTimeMillis()) return false;
            SharedPreferences.Editor e = Store.prefs(app).edit().putString("bridgeTok", authToken).putLong("bridgeExp", exp)
                .putString("workerUrl", apiBaseUrl.replaceAll("/+$", "")).putString("uid", memberId);
            if (familyId != null && !familyId.isEmpty()) e.putString("fid", familyId);
            if (name != null && !name.isEmpty()) e.putString("name", name.length() > 40 ? name.substring(0, 40) : name);
            if (color != null && color.matches("#[0-9a-fA-F]{6}")) e.putString("color", color);
            e.apply();
            // layanan sudah dinyalakan pengguna (Store.on) -> pastikan hidup
            if (FamilyLocationService.canRun(app)) {
                try { ContextCompat.startForegroundService(app, new Intent(app, FamilyLocationService.class).setAction(FamilyLocationService.ACTION_HEARTBEAT)); } catch (Exception ignored) {}
            }
            return true;
        } catch (Exception e) { return false; }
    }

    /** Web -> native: SOS dari HP ini atau layar darurat yang sedang tampil. Memicu notifikasi Full-Screen Intent + alarm keras (AppMessagingService.fireSos). */
    @JavascriptInterface
    public boolean triggerEmergencyAlarm(String json) {
        try {
            if (json == null || json.length() > 4000) return false;
            JSONObject j = new JSONObject(json);
            Map<String, String> d = new HashMap<>();
            for (Iterator<String> it = j.keys(); it.hasNext(); ) {
                String k = it.next();
                if (!k.matches("[a-zA-Z]{1,16}")) continue;
                String v = j.isNull(k) ? "" : String.valueOf(j.opt(k));
                d.put(k, v.length() > 200 ? v.substring(0, 200) : v);
            }
            String id = d.get("id");
            d.put("tag", "sos-" + (id == null || id.isEmpty() ? "local" : id));
            String name = d.get("name") == null || d.get("name").isEmpty() ? "Anggota" : d.get("name");
            if (d.get("title") == null || d.get("title").isEmpty()) d.put("title", "🆘 SOS DARURAT — " + name);
            AppMessagingService.fireSos(app, d);
            return true;
        } catch (Exception e) { return false; }
    }

    /** Web -> native: tombol "Konfirmasi Aman" / alarm CLEARED / layar darurat ditutup. Mematikan sirine MediaPlayer, getar, wake lock, layanan foreground, dan notifikasi SOS. Dipanggil dari JS lewat BukuKasNativeBridge.stopEmergencyAlarm(). */
    @JavascriptInterface
    public boolean stopEmergencyAlarm() {
        try { SosAlarm.stopAll(app); return true; } catch (Exception e) { return false; }
    }

    @JavascriptInterface
    public boolean isEmergencyAlarmActive() {
        try { return SosAlarm.isActive(); } catch (Exception e) { return false; }
    }

    @JavascriptInterface
    public void clearTrackingSession() {
        try { Store.prefs(app).edit().remove("bridgeTok").remove("bridgeExp").apply(); } catch (Exception ignored) {}
    }
}
