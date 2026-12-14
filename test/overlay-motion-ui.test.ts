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

// Small in-page primitives prepended to `inPage` scripts so probes stay direct and avoid magic sleeps.
const PAGE_HELPERS = `
    const $ = (sel, node = document) => node.querySelector(sel);
    const css = (el, pseudo) => getComputedStyle(el, pseudo);
    const animated = (el) => Boolean(el && css(el).animationName !== "none");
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
    "desktop sheets: centering, calm scrim handoff, stateful preservation, and rapid reopen",
    real,
    async () => {
        await page.setViewport(DESKTOP);
        await setMotion("full");

        const sheetState = () =>
            inPage<Record<string, unknown>>(`
                const host = $(".sheet-host");
                const sheet = $(".sheet", host);
                const rect = sheet.getBoundingClientRect();
                return {
                    centered: rect.top > 250 && rect.bottom < 830,
                    transition: host.dataset.transition ?? null,
                    scrim: host.dataset.scrim ?? null,
                    overlayAnim: animated($(".overlay", host)),
                    sheetAnim: animated(sheet),
                    bodyAnim: animated($(".sheet-body", sheet)),
                };
            `);

        // Small dialog centers optically with fresh scrim and dialog animation.
        await openSheet({ type: "rename" }, '.sheet[data-sheet="rename"]');
        assert.deepEqual(await sheetState(), {
            centered: true,
            transition: "open",
            scrim: "fresh",
            overlayAnim: true,
            sheetAnim: true,
            bodyAnim: false,
        });

        // Store updates while open do not remount stateful inputs.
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

        // Modal -> modal swaps keep scrim & shell calm while body plays forward/back handoff.
        await openSheet({ type: "appearance" }, '.sheet[data-sheet="appearance"]');
        assert.deepEqual(await sheetState(), {
            centered: false,
            transition: "forward",
            scrim: "keep",
            overlayAnim: false,
            sheetAnim: false,
            bodyAnim: true,
        });

        await openSheet({ type: "rename" }, '.sheet[data-sheet="rename"]');
        const back = await sheetState();

        assert.deepEqual(
            { transition: back.transition, bodyAnim: back.bodyAnim },
            { transition: "back", bodyAnim: true },
        );

        // Closing enters inert leaving state; rapid mid-exit reopen cancels leaving and focuses input.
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

        // Scrim-less picker -> modal dialog animates in a fresh scrim and dialog.
        await openSheet({ type: "model" }, ".pop-menu.model-menu");
        await openSheet({ type: "providers" }, '.sheet[data-sheet="providers"]');
        const { scrim, overlayAnim, sheetAnim } = await sheetState();

        assert.deepEqual(
            { scrim, overlayAnim, sheetAnim },
            { scrim: "fresh", overlayAnim: true, sheetAnim: true },
        );
    },
);

test(
    "popovers, menus, and quote-reply: exit lifecycle, bounds, empty picker focus, and layering",
    real,
    async () => {
        await page.setViewport({ width: 1280, height: 560, scale: 1, mobile: false });
        await setMotion("full");

        // Context popover closes into inert leaving state and returns focus on Escape.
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
                    animated: animated(pop),
                    focusBack: document.activeElement?.matches(".status-line button.context") ?? false,
                };
            `),
            { closingInert: true, animated: true, focusBack: true },
        );
        await waitGone(".context-menu");

        // Ultra-short viewport fallback (.context-menu.free) stays inside viewport bounds.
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

        // Filtered-empty Model picker retains a visible keyboard outline on .pop-menu-list.
        await page.setViewport({ width: 1280, height: 720, scale: 1, mobile: false });
        await openSheet({ type: "model", query: "zzz-no-match" }, ".model-menu .pop-menu-list");
        assert.deepEqual(
            await inPage(`
                const list = $(".model-menu .pop-menu-list");
                list.focus();
                return {
                    hasActive: Boolean($(".pop-menu-row.on", list)),
                    hasOutline: css(list).outlineStyle !== "none",
                };
            `),
            { hasActive: false, hasOutline: true },
        );
        await closeSheet();

        // Session context menu uses quadrant transform-origin and yields Escape to Launcher above it.
        await openSheet(
            { type: "session", id: sessionId, at: { x: 1240, y: 690 } },
            ".session-menu",
        );
        assert.equal(
            await inPage(`return $(".session-menu").style.transformOrigin`),
            "right bottom",
        );
        await openLauncher();
        await page.press("Escape");
        await waitGone(".launcher-overlay");
        assert.equal(await inPage(`return Boolean($(".session-menu"))`), true);
        await page.press("Escape");
        await waitGone(".session-menu");

        // QuoteReplyButton marks placement and exits via inert leaving state before unmounting.
        await setMotion("fluid");
        await page.evaluate(`
            const range = document.createRange();
            range.selectNodeContents(document.querySelector(".reply"));
            const sel = getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            document.dispatchEvent(new Event("selectionchange"));
        `);
        await waitFor(".quote-reply-button:not(.leaving)");
        assert.deepEqual(
            await inPage(`
                const p = $(".quote-reply-button").dataset.placement;
                getSelection().removeAllRanges();
                document.dispatchEvent(new Event("selectionchange"));
                const el = await waitUntil(() => $(".quote-reply-button.leaving"));
                return {
                    placed: p === "above" || p === "below",
                    leavingInert: Boolean(el?.matches(".leaving[inert]")),
                    animated: animated(el),
                };
            `),
            { placed: true, leavingInert: true, animated: true },
        );
        await waitGone(".quote-reply-button");
    },
);

test(
    "reduced and forced motion: OS reduce honored in auto, overridden by forced fluid, and docked isolation",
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
                    const { closeSheet, store } = await import("/store.js");
                    const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
                    const { openPip, closePip } = await import("/pip.js");

                    const sheetAnim = animated($(".sheet"));
                    const detailsTransitions = css($(".ext-inspector-details"), "::details-content").transitionDuration !== "0s";
                    closeSheet();
                    await raf();
                    const leavingInert = Boolean($(".sheet-host.leaving[inert]"));
                    const instantUnmount = !$(".sheet-host");
                    await waitUntil(() => !$(".sheet-host"));

                    openAssistant();
                    await raf();
                    const assistantTransitions =
                        parseFloat(css($(".assistant-overlay")).transitionDuration) >= 0.3 &&
                        css($(".layout > .pane")).transform !== "none";
                    closeAssistant();
                    await waitUntil(() => !$(".assistant-overlay"));

                    openPip();
                    await raf();
                    const pipFluidAnim = css($(".pip-panel")).animationName.includes("fluid-float-in");
                    closePip();
                    await waitUntil(() => !$(".pip-panel"));

                    store.set({ board: "running" });
                    await raf();
                    const boardEl = $('[data-part="running-board"]');
                    const boardAnim = Boolean(boardEl && css(boardEl).animationName === "board-in");
                    store.set({ board: false });

                    return {
                        osReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
                        motion: document.documentElement.dataset.motion ?? null,
                        sheetAnim,
                        detailsTransitions,
                        leavingInert,
                        instantUnmount,
                        assistantTransitions,
                        pipFluidAnim,
                        boardAnim,
                    };
                    `,
                    reducedPage,
                );
            };

            assert.deepEqual(await probe("auto"), {
                osReduce: true,
                motion: "reduced",
                sheetAnim: true,
                detailsTransitions: false,
                leavingInert: false,
                instantUnmount: true,
                assistantTransitions: false,
                pipFluidAnim: false,
                boardAnim: false,
            });
            assert.deepEqual(await probe("fluid"), {
                osReduce: true,
                motion: "fluid",
                sheetAnim: true,
                detailsTransitions: true,
                leavingInert: true,
                instantUnmount: false,
                assistantTransitions: true,
                pipFluidAnim: true,
                boardAnim: true,
            });
        } finally {
            await osReducedBrowsers.closeAll({ final: true });
        }

        // Docked sidebar navigation under Fluid applies zero floating blur and leaves no floating ghost.
        await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
        await setMotion("fluid");
        await openSheet(
            { type: "activity", navigationRoot: true },
            '.sheet-host[data-navigation="sidebar"]',
        );
        assert.deepEqual(
            await inPage(`
                return {
                    blur: css($('.sheet-host[data-navigation="sidebar"] .overlay')).backdropFilter,
                    floatingGhost: Boolean($('.sheet-host:not([data-navigation="sidebar"])')),
                };
            `),
            { blur: "none", floatingGhost: false },
        );
    },
);

test(
    "launcher choreography: sheet handoff, deterministic readability, recession, frame-0 focus, and Back order",
    real,
    async () => {
        await page.setViewport(DESKTOP);
        await setMotion("fluid");

        // Launcher -> Appearance keeps scrim steady with zero ghost launcher and unison readability at t=60ms.
        await openLauncher();
        const { midOpacities, ...handoffFlags } = await inPage<
            { midOpacities: [number, number] } & Record<string, unknown>
        >(`
            const { store, openSheet } = await import("/store.js");
            store.set({ launcher: false });
            openSheet({ type: "appearance" });
            await raf();
            const host = $(".sheet-host");
            const panes = [$(".appearance-themes", host), $(".appearance-settings", host)];
            const sampleAt = (el, ms) => {
                const anims = el.getAnimations();
                for (const a of anims) { a.pause(); a.currentTime = ms; }
                const opacity = Number(css(el).opacity);
                for (const a of anims) a.play();
                return opacity;
            };
            return {
                launcherGone: !$(".launcher-overlay"),
                scrim: host?.dataset.scrim ?? null,
                overlayAnim: animated($(".overlay", host)),
                sheetAnim: animated($(".sheet", host)),
                delays: panes.map((el) => css(el).animationDelay),
                midOpacities: panes.map((el) => sampleAt(el, 60)),
            };
        `);

        assert.deepEqual(handoffFlags, {
            launcherGone: true,
            scrim: "keep",
            overlayAnim: false,
            sheetAnim: true,
            delays: ["0s", "0s"],
        });
        assert.ok(
            midOpacities[0] >= 0.75 &&
                midOpacities[1] >= 0.75 &&
                Math.abs(midOpacities[0] - midOpacities[1]) < 0.01,
            `expected both Appearance panes readable in unison at 60ms, got [${midOpacities.join(", ")}]`,
        );

        // Launcher OVER modal sheet avoids double blur, recedes sheet, and Escape restores focus on Frame 0.
        await openLauncher();
        assert.deepEqual(
            await inPage(`
                const lo = $(".launcher-overlay");
                const over = lo.dataset.over ?? null;
                const blur = css(lo).backdropFilter;
                const under = $(".sheet-host").hasAttribute("data-under-launcher");
                esc($(".launcher input"));
                await raf();
                const host = $(".sheet-host");
                return {
                    over,
                    blur,
                    under,
                    leaving: Boolean($(".launcher-overlay.leaving")),
                    inSheet: Boolean(host?.contains(document.activeElement)),
                    sheetOpen: Boolean(host && !host.classList.contains("leaving")),
                };
            `),
            {
                over: "sheet",
                blur: "none",
                under: true,
                leaving: true,
                inSheet: true,
                sheetOpen: true,
            },
        );

        // Rapid mid-exit reopen focuses launcher input; after close, Tab stays inside sheet; Back unwinds in order.
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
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
    },
);

test(
    "drag interruption and notice stack: mid-entrance grab, tap-after-springBack, and swipe promotion",
    real,
    async () => {
        await page.setViewport(PHONE);
        await setMotion("fluid");
        await openSheet({ type: "appearance" }, '.sheet[data-sheet="appearance"]');

        // Mid-entrance grab cancels entrance animation, tracks finger, and tap during springBack leaves no stranded styles.
        const { movedPx, ...dragFlags } = await inPage<
            { movedPx: number } & Record<string, unknown>
        >(`
            const sheet = $(".sheet");
            const head = $(".sheet-head", sheet);
            touch(head, "touchstart", 1, 195, 200, true);
            touch(head, "touchmove", 1, 195, 260, true);
            const dragged = sheet.dataset.dragged === "true";
            const animNone = !animated(sheet);
            const movedPx = Number(/translateY\\((\\d+(?:\\.\\d+)?)px\\)/.exec(sheet.style.transform)?.[1] ?? 0);
            touch(head, "touchend", 1, 195, 260, false);
            await raf();
            touch(head, "touchstart", 2, 195, 200, true);
            touch(head, "touchend", 2, 195, 200, false);
            const tapCleared = Boolean(
                await waitUntil(() => sheet.style.transition === "" && sheet.style.transform === ""),
            );
            return {
                dragged,
                animNone,
                movedPx,
                stillOpen: Boolean($(".sheet-host:not(.leaving) .sheet")),
                tapCleared,
            };
        `);

        assert.deepEqual(dragFlags, {
            dragged: true,
            animNone: true,
            stillOpen: true,
            tapCleared: true,
        });
        assert.ok(movedPx >= 45, `expected immediate drag transform, got ${movedPx}`);

        // Drag past threshold closes cleanly.
        await inPage(`swipe($(".sheet .sheet-head"), 3, 195, 180, 520); return true;`);
        await waitGone(".sheet-host");

        // Notice stack preserves departing DOM node & drag carry across swipe swap, and skips hold under reduced.
        await page.setViewport(DESKTOP);
        await page.evaluate(`
            const { notify } = await import("/notices.js");
            notify("info", "Stack notice one");
            notify("warning", "Stack notice two");
            notify("error", "Stack notice three");
        `);
        await waitFor(".notices[data-stacked]");
        const { carry, ...swapFlags } = await inPage<{ carry: string } & Record<string, unknown>>(`
            await raf(2);
            const first = $(".notice:not([hidden])");
            const top = first.getBoundingClientRect().top;
            swipe(first, 4, 40, top + 30, top - 18);
            await raf();
            const leaving = $(".notice.leaving.replacing");
            const active = $('.notice[data-promoted="true"]');
            return {
                sameNode: leaving === first,
                inert: Boolean(leaving?.hasAttribute("inert")),
                carry: leaving?.style.getPropertyValue("--drag-carry") ?? "",
                promotedTwo: Boolean(active?.textContent.includes("Stack notice two")),
            };
        `);

        assert.deepEqual(swapFlags, { sameNode: true, inert: true, promotedTwo: true });
        assert.ok(carry.endsWith("px"), `expected --drag-carry px, got ${carry}`);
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

test(
    "inline confirm, lazy collapse, and extensions settle: zero idle loop, quick-reopen focus, and no remount",
    real,
    async () => {
        await page.setViewport(DESKTOP);
        await setMotion("fluid");

        // 1. Isolated Confirm & lazy Collapse: zero idle renders, closed Collapse allocates nothing, leaves inert.
        assert.deepEqual(
            await inPage(`
                const { render } = await import("/vendor/preact.mjs");
                const { Confirm } = await import("/model-confirm.js");
                const { Collapse, html } = await import("/ui.js");
                const host = document.createElement("div");
                document.body.appendChild(host);
                try {
                    render(html\`<\${Confirm} open=\${true} title="Idle" text="Settled" yes="Delete" onYes=\${() => {}} onNo=\${() => {}} />\`, host);
                    await raf();
                    const confirmIdle = await countDiffs("Confirm", 350);

                    let calls = 0;
                    const draw = (open) => render(
                        html\`<\${Collapse} open=\${open} ms=\${120}>\${() => { calls++; return html\`<div>Lazy</div>\`; }}<//>\`,
                        host,
                    );
                    draw(false);
                    draw(false);
                    const closedCalls = calls;
                    draw(true);
                    const openCalls = calls;
                    const collapseIdle = await countDiffs("Collapse", 300);
                    draw(false);
                    const leavingInert = Boolean($(".inline-collapse.leaving[inert]", host));
                    const unmounted = Boolean(await waitUntil(() => !$(".inline-collapse", host)));
                    return { confirmIdle, closedCalls, openCalls, collapseIdle, leavingInert, unmounted };
                } finally {
                    render(null, host);
                    host.remove();
                }
            `),
            {
                confirmIdle: 0,
                closedCalls: 0,
                openCalls: 1,
                collapseIdle: 0,
                leavingInert: true,
                unmounted: true,
            },
        );

        // 2. Real Schedules Confirm (independent fixture): no idle loop + Frame-0 focus & quick reopen across modes.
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

        for (const mode of ["full", "fluid", "reduced"] as const) {
            await setMotion(mode);
            assert.deepEqual(
                await inPage(`
                    const del = $(".sched-actions .button.danger");
                    if (!$('.models-confirm-wrap[data-state="open"]')) {
                        del.focus();
                        del.click();
                        await raf();
                    }
                    $(".models-confirm .button:not(.danger)").click();
                    await raf();
                    const frame0Back = document.activeElement === del;
                    const leavingInert = "${mode}" === "reduced"
                        ? !$(".models-confirm-wrap")
                        : Boolean($(".models-confirm-wrap.leaving[inert]"));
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
                `Confirm quick-reopen/focus failed in motion=${mode}`,
            );
        }

        // 3. Extensions Hub: detail settles without remounting, redraws keep scroll/focus, Lancet Guard Collapse reopens.
        const ownerUser = app.config.users.find((u) => u.role === "owner")!;

        await app.setExtensionEnabled(ownerUser, "guard.ts", true);
        await setMotion("fluid");
        await openSheet({ type: "extensions" }, ".library-row:nth-child(2)");
        assert.deepEqual(
            await inPage(`
                const { store } = await import("/store.js");
                const detail = $(".library-detail");
                const rows = [...document.querySelectorAll(".library-row")];
                rows[1].focus();
                rows[1].click();
                await raf();
                const sameNode = $(".library-detail") === detail;
                const focusedDetail = document.activeElement === detail;
                const fluidAnimated = detail.getAnimations().length > 0;
                await settled(detail);
                detail.scrollTop = 24;
                const beforeScroll = detail.scrollTop;
                const input = $("input", detail);
                input?.focus();
                store.set({});
                await raf();
                const redrawKept =
                    detail.scrollTop === beforeScroll &&
                    (!input || document.activeElement === input) &&
                    detail.getAnimations().length === 0;

                $('.library-row[data-file="guard.ts"]').click();
                await raf();
                const sw = $('.switch[aria-label="Lancet Guard: on"]');
                sw.focus();
                sw.click();
                await raf();
                $(".guard-confirm .button:not(.primary)").click();
                await raf();
                const guardLeavingInert = Boolean($(".ext-confirm-wrap.leaving[inert]"));
                const guardFocusBack = document.activeElement === sw;
                sw.click();
                await raf();
                const guardReopened = Boolean($('.ext-confirm-wrap[data-state="open"] .guard-confirm'));

                (await import("/theme.js")).setPrefs({ motion: "reduced" });
                rows[0].focus();
                rows[0].click();
                await raf();
                const reducedAnimated = detail
                    .getAnimations()
                    .some((a) => Number(a.effect?.getComputedTiming().duration ?? 0) > 1);
                return {
                    sameNode,
                    focusedDetail,
                    fluidAnimated,
                    redrawKept,
                    guardLeavingInert,
                    guardFocusBack,
                    guardReopened,
                    reducedAnimated,
                };
            `),
            {
                sameNode: true,
                focusedDetail: true,
                fluidAnimated: true,
                redrawKept: true,
                guardLeavingInert: true,
                guardFocusBack: true,
                guardReopened: true,
                reducedAnimated: false,
            },
        );
    },
);

test(
    "PiP and Assistant mode: Fluid/mobile polish, code-safe links, focus, and rapid reversals",
    real,
    async () => {
        await page.setViewport(DESKTOP);
        await setMotion("fluid");

        // 1. Desktop PiP: Fluid entrance, pip-out exit with inert, rapid reopen focus, and code-safe linkPipSessions.
        assert.deepEqual(
            await inPage(`
                const { openPip, closePip, linkPipSessions } = await import("/pip.js");
                openPip();
                await raf();
                const inAnim = css($(".pip-panel")).animationName;
                closePip();
                await raf();
                const leaving = $(".pip-panel.leaving");
                const outAnim = leaving ? css(leaving).animationName : "";
                const leavingInert = Boolean(leaving?.hasAttribute("inert"));
                openPip();
                await raf();
                const reopenedFocused = document.activeElement?.matches?.(".pip-composer textarea") ?? false;
                const linked = linkPipSessions("Check \`/s/1\` and bare /s/1");
                closePip();
                return {
                    inAnim,
                    outAnim,
                    leavingInert,
                    reopenedFocused,
                    codePreserved: linked.includes("\`/s/1\`"),
                    proseLinked: linked.includes("](/s/1)"),
                };
            `),
            {
                inAnim: "fluid-fade, fluid-float-in",
                outAnim: "pip-out",
                leavingInert: true,
                reopenedFocused: true,
                codePreserved: true,
                proseLinked: true,
            },
        );
        await waitGone(".pip-panel");

        // 2. Mobile PiP sheet: no focus outline on dialog shell, frosted Fluid scrim, and drag animation handoff.
        await page.setViewport(PHONE);
        await page.evaluate(`(await import("/pip.js")).openPip()`);
        await waitFor(".pip-panel .pip-welcome");
        assert.deepEqual(
            await inPage(`
                const panel = $(".pip-panel");
                panel.focus();
                const shellOutline = css(panel).outlineStyle;
                const scrimBlur = css($(".pip-scrim")).backdropFilter;
                panel.dataset.dragged = "";
                const dragCancelsAnim = !animated(panel);
                delete panel.dataset.dragged;
                (await import("/pip.js")).closePip();
                return { shellOutline, scrimBlur, dragCancelsAnim };
            `),
            { shellOutline: "none", scrimBlur: "blur(3px)", dragCancelsAnim: true },
        );
        await waitGone(".pip-panel");

        // 3. Assistant mode: pointer hold clears ready focus ring, leaving overlay is inert, rapid reopen clears closing timer.
        await page.setViewport(DESKTOP);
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
                    const hold = $(".assistant-hold");
                    hold.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1 }));
                    const pointerClearsRing = document.activeElement !== hold;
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
                    return { pointerClearsRing, leavingInert, reopenedState, stillOpenAfterTimer };
                } finally {
                    setDictations(() => []);
                }
            `),
            {
                pointerClearsRing: true,
                leavingInert: true,
                reopenedState: "open",
                stillOpenAfterTimer: "open",
            },
        );
        await waitGone(".assistant-overlay");

        // 4. Mobile inline viewer Escape (real trusted click) restores focus to Open without scrolling,
        //    never resurrects the composer keyboard, handles stale openers, and keeps user-chosen targets.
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

            // Trusted click while composer textarea had focus restores to Open (no keyboard resurrection).
            await page.evaluate(`document.querySelector(".composer textarea")?.focus()`);
            await openViewer();
            await closeViewer();
            const restoredFromComposer = await inPage(
                `return document.activeElement === $("#test-open-viewer")`,
            );

            // User-chosen target outside sheet-host is preserved on close.
            await openViewer();
            await closeViewer(
                `document.getElementById("test-other-target").focus({ preventScroll: true }); (await import("/store.js")).closeSheet();`,
            );
            const keptUserTarget = await inPage(
                `return document.activeElement === $("#test-other-target")`,
            );

            // Stale/disconnected opener does not throw or resurrect composer keyboard.
            await openViewer();
            await page.evaluate(`document.getElementById("test-open-viewer")?.remove()`);
            await closeViewer();
            const staleOpenerSafe = await inPage(
                `return !document.activeElement?.matches?.("input, textarea, [contenteditable]")`,
            );

            assert.deepEqual(
                { ...fromBody, restoredFromComposer, keptUserTarget, staleOpenerSafe },
                {
                    restoredToOpen: true,
                    scrollKept: true,
                    restoredFromComposer: true,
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
