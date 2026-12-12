// Pippen voice's browser module: registers the local speech provider (`pocket.speech`) once set up, and provides the
// owner's setup sheet. Audio streams as raw 24 kHz PCM16 mono chunks from `/api/x/pippen-voice/speak`, plays gaplessly
// via Web Audio, reports live RMS levels (~30 Hz) to `onlevel`, and stops immediately on abort.
import { Confirm } from "/model-confirm.js";

export const pocketApi = 2;

const LEVEL_INTERVAL_MS = 33;
const LEVEL_WINDOW_SEC = 0.035;
const FIRST_CHUNK_LEAD_SEC = 0.02;
const SUSPENDED_TIMEOUT_MS = 1500;
/** With no audio from the server for this long, the reply fails rather than waiting forever. */
const FIRST_AUDIO_TIMEOUT_MS = 20_000;
/** Once all audio is scheduled, playback must end within this margin of its scheduled end. */
const END_MARGIN_MS = 3000;
/** Once audio has started, a stream that sends nothing more for this long is treated as ended. */
const STALL_TIMEOUT_MS = 8000;
// Phones grant sound only to some gestures (a release, not a press, on Android), so listen to both.
const GESTURE_EVENTS = [
    "pointerdown",
    "pointerup",
    "touchstart",
    "touchend",
    "mouseup",
    "keydown",
    "click",
];

/** Sets the iOS audio session type (Safari 16.4 and later); does nothing elsewhere. */
function setAudioSession(type) {
    try {
        if (navigator.audioSession && navigator.audioSession.type !== type) {
            navigator.audioSession.type = type;
        }
    } catch {
        // Not supported here.
    }
}

/** Fetch a PCM16LE speech stream from the server, buffering chunks until a playback consumer attaches. */
function startSpeechFetch(text, { queue = false } = {}) {
    const controller = new AbortController();
    const entry = {
        text,
        controller,
        sampleRate: 24_000,
        chunks: [],
        done: false,
        error: null,
        aborted: false,
        consumer: null,
        abort() {
            if (this.aborted) {
                return;
            }

            this.aborted = true;
            controller.abort();
        },
        attach(consumer) {
            this.consumer = consumer;

            for (const chunk of this.chunks) {
                if (this.aborted) {
                    return;
                }

                consumer.onChunk(chunk, this.sampleRate);
            }

            this.chunks.length = 0;

            if (this.error !== null) {
                consumer.onError(this.error);
            } else if (this.done) {
                consumer.onDone();
            }
        },
    };

    const fail = (error) => {
        entry.error = error instanceof Error ? error : new Error(String(error));

        if (entry.consumer !== null) {
            entry.consumer.onError(entry.error);
        }
    };

    const finish = () => {
        entry.done = true;

        if (entry.consumer !== null) {
            entry.consumer.onDone();
        }
    };

    (async () => {
        let response;

        try {
            response = await fetch("/api/x/pippen-voice/speak", {
                method: "POST",
                headers: {
                    "X-Pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify(queue ? { text, queue: true } : { text }),
                signal: controller.signal,
            });
        } catch (error) {
            if (entry.aborted || error?.name === "AbortError") {
                finish();

                return;
            }

            fail(error);

            return;
        }

        if (entry.aborted) {
            response.body?.cancel().catch(() => {});
            finish();

            return;
        }

        if (!response.ok) {
            let message = `HTTP ${response.status}`;

            try {
                const body = await response.text();
                const parsed = body ? JSON.parse(body) : {};

                if (typeof parsed.error === "string" && parsed.error !== "") {
                    message = parsed.error;
                }
            } catch {
                // Keep HTTP status fallback.
            }

            fail(new Error(message));

            return;
        }

        entry.sampleRate = Number(response.headers.get("x-sample-rate")) || 24_000;

        if (!response.body) {
            finish();

            return;
        }

        const reader = response.body.getReader();

        try {
            for (;;) {
                const { done, value } = await reader.read();

                if (entry.aborted) {
                    reader.cancel().catch(() => {});
                    finish();

                    return;
                }

                if (done) {
                    break;
                }

                if (value && value.byteLength > 0) {
                    if (entry.consumer !== null) {
                        entry.consumer.onChunk(value, entry.sampleRate);
                    } else {
                        entry.chunks.push(value);
                    }
                }
            }
        } catch (error) {
            if (entry.aborted || error?.name === "AbortError") {
                finish();

                return;
            }

            fail(error);

            return;
        } finally {
            reader.releaseLock();
        }

        finish();
    })();

    return entry;
}

/** Stream raw PCM16LE mono audio from the server and play it gaplessly with Web Audio. */
async function playSpokenReply(text, options, runtime) {
    const { signal, onlevel } = options ?? {};

    if (signal?.aborted) {
        return;
    }

    const trimmed = String(text ?? "").trim();

    if (trimmed === "") {
        return;
    }

    const ctx = runtime.ensureAudioContext();

    // iOS: while speaking, a "playback" session plays through the speaker and ignores the silent switch. Dictation
    // needs "play-and-record", so the session goes back to "auto" when the reply ends.
    setAudioSession("playback");

    if (ctx.state !== "running") {
        ctx.resume().catch(() => {});
    }

    const stream = runtime.takePrefetch(trimmed) ?? startSpeechFetch(trimmed);
    const sources = new Set();
    const timeline = [];
    let nextTime = 0;
    let carry = null;
    let stopped = false;
    let streamDone = false;

    let resolveDone = () => {};

    let rejectDone = () => {};

    const donePromise = new Promise((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
    });

    const clockAtStart = ctx.currentTime;
    let gotAudio = false;
    let endTimer = null;
    let stallTimer = null;

    const fail = (message, name) => {
        if (!stopped) {
            const error = new Error(message);

            if (name !== undefined) {
                error.name = name;
            }

            cleanup();
            rejectDone(error);
        }
    };

    // A context that is not running, or whose clock does not move, plays nothing and never ends: say so instead.
    const suspendedTimer = setTimeout(() => {
        if (ctx.state !== "running" || ctx.currentTime - clockAtStart < 0.2) {
            fail("Tap to allow sound", "NotAllowedError");
        }
    }, SUSPENDED_TIMEOUT_MS);
    const firstAudioTimer = setTimeout(() => {
        if (!gotAudio) {
            fail("The voice sent no audio");
        }
    }, FIRST_AUDIO_TIMEOUT_MS);

    const levelTimer =
        typeof onlevel === "function"
            ? setInterval(() => {
                  if (stopped) {
                      return;
                  }

                  const now = ctx.currentTime;

                  while (timeline.length > 0 && timeline[0].end < now - 0.1) {
                      timeline.shift();
                  }

                  const winStart = now - LEVEL_WINDOW_SEC;
                  let sumSq = 0;
                  let count = 0;

                  for (const item of timeline) {
                      if (item.end <= winStart) {
                          continue;
                      }

                      if (item.start >= now) {
                          break;
                      }

                      const from = Math.max(
                          0,
                          Math.floor((winStart - item.start) * item.sampleRate),
                      );
                      const to = Math.min(
                          item.samples.length,
                          Math.ceil((now - item.start) * item.sampleRate),
                      );

                      for (let i = from; i < to; i++) {
                          const sample = item.samples[i];

                          sumSq += sample * sample;
                          count++;
                      }
                  }

                  if (count === 0) {
                      onlevel(0);
                  } else {
                      const rms = Math.sqrt(sumSq / count);

                      // Scale typical speech RMS (~0.02–0.25) smoothly into 0..1.
                      onlevel(Math.min(1, rms * 4));
                  }
              }, LEVEL_INTERVAL_MS)
            : null;

    const cleanup = () => {
        if (stopped) {
            return;
        }

        stopped = true;
        setAudioSession("auto");
        clearTimeout(suspendedTimer);
        clearTimeout(firstAudioTimer);
        clearTimeout(endTimer);
        clearTimeout(stallTimer);
        runtime.active.delete(stopNow);

        if (signal) {
            signal.removeEventListener("abort", stopNow);
        }

        if (levelTimer !== null) {
            clearInterval(levelTimer);
        }

        if (typeof onlevel === "function") {
            onlevel(0);
        }

        stream.abort();

        for (const source of sources) {
            source.onended = null;

            try {
                source.stop();
            } catch {
                // Already stopped.
            }

            try {
                source.disconnect();
            } catch {
                // Already disconnected.
            }
        }

        sources.clear();
        timeline.length = 0;
    };

    const stopNow = () => {
        runtime.cancelPrefetch();
        cleanup();
        resolveDone();
    };

    const maybeFinish = () => {
        if (!stopped && streamDone && sources.size === 0) {
            cleanup();
            resolveDone();

            return;
        }

        // Everything is scheduled: if the sources never report their end, finish anyway after their scheduled end.
        if (!stopped && streamDone && endTimer === null) {
            const wait = Math.max(0, (nextTime - ctx.currentTime) * 1000) + END_MARGIN_MS;

            endTimer = setTimeout(() => {
                if (!stopped) {
                    cleanup();
                    resolveDone();
                }
            }, wait);
        }
    };

    runtime.active.add(stopNow);

    if (signal) {
        signal.addEventListener("abort", stopNow, { once: true });
    }

    const schedulePcm16 = (bytes, sampleRate) => {
        if (stopped || bytes.byteLength === 0) {
            return;
        }

        gotAudio = true;
        // A stream that stalls without closing must not keep the reply "speaking" forever: end it, play what came.
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
            stallTimer = null;

            if (!stopped && !streamDone) {
                stream.abort();
                streamDone = true;
                maybeFinish();
            }
        }, STALL_TIMEOUT_MS);
        let combined = bytes;

        if (carry !== null) {
            combined = new Uint8Array(1 + bytes.byteLength);
            combined[0] = carry;
            combined.set(bytes, 1);
            carry = null;
        }

        let evenLength = combined.byteLength;

        if (evenLength % 2 === 1) {
            carry = combined[evenLength - 1];
            evenLength -= 1;
        }

        if (evenLength === 0) {
            return;
        }

        const sampleCount = evenLength / 2;
        const samples = new Float32Array(sampleCount);
        const view = new DataView(combined.buffer, combined.byteOffset, evenLength);

        for (let i = 0; i < sampleCount; i++) {
            samples[i] = view.getInt16(i * 2, true) / 32768;
        }

        const audioBuffer = ctx.createBuffer(1, sampleCount, sampleRate);

        audioBuffer.copyToChannel(samples, 0);

        const source = ctx.createBufferSource();

        source.buffer = audioBuffer;
        source.connect(ctx.destination);

        if (ctx.state !== "running") {
            ctx.resume().catch(() => {});
        }

        const now = ctx.currentTime;
        const startAt = nextTime === 0 ? now + FIRST_CHUNK_LEAD_SEC : Math.max(now, nextTime);
        const endAt = startAt + audioBuffer.duration;

        nextTime = endAt;
        sources.add(source);
        timeline.push({ start: startAt, end: endAt, samples, sampleRate });

        source.onended = () => {
            sources.delete(source);
            maybeFinish();
        };

        source.start(startAt);
    };

    stream.attach({
        onChunk: (value, sampleRate) => {
            if (!stopped) {
                schedulePcm16(value, sampleRate);
            }
        },
        onDone: () => {
            if (stopped) {
                return;
            }

            streamDone = true;
            clearTimeout(stallTimer);
            maybeFinish();
        },
        onError: (error) => {
            if (stopped || signal?.aborted || error?.name === "AbortError") {
                stopNow();

                return;
            }

            cleanup();
            rejectDone(error instanceof Error ? error : new Error(String(error)));
        },
    });

    return donePromise;
}

// Long text lives in strings: the formatter would break it across lines inside a template, where htm can drop
// the space at a line break.
/** What the setup sheet says Pippen voice does. */
const SETUP_ABOUT =
    "Synthesizes PiP's spoken replies locally on this server; audio stays in memory with no network use after setup.";

/** The setup sheet's credits and licences. */
const SETUP_CREDITS =
    "Pippen 18.2M voice model (~38 MB, CC-BY-4.0; derived from kyutai/pocket-tts-without-voice-cloning and kyutai/mimi, fine-tuned on synthetic speech from openbmb/VoxCPM2 and Qwen/Qwen3-TTS-12Hz-1.7B-Base, Apache-2.0) via ONNX Runtime (MIT), SHA-256 verified.";

const REMOVE_WORDS =
    "This deletes the Pippen voice engine and model from this server. No one can use Pippen voice until you download the model again.";

export default function setup(pocket) {
    const { html, useEffect, useRef, useState } = pocket;
    const owner = pocket.me()?.role === "owner";
    /** Active playback stop callbacks: a reload or disable stops them at once. */
    const active = new Set();
    /** Single shared AudioContext, unlocked inside user gestures and reused across replies. */
    let sharedCtx = null;
    /** Pre-fetched second part started while an acknowledgement is still playing. */
    let prefetched = null;
    let status = null;
    let added = null;
    let preparing = false;
    const listeners = new Set();

    const cancelPrefetch = () => {
        if (prefetched !== null) {
            const current = prefetched;

            prefetched = null;
            current.abort();
        }
    };

    const takePrefetch = (text) => {
        if (prefetched === null) {
            return null;
        }

        const current = prefetched;

        prefetched = null;

        if (current.text === text && !current.aborted) {
            return current;
        }

        current.abort();

        return null;
    };

    const ensureAudioContext = () => {
        if (sharedCtx !== null && sharedCtx.state !== "closed") {
            return sharedCtx;
        }

        const AudioCtx = window.AudioContext || window.webkitAudioContext;

        if (typeof AudioCtx !== "function") {
            throw new Error("This browser does not support Web Audio playback.");
        }

        sharedCtx = new AudioCtx();

        return sharedCtx;
    };

    const unlockAudio = () => {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;

        if (typeof AudioCtx !== "function") {
            return;
        }

        try {
            const ctx = ensureAudioContext();

            if (ctx.state !== "running") {
                ctx.resume().catch(() => {});
            }

            // iOS unlocks a context only once it has played something inside a gesture: one silent sample.
            const primer = ctx.createBufferSource();

            primer.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
            primer.connect(ctx.destination);
            primer.start(0);
        } catch {
            // AudioContext unavailable in this environment.
        }
    };

    const onUserGesture = () => {
        if (status?.state === "ready" && (sharedCtx === null || sharedCtx.state !== "running")) {
            unlockAudio();
        }
    };

    for (const type of GESTURE_EVENTS) {
        window.addEventListener(type, onUserGesture, { capture: true, passive: true });
    }

    const runtime = { active, ensureAudioContext, takePrefetch, cancelPrefetch };

    const prepare = (text, options) => {
        if (status?.state !== "ready") {
            return;
        }

        if (options?.prefetch === true) {
            cancelPrefetch();

            const trimmed = String(text ?? "").trim();

            if (trimmed !== "") {
                prefetched = startSpeechFetch(trimmed, { queue: true });
            }

            return;
        }

        if (preparing) {
            return;
        }

        preparing = true;
        pocket
            .api("prepare", {})
            .catch(() => {})
            .finally(() => {
                preparing = false;
            });
    };

    const apply = (next) => {
        status = next;

        if (typeof pocket.speech === "function") {
            if (status?.state === "ready" && added === null) {
                added = pocket.speech({
                    id: "pippen-voice",
                    label: "Pippen",
                    speak: (text, options) => playSpokenReply(text, options, runtime),
                    prepare,
                    unlock: unlockAudio,
                });
            } else if (status?.state !== "ready" && added !== null) {
                added.remove();
                added = null;
            }
        }

        for (const listener of listeners) {
            listener(status);
        }
    };

    pocket.on("status", apply);
    pocket.api("status").then(apply, () => {});
    pocket.onDispose(() => {
        for (const type of GESTURE_EVENTS) {
            window.removeEventListener(type, onUserGesture, { capture: true });
        }

        for (const stop of [...active]) {
            stop();
        }

        cancelPrefetch();

        if (sharedCtx !== null) {
            const ctx = sharedCtx;

            sharedCtx = null;
            ctx.close().catch(() => {});
        }
    });

    if (!owner) {
        return;
    }

    function Setup() {
        const [shown, setShown] = useState(status);
        const [error, setError] = useState(null);
        const [removing, setRemoving] = useState(null);
        const root = useRef(null);
        // Set when the person starts setup here: its progress and its end then keep the focus in the sheet.
        const started = useRef(false);

        useEffect(() => {
            listeners.add(setShown);

            return () => listeners.delete(setShown);
        }, []);
        useEffect(() => {
            const box = root.current;
            const active = document.activeElement;

            if (
                !started.current ||
                !box ||
                (active && active !== document.body && !box.contains(active))
            ) {
                return;
            }

            if (shown?.state === "failed") {
                box.querySelector(".setup-action")?.focus();
            } else if (!box.contains(active)) {
                // The action button gave way to progress: the progress words take the focus.
                box.querySelector(".setup-detail")?.focus();
            }

            if (shown?.state === "ready") {
                started.current = false;
            }
        }, [shown?.state]);

        const act = (method) => {
            setError(null);

            return pocket
                .api("setup", method === "POST" ? {} : undefined, { method })
                .then(apply, (failure) => setError(failure.message));
        };

        if (shown === null) {
            return html`<${pocket.Loader} label="Pippen voice" />`;
        }

        const { state, detail, updateAvailable, latestVersion, updateError } = shown;
        const asking = removing === shown;
        const pending = removing === "pending";

        return html`<div class="pippen-voice-setup" ref=${root}>
            <p>${SETUP_ABOUT}</p>
            <div class="setting">
                <div class="grow">
                    <div class="small">Voice engine and model</div>
                    <div
                        class=${`small setup-detail ${state === "failed" ? "warn" : "muted"}`}
                        tabindex="-1"
                        role="status"
                    >
                        ${detail}
                    </div>
                </div>
                ${
                    state === "installing"
                        ? html`<${pocket.Loader} label="Setting up" />`
                        : state === "missing" || state === "failed"
                          ? html`<button
                                class="button small primary setup-action"
                                onClick=${() => {
                                    started.current = true;
                                    act("POST");
                                }}
                            >
                                ${state === "failed" ? "Try again" : "Set up"}
                            </button>`
                          : state === "ready"
                            ? html`<div class="pippen-voice-actions">
                                  ${
                                      updateAvailable &&
                                      html`<button
                                          class="button small primary"
                                          disabled=${asking || pending}
                                          onClick=${() => act("POST")}
                                      >
                                          ${
                                              latestVersion
                                                  ? `Update to v${latestVersion}`
                                                  : "Update model"
                                          }
                                      </button>`
                                  }
                                  <button
                                      type="button"
                                      class="button small"
                                      disabled=${pending}
                                      aria-expanded=${asking}
                                      onClick=${() => setRemoving(asking ? null : shown)}
                                  >
                                      Remove
                                  </button>
                              </div>`
                            : null
                }
            </div>
            ${
                asking &&
                html`<${Confirm}
                    title="Remove Pippen voice's model?"
                    text=${REMOVE_WORDS}
                    yes="Remove"
                    onNo=${() => setRemoving(null)}
                    onYes=${() => {
                        setRemoving("pending");
                        act("DELETE").finally(() => setRemoving(null));
                    }}
                />`
            }
            ${
                (error || updateError) &&
                html`<div class="error-box small">${error || `Update failed: ${updateError}`}</div>`
            }
            ${
                typeof pocket.speech !== "function" &&
                html`<div class="error-box small">
                    This version of Pi Pocket cannot register a speech provider for Pippen voice.
                </div>`
            }
            <details class="models-credit">
                <summary>Credits and licence</summary>
                <p class="muted">${SETUP_CREDITS}</p>
            </details>
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "setup", title: "Pippen voice", component: Setup });
    pocket.menu({
        id: "pippen-voice",
        label: "Pippen voice",
        hint: "Spoken replies on this server",
        sheet: "setup",
    });
}
