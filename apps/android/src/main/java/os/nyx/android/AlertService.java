package os.nyx.android;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.HttpURLConnection;

/**
 * Keeps one line to the owner's server open, and shows what comes over it. A web view has no push messages, and the ones
 * of Google would need an account there and pass through Google. This way nobody else is in between.
 */
public final class AlertService extends Service {
    enum State { OFF, WAITING, OPEN, SIGNED_OUT, OLD_SERVER }

    /** For the settings screen. */
    static volatile State state = State.OFF;

    private static final String TAG = "NyxAlerts";
    /** Her server gives a sign of life every two minutes. Without one for this long, the line is dead. */
    private static final int SILENCE_MS = 5 * 60_000;
    private static final long CHECK_MS = 15 * 60_000;

    private final Object lock = new Object();
    private Prefs prefs;
    private PowerManager.WakeLock awake;
    private Thread line;
    private HttpURLConnection connection;
    private Network network;
    private volatile long lastLife;
    private volatile boolean isOver;
    private boolean isWoken;

    private final ConnectivityManager.NetworkCallback networks = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network now) {
            boolean isNew;
            synchronized (lock) {
                isNew = !now.equals(network);
                network = now;
            }
            // The old line went with the old network, and nobody would say so.
            if (isNew) startAnew();
        }

        @Override
        public void onLost(Network lost) {
            synchronized (lock) {
                if (lost.equals(network)) network = null;
            }
        }
    };

    /** Start or stop the line, as the owner wants it. Safe to call at any time. */
    static void sync(Context context) {
        Prefs prefs = new Prefs(context);
        Intent service = new Intent(context, AlertService.class);
        if (!prefs.wantsAlerts() || prefs.server().isEmpty()) {
            context.stopService(service);
            return;
        }
        try {
            context.startForegroundService(service);
        } catch (RuntimeException problem) {
            // Android doesn't let the app start by itself now. It goes on when the owner opens it.
            Log.w(TAG, "Not now", problem);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = new Prefs(this);
        Alerts.makeChannels(this);
        awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nyx:alert");
        awake.setReferenceCounted(false);
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm != null) {
            try {
                cm.registerDefaultNetworkCallback(networks);
            } catch (RuntimeException problem) {
                Log.w(TAG, "Could not watch network changes", problem);
            }
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) startForeground(Alerts.LINE_ID, Alerts.line(this, textOf(state)), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(Alerts.LINE_ID, Alerts.line(this, textOf(state)));
        } catch (RuntimeException problem) {
            // Android started it again by itself, and doesn't let it stay without the owner's yes to the background.
            Log.w(TAG, "Not now", problem);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!prefs.wantsAlerts() || prefs.server().isEmpty()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        checkLater();
        stayAwake();
        if (line == null) {
            line = new Thread(this::keepOpen, "nyx-line");
            line.start();
        } else if (state != State.OPEN || SystemClock.elapsedRealtime() - lastLife > SILENCE_MS) {
            startAnew();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        isOver = true;
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm != null) {
            try { cm.unregisterNetworkCallback(networks); } catch (RuntimeException ignored) { }
        }
        AlarmManager alarms = getSystemService(AlarmManager.class);
        if (alarms != null) {
            try { alarms.cancel(check()); } catch (RuntimeException ignored) { }
        }
        startAnew();
        state = State.OFF;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private PendingIntent check() {
        return PendingIntent.getBroadcast(this, 0, new Intent(this, WakeReceiver.class).setAction(WakeReceiver.CHECK), PendingIntent.FLAG_IMMUTABLE);
    }

    /** While the phone sleeps, no clock in the app runs. This one of Android does. */
    private void checkLater() {
        AlarmManager alarms = getSystemService(AlarmManager.class);
        if (alarms == null) return;
        try {
            alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_MS, check());
        } catch (RuntimeException problem) {
            Log.w(TAG, "Could not schedule wake check", problem);
        }
    }

    /** Long enough for a new line, also over a slow network. The phone could fall asleep in the middle of it. */
    private void stayAwake() {
        awake.acquire(40_000);
    }

    /** Leave the line or the pause that the thread is in. */
    private void startAnew() {
        HttpURLConnection old;
        synchronized (lock) {
            old = connection;
            connection = null;
            isWoken = true;
            lock.notifyAll();
        }
        // Closing it may wait for the network, which this thread must not.
        if (old != null) new Thread(old::disconnect).start();
    }

    private void keepOpen() {
        long pause = 5_000;
        while (!isOver) {
            synchronized (lock) {
                isWoken = false;
            }
            stayAwake();
            long began = SystemClock.elapsedRealtime();
            State next = State.WAITING;
            try {
                next = readLine();
            } catch (IOException | RuntimeException problem) {
                Log.i(TAG, "The line ended: " + problem);
            }
            if (isOver) break;
            show(next);
            // A line that held for a while was a good one.
            if (SystemClock.elapsedRealtime() - began > 60_000) pause = 5_000;
            // A clock in the app stands still while the phone sleeps. A long pause ends with Android's own clock.
            if (next == State.WAITING && pause <= 20_000) stayAwake();
            else if (awake.isHeld()) awake.release();
            synchronized (lock) {
                try {
                    // Signed out or too old: only the owner can change that, and opening the app looks again.
                    if (!isWoken) lock.wait(next == State.WAITING ? pause : CHECK_MS);
                } catch (InterruptedException problem) {
                    return;
                }
                if (isWoken) pause = 5_000;
                else pause = Math.min(pause * 2, 5 * 60_000);
            }
        }
    }

    private State readLine() throws IOException {
        String server = prefs.server();
        String cookie = Server.signIn(server);
        if (cookie == null) return State.SIGNED_OUT;
        HttpURLConnection mine = Server.open(server, "/api/push/stream", cookie);
        synchronized (lock) {
            if (isWoken) return State.WAITING;
            connection = mine;
        }
        try {
            mine.setReadTimeout(SILENCE_MS);
            mine.setRequestProperty("Accept", "text/event-stream");
            if (prefs.lastAlert() >= 0) mine.setRequestProperty("Last-Event-ID", String.valueOf(prefs.lastAlert()));
            int status = mine.getResponseCode();
            if (status == 401) return State.SIGNED_OUT;
            if (status == 404) return State.OLD_SERVER;
            if (status != 200 || !String.valueOf(mine.getContentType()).startsWith("text/event-stream")) throw new IOException("HTTP " + status);
            EventReader events = new EventReader(mine.getInputStream(), () -> {
                lastLife = SystemClock.elapsedRealtime();
                // Long enough to show what may come with it. It ends by itself.
                awake.acquire(5_000);
            });
            for (EventReader.Event event = events.next(); event != null && !isOver; event = events.next()) {
                if (!server.equals(prefs.server()) || !cookie.equals(Server.signIn(server))) return State.WAITING;
                take(event);
            }
            return State.WAITING;
        } finally {
            synchronized (lock) {
                if (connection == mine) connection = null;
            }
            mine.disconnect();
        }
    }

    private void take(EventReader.Event event) {
        try {
            JSONObject about = new JSONObject(event.data);
            switch (event.name) {
                case "ready" -> show(State.OPEN);
                // With her on the screen, the owner sees it there.
                case "alert" -> { if (!MainActivity.isInFront) Alerts.show(this, about); }
                case "gone" -> Alerts.withdraw(this, about.optString("tag"));
                default -> { }
            }
        } catch (JSONException problem) {
            Log.w(TAG, "An alert that nobody can read");
        }
        if (event.id > prefs.lastAlert()) prefs.setLastAlert(event.id);
    }

    private static int textOf(State state) {
        return switch (state) {
            case OPEN -> R.string.line_open;
            case SIGNED_OUT -> R.string.line_signed_out;
            case OLD_SERVER -> R.string.line_old_server;
            default -> R.string.line_waiting;
        };
    }

    private void show(State next) {
        if (state == next || isOver) return;
        state = next;
        // The owner may have removed a lost phone. What it shows could be private.
        if (next == State.SIGNED_OUT) Alerts.clear(this);
        android.app.NotificationManager mgr = Alerts.manager(this);
        if (mgr != null) {
            try {
                mgr.notify(Alerts.LINE_ID, Alerts.line(this, textOf(next)));
            } catch (SecurityException ignored) {
                // Notification permission revoked while service is running.
            }
        }
    }
}
