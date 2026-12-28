package os.nyx.android;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.text.InputFilter;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

/** The first screen: it asks where Nyx lives, and looks whether she really does. */
public final class ConnectActivity extends Activity {
    private EditText address;
    private TextView problem;
    private Button connect;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        setContentView(R.layout.connect);
        Look.fit(this, findViewById(R.id.root));
        Look.color(this, findViewById(R.id.root), getColor(R.color.ground));
        address = findViewById(R.id.address);
        problem = findViewById(R.id.problem);
        connect = findViewById(R.id.connect);
        if (saved == null) address.setText(new Prefs(this).server().replaceFirst("^https://", ""));
        // Accept just the public address here. The sign-in form will check the private link against its own origin.
        address.setFilters(new InputFilter[] { (source, start, end, dest, from, to) -> {
            String pasted = source.subSequence(start, end).toString();
            int fragment = pasted.indexOf("#claim=");
            if (fragment < 0) return null;
            say(R.string.connect_private);
            return pasted.substring(0, fragment);
        } });
        connect.setOnClickListener(view -> tryIt());
        address.setOnEditorActionListener((view, action, event) -> {
            tryIt();
            return true;
        });
    }

    private void tryIt() {
        if (!connect.isEnabled()) return;
        String server;
        try {
            server = Address.read(address.getText().toString());
        } catch (Address.WrongAddress wrong) {
            say(switch (wrong.problem) {
                case EMPTY -> R.string.wrong_empty;
                case HAS_LOGIN -> R.string.wrong_login;
                case NOT_ENCRYPTED -> R.string.wrong_not_encrypted;
                case NO_ADDRESS -> R.string.wrong_address;
            });
            return;
        }
        connect.setEnabled(false);
        connect.setText(R.string.connect_checking);
        problem.setVisibility(View.GONE);
        new Thread(() -> {
            int wrong = Server.check(server);
            runOnUiThread(() -> {
                if (isDestroyed()) return;
                if (wrong != 0) {
                    connect.setEnabled(true);
                    connect.setText(R.string.connect_button);
                    say(wrong);
                    return;
                }
                Prefs prefs = new Prefs(this);
                Runnable enter = () -> {
                    if (isDestroyed() || isFinishing()) return;
                    prefs.setServer(server);
                    startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
                    finish();
                };
                if (prefs.server().equals(server)) enter.run();
                else SettingsActivity.forgetServer(this, enter);
            });
        }).start();
    }

    private void say(int text) {
        problem.setText(text);
        problem.setVisibility(View.VISIBLE);
    }
}
