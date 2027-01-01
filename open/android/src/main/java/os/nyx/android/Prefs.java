package os.nyx.android;

import android.content.Context;
import android.content.SharedPreferences;

final class Prefs {
    private static final String FILE = "nyx_shell_prefs";
    private final SharedPreferences sp;

    Prefs(Context ctx) {
        sp = ctx.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    String server() {
        return sp.getString("server", "");
    }

    void setServer(String origin) {
        sp.edit().putString("server", origin == null ? "" : origin).apply();
    }

    boolean alertsEnabled() {
        return sp.getBoolean("alerts", false);
    }

    void setAlertsEnabled(boolean on) {
        sp.edit().putBoolean("alerts", on).apply();
    }
}
