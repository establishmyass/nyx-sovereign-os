package os.nyx.android;

/** Fills the page bridge script with values of this build. */
final class Bridge {
    private static final String VERSION_SLOT = "__NYX_VERSION__";

    private Bridge() {}

    static String render(String template, String version) {
        String safe = version == null ? "" : version.replaceAll("[^0-9A-Za-z.+_-]", "");
        return template.replace(VERSION_SLOT, safe);
    }
}
