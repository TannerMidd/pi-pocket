import { cleanUp, newSession, openApp, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const landscape = (height: number) => ({ width: 844, height, scale: 1, mobile: true });

after(cleanUp);

async function withComposer(check: (page: BrowserPage) => Promise<void>) {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "composer-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        await page.setViewport(landscape(390));
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await until(
            async () =>
                (await page.evaluate(
                    `return String(!!document.querySelector(".composer textarea"))`,
                )) === "true",
            "the message box",
        );
        await check(page);
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
}

test(
    "Freehand (experimental) pauses the goal bar and removes /until from suggestions",
    real,
    async () => {
        await withComposer(async (page) => {
            await page.evaluate(`
            const { actions } = await import("/store.js");
            await actions.setGoal("echo check");
        `);
            assert.ok(await page.waitFor({ selector: ".goal-bar.working" }));

            for (const enabled of [true, false]) {
                await page.evaluate(`
                const { api } = await import("/store.js");
                await api("extensions/freehand.ts", { enabled: ${enabled} });
            `);
                const label = enabled ? "Paused:" : "Until";

                await until(
                    async () =>
                        (await page.evaluate(
                            `return document.querySelector(".goal-bar strong")?.textContent`,
                        )) === label,
                    label,
                );
                assert.equal(
                    await page.evaluate(`
                const { parseCommand, suggestCommands } = await import("/commands.js");
                return !!parseCommand("/until echo check") &&
                    suggestCommands("/until").some((command) => command.name === "until") === ${!enabled};
            `),
                    "true",
                );
            }
        });
    },
);

test("a prompt template named until stays hidden while Freehand hides /until", real, async () => {
    await withComposer(async (page) => {
        for (const enabled of [true, false]) {
            await page.evaluate(`
                const { api, store } = await import("/store.js");
                await api("extensions/freehand.ts", { enabled: ${enabled} });
                const { conversationId, view } = store.state;
                store.set({ templates: { conversationId, cwd: view.agent?.cwd, at: Date.now(),
                    list: [{ name: "until", description: "A prompt template" }] } });
            `);
            await until(
                async () =>
                    (await page.evaluate(`
                        const { freehandOn } = await import("/commands.js");
                        return String(freehandOn() === ${enabled});
                    `)) === "true",
                enabled ? "Freehand on" : "Freehand off",
            );
            const shown = await page.evaluate(`
                const { parseCommand, suggestCommands } = await import("/commands.js");
                const suggested = suggestCommands("/until");
                return JSON.stringify({
                    until: suggested.filter((command) => command.name === "until").length,
                    template: suggested.some((command) => command.template === true),
                    parsed: !!parseCommand("/until npm test"),
                });
            `);

            assert.deepEqual(JSON.parse(shown), {
                until: enabled ? 0 : 1,
                template: false,
                parsed: true,
            });
        }
    });
});

test("send mode changes keep focus and tap targets in place", real, async () => {
    await withComposer(async (page) => {
        await until(
            async () =>
                (await page.evaluate(`
                const { store, viewSynced } = await import("/store.js");
                return viewSynced(store.state.conversationId);
            `)) === "true",
            "the live conversation",
        );
        await page.evaluate(`
            (await import("/theme.js")).setPrefs({ motion: "fluid" });
            const { store } = await import("/store.js");
            const { view } = store.state;
            window.sendLeft = document.querySelector(".send-button").getBoundingClientRect().left;
            store.set({ view: { ...view, live: { ...view.live, busy: true } } });
        `);
        assert.ok(await page.waitFor({ selector: ".mode-switch .slide-x" }));
        const before = await page.evaluate(`
            const group = document.querySelector(".mode-switch");
            const current = group.querySelector("button.on");
            const thumb = group.querySelector(".slide-x");
            const fill = getComputedStyle(thumb).backgroundColor;
            thumb.remove();
            const fallback = getComputedStyle(current).backgroundColor;
            group.prepend(thumb);
            current.focus();
            return fill === fallback && fill !== "rgba(0, 0, 0, 0)" &&
                document.querySelector(".send-button").getBoundingClientRect().left === window.sendLeft;
        `);

        assert.equal(before, "true", "Send stays put and the same choice shows before measurement");
        await page.press("ArrowLeft");
        await page.press("ArrowRight");
        await page.press("ArrowRight");
        const aligned = () =>
            page.evaluate(`
            const group = document.querySelector(".mode-switch");
            const current = group.querySelector('button.on[aria-checked="true"][tabindex="0"]');
            const thumb = group.querySelector(".slide-x");
            const r = current.getBoundingClientRect();
            const t = thumb.getBoundingClientRect();
            return document.activeElement === current &&
                document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === current &&
                Math.abs(t.x - r.x) < 1 && Math.abs(t.width - r.width) < 1 &&
                getComputedStyle(thumb).backgroundColor !== "rgba(0, 0, 0, 0)";
        `);

        assert.ok(await page.waitFor({ selector: ".mode-switch button:nth-of-type(2).on:focus" }));
        await until(async () => (await aligned()) === "true", "Queue after reversing the slide");
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "reduced" });`);
        await page.press("ArrowRight");
        assert.ok(await page.waitFor({ selector: ".mode-switch button.interrupt.on:focus" }));
        await until(async () => (await aligned()) === "true", "Interrupt without motion");
        await page.setViewport({ ...landscape(844), width: 390 });
        await page.evaluate(`document.querySelector(".mode-pick-button").focus()`);
        await page.press("ArrowDown");
        assert.ok(
            await page.waitFor({
                selector: '.mode-menu [aria-checked="true"].interrupt:focus',
            }),
        );
        await page.press("Escape");
        assert.ok(
            await page.waitFor({ selector: '.mode-pick-button[aria-expanded="false"]:focus' }),
        );
        assert.ok(await page.waitFor({ selector: ".mode-pick:not(:has(.mode-menu))" }));
    });
});

test("a quote moves a following transcript, not a reader or the editor", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ ...landscape(844), width: 390 });
        await page.evaluate(`
            (await import("/theme.js")).setPrefs({ motion: "full", quoteStyle: "separate" });
            const box = document.querySelector(".composer textarea");
            box.value = "Show me the walking route and the next stop. ".repeat(38);
            box.dispatchEvent(new InputEvent("input", { bubbles: true }));
        `);
        assert.ok(await page.waitFor({ selector: ".send-button.ready" }));
        await page.evaluate(`document.querySelector(".send-button").click()`);
        assert.ok(await page.waitFor({ selector: ".reply .md" }));
        assert.ok(await page.waitFor({ selector: ".composer:not(.busy)" }));
        await page.type({ selector: ".composer textarea" }, "This draft stays put.");
        const result = await page.evaluate(`
            const frame = () => new Promise(requestAnimationFrame);
            const { quoteReply } = await import("/store.js");
            const scroller = document.querySelector(".pane > .scroller");
            const column = scroller.querySelector(".transcript");
            const box = document.querySelector(".composer textarea");
            await document.fonts.ready;
            scroller.scrollTop = scroller.scrollHeight;
            await frame();
            await frame();
            const editor = box.getBoundingClientRect().top;
            const gap = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
            // A scroll from following the answer arrives after a resize, before the observer.
            const answer = column.querySelector(".reply");
            answer.style.marginBottom = "160px";
            scroller.dispatchEvent(new Event("scroll"));
            await frame();
            await frame();
            const delayed = gap();
            answer.style.removeProperty("margin-bottom");
            await frame();
            await frame();
            quoteReply("The next stop.");
            for (let i = 0; i < 10 && !column.hasAttribute("data-shifting"); i++) await frame();
            const moving = column.hasAttribute("data-shifting");
            const follow = gap();
            const drift = box.getBoundingClientRect().top - editor;
            scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -80 }));
            const interrupted = !column.hasAttribute("data-shifting");
            scroller.scrollTop -= 220;
            await frame();
            await frame();
            const top = scroller.scrollTop;
            document.querySelector(".quote-strip button").click();
            await frame();
            await frame();
            return JSON.stringify({ moving, delayed, follow, drift, interrupted,
                still: top > 0 && scroller.scrollTop === top && !column.hasAttribute("data-shifting"),
                focused: box === document.activeElement, text: box.value });
        `);

        assert.deepEqual(JSON.parse(result), {
            moving: true,
            delayed: 0,
            follow: 0,
            drift: 0,
            interrupted: true,
            still: true,
            focused: true,
            text: "This draft stays put.",
        });
    });
});

test("filtering commands holds the conversation and a dismissal can reverse", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ ...landscape(844), width: 390 });
        const result = await page.evaluate(`
            (await import("/theme.js")).setPrefs({ motion: "full" });
            const box = document.querySelector(".composer textarea");
            const chat = document.querySelector(".pane > .scroller");
            const frame = () => new Promise(requestAnimationFrame);
            const type = async text => {
                box.value = text;
                box.dispatchEvent(new InputEvent("input", { bubbles: true }));
                await frame();
                return chat.clientHeight;
            };
            box.focus();
            await frame();
            await frame();
            const initial = chat.clientHeight;
            const all = await type("/");
            const one = await type("/mo");
            const list = document.getElementById(box.getAttribute("aria-controls"));
            box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            await frame();
            const closed = list.inert && !box.hasAttribute("aria-activedescendant");
            await type("");
            await type("/");
            const active = document.getElementById(box.getAttribute("aria-activedescendant"));
            return JSON.stringify({ stable: initial === all && one === all, closed,
                open: !list.inert && list.contains(active) && document.activeElement === box });
        `);

        assert.deepEqual(JSON.parse(result), { stable: true, closed: true, open: true });
    });
});

test("slash suggestions settle when the keyboard changes the available height", real, async () => {
    await withComposer(async (page) => {
        const phone = (height: number) => ({ ...landscape(height), width: 390 });
        const placement = async () =>
            page.evaluate(`
                const frames = [];
                for (let i = 0; i < 12; i++) {
                    await new Promise(requestAnimationFrame);
                    const menu = document.querySelector("#composer-options");
                    frames.push(menu.hasAttribute("data-floating") ? "floating" : "inline");
                }
                return [...new Set(frames.slice(4))].join(", ");
            `);

        await page.setViewport(phone(350));
        await page.evaluate(`document.querySelector(".composer textarea").focus()`);
        await page.type(undefined, "/");
        assert.equal(await placement(), "inline");
        await page.setViewport(phone(844));
        assert.equal(await placement(), "floating");

        // A keyboard can shrink only the visual viewport while the list stays open.
        await page.evaluate(`
            Object.defineProperty(visualViewport, "height", { value: 350, configurable: true });
            visualViewport.dispatchEvent(new Event("resize"));
        `);
        assert.equal(await placement(), "inline");
        await page.evaluate(`
            delete visualViewport.height;
            visualViewport.dispatchEvent(new Event("resize"));
        `);
        assert.equal(await placement(), "floating");
    });
});

test("a file and a quote share the landscape row without covering Back or Send", real, async () => {
    await withComposer(async (page) => {
        await page.evaluate(`
            (await import("/theme.js")).setPrefs({ quoteStyle: "separate" });
            const files = new DataTransfer();
            files.items.add(new File(["Times"], "timetable-for-the-long-journey.csv", { type: "text/csv" }));
            document.querySelector(".composer").dispatchEvent(new DragEvent("drop", { dataTransfer: files, bubbles: true }));
            (await import("/store.js")).quoteReply("The next stop is Central.");
        `);
        assert.ok(await page.waitFor({ selector: ".composer .files + .quote-strips" }));
        assert.ok(await page.waitFor({ selector: ".send-button.ready" }));
        await page.setViewport(landscape(320));
        const hits = await page.evaluate(`
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return [".topbar-back", ".files .chip button", ".quote-strip button", ".composer textarea", ".send-button"]
                .every(selector => {
                    const button = document.querySelector(selector);
                    const r = button.getBoundingClientRect();
                    return r.top >= 0 && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
                });
        `);

        assert.equal(hits, "true");
    });
});

test("a failed upload stays reachable and retry keeps the draft in focus", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ width: 390, height: 350, scale: 1, mobile: true });
        await page.evaluate(`document.querySelector(".composer textarea").focus()`);
        await page.type(
            undefined,
            "Line one\nLine two\nLine three\nThe bridge closes at four.\nWhich way?\n",
        );
        await page.evaluate(`
            const paste = new DataTransfer();
            paste.setData("text/plain", "Platform times\\n".repeat(24));
            document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: paste, bubbles: true }));
            const { actions } = await import("/store.js");
            const upload = actions.upload;
            actions.upload = async file => {
                if (file.name === "notes.txt") {
                    actions.upload = upload;
                    throw new Error("Interrupted");
                }
                return upload(file);
            };
            const files = new DataTransfer();
            for (const name of ["train-times-for-the-whole-week.csv", "notes.txt"]) {
                files.items.add(new File(["North Park"], name, { type: "text/plain" }));
            }
            document.querySelector(".composer").dispatchEvent(new DragEvent("drop", { dataTransfer: files }));
        `);
        assert.ok(await page.waitFor({ selector: '.files[aria-busy="false"] .chip-retry' }));
        const shown = await page.evaluate(`
            const retry = document.querySelector(".chip-retry");
            const r = retry.getBoundingClientRect();
            const visible = retry.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            const chip = retry.closest(".chip").getBoundingClientRect();
            const list = retry.closest(".files").getBoundingClientRect();
            const box = document.querySelector(".composer textarea");
            const style = getComputedStyle(box);
            const line = parseFloat(style.lineHeight);
            const bridge = parseFloat(style.paddingTop) + 3 * line - box.scrollTop;
            const caret = box.selectionStart === box.value.length && box.scrollHeight - box.scrollTop <= box.clientHeight + 1;
            retry.focus();
            return JSON.stringify([visible, chip.top > list.top && chip.bottom < list.bottom,
                bridge >= -1 && bridge + line <= box.clientHeight, caret]);
        `);

        assert.deepEqual(JSON.parse(shown), [true, true, true, true]);
        await page.press("Enter");
        assert.ok(await page.waitFor({ selector: ".send-button.ready" }));
        assert.equal(
            await page.evaluate(`return document.activeElement.matches(".composer textarea")`),
            "true",
        );
    });
});

test("the landscape keyboard leaves commands and Send reachable", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport(landscape(290));
        await page.evaluate(`
            const box = document.querySelector(".composer textarea");

            box.focus();
            box.value = "/";
            box.dispatchEvent(new InputEvent("input", { bubbles: true }));
        `);
        await page.press("ArrowDown");
        await until(
            async () =>
                (await page.evaluate(`
                    const box = document.activeElement;
                    const list = document.getElementById(box.getAttribute("aria-controls"));
                    const option = document.getElementById(box.getAttribute("aria-activedescendant"));

                    return String(box.matches(".composer textarea") && list?.ariaLabel && option &&
                        option === list.querySelectorAll("[role=option]")[1] &&
                        option.ariaSelected === "true" && option.getBoundingClientRect().top >= 0);
                `)) === "true",
            "the active command in the named list",
        );
        // An approval can leave just one row at the same window size, before any further keystroke.
        await page.setViewport(landscape(390));
        await page.press("ArrowDown");
        const kept = await page.evaluate(`
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const chat = document.querySelector(".pane > .scroller");
            const box = document.activeElement;
            const selected = document.getElementById(box.getAttribute("aria-activedescendant"));
            chat.dataset.approval = "pending";
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const r = selected.getBoundingClientRect();
            const visible = [1, r.height - 1].every(dy =>
                selected.contains(document.elementFromPoint(r.x + r.width / 2, r.top + dy)));
            delete chat.dataset.approval;
            return String(visible && document.activeElement === box);
        `);

        assert.equal(kept, "true", "the approval must not hide the selected command");
        await page.setViewport(landscape(170));
        await until(
            async () =>
                (await page.evaluate(`
                    const option = document.querySelector(".command.on");
                    const r = option.getBoundingClientRect();

                    return String([1, r.height / 2, r.height - 1].every(dy =>
                        document.elementFromPoint(r.x + r.width / 2, r.y + dy)?.closest("button") === option));
                `)) === "true",
            "the selected command remains fully tappable after the keyboard opens",
        );
        await page.press("Escape");
        const hits = await page.evaluate(`
            const box = document.activeElement;
            const send = document.querySelector(".send-button");
            const r = send.getBoundingClientRect();

            return String(box.matches(".composer textarea") && !box.hasAttribute("aria-activedescendant") &&
                box.getBoundingClientRect().top >= 0 && [1, r.height / 2, r.height - 1].every(dy =>
                    document.elementFromPoint(r.x + r.width / 2, r.y + dy)?.closest("button") === send));
        `);

        assert.equal(hits, "true", "a tap on Send must not hit Account in the rail");
        // The padding returns before the editor can grow. It must not push the row
        // under the status line, which takes a tap to show a notice.
        await page.setViewport(landscape(270));
        const covered = await page.evaluate(`
            const buttons = document.querySelectorAll(".composer-row button");

            return JSON.stringify([...buttons].filter(button => {
                const r = button.getBoundingClientRect();

                return r.width && document.elementFromPoint(r.x + r.width / 2, r.bottom - 1)
                    ?.closest("button") !== button;
            }).map(button => button.className));
        `);

        assert.deepEqual(JSON.parse(covered), []);
    });
});

test("a landscape file hint leaves Back and Send in reach", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ ...landscape(320), width: 568 });
        await page.type({ selector: ".composer textarea" }, "Read @chapter-3.md ");
        assert.ok(await page.waitFor({ selector: ".command-hint button" }));
        const covered = await page.evaluate(`
            // The hint changes the footer size. Let the dock fit the pane before checking taps.
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const buttons = [".topbar-back", ".command-hint button", ".send-button"];

            return JSON.stringify(buttons.filter(selector => {
                const button = document.querySelector(selector);
                const r = button.getBoundingClientRect();

                return r.top < 0 || !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            }));
        `);

        assert.deepEqual(JSON.parse(covered), []);
    });
});

test("a long landscape draft keeps Back, the conversation and Send in view", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ ...landscape(320), width: 568 });
        await page.evaluate(`
            document.documentElement.dataset.density = "compact";
            document.querySelector(".composer textarea").focus();
        `);
        const draft = "A line of the draft\n".repeat(10) + "Last line.";

        await page.type(undefined, draft);
        await page.press("ArrowLeft");
        await page.type(undefined, " here", { append: true });
        const result = await page.evaluate(`
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const box = document.querySelector(".composer textarea");
            const chat = document.querySelector(".pane > .scroller");
            const hits = selector => {
                const button = document.querySelector(selector);
                const r = button.getBoundingClientRect();

                return [1, r.height / 2, r.height - 1].every(dy =>
                    button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + dy)));
            };

            return JSON.stringify({
                back: hits(".topbar-back"),
                send: hits(".send-button"),
                conversation: chat.clientHeight >= 6 * parseFloat(getComputedStyle(document.documentElement).fontSize),
                editing: document.activeElement === box && box.value.endsWith("Last line here.") &&
                    box.selectionStart === box.value.length - 1 && box.selectionEnd === box.selectionStart,
                lastLine: box.scrollHeight - box.scrollTop - box.clientHeight <= 8,
            });
        `);

        assert.deepEqual(JSON.parse(result), {
            back: true,
            send: true,
            conversation: true,
            editing: true,
            lastLine: true,
        });
    });
});

test("a keyboard resize follows the end caret but not a reader", real, async () => {
    await withComposer(async (page) => {
        const draft = "A line of the draft\n".repeat(10) + "End of draft";

        // Deliver the visual resize before the browser reports the field's growth to ResizeObserver.
        await page.evaluate(`
            const box = document.querySelector(".composer textarea");

            box.focus();
            box.addEventListener("input", () => {
                Object.defineProperty(visualViewport, "height", { value: 215, configurable: true });
                visualViewport.dispatchEvent(new Event("resize"));
            }, { once: true });
        `);
        await page.type(undefined, draft);
        await until(
            async () =>
                (await page.evaluate(`
                    const box = document.activeElement;

                    return String(box.matches(".composer textarea") && box.scrollTop > 0 &&
                        box.selectionStart === ${draft.length} &&
                        getComputedStyle(box).getPropertyValue("--keyboard-viewport") === "215px" &&
                        box.scrollHeight - box.scrollTop - box.clientHeight <= 8);
                `)) === "true",
            "the end caret above the keyboard",
        );
        const reading = await page.evaluate(`
            const box = document.activeElement;
            const height = box.clientHeight;
            const frame = () => new Promise(resolve => requestAnimationFrame(resolve));

            box.scrollTop = 0;
            await frame();
            delete visualViewport.height;
            visualViewport.dispatchEvent(new Event("resize"));
            await frame();
            await frame();
            return String(box.clientHeight > height && box.scrollTop === 0);
        `);

        assert.equal(reading, "true", "closing the keyboard must keep the reading position");
    });
});

test("a second tab drops only the pending draft the sender confirms", real, async () => {
    await withComposer(async (page) => {
        // A second document shares local storage but has its own composer and in-flight sends.
        const field = `window.other.contentDocument.querySelector(".composer textarea")`;
        const file = `window.other.contentDocument.querySelector(".composer .chip-name")`;

        const start = async (attached: boolean) => {
            await page.evaluate(`
                const { drafts, store } = await import("/store.js");
                const { beginSend, chipOf, endSend, saveAttached } = await import("/composer-drafts.js");
                const id = store.state.conversationId;
                const text = "Check the example";
                const files = ${attached} ? ["example.txt"] : [];

                drafts.set(id, text);
                saveAttached(id, files.map(path => chipOf({ path, name: path, size: 12 })));
                window.send = () => beginSend(id, { text, files }, ["message", text, files]);
                window.pending = send();
                window.finish = ok => endSend(id, pending, ok);
                window.saved = () => drafts.get(id);
                window.other?.remove();
                window.other = document.createElement("iframe");
                other.src = location.href;
                document.body.append(other);
            `);
            await until(
                async () =>
                    (await page.evaluate(`return ${field}?.value === "Check the example" &&
                        Boolean(${file}) === ${attached}`)) === "true",
                "the pending draft in the second tab",
            );
        };

        await start(true);
        assert.equal(
            await page.evaluate(`
                finish(false);
                const first = pending.requestId;

                window.pending = send();

                return pending.requestId === first && saved() === ${field}.value && Boolean(${file});
            `),
            "true",
            "a failed send keeps the draft and its retry id",
        );
        await page.evaluate(`finish(true)`);
        await until(
            async () =>
                (await page.evaluate(`return ${field}?.value === "" && !${file} && !saved()`)) ===
                "true",
            "the receipt clears the restored draft without a remount",
        );

        await start(false);
        const saved = await page.evaluate(`
            const box = ${field};
            const original = box.value;

            for (const value of ["", original]) {
                box.value = value;
                box.dispatchEvent(new Event("input", { bubbles: true }));
                await Promise.resolve();
            }

            finish(true);

            return saved();
        `);

        assert.equal(saved, "Check the example", "the same words retyped are a new draft");
    });
});

test("a cached box keeps its files when sign-in finishes before its effects", real, async () => {
    await withComposer(async (page) => {
        const restored = await page.evaluate(`
            const { h, render } = await import("preact");
            const { Composer } = await import("/composer.js");
            const { store, drafts } = await import("/store.js");
            const { personStorage } = await import("/person-storage.js");
            const { me, conversationId } = store.state;
            const key = "attached." + conversationId;
            const saved = JSON.stringify([{ name: "notes.txt", path: "notes.txt", size: 12 }]);
            const root = document.createElement("div");

            drafts.set(conversationId, "Check these notes");
            personStorage.set(key, saved);
            // The device copy renders before /api/me. The answer unlocks storage in the
            // same turn, so the next render flushes the first one's pending effects.
            personStorage.identify(null);
            store.set({ me: undefined });
            render(h(Composer), root);
            const hidden = !root.querySelector(".chip") && !root.querySelector("textarea").value;

            personStorage.identify(me.id);
            store.set({ me });
            render(h(Composer), root);
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const result = [hidden, root.querySelector("textarea").value,
                root.querySelector(".chip-name")?.textContent, personStorage.get(key) === saved];

            render(null, root);

            return JSON.stringify(result);
        `);

        assert.deepEqual(JSON.parse(restored), [true, "Check these notes", "notes.txt", true]);
    });
});

/** Headless Chromium on macOS does not move the caret on Control+Home. */
async function draftStart(page: BrowserPage) {
    if (process.platform === "darwin") {
        await page.press("Ctrl+a");
        await page.press("ArrowLeft");
    } else {
        await page.press("Ctrl+Home");
    }
}

test("Mention follows a selection but an inline extension insert appends", real, async () => {
    await withComposer(async (page) => {
        const button = '.file-tools [title="Mention it in the message box"]';
        const prefix = 'Compare @"Road map.md" ';
        const rest = "and continue\n" + "A line of text\n".repeat(24) + "End.";

        writeFileSync(join(work, "Road map.md"), "# June");
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await page.type({ selector: ".composer textarea" }, `Compare ${rest}`);
        await draftStart(page);
        await page.press(
            process.platform === "darwin" ? "Alt+Shift+ArrowRight" : "Ctrl+Shift+ArrowRight",
        );
        assert.equal(
            await page.evaluate(`
                const box = document.querySelector(".composer textarea");

                return box.value.slice(box.selectionStart, box.selectionEnd).trim();
            `),
            "Compare",
        );
        await page.evaluate(`(await import("/ui.js")).openFile("Road map.md")`);
        assert.ok(await page.waitFor({ selector: button }));
        await page.evaluate(`
            const sheet = document.querySelector(".sheet");

            await Promise.allSettled(sheet.getAnimations().map(a => a.finished));
        `);
        await page.click({ selector: button });
        const placed = await page.evaluate(`
            const box = document.querySelector(".composer textarea");

            return JSON.stringify([box.value, box.selectionStart, box.selectionEnd,
                document.activeElement === box, box.scrollTop < parseFloat(getComputedStyle(box).lineHeight)]);
        `);

        assert.deepEqual(JSON.parse(placed), [
            prefix + rest,
            prefix.length,
            prefix.length,
            true,
            true,
        ]);
        await page.type(undefined, "then ", { append: true });
        await page.evaluate(
            `(await import("/store.js")).insertIntoComposer("@next.ts ", [], { inline: true })`,
        );
        await until(
            async () =>
                (await page.evaluate(
                    `return document.querySelector(".composer textarea").value`,
                )) === `${prefix}then ${rest} @next.ts `,
            "the next word in place and the extension text at the end",
        );
    });
});

test("a phone resumes a selection only in the same draft", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });

        const draft = "Please check\nthis caption.";

        const revisit = async (change?: string) => {
            await page.evaluate(`
                const { drafts, navigate, store } = await import("/store.js");
                const id = store.state.conversationId;
                const changed = ${JSON.stringify(change)};

                navigate(null);
                await new Promise(requestAnimationFrame);

                if (changed !== undefined) {
                    drafts.set(id, changed);
                }

                navigate(id);
            `);
            await until(
                async () =>
                    (await page.evaluate(
                        `return String(!!document.querySelector(".composer textarea"))`,
                    )) === "true",
                "the draft after reopening",
            );
            const state = await page.evaluate(`
                const box = document.querySelector(".composer textarea");

                return JSON.stringify([box.value, box.selectionStart, box.selectionEnd,
                    box.selectionDirection, document.activeElement === box]);
            `);

            return JSON.parse(state);
        };

        await page.type({ selector: ".composer textarea" }, draft);
        await draftStart(page);
        await page.press("End");
        await page.press("Shift+ArrowLeft");
        assert.deepEqual(await revisit(), [draft, 11, 12, "backward", false]);

        // A different draft of the same length must not inherit the selection.
        const newer = draft.replace("check", "proof");
        // A fresh caret has direction "none" on macOS and "forward" on other platforms.
        const direction = await page.evaluate(`
            const field = document.createElement("textarea");

            field.value = ${JSON.stringify(newer)};
            return field.selectionDirection;
        `);

        assert.deepEqual(await revisit(newer), [
            newer,
            newer.length,
            newer.length,
            direction,
            false,
        ]);
    });
});

test("a long paste is never lost without notice", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.type({ selector: ".composer textarea" }, "See ");
        await page.evaluate(`
            const box = document.querySelector(".composer textarea");
            const data = new DataTransfer();

            data.setData("text/plain", "line\\n".repeat(30));
            box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
        `);
        const label = "[Pasted text #1 · 30 lines]";
        const value = async () =>
            await page.evaluate(`return document.querySelector(".composer textarea").value`);

        await until(async () => (await value()) === `See ${label}`, "the placeholder");
        await page.press("Backspace");
        assert.equal(await value(), "See ");
        assert.ok(await page.waitFor({ text: "Pasted text #1 taken out of the message" }));
        await page.press("Ctrl+z");
        await until(async () => (await value()) === `See ${label}`, "the placeholder back");

        await page.evaluate(`
            const box = document.querySelector(".composer textarea");

            box.value = box.value.replace(" lines]", " lines");
            box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText" }));
        `);
        await page.press("Ctrl+Enter");
        assert.ok(await page.waitFor({ text: "lost part of its placeholder" }));
        assert.equal(await value(), `See ${label.slice(0, -1)}`);
    });
});

test("Ctrl+R searches what was sent and gives the draft back", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.evaluate(`
            const { remember } = await import("/history.js");
            const { store } = await import("/store.js");
            const scope = { person: store.state.me.id, conversation: store.state.conversationId };

            remember("Check the ferry timetable import", scope);
            remember("Remember the keyboard focus", scope);
        `);
        const value = async () =>
            await page.evaluate(`return document.querySelector(".composer textarea").value`);

        await page.type({ selector: ".composer textarea" }, "Please check the ");
        await page.press("Ctrl+r");
        await until(async () => (await value()) === "", "the box empty for the search");
        await page.type(undefined, "ferry", { append: true });
        assert.ok(await page.waitFor({ text: "Check the ferry timetable import" }));

        await page.press("Escape");
        await until(async () => (await value()) === "Please check the ", "the draft back");

        await page.press("Ctrl+r");
        await page.type(undefined, "ferry", { append: true });
        await page.press("Enter");
        await until(
            async () => (await value()) === "Check the ferry timetable import",
            "the message found",
        );
        await page.click({ selector: ".history-hint button" });
        await until(async () => (await value()) === "Please check the ", "Back to draft");
    });
});

test(
    "leaving Ctrl+R history search does not overwrite a newer draft saved in another tab",
    real,
    async () => {
        await withComposer(async (page) => {
            await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
            await page.evaluate(`
            const { remember } = await import("/history.js");
            const { store } = await import("/store.js");
            const scope = { person: store.state.me.id, conversation: store.state.conversationId };

            remember("Check the ferry timetable import", scope);
        `);
            const value = async () =>
                await page.evaluate(`return document.querySelector(".composer textarea").value`);

            await page.type({ selector: ".composer textarea" }, "Old draft from tab A");
            await page.press("Ctrl+r");
            await until(async () => (await value()) === "", "the box empty for the search");
            await page.type(undefined, "ferry", { append: true });
            assert.ok(await page.waitFor({ text: "Check the ferry timetable import" }));

            // Search words must stay out of saved localStorage drafts, and leaving the tab or switching
            // sessions must not overwrite a newer draft (or its quotes) saved by another tab.
            const results = await page.evaluate(`
            const { drafts, store } = await import("/store.js");
            const { loadPieces, savePieces } = await import("/composer-drafts.js");
            const id = store.state.conversationId;
            const whileSearching = drafts.get(id);
            const newerDraft = "> tab B quote\\n\\nNewer draft from tab B";
            const newerPieces = [{ start: 0, end: 13, text: "> tab B quote" }];

            drafts.set(id, newerDraft);
            savePieces(id, newerPieces);
            dispatchEvent(new Event("pagehide"));
            const afterPageHide = { draft: drafts.get(id), pieces: loadPieces(id) };

            return JSON.stringify({ id, whileSearching, afterPageHide, newerDraft, newerPieces });
        `);
            const parsed = JSON.parse(results);

            assert.equal(parsed.whileSearching, "Old draft from tab A");
            assert.equal(parsed.afterPageHide.draft, parsed.newerDraft);
            assert.deepEqual(parsed.afterPageHide.pieces, parsed.newerPieces);

            // Unmounting the composer (e.g. navigating away / switching sessions) must also keep the newer draft.
            await page.evaluate(`
            const { navigate } = await import("/store.js");

            navigate(null);
        `);
            await until(
                async () =>
                    (await page.evaluate(
                        `return String(!document.querySelector(".composer textarea"))`,
                    )) === "true",
                "composer unmounted after leaving session",
            );

            const afterLeave = JSON.parse(
                await page.evaluate(`
                const { drafts } = await import("/store.js");
                const { loadPieces } = await import("/composer-drafts.js");

                return JSON.stringify({
                    draft: drafts.get(${parsed.id}),
                    pieces: loadPieces(${parsed.id}),
                });
            `),
            );

            assert.equal(afterLeave.draft, parsed.newerDraft);
            assert.deepEqual(afterLeave.pieces, parsed.newerPieces);

            // Return to the session: Escape after ↑ -> Ctrl+R keeps another tab's newer draft in storage.
            await page.evaluate(`
            const { navigate } = await import("/store.js");

            navigate(${parsed.id});
        `);
            await until(
                async () =>
                    (await page.evaluate(
                        `return String(!!document.querySelector(".composer textarea"))`,
                    )) === "true",
                "composer mounted again",
            );
            await page.evaluate(`
            const box = document.querySelector(".composer textarea");

            box.focus();
            box.setSelectionRange(0, 0);
        `);
            await page.press("ArrowUp");
            await until(
                async () => (await value()) === "Check the ferry timetable import",
                "browsing recalled message",
            );
            await page.press("Ctrl+r");
            await until(async () => (await value()) === "", "search opened from browsing");
            await page.evaluate(`
            const { drafts, store } = await import("/store.js");

            drafts.set(store.state.conversationId, "Even newer draft from tab C");
        `);
            await page.press("Escape");
            await until(
                async () => (await value()) === parsed.newerDraft,
                "original draft back in this tab's box",
            );
            const storedAfterEscape = await page.evaluate(`
            const { drafts, store } = await import("/store.js");

            return drafts.get(store.state.conversationId);
        `);

            assert.equal(storedAfterEscape, "Even newer draft from tab C");
        });
    },
);

test(
    "conversation views compose real controls, change in place and fail back to core",
    real,
    async () => {
        const folder = join(root, "data", "extensions");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, "writing.ts"),
            `/** Writing views. */\nexport default (_, web) => { web.client("writing.js"); };`,
        );
        writeFileSync(
            join(folder, "writing.js"),
            `export const pocketApi = 2;
        export default function (pocket) {
            const { h } = pocket;
            const add = (slot, component, id = slot) => pocket.view({ slot, id, title: id, component });
            add("conversation", ({ model, parts }) => {
                window.rows = model.rows;
                return h("section", { id: "feed" }, h(parts.Transcript));
            });
            add("message", ({ model, parts }) =>
                h("section", { id: "question", title: model.text }, h(parts.Header), h(parts.Body)));
            add("turn", ({ model, parts }) =>
                h("section", { id: "answer", title: model.text }, h(parts.Text), h(parts.Actions)));
            add("composer", ({ model, parts, actions }) => {
                window.editor = { model, actions };
                return [h(parts.Editor), h("button", { id: "chip", onClick: () => actions.insert("here ") }, "Here"),
                    h(parts.Attach), h(parts.Delivery)];
            });
            add("composer", ({ parts }) => h(parts.Editor), "incomplete");
            add("conversation", ({ model }) => h("div", { id: "summary" }, model.rows.at(-1)?.text), "summary");
            window.registered = true;
        }`,
        );
        await withComposer(async (page) => {
            const check = (condition: string) =>
                until(
                    async () => (await page.evaluate(`return Boolean(${condition})`)) === "true",
                    condition,
                );
            const box = `document.querySelector(".composer textarea")`;

            await page.evaluate(
                `await (await import("/store.js")).api("extensions/writing.ts", { enabled: true })`,
            );
            await check("window.registered");
            await page.type({ selector: ".composer textarea" }, "Look now");
            await page.evaluate(`
            const choices = await import("/view-choices.js");
            window.choose = (slot, id) => choices.setViewChoice(slot, id && "ext:writing:" + id);
            const box = ${box};
            box.focus();
            box.setSelectionRange(0, 5);
            const slots = ["conversation", "message", "turn", "composer"];
            choices.setViewChoices(Object.fromEntries(slots.map(s => [s, "ext:writing:" + s])));
        `);
            await check(`document.querySelector(".composer #chip")`);
            assert.deepEqual(
                JSON.parse(
                    await page.evaluate(`
                const field = ${box};
                return JSON.stringify([field.value, field.selectionStart, field.selectionEnd,
                    document.activeElement === field, Object.keys(editor.actions).sort(), "text" in editor.model,
                    document.querySelectorAll(".composer input[type=file]").length]);
            `),
                ),
                ["Look now", 0, 5, true, ["chooseModel", "focus", "insert"], false, 1],
            );
            await page.evaluate(`document.querySelector("#chip").click()`);
            await check(`${box}.value === "Look here now"`);
            await page.evaluate(`document.querySelector(".send-button.ready").click()`);
            await check(
                `document.querySelector("#feed #answer .md") && document.querySelector("#question .user-text") && window.rows.at(-1)?.id && document.querySelector(".composer:not(.busy)")`,
            );
            assert.deepEqual(
                JSON.parse(
                    await page.evaluate(`return JSON.stringify([
                document.querySelector("#question .user-text").textContent,
                document.querySelector("#answer").title, rows.map(row => row.role)])`),
                ),
                ["Look here now", "echo: Look here now", ["user", "assistant"]],
            );
            await page.evaluate(`choose("message", null); choose("turn", null)`);
            await check(
                `document.querySelector("#feed .prompt") && !document.querySelector("#answer, #question")`,
            );
            await page.evaluate(`choose("conversation", "summary")`);
            await check(
                `document.querySelector("#summary")?.textContent === "echo: Look here now" && !document.querySelector(".reply")`,
            );
            await page.type({ selector: ".composer textarea" }, "Keep");
            await page.evaluate(`window.stale = editor.actions; choose("composer", "incomplete")`);
            await check(
                `document.querySelector(".composer-row .send-button.ready") && document.querySelector(".composer-row .model-chip") && !document.querySelector("#chip")`,
            );
            assert.equal(await page.evaluate(`stale.insert("no"); return ${box}.value`), "Keep");
            await page.evaluate(
                `await (await import("/store.js")).api("extensions/writing.ts", { enabled: false })`,
            );
            await check(
                `document.querySelector(".reply .md") && !document.querySelector("#summary")`,
            );
        });
    },
);
