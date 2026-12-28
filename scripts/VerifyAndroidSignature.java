// Run against the pinned SDK's apksigner.jar. No private key or password required.
import com.android.apksig.ApkVerifier;
import com.android.apksig.ApkVerifier.Result.V3SchemeSignerInfo;
import java.io.File;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.zip.ZipFile;

final class VerifyAndroidSignature {
    private static void require(boolean ok, String message) {
        if (!ok) throw new SecurityException(message);
    }

    private static void pin(X509Certificate cert, String variable) throws Exception {
        cert.checkValidity();
        String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded()));
        require(hash.equals(System.getenv(variable)), "Certificate mismatch: " + variable);
        require(!cert.getSubjectX500Principal().getName().toLowerCase(Locale.ROOT).contains("cn=android debug"),
                "Android debug certificate refused");
    }

    private static void branch(V3SchemeSignerInfo signer, X509Certificate root, String variable) throws Exception {
        pin(signer.getCertificate(), variable);
        // Build Tools 37 encodes the first Android 17 release as 36 + dev-release targeting.
        int first = signer.getMinSdkVersion() + (signer.getSignerTargetsDevRelease() ? 1 : 0);
        require(first == 37 && signer.getMaxSdkVersion() == Integer.MAX_VALUE, "Wrong hybrid SDK range");
        var lineage = signer.getSigningCertificateLineage();
        require(lineage != null && lineage.getCertificatesInLineage().equals(List.of(root, signer.getCertificate())),
                "Expected a direct rotation from the legacy key: " + variable);
        var caps = lineage.getSignerCapabilities(root);
        require(caps.hasInstalledData() && !caps.hasRollback(), "Invalid data or rollback capability");
    }

    private static void verify(File apk, int min, int max) throws Exception {
        var result = new ApkVerifier.Builder(apk).setMinCheckedPlatformVersion(min)
                .setMaxCheckedPlatformVersion(max).build().verify();
        require(result.isVerified(), "APK verification failed: " + result.getAllErrors());
        require(result.isVerifiedUsingV3Scheme() && !result.isVerifiedUsingV31Scheme()
                && result.getV3SchemeSigners().size() == 1, "Expected one legacy v3.0 signer");
        var old = result.getV3SchemeSigners().getFirst();
        require(old.getSigningCertificateLineage() == null, "Unexpected prior legacy signer");
        pin(old.getCertificate(), "NYX_ANDROID_CERT_SHA256");
        require(result.isVerifiedUsingV32Scheme() == (min >= 37), "Unexpected v3.2 verification on API " + min);
        if (min >= 37) {
            var hybrid = result.getV32SchemeSigner();
            branch(hybrid.getClassicalSignerInfo(), old.getCertificate(), "NYX_ANDROID_CLASSICAL_CERT_SHA256");
            branch(hybrid.getPqcSignerInfo(), old.getCertificate(), "NYX_ANDROID_PQC_CERT_SHA256");
        }
    }

    // Both inputs use APK signing blocks outside the ZIP entries. Re-signing must preserve every entry.
    private static void samePayload(File tested, File signed) throws Exception {
        try (var before = new ZipFile(tested); var after = new ZipFile(signed)) {
            require(before.size() == after.size(), "ZIP entry count changed");
            var entries = before.entries();
            var seen = new java.util.HashSet<String>();
            while (entries.hasMoreElements()) {
                var a = entries.nextElement();
                var b = after.getEntry(a.getName());
                require(seen.add(a.getName()) && b != null && a.getMethod() == b.getMethod()
                        && a.getSize() == b.getSize(), "APK entry changed");
                try (var left = before.getInputStream(a); var right = after.getInputStream(b)) {
                    var l = new byte[16384];
                    var r = new byte[l.length];
                    int n;
                    do {
                        n = left.readNBytes(l, 0, l.length);
                        require(n == right.readNBytes(r, 0, r.length) && java.util.Arrays.equals(l, 0, n, r, 0, n),
                                "APK content changed");
                    } while (n > 0);
                }
            }
        }
    }

    public static void main(String[] args) throws Exception {
        var apk = new File(args[0]);
        verify(apk, 29, 36);
        verify(apk, 37, 37);
        if (args.length == 2) samePayload(new File(args[1]), apk);
        System.out.println("Verified Android 10-16 v3.0 and Android 17 v3.2, both lineages and all three pins.");
    }
}
