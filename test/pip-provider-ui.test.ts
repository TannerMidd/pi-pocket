// PiP and Assistant mode are drawn by the `pip` module through the public points, which any drop-in can take. Checks the
// module's own drawing, a copy of it as a drop-in, a different one that takes over while someone types or talks, Undo,
// a view that fails or leaves out a control, safe mode, and the module turned off.
// SIMULATED: the speech comes from a scripted recognizer in the page ("Scripted dictation (test)"). No microphone, no
// permission, no real recognizer.
import { waitForModules } from "./browser-modules.ts";
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = { skip: findBrowser() === undefined ? "no Chromium" : false } as const;
const shipped = join(import.meta.dirname, "../src/server/extensions/pip");
const DESKTOP = { width: 1280, height: 860, scale: 1, mobile: false };

/** A drop-in that shares no code with the shipped module: other markup, the same public parts. */
const OTHER = `export const pocketApi = 2;
export default (pocket) => {
    const { html } = pocket;
    const draw = (slot, id, component) => pocket.contribute(slot, { id, title: id, component });

    draw("pip", "mine", ({ model, actions, parts }) => {
        globalThis.pipModel = model;
        globalThis.pipActions = actions;
        return html\`<div id="my-pip"><button id="my-close" onClick=\${() => actions.close()}>Bye</button>
            <\${parts.Question} /><ol>\${model.rows.map((row) => html\`<li key=\${row.key}>\${row.kind}: \${row.text}</li>\`)}</ol>
            <\${parts.Box} /></div>\`;
    });
    draw("core:pip-box", "upside", ({ parts }) => html\`<div id="my-box"><\${parts.Send} /><\${parts.Editor} /><\${parts.Strips} /></div>\`);
    draw("assistant", "stage", ({ model, parts }) => {
        globalThis.voiceModel = model;
        return html\`<div id="my-voice"><p id="my-words">\${model.question.settled} \${model.question.interim}</p>
            <\${parts.Mic} /><\${parts.Stop} /><\${parts.Retry} /><\${parts.Setup} /><\${parts.Approval} /><\${parts.Close} /></div>\`;
    });
    draw("pip", "broken", () => { throw new Error("Not today"); });
    draw("pip", "noBox", ({ parts }) => html\`<div id="no-box"><\${parts.Question} /></div>\`);
    draw("assistant", "noMic", ({ parts }) => html\`<div id="no-mic"><\${parts.Close} /></div>\`);
    pocket.contribute("core:pip-strip", { id: "bad", title: "Bad strip", component() { throw new Error("No"); } });
    pocket.contribute("core:pip-strip", { id: "good", title: "Good strip",
        component: ({ id, before }) => html\`<button id="my-strip" data-id=\${id} onClick=\${before}>Strip</button>\` });
};`;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let sessionId: Awaited<ReturnType<typeof newSession>>;
const asks: string[] = [];

const read = async <T>(expression: string) =>
    JSON.parse(await page.evaluate(`return JSON.stringify((${expression}) ?? null)`)) as T;
const see = (expression: string) =>
    until(() => read<boolean>(`Boolean(${expression})`).catch(() => false), expression, 15_000);
const has = (selector: string) => see(`document.querySelector(${JSON.stringify(selector)})`);
const gone = (selector: string) => see(`!document.querySelector(${JSON.stringify(selector)})`);
const choose = (slot: string, id: string | null) =>
    page.evaluate(
        `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(slot)}, ${JSON.stringify(id)})`,
    );
const enable = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
const openPanel = () => page.evaluate(`(await import("/pip.js")).openPip()`);
const closePanel = () => page.evaluate(`(await import("/pip.js")).closePip()`);

/** It is open and nothing in it moves any more, so a click lands where it was measured. */
const still = (selector: string) =>
    see(`(() => {
        const layer = document.querySelector(${JSON.stringify(selector)});

        return (!layer.matches(".assistant-overlay") || layer.matches(".is-open")) &&
            layer.getAnimations({ subtree: true }).every((each) =>
                each.playState !== "running" || each.effect.getTiming().iterations === Infinity);
    })()`);

/** What the app was told to show is drawn: two frames, as the first may already be on its way. */
const drawn = () =>
    page.evaluate(
        `await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))`,
    );

/** A scripted recognizer: \`say\` gives it words. Clearly not a microphone. */
const scriptSpeech = () =>
    page.evaluate(`
        const { setDictations } = await import("/voice.js");
        const speech = { starts: 0, stops: 0, aborts: 0, now: null };

        setDictations(() => [{
            label: "Scripted dictation (test)",
            recognition() {
                let ended = false;
                const end = (how) => () => {
                    speech[how]++;
                    if (!ended) { ended = true; rec.onend?.(); }
                };
                const rec = {
                    start() { speech.starts++; speech.now = rec; },
                    stop: end("stops"),
                    abort: end("aborts"),
                    say(text, isFinal = true) {
                        rec.onresult?.({ results: [Object.assign([{ transcript: text }], { isFinal })] });
                    },
                };
                return rec;
            },
        }]);
        globalThis.scriptedSpeech = speech;
    `);

test("the shipped provider has only its own files and the public API", () => {
    for (const file of readdirSync(shipped).filter((each) => each.endsWith(".js"))) {
        const js = readFileSync(join(shipped, file), "utf8");

        assert.doesNotMatch(js, /(?:from\s+|import\s*\(?\s*)["'](?!\.\/[\w-]+\.js["'])/, file);
        assert.doesNotMatch(
            js,
            /\b(?:store|openSheet|fetch|localStorage|getUserMedia|SpeechRecognition)\b/,
            file,
        );
    }
});

before(async () => {
    if (real.skip) {
        return;
    }

    const drop = join(root, "data", "extensions");

    mkdirSync(drop, { recursive: true });
    writeFileSync(
        join(drop, "other.ts"),
        `export default (_, web) => { web.client("other.js"); };`,
    );
    writeFileSync(join(drop, "other.js"), OTHER);
    writeFileSync(join(drop, "twin.ts"), `export default (_, web) => { web.client("twin"); };`);
    cpSync(shipped, join(drop, "twin"), { recursive: true });
    app = await openApp(
        scriptedModel((request) => {
            const text = lastText(request as never).text.replace(/^\[from: [^\]]+\] /, "");

            asks.push(text);

            return fauxAssistantMessage([fauxText(`reply: ${text}`)]);
        }),
    );
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "pip-provider-")),
        load: async () => undefined,
        save: () => {},
    });
    sessionId = await newSession(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sessionId}`)}`,
    );
    await waitForModules(page, "pip");
});

after(async () => {
    if (!real.skip) {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }

    cleanUp();
});

test("the module draws PiP, and a copy of it as a drop-in draws the same", real, async () => {
    await openPanel();
    await has(".pip-panel .pip-head");
    await has(".pip-panel .pip-welcome");
    assert.equal(await read(`document.querySelector(".pip-plain-head")`), null);
    assert.equal(
        await read(`document.activeElement === document.querySelector(".pip-composer textarea")`),
        true,
        "its box has the focus on a computer",
    );

    const shape = `[...document.querySelectorAll(".pip-panel *")].map((each) =>
        each.tagName + "." + String(each.getAttribute("class")).trim() + ":" + (each.getAttribute("aria-label") ?? ""))`;
    const first = await read<string[]>(shape);

    await enable("twin.ts", true);
    await waitForModules(page, "twin");
    await choose("pip", "ext:twin:panel");
    await see(`(await import("/views.js")).hasView("pip")`);
    assert.deepEqual(await read(shape), first);
    await choose("pip", null);
    await enable("twin.ts", false);
    await has(".pip-panel .pip-head");
});

test(
    "another provider takes over in place: the draft, the caret and one send stay",
    real,
    async () => {
        await enable("other.ts", true);
        await waitForModules(page, "other");
        await page.type({ selector: ".pip-composer textarea" }, "half a thought");
        await page.evaluate(
            `document.querySelector(".pip-composer textarea").setSelectionRange(5, 9)`,
        );
        await choose("pip", "ext:other:mine");
        await has("#my-pip #my-box textarea");

        const field = `(({ value, selectionStart, selectionEnd }) => [value, selectionStart, selectionEnd,
        document.activeElement?.tagName])(document.querySelector(".pip-panel textarea"))`;

        assert.deepEqual(await read(field), ["half a thought", 5, 9, "TEXTAREA"]);
        assert.equal(await read(`document.querySelectorAll(".pip-panel textarea").length`), 1);
        assert.equal(await read(`document.querySelectorAll("#my-strip").length`), 1);
        // What a view gets is a frozen copy, with no way to the draft or the connection.
        assert.equal(
            await read(
                `Object.isFrozen(globalThis.pipModel) && Object.isFrozen(globalThis.pipModel.rows)`,
            ),
            true,
        );
        assert.equal(
            await read(`JSON.stringify(globalThis.pipModel).includes("half a thought")`),
            false,
        );

        await page.press("End");
        await page.type(undefined, " to PiP", { append: true });
        await page.press("Enter");
        await see(
            `document.querySelector("#my-pip ol")?.textContent.includes("answer: reply: half a thought to PiP")`,
        );
        assert.deepEqual(asks, ["half a thought to PiP"]);

        // Undo: the choice goes, and the module draws again, with the conversation as it is.
        await choose("pip", null);
        await has(".pip-panel .pip-head");
        await see(
            `document.querySelector(".pip-reply")?.textContent.includes("reply: half a thought to PiP")`,
        );
        // An action kept from the view that left does nothing.
        assert.equal(
            await read(`(globalThis.pipActions.close(), (await import("/pip.js")).pipShown())`),
            true,
        );
        await drawn();
        assert.equal(await read(`document.querySelectorAll(".pip-panel:not(.leaving)").length`), 1);
    },
);

test("a view that fails or leaves out a control gives way, and the draft stays", real, async () => {
    await page.type({ selector: ".pip-composer textarea" }, "keep me");

    for (const id of ["broken", "noBox"]) {
        await choose("pip", `ext:other:${id}`);
        await see(`!(await import("/views.js")).hasView("pip")`);
        await has(".pip-panel .pip-head");
        assert.equal(
            await read(`document.querySelector(".pip-panel textarea").value`),
            "keep me",
            id,
        );
    }

    await choose("pip", null);
    await page.type({ selector: ".pip-composer textarea" }, "");
    await closePanel();
    await gone(".pip-panel");
});

test("dictation into PiP's box goes on in the field of another provider", real, async () => {
    await scriptSpeech();
    await openPanel();
    await has(".pip-panel .pip-head");
    await still(".pip-panel");
    await page.click({ selector: ".pip-panel .pip-mic" });
    await see(`globalThis.scriptedSpeech.now`);
    await page.evaluate(`globalThis.scriptedSpeech.now.say("tell the", false)`);
    await see(`document.querySelector(".pip-panel textarea").value === "Tell the"`);
    await choose("pip", "ext:other:mine");
    await has("#my-pip textarea");
    await page.evaluate(`globalThis.scriptedSpeech.now.say("tell the build session", true)`);
    await see(`document.querySelector("#my-pip textarea").value === "Tell the build session"`);

    const endings = `globalThis.scriptedSpeech.aborts + globalThis.scriptedSpeech.stops`;

    assert.deepEqual(await read(`[globalThis.scriptedSpeech.starts, ${endings}]`), [1, 0]);
    await closePanel();
    await gone(".pip-panel");
    // Preact runs useDictation's cleanup after paint, when the panel is already gone.
    await see(`${endings} > 0`);
    assert.equal(await read(endings), 1);
    await choose("pip", null);
    await openPanel();
    await has(".pip-panel .pip-head");
    await page.type({ selector: ".pip-panel textarea" }, "");
    await closePanel();
    await gone(".pip-panel");
});

test("a hold on the mic goes on while another provider takes the voice screen", real, async () => {
    await scriptSpeech();
    asks.length = 0;
    await page.evaluate(`(await import("/assistant-mode.js")).openAssistant()`);
    await has(".assistant-overlay .assistant-line-wrap canvas");
    await has(".assistant-hold");
    await page.evaluate(`{
        const mic = document.querySelector(".assistant-hold");
        const at = mic.getBoundingClientRect();

        globalThis.pressAt = { pointerId: 7, pointerType: "mouse", isPrimary: true, bubbles: true, button: 0,
            clientX: at.left + 8, clientY: at.top + 8 };
        mic.dispatchEvent(new PointerEvent("pointerdown", globalThis.pressAt));
        globalThis.pressedAt = performance.now();
    }`);
    await see(`document.querySelector('.assistant-overlay[data-state="listening"]')`);
    await page.evaluate(`globalThis.scriptedSpeech.now.say("what needs", false)`);
    await choose("assistant", "ext:other:stage");
    await has("#my-voice .assistant-hold");
    assert.equal(
        await read(`document.querySelector("#my-words").textContent.trim()`),
        "what needs",
    );
    assert.equal(await read(`globalThis.scriptedSpeech.starts`), 1, "it never started again");
    await page.evaluate(`globalThis.scriptedSpeech.now.say("what needs me", true)`);
    // Past the time that tells a hold from a tap, let go: over the new button, as a finger that never moved.
    await see(
        `performance.now() - globalThis.pressedAt > (await import("/assistant-mic-gesture.js")).TOUCH_HOLD_MS`,
    );
    await page.evaluate(`
        document.querySelector("#my-voice .assistant-hold")
            .dispatchEvent(new PointerEvent("pointerup", globalThis.pressAt))
    `);
    await until(() => asks.length > 0, "it is sent", 10_000);
    await see(`["speaking", "done"].includes(globalThis.voiceModel.phase)`);
    assert.deepEqual(asks, ["what needs me"]);
    assert.deepEqual(
        await read(
            `[typeof globalThis.voiceModel.levels.read().voice, Object.isFrozen(globalThis.voiceModel.levels)]`,
        ),
        ["number", true],
    );

    // Leaving out the microphone button is not a choice that a view has.
    await choose("assistant", "ext:other:noMic");
    await has(".assistant-top .assistant-close");
    assert.equal(await read(`document.querySelector("#no-mic")`), null);
    await choose("assistant", null);
    await page.evaluate(`(await import("/assistant-mode.js")).closeAssistant()`);
    await gone(".assistant-overlay");
    // A listener that a view kept hears nothing after the screen goes.
    assert.deepEqual(await read(`globalThis.voiceModel.levels.read()`), { voice: 0, speech: null });
});

test("on a phone the panel fits, takes the keys and brings up no keyboard", real, async () => {
    await page.setViewport(VIEWPORTS.mobile);

    for (const id of [null, "ext:other:mine"]) {
        await choose("pip", id);
        await openPanel();
        await has(id ? "#my-pip" : ".pip-panel .pip-head");
        await still(".pip-panel");

        const seen = await read<{ focus: boolean; inside: boolean; wide: number }>(`(() => {
            const panel = document.querySelector(".pip-panel");
            const { left, right, bottom } = panel.getBoundingClientRect();

            return { focus: document.activeElement === panel, wide: document.documentElement.scrollWidth - innerWidth,
                inside: left >= 0 && right <= innerWidth && bottom <= innerHeight + 1 };
        })()`);

        assert.deepEqual(seen, { focus: true, inside: true, wide: 0 }, String(id));
        await closePanel();
        await gone(".pip-panel");
    }

    await choose("pip", null);
    await page.setViewport(DESKTOP);
});

test("the mic stays where it is, and the hint fits, at every width", real, async () => {
    await scriptSpeech();

    for (const width of [340, 390, 700, 844, 1280]) {
        await page.setViewport({ width, height: 860, scale: 1, mobile: width < 700 });
        await page.evaluate(`(await import("/assistant-mode.js")).openAssistant()`);
        await has(".assistant-foot .assistant-hold");
        await still(".assistant-overlay");

        const measure = () =>
            read<{ mic: number[]; fits: boolean; clear: boolean }>(`(() => {
                const mic = document.querySelector(".assistant-hold").getBoundingClientRect();
                const range = document.createRange();
                range.selectNodeContents(document.querySelector(".assistant-hint"));
                const hint = range.getBoundingClientRect();

                return { mic: [mic.left + mic.width / 2, mic.top + mic.height / 2].map(Math.round),
                    fits: hint.width > 0 && hint.left >= 0 && hint.right <= innerWidth && hint.bottom <= innerHeight,
                    clear: hint.left >= mic.right || hint.bottom <= mic.top };
            })()`);
        const rest = await measure();

        await page.evaluate(`(await import("/assistant-state.js")).startHold("pointer")`);
        await see(`document.querySelector('.assistant-overlay[data-state="listening"]')`);
        await still(".assistant-overlay");
        assert.deepEqual(await measure(), rest, `at ${width}`);
        assert.deepEqual([rest.fits, rest.clear], [true, true], `at ${width}`);
        await page.evaluate(`(await import("/assistant-mode.js")).closeAssistant()`);
        await gone(".assistant-overlay");
    }

    await page.setViewport(DESKTOP);
});

test(
    "Stop shows beside the mic without moving it, and stops the simulated voice",
    real,
    async () => {
        await scriptSpeech();
        // SIMULATED too: a voice with no sound, which says its loudness and goes on until it is stopped.
        await page.evaluate(`
        const { setSpeeches } = await import("/speech.js");

        (await import("/theme.js")).setPrefs({ assistantSpeak: true });
        globalThis.scriptedVoice = { said: 0, stopped: 0 };
        setSpeeches(() => [{ id: "quiet", label: "Scripted voice (test)",
            speak: (text, { signal, onlevel }) => new Promise((done) => {
                globalThis.scriptedVoice.said++;
                onlevel?.(0.5);
                signal.addEventListener("abort", () => { globalThis.scriptedVoice.stopped++; done(); });
            }) }]);
    `);

        for (const width of [390, 700, 1280]) {
            await page.setViewport({ width, height: 860, scale: 1, mobile: width < 700 });
            await page.evaluate(`(await import("/assistant-mode.js")).openAssistant()`);
            await has(".assistant-foot .assistant-hold");
            await still(".assistant-overlay");

            const middle = `(() => { const { left, width } = document.querySelector(".assistant-hold").getBoundingClientRect();
            return Math.round(left + width / 2); })()`;
            const rest = await read<number>(middle);

            await page.evaluate(`(await import("/assistant-state.js")).startHold("pointer")`);
            await see(`document.querySelector('.assistant-overlay[data-state="listening"]')`);
            await page.evaluate(`globalThis.scriptedSpeech.now.say("say it aloud")`);
            await page.evaluate(`(await import("/assistant-state.js")).releaseHold("pointer")`);
            await has('.assistant-overlay[data-state="speaking"] .assistant-stop');
            await still(".assistant-overlay");
            assert.equal(await read<number>(middle), rest, `at ${width}`);
            assert.deepEqual(
                await read(`(() => {
                const mic = document.querySelector(".assistant-hold").getBoundingClientRect();
                const stop = document.querySelector(".assistant-stop").getBoundingClientRect();
                const range = document.createRange();
                range.selectNodeContents(document.querySelector(".assistant-hint"));
                const hint = range.getBoundingClientRect();
                const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;

                return [apart(mic, stop), apart(stop, hint), stop.right <= innerWidth, hint.right <= innerWidth];
            })()`),
                [true, true, true, true],
                `at ${width}`,
            );
            await page.click({ selector: ".assistant-stop" });
            await see(`!document.querySelector('.assistant-overlay[data-state="speaking"]')`);
            await page.evaluate(`(await import("/assistant-mode.js")).closeAssistant()`);
            await gone(".assistant-overlay");
        }

        assert.ok(await read<number>(`globalThis.scriptedVoice.stopped`));
        await page.evaluate(`
        (await import("/speech.js")).setSpeeches(() => []);
        (await import("/theme.js")).setPrefs({ assistantSpeak: false });
    `);
        await page.setViewport(DESKTOP);
    },
);

test(
    "in safe mode the app's own plain panel and voice screen keep every control",
    real,
    async () => {
        await page.navigate(`${base}/s/${sessionId}?noext=1`);
        await has(".composer textarea");
        await openPanel();
        await has(".pip-plain-head");
        await see(
            `document.querySelector(".pip-plain-body")?.textContent.includes("reply: what needs me")`,
        );
        await page.type({ selector: ".pip-panel textarea" }, "plain words");
        await page.press("Enter");
        await see(
            `document.querySelector(".pip-plain-body").textContent.includes("reply: plain words")`,
        );
        // With a key: a tap here would hold back the click on the voice screen's Close, as a double tap (`back.js`).
        await page.evaluate(
            `document.querySelector('.pip-panel [aria-label="Close PiP"]').focus()`,
        );
        await page.press("Enter");
        await gone(".pip-panel");
        await scriptSpeech();
        await page.evaluate(`(await import("/assistant-mode.js")).openAssistant()`);
        await has(".assistant-plain .assistant-hold");
        await has(".assistant-plain .assistant-close");
        await still(".assistant-overlay");
        await page.click({ selector: ".assistant-close" });
        await gone(".assistant-overlay");
        await page.evaluate(`(await import("/safe-mode.js")).leaveSafeMode()`);
    },
);

test(
    "with the module off nothing of PiP shows, and what it said stays readable",
    real,
    async () => {
        const pipId = await app.pip.ensure(owner(app));

        await enable("pip.ts", false);
        await see(`(await import("/store.js")).store.state.server?.pip !== true`);
        await openPanel();
        await page.evaluate(`(await import("/assistant-mode.js")).openAssistant()`);
        await drawn();
        assert.equal(
            await read(
                `document.querySelectorAll(".pip-panel, .pip-corner, .assistant-overlay, .rail-pip").length`,
            ),
            0,
        );
        await page.navigate(`${base}/s/${Number(pipId)}`);
        await see(
            `document.querySelector(".transcript, .scroller")?.textContent.includes("reply: plain words")`,
        );
        await enable("pip.ts", true);
        await page.navigate(`${base}/s/${sessionId}`);
        await waitForModules(page, "pip");
        await openPanel();
        await see(`document.querySelector(".pip-reply:last-of-type")`);
        await has(".pip-panel .pip-head");
    },
);
