// Dictation into a message box, with a module's recognizer (`pocket.dictation`) or the browser's own speech recognition
// (the Web Speech API). Words show in the box as they are heard and stay once the recognizer settles on them; nothing is
// ever sent by itself. Chrome sends the audio to Google's servers to be recognised; Safari on iOS has it too; Firefox
// has none, and there the mic shows only with a module's recognizer.
import { control, decisionProps } from "./control-view.js";
import { useEffect, useRef, useState } from "preact/hooks";
import { keyHint } from "./keys.js";
import { notify } from "./store.js";
import { html, Icon } from "./ui.js";

/** The browser's recognizer, looked up when used (so a page can stand one in), or undefined where there is none. */
const Recognizer = () => globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;

/** What modules added (`pocket.dictation`), first in the server's order first: set by `extension-ui.js`, once. */
let provided = () => [];

export function setDictations(list) {
    provided = list;
}

/** The recognizer a module gives, `{ label, recognition }`, or undefined: the browser's own is used then. */
const fromModule = () => provided()[0];

/** A new recognizer: the module's, else the browser's. */
const recognizer = () => {
    const module = fromModule();

    if (module) {
        return module.recognition();
    }

    const Recognition = Recognizer();

    return new Recognition();
};

/** Whether a module recognizer (such as Hush) is registered and this page can use the microphone. */
export const moduleDictationAvailable = () =>
    globalThis.isSecureContext !== false && fromModule() !== undefined;

/** Whether the mic can work here: a recognizer, and a page browsers give the microphone to (https, or this machine). */
export const voiceAvailable = () =>
    globalThis.isSecureContext !== false &&
    (fromModule() !== undefined || typeof Recognizer() === "function");

/** What each of the recognizer's errors means for the person; those not here are named as they are. */
const ERRORS = {
    "not-allowed": "The microphone is blocked. Allow it for this site in the browser's settings.",
    "service-not-allowed": "This browser does not allow dictation here.",
    "no-speech": "No speech heard. Tap the mic and try again.",
    "audio-capture": "No microphone found.",
    network: "Dictation needs the network: the browser recognises speech on its own servers.",
    "language-not-supported": "This browser cannot recognise your language.",
};

/** Turn a recognizer's error event into human-readable words. */
export function dictationErrorText(event) {
    if (typeof event?.message === "string" && event.message !== "") {
        return event.message;
    }

    return ERRORS[event?.error] ?? `Dictation stopped: ${event?.error ?? "unknown error"}.`;
}

/** The dictation that listens now: one at a time, in the whole app. */
let current = null;
/**
 * The boxes that can dictate, newest last. The shortcut (Alt+V) dictates into PiP's while it shows (its box is `top`),
 * else into the newest in the page: one gone for now (view only, someone else's turn) is passed over.
 */
const boxes = [];

/**
 * A dictation that a module asked for as it opened a session (`pocket.openConversation(id, { dictate: true })`): that
 * session's message box starts it when it shows, if it shows in time.
 */
let wanted = null;
const WANTED_MS = 10_000;

/** Whether `self`, a session's box that shows and can take words, is the one a module asked to dictate into. */
function takesWanted(self) {
    const element = self.box.current;

    return (
        wanted !== null &&
        !document.hidden &&
        self.conversation !== null &&
        Number(self.conversation) === wanted.conversationId &&
        element?.isConnected === true &&
        !element.readOnly
    );
}

/** What `dictateInSession` gives back when nothing is left waiting. */
const NOTHING_WAITS = Object.freeze({ waits: () => false, cancel: () => {} });

/**
 * Start dictation in the message box of session `conversationId` now, or when its box shows: the session is on its
 * way (`pocket.openConversation`). A notice says when dictation cannot work here, or when the box did not show in time.
 * Gives back `waits()`, whether the box has not taken it yet, and `cancel()`, for when the person goes elsewhere first.
 */
export function dictateInSession(conversationId) {
    if (!voiceAvailable()) {
        notify("error", "Dictation is not available in this browser.");

        return NOTHING_WAITS;
    }

    const request = { conversationId: Number(conversationId) };

    wanted = request;

    const box = boxes.findLast(takesWanted);

    if (box) {
        wanted = null;

        if (!box.recognition) {
            box.start();
        }

        return NOTHING_WAITS;
    }

    setTimeout(() => {
        if (wanted === request) {
            wanted = null;
            notify("info", "Dictation did not start: the session's message box did not show.");
        }
    }, WANTED_MS);

    return {
        waits: () => wanted === request,
        cancel: () => {
            if (wanted === request) {
                wanted = null;
            }
        },
    };
}

/** Alt+V: start or stop dictation in PiP's box or the newest; false when no box can. */
export function toggleDictation() {
    const shown = (each) => each.box.current?.isConnected === true;
    const box = boxes.findLast((each) => each.top && shown(each)) ?? boxes.findLast(shown);

    if (!box || !voiceAvailable()) {
        return false;
    }

    box.toggle();

    return true;
}

/**
 * How long the starts of `a` and `b` agree, and their ends, each on its own: an edit that repeats what is beside it
 * ("H" typed before "Hello") fits both ways, and either way it is outside what agrees.
 */
function common(a, b) {
    let head = 0;

    while (head < a.length && head < b.length && a[head] === b[head]) {
        head++;
    }

    let tail = 0;

    while (
        tail < a.length &&
        tail < b.length &&
        a[a.length - 1 - tail] === b[b.length - 1 - tail]
    ) {
        tail++;
    }

    return { head, tail };
}

/** Words heard, put between what the box has before and after them, with a space where words would touch. */
function join(before, words, after) {
    if (words === "") {
        return { value: before + after, at: before.length };
    }

    const start = /\S$/.test(before) ? " " : "";
    const end = /^[^\s.,;:!?)]/.test(after) ? " " : "";
    // A sentence's first word starts with a capital, as the browser leaves some in lower case.
    const capital = before.trim() === "" || /[.!?]\s*$/.test(before);
    const said = capital ? words[0].toUpperCase() + words.slice(1) : words;
    const head = before + start + said;

    return { value: head + end + after, at: head.length };
}

/**
 * Read settled and still-coming words from a `SpeechRecognitionEvent.results` list starting at `from`.
 * Returns the first unsettled index (`first`), the `settled` text, and the `interim` text.
 */
function readResults(results, from = 0) {
    const list = results ?? [];
    let first = from;

    while (first < list.length && list[first]?.isFinal) {
        first++;
    }

    const joinRange = (start, end) => {
        const words = [];

        for (let index = start; index < end; index++) {
            const transcript = list[index]?.[0]?.transcript?.trim();

            if (transcript) {
                words.push(transcript);
            }
        }

        return words.join(" ");
    };

    const settled = joinRange(from, first);
    const interim = joinRange(first, list.length);

    return { first, settled, interim };
}

/**
 * Dictation into a textarea (`box`, a ref). `onText(value, caret)` hears each change, as typing does, so the box's own
 * draft saving keeps it. Words go in at the caret while the box has the focus, and after its text when it does not.
 * Returns whether it listens, and `toggle` and `stop` (`stop(true)` drops words not yet settled: for sending, leaving).
 * `top` marks PiP's box, which takes Alt+V while it shows. `place(value, start, end)` may move where words go from the
 * selection `start`..`end`: it gives back `{ text, start, end }` (the text may change, a line added for them), or null
 * to leave them there (the session's box keeps them out of a quote). `conversation` is the session a session's box
 * writes to, for a dictation a module asks for as it opens that session (`dictateInSession`).
 */
export function useDictation(box, onText, { top = false, place = null, conversation = null } = {}) {
    const [listening, setListening] = useState(false);
    const hear = useRef(onText);
    const where = useRef(place);
    const self = useRef(null);

    hear.current = onText;
    where.current = place;

    if (self.current === null) {
        self.current = {
            box,
            top,
            conversation: null,
            recognition: null,
            /** A recognizer told to stop that is still finishing its last words, until its `onend`. */
            stopping: null,
            /** Throw away the words a stopping recognizer has not delivered yet. */
            discard() {
                const stopping = this.stopping;

                if (stopping) {
                    this.stopping = null;
                    stopping.onresult = null;
                    stopping.abort();
                }
            },
            /**
             * Stop listening: the last words may still arrive, until the recognizer ends. `drop` throws away what is
             * not settled yet, and anything heard after, also from a recognizer already stopping.
             */
            stop(drop = false) {
                const recognition = this.recognition;

                if (drop) {
                    this.discard();
                }

                if (!recognition) {
                    return;
                }

                this.recognition = null;
                setListening(false);

                if (current === this) {
                    current = null;
                }

                if (drop) {
                    recognition.onresult = null;
                    recognition.abort();
                } else {
                    // Its own words in progress go on arriving for a moment: keep it reachable to be dropped.
                    this.discard();
                    this.stopping = recognition;
                    recognition.stop();
                }
            },
            start() {
                let element = box.current;

                // A read-only box's words are not to change (a send on its way holds them).
                if (!element || element.readOnly || !voiceAvailable()) {
                    return;
                }

                let recognition;

                try {
                    recognition = recognizer();
                } catch (error) {
                    notify("error", `Dictation did not start: ${error?.message ?? error}`);

                    return;
                }

                current?.stop();
                // Words still coming from the last dictation would land in this draft.
                this.discard();
                current = this;

                recognition.lang = navigator.language || "en-US";
                recognition.continuous = true;
                recognition.interimResults = true;
                this.recognition = recognition;

                // What the box had around the words, the results already in it, and the box as dictation left it: its
                // text and its selection. `pending` is the first result not settled yet, and `span` where its words are.
                let base = null;
                let from = 0;
                let seen = 0;
                let written = "";
                let selection = [0, 0];
                let pending = 0;
                let span = [0, 0];
                // The person moved on while words were still coming: those finish where they are, then words go where
                // the person is.
                let moving = false;

                const focused = () => document.activeElement === (element.field ?? element);
                const selected = () => [element.selectionStart, element.selectionEnd];

                const rebase = () => {
                    const at = focused() ? element.selectionStart : element.value.length;
                    const end = focused() ? element.selectionEnd : at;
                    const placed = where.current?.(element.value, at, end) ?? {
                        text: element.value,
                        start: at,
                        end,
                    };

                    base = {
                        before: placed.text.slice(0, placed.start),
                        after: placed.text.slice(placed.end),
                    };
                    from = seen;
                    moving = false;
                };

                rebase();
                written = element.value;
                selection = selected();

                /**
                 * Typed into, or the caret moved, since the words last went in. Outside the words still coming, those
                 * finish where they are, around what the person did; on them, the person's edit wins, and what is heard
                 * next goes where the caret is.
                 */
                const changed = () => {
                    const value = element.value;
                    const [s, e] = span;
                    const { head, tail } = common(written, value);
                    // Where the edit was in what dictation wrote: after the words coming (they are in the start that
                    // agrees), or before them (in the end that agrees).
                    const after = value === written || head >= e;
                    const before = !after && written.length - tail <= s;

                    if (pending >= seen || !(after || before)) {
                        rebase();

                        return;
                    }

                    const shift = before ? value.length - written.length : 0;

                    base = { before: value.slice(0, s + shift), after: value.slice(e + shift) };
                    from = pending;
                    moving = true;
                };

                recognition.onresult = (event) => {
                    const results = event.results;

                    // Another view laid the box out anew while it listened: the same draft, in a new field.
                    element = box.current ?? element;

                    if (
                        element.value !== written ||
                        (focused() && selected().some((at, index) => at !== selection[index]))
                    ) {
                        changed();
                    }

                    // What is settled, then what may still change, from the first result not settled on.
                    const { first, settled, interim: coming } = readResults(results, from);
                    const all = [settled, coming].filter(Boolean).join(" ");
                    const { value, at } = join(base.before, all, base.after);
                    // Where the words still coming start: after the settled ones and a space, or where all start.
                    const start =
                        settled === ""
                            ? base.before.length + (all !== "" && /\S$/.test(base.before) ? 1 : 0)
                            : join(base.before, settled, base.after).at + (coming === "" ? 0 : 1);
                    // Where the text after the words ends up: the person's selection there moves with it.
                    const was = element.value.length - base.after.length;
                    const now = value.length - base.after.length;
                    const person = selected();

                    seen = results.length;
                    pending = first;
                    span = [start, at];
                    written = value;
                    element.value = value;

                    if (focused()) {
                        const place = (point) =>
                            point >= was ? point + now - was : Math.min(point, now);

                        if (moving) {
                            element.setSelectionRange(place(person[0]), place(person[1]));
                        } else {
                            element.setSelectionRange(at, at);
                        }
                    }

                    selection = selected();
                    hear.current(value, moving ? selection[1] : at);

                    // The words left behind are all settled: what comes next goes where the person is.
                    if (moving && first === results.length) {
                        rebase();
                    }
                };

                recognition.onerror = (event) => {
                    // Aborted is this app's own doing; no speech for a while ends a quiet dictation, said once.
                    // A module's recognizer may say why in its own words.
                    if (event.error !== "aborted") {
                        const level = event.error === "no-speech" ? "info" : "error";
                        const words =
                            typeof event.message === "string" && event.message !== ""
                                ? event.message
                                : ERRORS[event.error];

                        notify(level, words ?? `Dictation stopped: ${event.error}.`);
                    }
                };

                recognition.onend = () => {
                    if (this.stopping === recognition) {
                        this.stopping = null;
                    }

                    if (this.recognition === recognition) {
                        this.recognition = null;
                        setListening(false);

                        if (current === this) {
                            current = null;
                        }
                    }
                };

                try {
                    recognition.start();
                    setListening(true);
                } catch (error) {
                    this.recognition = null;
                    current = null;
                    notify("error", `Dictation did not start: ${error.message ?? error}`);
                }
            },
            toggle() {
                if (this.recognition) {
                    this.stop();
                } else {
                    this.start();
                }
            },
        };
    }

    const dictation = self.current;

    // PiP's box can become another conversation's, or the board's, while it stays.
    dictation.conversation = conversation;

    // The newest box takes the shortcut while it shows; leaving it ends dictation, as does the tab going out of sight.
    useEffect(() => {
        const hidden = () => document.hidden && dictation.stop();

        boxes.push(dictation);
        document.addEventListener("visibilitychange", hidden);

        return () => {
            boxes.splice(boxes.indexOf(dictation), 1);
            document.removeEventListener("visibilitychange", hidden);
            dictation.stop(true);
        };
    }, []);
    // A dictation a module asked for as it opened this session starts once the box shows and can take words: after the
    // box's other effects of this draw, as the one that clears the box for a new session stops any dictation.
    useEffect(() => {
        if (takesWanted(dictation)) {
            wanted = null;
            queueMicrotask(() => {
                if (
                    dictation.box.current?.isConnected &&
                    !dictation.recognition &&
                    !document.hidden
                ) {
                    dictation.start();
                }
            });
        }
    });

    return {
        listening,
        toggle: () => dictation.toggle(),
        stop: (drop) => dictation.stop(drop),
    };
}

/**
 * Start a standalone dictation session using ONLY a module recognizer (`pocket.dictation`, e.g. Hush), never the
 * browser's cloud recognizer. Coordinates with composer dictation (`current`) so only one listens at a time.
 * Returns `{ stop, abort }`, or null if no module recognizer is available or starting threw.
 */
export function startModuleDictation({ onResult, onLevel, onError, onEnd } = {}) {
    const module = fromModule();

    if (globalThis.isSecureContext === false || !module) {
        return null;
    }

    let recognition;

    try {
        recognition = module.recognition();
    } catch (error) {
        onError?.({
            error: "audio-capture",
            message: `Dictation did not start: ${error?.message ?? error}`,
        });

        return null;
    }

    current?.stop(true);

    let finished = false;
    let aborted = false;
    let settled = "";
    let interim = "";

    const handle = {
        stop(drop = false) {
            if (drop) {
                this.abort();

                return;
            }

            if (finished) {
                return;
            }

            if (current === handle) {
                current = null;
            }

            try {
                recognition.stop();
            } catch {
                finish();
            }
        },
        abort() {
            if (finished) {
                return;
            }

            aborted = true;
            recognition.onresult = null;
            recognition.onlevel = null;

            if (current === handle) {
                current = null;
            }

            try {
                recognition.abort();
            } catch {
                // ignore abort failures
            }

            finish();
        },
    };

    const finish = () => {
        if (finished) {
            return;
        }

        finished = true;

        if (current === handle) {
            current = null;
        }

        onLevel?.(0);
        const text = [settled, interim].filter(Boolean).join(" ").trim();

        onEnd?.({ text, aborted });
    };

    current = handle;
    recognition.lang = navigator.language || "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onlevel = (level) => {
        if (!finished && !aborted && typeof level === "number" && Number.isFinite(level)) {
            onLevel?.(Math.max(0, Math.min(1, level)));
        }
    };

    recognition.onresult = (event) => {
        if (finished || aborted) {
            return;
        }

        const next = readResults(event?.results);

        settled = next.settled;
        interim = next.interim;
        onResult?.({ settled, interim, text: [settled, interim].filter(Boolean).join(" ") });
    };

    recognition.onerror = (event) => {
        if (!aborted) {
            onError?.(event);
        }
    };

    recognition.onend = () => {
        finish();
    };

    try {
        recognition.start();
    } catch (error) {
        if (current === handle) {
            current = null;
        }

        onError?.({
            error: "audio-capture",
            message: `Dictation did not start: ${error?.message ?? error}`,
        });

        return null;
    }

    return handle;
}

/** The mic: starts dictation, and while it listens, stops it. None where the browser cannot recognise speech. */
export function MicButton({ dictation, class: className = "", size = 17, part, disabled = false }) {
    if (!voiceAvailable()) {
        return null;
    }

    const { listening, toggle } = dictation;
    const by = fromModule()?.label;
    const hint = keyHint("core:dictation");
    const title = listening
        ? `Listening: tap to stop${hint}`
        : by
          ? `Dictate with ${by}${hint}`
          : `Dictate${hint}`;

    const icon = html`<${Icon} name="mic" size=${size} />`;
    const custom = control(
        "mic",
        { Icon: icon },
        {
            active: listening,
            busy: disabled,
            optional: { Label: listening ? "Listening" : "Dictate" },
        },
    );

    return html`<button
        ...${decisionProps(custom, "mic")}
        type="button"
        class=${`icon-button mic-button ${listening ? "listening" : ""} ${className}`}
        data-part=${part}
        aria-label="Dictate"
        aria-pressed=${listening ? "true" : "false"}
        title=${title}
        disabled=${disabled}
        onMouseDown=${(event) => event.preventDefault()}
        onClick=${toggle}
    >
        ${custom?.body ?? icon}
    </button>`;
}
