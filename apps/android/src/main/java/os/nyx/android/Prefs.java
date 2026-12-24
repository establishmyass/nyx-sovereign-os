package os.nyx.android;

import android.content.Context;
import android.content.SharedPreferences;

/** What the app itself remembers. The sign-in is in the web view's cookies, and everything else is on her server. */
final class Prefs {
    private final SharedPreferences store;

    Prefs(Context context) {
        store = context.getSharedPreferences("nyx", Context.MODE_PRIVATE);
    }

    /** The address of the owner's server, or an empty text. */
    String server() {
        return store.getString("server", "");
    }

    void setServer(String server) {
        store.edit().putString("server", server).apply();
    }

    boolean wantsAlerts() {
        return store.getBoolean("alerts", false);
    }

    boolean wasAskedAboutAlerts() {
        return store.contains("alerts");
    }

    void setWantsAlerts(boolean wants) {
        store.edit().putBoolean("alerts", wants).apply();
    }

    /** The number of the last alert that came, or -1. */
    long lastAlert() {
        return store.getLong("lastAlert", -1);
    }

    void setLastAlert(long id) {
        store.edit().putLong("lastAlert", id).apply();
    }

    void clear() {
        store.edit().clear().apply();
    }
}
