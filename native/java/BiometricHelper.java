package id.bukukas.app;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import org.json.JSONObject;

/**
 * BiometricPrompt ASLI Android (androidx.biometric) untuk WebView, menggantikan WebAuthn yang tidak ada di WebView.
 *
 * Tiga mode:
 *  1) authenticate()  : dialog sidik jari biasa. Hasil true/false dikirim ke JS lewat window.__onNativeBiometricResult(requestId, ok, error, payload).
 *  2) register()      : membuat kunci ES256 (ECDSA P-256) di Android Keystore yang WAJIB sidik jari tiap dipakai
 *                       (setUserAuthenticationRequired + CryptoObject), lalu mengembalikan public key (SPKI) + credential id dalam bentuk
 *                       yang sama dengan WebAuthn "webauthn.create" agar gps-worker/biometric.js bisa menerimanya tanpa perubahan.
 *  3) assertWebAuthn(): menandatangani challenge server (authenticatorData || SHA-256(clientDataJSON)) dengan kunci tadi SETELAH sidik jari
 *                       cocok; hasilnya berbentuk WebAuthn "webauthn.get" sehingga bioVerifyAssertion() di server tetap memverifikasi
 *                       tanda tangan sungguhan (bukan sekadar true/false dari HP).
 * Kunci tidak pernah keluar dari Keystore. Bila sidik jari baru ditambahkan di pengaturan HP, kunci otomatis tidak berlaku (key_invalidated)
 * dan pengguna harus mendaftar ulang dengan kode Authenticator.
 */
final class BiometricHelper {
    static final String KEY_ALIAS = "bukukas_bio_es256_v1";
    private static final String PREFS = "bukukas_bio_native";
    private static final String PREF_CRED = "credId";
    private static final int AUTH = BiometricManager.Authenticators.BIOMETRIC_STRONG;

    private BiometricHelper() {}

    /** BiometricManager.from(context).canAuthenticate(BIOMETRIC_STRONG) == BIOMETRIC_SUCCESS */
    static boolean available(Context c) {
        try { return BiometricManager.from(c.getApplicationContext()).canAuthenticate(AUTH) == BiometricManager.BIOMETRIC_SUCCESS; }
        catch (Throwable t) { return false; }
    }

    static boolean hasKey(Context c) {
        try {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
            return ks.containsAlias(KEY_ALIAS) && prefs(c).getString(PREF_CRED, "").length() >= 16;
        } catch (Throwable t) { return false; }
    }

    static void clearKey(Context c) {
        try { KeyStore ks = KeyStore.getInstance("AndroidKeyStore"); ks.load(null); if (ks.containsAlias(KEY_ALIAS)) ks.deleteEntry(KEY_ALIAS); } catch (Throwable ignored) {}
        try { prefs(c).edit().remove(PREF_CRED).apply(); } catch (Throwable ignored) {}
    }

    private static SharedPreferences prefs(Context c) { return c.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    // ------------------------------------------------------------------ util
    static boolean validRequestId(String id) { return id != null && id.matches("[A-Za-z0-9_-]{1,64}"); }
    private static String b64u(byte[] b) { return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING); }
    private static byte[] sha256(byte[] d) throws Exception { return MessageDigest.getInstance("SHA-256").digest(d); }

    /** Kirim hasil ke JS. requestId sudah divalidasi [A-Za-z0-9_-]; error/payload di-quote sebagai literal string JS yang aman. */
    static void sendResult(final Activity act, final WebView wv, final String requestId, final boolean ok, final String error, final String payload) {
        if (wv == null || !validRequestId(requestId)) return;
        final String js = "window.__onNativeBiometricResult&&window.__onNativeBiometricResult('" + requestId + "'," + (ok ? "true" : "false") + ","
            + JSONObject.quote(error == null ? "" : error) + "," + JSONObject.quote(payload == null ? "" : payload) + ")";
        Runnable r = new Runnable() { @Override public void run() { try { wv.evaluateJavascript(js, null); } catch (Throwable ignored) {} } };
        if (act != null) act.runOnUiThread(r); else wv.post(r);
    }

    private static String mapError(int code) {
        switch (code) {
            case BiometricPrompt.ERROR_USER_CANCELED:
            case BiometricPrompt.ERROR_NEGATIVE_BUTTON:
            case BiometricPrompt.ERROR_CANCELED: return "cancelled";
            case BiometricPrompt.ERROR_LOCKOUT:
            case BiometricPrompt.ERROR_LOCKOUT_PERMANENT: return "lockout";
            case BiometricPrompt.ERROR_NO_BIOMETRICS: return "no_biometrics";
            case BiometricPrompt.ERROR_HW_NOT_PRESENT:
            case BiometricPrompt.ERROR_HW_UNAVAILABLE: return "hw_unavailable";
            default: return "error";
        }
    }

    private static BiometricPrompt.PromptInfo info(String title, String subtitle) {
        return new BiometricPrompt.PromptInfo.Builder()
            .setTitle(title == null || title.isEmpty() ? "Verifikasi sidik jari" : (title.length() > 80 ? title.substring(0, 80) : title))
            .setSubtitle(subtitle == null ? "" : (subtitle.length() > 120 ? subtitle.substring(0, 120) : subtitle))
            .setAllowedAuthenticators(AUTH)
            .setNegativeButtonText("Batal")
            .setConfirmationRequired(false)
            .build();
    }

    // ------------------------------------------------------------------ mode 1: dialog biasa
    static void authenticate(final FragmentActivity act, final WebView wv, final String requestId, final String title, final String subtitle) {
        if (!validRequestId(requestId)) return;
        if (act == null) { sendResult(null, wv, requestId, false, "no_activity", ""); return; }
        act.runOnUiThread(new Runnable() { @Override public void run() {
            try {
                if (!available(act)) { sendResult(act, wv, requestId, false, "unavailable", ""); return; }
                BiometricPrompt p = new BiometricPrompt(act, ContextCompat.getMainExecutor(act), new BiometricPrompt.AuthenticationCallback() {
                    @Override public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult r) { sendResult(act, wv, requestId, true, "", ""); }
                    @Override public void onAuthenticationError(int code, @NonNull CharSequence msg) { sendResult(act, wv, requestId, false, mapError(code), ""); }
                });
                p.authenticate(info(title, subtitle));
            } catch (Throwable t) { sendResult(act, wv, requestId, false, "error", ""); }
        } });
    }

    // ------------------------------------------------------------------ mode 2: daftar (buat kunci Keystore)
    /** params: { challenge, rpId, origin } dari register-options server. Hasil payload JSON: { id, clientDataJSON, publicKey, authenticatorData, label }. */
    static void register(final FragmentActivity act, final WebView wv, final String requestId, final String title, final String subtitle, final String paramsJson) {
        if (!validRequestId(requestId)) return;
        if (act == null) { sendResult(null, wv, requestId, false, "no_activity", ""); return; }
        act.runOnUiThread(new Runnable() { @Override public void run() {
            try {
                final Params p = Params.parse(wv, paramsJson, "webauthn.create");
                if (p == null) { sendResult(act, wv, requestId, false, "bad_params", ""); return; }
                if (!available(act)) { sendResult(act, wv, requestId, false, "unavailable", ""); return; }

                // kunci baru (yang lama dihapus). Wajib sidik jari tiap tanda tangan; batal bila sidik jari baru ditambahkan.
                clearKey(act);
                KeyPairGenerator kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
                KeyGenParameterSpec.Builder b = new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .setUserAuthenticationRequired(true);
                if (Build.VERSION.SDK_INT >= 24) b.setInvalidatedByBiometricEnrollment(true);
                if (Build.VERSION.SDK_INT >= 30) b.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
                kpg.initialize(b.build());
                kpg.generateKeyPair();

                KeyStore ks = KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
                PublicKey pub = ks.getCertificate(KEY_ALIAS).getPublicKey();
                final byte[] spki = pub.getEncoded();
                byte[] idBytes = new byte[32]; new SecureRandom().nextBytes(idBytes);
                final String credId = b64u(idBytes);

                final byte[] clientData = p.clientDataJson.getBytes(StandardCharsets.UTF_8);
                final byte[] authData = Params.authData(p.rpId);
                final String label = (Build.MANUFACTURER + " " + Build.MODEL).replaceAll("[^\\w .-]", "").trim();

                // pengguna harus menempelkan jari sekali agar pendaftaran sah (UV)
                BiometricPrompt prompt = new BiometricPrompt(act, ContextCompat.getMainExecutor(act), new BiometricPrompt.AuthenticationCallback() {
                    @Override public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult r) {
                        try {
                            prefs(act).edit().putString(PREF_CRED, credId).apply();
                            JSONObject o = new JSONObject();
                            o.put("id", credId); o.put("clientDataJSON", b64u(clientData)); o.put("publicKey", b64u(spki));
                            o.put("authenticatorData", b64u(authData)); o.put("label", label.isEmpty() ? "HP ini" : label);
                            sendResult(act, wv, requestId, true, "", o.toString());
                        } catch (Throwable t) { clearKey(act); sendResult(act, wv, requestId, false, "error", ""); }
                    }
                    @Override public void onAuthenticationError(int code, @NonNull CharSequence msg) { clearKey(act); sendResult(act, wv, requestId, false, mapError(code), ""); }
                });
                prompt.authenticate(info(title, subtitle));
            } catch (Throwable t) { clearKey(act); sendResult(act, wv, requestId, false, "error", ""); }
        } });
    }

    // ------------------------------------------------------------------ mode 3: tanda tangan challenge (assertion)
    /** params: { challenge, rpId, origin } dari /api/auth/biometric/challenge. Hasil payload: { id, clientDataJSON, authenticatorData, signature } (base64url). */
    static void assertWebAuthn(final FragmentActivity act, final WebView wv, final String requestId, final String title, final String subtitle, final String paramsJson) {
        if (!validRequestId(requestId)) return;
        if (act == null) { sendResult(null, wv, requestId, false, "no_activity", ""); return; }
        act.runOnUiThread(new Runnable() { @Override public void run() {
            try {
                final Params p = Params.parse(wv, paramsJson, "webauthn.get");
                if (p == null) { sendResult(act, wv, requestId, false, "bad_params", ""); return; }
                if (!available(act)) { sendResult(act, wv, requestId, false, "unavailable", ""); return; }
                final String credId = prefs(act).getString(PREF_CRED, "");
                if (credId.length() < 16 || !hasKey(act)) { sendResult(act, wv, requestId, false, "not_registered", ""); return; }

                KeyStore ks = KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
                PrivateKey key = (PrivateKey) ks.getKey(KEY_ALIAS, null);
                if (key == null) { sendResult(act, wv, requestId, false, "not_registered", ""); return; }
                final Signature sig = Signature.getInstance("SHA256withECDSA");
                try { sig.initSign(key); }
                catch (KeyPermanentlyInvalidatedException e) { clearKey(act); sendResult(act, wv, requestId, false, "key_invalidated", ""); return; }

                final byte[] clientData = p.clientDataJson.getBytes(StandardCharsets.UTF_8);
                final byte[] authData = Params.authData(p.rpId);
                final byte[] toSign = concat(authData, sha256(clientData));

                BiometricPrompt prompt = new BiometricPrompt(act, ContextCompat.getMainExecutor(act), new BiometricPrompt.AuthenticationCallback() {
                    @Override public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult r) {
                        try {
                            Signature s = r.getCryptoObject() != null ? r.getCryptoObject().getSignature() : null;
                            if (s == null) { sendResult(act, wv, requestId, false, "error", ""); return; }
                            s.update(toSign);
                            byte[] der = s.sign();                       // DER (ASN.1) = format yang dibaca derToRaw() di biometric.js
                            JSONObject o = new JSONObject();
                            o.put("id", credId); o.put("clientDataJSON", b64u(clientData)); o.put("authenticatorData", b64u(authData)); o.put("signature", b64u(der));
                            sendResult(act, wv, requestId, true, "", o.toString());
                        } catch (Throwable t) { sendResult(act, wv, requestId, false, "error", ""); }
                    }
                    @Override public void onAuthenticationError(int code, @NonNull CharSequence msg) { sendResult(act, wv, requestId, false, mapError(code), ""); }
                });
                prompt.authenticate(info(title, subtitle), new BiometricPrompt.CryptoObject(sig));
            } catch (Throwable t) { sendResult(act, wv, requestId, false, "error", ""); }
        } });
    }

    private static byte[] concat(byte[] a, byte[] b) { byte[] o = new byte[a.length + b.length]; System.arraycopy(a, 0, o, 0, a.length); System.arraycopy(b, 0, o, a.length, b.length); return o; }

    /** Parameter dari JS, divalidasi ketat: origin harus https dan SAMA dengan halaman yang sedang tampil di WebView; rpId = host origin. */
    private static final class Params {
        String challenge, rpId, origin, clientDataJson;

        static Params parse(WebView wv, String json, String type) {
            try {
                if (json == null || json.length() > 2000) return null;
                JSONObject j = new JSONObject(json);
                Params p = new Params();
                p.challenge = j.optString("challenge", "");
                p.rpId = j.optString("rpId", "");
                p.origin = j.optString("origin", "").replaceAll("/+$", "");
                if (!p.challenge.matches("[A-Za-z0-9_-]{16,128}")) return null;
                if (!p.rpId.matches("[a-z0-9.-]{1,100}")) return null;
                Uri o = Uri.parse(p.origin);
                if (!"https".equals(o.getScheme()) || o.getHost() == null || !o.getHost().equals(p.rpId)) return null;
                if (!p.origin.equals("https://" + o.getHost())) return null;           // tanpa port/path
                String cur = wv == null ? null : wv.getUrl();
                if (cur == null || !p.rpId.equals(Uri.parse(cur).getHost())) return null;   // hanya halaman aplikasi sendiri
                p.clientDataJson = "{\"type\":\"" + type + "\",\"challenge\":\"" + p.challenge + "\",\"origin\":\"" + p.origin + "\",\"crossOrigin\":false}";
                return p;
            } catch (Throwable t) { return null; }
        }

        /** rpIdHash(32) + flags(UP|UV = 0x05) + signCount(4 byte = 0). Server menerima sign_count 0 bila nilai tersimpan juga 0. */
        static byte[] authData(String rpId) throws Exception {
            byte[] h = sha256(rpId.getBytes(StandardCharsets.UTF_8));
            byte[] out = new byte[37];
            System.arraycopy(h, 0, out, 0, 32);
            out[32] = 0x05;
            return out;
        }
    }
}
