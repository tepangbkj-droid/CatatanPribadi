package id.bukukas.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;
import com.google.android.gms.location.LocationResult;

/**
 * Tujuan PendingIntent Fused Location Provider. Google Play Services membangunkan receiver ini walau app di-swipe dari Recent Apps;
 * hasil lokasi diteruskan ke FamilyLocationService (dihidupkan lagi bila perlu).
 */
public class LocationReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        if (i == null || !FamilyLocationService.canRun(c) || !LocationResult.hasResult(i)) return;
        try {
            Intent s = new Intent(c, FamilyLocationService.class).setAction(FamilyLocationService.ACTION_FUSED);
            if (i.getExtras() != null) s.putExtras(i.getExtras());
            ContextCompat.startForegroundService(c, s);
        } catch (Exception e) {
            FamilyLocationService.scheduleWatchdog(c, 3_000);
        }
    }
}
