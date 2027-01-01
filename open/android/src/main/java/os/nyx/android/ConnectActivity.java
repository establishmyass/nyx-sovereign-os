package os.nyx.android;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

public final class ConnectActivity extends Activity {
    private EditText serverInput;
    private EditText claimInput;
    private TextView errorText;
    private Button connectBtn;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        setContentView(R.layout.connect);
        serverInput = findViewById(R.id.server_input);
        claimInput = findViewById(R.id.claim_input);
        errorText = findViewById(R.id.error_text);
        connectBtn = findViewById(R.id.connect_button);

        Prefs prefs = new Prefs(this);
        if (!prefs.server().isEmpty()) {
            serverInput.setText(prefs.server());
        }

        connectBtn.setOnClickListener(v -> attemptConnect());
    }

    private void attemptConnect() {
        String rawServer = String.valueOf(serverInput.getText());
        String rawClaim = String.valueOf(claimInput.getText());
        final String origin;
        final String targetUrl;
        try {
            origin = Address.normalizeOrigin(rawServer);
            targetUrl = Address.resolveClaimUrl(origin, rawClaim);
        } catch (Address.Problem p) {
            showError(mapError(p.code));
            return;
        }

        errorText.setVisibility(View.GONE);
        connectBtn.setEnabled(false);
        connectBtn.setText(R.string.connecting);

        new Thread(() -> {
            int errRes = Server.checkHealth(origin);
            runOnUiThread(() -> {
                connectBtn.setEnabled(true);
                connectBtn.setText(R.string.connect_btn);
                if (errRes != 0) {
                    showError(errRes);
                    return;
                }
                new Prefs(this).setServer(origin);
                claimInput.setText("");
                Intent intent = new Intent(this, MainActivity.class);
                intent.putExtra(MainActivity.EXTRA_INITIAL_URL, targetUrl);
                intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
                finish();
            });
        }).start();
    }

    private int mapError(String code) {
        if ("empty".equals(code)) return R.string.err_empty;
        if ("claim_in_server".equals(code)) return R.string.err_claim_in_server;
        if ("claim_mismatch".equals(code)) return R.string.err_claim_mismatch;
        return R.string.err_https;
    }

    private void showError(int resId) {
        errorText.setText(resId);
        errorText.setVisibility(View.VISIBLE);
    }
}
