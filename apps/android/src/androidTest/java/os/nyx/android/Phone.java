package os.nyx.android;

import static org.junit.Assert.assertNotNull;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.service.notification.StatusBarNotification;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import android.webkit.WebView;

import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.BySelector;
import androidx.test.uiautomator.UiDevice;
import androidx.test.uiautomator.UiObject2;
import androidx.test.uiautomator.Until;

import org.json.JSONObject;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/** The hands and eyes of the tests: they press and read what stands on the screen. */
final class Phone {
    static final String HOST = "127.0.0.1";
    static final String SERVER = "https://" + HOST + ":8443";

    final Instrumentation tools = InstrumentationRegistry.getInstrumentation();
    final Context app = tools.getTargetContext();
    final UiDevice device = UiDevice.getInstance(tools);

    static <T> T until(String what, Callable<T> attempt) throws Exception {
        return until(what, 30, attempt);
    }

    static <T> T until(String what, int seconds, Callable<T> attempt) throws Exception {
        Throwable problem = null;
        for (long end = System.currentTimeMillis() + seconds * 1000L; System.currentTimeMillis() < end; Thread.sleep(200)) {
            try {
                T found = attempt.call();
                if (found != null && !Boolean.FALSE.equals(found)) return found;
            } catch (Exception | AssertionError error) {
                problem = error;
            }
        }
        throw new AssertionError(what + " didn't happen", problem);
    }

    /** Ask the computer that plays her server. */
    JSONObject ask(String helper) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(SERVER + "/.check/" + helper).openConnection();
        connection.setReadTimeout(60_000);
        try (java.io.InputStream in = connection.getInputStream()) {
            return new JSONObject(new String(in.readAllBytes(), StandardCharsets.UTF_8));
        }
    }

    /** Open the app from the outside, as a tap on its icon does. */
    void open() throws IOException {
        device.executeShellCommand("am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n " + app.getPackageName() + "/.MainActivity");
    }

    /** One of the app's own screens, from inside. */
    void open(Class<? extends Activity> screen) {
        app.startActivity(new Intent(app, screen).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    <T extends Activity> T onScreen(Class<T> screen) throws Exception {
        return until(screen.getSimpleName() + " on the screen", () -> {
            CompletableFuture<Activity> found = new CompletableFuture<>();
            tools.runOnMainSync(() -> found.complete(ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).stream().filter(screen::isInstance).findFirst().orElse(null)));
            return screen.cast(found.get());
        });
    }

    UiObject2 sees(BySelector what) {
        UiObject2 found = device.wait(Until.findObject(what), 20_000);
        assertNotNull(what + " on the screen", found);
        return found;
    }

    UiObject2 sees(String text) {
        return sees(By.text(Pattern.compile(Pattern.quote(text) + ".*", Pattern.CASE_INSENSITIVE | Pattern.DOTALL)));
    }

    void press(String text) throws Exception {
        until("Pressing " + text, () -> { sees(exactly(text)).click(); return true; });
    }

    /** The whole text, or "Leave" would press the question "Leave this server?" above it. */
    static BySelector exactly(String text) {
        return By.text(Pattern.compile(Pattern.quote(text), Pattern.CASE_INSENSITIVE));
    }

    /**
     * Press a button that closes its question. Android ignores a press on a question that is still opening, so it may
     * take two. The press goes to the button itself and not to its place on the screen, where Android's next question
     * can stand by then, with "Don't allow" at the same place.
     */
    void answer(BySelector button) throws Exception {
        UiObject2 found = sees(button);
        String words = found.getText();
        String owner = found.getApplicationPackage();
        until("Answering with " + button, () -> {
            for (AccessibilityWindowInfo window : tools.getUiAutomation().getWindows()) if (press(window.getRoot(), words, owner)) break;
            return device.wait(Until.gone(button), 2_000);
        });
    }

    private static boolean press(AccessibilityNodeInfo node, String words, String owner) {
        if (node == null) return false;
        if (node.isClickable() && words.contentEquals(String.valueOf(node.getText())) && owner.contentEquals(String.valueOf(node.getPackageName()))) return node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        for (int i = 0; i < node.getChildCount(); i++) if (press(node.getChild(i), words, owner)) return true;
        return false;
    }

    String words(int id) {
        return app.getString(id);
    }

    WebView web() throws Exception {
        return onScreen(MainActivity.class).findViewById(R.id.web);
    }

    /** Run a script in the page. @return its result as JSON */
    String js(String script) throws Exception {
        WebView web = web();
        CompletableFuture<String> answer = new CompletableFuture<>();
        tools.runOnMainSync(() -> web.evaluateJavascript(script, answer::complete));
        return answer.get(10, TimeUnit.SECONDS);
    }

    void untilPage(String what, String condition) throws Exception {
        until(what, () -> {
            if ("true".equals(js(condition))) return true;
            throw new AssertionError(js("location.href + '\\n' + document.body.innerText.slice(0, 600)"));
        });
    }

    /** Run something that takes a while in the page, and wait for its result. */
    String jsLater(String script) throws Exception {
        js("window.testResult = undefined; (async () => { " + script + " })().then(value => { window.testResult = JSON.stringify(value ?? null) }, error => { window.testResult = 'failed: ' + error })");
        String result = until("The page's answer to " + script, () -> {
            String now = js("window.testResult");
            return "null".equals(now) ? null : now;
        });
        return new org.json.JSONTokener(result).nextValue().toString();
    }

    /** Open a chat of its own. */
    void chat(String id) throws Exception {
        js("location.href = '/?chat=" + id + "'");
        untilPage("The chat", "location.search === '?chat=" + id + "' && document.readyState === 'complete' && document.querySelector('.composer textarea') !== null");
    }

    void write(String message) throws Exception {
        untilPage("The field for a message", "document.querySelector('.composer textarea') !== null");
        js("(() => { const field = document.querySelector('.composer textarea'); field.value = " + JSONObject.quote(message) + "; field.dispatchEvent(new Event('input', { bubbles: true })) })()");
    }

    void send(String message) throws Exception {
        write(message);
        js("document.querySelector('.composer .send').click()");
    }

    /** A real tap on something in the page. A page can tell it from a script's click. */
    void tap(String selector) throws Exception {
        String place = jsLater("const item = document.querySelector(" + JSONObject.quote(selector) + "); item.scrollIntoView({ block: 'center' }); await new Promise(done => setTimeout(done, 300)); const box = item.getBoundingClientRect(); return [(box.x + box.width / 2) * devicePixelRatio, (box.y + box.height / 2) * devicePixelRatio]");
        org.json.JSONArray at = new org.json.JSONArray(place);
        int[] corner = new int[2];
        WebView web = web();
        tools.runOnMainSync(() -> web.getLocationOnScreen(corner));
        device.click(corner[0] + (int) at.getDouble(0), corner[1] + (int) at.getDouble(1));
    }

    /** Put a link into the page and tap it. */
    void link(String address) throws Exception {
        js("(() => { document.querySelector('#test-link')?.remove(); const link = document.createElement('a'); link.id = 'test-link'; link.href = '" + address + "'; link.target = '_blank'; link.textContent = 'A link'; link.style = 'position:fixed;top:40%;left:30%;padding:2rem;background:gold;z-index:99'; document.body.append(link) })()");
        tap("#test-link");
    }

    /** Open the long form of an alert in the list. The answers stand only there. */
    void unfold(String title) {
        int line = sees(title).getVisibleCenter().y;
        device.findObjects(By.res("android", "expand_button")).stream()
            .min(java.util.Comparator.comparingInt(button -> Math.abs(button.getVisibleCenter().y - line)))
            .filter(button -> !device.hasObject(By.text(Pattern.compile(Pattern.quote(words(R.string.approve)), Pattern.CASE_INSENSITIVE))))
            .ifPresent(UiObject2::click);
    }

    StatusBarNotification alert(String title) throws Exception {
        return until("The alert \"" + title + "\"", 40, () -> {
            for (StatusBarNotification shown : app.getSystemService(NotificationManager.class).getActiveNotifications()) {
                if (title.contentEquals(shown.getNotification().extras.getCharSequence("android.title", ""))) return shown;
            }
            return null;
        });
    }

    boolean hasAlert(String title) {
        for (StatusBarNotification shown : app.getSystemService(NotificationManager.class).getActiveNotifications()) {
            if (title.contentEquals(shown.getNotification().extras.getCharSequence("android.title", ""))) return true;
        }
        return false;
    }

    void home() throws Exception {
        device.pressHome();
        until("Leaving the app", () -> !MainActivity.isInFront);
    }

    void picture(String name) throws IOException, InterruptedException {
        Thread.sleep(600);
        device.executeShellCommand("screencap -p /data/local/tmp/pictures/" + name + ".png");
    }

    void untilLine(AlertService.State state) throws Exception {
        until("The line is " + state, 60, () -> AlertService.state == state);
    }
}
