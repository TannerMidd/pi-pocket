import { cleanUp, newSession, openApp, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const DESKTOP = { width: 1920, height: 1080, scale: 1, mobile: false };
const PHONE = { width: 390, height: 844, scale: 2, mobile: true };

const PAGE_HELPERS = `
    const $ = (sel, node = document) => node.querySelector(sel);
    const css = (el, pseudo) => getComputedStyle(el, pseudo);
    const raf = (n = 1) => new Promise((done) => {
        const step = () => (--n <= 0 ? done() : requestAnimationFrame(step));
        requestAnimationFrame(step);
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitUntil = async (fn, ms = 3000) => {
        const end = performance.now() + ms;
        while (performance.now() < end) { const v = fn(); if (v) return v; await raf(); }
        return fn();
    };
    const settled = (el) => Promise.all((el?.getAnimations() ?? []).map((a) => a.finished.catch(() => {})));
    const esc = (target = window) =>
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const touch = (el, type, id, x, y, active) => {
        const t = new Touch({ identifier: id, target: el, clientX: x, clientY: y });
        el.dispatchEvent(new TouchEvent(type, { touches: active ? [t] : [], changedTouches: [t], bubbles: true, cancelable: true }));
    };
    const swipe = (el, id, x, fromY, toY) => {
        touch(el, "touchstart", id, x, fromY, true);
        touch(el, "touchmove", id, x, toY, true);
        touch(el, "touchend", id, x, toY, false);
    };
    const countDiffs = async (name, ms) => {
        const { options } = await import("/vendor/preact.mjs");
        const prev = options.diffed;
        let n = 0;
        options.diffed = (v) => { if (v.type?.name === name) n++; prev?.(v); };
        try { await sleep(ms); } finally { options.diffed = prev; }
        return n;
    };
`;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let sessionId: ConversationId;

const makeBrowsers = (prefix: string, args?: string[]) =>
    new Browsers({
        dataDir: mkdtempSync(join(root, prefix)),
        ...(args ? { args } : {}),
        load: async () => undefined,
        save: () => {},
    });

const ready = (expr: string, target: BrowserPage = page) =>
    until(async () => (await target.evaluate(`String(Boolean(${expr}))`)) === "true", expr);

const waitFor = (sel: string, target: BrowserPage = page) =>
    ready(`document.querySelector(${JSON.stringify(sel)})`, target);

const waitGone = (sel: string, target: BrowserPage = page) =>
    ready(`!document.querySelector(${JSON.stringify(sel)})`, target);

const inPage = async <T = unknown>(body: string, target: BrowserPage = page): Promise<T> =>
    JSON.parse(
        await target.evaluate(
            `JSON.stringify(await (async () => {\n${PAGE_HELPERS}\n${body}\n})())`,
        ),
    ) as T;

const setMotion = (motion: "auto" | "full" | "fluid" | "reduced", target: BrowserPage = page) =>
    target.evaluate(`(await import("/theme.js")).setPrefs({ motion: "${motion}" })`);

const openSheet = async (
    spec: Record<string, unknown>,
    selector?: string,
    target: BrowserPage = page,
) => {
    await target.evaluate(`(await import("/store.js")).openSheet(${JSON.stringify(spec)})`);

    if (selector) {
        await waitFor(selector, target);
    }
};

const closeSheet = async (target: BrowserPage = page) => {
    await target.evaluate(`(await import("/store.js")).closeSheet()`);
    await waitGone(".sheet-host", target);
};

const openLauncher = async () => {
    await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
    await waitFor(".launcher-overlay:not(.leaving)");
};

async function openSessionPage(browser: Browsers, viewport = DESKTOP): Promise<BrowserPage> {
    const next = await browser.open(1);

    await next.setViewport(viewport);
    await next.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sessionId}`)}`,
    );
    await ready(
        `document.querySelector(".model-chip") && document.body.textContent.includes("echo:")`,
        next,
    );

    return next;
}

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    browsers = makeBrowsers("overlay-motion-");
    sessionId = await newSession(app);
    await say(app, sessionId, "Overlay motion lifecycle verification prompt");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    page = await openSessionPage(browsers);
});

beforeEach(async () => {
    if (real.skip) {
        return;
    }

    await page.evaluate(`
        const { closeSheet, store } = await import("/store.js");
        const { dismiss } = await import("/notices.js");
        const { closePip } = await import("/pip.js");
        const { closeAssistant } = await import("/assistant-mode.js");
        store.set({ launcher: false });
        closeSheet();
        closePip();
        closeAssistant();
        for (const notice of [...store.state.notices]) dismiss(notice.id);
        getSelection()?.removeAllRanges();
    `);
    await waitGone(
        ".sheet-host, .launcher-overlay, .notices, .context-menu, .quote-reply-button, .pip-panel, .assistant-overlay",
    );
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

test(
    "a sheet keeps edits on redraw and accepts input again if reopened during exit",
    real,
    async () => {
        await page.setViewport(DESKTOP);
        await setMotion("full");

        await openSheet({ type: "rename" }, '.sheet[data-sheet="rename"]');
        assert.equal(
            await inPage(`
                const { store } = await import("/store.js");
                const input = $(".sheet input");
                input.value = "unsaved-edit";
                input.dispatchEvent(new Event("input", { bubbles: true }));
                store.set({});
                await raf();
                return $(".sheet input") === input && input.value === "unsaved-edit";
            `),
            true,
        );

        assert.equal(
            await inPage(`
                (await import("/store.js")).closeSheet();
                await raf();
                const host = $(".sheet-host");
                return Boolean(host?.matches(".leaving[inert]") && $('.sheet[data-state="closing"]', host));
            `),
            true,
        );
        await openSheet({ type: "rename" });
        await ready(
            `document.activeElement === document.querySelector(".sheet-host:not(.leaving) input")`,
        );
        assert.equal(await inPage(`return $(".sheet-host").inert`), false);
        await closeSheet();
    },
);

test(
    "Escape restores popover focus and a short viewport keeps the menu reachable",
    real,
    async () => {
        await page.setViewport({ width: 1280, height: 560, scale: 1, mobile: false });
        await setMotion("full");

        await page.evaluate(`document.querySelector(".status-line button.context").click()`);
        await waitFor(".context-menu:not(.leaving)");
        assert.deepEqual(
            await inPage(`
                $(".context-menu button")?.focus();
                esc();
                await raf();
                const pop = $(".context-menu");
                return {
                    closingInert: Boolean(pop?.matches('.leaving[inert][data-state="closing"]')),
                    focusBack: document.activeElement?.matches(".status-line button.context") ?? false,
                };
            `),
            { closingInert: true, focusBack: true },
        );
        await waitGone(".context-menu");

        await page.setViewport({ width: 844, height: 260, scale: 1, mobile: false });
        await page.evaluate(`document.querySelector(".status-line button.context").click()`);
        await waitFor(".context-menu.free");
        assert.equal(
            await inPage(`
                const r = $(".context-menu.free").getBoundingClientRect();
                return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
            `),
            true,
        );
        await page.press("Escape");
        await waitGone(".context-menu");
    },
);

test(
    "OS reduced motion suppresses transitions unless the person requests fluid motion",
    real,
    async () => {
        const osReducedBrowsers = makeBrowsers("overlay-os-reduced-", [
            "--force-prefers-reduced-motion",
        ]);

        try {
            const reducedPage = await openSessionPage(osReducedBrowsers, {
                width: 1280,
                height: 720,
                scale: 1,
                mobile: false,
            });

            const probe = async (pref: "auto" | "fluid") => {
                await setMotion(pref, reducedPage);
                await openSheet({ type: "extensions" }, ".ext-inspector-details", reducedPage);

                return inPage(
                    `
                    const { closeSheet } = await import("/store.js");
                    const detailsTransitions = css($(".ext-inspector-details"), "::details-content").transitionDuration !== "0s";
                    closeSheet();
                    await raf();
                    const leavingInert = Boolean($(".sheet-host.leaving[inert]"));
                    const instantUnmount = !$(".sheet-host");
                    await waitUntil(() => !$(".sheet-host"));

                    return {
                        osReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
                        motion: document.documentElement.dataset.motion ?? null,
                        detailsTransitions,
                        leavingInert,
                        instantUnmount,
                    };
                    `,
                    reducedPage,
                );
            };

            assert.deepEqual(await probe("auto"), {
                osReduce: true,
                motion: "reduced",
                detailsTransitions: false,
                leavingInert: false,
                instantUnmount: true,
            });
            assert.deepEqual(await probe("fluid"), {
                osReduce: true,
                motion: "fluid",
                detailsTransitions: true,
                leavingInert: true,
                instantUnmount: false,
            });
        } finally {
            await osReducedBrowsers.closeAll({ final: true });
        }
    },
);

test("the launcher returns focus to its sheet and Back closes layers in order", real, async () => {
    await page.setViewport(DESKTOP);
    await setMotion("fluid");

    await openSheet({ type: "appearance" }, '.sheet[data-sheet="appearance"]');
    await openLauncher();
    await ready(`document.activeElement?.matches(".launcher input")`);
    await page.press("Escape");
    await waitGone(".launcher-overlay");
    await page.press("Tab");
    assert.equal(
        await inPage(`return Boolean($(".sheet-host")?.contains(document.activeElement))`),
        true,
    );

    await openLauncher();
    await ready(`(history.state?.pocket?.layers ?? 0) === 2`);
    await page.evaluate(`history.back()`);
    await waitGone(".launcher-overlay");
    assert.equal(await inPage(`return Boolean($(".sheet-host:not(.leaving) .sheet"))`), true);
    await page.evaluate(`history.back()`);
    await waitGone(".sheet-host");

    await openLauncher();
    await page.type(undefined, "Switch model");
    await page.press("Enter");
    await page.press("ArrowDown");
    await waitFor('.model-menu .pop-menu-row.on[id$="faux-2"]');
});

test(
    "drag interruption and notice stack: mid-entrance grab, tap-after-springBack, and swipe promotion",
    real,
    async () => {
        await page.setViewport(PHONE);
        await setMotion("fluid");
        await openSheet({ type: "appearance" }, '.sheet[data-sheet="appearance"]');

        const dragFlags = await inPage(`
            const sheet = $(".sheet");
            const head = $(".sheet-head", sheet);
            touch(head, "touchstart", 1, 195, 200, true);
            touch(head, "touchmove", 1, 195, 260, true);
            touch(head, "touchend", 1, 195, 260, false);
            await raf();
            touch(head, "touchstart", 2, 195, 200, true);
            touch(head, "touchend", 2, 195, 200, false);
            const tapCleared = Boolean(
                await waitUntil(() => sheet.style.transition === "" && sheet.style.transform === ""),
            );
            return {
                stillOpen: Boolean($(".sheet-host:not(.leaving) .sheet")),
                tapCleared,
            };
        `);

        assert.deepEqual(dragFlags, {
            stillOpen: true,
            tapCleared: true,
        });

        await inPage(`swipe($(".sheet .sheet-head"), 3, 195, 180, 520); return true;`);
        await waitGone(".sheet-host");

        await page.setViewport(DESKTOP);
        await page.evaluate(`
            const { notify } = await import("/notices.js");
            notify("info", "Stack notice one");
            notify("warning", "Stack notice two");
            notify("error", "Stack notice three");
        `);
        await waitFor(".notices[data-stacked]");
        const swapFlags = await inPage(`
            await raf(2);
            const first = $(".notice:not([hidden])");
            const top = first.getBoundingClientRect().top;
            swipe(first, 4, 40, top + 30, top - 18);
            await raf();
            const leaving = $(".notice.leaving.replacing");
            const active = $('.notice[data-promoted="true"]');
            return {
                inert: Boolean(leaving?.hasAttribute("inert")),
                promotedTwo: Boolean(active?.textContent.includes("Stack notice two")),
            };
        `);

        assert.deepEqual(swapFlags, { inert: true, promotedTwo: true });
        await waitGone(".notice.leaving.replacing");

        await setMotion("reduced");
        assert.deepEqual(
            await inPage(`
                $(".notice:not([hidden])").click();
                await raf();
                return {
                    replacing: Boolean($(".notice.leaving.replacing")),
                    showsThree: Boolean($(".notice:not([hidden])")?.textContent.includes("Stack notice three")),
                };
            `),
            { replacing: false, showsThree: true },
        );
    },
);

test("the schedule delete confirmation settles and can be reopened during exit", real, async () => {
    await page.setViewport(DESKTOP);
    await setMotion("fluid");

    await page.evaluate(
        `await (await import("/store.js")).actions.schedule("in 2h verify confirm")`,
    );
    await openSheet({ type: "schedules" }, ".sched-card");
    await page.evaluate(`document.querySelector(".sched-card").click()`);
    await ready(`document.activeElement?.closest(".sched-editor") !== null`);
    const schedulesIdle = await inPage<number>(`
            const del = $(".sched-actions .button.danger");
            del.focus();
            del.click();
            await settled(await waitUntil(() => $(".models-confirm-wrap")));
            return countDiffs("Confirm", 400);
        `);

    assert.ok(
        schedulesIdle <= 2,
        `expected <=2 Confirm renders in Schedules, got ${schedulesIdle}`,
    );

    assert.deepEqual(
        await inPage(`
                const del = $(".sched-actions .button.danger");
                $(".models-confirm .button:not(.danger)").click();
                await raf();
                const frame0Back = document.activeElement === del;
                const leavingInert = Boolean($(".models-confirm-wrap.leaving[inert]"));
                del.click();
                // Wait past the 130ms exit timer to verify the cancelled unmount never fires.
                await sleep(160);
                const stillOpenAfterExit = Boolean(
                    $('.models-confirm-wrap[data-state="open"]') &&
                    document.activeElement?.closest(".models-confirm"),
                );
                $(".models-confirm .button:not(.danger)").click();
                await waitUntil(() => !$(".models-confirm-wrap"));
                return { frame0Back, leavingInert, stillOpenAfterExit, finalBack: document.activeElement === del };
            `),
        { frame0Back: true, leavingInert: true, stillOpenAfterExit: true, finalBack: true },
    );
});

test(
    "PiP and Assistant mode reopen safely during exit and return focus on Escape",
    real,
    async () => {
        await page.setViewport(DESKTOP);
        await setMotion("fluid");

        assert.deepEqual(
            await inPage(`
                const { openPip, closePip } = await import("/pip.js");
                openPip();
                await raf();
                closePip();
                await raf();
                const leaving = $(".pip-panel.leaving");
                const leavingInert = Boolean(leaving?.hasAttribute("inert"));
                openPip();
                await raf();
                const reopenedFocused = document.activeElement?.matches?.(".pip-composer textarea") ?? false;
                closePip();
                return {
                    leavingInert,
                    reopenedFocused,
                };
            `),
            {
                leavingInert: true,
                reopenedFocused: true,
            },
        );
        await waitGone(".pip-panel");

        assert.deepEqual(
            await inPage(`
                const { setDictations } = await import("/voice.js");
                const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
                setDictations(() => [{
                    label: "Synth",
                    recognition: () => ({ start() {}, stop() {}, abort() {} }),
                }]);
                try {
                    openAssistant();
                    await raf(2);
                    closeAssistant();
                    await raf();
                    const leavingInert = Boolean($(".assistant-overlay.leaving[inert]"));
                    openAssistant();
                    await raf();
                    const reopenedState = document.documentElement.dataset.assistant ?? null;
                    // Wait past Assistant's closing timer to verify the cancelled timer does not close it.
                    await sleep(480);
                    const stillOpenAfterTimer = document.documentElement.dataset.assistant ?? null;
                    closeAssistant();
                    return { leavingInert, reopenedState, stillOpenAfterTimer };
                } finally {
                    setDictations(() => []);
                }
            `),
            {
                leavingInert: true,
                reopenedState: "open",
                stillOpenAfterTimer: "open",
            },
        );
        await waitGone(".assistant-overlay");

        await setMotion("reduced");
        await page.evaluate(`document.querySelector(".composer textarea").focus()`);
        await page.evaluate(`(await import("/assistant-mode.js")).openAssistant()`);
        await waitFor(".assistant-overlay");
        await page.press("Escape");
        await waitGone(".assistant-overlay");
        assert.ok(await inPage(`return document.activeElement === $(".composer textarea")`));
    },
);

test(
    "closing a viewer restores focus without scrolling or stealing a new target",
    real,
    async () => {
        await setMotion("fluid");
        await page.setViewport(PHONE);
        const scrollBefore = await inPage<number>(`
            const { openSheet } = await import("/store.js");
            const makeButton = (id, text) => Object.assign(document.createElement("button"), { id, type: "button", textContent: text });
            const openBtn = makeButton("test-open-viewer", "Open");
            openBtn.style.cssText = "position:fixed;top:120px;left:24px;z-index:20;padding:10px 16px;";
            openBtn.addEventListener("click", () => openSheet({ type: "viewer", id: "missing", version: 1 }));
            $(".pane")?.append(openBtn);
            document.body.append(makeButton("test-other-target", "Other"));
            document.body.focus();
            return $(".transcript")?.scrollTop ?? 0;
        `);

        const openViewer = async () => {
            await page.click({ selector: "#test-open-viewer" });
            await waitFor(".viewer");
        };

        const closeViewer = async (script?: string) => {
            if (script) {
                await page.evaluate(script);
            } else {
                await page.press("Escape");
            }

            await ready(
                `!document.querySelector(".sheet-host") && (history.state?.pocket?.layers ?? 0) === 0`,
            );
            // Commit post-unmount compositor hit-test tree before the next trusted pointer click.
            await inPage(`await raf(2); return true;`);
        };

        try {
            await openViewer();
            await closeViewer();
            const fromBody = await inPage<Record<string, boolean>>(`
                return {
                    restoredToOpen: document.activeElement === $("#test-open-viewer"),
                    scrollKept: ($(".transcript")?.scrollTop ?? 0) === ${scrollBefore},
                };
            `);

            await openViewer();
            await closeViewer(
                `document.getElementById("test-other-target").focus({ preventScroll: true }); (await import("/store.js")).closeSheet();`,
            );
            const keptUserTarget = await inPage(
                `return document.activeElement === $("#test-other-target")`,
            );

            await openViewer();
            await page.evaluate(`document.getElementById("test-open-viewer")?.remove()`);
            await closeViewer();
            const staleOpenerSafe = await inPage(
                `return !document.activeElement?.matches?.("input, textarea, [contenteditable]")`,
            );

            assert.deepEqual(
                { ...fromBody, keptUserTarget, staleOpenerSafe },
                {
                    restoredToOpen: true,
                    scrollKept: true,
                    keptUserTarget: true,
                    staleOpenerSafe: true,
                },
            );
        } finally {
            await page.evaluate(`
                document.getElementById("test-open-viewer")?.remove();
                document.getElementById("test-other-target")?.remove();
            `);
        }
    },
);
