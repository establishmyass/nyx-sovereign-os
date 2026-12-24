package os.nyx.android;

import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;

/** Approve and Deny on an alert. Only the app's own alerts can send this. */
public final class AnswerReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String tag = intent.getStringExtra("tag");
        String code = intent.getStringExtra("code");
        String decision = intent.getStringExtra("decision");
        if (tag == null || code == null || !("approve".equals(decision) || "deny".equals(decision))) return;
        // Android 12 and newer ask for the unlocking themselves. The older ones don't.
        if ("approve".equals(decision) && context.getSystemService(KeyguardManager.class).isDeviceLocked()) {
            android.widget.Toast.makeText(context, R.string.unlock_first, android.widget.Toast.LENGTH_LONG).show();
            return;
        }
        Alerts.withdraw(context, tag);
        PendingResult work = goAsync();
        new Thread(() -> {
            try {
                JSONObject answer = Server.post(new Prefs(context).server(), "/api/approvals/decide", new JSONObject().put("code", code).put("decision", decision));
                if (!answer.optBoolean("decided")) Alerts.showProblem(context, tag, R.string.not_answered, R.string.answered_already);
            } catch (IOException | JSONException | RuntimeException problem) {
                Alerts.showProblem(context, tag, R.string.not_answered, R.string.not_answered_about);
            } finally {
                work.finish();
            }
        }).start();
    }
}
