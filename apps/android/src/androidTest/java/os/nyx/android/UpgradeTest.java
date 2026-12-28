package os.nyx.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;
import android.os.Bundle;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.StringJoiner;

/** The package manager chooses the signing identity. Ask it again after each real install. */
@RunWith(AndroidJUnit4.class)
public final class UpgradeTest {
    private static String fingerprints(Signature[] certificates) throws Exception {
        assertNotNull("Missing signing certificates", certificates);
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        StringJoiner pins = new StringJoiner(",");
        for (Signature cert : certificates) {
            StringBuilder pin = new StringBuilder();
            for (byte b : hash.digest(cert.toByteArray())) pin.append(String.format("%02x", b));
            pins.add(pin);
        }
        return pins.toString();
    }

    @Test
    public void identityAndPrivateData() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Bundle args = InstrumentationRegistry.getArguments();
        assertEquals("os.nyx.android", app.getPackageName());
        PackageInfo info = app.getPackageManager().getPackageInfo(app.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
        assertEquals(Long.parseLong(args.getString("version")), info.getLongVersionCode());
        SigningInfo signing = info.signingInfo;
        assertNotNull(signing);
        assertFalse(signing.hasMultipleSigners());
        // Android 17 merges the two branches into K0 -> classical -> PQC, with PQC current.
        String history = args.getString("k0");
        String current = history;
        if (Build.VERSION.SDK_INT >= 37 && "hybrid".equals(args.getString("scheme"))) {
            current = args.getString("pqc");
            history += "," + args.getString("classical") + "," + current;
        }
        assertEquals("Signing history", history, fingerprints(signing.getSigningCertificateHistory()));
        assertEquals("Current signer", current, fingerprints(signing.getApkContentsSigners()));

        // Include the UID and use private storage excluded from backup and restore.
        File file = new File(app.getNoBackupFilesDir(), "upgrade-test");
        String marker = android.os.Process.myUid() + "/" + args.getString("nonce");
        if ("fresh".equals(args.getString("state"))) {
            assertTrue("Unexpected data on first installation", file.createNewFile());
            Files.write(file.toPath(), marker.getBytes(StandardCharsets.UTF_8));
        }
        assertEquals("Private data or UID changed", marker, new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
    }
}
