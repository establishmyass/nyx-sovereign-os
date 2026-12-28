package os.nyx.android;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Insets;
import android.os.Build;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;

/** The space and the colors around a screen: the bars of the phone, its notch and the keyboard. */
final class Look {
    private Look() {}

    /** Keep the content clear of the bars and the keyboard, on every version of Android in the same way. */
    static void fit(Activity activity, View root) {
        // Hide messages and setup secrets from the task switcher without blocking deliberate screenshots.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) activity.setRecentsScreenshotEnabled(false);
        // Before Android 11 the window does it by itself.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        activity.getWindow().setDecorFitsSystemWindows(false);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            Insets space = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(space.left, space.top, space.right, space.bottom);
            return WindowInsets.CONSUMED;
        });
    }

    /** Give the bars the color of the page, with signs that can be read on it. */
    @SuppressWarnings("deprecation")
    static void color(Activity activity, View root, int color) {
        root.setBackgroundColor(color);
        activity.getWindow().setStatusBarColor(color);
        activity.getWindow().setNavigationBarColor(color);
        boolean isLight = Color.luminance(color) > 0.4;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController bars = activity.getWindow().getInsetsController();
            int both = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            if (bars != null) bars.setSystemBarsAppearance(isLight ? both : 0, both);
        } else {
            View window = activity.getWindow().getDecorView();
            int both = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            window.setSystemUiVisibility(isLight ? window.getSystemUiVisibility() | both : window.getSystemUiVisibility() & ~both);
        }
    }
}
