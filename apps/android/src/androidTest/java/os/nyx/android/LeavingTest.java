package os.nyx.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.Test;
import org.junit.runner.RunWith;

/** The last day: the owner takes the server out of the app. */
@RunWith(AndroidJUnit4.class)
public final class LeavingTest {
    private final Phone phone = new Phone();

    @Test
    public void leavesNothingBehind() throws Exception {
        phone.open();
        phone.untilPage("Still signed in", "location.pathname === '/' && document.readyState === 'complete'");
        phone.untilLine(AlertService.State.OPEN);
        phone.open(SettingsActivity.class);
        phone.sees(phone.words(R.string.line_open));
        phone.picture("12-settings");
        phone.press(phone.words(R.string.close_settings));
        phone.onScreen(MainActivity.class);
        phone.untilPage("Closing settings preserves the conversation", "location.pathname === '/' && document.readyState === 'complete'");
        phone.open(SettingsActivity.class);
        phone.sees(phone.words(R.string.line_open));
        phone.press(phone.words(R.string.server_change));
        phone.sees(phone.words(R.string.server_change_ask));
        phone.answer(Phone.exactly(phone.words(R.string.leave)));
        phone.sees(phone.words(R.string.connect_title));
        assertEquals("", new Prefs(phone.app).server());
        assertNull(Server.signIn(Phone.SERVER));
        phone.untilLine(AlertService.State.OFF);
        Thread.sleep(2_000);
    }
}
