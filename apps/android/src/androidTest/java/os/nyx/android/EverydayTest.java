package os.nyx.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.widget.EditText;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.BySelector;

import org.json.JSONObject;
import org.junit.Assume;
import org.junit.Before;
import org.junit.FixMethodOrder;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TestRule;
import org.junit.rules.TestWatcher;
import org.junit.runner.Description;
import org.junit.runner.RunWith;
import org.junit.runners.MethodSorters;

import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/** One day with the app, from the first start. Each part goes on where the one before it ended. */
@RunWith(AndroidJUnit4.class)
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
public final class EverydayTest {
    private final Phone phone = new Phone();

    private static int failed;

    @Rule
    public final TestRule notes = new TestWatcher() {
        @Override
        protected void failed(Throwable problem, Description test) {
            if (problem instanceof org.junit.AssumptionViolatedException) return;
            failed += 1;
            try {
                phone.picture("failed-" + test.getMethodName().charAt(0));
            } catch (Exception ignored) {
                // The failure itself says more.
            }
        }
    };

    /** Between two parts the test program closes the app, as an owner does. */
    @Before
    public void openTheApp() throws Exception {
        Assume.assumeTrue("Too much failed before", failed < 3);
        if (new Prefs(phone.app).server().isEmpty()) return;
        phone.open();
        phone.untilPage("The app", "document.readyState === 'complete' && location.origin === '" + Phone.SERVER + "'");
    }

    private void tryAddress(String address, int problem) throws Exception {
        ConnectActivity screen = phone.onScreen(ConnectActivity.class);
        EditText field = screen.findViewById(R.id.address);
        phone.tools.runOnMainSync(() -> {
            field.setText(address);
            screen.findViewById(R.id.connect).performClick();
        });
        try {
            phone.sees(phone.words(problem));
        } catch (AssertionError error) {
            android.widget.TextView actual = screen.findViewById(R.id.problem);
            throw new AssertionError("For " + address + " the app reported: " + actual.getText(), error);
        }
    }

    @Test
    public void a_asksForHerAddressAndRefusesWrongOnes() throws Exception {
        phone.open();
        phone.sees(phone.words(R.string.connect_title));
        phone.picture("01-address");
        tryAddress("", R.string.wrong_empty);
        tryAddress("http://nyx.example.com:3080", R.string.wrong_not_encrypted);
        tryAddress("nyx.example.com:8444", R.string.wrong_certificate);
        phone.picture("02-wrong-certificate");
        tryAddress("nyx.example.com:8446", R.string.wrong_not_nyx);
        tryAddress("nyx.example.com:8499", R.string.wrong_nobody);
        ConnectActivity screen = phone.onScreen(ConnectActivity.class);
        phone.tools.runOnMainSync(() -> {
            ((EditText) screen.findViewById(R.id.address)).setText("nyx.example.com:8443");
            screen.findViewById(R.id.connect).performClick();
        });
        phone.untilPage("The sign-in page", "location.pathname === '/sign-in' && document.querySelector('#code') !== null");
        phone.picture("03-sign-in");
    }

    @Test
    public void b_signsInAndTurnsAlertsOn() throws Exception {
        // The keyboard may not cover the field.
        phone.tap("#password");
        phone.untilPage("The keyboard makes the page smaller", "innerHeight < screen.height * 0.75");
        phone.picture("04-keyboard");
        phone.device.pressBack();
        phone.untilPage("The keyboard goes away", "innerHeight > screen.height * 0.75");
        JSONObject keys = phone.ask("sign-in");
        phone.js("document.querySelector('#password').value = " + JSONObject.quote(keys.getString("password")) + "; document.querySelector('#code').value = '" + keys.getString("code") + "'; document.querySelector('button[type=submit]').click()");
        phone.sees(phone.words(R.string.alerts_ask));
        assertTrue(phone.ask("devices").getJSONArray("names").toString().contains("Nyx app on Android"));

        phone.picture("05-alerts");
        phone.answer(Phone.exactly(phone.words(R.string.turn_on)));
        if (android.os.Build.VERSION.SDK_INT >= 33) phone.answer(By.res("com.android.permissioncontroller", "permission_allow_button"));
        phone.answer(By.res("android", "button1"));
        phone.untilLine(AlertService.State.OPEN);
        Phone.until("The right to run in the background", () -> Alerts.mayRunInBackground(phone.app));
        phone.onScreen(MainActivity.class);
    }

    @Test
    public void d_chats() throws Exception {
        phone.mainBot();
        phone.send("Good evening");
        phone.untilPage("Her answer", "document.body.innerText.includes('The moon is up.')");
        phone.picture("06-chat");
        assertFalse("No alert for what stands on the screen", phone.hasAlert(phone.words(R.string.message_hidden)));
    }

    @Test
    public void e_staysAsItIsWhenThePhoneTurnsOrGetsDark() throws Exception {
        phone.mainBot();
        phone.untilPage("The previous answer is still here", "document.body.innerText.includes('The moon is up.')");
        phone.write("Half a thought");
        phone.device.executeShellCommand("cmd uimode night yes");
        phone.untilPage("The page gets dark", "matchMedia('(prefers-color-scheme: dark)').matches");
        phone.picture("07-dark");
        MainActivity screen = phone.onScreen(MainActivity.class);
        Phone.until("The bars get dark", () -> android.graphics.Color.luminance(((android.graphics.drawable.ColorDrawable) screen.findViewById(android.R.id.content).getBackground()).getColor()) < 0.1);
        phone.device.setOrientationLeft();
        phone.untilPage("The page gets wide", "innerWidth > innerHeight");
        phone.picture("08-sideways");
        phone.device.setOrientationNatural();
        phone.untilPage("The page stands again", "innerWidth < innerHeight");
        assertEquals("\"Half a thought\"", phone.js("document.querySelector('.composer textarea').value"));
        phone.device.executeShellCommand("cmd uimode night no");
        phone.untilPage("The page gets light", "!matchMedia('(prefers-color-scheme: dark)').matches");
        phone.write("");
    }

    @Test
    public void f_goesBackStepByStep() throws Exception {
        // Opening the drawer and pressing Back closes the drawer without leaving the app.
        phone.tap(".bar .menu-button");
        phone.untilPage("Menu opens", "document.querySelector('#menu.open') !== null");
        phone.device.pressBack();
        phone.untilPage("Back closes the menu", "document.querySelector('#menu.open') === null && !document.querySelector('#screen')?.inert && location.pathname === '/'");
        assertTrue("Back closed the drawer instead of leaving the app", MainActivity.isInFront);
        // By a real tap, because Android's back passes over pages that opened by themselves.
        phone.link("/activity");
        phone.untilPage("Another screen", "location.pathname === '/activity' && document.readyState === 'complete'");
        phone.js("(() => { const box = document.createElement('dialog'); box.id = 'test-box'; box.textContent = 'A box'; document.body.append(box); box.showModal() })()");
        phone.device.pressBack();
        phone.untilPage("Back closes the box", "location.pathname === '/activity' && document.querySelector('#test-box[open]') === null");
        phone.device.pressBack();
        phone.untilPage("Back goes to the screen before", "location.pathname === '/'");
        // From the root screen, a single Back press exits cleanly instead of walking stale history.
        phone.device.pressBack();
        Phone.until("Back leaves the app in one press", () -> !MainActivity.isInFront);
        // All apps, with her icon among them.
        phone.device.pressHome();
        int middle = phone.device.getDisplayWidth() / 2;
        phone.device.swipe(middle, phone.device.getDisplayHeight() * 3 / 4, middle, phone.device.getDisplayHeight() / 5, 20);
        phone.picture("13-icon");
        phone.open();
        phone.untilPage("It is still there", "document.readyState === 'complete' && location.origin === '" + Phone.SERVER + "'");
    }

    @Test
    public void g_questionsRequireTheSignedInApp() throws Exception {
        phone.home();
        String title = phone.words(R.string.question_hidden);
        // Even a server predating private alerts must never put a decision code or task text on the lock screen.
        String tag = "approval-private";
        Alerts.show(phone.app, new JSONObject().put("title", "private").put("body", "private").put("tag", tag)
            .put("approvalCode", "private").put("url", "/activity?question=private"));
        var legacy = phone.alert(title);
        assertFalse(legacy.getTag().contains("private"));
        var summary = legacy.getNotification();
        assertTrue(summary.actions == null || summary.actions.length == 0);
        assertEquals("", summary.extras.getCharSequence("android.text", "").toString());
        Alerts.withdraw(phone.app, tag);
        Phone.until("Dismiss the legacy alert", () -> !phone.hasAlert(title));
        phone.ask("question");
        var alert = phone.alert(title).getNotification();
        assertTrue("No approval actions outside Nyx", alert.actions == null || alert.actions.length == 0);
        assertFalse("No private text", alert.extras.containsKey("android.bigText"));
        phone.device.openNotification();
        phone.sees(title);
        phone.picture("09-question");
        phone.press(title);
        phone.untilPage("Open the approvals page", "location.pathname === '/activity' && !location.search && document.readyState === 'complete'");
        Phone.until("Dismiss the question", () -> !phone.hasAlert(title));
        phone.ask("approve");
    }

    @Test
    public void i_saysThatAnAnswerIsReadyWhenTheOwnerLeft() throws Exception {
        phone.mainBot();
        phone.send("Run a command and tell me");
        phone.untilPage("Her question", "document.querySelector('.question') !== null");
        phone.home();
        // The page lets go of its lines after five seconds. Until then the server thinks that somebody reads along.
        Thread.sleep(8_000);
        phone.ask("approve");
        phone.alert(phone.words(R.string.message_hidden));
        phone.open();
        phone.untilPage("The page catches up", "document.body.innerText.includes('The command ran.')");
    }

    @Test
    public void j_catchesUpAfterALostLine() throws Exception {
        phone.home();
        phone.ask("cut");
        phone.ask("alert");
        phone.alert(phone.words(R.string.test_received));
        phone.untilLine(AlertService.State.OPEN);
        phone.ask("old");
        phone.untilLine(AlertService.State.OLD_SERVER);
        phone.ask("new");
        phone.open();
        phone.untilPage("The app", "document.readyState === 'complete'");
        phone.js("location.reload()");
        phone.untilLine(AlertService.State.OPEN);
    }

    @Test
    public void k_hearsAndSpeaks() throws Exception {
        phone.js("window.testBlocks = 0; import(location.origin + '/app/js/mic.js').then(({ openMic }) => openMic(() => { window.testBlocks += 1 })).then((close) => { window.testClose = close }, (error) => { window.testBlocks = String(error) })");
        BySelector allow = By.res("com.android.permissioncontroller", "permission_allow_foreground_only_button");
        if (!phone.device.wait(androidx.test.uiautomator.Until.hasObject(allow), 20_000)) throw new AssertionError("Android doesn't ask: " + phone.js("String(window.testBlocks)"));
        phone.answer(allow);
        phone.untilPage("Sound from the microphone", "window.testBlocks > 20");
        phone.js("window.testClose()");
        phone.js("window.openNyxInBrowser('https://untrusted.invalid/')");
        phone.sees(By.textContains(Phone.SERVER));
        phone.answer(By.res("android", "button2"));
        phone.untilPage("Cancelling the browser handoff stays on Nyx", "location.origin === '" + Phone.SERVER + "'");
        assertTrue(phone.jsLater("return await navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'open', error => error.name)").contains("NotAllowed"));
        assertTrue(phone.jsLater("return await new Promise(done => navigator.geolocation.getCurrentPosition(() => done('open'), error => done('code ' + error.code)))").contains("code"));
        // A phone without any voice says so. It may never hang.
        String spoken = phone.jsLater("return await new Promise((done) => { const speech = new SpeechSynthesisUtterance('Good evening'); speech.onend = () => done('end'); speech.onerror = () => done('error'); speechSynthesis.speak(speech) })");
        assertTrue(spoken, spoken.contains("end") || spoken.contains("error"));
        phone.jsLater("const lock = await navigator.wakeLock.request('screen'); window.testLock = lock; return true");
        MainActivity screen = phone.onScreen(MainActivity.class);
        Phone.until("The screen stays on", () -> (screen.getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0);
        phone.js("window.testLock.release()");
        Phone.until("The screen may go off", () -> (screen.getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) == 0);
    }

    private Uri make(Uri place, String name, String type, String content) throws Exception {
        ContentValues about = new ContentValues();
        about.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        about.put(MediaStore.MediaColumns.MIME_TYPE, type);
        Uri file = phone.app.getContentResolver().insert(place, about);
        try (OutputStream out = phone.app.getContentResolver().openOutputStream(file)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
        // The monitor below substitutes for DocumentsUI, so it must also supply its explicit URI grants.
        phone.app.grantUriPermission(phone.app.getPackageName(), file, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        return file;
    }

    /** Answer in the place of one of Android's own windows. */
    private Instrumentation.ActivityMonitor answer(String action, Intent result) {
        Instrumentation.ActivityMonitor monitor = new Instrumentation.ActivityMonitor() {
            @Override
            public Instrumentation.ActivityResult onStartActivity(Intent intent) {
                if (!action.equals(intent.getAction())) return null;
                last = intent;
                return new Instrumentation.ActivityResult(Activity.RESULT_OK, result);
            }
        };
        phone.tools.addMonitor(monitor);
        return monitor;
    }

    private volatile Intent last;

    private String read(Uri file) throws Exception {
        try (InputStream in = phone.app.getContentResolver().openInputStream(file)) {
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    @Test
    public void l_takesFilesFromThePhone() throws Exception {
        phone.mainBot();
        Uri file = make(MediaStore.Downloads.EXTERNAL_CONTENT_URI, "list.txt", "text/plain", "Milk and bread");
        Instrumentation.ActivityMonitor picker = answer(Intent.ACTION_OPEN_DOCUMENT, new Intent().setData(file));
        phone.tap("[aria-label='Add a file']");
        phone.tap("[aria-label='File manager']");
        phone.untilPage("The file in the message", "document.querySelector('.composer').innerText.includes('list')");
        Intent wanted = last;
        assertEquals(Intent.ACTION_OPEN_DOCUMENT, wanted.getAction());
        assertTrue(wanted.hasCategory(Intent.CATEGORY_OPENABLE));
        assertEquals("*/*", wanted.getType());
        assertTrue(wanted.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false));
        phone.tools.removeMonitor(picker);
        // Another app may not smuggle in a file of this one.
        MainActivity screen = phone.onScreen(MainActivity.class);
        assertFalse(Files.granted(screen, Uri.parse("file:///data/data/os.nyx.android/shared_prefs/nyx.xml"), Intent.FLAG_GRANT_READ_URI_PERMISSION));
        assertFalse(Files.granted(screen, Uri.parse("content://os.nyx.android.files/x"), Intent.FLAG_GRANT_READ_URI_PERMISSION));
        assertFalse(Files.granted(screen, Uri.parse("content://unknown.example/x"), Intent.FLAG_GRANT_WRITE_URI_PERMISSION));
    }

    @Test
    public void m_savesFilesOnThePhone() throws Exception {
        Uri place = make(MediaStore.Downloads.EXTERNAL_CONTENT_URI, "chat.md", "text/markdown", "");
        Instrumentation.ActivityMonitor saver = answer(Intent.ACTION_CREATE_DOCUMENT, new Intent().setData(place).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION));
        // A file that the page makes, larger than one piece.
        phone.js("(() => { const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob(['Größe '.repeat(100000)], { type: 'text/markdown' })); link.download = 'Our/chat.md'; link.click() })()");
        Phone.until("The page's file", () -> read(place).equals("Größe ".repeat(100_000)));
        assertEquals("Our chat.md", last.getStringExtra(Intent.EXTRA_TITLE));

        // A file from her server, with the sign-in of the app.
        Uri second = make(MediaStore.Downloads.EXTERNAL_CONTENT_URI, "second.json", "application/json", "");
        phone.tools.removeMonitor(saver);
        saver = answer(Intent.ACTION_CREATE_DOCUMENT, new Intent().setData(second).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION));
        phone.js("(() => { const link = document.createElement('a'); link.href = '/api/auth/devices'; link.download = 'devices.json'; document.body.append(link); link.click() })()");
        Phone.until("The server's file", () -> read(second).contains("Nyx app on Android"));
        phone.tools.removeMonitor(saver);
        assertEquals("Größe 猫.pdf", Files.nameOf("https://x/y", "attachment; filename=\"y.pdf\"; filename*=UTF-8''Gr%C3%B6%C3%9Fe%20%E7%8C%AB.pdf", "application/pdf"));
        assertFalse(Files.clean("../../x").contains("/"));
    }

    @Test
    public void n_takesWhatOtherAppsShare() throws Exception {
        Uri file = make(MediaStore.Downloads.EXTERNAL_CONTENT_URI, "recipe.txt", "text/plain", "Patties");
        phone.home();
        // For some seconds after the home button, Android lets no app come forward by itself.
        Thread.sleep(6_000);
        phone.app.startActivity(new Intent(Intent.ACTION_SEND).setClass(phone.app, MainActivity.class).setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, "What do you think of this?").putExtra(Intent.EXTRA_STREAM, file).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION));
        phone.untilPage("The shared text in the main bot", "location.pathname === '/' && !location.search.includes('chat=') && document.querySelector('.composer textarea')?.value.includes('What do you think of this?')");
        phone.untilPage("The shared file", "document.querySelector('.composer').innerText.includes('recipe')");
        phone.picture("10-shared");
        assertFalse("Nothing is sent before the owner sends it", phone.ask("asked").toString().contains("What do you think"));
    }

    @Test
    public void n_talksFromTheIcon() throws Exception {
        // What a press on "Talk" sends, from the list that Android read out of the app.
        var shortcuts = phone.app.getSystemService(android.content.pm.ShortcutManager.class).getManifestShortcuts();
        assertFalse(shortcuts.stream().anyMatch(shortcut -> "new".equals(shortcut.getId())));
        Intent talk = shortcuts.stream()
            .filter(shortcut -> "talk".equals(shortcut.getId())).findFirst().get().getIntent();
        assertEquals("/?call=1", talk.getStringExtra(MainActivity.OPEN));
        assertEquals("os.nyx.android.TalkShortcut", talk.getComponent().getClassName());
        assertFalse(phone.app.getPackageManager().getActivityInfo(talk.getComponent(), 0).exported);
        phone.app.startActivity(new Intent(talk).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        // This server has no speech service. A phone without a working one of its own says so instead.
        phone.untilPage("The call with the main bot", "location.pathname === '/' && !location.search.includes('chat=') && (document.querySelector('dialog.call[open]') !== null || /A call needs a way|may not use the microphone/.test(document.body.innerText))");
        phone.picture("15-talk");
        phone.js("document.querySelector('dialog.call .hang-up')?.click()");
    }

    @Test
    public void o_opensOtherSitesInTheBrowser() throws Exception {
        Instrumentation.ActivityMonitor browser = answer(Intent.ACTION_VIEW, null);
        for (String[] link : new String[][] {{"https://example.com/page", "https://example.com/page"}, {"/share/x?exp=1&sig=y", Phone.SERVER + "/share/x?exp=1&sig=y"}, {"/download", Phone.SERVER + "/download"}}) {
            last = null;
            phone.link(link[0]);
            Phone.until("The browser opens", () -> last != null);
            assertEquals(link[1], last.getDataString());
        }
        // User-gestured window.open opens external pages in the system browser.
        last = null;
        phone.js("(() => { const b = document.createElement('button'); b.id = 'test-win'; b.textContent = 'Open'; b.style.cssText = 'position:fixed;left:40px;top:160px;z-index:9999;padding:16px'; b.onclick = () => { window.open('https://example.com/window', '_blank', 'noopener,noreferrer'); b.remove() }; document.body.append(b) })()");
        phone.tap("#test-win");
        Phone.until("Gestured window.open opens outside", () -> last != null);
        assertEquals("https://example.com/window", last.getDataString());
        // Without a tap, a page opens nothing (neither location change nor window.open).
        last = null;
        phone.js("setTimeout(() => { location.href = 'https://example.com/by-itself'; window.open('https://example.com/popup', '_blank') }, 6000)");
        Thread.sleep(8_000);
        assertEquals(null, last);
        assertTrue(phone.js("location.origin").contains(Phone.SERVER));
        phone.tools.removeMonitor(browser);
    }

    @Test
    public void p_givesItsPowersOnlyToHerServer() throws Exception {
        assertEquals("\"object\"", phone.js("typeof nyxAndroid"));
        // A frame in her page shares the address, but the app doesn't listen to it.
        phone.js("(() => { const frame = document.createElement('iframe'); frame.srcdoc = '<p>x</p>'; frame.onload = () => { frame.contentWindow.nyxAndroid?.postMessage('{\"do\":\"settings\"}') }; document.body.append(frame) })()");
        Thread.sleep(2_000);
        phone.onScreen(MainActivity.class);
        // Even if another site got into the window, it would find nothing.
        android.webkit.WebView web = phone.web();
        phone.tools.runOnMainSync(() -> web.loadUrl("https://nyx.example.com:8446/"));
        phone.untilPage("Another site", "document.title === 'Another site'");
        assertEquals("\"undefined\"", phone.js("typeof nyxAndroid"));
        assertEquals("\"undefined\"", phone.js("typeof SpeechSynthesisUtterance"));
        // A wrong certificate shows nothing at all.
        phone.tools.runOnMainSync(() -> web.loadUrl("https://nyx.example.com:8444/other"));
        Thread.sleep(2_000);
        assertFalse(phone.js("location.href").contains("8444/other") && phone.js("document.title").contains("Another site"));
        // Her server restarts.
        phone.tools.runOnMainSync(() -> web.loadUrl(Phone.SERVER + "/.gone"));
        phone.sees(phone.words(R.string.unreachable));
        phone.picture("11-unreachable");
        phone.press(phone.words(R.string.try_again));
        phone.untilPage("Her server again", "location.origin === '" + Phone.SERVER + "' && document.readyState === 'complete'");
    }
}
