package os.nyx.android;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;

/**
 * Dispatches direct-from-server (no FCM) Android notifications for background Worker
 * milestones and remote human-takeover handoffs (e.g. CAPTCHA / 2FA login).
 */
public final class WorkerAlertHelper {
  public static final String CHANNEL_ID = "nyx_workers";

  private WorkerAlertHelper() {}

  public static void ensureChannel(Context ctx) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
    NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
    if (nm == null) return;
    NotificationChannel ch = new NotificationChannel(
        CHANNEL_ID,
        "Background Workers & Takeover",
        NotificationManager.IMPORTANCE_HIGH
    );
    ch.setDescription("Alerts when a background bot reaches a milestone or needs human takeover.");
    nm.createNotificationChannel(ch);
  }

  public static void notifyWorkerTakeover(Context ctx, String workerId, String botName, String reason, String serverOrigin) {
    ensureChannel(ctx);
    Intent open = new Intent(ctx, MainActivity.class);
    open.setAction(Intent.ACTION_VIEW);
    open.setData(Uri.parse(serverOrigin + "/?takeover=" + Uri.encode(workerId)));
    open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);

    PendingIntent pi = PendingIntent.getActivity(
        ctx,
        workerId.hashCode(),
        open,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
    );

    NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_ID)
        .setSmallIcon(R.drawable.alert)
        .setContentTitle(botName + " 需要你接管")
        .setContentText(reason)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setAutoCancel(true)
        .setContentIntent(pi);

    NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
    if (nm != null) {
      nm.notify(workerId.hashCode(), builder.build());
    }
  }
}
