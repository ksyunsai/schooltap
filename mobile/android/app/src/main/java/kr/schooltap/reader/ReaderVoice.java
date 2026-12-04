package kr.schooltap.reader;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import java.util.ArrayDeque;
import java.util.Locale;
import java.util.UUID;

/** One ordered speech queue for the foreground vehicle terminal. */
final class ReaderVoice {
    interface Result { void finish(String id, String outcome); }

    private static final class Line {
        final String id, text;
        final String utterance = UUID.randomUUID().toString();
        final Locale language;
        Line(String id, String text, Locale language) {
            this.id = id;
            this.text = text;
            this.language = language;
        }
    }

    private final Context context;
    private final Result result;
    private final AudioManager audio;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ArrayDeque<Line> queue = new ArrayDeque<>();
    private final AudioAttributes attributes = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
    private final AudioManager.OnAudioFocusChangeListener focusChange = change -> {
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) cancel();
    };
    private final Runnable initTimeout = this::initializationFailed;
    private final Runnable speechTimeout = () -> failQueue("OperationError");
    private AudioFocusRequest focusRequest;
    private TextToSpeech engine;
    private boolean ready, focused;
    private int generation;
    private Line current;

    ReaderVoice(Context context, Result result) {
        this.context = context.getApplicationContext();
        this.result = result;
        audio = context.getSystemService(AudioManager.class);
    }

    void speak(String id, String language, String text) {
        Locale locale = "ko-KR".equals(language) ? Locale.KOREA : "en-US".equals(language) ? Locale.US : null;
        if (locale == null || text.trim().isEmpty() || text.length() > 160 || text.matches("(?s).*\\p{Cc}.*")) {
            result.finish(id, "NotSupportedError");
            return;
        }
        if (queue.size() >= 24) { result.finish(id, "OperationError"); return; }
        queue.addLast(new Line(id, text, locale));
        if (engine == null) {
            final int ticket = ++generation;
            main.postDelayed(initTimeout, 8000);
            try {
                engine = new TextToSpeech(context, status -> main.post(() -> initialized(ticket, status)));
            } catch (RuntimeException unavailable) { initializationFailed(); }
        } else if (ready) {
            speakNext();
        }
    }

    private void initialized(int ticket, int status) {
        if (ticket != generation || engine == null) return;
        main.removeCallbacks(initTimeout);
        if (status != TextToSpeech.SUCCESS) { initializationFailed(); return; }
        engine.setAudioAttributes(attributes);
        engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String id) { }
            @Override public void onDone(String id) { ended(id, "done"); }
            @Override public void onError(String id) { ended(id, "OperationError"); }
            @Override public void onStop(String id, boolean interrupted) { ended(id, "AbortError"); }
        });
        ready = true;
        speakNext();
    }

    private void initializationFailed() {
        failQueue("NotSupportedError");
        closeEngine();
    }

    private void ended(String utterance, String outcome) {
        main.post(() -> {
            if (current != null && current.utterance.equals(utterance)) {
                main.removeCallbacks(speechTimeout);
                result.finish(current.id, outcome);
                current = null;
                speakNext();
            }
        });
    }

    private void speakNext() {
        if (current != null || !ready) return;
        while (!queue.isEmpty()) {
            Line line = queue.removeFirst();
            try {
                if (engine.setLanguage(line.language) < TextToSpeech.LANG_AVAILABLE) {
                    result.finish(line.id, "NotSupportedError");
                    continue;
                }
                if (!takeFocus()) {
                    result.finish(line.id, "NotAllowedError");
                    continue;
                }
                current = line;
                if (engine.speak(line.text, TextToSpeech.QUEUE_ADD, null, line.utterance) == TextToSpeech.SUCCESS) {
                    main.postDelayed(speechTimeout, 20000);
                    return;
                }
            } catch (RuntimeException unavailable) { /* Report failure to the reader. */ }
            current = null;
            result.finish(line.id, "OperationError");
        }
        abandonFocus();
    }

    private boolean takeFocus() {
        if (focused || audio == null) return focused;
        int response;
        if (Build.VERSION.SDK_INT >= 26) {
            focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(attributes).setOnAudioFocusChangeListener(focusChange, main).build();
            response = audio.requestAudioFocus(focusRequest);
        } else {
            response = audio.requestAudioFocus(focusChange, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
        }
        focused = response == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        return focused;
    }

    private void abandonFocus() {
        if (!focused || audio == null) return;
        focused = false;
        if (Build.VERSION.SDK_INT >= 26) audio.abandonAudioFocusRequest(focusRequest);
        else audio.abandonAudioFocus(focusChange);
        focusRequest = null;
    }

    private void failQueue(String outcome) {
        main.removeCallbacks(speechTimeout);
        if (current != null) {
            if (engine != null) engine.stop();
            result.finish(current.id, outcome);
            current = null;
        }
        while (!queue.isEmpty()) result.finish(queue.removeFirst().id, outcome);
        abandonFocus();
    }

    void cancel() { failQueue("AbortError"); }
    void close() { cancel(); closeEngine(); }

    private void closeEngine() {
        main.removeCallbacks(initTimeout);
        generation++;
        ready = false;
        if (engine != null) { engine.shutdown(); engine = null; }
    }
}
