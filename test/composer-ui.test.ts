// The session message box in Chromium, on a desktop and with a phone's touch input.
import { cleanUp, newSession, openApp, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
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

test("a desktop Peek strip leaves the session title above a long draft", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ width: 1280, height: 720, scale: 1, mobile: false });
        await page.type({ selector: ".composer textarea" }, "Please check this line.\n".repeat(30));
        const result = await page.evaluate(`
            const pane = document.querySelector(".pane");
            const box = pane.querySelector(".composer textarea");
            const chat = pane.querySelector(":scope > .scroller");
            const title = pane.querySelector(".title-open");
            const send = pane.querySelector(".send-button");
            const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
            const visible = node => {
                const r = node.getBoundingClientRect();

                return [1, r.height - 1].every(dy =>
                    node.contains(document.elementFromPoint(r.x + r.width / 2, r.top + dy)));
            };

            // Wait for the pane to finish tiling before we measure or scroll the draft.
            await Promise.allSettled(pane.getAnimations().map(animation => animation.finished));
            await frame();
            // Reserve the height of a strip with an approval, without making a tool call.
            const strip = document.createElement("div");

            strip.className = "peek-strip";
            strip.style.height = "233px";
            chat.before(strip);
            await Promise.allSettled(strip.getAnimations().map(animation => animation.finished));
            await frame();
            await frame();
            const height = box.clientHeight;
            const fits = visible(title) && visible(send) && chat.clientHeight >= 6 *
                parseFloat(getComputedStyle(document.documentElement).fontSize);
            const editing = document.activeElement === box && box.selectionStart === box.value.length &&
                box.scrollHeight - box.scrollTop - height <= 8;

            box.scrollTop = 0;
            await frame();
            await frame();
            strip.remove();
            await frame();
            await frame();
            return JSON.stringify({ fits, editing, restored: box.clientHeight > height && box.scrollTop === 0 });
        `);

        assert.deepEqual(JSON.parse(result), { fits: true, editing: true, restored: true });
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

test("Mention follows a selection but an inline extension insert appends", real, async () => {
    await withComposer(async (page) => {
        const button = '.file-tools [title="Mention it in the message box"]';
        const prefix = 'Compare @"Road map.md" ';
        const rest = "and continue\n" + "A line of text\n".repeat(24) + "End.";

        writeFileSync(join(work, "Road map.md"), "# June");
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await page.type({ selector: ".composer textarea" }, `Compare ${rest}`);
        await page.press("Ctrl+Home");
        await page.press("Ctrl+Shift+ArrowRight");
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
        await page.press("Ctrl+Home");
        await page.press("End");
        await page.press("Shift+ArrowLeft");
        assert.deepEqual(await revisit(), [draft, 11, 12, "backward", false]);

        // A different draft of the same length must not inherit the selection.
        const newer = draft.replace("check", "proof");

        assert.deepEqual(await revisit(newer), [
            newer,
            newer.length,
            newer.length,
            "forward",
            false,
        ]);
    });
});

test(
    "a long paste's placeholder is one piece that is never lost without notice",
    real,
    async () => {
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
            const state = async () =>
                JSON.parse(
                    await page.evaluate(`
                    const box = document.querySelector(".composer textarea");
                    const hints = [...document.querySelectorAll(".command-hint")].map((each) => each.textContent);

                    return JSON.stringify([box.value, box.selectionStart, box.selectionEnd, hints.join(" | ")]);
                `),
                );

            await until(async () => (await state())[0] === `See ${label}`, "the placeholder");
            // It is marked in the box, over its own words, so that it does not read as words typed.
            assert.deepEqual(
                JSON.parse(
                    await page.evaluate(`
                    const mark = document.querySelector(".composer .paste-mark");

                    return JSON.stringify([mark?.textContent, document.querySelector(".composer").classList.contains("pasted")]);
                `),
                ),
                [label, true],
            );

            // A first Backspace selects it whole, the second takes it out, and undo puts it back.
            await page.press("Backspace");
            const armed = await state();

            assert.deepEqual(armed.slice(0, 3), [`See ${label}`, 4, 4 + label.length]);
            assert.match(armed[3], /again takes out pasted text #1/);
            await page.press("Backspace");
            assert.equal((await state())[0], "See ");
            await page.press("Ctrl+z");
            await until(async () => (await state())[0] === `See ${label}`, "the placeholder back");

            // Words typed with the caret inside it go after it.
            await page.evaluate(
                `document.querySelector(".composer textarea").setSelectionRange(10, 10)`,
            );
            await page.type(undefined, "x", { append: true });
            assert.equal((await state())[0], `See ${label}x`);

            // A selection across a part of it takes all of it out, and says so.
            await page.evaluate(
                `document.querySelector(".composer textarea").setSelectionRange(2, 12)`,
            );
            await page.press("Backspace");
            assert.equal((await state())[0], "Sex");
            assert.ok(
                await page.waitFor({ text: "Pasted text #1 taken out of the message" }),
                "a notice for the paste taken out",
            );

            // A placeholder an input method cut is not sent as words: the box says so, and puts it back.
            await page.press("Ctrl+z");
            await until(async () => (await state())[0] === `See ${label}x`, "the paste back again");
            await page.evaluate(`
            const box = document.querySelector(".composer textarea");

            box.value = box.value.replace(" lines]", " lines");
            box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText" }));
        `);
            await until(
                async () => (await state())[3].includes("lost part of its placeholder"),
                "the broken placeholder's hint",
            );
            await page.click({ selector: ".paste-broken button" });
            await until(
                async () => (await state())[0] === `See ${label}x`,
                "the placeholder mended",
            );
        });
    },
);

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

        // Esc: the search words go, and the draft is back.
        await page.press("Escape");
        await until(async () => (await value()) === "Please check the ", "the draft back");

        // A pick: in the box, with Back to draft.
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

test("a phone on its side folds the bars and keeps the top bar", real, async () => {
    await withComposer(async (page) => {
        await page.setViewport({ width: 844, height: 390, scale: 1, mobile: true });
        await page.evaluate(`
            const { store } = await import("/store.js");

            store.set({
                view: {
                    ...store.state.view,
                    plan: { on: true },
                    goal: { command: "npm test -- --run tests/map.test.ts", status: "working", tries: 1, max: 5 },
                    watch: { url: "https://example.invalid/pr/482", number: 482, status: "watching", checks: "pending", sent: 0, max: 10 },
                },
            });
        `);
        const state = async () =>
            JSON.parse(
                await page.evaluate(`
                    const dock = document.querySelector(".dock");
                    const top = document.querySelector(".topbar").getBoundingClientRect().top;
                    const shown = [...dock.querySelectorAll(":scope > :is(.goal-bar, .watch-bar)")]
                        .filter((bar) => bar.getBoundingClientRect().height > 0).length;

                    return JSON.stringify([dock.dataset.bars ?? null, Math.round(top), shown]);
                `),
            );

        await until(async () => (await state())[0] === "folded", "the bars folded");
        assert.deepEqual(await state(), ["folded", 0, 0]);
        await page.click({ selector: ".bars-summary button" });
        await until(async () => (await state())[0] === "open", "the bars shown");
        assert.equal((await state())[2], 2);
    });
});
