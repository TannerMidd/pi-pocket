// Hush's browser module: the mic's recognizer (`pocket.dictation`) once Hush is set up, and the owner's Hush sheet to
// set it up. The recognizer records the microphone in this tab and streams it to the server's speech engine; the
// words come back as results, as the browser's own speech recognition gives them. Nothing is stored in the browser.
import { Confirm } from "/model-confirm.js";

export const pocketApi = 2;

/** About this much audio goes in one request, and at most one request is on its way at a time. */
const SEND_SAMPLES = 16_000 / 4;
const MAX_SAMPLES = 16_000 * 3;
/** A microphone that sends no samples for this long has stopped (iOS ends it when the phone locks). */
const SILENT_MIC_MS = 2500;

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

function base64(samples) {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    let text = "";

    for (let at = 0; at < bytes.length; at += 0x8000) {
        text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    }

    return btoa(text);
}

/** A recognizer with the part of the Web Speech API's `SpeechRecognition` that dictation uses. */
class HushRecognition {
    lang = "";
    continuous = true;
    interimResults = true;
    onresult = null;
    onlevel = null;
    onerror = null;
    onend = null;

    #pocket;
    #release = () => {};
    #chunks = [];
    #queued = 0;
    #stream = undefined;
    #final = [];
    #partial = "";
    #sending = false;
    #stopping = false;
    #aborted = false;
    #ended = false;
    #capture = undefined;
    /** Stopped, and the worklet's last samples are in: the next request ends the dictation. */
    #flushed = false;
    #forget;

    constructor(pocket, active) {
        this.#pocket = pocket;
        active.add(this);
        this.#forget = () => active.delete(this);
    }

    start() {
        this.#record().catch((error) =>
            this.#fail("audio-capture", `The microphone did not start: ${error.message}`),
        );
    }

    stop() {
        if (this.#stopping) {
            return;
        }

        this.#stopping = true;

        const capture = this.#capture;
        let done = false;

        // The last words: what the worklet still holds (or nothing, if it does not answer soon), then the end.
        const end = (last) => {
            if (!done) {
                done = true;
                this.#flushed = true;

                if (last?.length > 0) {
                    this.#chunks.push(last);
                    this.#queued += last.length;
                }

                this.onlevel?.(0);
                this.#release();
                this.#send();
            }
        };

        if (capture === undefined || this.#aborted) {
            end();

            return;
        }

        capture.port.onmessage = ({ data }) => end(data?.last);
        capture.port.postMessage("flush");
        setTimeout(end, 200);
    }

    abort() {
        this.#aborted = true;
        this.stop();
    }

    async #record() {
        let media;

        // iOS: a spoken reply leaves the session on "playback" (and a phone that locked mid-reply never switched it
        // back), where the microphone hears nothing. Recording needs "play-and-record"; it goes back to "auto" after.
        setAudioSession("play-and-record");

        try {
            media = await navigator.mediaDevices.getUserMedia({
                audio: {
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                },
            });
        } catch (error) {
            const blocked = error?.name === "NotAllowedError" || error?.name === "SecurityError";

            setAudioSession("auto");
            this.#fail(blocked ? "not-allowed" : "audio-capture");

            return;
        }

        const context = new AudioContext();

        // Safari starts a context suspended when the permission prompt took the tap.
        context.resume().catch(() => {});

        // A microphone iOS ended (the phone locked) or that gives no samples at all must say so, rather than
        // listen to nothing until the person lets go.
        let heard = false;
        const live = () =>
            media.getAudioTracks().some((track) => track.readyState === "live" && !track.muted);

        const check = () => {
            if (this.#stopping) {
                return;
            }

            if (!live()) {
                this.#fail(
                    "audio-capture",
                    "The microphone was turned off, as phones do when the screen locks. Start again to turn it back on.",
                );
            } else if (!heard) {
                this.#fail(
                    "audio-capture",
                    "The microphone gives no sound. Close the app fully, open it again, and start again.",
                );
            }
        };

        const silentTimer = setTimeout(check, SILENT_MIC_MS);

        for (const track of media.getAudioTracks()) {
            track.addEventListener("ended", check);
        }

        this.#release = () => {
            clearTimeout(silentTimer);

            for (const track of media.getTracks()) {
                track.stop();
            }

            context.close().catch(() => {});
            setAudioSession("auto");

            this.#release = () => {};
        };

        if (this.#stopping) {
            this.#release();

            return;
        }

        await context.audioWorklet.addModule(new URL("./capture.js", import.meta.url));

        if (this.#stopping) {
            return;
        }

        const capture = new AudioWorkletNode(context, "hush-capture", { numberOfOutputs: 0 });

        this.#capture = capture;

        capture.port.onmessage = ({ data }) => {
            heard = true;

            if (!this.#stopping) {
                if (typeof this.onlevel === "function" && data.length > 0) {
                    let sum = 0;

                    for (let index = 0; index < data.length; index++) {
                        const sample = data[index] / 0x8000;

                        sum += sample * sample;
                    }

                    const rms = Math.sqrt(sum / data.length);

                    // Scale typical speech RMS (~0.01–0.25) into a smooth 0..1 visual level.
                    this.onlevel(Math.min(1, rms * 4));
                }

                this.#chunks.push(data);
                this.#queued += data.length;
                this.#send();
            }
        };

        context.createMediaStreamSource(media).connect(capture);
    }

    /** Send what was recorded, one request at a time; the last one ends the dictation once it stops. */
    async #send() {
        if (this.#sending || this.#ended) {
            return;
        }

        this.#sending = true;

        try {
            while (!this.#ended && (this.#queued >= SEND_SAMPLES || this.#flushed)) {
                // Up to three seconds a request: the server takes four at most.
                const taken = [];
                let count = 0;

                while (this.#chunks.length > 0 && count + this.#chunks[0].length <= MAX_SAMPLES) {
                    const chunk = this.#chunks.shift();

                    taken.push(chunk);
                    count += chunk.length;
                }

                const samples = new Int16Array(count);
                let at = 0;

                for (const chunk of taken) {
                    samples.set(chunk, at);
                    at += chunk.length;
                }

                this.#queued -= count;

                const end = this.#flushed && this.#chunks.length === 0;

                // Stopped before a word went out: nothing to close.
                if (end && this.#stream === undefined && samples.length === 0) {
                    this.#finish();

                    return;
                }

                const answer = await this.#pocket.api("listen", {
                    ...(this.#stream === undefined ? {} : { stream: this.#stream }),
                    pcm: base64(samples),
                    end,
                });

                this.#stream = answer.stream;
                this.#final.push(...answer.final);
                this.#partial = answer.partial;
                this.#results();

                if (end) {
                    this.#finish();
                }
            }
        } catch (error) {
            const words =
                error?.status === 409 ? error.message : `Hush: ${error?.message ?? error}`;

            this.#fail(error?.status === 409 ? "service-not-allowed" : "network", words);
        } finally {
            this.#sending = false;
        }
    }

    #results() {
        if (this.#aborted) {
            return;
        }

        const results = this.#final.map((transcript) => ({ isFinal: true, 0: { transcript } }));

        if (this.#partial !== "") {
            results.push({ isFinal: false, 0: { transcript: this.#partial } });
        }

        this.onresult?.({ results });
    }

    #fail(error, message) {
        if (!this.#aborted) {
            this.onerror?.({ error, message });
        }

        this.#stopping = true;
        this.#release();
        this.#finish();
    }

    #finish() {
        if (!this.#ended) {
            this.#ended = true;
            this.onlevel?.(0);
            this.#forget();
            this.onend?.();
        }
    }
}

// Long text lives in strings: the formatter would break it across lines inside a template, where htm can drop
// the space at a line break.
/** What the setup sheet says Hush does. */
const SETUP_ABOUT =
    "Runs dictation locally on this server; audio stays in memory with no network use after setup.";

/** The setup sheet's credits and licences. */
const SETUP_CREDITS =
    "Moonshine Base (MIT) and Silero VAD (MIT) via ONNX Runtime (~74 MB, SHA-256 verified).";
/** The Accurate tier's credits: NVIDIA's model, under CC-BY-4.0, which asks for this attribution. */
const ACCURATE_CREDITS =
    "Parakeet TDT 0.6B v2 by NVIDIA Corporation (CC-BY-4.0, huggingface.co/nvidia/parakeet-tdt-0.6b-v2; 4-bit quantized from istupakov/parakeet-tdt-0.6b-v2-onnx; NVIDIA does not endorse Pi Pocket) and Silero VAD (MIT) via ONNX Runtime (~344 MB, SHA-256 verified).";

const REMOVE_WORDS =
    "This deletes the Hush engine and all installed models (Lite and Accurate) from this server. No one can use Hush until you download a model again.";

export default function setup(pocket) {
    const { html, useEffect, useRef, useState } = pocket;
    const owner = pocket.me()?.role === "owner";
    /** The dictations listening now: a new version of the module stops them. */
    const active = new Set();
    let status = null;
    let added = null;
    const listeners = new Set();

    const apply = (next) => {
        status = next;

        // The mic uses Hush once it is set up: before, it stays the browser's own.
        if (typeof pocket.dictation === "function") {
            if (status?.state === "ready" && added === null) {
                added = pocket.dictation({
                    id: "hush",
                    label: "Hush, on this server",
                    recognition: () => new HushRecognition(pocket, active),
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
        for (const recognition of active) {
            recognition.abort();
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
            return html`<${pocket.Loader} label="Hush" />`;
        }

        const { state, detail, updateAvailable, latestVersion, updateError } = shown;
        const asking = removing === shown;
        const pending = removing === "pending";

        return html`<div class="hush-setup" ref=${root}>
            <p>${SETUP_ABOUT}</p>
            <div class="setting">
                <div class="grow">
                    <div class="small">Speech engine and model</div>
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
                            ? html`<div class="hush-actions">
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
                    title="Remove Hush's models?"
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
                typeof pocket.dictation !== "function" &&
                html`<div class="error-box small">
                    This version of Pi Pocket cannot give the mic to Hush.
                </div>`
            }
            <details class="models-credit">
                <summary>Credits and licence</summary>
                <p class="muted">${shown.tier === "accurate" ? ACCURATE_CREDITS : SETUP_CREDITS}</p>
            </details>
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "setup", title: "Hush", component: Setup });
    pocket.menu({
        id: "hush",
        label: "Hush dictation",
        hint: "Speech to text on this server",
        sheet: "setup",
    });
}
