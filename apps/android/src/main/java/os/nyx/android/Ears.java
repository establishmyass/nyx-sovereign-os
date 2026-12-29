package os.nyx.android;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.function.Consumer;

/**
 * Speech to text by the phone itself. The page uses it only when her server has no speech service, as it does in Chrome.
 * The phone's service hears one sentence at a time, so this starts it again until the page has enough.
 */
final class Ears implements RecognitionListener {
    private final Context context;
    private final Consumer<JSONObject> tell;
    private final Handler later = new Handler(Looper.getMainLooper());
    private SpeechRecognizer recognizer;
    private Intent wanted;
    private int id = -1;
    private boolean goesOn;
    private boolean isSending;
    /** She is speaking, and would hear herself. */
    private boolean isResting;
    private int problems;

    Ears(Context context, Consumer<JSONObject> tell) {
        this.context = context;
        this.tell = tell;
    }

    static boolean canListen(Context context) {
        return SpeechRecognizer.isRecognitionAvailable(context);
    }

    void listen(JSONObject message, boolean isAllowed) {
        if (id != -1) {
            // Its last words would come under the new number.
            if (recognizer != null) {
                try { recognizer.cancel(); } catch (RuntimeException ignored) { }
            }
            end();
        }
        id = message.optInt("id");
        if (!isAllowed) {
            say("error", "not-allowed");
            end();
            return;
        }
        goesOn = message.optBoolean("continuous");
        isSending = message.optBoolean("interim");
        problems = 0;
        wanted = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, message.optString("lang", "en-US"))
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, isSending)
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, BuildConfig.APPLICATION_ID);
        try {
            if (recognizer == null) {
                recognizer = SpeechRecognizer.createSpeechRecognizer(context);
                recognizer.setRecognitionListener(this);
            }
            say("start", null);
            if (!isResting) recognizer.startListening(wanted);
        } catch (RuntimeException problem) {
            say("error", "service-not-allowed");
            end();
        }
    }

    void stop(int which, boolean drop) {
        if (which != id || id == -1) return;
        goesOn = false;
        later.removeCallbacksAndMessages(null);
        if (recognizer == null) {
            end();
            return;
        }
        // The last words still come, and then the end.
        if (!drop && !isResting) {
            try {
                recognizer.stopListening();
                // Between two sentences the phone has nothing to say any more.
                later.postDelayed(() -> { if (which == id) end(); }, 2500);
                return;
            } catch (RuntimeException ignored) {
                // Fall through and end cleanly.
            }
        }
        try { recognizer.cancel(); } catch (RuntimeException ignored) { }
        end();
    }

    void stopAll() {
        if (id != -1) stop(id, true);
    }

    void rest(boolean speaking) {
        if (isResting == speaking) return;
        isResting = speaking;
        if (id == -1 || recognizer == null) return;
        try {
            if (speaking) recognizer.cancel();
            else if (wanted != null) recognizer.startListening(wanted);
        } catch (RuntimeException ignored) {
            end();
        }
    }

    void close() {
        id = -1;
        later.removeCallbacksAndMessages(null);
        SpeechRecognizer old = recognizer;
        recognizer = null;
        if (old != null) {
            try { old.destroy(); } catch (RuntimeException ignored) { }
        }
    }

    private void end() {
        later.removeCallbacksAndMessages(null);
        say("end", null);
        id = -1;
    }

    private void again() {
        if (id == -1 || isResting) return;
        if (goesOn) later.postDelayed(() -> {
            if (id != -1 && goesOn && !isResting && recognizer != null && wanted != null) {
                try {
                    recognizer.startListening(wanted);
                } catch (RuntimeException ignored) {
                    say("error", "service-not-allowed");
                    end();
                }
            }
        }, 150);
        else end();
    }

    private void say(String step, String error) {
        try {
            tell.accept(new JSONObject().put("about", "speech").put("id", id).put("step", step).put("error", error));
        } catch (JSONException problem) {
            throw new IllegalStateException(problem);
        }
    }

    private void sayWords(Bundle results, boolean isFinal) {
        ArrayList<String> found = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (id == -1 || found == null || found.isEmpty() || found.get(0).isBlank()) return;
        try {
            // A space, because the page puts the sentences together.
            tell.accept(new JSONObject().put("about", "speech").put("id", id).put("step", "result").put("text", found.get(0) + (isFinal ? " " : "")).put("isFinal", isFinal));
        } catch (JSONException problem) {
            throw new IllegalStateException(problem);
        }
    }

    @Override
    public void onPartialResults(Bundle results) {
        if (isSending) sayWords(results, false);
    }

    @Override
    public void onResults(Bundle results) {
        problems = 0;
        sayWords(results, true);
        again();
    }

    @Override
    public void onError(int error) {
        if (id == -1 || isResting) return;
        boolean isSilence = error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT;
        problems += isSilence ? 0 : 1;
        if (goesOn && problems < 3) {
            again();
            return;
        }
        say("error", isSilence ? "no-speech" : error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ? "not-allowed" : error == SpeechRecognizer.ERROR_NETWORK || error == SpeechRecognizer.ERROR_NETWORK_TIMEOUT ? "network" : "service-not-allowed");
        end();
    }

    @Override
    public void onReadyForSpeech(Bundle about) { }

    @Override
    public void onBeginningOfSpeech() { }

    @Override
    public void onRmsChanged(float loudness) { }

    @Override
    public void onBufferReceived(byte[] sound) { }

    @Override
    public void onEndOfSpeech() { }

    @Override
    public void onEvent(int type, Bundle about) { }
}
