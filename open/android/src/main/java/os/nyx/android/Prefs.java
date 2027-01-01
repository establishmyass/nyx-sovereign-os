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
        String next = origin == null ? "" : origin;
        SharedPreferences.Editor edit = sp.edit().putString("server", next);
        // The stream position belongs to one server.
        if (!next.equals(server())) edit.remove("stream_boot").remove("stream_seq");
        edit.apply();
    }

    StreamPosition streamPosition() {
        return new StreamPosition(sp.getString("stream_boot", ""), sp.getLong("stream_seq", 0));
    }

    void saveStreamPosition(StreamPosition pos) {
        sp.edit().putString("stream_boot", pos.boot()).putLong("stream_seq", pos.seq()).apply();
    }

    boolean alertsEnabled() {
        return sp.getBoolean("alerts", false);
    }

    void setAlertsEnabled(boolean on) {
        sp.edit().putBoolean("alerts", on).apply();
    }
}
