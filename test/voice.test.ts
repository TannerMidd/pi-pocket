import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mock, test } from "node:test";

/** What voice.js imports, stood in for: hooks for one call outside a component, and no page to draw on. */
const STUBS: Record<string, string> = {
    "preact/hooks": `
        export const useState = (initial) => [typeof initial === "function" ? initial() : initial, () => {}];
        export const useRef = (current) => ({ current });
        export const useEffect = (effect) => {
            const cleanup = effect();

            if (typeof cleanup === "function") {
                globalThis.voiceCleanups.push(cleanup);
            }
        };
    `,
    "./store.js": `export const notify = (level, words) => globalThis.voiceNotices.push([level, words]);`,
    "./ui.js": `export const html = () => null; export const Icon = () => null;`,
};

registerHooks({
    resolve(specifier, context, next) {
        const stub = STUBS[specifier];

        return stub !== undefined && context.parentURL?.endsWith("/web/voice.js")
            ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
            : next(specifier, context);
    },
});

type Result = { 0: { transcript: string }; isFinal: boolean };
type Recognition = {
    onresult: ((event: { results: Result[] }) => void) | null;
    started: boolean;
};
type Dictation = { listening: boolean; toggle: () => void; stop: (drop?: boolean) => void };
type Voice = {
    useDictation: (
        box: { current: Box | null },
        onText: (value: string, at: number) => void,
        options?: { top?: boolean; conversation?: number | null },
    ) => Dictation;
    dictateInSession: (conversationId: number) => { waits: () => boolean; cancel: () => void };
    toggleDictation: () => boolean;
    voiceAvailable: () => boolean;
    moduleDictationAvailable: () => boolean;
    startModuleDictation: (callbacks?: {
        onResult?: (data: { settled: string; interim: string; text: string }) => void;
        onLevel?: (level: number) => void;
        onError?: (event: { error: string; message?: string }) => void;
        onEnd?: (data: { text: string; aborted: boolean }) => void;
    }) => { stop: (drop?: boolean) => void; abort: () => void } | null;
    setDictations: (list: () => { label: string; recognition: () => unknown }[]) => void;
};

const recognitions: Recognition[] = [];

(globalThis as Record<string, unknown>).voiceCleanups = [];
(globalThis as Record<string, unknown>).voiceNotices = [];
(globalThis as Record<string, unknown>).document = {
    activeElement: null,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
};
(globalThis as Record<string, unknown>).SpeechRecognition = class {
    onresult = null;
    onerror = null;
    onend = null;
    started = false;

    constructor() {
        recognitions.push(this as unknown as Recognition);
    }

    start() {
        this.started = true;
    }

    stop() {
        this.started = false;
    }

    abort() {
        this.started = false;
    }
};

const voice = (await import(new URL("../web/voice.js", import.meta.url).href)) as Voice;
const page = (globalThis as unknown as { document: { activeElement: unknown } }).document;

/** A textarea as dictation sees it: setting its text puts the caret at the end, as a browser does. */
class Box {
    #value: string;
    selectionStart: number;
    selectionEnd: number;
    isConnected = true;

    constructor(value: string) {
        this.#value = value;
        this.selectionStart = this.selectionEnd = value.length;
    }

    get value() {
        return this.#value;
    }

    set value(value: string) {
        this.#value = value;
        this.selectionStart = this.selectionEnd = value.length;
    }

    setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
    }

    /** The person types `text` at the caret. */
    type(text: string) {
        const at = this.selectionStart;

        this.value = this.#value.slice(0, at) + text + this.#value.slice(this.selectionEnd);
        this.caret(at + text.length);
    }

    caret(at: number) {
        this.setSelectionRange(at, at);
    }
}

/** Results as the browser sends them: each phrase heard, and whether it is settled. */
const said = (...phrases: [string, boolean][]): { results: Result[] } => ({
    results: phrases.map(([transcript, isFinal]) => ({ 0: { transcript }, isFinal })),
});

/** Dictation started in a focused box holding `value`, with the caret at its end. */
function dictate(value = "", options?: { top?: boolean }) {
    const box = new Box(value);

    page.activeElement = box;
    const dictation = voice.useDictation({ current: box }, () => {}, options);

    dictation.toggle();
    const recognition = recognitions.at(-1)!;

    return { box, dictation, hear: (event: { results: Result[] }) => recognition.onresult!(event) };
}

/** The boxes made so far leave the page, as when their component unmounts. */
function unmountAll() {
    const cleanups = (globalThis as unknown as { voiceCleanups: (() => void)[] }).voiceCleanups;

    for (const cleanup of cleanups.splice(0)) {
        cleanup();
    }
}

test("words heard show as they come, and a revision replaces them", () => {
    const { box, hear } = dictate();

    hear(said(["helo wor", false]));
    assert.equal(box.value, "Helo wor");
    hear(said(["hello world", true]));
    assert.equal(box.value, "Hello world");
    hear(said(["hello world", true], ["again", false]));
    assert.equal(box.value, "Hello world again");
    unmountAll();
});

test("a phrase still being heard finishes in place around what was typed after it", () => {
    const { box, hear } = dictate();

    hear(said(["please fix the lo", false]));
    assert.equal(box.value, "Please fix the lo");
    box.type("!");
    hear(said(["please fix the login bug", true]));
    assert.equal(box.value, "Please fix the login bug!");
    assert.equal(box.selectionStart, 25, "the caret stays after what was typed");

    // The next phrase goes where the caret is.
    hear(said(["please fix the login bug", true], ["and add a test", false]));
    assert.equal(box.value, "Please fix the login bug! And add a test");
    unmountAll();
});

test("a stopped dictation still finishes its words, until sending or a new dictation drops them", () => {
    const aborted = new WeakSet<object>();

    const stopped = (recognition: Recognition) => {
        const original = recognition as unknown as { abort: () => void };
        const abort = original.abort.bind(recognition);

        original.abort = () => {
            aborted.add(recognition);
            abort();
        };

        return recognition;
    };

    const late = (recognition: Recognition, words: string) =>
        recognition.onresult?.(said([words, true]));

    // Stopped by the mic: the last words still arrive, then the end.
    const first = dictate("");
    const one = stopped(recognitions.at(-1)!);

    one.onresult!(said(["one", true]));
    first.dictation.stop();
    late(one, "one two");
    assert.equal(first.box.value, "One two");
    (one as unknown as { onend: () => void }).onend();
    unmountAll();

    // Stopped, then sent: the words still in flight never reach the box.
    const second = dictate("");
    const two = stopped(recognitions.at(-1)!);

    two.onresult!(said(["draft", true]));
    second.dictation.stop();
    second.dictation.stop(true);
    assert.ok(aborted.has(two), "the stopping recognizer is aborted");
    second.box.value = "";
    late(two, "draft and more");
    assert.equal(second.box.value, "", "nothing lands in the cleared box");
    unmountAll();

    // Stopped, then the box leaves the page.
    const third = dictate("");
    const three = stopped(recognitions.at(-1)!);

    third.dictation.stop();
    unmountAll();
    assert.ok(aborted.has(three));
    late(three, "too late");
    assert.equal(third.box.value, "");

    // Stopped, then a new dictation in the same box starts: the old words stay out of the new draft.
    const box = new Box("");
    const dictation = voice.useDictation({ current: box }, () => {});

    page.activeElement = box;
    dictation.toggle();
    const old = stopped(recognitions.at(-1)!);

    dictation.toggle();
    dictation.toggle();
    assert.ok(aborted.has(old));
    late(old, "stale");
    assert.equal(box.value, "");
    unmountAll();
});

test("a module's recognizer takes the browser's place, and says what went wrong in its own words", () => {
    const made: Recognition[] = [];
    const before = recognitions.length;
    const notices = (globalThis as unknown as { voiceNotices: [string, string][] }).voiceNotices;

    voice.setDictations(() => [
        {
            label: "Engine",
            recognition() {
                const recognition = {
                    onresult: null,
                    onerror: null as ((event: { error: string; message?: string }) => void) | null,
                    onend: null,
                    started: false,
                    start() {
                        this.started = true;
                    },
                    stop() {},
                    abort() {},
                };

                made.push(recognition);

                return recognition;
            },
        },
    ]);

    try {
        const { box } = dictate();

        assert.equal(recognitions.length, before, "the browser's recognizer is not made");
        assert.equal(made.length, 1);
        assert.ok(made[0]!.started);
        made[0]!.onresult!(said(["from the engine", false]));
        assert.equal(box.value, "From the engine");

        (made[0] as unknown as { onerror: (event: object) => void }).onerror({
            error: "network",
            message: "The engine is not running.",
        });
        assert.deepEqual(notices.at(-1), ["error", "The engine is not running."]);
        unmountAll();

        // Without the browser's recognizer, the module's alone makes the mic available.
        const browser = (globalThis as Record<string, unknown>).SpeechRecognition;

        delete (globalThis as Record<string, unknown>).SpeechRecognition;
        assert.equal(voice.voiceAvailable(), true);
        voice.setDictations(() => []);
        assert.equal(voice.voiceAvailable(), false);
        (globalThis as Record<string, unknown>).SpeechRecognition = browser;

        // A recognizer that cannot be made says so, and nothing listens.
        voice.setDictations(() => [
            {
                label: "Broken",
                recognition() {
                    throw new Error("no engine");
                },
            },
        ]);
        const broken = dictate();

        assert.equal(broken.box.value, "");
        assert.deepEqual(notices.at(-1), ["error", "Dictation did not start: no engine"]);
        unmountAll();
    } finally {
        voice.setDictations(() => []);
    }
});

test("startModuleDictation uses only a module recognizer and forwards levels and results", () => {
    const before = recognitions.length;

    voice.setDictations(() => []);
    assert.equal(voice.moduleDictationAvailable(), false);
    assert.equal(voice.startModuleDictation(), null);
    assert.equal(recognitions.length, before, "never falls back to browser SpeechRecognition");

    type FakeRec = {
        onresult: ((event: { results: Result[] }) => void) | null;
        onlevel: ((level: number) => void) | null;
        onend: (() => void) | null;
        stopped: boolean;
        aborted: boolean;
        start: () => void;
        stop: () => void;
        abort: () => void;
    };
    const made: FakeRec[] = [];

    voice.setDictations(() => [
        {
            label: "Hush",
            recognition() {
                const rec: FakeRec = {
                    onresult: null,
                    onlevel: null,
                    onend: null,
                    stopped: false,
                    aborted: false,
                    start() {},
                    stop() {
                        this.stopped = true;
                        this.onend?.();
                    },
                    abort() {
                        this.aborted = true;
                    },
                };

                made.push(rec);

                return rec;
            },
        },
    ]);

    try {
        assert.equal(voice.moduleDictationAvailable(), true);

        const levels: number[] = [];
        const partials: string[] = [];
        let ended: { text: string; aborted: boolean } | null = null;

        const handle = voice.startModuleDictation({
            onLevel: (level) => levels.push(level),
            onResult: ({ text }) => partials.push(text),
            onEnd: (result) => {
                ended = result;
            },
        });

        assert.ok(handle !== null && made.length === 1);
        const active = made[0]!;

        active.onlevel?.(0.6);
        active.onlevel?.(2.5);
        active.onresult?.(said(["hello", true], ["world", false]));
        assert.deepEqual(levels, [0.6, 1]);
        assert.deepEqual(partials, ["hello world"]);

        handle.stop();
        assert.equal(active.stopped, true);
        assert.deepEqual(ended, { text: "hello world", aborted: false });
        assert.equal(levels.at(-1), 0);
    } finally {
        voice.setDictations(() => []);
    }
});

test("a session opened with dictate starts dictation in its box, now or once the box shows", async () => {
    const notices = (globalThis as unknown as { voiceNotices: [string, string][] }).voiceNotices;

    notices.splice(0);
    // Open already: its box starts at once, and a box of another session does not.
    const other = voice.useDictation({ current: new Box("") }, () => {}, { conversation: 3 });
    const open = voice.useDictation({ current: new Box("") }, () => {}, { conversation: 7 });
    const before = recognitions.length;

    voice.dictateInSession(7);
    assert.equal(recognitions.length, before + 1);
    assert.equal(recognitions.at(-1)!.started, true);
    open.stop(true);
    other.stop(true);
    unmountAll();

    mock.timers.enable({ apis: ["setTimeout"] });

    try {
        // On its way: the box starts as it shows, after its other effects.
        voice.dictateInSession(8);
        assert.equal(recognitions.length, before + 1, "nothing to dictate into yet");
        const late = voice.useDictation({ current: new Box("") }, () => {}, { conversation: 8 });

        await Promise.resolve();
        assert.equal(recognitions.length, before + 2);
        assert.equal(recognitions.at(-1)!.started, true);
        late.stop(true);
        unmountAll();
        mock.timers.tick(10_000);
        assert.equal(notices.length, 0, "a request that was taken says nothing later");

        // A box that never shows: a notice, and a box later does not start by itself.
        voice.dictateInSession(9);
        mock.timers.tick(10_000);
        assert.deepEqual(notices.at(-1), [
            "info",
            "Dictation did not start: the session's message box did not show.",
        ]);
        voice.useDictation({ current: new Box("") }, () => {}, { conversation: 9 });
        await Promise.resolve();
        assert.equal(recognitions.length, before + 2);
        unmountAll();

        // Cancelled (the person went elsewhere first): the box does not start when it shows later.
        const cancelled = voice.dictateInSession(10);

        assert.equal(cancelled.waits(), true);
        cancelled.cancel();
        assert.equal(cancelled.waits(), false);
        voice.useDictation({ current: new Box("") }, () => {}, { conversation: 10 });
        await Promise.resolve();
        assert.equal(recognitions.length, before + 2);
        unmountAll();

        // A hidden tab does not start the mic.
        const hidden = page as unknown as { hidden: boolean };

        hidden.hidden = true;
        voice.dictateInSession(11);
        voice.useDictation({ current: new Box("") }, () => {}, { conversation: 11 });
        await Promise.resolve();
        hidden.hidden = false;
        assert.equal(recognitions.length, before + 2);
        mock.timers.tick(10_000);
        unmountAll();
    } finally {
        mock.timers.reset();
        notices.splice(0);
    }
});
