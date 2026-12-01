package id.bukukas.app;

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import java.util.HashMap;
import java.util.Map;

/**
 * Layanan foreground (tipe mediaPlayback) yang menjaga sirine SOS tetap hidup setelah onMessageReceived (FCM) selesai, walau aplikasi
 * di-swipe / layar mati. Notifikasinya memakai Full-Screen Intent ke MainActivity (/?sos=1). ACTION_STOP mematikan sirine.
 */
public class SosAlarmService extends Service {
    static final String ACTION_START = "id.bukukas.app.SOS_START";
    static final String ACTION_STOP = "id.bukukas.app.SOS_STOP";

    @Override public IBinder onBind(Intent i) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            SosAlarm.stopAll(this);
            try { stopForeground(true); } catch (Throwable ignored) {}
            stopSelf();
            return START_NOT_STICKY;
        }
        Map<String, String> d = new HashMap<>();
        if (intent != null && intent.getExtras() != null) {
            for (String k : intent.getExtras().keySet()) {
                if (k.startsWith("d_")) { Object v = intent.getExtras().get(k); d.put(k.substring(2), v == null ? "" : String.valueOf(v)); }
            }
        }
        try {
            AppMessagingService.createChannels(this);
            Notification n = AppMessagingService.buildSosNotification(this, d, AppMessagingService.CH_SOS_FG, true);
            if (Build.VERSION.SDK_INT >= 29) startForeground(AppMessagingService.NID_SOS_FG, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            else startForeground(AppMessagingService.NID_SOS_FG, n);
        } catch (Throwable t) { /* tetap bunyikan sirine walau notifikasi gagal */ }
        String id = d.get("alarmId") != null ? d.get("alarmId") : d.get("id");
        SosAlarm.start(this, id);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
    }
}
