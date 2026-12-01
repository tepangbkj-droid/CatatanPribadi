package id.bukukas.app;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Deteksi merek HP (Build.MANUFACTURER) + pintasan ke pengaturan penghemat baterai / autostart khusus merek. */
final class OemHelper {
    private OemHelper() {}

    static String brand() {
        String m = (Build.MANUFACTURER + " " + Build.BRAND).toLowerCase(Locale.ROOT);
        if (m.contains("xiaomi") || m.contains("redmi") || m.contains("poco")) return "xiaomi";
        if (m.contains("samsung")) return "samsung";
        if (m.contains("oppo") || m.contains("realme") || m.contains("oneplus")) return "oppo";
        if (m.contains("vivo") || m.contains("iqoo")) return "vivo";
        if (m.contains("infinix") || m.contains("tecno") || m.contains("itel") || m.contains("transsion")) return "transsion";
        if (m.contains("huawei") || m.contains("honor")) return "huawei";
        return "other";
    }

    static String label(String b) {
        switch (b) {
            case "xiaomi": return "Xiaomi/Redmi/POCO: izinkan Autostart + Hemat baterai → Tanpa batasan";
            case "samsung": return "Samsung: Baterai → Batas penggunaan di latar belakang → keluarkan dari 'Aplikasi tidur', tambahkan ke 'Tidak pernah tidur'";
            case "oppo": return "OPPO/Realme/OnePlus: izinkan Auto-launch + Penggunaan baterai → Izinkan aktivitas latar belakang";
            case "vivo": return "Vivo/iQOO: izinkan Autostart + Konsumsi daya latar belakang → Izinkan";
            case "transsion": return "Infinix/Tecno/itel: Phone Master → Autostart & kunci aplikasi di Recent Apps";
            case "huawei": return "Huawei/Honor: Luncurkan aplikasi → kelola manual (Autostart, Aktivitas sekunder, Berjalan di latar belakang)";
            default: return "Matikan Penghemat Baterai untuk Buku Kas dan izinkan lokasi 'Sepanjang waktu'";
        }
    }

    private static Intent cn(String pkg, String cls) { return new Intent().setComponent(new ComponentName(pkg, cls)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); }

    static List<Intent> candidates(Context c, String b) {
        List<Intent> l = new ArrayList<>();
        switch (b) {
            case "xiaomi":
                l.add(cn("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"));
                l.add(cn("com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity").putExtra("package_name", c.getPackageName()).putExtra("package_label", "Buku Kas"));
                break;
            case "samsung":
                l.add(cn("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"));
                l.add(cn("com.samsung.android.sm_cn", "com.samsung.android.sm.ui.battery.BatteryActivity"));
                l.add(cn("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.usage.CheckableAppListActivity"));
                break;
            case "oppo":
                l.add(cn("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"));
                l.add(cn("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"));
                l.add(cn("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"));
                l.add(cn("com.coloros.oppoguardelf", "com.coloros.powermanager.fuelgaue.PowerUsageModelActivity"));
                break;
            case "vivo":
                l.add(cn("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"));
                l.add(cn("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"));
                l.add(cn("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"));
                l.add(cn("com.vivo.abe", "com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity"));
                break;
            case "transsion": {
                Intent li = c.getPackageManager().getLaunchIntentForPackage("com.transsion.phonemaster");
                if (li != null) l.add(li.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                l.add(cn("com.transsion.phonemaster", "com.cyin.himgr.autostart.AutoStartActivity"));
                break;
            }
            case "huawei":
                l.add(cn("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"));
                l.add(cn("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"));
                break;
            default: break;
        }
        // cadangan universal
        if (Build.VERSION.SDK_INT >= 23) l.add(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + c.getPackageName())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        l.add(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + c.getPackageName())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        return l;
    }

    /** Membuka halaman pertama yang ada di HP ini. Mengembalikan true bila ada yang terbuka. */
    static boolean open(Context c) {
        for (Intent i : candidates(c, brand())) {
            try {
                c.startActivity(i);
                return true;
            } catch (Exception ignored) {}
        }
        return false;
    }
}
