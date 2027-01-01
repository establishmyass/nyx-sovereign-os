package os.nyx.android;

import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;

import static org.junit.Assert.*;

public final class BridgeTest {
    @Test
    public void pageSeesTheVersionOfThisBuild() throws Exception {
        String template = new String(Files.readAllBytes(Paths.get("src/main/res/raw/bridge.js")), StandardCharsets.UTF_8);
        String script = Bridge.render(template, "9.1.0-rc.2");
        assertTrue(script.contains("version: '9.1.0-rc.2'"));
        assertFalse(script.contains("__NYX_VERSION__"));
    }

    @Test
    public void versionCannotBreakOutOfTheScript() {
        assertEquals("v: '1.0alert1'", Bridge.render("v: '__NYX_VERSION__'", "1.0';alert(1)//"));
    }
}
