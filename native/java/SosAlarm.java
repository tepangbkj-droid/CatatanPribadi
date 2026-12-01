package id.bukukas.app;

import android.app.NotificationManager;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.service.notification.StatusBarNotification;
import android.content.Intent;

/**
 * Sirine darurat native: MediaPlayer berulang (loop) pada AudioAttributes.USAGE_ALARM sehingga tetap berbunyi walau HP mode senyap/getar
 * (stream ALARM, bukan stream notifikasi), volume alarm dinaikkan ke maksimum, layar dinyalakan lewat PowerManager.WakeLock
 * (FULL_WAKE_LOCK | ACQUIRE_CAUSES_WAKEUP) dan HP bergetar terus. Berhenti lewat stopAll() (tombol Konfirmasi Aman / BukuKasNativeBridge.stopEmergencyAlarm()),
 * pesan FCM SOS_CLEARED, atau otomatis setelah 10 menit.
 */
final class SosAlarm {
    private static final long MAX_MS = 10 * 60_000L;
    private static MediaPlayer player;
    private static PowerManager.WakeLock wake;
    private static boolean active = false;
    private static int prevVol = -1;
    private static String activeId = "";
    private static final Handler H = new Handler(Looper.getMainLooper());
    private static final Runnable AUTO_STOP = new Runnable() { @Override public void run() { if (appCtx != null) stopAll(appCtx); } };
    private static Context appCtx;

    private SosAlarm() {}

    static synchronized boolean isActive() { return active; }
    static synchronized String activeId() { return activeId; }

    @SuppressWarnings("deprecation")
    static synchronized void start(Context c, String id) {
        appCtx = c.getApplicationContext();
        Context app = appCtx;
        activeId = id == null ? "" : id;
        // 1) nyalakan layar
        try {
            PowerManager pm = (PowerManager) app.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                if (wake != null && wake.isHeld()) wake.release();
                wake = pm.newWakeLock(PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP | PowerManager.ON_AFTER_RELEASE, "bukukas:sos");
                wake.acquire(60_000L);
            }
        } catch (Throwable ignored) {}
        // 2) volume stream ALARM ke maksimum (nilai lama disimpan untuk dikembalikan)
        try {
            AudioManager am = (AudioManager) app.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                if (!active) prevVol = am.getStreamVolume(AudioManager.STREAM_ALARM);
                am.setStreamVolume(AudioManager.STREAM_ALARM, am.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0);
            }
        } catch (Throwable ignored) {}
        // 3) sirine berulang pada USAGE_ALARM
        try {
            if (player == null || !player.isPlaying()) {
                releasePlayer();
                Uri uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
                if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
                if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                MediaPlayer mp = new MediaPlayer();
                mp.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
                mp.setDataSource(app, uri);
                mp.setLooping(true);
                mp.setVolume(1f, 1f);
                mp.prepare();
                mp.start();
                player = mp;
            }
        } catch (Throwable t) { releasePlayer(); }
        // 4) getar berulang
        try {
            Vibrator v = (Vibrator) app.getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null) {
                long[] pat = { 0, 800, 400, 800, 400, 1200, 600 };
                if (Build.VERSION.SDK_INT >= 26) v.vibrate(VibrationEffect.createWaveform(pat, 0));
                else v.vibrate(pat, 0);
            }
        } catch (Throwable ignored) {}
        active = true;
        H.removeCallbacks(AUTO_STOP);
        H.postDelayed(AUTO_STOP, MAX_MS);
    }

    private static void releasePlayer() {
        try { if (player != null) { try { player.stop(); } catch (Throwable ignored) {} player.release(); } } catch (Throwable ignored) {}
        player = null;
    }

    /** Matikan sirine, getar, wake lock, layanan foreground, dan semua notifikasi SOS. Aman dipanggil berulang. */
    static synchronized void stopAll(Context c) {
        Context app = c.getApplicationContext();
        H.removeCallbacks(AUTO_STOP);
        releasePlayer();
        try { Vibrator v = (Vibrator) app.getSystemService(Context.VIBRATOR_SERVICE); if (v != null) v.cancel(); } catch (Throwable ignored) {}
        try { if (wake != null && wake.isHeld()) wake.release(); } catch (Throwable ignored) {}
        wake = null;
        try {
            if (active && prevVol >= 0) { AudioManager am = (AudioManager) app.getSystemService(Context.AUDIO_SERVICE); if (am != null) am.setStreamVolume(AudioManager.STREAM_ALARM, prevVol, 0); }
        } catch (Throwable ignored) {}
        prevVol = -1; active = false; activeId = "";
        try { app.stopService(new Intent(app, SosAlarmService.class)); } catch (Throwable ignored) {}
        try {
            NotificationManager nm = (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && Build.VERSION.SDK_INT >= 23) {
                for (StatusBarNotification n : nm.getActiveNotifications()) if (n.getId() == AppMessagingService.NID_SOS || n.getId() == AppMessagingService.NID_SOS_FG) nm.cancel(n.getTag(), n.getId());
            }
        } catch (Throwable ignored) {}
    }
}
