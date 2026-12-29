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
import java.util.function.Consumer;

/** An explicitly selected offline backup for the speech service. */
final class Voice {
    private final Context context;
    private final Consumer<JSONObject> tell;
    /** Indicates when playback begins and ends. */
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
        try {
            speech = new TextToSpeech(context, status -> context.getMainExecutor().execute(() -> {
                if (isBroken || speech == null) {
                    waiting.clear();
                    return;
                }
                isReady = status == TextToSpeech.SUCCESS;
                isBroken = !isReady;
                if (isReady) {
                    try {
                        speech.setOnUtteranceProgressListener(new Progress());
                    } catch (RuntimeException problem) {
                        isReady = false;
                        isBroken = true;
                    }
                }
                List<Runnable> pending = new ArrayList<>(waiting);
                waiting.clear();
                for (Runnable each : pending) each.run();
            }));
        } catch (RuntimeException problem) {
            isBroken = true;
            List<Runnable> pending = new ArrayList<>(waiting);
            waiting.clear();
            for (Runnable each : pending) each.run();
        }
    }

    private static boolean offline(android.speech.tts.Voice voice) {
        if (voice == null || voice.isNetworkConnectionRequired()) return false;
        java.util.Set<String> features = voice.getFeatures();
        return features == null || !features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED);
    }

    /** An engine can lose a voice pack or change its default after the settings page closes. */
    private boolean selectBackup(String wanted) {
        if (speech == null) return false;
        try {
            if (speech.getVoices() == null) return false;
            for (android.speech.tts.Voice voice : speech.getVoices()) {
                if (!offline(voice) || !wanted.equals(voice.getName())) continue;
                if (speech.setVoice(voice) != TextToSpeech.SUCCESS) return false;
                android.speech.tts.Voice selected = speech.getVoice();
                return offline(selected) && wanted.equals(selected.getName());
            }
        } catch (RuntimeException problem) {
            // A missing or failed engine must not fall through to a network voice.
            return false;
        }
        return false;
    }

    void list() {
        whenReady(() -> {
            JSONArray found = new JSONArray();
            try {
                android.speech.tts.Voice usual = isReady && speech != null ? speech.getDefaultVoice() : null;
                if (isReady && speech != null && speech.getVoices() != null) {
                    for (android.speech.tts.Voice voice : speech.getVoices()) {
                        if (!offline(voice)) continue;
                        found.put(new JSONObject()
                            .put("id", voice.getName())
                            .put("name", voice.getLocale().getDisplayName() + " (" + voice.getName() + ")")
                            .put("lang", voice.getLocale().toLanguageTag())
                            .put("isDefault", voice.equals(usual)));
                    }
                }
                tell.accept(new JSONObject().put("about", "voices").put("voices", found));
            } catch (JSONException | RuntimeException problem) {
                // Without a list, the app cannot select a backup.
            }
        });
    }

    void speak(JSONObject message) {
        int id = message.optInt("id");
        String wanted = message.optString("voice");
        if (wanted.isEmpty()) {
            say(String.valueOf(id), "error");
            return;
        }
        inLine += 1;
        whenReady(() -> {
            if (!isReady || speech == null || !selectBackup(wanted)) {
                over(String.valueOf(id), "error");
                return;
            }
            try {
                speech.setSpeechRate((float) Math.max(0.3, Math.min(3, message.optDouble("rate", 1))));
                speech.setPitch((float) Math.max(0.5, Math.min(2, message.optDouble("pitch", 1))));
                String text = message.optString("text");
                int most = Math.max(1, TextToSpeech.getMaxSpeechInputLength() - 1);
                if (speech.speak(text.substring(0, Math.min(most, text.length())), TextToSpeech.QUEUE_ADD, new Bundle(), String.valueOf(id)) != TextToSpeech.SUCCESS) {
                    over(String.valueOf(id), "error");
                }
            } catch (RuntimeException problem) {
                over(String.valueOf(id), "error");
            }
        });
    }

    void stop() {
        waiting.clear();
        inLine = 0;
        if (isReady && speech != null) {
            try {
                speech.stop();
            } catch (RuntimeException ignored) {
                // Engine already detached or failed.
            }
        }
        onSpeaking.accept(false);
    }

    void close() {
        waiting.clear();
        TextToSpeech old = speech;
        speech = null;
        isReady = false;
        isBroken = true;
        if (old != null) {
            try {
                old.shutdown();
            } catch (RuntimeException ignored) {
                // Ignore teardown failures on broken TTS services.
            }
        }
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
