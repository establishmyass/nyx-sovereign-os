package os.nyx.android;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONObject;

import java.io.IOException;
import java.net.HttpURLConnection;

/** Private zero-FCM direct SSE listener for Sentinel PQ approvals and Cairn/Coding updates. */
public final class AlertService extends Service {
    private volatile boolean stopped;
    private Thread worker;
    private volatile HttpURLConnection activeConn;

    static void sync(Context ctx) {
        Prefs prefs = new Prefs(ctx);
        if (prefs.alertsEnabled() && !prefs.server().isEmpty()) {
            Intent i = new Intent(ctx, AlertService.class);
            ctx.startForegroundService(i);
        } else {
            ctx.stopService(new Intent(ctx, AlertService.class));
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(Alerts.LINE_ID, Alerts.lineNotice(this, R.string.line_waiting),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(Alerts.LINE_ID, Alerts.lineNotice(this, R.string.line_waiting));
        }
        if (worker == null || !worker.isAlive()) {
            stopped = false;
            worker = new Thread(this::loop, "nyx-sse");
            worker.start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopped = true;
        HttpURLConnection c = activeConn;
        if (c != null) c.disconnect();
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void loop() {
        Prefs prefs = new Prefs(this);
        long backoff = 2000;
        while (!stopped) {
            String server = prefs.server();
            String cookie = Server.sessionCookie(server);
            if (server.isEmpty() || cookie == null) {
                updateLine(R.string.line_signed_out);
                sleepQuiet(15_000);
                continue;
            }
            HttpURLConnection conn = null;
            try {
                conn = Server.open(server, "/api/v1/events", cookie);
                conn.setReadTimeout(65_000);
                conn.setRequestProperty("Accept", "text/event-stream");
                activeConn = conn;
                int code = conn.getResponseCode();
                if (code == 401 || code == 403) {
                    Alerts.clearAlerts(this);
                    updateLine(R.string.line_signed_out);
                    sleepQuiet(20_000);
                    continue;
                }
                if (code != 200) throw new IOException("HTTP " + code);
                backoff = 2000;
                updateLine(R.string.line_open);

                EventReader reader = new EventReader(conn.getInputStream());
                for (EventReader.Event ev = reader.next(); !stopped && ev != null; ev = reader.next()) {
                    handleEvent(ev);
                }
            } catch (Exception ignored) {
                if (!stopped) updateLine(R.string.line_waiting);
            } finally {
                activeConn = null;
                if (conn != null) conn.disconnect();
            }
            if (!stopped) {
                sleepQuiet(backoff);
                backoff = Math.min(backoff * 2, 30_000);
            }
        }
    }

    private void handleEvent(EventReader.Event ev) {
        if (MainActivity.isInFront) return;
        try {
            JSONObject obj = new JSONObject(ev.data);
            if ("approval".equals(ev.name) || "sentinel-approval".equals(ev.name)) {
                String tool = obj.optString("toolName", obj.optString("tool", "action"));
                Alerts.push(this, getString(R.string.alert_approval_title), tool);
            } else if ("cairn-project".equals(ev.name) && "completed".equals(obj.optString("status"))) {
                Alerts.push(this, getString(R.string.alert_cairn_title), obj.optString("title", "Cairn"));
            } else if ("coding-job".equals(ev.name) && "verified".equals(obj.optString("status"))) {
                Alerts.push(this, getString(R.string.alert_coding_title), obj.optString("title", "Patch verified"));
            }
        } catch (Exception ignored) {
            // ignore malformed frame
        }
    }

    private void updateLine(int textRes) {
        android.app.NotificationManager nm = Alerts.manager(this);
        if (nm == null) return;
        try {
            nm.notify(Alerts.LINE_ID, Alerts.lineNotice(this, textRes));
        } catch (SecurityException ignored) {
            // notification permission revoked
        }
    }

    private static void sleepQuiet(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }
}
