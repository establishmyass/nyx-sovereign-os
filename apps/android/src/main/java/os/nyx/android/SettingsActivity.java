package os.nyx.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;

/** What belongs to this phone and not to her server: alerts, and which server it is. */
public final class SettingsActivity extends Activity {
    private final Handler clock = new Handler(Looper.getMainLooper());
    private Prefs prefs;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = new Prefs(this);
        setContentView(R.layout.settings);
        Look.fit(this, findViewById(R.id.root));
        Look.color(this, findViewById(R.id.root), getColor(R.color.ground));
        findViewById(R.id.close_settings).setOnClickListener(view -> finish());
        findViewById(R.id.alerts).setOnClickListener(view -> changeAlerts());
        findViewById(R.id.background).setOnClickListener(view -> Alerts.askForBackground(this));
        findViewById(R.id.test).setOnClickListener(view -> test());
        findViewById(R.id.server).setOnClickListener(view -> changeServer());
        ((TextView) findViewById(R.id.version)).setText(getString(R.string.version, BuildConfig.VERSION_NAME, getString(R.string.version_about)));
        ((TextView) findViewById(R.id.test_about)).setText(R.string.test_about);
    }

    @Override
    protected void onResume() {
        super.onResume();
        show();
    }

    @Override
    protected void onPause() {
        clock.removeCallbacksAndMessages(null);
        super.onPause();
    }

    private void show() {
        boolean isOn = prefs.wantsAlerts();
        boolean mayShow = Alerts.mayShow(this);
        ((Switch) findViewById(R.id.alerts_switch)).setChecked(isOn && mayShow);
        ((TextView) findViewById(R.id.alerts_about)).setText(!isOn ? R.string.alerts_off : !mayShow ? R.string.alerts_no_permission : switch (AlertService.state) {
            case OPEN -> R.string.line_open;
            case SIGNED_OUT -> R.string.line_signed_out;
            case OLD_SERVER -> R.string.line_old_server;
            default -> R.string.line_waiting;
        });
        findViewById(R.id.background).setVisibility(isOn ? View.VISIBLE : View.GONE);
        ((TextView) findViewById(R.id.background_about)).setText(Alerts.mayRunInBackground(this) ? R.string.background_ok : R.string.background_no);
        findViewById(R.id.test).setVisibility(isOn && mayShow && AlertService.state == AlertService.State.OPEN ? View.VISIBLE : View.GONE);
        ((TextView) findViewById(R.id.server_about)).setText(prefs.server());
        clock.removeCallbacksAndMessages(null);
        clock.postDelayed(this::show, 1000);
    }

    private void changeAlerts() {
        if (prefs.wantsAlerts() && !Alerts.mayShow(this)) {
            try {
                startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
            } catch (android.content.ActivityNotFoundException problem) {
                try {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:" + getPackageName())));
                } catch (android.content.ActivityNotFoundException ignored) {
                    Toast.makeText(this, R.string.no_app, Toast.LENGTH_LONG).show();
                }
            }
            return;
        }
        prefs.setWantsAlerts(!prefs.wantsAlerts());
        if (prefs.wantsAlerts()) Alerts.askAndroid(this);
        else AlertService.sync(this);
        show();
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] answers) {
        Alerts.askForBackground(this);
        AlertService.sync(this);
    }

    private void test() {
        String server = prefs.server();
        new Thread(() -> {
            try {
                Server.post(server, "/api/push/test", new JSONObject());
            } catch (IOException | JSONException problem) {
                runOnUiThread(() -> {
                    if (!isFinishing() && !isDestroyed()) Toast.makeText(this, R.string.test_failed, Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    private void changeServer() {
        if (isFinishing() || isDestroyed()) return;
        new AlertDialog.Builder(this)
            .setTitle(R.string.server_change_ask)
            .setMessage(R.string.server_change_about)
            .setNegativeButton(R.string.cancel, null)
            .setPositiveButton(R.string.leave, (dialog, button) -> {
                forgetServer(this, () -> {
                    if (!isDestroyed() && !isFinishing()) {
                        startActivity(new Intent(this, ConnectActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
                    }
                });
            })
            .show();
    }

    /** Sign out at the server, and delete what the app kept of it on this phone. */
    static void forgetServer(Context context, Runnable afterClear) {
        Prefs prefs = new Prefs(context);
        String server = prefs.server();
        String cookies = server.isEmpty() ? null : Server.signIn(server);
        prefs.clear();
        AlertService.sync(context);
        Alerts.clear(context);
        try {
            WebStorage.getInstance().deleteAllData();
            android.webkit.WebViewDatabase.getInstance(context).clearHttpAuthUsernamePassword();
            WebView web = new WebView(context);
            web.clearCache(true);
            web.destroy();
        } catch (RuntimeException ignored) {
            // WebView may be updating or unavailable during sign-out cleanup.
        }
        // Cookies span ports. Never load the next server before asynchronous deletion has completed.
        try {
            CookieManager.getInstance().removeAllCookies(ignored -> {
                try { CookieManager.getInstance().flush(); } catch (RuntimeException ignoredFlush) { }
                afterClear.run();
            });
        } catch (RuntimeException problem) {
            afterClear.run();
        }
        if (cookies == null) return;
        new Thread(() -> {
            try {
                Server.signOut(server, cookies);
            } catch (IOException problem) {
                // The server is gone already. The owner can remove the phone in her list of devices.
            }
        }).start();
    }
}
