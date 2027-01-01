package os.nyx.android;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.widget.Switch;
import android.widget.TextView;

public final class SettingsActivity extends Activity {
    private static final int REQ_NOTIF = 501;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        setContentView(R.layout.settings);

        Prefs prefs = new Prefs(this);
        TextView srv = findViewById(R.id.server_display);
        srv.setText(prefs.server());

        Switch alertsSwitch = findViewById(R.id.alerts_switch);
        alertsSwitch.setChecked(prefs.alertsEnabled());
        alertsSwitch.setOnCheckedChangeListener((btn, checked) -> {
            if (checked && Build.VERSION.SDK_INT >= 33
                    && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF);
            }
            prefs.setAlertsEnabled(checked);
            AlertService.sync(this);
        });

        findViewById(R.id.switch_server_btn).setOnClickListener(v -> {
            startActivity(new Intent(this, ConnectActivity.class));
            finish();
        });

        findViewById(R.id.sign_out_btn).setOnClickListener(v -> {
            String server = prefs.server();
            String cookie = Server.sessionCookie(server);
            prefs.setAlertsEnabled(false);
            AlertService.sync(this);
            Alerts.clearAlerts(this);
            CookieManager.getInstance().removeAllCookies(null);
            CookieManager.getInstance().flush();
            new Thread(() -> Server.signOut(server, cookie)).start();
            Intent intent = new Intent(this, ConnectActivity.class);
            intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            finish();
        });
    }
}
