package id.bukukas.app;

import android.app.NotificationManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Log;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginHandle;
import ee.forgr.capacitor.social.login.GoogleProvider;
import ee.forgr.capacitor.social.login.ModifiedMainActivityForSocialLoginPlugin;
import ee.forgr.capacitor.social.login.SocialLoginPlugin;

public class MainActivity extends BridgeActivity implements ModifiedMainActivityForSocialLoginPlugin {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(FamilyLocationPlugin.class);
        super.onCreate(savedInstanceState);
        try { getBridge().getWebView().addJavascriptInterface(new AndroidBridge(getApplicationContext(), this, getBridge().getWebView()), "AndroidBridge"); } catch (Exception e) { Log.w("AndroidBridge", "gagal dipasang"); }
        AppMessagingService.createChannels(this);          // channel SOS alarm + kabar keluarga (IMPORTANCE_HIGH)
        wakeIfSos(getIntent());
        askFullScreenIntentPermission();
    }

    /** Hasil dialog izin POST_NOTIFICATIONS dari EmergencyConfig (tombol "Aktifkan Notifikasi SOS" di WebView). */
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        EmergencyConfig.onPermissionResult(requestCode, grantResults);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        wakeIfSos(intent);
    }

    /**
     * Dibuka dari notifikasi SOS (extra sos=1, Full-Screen Intent atau ketukan): tampil di atas layar kunci, nyalakan layar,
     * lalu muat <server>/?sos=1&alarm_id=..&lat=..&lon=.. sehingga index.html langsung menampilkan #sos-fullscreen-overlay merah.
     * extra ack=1 (tombol "Konfirmasi Aman" di notifikasi): sirine native dimatikan dan halaman dibuka dengan ?ack=1 agar konfirmasi dikirim ke server.
     */
    private void wakeIfSos(Intent in) {
        try {
            if (in == null || !"1".equals(in.getStringExtra("sos"))) return;
            if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true); }
            else getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | android.view.WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON | android.view.WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
            getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            final boolean ack = "1".equals(in.getStringExtra("ack"));
            if (ack) { SosAlarm.markAcked(this, in.getStringExtra("alarmId"), System.currentTimeMillis()); SosAlarm.stopAll(this); }
            String base = getBridge().getServerUrl();
            if (base == null || base.isEmpty()) return;
            Uri.Builder b = Uri.parse(base).buildUpon().clearQuery().appendQueryParameter("sos", "1");
            String id = in.getStringExtra("alarmId"), lat = in.getStringExtra("lat"), lng = in.getStringExtra("lng");
            if (id != null && !id.isEmpty()) b.appendQueryParameter("alarm_id", id);
            if (lat != null && !lat.isEmpty() && lng != null && !lng.isEmpty()) { b.appendQueryParameter("lat", lat); b.appendQueryParameter("lon", lng); }
            if (ack) b.appendQueryParameter("ack", "1");
            final String url = b.build().toString();
            final android.webkit.WebView wv = getBridge().getWebView();
            wv.postDelayed(new Runnable() { @Override public void run() { try { wv.loadUrl(url); } catch (Exception ignored) {} } }, 250);
        } catch (Exception ignored) {}
    }

    /** Android 14+: Full-Screen Intent tidak otomatis diizinkan untuk app non-telepon. Arahkan ke pengaturan sekali agar layar merah bisa menembus layar kunci. */
    private void askFullScreenIntentPermission() {
        try {
            if (Build.VERSION.SDK_INT < 34) return;
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm == null || nm.canUseFullScreenIntent()) return;
            SharedPreferences sp = getSharedPreferences("sos_perm", MODE_PRIVATE);
            if (sp.getBoolean("fsiAsked", false)) return;
            sp.edit().putBoolean("fsiAsked", true).apply();
            startActivity(new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getPackageName())));
        } catch (Exception ignored) {}
    }

    @Override
    public void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode >= GoogleProvider.REQUEST_AUTHORIZE_GOOGLE_MIN && requestCode < GoogleProvider.REQUEST_AUTHORIZE_GOOGLE_MAX) {
            PluginHandle handle = getBridge().getPlugin("SocialLogin");
            if (handle == null) { Log.i("SocialLogin", "plugin handle null"); return; }
            Plugin plugin = handle.getInstance();
            if (!(plugin instanceof SocialLoginPlugin)) { Log.i("SocialLogin", "bukan SocialLoginPlugin"); return; }
            ((SocialLoginPlugin) plugin).handleGoogleLoginIntent(requestCode, data);
        }
    }

    // Penanda wajib dari plugin SocialLogin
    public void IHaveModifiedTheMainActivityForTheUseWithSocialLoginPlugin() {}
}
