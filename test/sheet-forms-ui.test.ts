// Forms in sheets, in a real Chromium: a lesson edit stays in view above a phone's keyboard, a failed memory refresh says
// so over the last list, the schedule editor takes focus and closes before its sheet, and a failed notifications sign-in
// keeps focus on its switch and says what failed.
import { cleanUp, newSession, openApp, root, scriptedModel, until, type App } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage as Page } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import type { ConversationId } from "@earendil-works/pi-durable";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let base: string;
let session: ConversationId;
let pages = 0;

const inPage = async <T>(page: Page, script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

const holds = (page: Page, script: string) => async () => await inPage<boolean>(page, script);

/** The owner's page at `viewport`, in the test's session. */
async function owner(viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS]) {
    const page = await browsers.open(++pages);

    await page.setViewport(viewport);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${session}`);
    await until(
        holds(
            page,
            `return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${JSON.stringify(session)})`,
        ),
        "the session",
        20_000,
    );

    return page;
}

/** Click the first button in the open sheet whose words start with `label`. */
const click = (page: Page, label: string) =>
    page.evaluate(`
        [...document.querySelectorAll(".sheet button")]
            .find((each) => each.textContent.trim().startsWith(${JSON.stringify(label)}))
            .click();
    `);

/** Memory's Everywhere lessons, where the tests keep theirs. */
async function openEverywhere(page: Page) {
    const tab = `[...document.querySelectorAll('.sheet .memory-scope [role="radio"]')].find((each) => each.textContent.includes("Everywhere"))`;

    await until(
        holds(
            page,
            `return JSON.stringify(document.querySelector(".sheet .lesson-add") !== null || document.querySelector(".sheet .error-box") !== null)`,
        ),
        "the Memory sheet",
        20_000,
    );
    await page.evaluate(`${tab}?.click()`);
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    session = await newSession(app);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "sheet-forms-ui-")),
        load: async () => undefined,
        save: () => {},
    });
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("a lesson edit keeps its field and buttons above a phone's keyboard", real, async () => {
    const page = await owner(VIEWPORTS.mobile);

    await page.evaluate(`
        const { remember } = await import("/sheets/memory.js");

        for (let n = 1; n <= 8; n++) {
            await remember("Lesson " + n + ": keep the transfer at ten minutes or more.", "everywhere");
        }

        (await import("/store.js")).openSheet({ type: "memory" });
    `);
    await openEverywhere(page);
    await until(
        holds(
            page,
            `return JSON.stringify(document.querySelectorAll(".sheet [data-edit]").length >= 8)`,
        ),
        "the lessons",
        20_000,
    );
    await page.evaluate(`[...document.querySelectorAll(".sheet [data-edit]")].at(-1).click()`);

    const inView = `
        const field = document.activeElement;
        const lesson = field?.closest(".lesson");
        const body = field?.closest(".sheet-body")?.getBoundingClientRect();
        const bottom = Math.min(body?.bottom ?? 0, visualViewport?.height ?? innerHeight);
        const parts = lesson ? [field, ...lesson.querySelectorAll(".lesson-actions button")] : [];

        return JSON.stringify(
            field?.getAttribute("aria-label") === "Edit lesson" &&
                parts.length === 3 &&
                parts.every((each) => {
                    const box = each.getBoundingClientRect();

                    return box.top >= body.top - 1 && box.bottom <= bottom + 1;
                }),
        );
    `;

    await until(holds(page, inView), "the edit in view");
    // The keyboard takes about half the screen: the field, Cancel, and Save come back into view.
    await page.setViewport({ ...VIEWPORTS.mobile, height: 430 });
    await until(holds(page, inView), "the edit in view above the keyboard");
    page.close();
});

test("a failed memory refresh keeps the last list, says so, and offers Retry", real, async () => {
    const page = await owner(VIEWPORTS.desktop);

    await page.evaluate(`(await import("/store.js")).openSheet({ type: "memory" })`);
    await openEverywhere(page);
    await until(
        holds(
            page,
            `return JSON.stringify(document.querySelectorAll(".sheet .lesson").length > 0)`,
        ),
        "the lessons",
        20_000,
    );
    await page.evaluate(`
        const original = window.fetch;

        window.fetch = (url, options) =>
            String(url.url ?? url).includes("/memory")
                ? Promise.resolve(new Response(JSON.stringify({ error: "The memory store is offline." }), { status: 500 }))
                : original(url, options);

        const { store } = await import("/store.js");

        store.set((state) => ({ memoryRev: (state.memoryRev ?? 0) + 1 }));
    `);
    await until(
        holds(
            page,
            `return JSON.stringify(document.querySelector(".sheet .memory-error")?.textContent.includes("The memory store is offline.") === true)`,
        ),
        "the refresh error",
    );

    const shown = await inPage<{ lessons: number; stale: boolean; retry: boolean }>(
        page,
        `return JSON.stringify({
            lessons: document.querySelectorAll(".sheet .lesson").length,
            stale: document.querySelector(".sheet .memory-stale-tag") !== null,
            retry: [...document.querySelectorAll(".sheet .memory-error button")].some((each) => each.textContent.trim() === "Retry"),
        })`,
    );

    assert.ok(shown.lessons > 0, "the last list stays");
    assert.equal(shown.stale, true, "the list says it was not refreshed");
    assert.equal(shown.retry, true, "Retry is offered");
    page.close();
});

test("the schedule editor takes focus, and Esc closes it before the sheet", real, async () => {
    const page = await owner(VIEWPORTS.desktop);

    await page.evaluate(`
        window.asked = [];
        window.answer = false;
        window.confirm = (message) => {
            window.asked.push(message);

            return window.answer;
        };
        (await import("/store.js")).openSheet({ type: "schedules" });
    `);
    await until(
        holds(
            page,
            `return JSON.stringify(document.querySelector('[data-part="schedule-new"]') !== null)`,
        ),
        "the Schedules sheet",
        20_000,
    );
    await click(page, "New schedule");
    await until(
        holds(
            page,
            `return JSON.stringify(document.activeElement?.matches(".sched-editor textarea") === true)`,
        ),
        "focus in the editor's message",
    );

    const escape = `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`;
    const state = `return JSON.stringify({
        sheet: (await import("/store.js")).store.state.sheet?.type ?? null,
        editor: document.querySelector(".sched-editor") !== null,
        asked: window.asked.length,
        focus: document.activeElement?.dataset.part ?? null,
    })`;

    // Unchanged: Esc closes the editor at once, and New schedule has the focus back.
    await page.evaluate(escape);
    await until(
        holds(
            page,
            `return JSON.stringify(document.activeElement?.dataset.part === "schedule-new")`,
        ),
        "focus back on New schedule",
    );
    assert.deepEqual(await inPage(page, state), {
        sheet: "schedules",
        editor: false,
        asked: 0,
        focus: "schedule-new",
    });

    // Changed: Esc asks first, and keeps the draft when the answer is no.
    await click(page, "New schedule");
    await page.evaluate(`
        const field = document.querySelector(".sched-editor textarea");

        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Check the deploy");
        field.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await page.evaluate(escape);

    const kept = await inPage<{ sheet: string; editor: boolean; asked: number }>(page, state);

    assert.equal(kept.sheet, "schedules");
    assert.equal(kept.editor, true, "the editor stays with its draft");
    assert.equal(kept.asked, 1);
    assert.equal(
        await inPage<string>(
            page,
            `return JSON.stringify(document.querySelector(".sched-editor textarea").value)`,
        ),
        "Check the deploy",
    );
    page.close();
});

test(
    "the device switch looks and reads as unavailable while it turns on, and keeps focus",
    real,
    async () => {
        const page = await owner(VIEWPORTS.desktop);

        // A stub sign-in that waits until the test lets it answer: no real push service.
        await page.evaluate(`
        Notification.requestPermission = () => new Promise((resolve) => { window.__answer = resolve; });
        (await import("/store.js")).openSheet({ type: "notifications" });
    `);

        const toggle = `document.querySelector('.sheet [aria-label="Notifications on this device"]')`;

        await until(
            holds(page, `return JSON.stringify(${toggle} !== null && !${toggle}.disabled)`),
            "the device switch",
            20_000,
        );
        await page.evaluate(`${toggle}.focus(); ${toggle}.click();`);
        await until(
            holds(page, `return JSON.stringify(typeof window.__answer === "function")`),
            "the sign-in",
        );

        const busy = await inPage<{ focus: boolean; disabled: string | null }>(
            page,
            `return JSON.stringify({
            focus: document.activeElement === ${toggle},
            disabled: ${toggle}.getAttribute("aria-disabled"),
        })`,
        );

        assert.deepEqual(
            busy,
            { focus: true, disabled: "true" },
            "busy: unavailable, with the focus kept",
        );
        await page.evaluate(`window.__answer("denied")`);
        await until(
            holds(
                page,
                `return JSON.stringify(document.querySelector('[data-part="notifications-failed"]') !== null)`,
            ),
            "the failure",
        );
        assert.equal(
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.activeElement === ${toggle})`,
            ),
            true,
        );
        page.close();
    },
);

test(
    "a failed notifications sign-in keeps focus on the switch and says what failed",
    real,
    async () => {
        const page = await owner(VIEWPORTS.desktop);

        await page.evaluate(`
        Notification.requestPermission = async () => "denied";
        (await import("/store.js")).openSheet({ type: "notifications" });
    `);

        const toggle = `document.querySelector('.sheet [aria-label="Notifications on this device"]')`;

        await until(
            holds(page, `return JSON.stringify(${toggle} !== null && !${toggle}.disabled)`),
            "the device switch",
            20_000,
        );
        await page.evaluate(`${toggle}.focus(); ${toggle}.click();`);
        await until(
            holds(
                page,
                `return JSON.stringify(document.querySelector('[data-part="notifications-failed"]') !== null)`,
            ),
            "the failure",
        );

        const after = await inPage<{ focus: boolean; text: string }>(
            page,
            `return JSON.stringify({
            focus: document.activeElement === ${toggle},
            text: document.querySelector('[data-part="notifications-failed"]').textContent.trim(),
        })`,
        );

        assert.equal(after.focus, true, "the switch keeps the focus");
        assert.match(
            after.text,
            /^Could not turn on notifications for this device\. Notifications were not allowed\./,
        );
        page.close();
    },
);

test(
    "a repeat in the Schedules sheet writes its time as the next time beside it",
    real,
    async () => {
        const page = await owner(VIEWPORTS.desktop);

        await page.evaluate(`
        const { actions, openSheet } = await import("/store.js");

        await actions.schedule("every day 18:30 water the tile cache");
        openSheet({ type: "schedules" });
    `);
        await until(
            holds(
                page,
                `return JSON.stringify([...document.querySelectorAll(".sheet .sched-meta")].some((each) => each.textContent.includes("every day at")))`,
            ),
            "the repeat",
            20_000,
        );

        const shown = await inPage<{ meta: string; clock: string }>(
            page,
            `return JSON.stringify({
            meta: [...document.querySelectorAll(".sheet .sched-meta")].map((each) => each.textContent.replace(/\\s+/g, " ").trim()).find((text) => text.includes("every day at")),
            clock: new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" }).format(new Date(2000, 0, 1, 18, 30)),
        })`,
        );

        assert.ok(
            shown.meta.startsWith(`every day at ${shown.clock} · next `) &&
                shown.meta.includes(` ${shown.clock}`),
            shown.meta,
        );
        page.close();
    },
);

test("a schedule's Delete asks with Keep first and focused, so Enter keeps it", real, async () => {
    const page = await owner(VIEWPORTS.desktop);

    await page.evaluate(`
        const { actions, openSheet } = await import("/store.js");

        await actions.schedule("every day 7:15 read the tide table");
        openSheet({ type: "schedules" });
    `);
    const card = `[...document.querySelectorAll(".sheet .sched-card")].find((each) => each.textContent.includes("tide table"))`;

    await until(
        holds(page, `return JSON.stringify(${card} !== undefined)`),
        "the schedule",
        20_000,
    );
    await page.evaluate(`${card}.click()`);
    await until(
        holds(
            page,
            `return JSON.stringify(document.querySelector(".sheet [data-delete]") !== null)`,
        ),
        "the editor",
    );
    await page.evaluate(`document.querySelector(".sheet [data-delete]").click()`);
    await until(
        holds(
            page,
            `return JSON.stringify(document.activeElement?.closest('[data-part="schedule-delete-confirm"]') != null)`,
        ),
        "the question",
    );
    const confirm = await inPage<{ ask: string; buttons: string[]; focus: string }>(
        page,
        `const box = document.querySelector('[data-part="schedule-delete-confirm"]');
        return JSON.stringify({
            ask: box.querySelector(".sched-confirm-ask").textContent.trim(),
            buttons: [...box.querySelectorAll("button")].map((each) => each.textContent.trim()),
            focus: document.activeElement.textContent.trim(),
        })`,
    );

    assert.deepEqual(confirm, {
        ask: "Delete this schedule? It will not go out again.",
        buttons: ["Keep", "Delete"],
        focus: "Keep",
    });
    await page.press("Enter");
    await until(
        holds(
            page,
            `return JSON.stringify(document.querySelector('[data-part="schedule-delete-confirm"]') === null && document.activeElement?.matches("[data-delete]") === true)`,
        ),
        "Keep to close the question and give Delete the focus back",
    );
    assert.equal(
        await inPage<boolean>(
            page,
            `return JSON.stringify((await import("/store.js")).store.state.view.schedules.some((each) => each.text.includes("tide table")))`,
        ),
        true,
    );
    page.close();
});

test("arming Forget leaves the lesson's other buttons where they were", real, async () => {
    const page = await owner(VIEWPORTS.mobile);

    await page.evaluate(`
        await (await import("/sheets/memory.js")).remember("Forget me: the ferry runs at 7.", "everywhere");
        (await import("/store.js")).openSheet({ type: "memory" });
    `);
    await openEverywhere(page);

    const forget = `[...document.querySelectorAll(".sheet .lesson")].find((each) => each.textContent.includes("Forget me")).querySelector(".lesson-actions button:last-child")`;
    const places = `return JSON.stringify([...${forget}.closest(".lesson-actions").querySelectorAll("button")].map((each) => { const box = each.getBoundingClientRect(); return [Math.round(box.left), Math.round(box.width)]; }))`;

    await until(
        holds(page, `return JSON.stringify(${forget}?.innerText.trim() === "Forget")`),
        "the lesson",
        20_000,
    );

    const before = await inPage<number[][]>(page, places);

    await page.evaluate(`${forget}.focus(); ${forget}.click();`);
    await until(
        holds(page, `return JSON.stringify(${forget}.innerText.trim() === "Forget it")`),
        "Forget armed",
    );
    assert.deepEqual(await inPage<number[][]>(page, places), before);
    page.close();
});

test(
    "a memory view that is not drawn again loads its lessons when the memory module turns on",
    real,
    async () => {
        const page = await owner(VIEWPORTS.desktop);

        await page.evaluate(`
        const { store } = await import("/store.js");
        const { useMemory } = await import("/sheets/memory.js");
        const { html } = await import("/ui.js");
        const { render } = await import("preact");
        const extensions = store.state.server.extensions;

        window.memoryOn = () => store.set((state) => ({ server: { ...state.server, extensions } }));
        store.set((state) => ({
            server: { ...state.server, extensions: extensions.filter((each) => each !== "pocket-memory") },
        }));

        // Like PiP's open panel: nothing above it draws it again when the module turns on.
        const Probe = () => {
            const data = useMemory();

            return html\`<i id="memory-probe">\${data === null ? "none" : "loaded"}</i>\`;
        };
        const box = document.createElement("div");

        document.body.append(box);
        render(html\`<\${Probe} />\`, box);
    `);
        assert.equal(
            await inPage<string>(
                page,
                `return JSON.stringify(document.getElementById("memory-probe").textContent)`,
            ),
            "none",
        );
        await page.evaluate(`window.memoryOn()`);
        await until(
            holds(
                page,
                `return JSON.stringify(document.getElementById("memory-probe").textContent === "loaded")`,
            ),
            "the lessons after the module turns on",
        );
        page.close();
    },
);
