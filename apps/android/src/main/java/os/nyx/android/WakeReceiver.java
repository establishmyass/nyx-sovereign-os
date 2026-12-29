package os.nyx.android;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** After a restart of the phone, after an update of the app, and now and then: is the line still there? */
public final class WakeReceiver extends BroadcastReceiver {
    static final String CHECK = "os.nyx.android.CHECK";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String why = intent.getAction();
        if (CHECK.equals(why) || Intent.ACTION_BOOT_COMPLETED.equals(why) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(why)) AlertService.sync(context);
    }
}
