package os.nyx.android;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

/**
 * Captures the screen while the owner actively previews or shares it during a direct call.
 * Uses Android's MediaProjection foreground service and stops immediately on revocation or hang-up.
 */
public final class ScreenShareService extends Service {
    interface Listener {
        void onStarted(int sessionId);
        void onFrame(int sessionId, String dataUrl);
        void onStopped(int sessionId, boolean failed);
    }

    private static final String TAG = "NyxScreen";
    private static final String EXTRA_ID = "id";
    private static final String EXTRA_CODE = "code";
    private static final String EXTRA_DATA = "data";
    private static final int MAX_EDGE = 960;
    private static final int MAX_JPEG_BYTES = 140_000;
    private static final long MIN_FRAME_INTERVAL_MS = 800;

    private static volatile Listener activeListener;
    private static volatile boolean running;

    private final Object lock = new Object();
    private int currentSessionId;
    private boolean notifiedStop;
    private long lastFrameAt;
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private HandlerThread worker;

    static void start(Context context, int sessionId, int resultCode, Intent data, Listener listener) {
        activeListener = listener;
        running = true;
        Intent intent = new Intent(context, ScreenShareService.class)
            .putExtra(EXTRA_ID, sessionId)
            .putExtra(EXTRA_CODE, resultCode)
            .putExtra(EXTRA_DATA, data);
        try {
            context.startForegroundService(intent);
        } catch (RuntimeException problem) {
            running = false;
            Log.w(TAG, "Could not start screen sharing service", problem);
            listener.onStopped(sessionId, true);
        }
    }

    static void stop(Context context) {
        if (!running) return;
        running = false;
        try {
            context.stopService(new Intent(context, ScreenShareService.class));
        } catch (RuntimeException ignored) {
            // Service was already stopped or cannot be reached during teardown.
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        running = true;
        Alerts.makeChannels(this);
        try {
            startForeground(Alerts.SCREEN_ID, Alerts.line(this, R.string.screen_sharing), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } catch (RuntimeException problem) {
            running = false;
            Log.w(TAG, "Foreground screen capture refused", problem);
            notifyStopped(intent == null ? 0 : intent.getIntExtra(EXTRA_ID, 0), true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent == null) {
            running = false;
            stopSelf();
            return START_NOT_STICKY;
        }
        int sessionId = intent.getIntExtra(EXTRA_ID, 0);
        int resultCode = intent.getIntExtra(EXTRA_CODE, 0);
        Intent grant = readGrant(intent);
        if (sessionId <= 0 || grant == null) {
            running = false;
            notifyStopped(sessionId, true);
            stopSelf();
            return START_NOT_STICKY;
        }
        teardown(false);
        beginCapture(sessionId, resultCode, grant);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        teardown(true);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private static Intent readGrant(Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(EXTRA_DATA, Intent.class);
        }
        return readGrantLegacy(intent);
    }

    @SuppressWarnings("deprecation")
    private static Intent readGrantLegacy(Intent intent) {
        return intent.getParcelableExtra(EXTRA_DATA);
    }

    private void beginCapture(int sessionId, int resultCode, Intent grant) {
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        MediaProjection nextProjection = manager == null ? null : manager.getMediaProjection(resultCode, grant);
        if (nextProjection == null) {
            notifyStopped(sessionId, true);
            stopSelf();
            return;
        }
        DisplayMetrics metrics = getResources().getDisplayMetrics();
        int rawWidth = Math.max(2, metrics.widthPixels);
        int rawHeight = Math.max(2, metrics.heightPixels);
        float scale = Math.min(1f, (float) MAX_EDGE / Math.max(rawWidth, rawHeight));
        int width = Math.max(2, Math.round(rawWidth * scale) & ~1);
        int height = Math.max(2, Math.round(rawHeight * scale) & ~1);
        int density = Math.max(1, metrics.densityDpi);

        HandlerThread thread = new HandlerThread("nyx-screen");
        thread.start();
        Handler handler = new Handler(thread.getLooper());
        ImageReader nextReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);

        synchronized (lock) {
            currentSessionId = sessionId;
            notifiedStop = false;
            lastFrameAt = 0;
            worker = thread;
            reader = nextReader;
            projection = nextProjection;
        }

        nextProjection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                teardown(true);
                stopSelf();
            }
        }, handler);

        nextReader.setOnImageAvailableListener(available -> captureFrame(sessionId, available, width, height), handler);
        try {
            VirtualDisplay nextDisplay = nextProjection.createVirtualDisplay(
                "nyx-screen",
                width,
                height,
                density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                nextReader.getSurface(),
                null,
                handler
            );
            synchronized (lock) {
                display = nextDisplay;
            }
            Listener listener = activeListener;
            if (listener != null) listener.onStarted(sessionId);
        } catch (RuntimeException problem) {
            Log.w(TAG, "Failed to create virtual display", problem);
            teardown(false);
            notifyStopped(sessionId, true);
            stopSelf();
        }
    }

    private void captureFrame(int sessionId, ImageReader source, int width, int height) {
        try (Image image = source.acquireLatestImage()) {
            if (image == null) return;
            long now = SystemClock.elapsedRealtime();
            synchronized (lock) {
                if (currentSessionId != sessionId) return;
                if (lastFrameAt != 0 && now - lastFrameAt < MIN_FRAME_INTERVAL_MS) return;
                lastFrameAt = now;
            }
            Image.Plane[] planes = image.getPlanes();
            if (planes.length == 0) return;
            ByteBuffer buffer = planes[0].getBuffer();
            int pixelStride = planes[0].getPixelStride();
            int rowStride = planes[0].getRowStride();
            int rowPadding = rowStride - pixelStride * width;
            int paddedWidth = width + Math.max(0, rowPadding / Math.max(1, pixelStride));
            Bitmap padded = Bitmap.createBitmap(paddedWidth, height, Bitmap.Config.ARGB_8888);
            Bitmap cropped = null;
            try {
                padded.copyPixelsFromBuffer(buffer);
                Bitmap target = paddedWidth == width ? padded : (cropped = Bitmap.createBitmap(padded, 0, 0, width, height));
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                target.compress(Bitmap.CompressFormat.JPEG, 72, out);
                if (out.size() > MAX_JPEG_BYTES) {
                    out.reset();
                    target.compress(Bitmap.CompressFormat.JPEG, 55, out);
                }
                if (out.size() == 0 || out.size() > MAX_JPEG_BYTES) return;
                String url = "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                Listener listener = activeListener;
                if (listener != null) listener.onFrame(sessionId, url);
            } finally {
                if (cropped != null) cropped.recycle();
                padded.recycle();
            }
        } catch (RuntimeException problem) {
            Log.w(TAG, "Skipping screen frame", problem);
        }
    }

    private void teardown(boolean notify) {
        int endedId;
        boolean shouldNotify;
        VirtualDisplay oldDisplay;
        ImageReader oldReader;
        MediaProjection oldProjection;
        HandlerThread oldWorker;
        synchronized (lock) {
            endedId = currentSessionId;
            shouldNotify = notify && endedId > 0 && !notifiedStop;
            if (shouldNotify) notifiedStop = true;
            currentSessionId = 0;
            oldDisplay = display;
            oldReader = reader;
            oldProjection = projection;
            oldWorker = worker;
            display = null;
            reader = null;
            projection = null;
            worker = null;
        }
        if (oldReader != null) {
            oldReader.setOnImageAvailableListener(null, null);
            oldReader.close();
        }
        if (oldDisplay != null) oldDisplay.release();
        if (oldProjection != null) oldProjection.stop();
        if (oldWorker != null) oldWorker.quitSafely();
        if (shouldNotify) notifyStopped(endedId, false);
    }

    private static void notifyStopped(int sessionId, boolean failed) {
        Listener listener = activeListener;
        if (listener != null && sessionId > 0) listener.onStopped(sessionId, failed);
    }
}
