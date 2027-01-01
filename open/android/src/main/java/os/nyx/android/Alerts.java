package os.nyx.android;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;

final class Alerts {
    static final int LINE_ID = 1001;
    private static final String CH_LINE = "nyx_line";
    private static final String CH_ALERTS = "nyx_alerts";
    private static int seq = 2000;

    private Alerts() {}

    static NotificationManager manager(Context ctx) {
        return (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
    }

    static void ensureChannels(Context ctx) {
        NotificationManager nm = manager(ctx);
        if (nm == null) return;
        NotificationChannel line = new NotificationChannel(
                CH_LINE, ctx.getString(R.string.channel_line), NotificationManager.IMPORTANCE_MIN);
        line.setShowBadge(false);
        nm.createNotificationChannel(line);

        NotificationChannel alerts = new NotificationChannel(
                CH_ALERTS, ctx.getString(R.string.channel_alerts), NotificationManager.IMPORTANCE_HIGH);
        alerts.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        nm.createNotificationChannel(alerts);
    }

    static Notification lineNotice(Context ctx, int textRes) {
        ensureChannels(ctx);
        Intent intent = new Intent(ctx, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(ctx, 0, intent, PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(ctx, CH_LINE)
                .setSmallIcon(R.drawable.ic_sigil)
                .setContentTitle(ctx.getString(R.string.app_name))
                .setContentText(ctx.getString(textRes))
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
    }

    static void push(Context ctx, String title, String body) {
        ensureChannels(ctx);
        NotificationManager nm = manager(ctx);
        if (nm == null) return;
        Intent intent = new Intent(ctx, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(ctx, 1, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(ctx, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_sigil)
                .setContentTitle(title)
                .setContentText(body)
                .setContentIntent(pi)
                .setAutoCancel(true)
                .build();
        try {
            nm.notify(++seq, n);
        } catch (SecurityException ignored) {
            // POST_NOTIFICATIONS not granted
        }
    }

    static void clearAlerts(Context ctx) {
        NotificationManager nm = manager(ctx);
        if (nm != null) nm.cancelAll();
    }
}
