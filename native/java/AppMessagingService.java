package id.bukukas.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.HashMap;
import java.util.Map;

/**
 * Menangani FCM data-only saat app mati/di-swipe (turunan FirebaseMessagingService; pesan & token diteruskan ke plugin push lewat refleksi
 * agar event ke JS tetap jalan tanpa bergantung pada kelas internal plugin):
 *   type=ping                -> bangunkan FamilyLocationService dan kirim lokasi segar ("Minta update")
 *   type=SOS_EMERGENCY / sos -> nyalakan layar (WakeLock), sirine USAGE_ALARM berulang (SosAlarmService), notifikasi PRIORITY_MAX + Full-Screen Intent
 *                               yang membuka MainActivity ke /?sos=1 walau layar terkunci
 *   type=SOS_CLEARED         -> "Konfirmasi Aman" dari anggota lain / Telegram: matikan sirine di HP ini
 * Semua pesan (kecuali ping) tetap diteruskan ke plugin push.
 */
public class AppMessagingService extends FirebaseMessagingService {
    static final String CH_SOS = "sos_alarm";            // dengan suara alarm (cadangan bila layanan foreground tidak bisa dimulai)
    static final String CH_SOS_FG = "sos_alarm_fg";      // tanpa suara: suara dipegang MediaPlayer (USAGE_ALARM) di SosAlarmService
    static final String CH_FAMILY = "family_alerts";
    static final int NID_SOS = 4490, NID_SOS_FG = 4491;

    static void createChannels(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm.getNotificationChannel(CH_SOS) == null) {
            NotificationChannel ch = new NotificationChannel(CH_SOS, "SOS Darurat (alarm)", NotificationManager.IMPORTANCE_HIGH);
            Uri alarm = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            ch.setSound(alarm, new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            ch.enableVibration(true); ch.setVibrationPattern(new long[]{ 0, 800, 400, 800, 400, 800 });
            ch.setBypassDnd(true); ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC); ch.enableLights(true);
            nm.createNotificationChannel(ch);
        }
        if (nm.getNotificationChannel(CH_SOS_FG) == null) {
            NotificationChannel ch = new NotificationChannel(CH_SOS_FG, "SOS Darurat (layar penuh)", NotificationManager.IMPORTANCE_HIGH);
            ch.setSound(null, null); ch.enableVibration(false);
            ch.setBypassDnd(true); ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC); ch.enableLights(true);
            nm.createNotificationChannel(ch);
        }
        if (nm.getNotificationChannel(CH_FAMILY) == null) {
            NotificationChannel ch = new NotificationChannel(CH_FAMILY, "Kabar keluarga", NotificationManager.IMPORTANCE_HIGH);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(ch);
        }
    }

    @Override
    public void onMessageReceived(RemoteMessage m) {
        Map<String, String> d = m.getData();
        String type = d == null ? null : d.get("type");
        if ("ping".equals(type)) {
            if (FamilyLocationService.canRun(this)) {
                try { ContextCompat.startForegroundService(this, new Intent(this, FamilyLocationService.class).setAction(FamilyLocationService.ACTION_PING)); }
                catch (Exception e) { FamilyLocationService.scheduleWatchdog(this, 1_000); }
            }
            return;
        }
        if ("SOS_EMERGENCY".equals(type) || "SOS_SIREN".equals(type) || "sos".equals(type)) {
            // v4.2.6: pengirim SOS HP tidak boleh menerima alarm atas aksinya sendiri (senderUid == uid yang login di perangkat ini): abaikan seluruh payload (juga tidak diteruskan ke plugin/JS).
            if (SosAlarm.isOwnSos(this, d)) return;
            fireSos(this, d);
        } else if ("SOS_CLEARED".equals(type)) {
            long at = 0; try { at = Long.parseLong(d.get("ackedAt") == null ? "0" : d.get("ackedAt")); } catch (Exception ignored) {}
            SosAlarm.markAcked(this, d.get("alarmId"), at);
            SosAlarm.stopAll(this);
        }
        forwardToPlugin("sendRemoteMessage", RemoteMessage.class, m);
    }

    @Override
    public void onNewToken(String token) {
        super.onNewToken(token);
        forwardToPlugin("onNewToken", String.class, token);
    }

    /** Teruskan ke PushNotificationsPlugin (static) bila ada; gagal = diabaikan (tidak membuat service crash). */
    private static void forwardToPlugin(String method, Class<?> argType, Object arg) {
        try {
            Class<?> c = Class.forName("com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin");
            c.getMethod(method, argType).invoke(null, arg);
        } catch (Throwable ignored) {}
    }

    static String sosTitle(Map<String, String> d) {
        String name = d.get("name") == null || d.get("name").isEmpty() ? "Anggota" : d.get("name");
        return d.get("title") != null && !d.get("title").isEmpty() ? d.get("title") : "🆘 SOS dari " + name + "!";
    }

    static String sosBody(Map<String, String> d) {
        String name = d.get("name") == null || d.get("name").isEmpty() ? "Anggota" : d.get("name");
        boolean hp = "HP_KELUARGA".equals(d.get("source")) || "family_hp".equals(d.get("sourceType"));
        String src = hp ? "HP " + name : "Motor GS10G";
        return d.get("body") != null && !d.get("body").isEmpty() ? d.get("body") : "Sumber: " + src + ". Ketuk untuk melihat lokasi dan membantu.";
    }

    /** Notifikasi PRIORITY_MAX + setFullScreenIntent yang membuka MainActivity (/?sos=1). silent=true: suara dipegang SosAlarm (MediaPlayer). */
    static Notification buildSosNotification(Context me, Map<String, String> d, String channel, boolean silent) {
        String id = d.get("alarmId") != null ? d.get("alarmId") : (d.get("id") == null ? "" : d.get("id"));
        String title = sosTitle(d), body = sosBody(d);
        Intent open = new Intent(me, MainActivity.class).putExtra("sos", "1").putExtra("alarmId", id)
            .putExtra("lat", d.get("lat") == null ? "" : d.get("lat")).putExtra("lng", d.get("lng") == null ? "" : d.get("lng")).putExtra("source", d.get("source") == null ? "" : d.get("source"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int imm = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0;
        PendingIntent pi = PendingIntent.getActivity(me, 91, open, imm | PendingIntent.FLAG_UPDATE_CURRENT);
        Intent ack = new Intent(me, MainActivity.class).putExtra("sos", "1").putExtra("ack", "1").putExtra("alarmId", id)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent ackPi = PendingIntent.getActivity(me, 92, ack, imm | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stopPi = PendingIntent.getService(me, 93, new Intent(me, SosAlarmService.class).setAction(SosAlarmService.ACTION_STOP), imm | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder b = new NotificationCompat.Builder(me, channel).setSmallIcon(me.getApplicationInfo().icon)
            .setContentTitle(title).setContentText(body).setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_MAX).setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC).setAutoCancel(false).setOngoing(silent)
            .setContentIntent(pi).setFullScreenIntent(pi, true)
            .addAction(0, "✅ Konfirmasi Aman", ackPi).addAction(0, "🔕 Matikan sirine", stopPi);
        if (!silent) {
            b.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), android.media.AudioManager.STREAM_ALARM).setVibrate(new long[]{ 0, 800, 400, 800 });
        }
        return b.build();
    }

    /** Dipakai FCM (app mati) DAN jembatan JS (AndroidBridge.triggerEmergencyAlarm): layar menyala, sirine alarm berulang, notifikasi Full-Screen Intent. */
    static void fireSos(Context ctx, Map<String, String> d) {
        try {
            final Context me = ctx.getApplicationContext();
            createChannels(me);
            if (d == null) d = new HashMap<>();
            String id = d.get("alarmId") != null ? d.get("alarmId") : (d.get("id") == null ? "" : d.get("id"));
            // v4.2.6: lapis kedua (jalur FCM, polling active_sos, dan jembatan JS semuanya lewat sini): jangan bunyikan SOS milik sendiri atau yang sudah di-ack.
            if (SosAlarm.isOwnSos(me, d)) return;
            long alarmMs = 0; try { alarmMs = Long.parseLong(d.get("alarmMs") != null ? d.get("alarmMs") : (d.get("at") == null ? "0" : d.get("at"))); } catch (Exception ignored) {}
            if (SosAlarm.wasAcked(me, id, alarmMs)) return;
            try { if (!id.isEmpty()) Store.prefs(me).edit().putString("lastSosId", id).apply(); } catch (Throwable ignored) {}   // cegah FamilyLocationService.sosWatch membunyikan ulang
            boolean started = false;
            try {                                                   // 1) layanan foreground: sirine tetap hidup setelah onMessageReceived selesai
                Intent svc = new Intent(me, SosAlarmService.class).setAction(SosAlarmService.ACTION_START);
                for (Map.Entry<String, String> e : d.entrySet()) svc.putExtra("d_" + e.getKey(), e.getValue());
                ContextCompat.startForegroundService(me, svc);
                started = true;
            } catch (Throwable ignored) {}
            if (!started) {                                         // 2) cadangan: notifikasi insisten + sirine langsung
                Notification n = buildSosNotification(me, d, CH_SOS, false);
                n.flags |= Notification.FLAG_INSISTENT;             // bunyi terus sampai dibuka/digeser
                String tag = d.get("tag") == null ? "sos" : d.get("tag");
                ((NotificationManager) me.getSystemService(Context.NOTIFICATION_SERVICE)).notify(tag, NID_SOS, n);
                SosAlarm.start(me, id);
            }
        } catch (Throwable ignored) {}
    }
}
