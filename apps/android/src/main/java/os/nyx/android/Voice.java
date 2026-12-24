package os.nyx.android;

import android.content.Context;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.Consumer;

/** The phone's own voice, for reading aloud and for calls. It starts when it is needed for the first time. */
final class Voice {
    private final Context context;
    private final Consumer<JSONObject> tell;
    /** Says when she begins and when she stops. */
    Consumer<Boolean> onSpeaking = speaking -> { };
    private TextToSpeech speech;
    private boolean isReady;
    private boolean isBroken;
    private final List<Runnable> waiting = new ArrayList<>();
    private int inLine;

    Voice(Context context, Consumer<JSONObject> tell) {
        this.context = context;
        this.tell = tell;
    }

    private void whenReady(Runnable then) {
        if (isReady || isBroken) {
            then.run();
            return;
        }
        waiting.add(then);
        if (speech != null) return;
        speech = new TextToSpeech(context, status -> {
            isReady = status == TextToSpeech.SUCCESS;
            isBroken = !isReady;
            if (isReady) speech.setOnUtteranceProgressListener(new Progress());
            for (Runnable each : new ArrayList<>(waiting)) each.run();
            waiting.clear();
        });
    }

    void list() {
        whenReady(() -> {
            JSONArray found = new JSONArray();
            try {
                android.speech.tts.Voice usual = isReady ? speech.getDefaultVoice() : null;
                if (isReady && speech.getVoices() != null) {
                    for (android.speech.tts.Voice voice : speech.getVoices()) {
                        // The others would send her words to somebody else's server, or aren't there yet.
                        if (voice.isNetworkConnectionRequired() || voice.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) continue;
                        found.put(new JSONObject()
                            .put("id", voice.getName())
                            .put("name", voice.getLocale().getDisplayName() + " (" + voice.getName() + ")")
                            .put("lang", voice.getLocale().toLanguageTag())
                            .put("isDefault", voice.equals(usual)));
                    }
                }
                tell.accept(new JSONObject().put("about", "voices").put("voices", found));
            } catch (JSONException | RuntimeException problem) {
                // Without a list the page uses the usual voice.
            }
        });
    }

    void speak(JSONObject message) {
        int id = message.optInt("id");
        inLine += 1;
        whenReady(() -> {
            if (!isReady) {
                over(String.valueOf(id), "error");
                return;
            }
            String wanted = message.optString("voice");
            speech.setLanguage(Locale.forLanguageTag(message.optString("lang", "en")));
            try {
                for (android.speech.tts.Voice voice : speech.getVoices()) if (voice.getName().equals(wanted)) speech.setVoice(voice);
            } catch (RuntimeException problem) {
                // Some engines have no list.
            }
            speech.setSpeechRate((float) Math.max(0.3, Math.min(3, message.optDouble("rate", 1))));
            speech.setPitch((float) Math.max(0.5, Math.min(2, message.optDouble("pitch", 1))));
            String text = message.optString("text");
            int most = TextToSpeech.getMaxSpeechInputLength() - 1;
            if (speech.speak(text.substring(0, Math.min(most, text.length())), TextToSpeech.QUEUE_ADD, new Bundle(), String.valueOf(id)) != TextToSpeech.SUCCESS) over(String.valueOf(id), "error");
        });
    }

    void stop() {
        waiting.clear();
        inLine = 0;
        if (isReady) speech.stop();
        onSpeaking.accept(false);
    }

    void close() {
        waiting.clear();
        if (speech != null) speech.shutdown();
        isReady = false;
        isBroken = true;
    }

    private void say(String id, String step) {
        try {
            tell.accept(new JSONObject().put("about", "spoken").put("id", Integer.parseInt(id)).put("step", step));
        } catch (JSONException | NumberFormatException problem) {
            // Not one of ours.
        }
    }

    private void over(String id, String step) {
        say(id, step);
        inLine = Math.max(0, inLine - 1);
        if (inLine == 0) onSpeaking.accept(false);
    }

    private final class Progress extends UtteranceProgressListener {
        @Override
        public void onStart(String id) {
            context.getMainExecutor().execute(() -> {
                onSpeaking.accept(true);
                say(id, "start");
            });
        }

        @Override
        public void onDone(String id) {
            context.getMainExecutor().execute(() -> over(id, "end"));
        }

        @SuppressWarnings("deprecation")
        @Override
        public void onError(String id) {
            context.getMainExecutor().execute(() -> over(id, "error"));
        }
    }
}
