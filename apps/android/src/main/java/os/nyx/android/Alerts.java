package os.nyx.android;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.service.notification.StatusBarNotification;

import org.json.JSONObject;

/** What Nyx shows on the phone while the app is closed. */
final class Alerts {
    static final String LINE = "line";
    private static final String QUESTIONS = "questions";
    private static final String MESSAGES = "messages";
    /** The standing notice of the line. Every other alert has a tag and the number after it. */
    static final int LINE_ID = 1;
    private static final int ALERT_ID = 2;
    static final int SCREEN_ID = 3;

    private Alerts() {}

    static NotificationManager manager(Context context) {
        return context.getSystemService(NotificationManager.class);
    }

    static void makeChannels(Context context) {
        NotificationManager mgr = manager(context);
        if (mgr == null) return;
        NotificationChannel line = new NotificationChannel(LINE, context.getString(R.string.channel_line), NotificationManager.IMPORTANCE_LOW);
        line.setDescription(context.getString(R.string.channel_line_about));
        line.setShowBadge(false);
        line.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
        NotificationChannel questions = new NotificationChannel(QUESTIONS, context.getString(R.string.channel_questions), NotificationManager.IMPORTANCE_HIGH);
        questions.setDescription(context.getString(R.string.channel_questions_about));
        NotificationChannel messages = new NotificationChannel(MESSAGES, context.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_DEFAULT);
        messages.setDescription(context.getString(R.string.channel_messages_about));
        for (NotificationChannel channel : new NotificationChannel[] {line, questions, messages}) mgr.createNotificationChannel(channel);
    }

    static boolean mayShow(Context context) {
        NotificationManager mgr = manager(context);
        return mgr != null && mgr.areNotificationsEnabled();
    }

    static boolean mayRunInBackground(Context context) {
        PowerManager power = context.getSystemService(PowerManager.class);
        return power != null && power.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    /** Ask for the two things that alerts need. The answer to the first leads to the second. */
    static void askAndroid(Activity activity) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && activity.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(new String[] {android.Manifest.permission.POST_NOTIFICATIONS}, MainActivity.ASK_ALERTS);
            return;
        }
        askForBackground(activity);
        AlertService.sync(activity);
    }

    /** Without this, Android cuts the line while the phone sleeps, and a question waits until the owner wakes it. */
    @SuppressLint("BatteryLife")
    static void askForBackground(Activity activity) {
        if (mayRunInBackground(activity)) return;
        try {
            activity.startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + activity.getPackageName())));
        } catch (ActivityNotFoundException | SecurityException problem) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + activity.getPackageName())));
            } catch (ActivityNotFoundException | SecurityException ignored) {
                android.widget.Toast.makeText(activity, R.string.no_app, android.widget.Toast.LENGTH_LONG).show();
            }
        }
    }

    static Notification line(Context context, int text) {
        PendingIntent open = PendingIntent.getActivity(context, 0, new Intent(context, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(context, LINE)
            .setSmallIcon(R.drawable.alert)
            .setContentTitle(context.getString(text))
            .setContentIntent(open)
            .setOngoing(true)
            // Alone. Together with an alert, a tap would open the app and not what the alert is about.
            .setGroup(LINE)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build();
    }

    /** Never expose a task, a decision, or a server-supplied link on the lock screen, even with older servers. */
    static void show(Context context, JSONObject alert) {
        NotificationManager mgr = manager(context);
        if (mgr == null) return;
        String tag = alert.optString("tag", "nyx");
        String id = NotificationSession.id(tag);
        boolean question = tag.startsWith("approval-");
        String path = NotificationSession.path(tag, alert.optString("url"));
        int label = question ? R.string.question_hidden : "nyx-test".equals(tag) ? R.string.test_received : R.string.message_hidden;
        Intent open = new Intent(context, MainActivity.class).setData(Uri.fromParts("nyx", id, null)).putExtra(MainActivity.OPEN, path);
        Notification shown = new Notification.Builder(context, question ? QUESTIONS : MESSAGES)
            .setSmallIcon(R.drawable.alert)
            .setColor(context.getColor(R.color.gold))
            .setContentTitle(context.getString(label))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setLocalOnly(true)
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
            .build();
        try {
            mgr.notify(id, ALERT_ID, shown);
        } catch (SecurityException ignored) {
            // Notification permission was revoked before the alert fired.
        }
    }

    static void withdraw(Context context, String tag) {
        NotificationManager mgr = manager(context);
        if (mgr != null) mgr.cancel(NotificationSession.id(tag), ALERT_ID);
    }

    /** With the app open, everything stands there. */
    static void clear(Context context) {
        NotificationManager mgr = manager(context);
        if (mgr == null) return;
        try {
            for (StatusBarNotification shown : mgr.getActiveNotifications()) {
                if (shown.getId() == ALERT_ID) mgr.cancel(shown.getTag(), ALERT_ID);
            }
        } catch (RuntimeException ignored) {
            // Some OEMs throw on getActiveNotifications() while locked or during teardown.
        }
    }
}
