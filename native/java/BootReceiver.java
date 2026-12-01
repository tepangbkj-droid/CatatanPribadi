package id.bukukas.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;

/** Menyalakan lagi layanan lokasi setelah HP restart, setelah app di-update, dan saat dibangunkan alarm pengawas (hanya bila belum dijeda/keluar). */
public class BootReceiver extends BroadcastReceiver {
    static final String ACTION_WATCHDOG = "id.bukukas.app.WATCHDOG";

    @Override
    public void onReceive(Context c, Intent i) {
        String a = i == null ? null : i.getAction();
        if (a == null) return;
        boolean wake = Intent.ACTION_BOOT_COMPLETED.equals(a) || "android.intent.action.LOCKED_BOOT_COMPLETED".equals(a)
            || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a) || "android.intent.action.QUICKBOOT_POWERON".equals(a)
            || "com.htc.intent.action.QUICKBOOT_POWERON".equals(a) || ACTION_WATCHDOG.equals(a);
        if (!wake || !FamilyLocationService.canRun(c)) return;
        try {
            Intent s = new Intent(c, FamilyLocationService.class);
            if (ACTION_WATCHDOG.equals(a)) s.setAction(FamilyLocationService.ACTION_HEARTBEAT);
            ContextCompat.startForegroundService(c, s);
        } catch (Exception ignored) {
            FamilyLocationService.scheduleWatchdog(c, 30_000);   // dilarang start sekarang -> coba lagi 30 dtk
        }
    }
}
