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
import android.widget.Toast;

import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Collections;
import java.util.Date;
import java.util.Locale;

public final class MainActivity extends Activity {
    static final String EXTRA_INITIAL_URL = "nyx_initial_url";
    private static final int REQ_FILE_PICK = 401;

    static volatile boolean isInFront;

    private Prefs prefs;
    private String server;
    private WebView web;
    private View unreachable;
    private ScriptHandler bridgeScript;
    private boolean forgetHistory;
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

        bindBridge();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String url = req.getUrl().toString();
                if (Address.isBackupDownload(url, server)) {
                    String day = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
                    download(url, "nyx-backup-" + day + ".nyxpqbak", "application/octet-stream");
                    return true;
                }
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
                if (forgetHistory && Address.isOnServer(url, server)) {
                    // Back must not lead to the previous server.
                    forgetHistory = false;
                    view.clearHistory();
                }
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
            if (url == null) return;
            if (!Address.isOnServer(url, server)) {
                // blob: and data: URLs exist only inside the page; the download manager cannot read them.
                toast(R.string.download_failed);
                return;
            }
            download(url, URLUtil.guessFileName(url, contentDisposition, mimetype), mimetype);
        });

        String startUrl = resolveLaunchUrl(getIntent());
        web.loadUrl(startUrl);
        AlertService.sync(this);
    }

    /** Single-origin native bridge for Settings and the native shell badge. */
    private void bindBridge() {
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
            bridgeScript = WebViewCompat.addDocumentStartJavaScript(web, readBridgeScript(), Collections.singleton(server));
        }
    }

    /** Moves the page, the bridge and the alert stream to the server the owner chose. */
    private boolean adoptServer() {
        String next = prefs.server();
        if (next.isEmpty() || next.equals(server)) return false;
        WebViewCompat.removeWebMessageListener(web, "nyxShellChannel");
        if (bridgeScript != null) {
            bridgeScript.remove();
            bridgeScript = null;
        }
        server = next;
        forgetHistory = true;
        unreachable.setVisibility(View.GONE);
        bindBridge();
        AlertService.sync(this);
        return true;
    }

    /** Hands a same-origin file to the system download manager, signed in with the session cookie. */
    private void download(String url, String fileName, String mimeType) {
        try {
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) req.addRequestHeader("Cookie", cookie);
            req.addRequestHeader("User-Agent", Server.userAgent());
            if (mimeType != null && !mimeType.isEmpty()) req.setMimeType(mimeType);
            req.setTitle(fileName);
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) throw new IllegalStateException("no download manager");
            dm.enqueue(req);
            toast(R.string.download_started);
        } catch (Exception e) {
            toast(R.string.download_failed);
        }
    }

    private void toast(int textRes) {
        Toast.makeText(this, textRes, Toast.LENGTH_LONG).show();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (web == null) return;
        boolean switched = adoptServer();
        // Coming back through the launcher or a notification keeps the open page and its drafts.
        boolean opensPage = intent.hasExtra(EXTRA_INITIAL_URL) || Intent.ACTION_SEND.equals(intent.getAction());
        if (switched || opensPage) web.loadUrl(resolveLaunchUrl(intent));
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
            return Bridge.render(out.toString(StandardCharsets.UTF_8.name()), BuildConfig.VERSION_NAME);
        } catch (IOException e) {
            return "";
        }
    }
}
