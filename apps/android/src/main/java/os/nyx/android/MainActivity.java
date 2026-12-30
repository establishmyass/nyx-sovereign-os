package os.nyx.android;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/** Nyx herself: the pages of the owner's server, with what the phone adds. */
public final class MainActivity extends Activity {
    /** A page of her server that opens first, such as {@code /activity}. */
    static final String OPEN = "open";
    static final int PICK_FILES = 1;
    static final int SAVE_FILE = 2;
    private static final int ASK_MICROPHONE = 3;
    static final int ASK_ALERTS = 4;
    private static final int ASK_SCREEN = 5;
    private static final long BACK_TIMEOUT_MS = 2_000L;
    private static final long POPUP_CLEANUP_MS = 5_000L;

    /** With her on the screen, a question or an answer needs no alert. */
    static volatile boolean isInFront;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private Prefs prefs;
    private String server;
    private View root;
    private WebView web;
    private WebView pendingPopup;
    private View unreachable;
    private Voice voice;
    private Ears ears;
    private Files files;
    private Shared shared;
    /** Answers the page. It comes with the first message of each page. */
    private JavaScriptReplyProxy page;
    private boolean hasFailed;
    private boolean visible;
    private boolean needsRecreate;
    private int pendingScreenId;
    private PermissionRequest pendingCapture;
    /** Runs after the owner decided about the microphone. */
    private java.util.function.Consumer<Boolean> afterMicrophone;
    private final ScreenShareService.Listener screenListener = new ScreenShareService.Listener() {
        @Override
        public void onStarted(int sessionId) {
            tellScreen(sessionId, "start", null);
        }

        @Override
        public void onFrame(int sessionId, String dataUrl) {
            tellScreen(sessionId, "frame", dataUrl);
        }

        @Override
        public void onStopped(int sessionId, boolean failed) {
            tellScreen(sessionId, failed ? "error" : "stop", null);
        }
    };

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = new Prefs(this);
        server = prefs.server();
        if (server.isEmpty()) {
            startActivity(new Intent(this, ConnectActivity.class));
            finish();
            return;
        }
        if (WebViewCompat.getCurrentWebViewPackage(this) == null
            || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
            || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            new AlertDialog.Builder(this).setMessage(R.string.old_web_view).setOnDismissListener(dialog -> finish()).show();
            return;
        }
        setContentView(R.layout.main);
        root = findViewById(android.R.id.content);
        web = findViewById(R.id.web);
        unreachable = findViewById(R.id.unreachable);
        Look.fit(this, root);
        Look.color(this, root, getColor(R.color.ground));
        voice = new Voice(this, this::tell);
        ears = new Ears(this, this::tell);
        voice.onSpeaking = ears::rest;
        files = new Files(this, server);
        shared = new Shared(this, server);
        findViewById(R.id.again).setOnClickListener(view -> open(null));
        findViewById(R.id.another).setOnClickListener(view -> startActivity(new Intent(this, ConnectActivity.class)));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
        }
        setUpWeb();
        if (saved == null) shared.take(getIntent());
        if (saved == null || web.restoreState(saved) == null) open(getIntent());
    }

    /** {@link #onCreate} looked whether this web view has all of it. */
    @SuppressLint({"SetJavaScriptEnabled", "RequiresFeature"})
    private void setUpWeb() {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true);
        web.setBackgroundColor(getColor(R.color.ground));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        // The pages come from her server. They have no business in the files of the phone.
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // Route user-gestured target="_blank" and window.open calls through Extras.onCreateWindow.
        settings.setSupportMultipleWindows(true);
        // She answers aloud a moment after the owner spoke, and not at a tap.
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " NyxAndroid/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);

        // Only this one address gets what the app adds, and only the page itself, no frame in it.
        Set<String> only = Set.of(server);
        WebViewCompat.addWebMessageListener(web, "nyxAndroid", only, (view, message, origin, isMainFrame, reply) -> {
            if (!isMainFrame || !server.equals(origin.toString())) return;
            page = reply;
            try {
                hear(new JSONObject(String.valueOf(message.getData())));
            } catch (JSONException ignored) {
                // Not a message of the app's own script.
            }
        });
        WebViewCompat.addDocumentStartJavaScript(web, bridge(), only);

        web.setWebViewClient(new Pages());
        web.setWebChromeClient(new Extras());
        web.setDownloadListener((url, agent, disposition, type, size) -> {
            if (Address.isOnServer(url, server)) files.saveFromServer(url, disposition, type);
            else openOutside(url);
        });
    }

    private String bridge() {
        try (InputStream in = getResources().openRawResource(R.raw.bridge)) {
            ByteArrayOutputStream text = new ByteArrayOutputStream();
            byte[] part = new byte[8192];
            for (int size = in.read(part); size != -1; size = in.read(part)) text.write(part, 0, size);
            return "{const ABOUT={canListen:" + Ears.canListen(this) + "};\n" + text.toString(StandardCharsets.UTF_8.name()) + "\n}";
        } catch (IOException problem) {
            throw new IllegalStateException(problem);
        }
    }

    /** Open the page that an alert or a shortcut leads to, or the first one. */
    private void open(Intent intent) {
        if (web == null) return;
        unreachable.setVisibility(View.GONE);
        hasFailed = false;
        boolean talk = intent != null && intent.getComponent() != null
            && (getPackageName() + ".TalkShortcut").equals(intent.getComponent().getClassName());
        web.loadUrl(server + Address.path(intent == null ? null : intent.getStringExtra(OPEN), talk));
    }

    // ── What the page asks for ───────────────────────────────────────────────

    private void hear(JSONObject message) throws JSONException {
        switch (message.getString("do")) {
            case "look" -> {
                JSONArray color = message.getJSONArray("color");
                Look.color(this, root, Color.rgb(color.getInt(0) & 255, color.getInt(1) & 255, color.getInt(2) & 255));
            }
            case "ready" -> onReady(server + message.getString("path"));
            case "awake" -> {
                if (message.getBoolean("on")) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
            case "voices" -> voice.list();
            case "speak" -> voice.speak(message);
            case "silence" -> voice.stop();
            case "listen" -> withMicrophone(isAllowed -> ears.listen(message, isAllowed));
            case "listened" -> ears.stop(message.optInt("id"), message.optBoolean("drop"));
            case "save" -> files.saveFromPage(message);
            case "settings" -> {
                if (!isFinishing() && !isDestroyed()) startActivity(new Intent(this, SettingsActivity.class));
            }
            case "screenStart" -> startScreenShare(message.optInt("id"));
            case "screenStop" -> stopScreenShare();
            case "voiceBrowser" -> {
                // Never forward a session URL or a value supplied by a page to another app.
                if (!visible || !isInFront || isFinishing() || isDestroyed()) return;
                new AlertDialog.Builder(this)
                    .setTitle(R.string.voice_browser)
                    .setMessage(getString(R.string.voice_browser_about, server))
                    .setNegativeButton(R.string.cancel, null)
                    .setPositiveButton(R.string.voice_browser, (dialog, button) -> {
                        if (visible && server.equals(prefs.server())) openOutside(server + "/");
                    }).show();
            }
            default -> { }
        }
    }

    @SuppressLint("RequiresFeature")
    private void tell(JSONObject message) {
        runOnUiThread(() -> {
            if (page == null || isDestroyed()) return;
            try {
                page.postMessage(message.toString());
            } catch (IllegalStateException ignored) {
                // The page navigated or its renderer detached before the reply landed.
            }
        });
    }

    private void tellScreen(int sessionId, String step, String url) {
        try {
            JSONObject message = new JSONObject()
                .put("about", "screen")
                .put("id", sessionId)
                .put("step", step);
            if (url != null) message.put("url", url);
            tell(message);
        } catch (JSONException ignored) {
            // Static keys and values cannot fail.
        }
    }

    @SuppressWarnings("deprecation")
    private void startScreenShare(int id) {
        if (id <= 0 || !visible || !isInFront || isFinishing() || isDestroyed() || pendingScreenId != 0
            || web == null || !Address.isOnServer(web.getUrl(), server)) {
            tellScreen(id, "error", null);
            return;
        }
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        if (manager == null) {
            tellScreen(id, "error", null);
            return;
        }
        pendingScreenId = id;
        try {
            startActivityForResult(manager.createScreenCaptureIntent(), ASK_SCREEN);
        } catch (ActivityNotFoundException problem) {
            pendingScreenId = 0;
            tellScreen(id, "error", null);
        }
    }

    private void stopScreenShare() {
        pendingScreenId = 0;
        ScreenShareService.stop(this);
    }

    /** A page of hers stands on the screen. */
    private void onReady(String url) {
        voice.stop();
        ears.stopAll();
        stopScreenShare();
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (isFinishing() || isDestroyed() || Address.isBeforeSignIn(url, server) || Server.signIn(server) == null) return;
        // Write the sign-in down at once. Android may end the app at any moment.
        try { CookieManager.getInstance().flush(); } catch (RuntimeException ignored) { }
        // Only the first screen has a field to put it into.
        JSONObject waiting = url.equals(server + "/") ? shared.next() : null;
        if (waiting != null) tell(waiting);
        if (prefs.wasAskedAboutAlerts()) AlertService.sync(this);
        else askAboutAlerts();
    }

    private void askAboutAlerts() {
        if (!visible || isFinishing() || isDestroyed()) return;
        prefs.setWantsAlerts(false);
        new AlertDialog.Builder(this)
            .setTitle(R.string.alerts_ask)
            .setMessage(R.string.alerts_ask_about)
            .setPositiveButton(R.string.turn_on, (dialog, button) -> {
                prefs.setWantsAlerts(true);
                Alerts.askAndroid(this);
            })
            .setNegativeButton(R.string.not_now, null)
            .show();
    }

    private void withMicrophone(java.util.function.Consumer<Boolean> then) {
        if (!visible || afterMicrophone != null || web == null || !Address.isOnServer(web.getUrl(), server)) {
            then.accept(false);
            return;
        }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            then.accept(true);
            return;
        }
        afterMicrophone = then;
        requestPermissions(new String[] {android.Manifest.permission.RECORD_AUDIO}, ASK_MICROPHONE);
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] answers) {
        boolean isAllowed = answers.length > 0 && answers[0] == PackageManager.PERMISSION_GRANTED;
        if (request == ASK_ALERTS) {
            Alerts.askForBackground(this);
            AlertService.sync(this);
        }
        if (request == ASK_MICROPHONE && afterMicrophone != null) {
            java.util.function.Consumer<Boolean> then = afterMicrophone;
            afterMicrophone = null;
            // Android doesn't ask a third time, so say where it can be changed.
            if (!isAllowed && !shouldShowRequestPermissionRationale(android.Manifest.permission.RECORD_AUDIO)) {
                Toast.makeText(this, R.string.mic_denied, Toast.LENGTH_LONG).show();
            }
            then.accept(isAllowed && visible && web != null && Address.isOnServer(web.getUrl(), server));
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request == PICK_FILES) files.onPicked(result, data);
        if (request == SAVE_FILE) files.onPlaceChosen(result, data);
        if (request == ASK_SCREEN) {
            int id = pendingScreenId;
            pendingScreenId = 0;
            if (id <= 0) return;
            if (result != RESULT_OK || data == null || isFinishing() || isDestroyed()
                || web == null || !Address.isOnServer(web.getUrl(), server)) {
                tellScreen(id, "error", null);
                return;
            }
            ScreenShareService.start(this, id, result, data, screenListener);
        }
    }

    void openOutside(String url) {
        if (!Address.mayOpenOutside(url)) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException problem) {
            Toast.makeText(this, R.string.no_app, Toast.LENGTH_LONG).show();
        }
    }

    // ── The pages ────────────────────────────────────────────────────────────

    private final class Pages extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            String url = request.getUrl().toString();
            // What a frame may load is up to the rules of her page. It can't start another app.
            if (!request.isForMainFrame()) return !url.startsWith("https://");
            if (Address.isOnServer(url, server)
                && !Address.isShareLink(url, server)
                && !Address.isDownloadPage(url, server)) {
                return false;
            }
            // A page opens nothing by itself, only at a tap.
            if (request.hasGesture()) openOutside(url);
            return true;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            return shared.answer(request.getUrl().toString(), !request.isForMainFrame() && "GET".equals(request.getMethod()));
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!hasFailed) unreachable.setVisibility(View.GONE);
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            // A page that was left before it was there is no problem.
            if (request.isForMainFrame() && error.getErrorCode() != ERROR_UNKNOWN) fail(R.string.unreachable_about);
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (request.isForMainFrame() && response.getStatusCode() >= 502 && response.getStatusCode() <= 504) fail(R.string.unreachable_about);
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // There is no "go on anyway".
            handler.cancel();
            if (Address.isOnServer(error.getUrl(), server)) fail(R.string.wrong_certificate);
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // Android took the page's memory. Detach and destroy the dead WebView before recreating.
            page = null;
            if (view == web) web = null;
            if (view != null) {
                if (view.getParent() instanceof android.view.ViewGroup parent) parent.removeView(view);
                try { view.destroy(); } catch (RuntimeException ignored) { }
            }
            if (visible && !isFinishing() && !isDestroyed()) {
                ui.post(() -> { if (!isFinishing() && !isDestroyed()) recreate(); });
            } else {
                needsRecreate = true;
            }
            return true;
        }
    }

    private void fail(int why) {
        hasFailed = true;
        ((TextView) findViewById(R.id.why)).setText(why);
        Look.color(this, root, getColor(R.color.ground));
        unreachable.setVisibility(View.VISIBLE);
    }

    private void destroyPopup() {
        WebView old = pendingPopup;
        pendingPopup = null;
        if (old != null) {
            try { old.stopLoading(); } catch (RuntimeException ignored) { }
            try { old.destroy(); } catch (RuntimeException ignored) { }
        }
    }

    private void routePopupUrl(String url) {
        if (url == null || url.isEmpty() || "about:blank".equals(url)) return;
        if (Address.isOnServer(url, server)
            && !Address.isShareLink(url, server)
            && !Address.isDownloadPage(url, server)) {
            if (web != null) web.loadUrl(url);
        } else {
            openOutside(url);
        }
    }

    private final class Extras extends WebChromeClient {
        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            // A page opens nothing by itself, only at a tap.
            if (!isUserGesture || resultMsg == null || !(resultMsg.obj instanceof WebView.WebViewTransport transport)
                || web == null || isFinishing() || isDestroyed()) {
                return false;
            }
            destroyPopup();
            WebView popup = new WebView(MainActivity.this);
            WebSettings s = popup.getSettings();
            s.setJavaScriptEnabled(false);
            s.setAllowFileAccess(false);
            s.setAllowContentAccess(false);
            pendingPopup = popup;
            AtomicBoolean handled = new AtomicBoolean(false);
            Runnable cleanup = () -> {
                if (pendingPopup == popup) destroyPopup();
            };
            ui.postDelayed(cleanup, POPUP_CLEANUP_MS);
            popup.setWebViewClient(new WebViewClient() {
                @Override
                public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                    handled.set(true);
                    ui.removeCallbacks(cleanup);
                    // A dead renderer cannot be asked to stop loading.
                    if (view == pendingPopup) {
                        pendingPopup = null;
                        try { view.destroy(); } catch (RuntimeException ignored) { }
                    }
                    return true;
                }

                private void handle(String url) {
                    if (pendingPopup != popup || !handled.compareAndSet(false, true)) return;
                    ui.removeCallbacks(cleanup);
                    popup.stopLoading();
                    ui.post(cleanup);
                    routePopupUrl(url);
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                    handle(request.getUrl().toString());
                    return true;
                }

                @Override
                public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                    handle(url);
                }
            });
            transport.setWebView(popup);
            resultMsg.sendToTarget();
            return true;
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            boolean isMicrophone = request.getResources().length == 1 && PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0]);
            String from = request.getOrigin().toString().replaceFirst("/$", "");
            if (!isMicrophone || !server.equals(from) || pendingCapture != null) {
                request.deny();
                return;
            }
            pendingCapture = request;
            withMicrophone(isAllowed -> {
                if (request != pendingCapture) return;
                pendingCapture = null;
                if (isAllowed) request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                else request.deny();
            });
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            if (request == pendingCapture) pendingCapture = null;
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> done, FileChooserParams wanted) {
            return files.pick(done, wanted);
        }
    }

    // ── The app around them ──────────────────────────────────────────────────

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (web == null) return;
        // A page that is ready takes it. The one on the screen may be a file of hers, which can't.
        if (shared.take(intent)) open(null);
        else if (intent.hasExtra(OPEN)) open(intent);
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (web != null) web.saveState(state);
    }

    @Override
    protected void onStart() {
        super.onStart();
        visible = true;
        if (needsRecreate) {
            needsRecreate = false;
            recreate();
            return;
        }
        if (web != null) web.onResume();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // Only now does the owner really see it. Android also resumes a screen that nobody looks at.
        isInFront = hasFocus && web != null;
        if (isInFront) Alerts.clear(this);
    }

    @Override
    protected void onPause() {
        isInFront = false;
        super.onPause();
    }

    @Override
    protected void onStop() {
        visible = false;
        if (web != null) {
            if (afterMicrophone != null) {
                java.util.function.Consumer<Boolean> then = afterMicrophone;
                afterMicrophone = null;
                then.accept(false);
            }
            ears.stopAll();
            voice.stop();
            if (pendingScreenId == 0) {
                ScreenShareService.stop(this);
                if (Address.isOnServer(web.getUrl(), server)) {
                    web.evaluateJavascript("window.dispatchEvent(new Event('nyx:hidden'))", null);
                }
            }
            try { CookieManager.getInstance().flush(); } catch (RuntimeException ignored) { }
            web.onPause();
        }
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacksAndMessages(null);
        destroyPopup();
        stopScreenShare();
        if (files != null) files.close();
        if (voice != null) voice.close();
        if (ears != null) ears.close();
        page = null;
        if (web != null) {
            if (web.getParent() instanceof android.view.ViewGroup parent) parent.removeView(web);
            try { web.destroy(); } catch (RuntimeException ignored) { }
            web = null;
        }
        super.onDestroy();
    }

    @Override
    public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        // Light and dark change without starting the page again, so that nothing that was typed is lost.
        getTheme().rebase();
        if (web != null && hasFailed) recreate();
    }

    @SuppressWarnings("deprecation")
    @SuppressLint("GestureBackNavigation")
    @Override
    public void onBackPressed() {
        goBack();
    }

    /** First what lies on top of the page, then the page before, and then the phone's own screen. */
    private void goBack() {
        if (web == null) {
            if (needsRecreate) moveTaskToBack(true);
            else finish();
            return;
        }
        if (hasFailed || (unreachable != null && unreachable.getVisibility() == View.VISIBLE)) {
            moveTaskToBack(true);
            return;
        }
        AtomicBoolean settled = new AtomicBoolean(false);
        Runnable fallback = () -> {
            if (settled.compareAndSet(false, true)) finishBack(null);
        };
        ui.postDelayed(fallback, BACK_TIMEOUT_MS);
        web.evaluateJavascript("""
            (() => {
              const dialogs = document.querySelectorAll('dialog[open]')
              if (dialogs.length > 0) {
                const top = dialogs[dialogs.length - 1]
                if (top.dispatchEvent(new Event('cancel', { cancelable: true }))) top.close()
                return 'handled'
              }
              const menu = document.querySelector('#menu.open, .menu.open')
              if (menu) {
                window.dispatchEvent(new Event('nyx:menu-close'))
                return 'handled'
              }
              const p = location.pathname
              if ((p === '/' && !location.search) || p === '/sign-in' || p === '/setup') return 'exit'
              return 'back'
            })()""", result -> {
            if (!settled.compareAndSet(false, true)) return;
            ui.removeCallbacks(fallback);
            finishBack(result);
        });
    }

    private void finishBack(String result) {
        if (isFinishing() || isDestroyed()) return;
        if ("\"handled\"".equals(result) && unreachable != null && unreachable.getVisibility() != View.VISIBLE) return;
        if ("\"exit\"".equals(result)) {
            moveTaskToBack(true);
            return;
        }
        if (web != null && !hasFailed && web.canGoBack()) {
            web.goBack();
            return;
        }
        if ("\"back\"".equals(result) && web != null && !hasFailed && Address.isOnServer(web.getUrl(), server)) {
            web.evaluateJavascript("window.dispatchEvent(new CustomEvent('nyx:back',{detail:'/'}))", null);
            return;
        }
        moveTaskToBack(true);
    }
}
