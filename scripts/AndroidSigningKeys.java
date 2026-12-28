// Run directly with JDK 25. Only public certificate fingerprints go to stdout.
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.*;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.NamedParameterSpec;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.Locale;

final class AndroidSigningKeys {
    public static void main(String[] args) throws Exception {
        boolean legacy = args.length == 2 && args[1].equals("--legacy");
        if (args.length != 1 && !legacy) {
            throw new IllegalArgumentException("Expected keystore.p12 [--legacy]");
        }
        String password = System.getenv("NYX_ANDROID_KEY_PASSWORD");
        if (password == null || password.isEmpty()) {
            throw new IllegalArgumentException("Missing NYX_ANDROID_KEY_PASSWORD");
        }
        Security.setProperty("keystore.type.compat", "false");
        KeyStore store = KeyStore.getInstance("PKCS12");
        char[] pass = password.toCharArray();
        try (InputStream in = Files.newInputStream(Path.of(args[0]))) {
            store.load(in, pass);
            if (store.size() != (legacy ? 1 : 3)) {
                throw new KeyStoreException(legacy
                    ? "Import only the original single-key nyx keystore. Keep any hybrid keystore intact."
                    : "Expected exactly three private keys");
            }
            String root = check(store, pass, "nyx", "SHA512withRSA");
            String classical = legacy ? null : check(store, pass, "nyx-classical", "SHA384withECDSA");
            String pqc = legacy ? null : check(store, pass, "nyx-pqc", "ML-DSA-87");
            System.out.println("NYX_ANDROID_CERT_SHA256=" + root);
            if (!legacy) {
                System.out.println("NYX_ANDROID_CLASSICAL_CERT_SHA256=" + classical);
                System.out.println("NYX_ANDROID_PQC_CERT_SHA256=" + pqc);
            }
        } finally {
            Arrays.fill(pass, '\0');
        }
    }

    private static String check(KeyStore store, char[] pass, String alias, String algorithm)
            throws GeneralSecurityException {
        if (!(store.getKey(alias, pass) instanceof PrivateKey key)
                || !(store.getCertificate(alias) instanceof X509Certificate cert)) {
            throw new KeyStoreException("Missing signing key and certificate for " + alias);
        }
        cert.checkValidity();
        if (cert.getSubjectX500Principal().getName().toLowerCase(Locale.ROOT).contains("cn=android debug")) {
            throw new KeyStoreException("Android debug identity refused");
        }
        PublicKey pub = cert.getPublicKey();
        boolean valid = switch (alias) {
            case "nyx" -> pub instanceof RSAPublicKey rsa && rsa.getModulus().bitLength() == 4096;
            case "nyx-classical" -> pub instanceof ECPublicKey ec && p384(ec.getParams());
            case "nyx-pqc" -> pub.getParams() instanceof NamedParameterSpec spec
                    && spec.getName().equalsIgnoreCase("ML-DSA-87");
            default -> false;
        };
        if (!valid) throw new InvalidKeyException("Unexpected signing algorithm or key size for " + alias);

        // A certificate alone doesn't establish access to the matching private key.
        byte[] challenge = new SecureRandom().generateSeed(32);
        Signature s = Signature.getInstance(algorithm);
        s.initSign(key);
        s.update(challenge);
        byte[] proof = s.sign();
        s.initVerify(pub);
        s.update(challenge);
        if (!s.verify(proof)) throw new InvalidKeyException("Key and certificate differ for " + alias);
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded()));
    }

    private static boolean p384(ECParameterSpec actual) throws GeneralSecurityException {
        AlgorithmParameters parameters = AlgorithmParameters.getInstance("EC");
        parameters.init(new ECGenParameterSpec("secp384r1"));
        ECParameterSpec wanted = parameters.getParameterSpec(ECParameterSpec.class);
        return actual.getCurve().equals(wanted.getCurve())
                && actual.getGenerator().equals(wanted.getGenerator())
                && actual.getOrder().equals(wanted.getOrder())
                && actual.getCofactor() == wanted.getCofactor();
    }
}
