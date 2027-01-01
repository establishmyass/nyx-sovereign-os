package os.nyx.android;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

public final class MainActivity extends Activity {
    static final String EXTRA_INITIAL_URL = "nyx_initial_url";
    private static final int REQ_FILE_PICK = 401;

    static volatile boolean isInFront;

    private Prefs prefs;
    private String server;
    private WebView web;
    private View unreachable;
    private ValueCallback<Uri[]> filePickerCb;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (Build.VERSION.SDK_INT >= 33) {
            setRecentsScreenshotEnabled(false);
        }
        prefs = new Prefs(this);
        server = prefs.server();
        if (server.isEmpty()) {
            startActivity(new Intent(this, ConnectActivity.class));
            finish();
            return;
        }
        if (WebViewCompat.getCurrentWebViewPackage(this) == null
                || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            new AlertDialog.Builder(this)
                    .setMessage(R.string.old_webview)
                    .setOnDismissListener(d -> finish())
                    .show();
            return;
        }

        setContentView(R.layout.main);
        web = findViewById(R.id.web);
        unreachable = findViewById(R.id.unreachable);
        findViewById(R.id.retry_button).setOnClickListener(v -> {
            unreachable.setVisibility(View.GONE);
            web.reload();
        });
        findViewById(R.id.settings_button).setOnClickListener(v ->
                startActivity(new Intent(this, SettingsActivity.class)));

        web.setBackgroundColor(Color.parseColor("#05070C"));
        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        ws.setUserAgentString(Server.userAgent());

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);

        // Single-origin native bridge for Settings & Native Shell badge
        WebViewCompat.addWebMessageListener(
                web,
                "nyxShellChannel",
                Collections.singleton(server),
                (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                    if (!isMainFrame) return;
                    try {
                        JSONObject obj = new JSONObject(String.valueOf(message.getData()));
                        if ("settings".equals(obj.optString("op"))) {
                            runOnUiThread(() -> startActivity(new Intent(this, SettingsActivity.class)));
                        }
                    } catch (Exception ignored) {
                        // ignore
                    }
                }
        );

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, readBridgeScript(), Collections.singleton(server));
        }

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String url = req.getUrl().toString();
                if (Address.isOnServer(url, server)) return false;
                if (Address.mayOpenOutside(url)) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                    } catch (Exception ignored) {
                        // ignore missing browser
                    }
                }
                return true;
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                unreachable.setVisibility(View.VISIBLE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) unreachable.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePickerCb != null) filePickerCb.onReceiveValue(null);
                filePickerCb = cb;
                try {
                    startActivityForResult(params.createIntent(), REQ_FILE_PICK);
                    return true;
                } catch (Exception e) {
                    filePickerCb = null;
                    return false;
                }
            }
        });

        web.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            if (url == null || !Address.isOnServer(url, server)) return;
            try {
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null && !cookie.isEmpty()) {
                    req.addRequestHeader("Cookie", cookie);
                }
                if (userAgent != null && !userAgent.isEmpty()) {
                    req.addRequestHeader("User-Agent", userAgent);
                }
                String fileName = URLUtil.guessFileName(url, contentDisposition, mimetype);
                req.setTitle(fileName);
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm != null) dm.enqueue(req);
            } catch (Exception ignored) {
                // ignore if download manager unavailable
            }
        });

        String startUrl = resolveLaunchUrl(getIntent());
        web.loadUrl(startUrl);
        AlertService.sync(this);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String url = resolveLaunchUrl(intent);
        if (web != null && Address.isOnServer(url, server)) {
            web.loadUrl(url);
        }
    }

    private String resolveLaunchUrl(Intent intent) {
        if (intent != null) {
            String explicit = intent.getStringExtra(EXTRA_INITIAL_URL);
            if (explicit != null && Address.isOnServer(explicit, server)) {
                return explicit;
            }
            if (Intent.ACTION_SEND.equals(intent.getAction()) && "text/plain".equals(intent.getType())) {
                String shared = intent.getStringExtra(Intent.EXTRA_TEXT);
                if (shared != null && !shared.trim().isEmpty()) {
                    try {
                        String enc = URLEncoder.encode(shared.trim(), StandardCharsets.UTF_8.name());
                        return server + "/?draft=" + enc;
                    } catch (Exception ignored) {
                        // fallback below
                    }
                }
            }
        }
        return server + "/";
    }

    @Override
    protected void onResume() {
        super.onResume();
        isInFront = true;
    }

    @Override
    protected void onPause() {
        isInFront = false;
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_FILE_PICK && filePickerCb != null) {
            Uri[] out = WebChromeClient.FileChooserParams.parseResult(res, data);
            filePickerCb.onReceiveValue(out);
            filePickerCb = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    private String readBridgeScript() {
        try (InputStream in = getResources().openRawResource(R.raw.bridge)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[2048];
            for (int n = in.read(buf); n != -1; n = in.read(buf)) out.write(buf, 0, n);
            return out.toString(StandardCharsets.UTF_8.name());
        } catch (IOException e) {
            return "";
        }
    }
}
