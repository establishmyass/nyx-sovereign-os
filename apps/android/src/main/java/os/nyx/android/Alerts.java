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
import android.graphics.drawable.Icon;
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

    private Alerts() {}

    static NotificationManager manager(Context context) {
        return context.getSystemService(NotificationManager.class);
    }

    static void makeChannels(Context context) {
        NotificationChannel line = new NotificationChannel(LINE, context.getString(R.string.channel_line), NotificationManager.IMPORTANCE_LOW);
        line.setDescription(context.getString(R.string.channel_line_about));
        line.setShowBadge(false);
        line.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
        NotificationChannel questions = new NotificationChannel(QUESTIONS, context.getString(R.string.channel_questions), NotificationManager.IMPORTANCE_HIGH);
        questions.setDescription(context.getString(R.string.channel_questions_about));
        NotificationChannel messages = new NotificationChannel(MESSAGES, context.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_DEFAULT);
        messages.setDescription(context.getString(R.string.channel_messages_about));
        for (NotificationChannel channel : new NotificationChannel[] {line, questions, messages}) manager(context).createNotificationChannel(channel);
    }

    static boolean mayShow(Context context) {
        return manager(context).areNotificationsEnabled();
    }

    static boolean mayRunInBackground(Context context) {
        return context.getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(context.getPackageName());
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
        } catch (ActivityNotFoundException problem) {
            activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + activity.getPackageName())));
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

    /** Show what her server sent: a title, a text, the page it leads to, and for a short question the two answers. */
    static void show(Context context, JSONObject alert) {
        String tag = alert.optString("tag", "nyx");
        String code = alert.optString("approvalCode");
        boolean isQuestion = tag.startsWith("approval-");
        String title = alert.optString("title", "Nyx");
        String body = alert.optString("body");
        Notification.Builder shown = builder(context, isQuestion ? QUESTIONS : MESSAGES, tag, title, body, Address.path(alert.optString("url")))
            // What a locked phone shows when the owner hides private content there.
            .setPublicVersion(new Notification.Builder(context, isQuestion ? QUESTIONS : MESSAGES)
                .setSmallIcon(R.drawable.alert)
                .setContentTitle(context.getString(isQuestion ? R.string.question_hidden : R.string.message_hidden))
                .build());
        if (code.matches("[A-Za-z0-9-]{1,40}")) {
            Notification.Action.Builder approve = new Notification.Action.Builder(Icon.createWithResource(context, R.drawable.alert), context.getString(R.string.approve), answer(context, tag, code, "approve"));
            // Whoever finds the phone may not say yes for the owner.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) approve.setAuthenticationRequired(true);
            shown.addAction(approve.build());
            shown.addAction(new Notification.Action.Builder(Icon.createWithResource(context, R.drawable.alert), context.getString(R.string.deny), answer(context, tag, code, "deny")).build());
        }
        manager(context).notify(tag, ALERT_ID, shown.build());
    }

    /** Something about an answer that didn't arrive, in the place of its question. */
    static void showProblem(Context context, String tag, int title, int body) {
        manager(context).notify(tag, ALERT_ID, builder(context, MESSAGES, tag, context.getString(title), context.getString(body), "/activity").build());
    }

    private static Notification.Builder builder(Context context, String channel, String tag, String title, String body, String path) {
        Intent open = new Intent(context, MainActivity.class).setData(Uri.fromParts("nyx", tag, null)).putExtra(MainActivity.OPEN, path);
        return new Notification.Builder(context, channel)
            .setSmallIcon(R.drawable.alert)
            .setColor(context.getColor(R.color.gold))
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new Notification.BigTextStyle().bigText(body))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
    }

    private static PendingIntent answer(Context context, String tag, String code, String decision) {
        Intent answer = new Intent(context, AnswerReceiver.class)
            .setData(Uri.fromParts("nyx", code + "/" + decision, null))
            .putExtra("tag", tag).putExtra("code", code).putExtra("decision", decision);
        return PendingIntent.getBroadcast(context, 0, answer, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static void withdraw(Context context, String tag) {
        manager(context).cancel(tag, ALERT_ID);
    }

    /** With the app open, everything stands there. */
    static void clear(Context context) {
        for (StatusBarNotification shown : manager(context).getActiveNotifications()) {
            if (shown.getId() == ALERT_ID) manager(context).cancel(shown.getTag(), ALERT_ID);
        }
    }
}
