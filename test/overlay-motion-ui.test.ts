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

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let sessionId: ConversationId;

const ready = (expr: string, target: BrowserPage = page) =>
    until(async () => (await target.evaluate(`return String(${expr})`)) === "true", expr);

const inPage = async <T>(script: string, target: BrowserPage = page): Promise<T> =>
    JSON.parse(await target.evaluate(script)) as T;

const setMotion = (motion: "auto" | "full" | "fluid" | "reduced", target: BrowserPage = page) =>
    target.evaluate(`(await import("/theme.js")).setPrefs({ motion: "${motion}" })`);

const openSheet = (spec: Record<string, unknown>, target: BrowserPage = page) =>
    target.evaluate(`(await import("/store.js")).openSheet(${JSON.stringify(spec)})`);

const setLauncher = (open: boolean) =>
    page.evaluate(`(await import("/store.js")).store.set({ launcher: ${open} })`);

const closeSheet = async (target: BrowserPage = page) => {
    await target.evaluate(`(await import("/store.js")).closeSheet()`);
    await ready(`!document.querySelector(".sheet-host")`, target);
};

async function openSessionPage(browser: Browsers, viewport = DESKTOP): Promise<BrowserPage> {
    const next = await browser.open(1);

    await next.setViewport(viewport);
    await next.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await next.navigate(`${base}/s/${sessionId}`);
    await ready(
        `!!document.querySelector(".model-chip") && document.body.textContent.includes("echo:")`,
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
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "overlay-motion-")),
        load: async () => undefined,
        save: () => {},
    });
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
    await ready(
        `!document.querySelector(".sheet-host, .launcher-overlay, .notices, .context-menu, .quote-reply-button, .pip-panel, .assistant-overlay")`,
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
            inPage<{
                centered: boolean;
                transition: string | null;
                scrim: string | null;
                overlayAnim: boolean;
                sheetAnim: boolean;
                bodyAnim: boolean;
            }>(`
                const host = document.querySelector(".sheet-host");
                const sheet = host.querySelector(".sheet");
                const rect = sheet.getBoundingClientRect();
                const animated = (el) => getComputedStyle(el).animationName !== "none";
                return JSON.stringify({
                    centered: rect.top > 250 && rect.bottom < 830,
                    transition: host.dataset.transition ?? null,
                    scrim: host.dataset.scrim ?? null,
                    overlayAnim: animated(host.querySelector(".overlay")),
                    sheetAnim: animated(sheet),
                    bodyAnim: animated(sheet.querySelector(".sheet-body")),
                });
            `);

        // Small dialog centers optically with fresh scrim and dialog animation.
        await openSheet({ type: "rename" });
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "rename"`);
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
            await page.evaluate(`
                const { store } = await import("/store.js");
                const input = document.querySelector(".sheet input");
                input.value = "unsaved-edit";
                input.dispatchEvent(new Event("input", { bubbles: true }));
                store.set({});
                await new Promise((r) => requestAnimationFrame(r));
                return String(document.querySelector(".sheet input") === input && input.value === "unsaved-edit");
            `),
            "true",
        );

        // Modal -> modal swaps keep scrim & shell calm while body plays forward/back handoff.
        await openSheet({ type: "appearance" });
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "appearance"`);
        assert.deepEqual(await sheetState(), {
            centered: false,
            transition: "forward",
            scrim: "keep",
            overlayAnim: false,
            sheetAnim: false,
            bodyAnim: true,
        });

        await openSheet({ type: "rename" });
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "rename"`);
        assert.equal((await sheetState()).transition, "back");
        assert.equal((await sheetState()).bodyAnim, true);

        // Closing enters inert leaving state; rapid mid-exit reopen cancels leaving and focuses input.
        assert.equal(
            await page.evaluate(`
                (await import("/store.js")).closeSheet();
                await new Promise((r) => requestAnimationFrame(r));
                const host = document.querySelector(".sheet-host");
                return String(Boolean(host?.matches(".leaving[inert]") && host.querySelector('.sheet[data-state="closing"]')));
            `),
            "true",
        );
        await openSheet({ type: "rename" });
        await ready(
            `document.activeElement === document.querySelector(".sheet-host:not(.leaving) input")`,
        );
        assert.equal(
            await page.evaluate(`return String(document.querySelector(".sheet-host").inert)`),
            "false",
        );
        await closeSheet();

        // Scrim-less picker -> modal dialog animates in a fresh scrim and dialog.
        await openSheet({ type: "model" });
        await ready(`!!document.querySelector(".pop-menu.model-menu")`);
        await openSheet({ type: "providers" });
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "providers"`);
        const popToModal = await sheetState();

        assert.deepEqual(
            {
                scrim: popToModal.scrim,
                overlayAnim: popToModal.overlayAnim,
                sheetAnim: popToModal.sheetAnim,
            },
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
        await ready(`!!document.querySelector(".context-menu:not(.leaving)")`);
        await page.evaluate(`document.querySelector(".context-menu button")?.focus()`);
        assert.deepEqual(
            await inPage<{ closingInert: boolean; animated: boolean; focusBack: boolean }>(`
                dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
                await new Promise((r) => requestAnimationFrame(r));
                const pop = document.querySelector(".context-menu");
                return JSON.stringify({
                    closingInert: Boolean(pop?.matches('.leaving[inert][data-state="closing"]')),
                    animated: Boolean(pop && getComputedStyle(pop).animationName !== "none"),
                    focusBack: document.activeElement?.matches(".status-line button.context") ?? false,
                });
            `),
            { closingInert: true, animated: true, focusBack: true },
        );
        await ready(`!document.querySelector(".context-menu")`);

        // Ultra-short viewport fallback (.context-menu.free) stays inside viewport bounds.
        await page.setViewport({ width: 844, height: 260, scale: 1, mobile: false });
        await page.evaluate(`document.querySelector(".status-line button.context").click()`);
        await ready(`!!document.querySelector(".context-menu.free")`);
        assert.equal(
            await page.evaluate(`
                const r = document.querySelector(".context-menu.free").getBoundingClientRect();
                return String(r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth);
            `),
            "true",
        );
        await page.press("Escape");
        await ready(`!document.querySelector(".context-menu")`);

        // Filtered-empty Model picker retains a visible keyboard outline on .pop-menu-list.
        await page.setViewport({ width: 1280, height: 720, scale: 1, mobile: false });
        await openSheet({ type: "model", query: "zzz-no-match" });
        await ready(`!!document.querySelector(".model-menu .pop-menu-list")`);
        assert.deepEqual(
            await inPage<{ hasActive: boolean; hasOutline: boolean }>(`
                const list = document.querySelector(".model-menu .pop-menu-list");
                list.focus();
                return JSON.stringify({
                    hasActive: Boolean(list.querySelector(".pop-menu-row.on")),
                    hasOutline: getComputedStyle(list).outlineStyle !== "none",
                });
            `),
            { hasActive: false, hasOutline: true },
        );
        await closeSheet();

        // Session context menu uses quadrant transform-origin and yields Escape to Launcher above it.
        await openSheet({ type: "session", id: sessionId, at: { x: 1240, y: 690 } });
        await ready(`!!document.querySelector(".session-menu")`);
        assert.equal(
            await page.evaluate(
                `return document.querySelector(".session-menu").style.transformOrigin`,
            ),
            "right bottom",
        );
        await setLauncher(true);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        await page.press("Escape");
        await ready(`!document.querySelector(".launcher-overlay")`);
        assert.equal(
            await page.evaluate(`return String(Boolean(document.querySelector(".session-menu")))`),
            "true",
        );
        await page.press("Escape");
        await ready(`!document.querySelector(".session-menu")`);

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
        await ready(`!!document.querySelector(".quote-reply-button:not(.leaving)")`);
        assert.deepEqual(
            await inPage<{ placed: boolean; leavingInert: boolean; animated: boolean }>(`
                const p = document.querySelector(".quote-reply-button").dataset.placement;
                getSelection().removeAllRanges();
                document.dispatchEvent(new Event("selectionchange"));
                await new Promise((r) => setTimeout(r, 190));
                const el = document.querySelector(".quote-reply-button");
                return JSON.stringify({
                    placed: p === "above" || p === "below",
                    leavingInert: Boolean(el?.matches(".leaving[inert]")),
                    animated: Boolean(el && getComputedStyle(el).animationName !== "none"),
                });
            `),
            { placed: true, leavingInert: true, animated: true },
        );
        await ready(`!document.querySelector(".quote-reply-button")`);
    },
);

test(
    "reduced and forced motion: OS reduce honored in auto, overridden by forced fluid, and docked isolation",
    real,
    async () => {
        const osReducedBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "overlay-os-reduced-")),
            args: ["--force-prefers-reduced-motion"],
            load: async () => undefined,
            save: () => {},
        });

        try {
            const reducedPage = await openSessionPage(osReducedBrowsers, {
                width: 1280,
                height: 720,
                scale: 1,
                mobile: false,
            });

            const probe = async (pref: "auto" | "fluid") => {
                await setMotion(pref, reducedPage);
                await openSheet({ type: "extensions" }, reducedPage);
                await ready(`!!document.querySelector(".ext-inspector-details")`, reducedPage);

                return inPage<{
                    osReduce: boolean;
                    motion: string | null;
                    sheetAnim: boolean;
                    detailsTransitions: boolean;
                    leavingInert: boolean;
                    instantUnmount: boolean;
                    assistantTransitions: boolean;
                    pipFluidAnim: boolean;
                    boardAnim: boolean;
                }>(
                    `const sheetAnim = getComputedStyle(document.querySelector(".sheet")).animationName !== "none";
                    const detailsTransitions =
                        getComputedStyle(document.querySelector(".ext-inspector-details"), "::details-content")
                            .transitionDuration !== "0s";
                    (await import("/store.js")).closeSheet();
                    await new Promise((r) => requestAnimationFrame(r));
                    const leavingInert = Boolean(document.querySelector(".sheet-host.leaving[inert]"));
                    const instantUnmount = !document.querySelector(".sheet-host");
                    const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
                    const { openPip, closePip } = await import("/pip.js");
                    const { store } = await import("/store.js");
                    openAssistant();
                    await new Promise((r) => requestAnimationFrame(r));
                    const assistantTransitions =
                        parseFloat(getComputedStyle(document.querySelector(".assistant-overlay")).transitionDuration) >= 0.3 &&
                        getComputedStyle(document.querySelector(".layout > .pane")).transform !== "none";
                    closeAssistant();
                    await new Promise((r) => setTimeout(r, 260));
                    openPip();
                    await new Promise((r) => requestAnimationFrame(r));
                    const pipFluidAnim =
                        getComputedStyle(document.querySelector(".pip-panel")).animationName.includes("fluid-float-in");
                    closePip();
                    await new Promise((r) => setTimeout(r, 220));
                    store.set({ board: "running" });
                    await new Promise((r) => requestAnimationFrame(r));
                    const boardEl = document.querySelector('[data-part="running-board"]');
                    const boardAnim = Boolean(boardEl && getComputedStyle(boardEl).animationName === "board-in");
                    store.set({ board: false });
                    return JSON.stringify({
                        osReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
                        motion: document.documentElement.dataset.motion ?? null,
                        sheetAnim,
                        detailsTransitions,
                        leavingInert,
                        instantUnmount,
                        assistantTransitions,
                        pipFluidAnim,
                        boardAnim,
                    });`,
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
        await openSheet({ type: "activity", navigationRoot: true });
        await ready(`!!document.querySelector('.sheet-host[data-navigation="sidebar"]')`);
        assert.deepEqual(
            await inPage<{ blur: string; floatingGhost: boolean }>(`
                return JSON.stringify({
                    blur: getComputedStyle(document.querySelector('.sheet-host[data-navigation="sidebar"] .overlay')).backdropFilter,
                    floatingGhost: Boolean(document.querySelector('.sheet-host:not([data-navigation="sidebar"])')),
                });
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
        await setLauncher(true);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        const handoff = await inPage<{
            launcherGone: boolean;
            scrim: string | null;
            overlayAnim: boolean;
            sheetAnim: boolean;
            delays: [string, string];
            midOpacities: [number, number];
        }>(`
            const { store, openSheet } = await import("/store.js");
            store.set({ launcher: false });
            openSheet({ type: "appearance" });
            await new Promise((r) => requestAnimationFrame(r));
            const host = document.querySelector(".sheet-host");
            const panes = [host.querySelector(".appearance-themes"), host.querySelector(".appearance-settings")];
            const sampleAt = (el, ms) => {
                const anims = el.getAnimations();
                for (const a of anims) { a.pause(); a.currentTime = ms; }
                const opacity = Number(getComputedStyle(el).opacity);
                for (const a of anims) a.play();
                return opacity;
            };
            return JSON.stringify({
                launcherGone: !document.querySelector(".launcher-overlay"),
                scrim: host?.dataset.scrim ?? null,
                overlayAnim: getComputedStyle(host.querySelector(".overlay")).animationName !== "none",
                sheetAnim: getComputedStyle(host.querySelector(".sheet")).animationName !== "none",
                delays: panes.map((el) => getComputedStyle(el).animationDelay),
                midOpacities: panes.map((el) => sampleAt(el, 60)),
            });
        `);

        assert.deepEqual(
            {
                launcherGone: handoff.launcherGone,
                scrim: handoff.scrim,
                overlayAnim: handoff.overlayAnim,
                sheetAnim: handoff.sheetAnim,
                delays: handoff.delays,
            },
            {
                launcherGone: true,
                scrim: "keep",
                overlayAnim: false,
                sheetAnim: true,
                delays: ["0s", "0s"],
            },
        );
        const [leftOpacity, rightOpacity] = handoff.midOpacities;

        assert.ok(
            leftOpacity >= 0.75 &&
                rightOpacity >= 0.75 &&
                Math.abs(leftOpacity - rightOpacity) < 0.01,
            `expected both Appearance panes readable in unison at 60ms, got [${leftOpacity}, ${rightOpacity}]`,
        );

        // Launcher OVER modal sheet avoids double blur, recedes sheet, and Escape restores focus on Frame 0.
        await setLauncher(true);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        assert.deepEqual(
            await inPage<{
                over: string | null;
                blur: string;
                under: boolean;
                leaving: boolean;
                inSheet: boolean;
                sheetOpen: boolean;
            }>(`
                const lo = document.querySelector(".launcher-overlay");
                const over = lo.dataset.over ?? null;
                const blur = getComputedStyle(lo).backdropFilter;
                const under = document.querySelector(".sheet-host").hasAttribute("data-under-launcher");
                document.querySelector(".launcher input").dispatchEvent(
                    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
                );
                await new Promise((r) => requestAnimationFrame(r));
                const host = document.querySelector(".sheet-host");
                return JSON.stringify({
                    over,
                    blur,
                    under,
                    leaving: Boolean(document.querySelector(".launcher-overlay.leaving")),
                    inSheet: Boolean(host?.contains(document.activeElement)),
                    sheetOpen: Boolean(host && !host.classList.contains("leaving")),
                });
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
        await setLauncher(true);
        await ready(`document.activeElement?.matches(".launcher input")`);
        await page.press("Escape");
        await ready(`!document.querySelector(".launcher-overlay")`);
        await page.press("Tab");
        assert.equal(
            await page.evaluate(
                `return String(Boolean(document.querySelector(".sheet-host")?.contains(document.activeElement)))`,
            ),
            "true",
        );

        await setLauncher(true);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        await new Promise((r) => setTimeout(r, 60));
        await page.evaluate(`history.back()`);
        await ready(`!document.querySelector(".launcher-overlay")`);
        assert.equal(
            await page.evaluate(
                `return String(Boolean(document.querySelector(".sheet-host:not(.leaving) .sheet")))`,
            ),
            "true",
        );
        await page.evaluate(`history.back()`);
        await ready(`!document.querySelector(".sheet-host")`);
    },
);

test(
    "drag interruption and notice stack: mid-entrance grab, tap-after-springBack, and swipe promotion",
    real,
    async () => {
        await page.setViewport(PHONE);
        await setMotion("fluid");
        await openSheet({ type: "appearance" });
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "appearance"`);

        // Mid-entrance grab cancels entrance animation, tracks finger, and tap during springBack leaves no stranded styles.
        const drag = await inPage<{
            dragged: boolean;
            animNone: boolean;
            movedPx: number;
            stillOpen: boolean;
            tapCleared: boolean;
        }>(`
            const sheet = document.querySelector(".sheet");
            const head = sheet.querySelector(".sheet-head");
            const emit = (type, id, y, active) => {
                const t = new Touch({ identifier: id, target: head, clientX: 195, clientY: y });
                head.dispatchEvent(new TouchEvent(type, {
                    touches: active ? [t] : [], changedTouches: [t], bubbles: true, cancelable: true,
                }));
            };
            emit("touchstart", 1, 200, true);
            emit("touchmove", 1, 260, true);
            const dragged = sheet.dataset.dragged === "true";
            const animNone = getComputedStyle(sheet).animationName === "none";
            const movedPx = Number(/translateY\\((\\d+(?:\\.\\d+)?)px\\)/.exec(sheet.style.transform)?.[1] ?? 0);
            emit("touchend", 1, 260, false);
            await new Promise((r) => setTimeout(r, 60));
            emit("touchstart", 2, 200, true);
            emit("touchend", 2, 200, false);
            await new Promise((r) => setTimeout(r, 260));
            return JSON.stringify({
                dragged,
                animNone,
                movedPx,
                stillOpen: Boolean(document.querySelector(".sheet-host:not(.leaving) .sheet")),
                tapCleared: sheet.style.transition === "" && sheet.style.transform === "",
            });
        `);

        assert.equal(drag.dragged, true);
        assert.equal(drag.animNone, true);
        assert.ok(drag.movedPx >= 45, `expected immediate drag transform, got ${drag.movedPx}`);
        assert.equal(drag.stillOpen, true);
        assert.equal(drag.tapCleared, true);

        // Drag past threshold closes cleanly.
        await page.evaluate(`
            const head = document.querySelector(".sheet .sheet-head");
            const t = (y) => new Touch({ identifier: 3, target: head, clientX: 195, clientY: y });
            head.dispatchEvent(new TouchEvent("touchstart", { touches: [t(180)], changedTouches: [t(180)], bubbles: true }));
            head.dispatchEvent(new TouchEvent("touchmove", { touches: [t(520)], changedTouches: [t(520)], bubbles: true, cancelable: true }));
            head.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [t(520)], bubbles: true }));
        `);
        await ready(`!document.querySelector(".sheet-host")`);

        // Notice stack preserves departing DOM node & drag carry across swipe swap, and skips hold under reduced.
        await page.setViewport(DESKTOP);
        await page.evaluate(`
            const { notify } = await import("/notices.js");
            notify("info", "Stack notice one");
            notify("warning", "Stack notice two");
            notify("error", "Stack notice three");
        `);
        await ready(`document.querySelector(".notices")?.hasAttribute("data-stacked")`);
        const swap = await inPage<{
            sameNode: boolean;
            inert: boolean;
            carry: string;
            promotedTwo: boolean;
        }>(`
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const first = document.querySelector(".notice:not([hidden])");
            const top = first.getBoundingClientRect().top;
            const t = (y) => new Touch({ identifier: 4, target: first, clientX: 40, clientY: y });
            first.dispatchEvent(new TouchEvent("touchstart", { touches: [t(top + 30)], changedTouches: [t(top + 30)], bubbles: true }));
            first.dispatchEvent(new TouchEvent("touchmove", { touches: [t(top - 18)], changedTouches: [t(top - 18)], bubbles: true, cancelable: true }));
            first.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [t(top - 18)], bubbles: true }));
            await new Promise((r) => requestAnimationFrame(r));
            const leaving = document.querySelector(".notice.leaving.replacing");
            const active = document.querySelector('.notice[data-promoted="true"]');
            return JSON.stringify({
                sameNode: leaving === first,
                inert: Boolean(leaving?.hasAttribute("inert")),
                carry: leaving?.style.getPropertyValue("--drag-carry") ?? "",
                promotedTwo: Boolean(active?.textContent.includes("Stack notice two")),
            });
        `);

        assert.equal(swap.sameNode, true);
        assert.equal(swap.inert, true);
        assert.ok(swap.carry.endsWith("px"), `expected --drag-carry px, got ${swap.carry}`);
        assert.equal(swap.promotedTwo, true);
        await ready(`!document.querySelector(".notice.leaving.replacing")`);

        await setMotion("reduced");
        assert.deepEqual(
            await inPage<{ replacing: boolean; showsThree: boolean }>(`
                document.querySelector(".notice:not([hidden])").click();
                await new Promise((r) => requestAnimationFrame(r));
                return JSON.stringify({
                    replacing: Boolean(document.querySelector(".notice.leaving.replacing")),
                    showsThree: Boolean(document.querySelector(".notice:not([hidden])")?.textContent.includes("Stack notice three")),
                });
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
            await inPage<{
                confirmIdle: number;
                closedCalls: number;
                openCalls: number;
                collapseIdle: number;
                leavingInert: boolean;
                unmounted: boolean;
            }>(`
                const { render, options } = await import("/vendor/preact.mjs");
                const { Confirm } = await import("/model-confirm.js");
                const { Collapse, html } = await import("/ui.js");
                const count = async (name, ms) => {
                    const prev = options.diffed;
                    let n = 0;
                    options.diffed = (v) => { if (v.type?.name === name) n++; prev?.(v); };
                    await new Promise((r) => setTimeout(r, ms));
                    options.diffed = prev;
                    return n;
                };
                const host = document.createElement("div");
                document.body.appendChild(host);
                render(html\`<\${Confirm} open=\${true} title="Idle" text="Settled" yes="Delete" onYes=\${() => {}} onNo=\${() => {}} />\`, host);
                await new Promise((r) => requestAnimationFrame(r));
                const confirmIdle = await count("Confirm", 350);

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
                const collapseIdle = await count("Collapse", 300);
                draw(false);
                const leavingInert = Boolean(host.querySelector(".inline-collapse.leaving[inert]"));
                await new Promise((r) => setTimeout(r, 160));
                const unmounted = !host.querySelector(".inline-collapse");
                render(null, host);
                host.remove();
                return JSON.stringify({ confirmIdle, closedCalls, openCalls, collapseIdle, leavingInert, unmounted });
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
        await openSheet({ type: "schedules" });
        await ready(`!!document.querySelector(".sched-card")`);
        await page.evaluate(`document.querySelector(".sched-card").click()`);
        await ready(`document.activeElement?.closest(".sched-editor") !== null`);
        await page.evaluate(`
            const del = document.querySelector(".sched-actions .button.danger");
            del.focus();
            del.click();
        `);
        await ready(`!!document.querySelector(".models-confirm")`);
        await new Promise((r) => setTimeout(r, 150));

        const schedulesIdle = await inPage<number>(`
            const { options } = await import("/vendor/preact.mjs");
            const prev = options.diffed;
            let n = 0;
            options.diffed = (v) => { if (v.type?.name === "Confirm") n++; prev?.(v); };
            await new Promise((r) => setTimeout(r, 400));
            options.diffed = prev;
            return JSON.stringify(n);
        `);

        assert.ok(
            schedulesIdle <= 2,
            `expected <=2 Confirm renders in Schedules, got ${schedulesIdle}`,
        );

        for (const mode of ["full", "fluid", "reduced"] as const) {
            await setMotion(mode);
            assert.deepEqual(
                await inPage<{
                    frame0Back: boolean;
                    leavingInert: boolean;
                    stillOpenAfterExit: boolean;
                    finalBack: boolean;
                }>(`
                    const del = document.querySelector(".sched-actions .button.danger");
                    if (!document.querySelector('.models-confirm-wrap[data-state="open"]')) {
                        del.focus();
                        del.click();
                        await new Promise((r) => requestAnimationFrame(r));
                    }
                    document.querySelector(".models-confirm .button:not(.danger)").click();
                    await new Promise((r) => requestAnimationFrame(r));
                    const frame0Back = document.activeElement === del;
                    const leavingInert = "${mode}" === "reduced"
                        ? !document.querySelector(".models-confirm-wrap")
                        : Boolean(document.querySelector(".models-confirm-wrap.leaving[inert]"));
                    del.click();
                    await new Promise((r) => setTimeout(r, 160));
                    const stillOpenAfterExit = Boolean(
                        document.querySelector('.models-confirm-wrap[data-state="open"]') &&
                        document.activeElement?.closest(".models-confirm"),
                    );
                    document.querySelector(".models-confirm .button:not(.danger)").click();
                    await new Promise((r) => setTimeout(r, 160));
                    return JSON.stringify({ frame0Back, leavingInert, stillOpenAfterExit, finalBack: document.activeElement === del });
                `),
                { frame0Back: true, leavingInert: true, stillOpenAfterExit: true, finalBack: true },
                `Confirm quick-reopen/focus failed in motion=${mode}`,
            );
        }

        // 3. Extensions Hub: detail settles without remounting, redraws keep scroll/focus, Lancet Guard Collapse reopens.
        const ownerUser = app.config.users.find((u) => u.role === "owner")!;

        await app.setExtensionEnabled(ownerUser, "guard.ts", true);
        await setMotion("fluid");
        await openSheet({ type: "extensions" });
        await ready(`document.querySelectorAll(".library-row").length >= 2`);
        assert.deepEqual(
            await inPage<{
                sameNode: boolean;
                focusedDetail: boolean;
                fluidAnimated: boolean;
                redrawKept: boolean;
                guardLeavingInert: boolean;
                guardFocusBack: boolean;
                guardReopened: boolean;
                reducedAnimated: boolean;
            }>(`
                const { store } = await import("/store.js");
                const detail = document.querySelector(".library-detail");
                const rows = [...document.querySelectorAll(".library-row")];
                rows[1].focus();
                rows[1].click();
                await new Promise((r) => requestAnimationFrame(r));
                const sameNode = document.querySelector(".library-detail") === detail;
                const focusedDetail = document.activeElement === detail;
                const fluidAnimated = detail.getAnimations().length > 0;
                await new Promise((r) => setTimeout(r, 180));
                detail.scrollTop = 24;
                const beforeScroll = detail.scrollTop;
                const input = detail.querySelector("input");
                input?.focus();
                store.set({});
                await new Promise((r) => requestAnimationFrame(r));
                const redrawKept =
                    detail.scrollTop === beforeScroll &&
                    (!input || document.activeElement === input) &&
                    detail.getAnimations().length === 0;

                document.querySelector('.library-row[data-file="guard.ts"]').click();
                await new Promise((r) => requestAnimationFrame(r));
                const sw = document.querySelector('.switch[aria-label="Lancet Guard: on"]');
                sw.focus();
                sw.click();
                await new Promise((r) => requestAnimationFrame(r));
                document.querySelector(".guard-confirm .button:not(.primary)").click();
                await new Promise((r) => requestAnimationFrame(r));
                const guardLeavingInert = Boolean(document.querySelector(".ext-confirm-wrap.leaving[inert]"));
                const guardFocusBack = document.activeElement === sw;
                sw.click();
                await new Promise((r) => requestAnimationFrame(r));
                const guardReopened = Boolean(document.querySelector('.ext-confirm-wrap[data-state="open"] .guard-confirm'));

                (await import("/theme.js")).setPrefs({ motion: "reduced" });
                rows[0].focus();
                rows[0].click();
                await new Promise((r) => requestAnimationFrame(r));
                const reducedAnimated = detail
                    .getAnimations()
                    .some((a) => Number(a.effect?.getComputedTiming().duration ?? 0) > 1);
                return JSON.stringify({
                    sameNode,
                    focusedDetail,
                    fluidAnimated,
                    redrawKept,
                    guardLeavingInert,
                    guardFocusBack,
                    guardReopened,
                    reducedAnimated,
                });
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
            await inPage<{
                inAnim: string;
                outAnim: string;
                leavingInert: boolean;
                reopenedFocused: boolean;
                codePreserved: boolean;
                proseLinked: boolean;
            }>(`
                const { openPip, closePip, linkPipSessions } = await import("/pip.js");
                openPip();
                await new Promise((r) => requestAnimationFrame(r));
                const panel = document.querySelector(".pip-panel");
                const inAnim = getComputedStyle(panel).animationName;
                closePip();
                await new Promise((r) => requestAnimationFrame(r));
                const leaving = document.querySelector(".pip-panel.leaving");
                const outAnim = leaving ? getComputedStyle(leaving).animationName : "";
                const leavingInert = Boolean(leaving?.hasAttribute("inert"));
                openPip();
                await new Promise((r) => requestAnimationFrame(r));
                const reopenedFocused = document.activeElement?.matches?.(".pip-composer textarea") ?? false;
                const linked = linkPipSessions("Check \`/s/1\` and bare /s/1");
                closePip();
                return JSON.stringify({
                    inAnim,
                    outAnim,
                    leavingInert,
                    reopenedFocused,
                    codePreserved: linked.includes("\`/s/1\`"),
                    proseLinked: linked.includes("](/s/1)"),
                });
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
        await ready(`!document.querySelector(".pip-panel")`);

        // 2. Mobile PiP sheet: no focus outline on dialog shell, frosted Fluid scrim, and drag animation handoff.
        await page.setViewport(PHONE);
        await page.evaluate(`(await import("/pip.js")).openPip()`);
        await ready(`!!document.querySelector(".pip-panel .pip-welcome")`);
        assert.deepEqual(
            await inPage<{
                shellOutline: string;
                scrimBlur: string;
                dragCancelsAnim: boolean;
            }>(`
                const panel = document.querySelector(".pip-panel");
                panel.focus();
                const shellOutline = getComputedStyle(panel).outlineStyle;
                const scrimBlur = getComputedStyle(document.querySelector(".pip-scrim")).backdropFilter;
                panel.dataset.dragged = "";
                const dragCancelsAnim = getComputedStyle(panel).animationName === "none";
                delete panel.dataset.dragged;
                return JSON.stringify({ shellOutline, scrimBlur, dragCancelsAnim });
            `),
            { shellOutline: "none", scrimBlur: "blur(3px)", dragCancelsAnim: true },
        );
        await page.evaluate(`(await import("/pip.js")).closePip()`);
        await ready(`!document.querySelector(".pip-panel")`);

        // 3. Assistant mode: pointer hold clears ready focus ring, leaving overlay is inert, rapid reopen clears closing timer.
        await page.setViewport(DESKTOP);
        assert.deepEqual(
            await inPage<{
                pointerClearsRing: boolean;
                leavingInert: boolean;
                reopenedState: string | null;
                stillOpenAfterTimer: string | null;
            }>(`
                const { setDictations } = await import("/voice.js");
                const { openAssistant, closeAssistant } = await import("/assistant-mode.js");
                setDictations(() => [{
                    label: "Synth",
                    recognition: () => ({ start() {}, stop() {}, abort() {} }),
                }]);
                openAssistant();
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const hold = document.querySelector(".assistant-hold");
                hold.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1 }));
                const pointerClearsRing = document.activeElement !== hold;
                closeAssistant();
                await new Promise((r) => requestAnimationFrame(r));
                const leavingInert = Boolean(document.querySelector(".assistant-overlay.leaving[inert]"));
                openAssistant();
                await new Promise((r) => requestAnimationFrame(r));
                const reopenedState = document.documentElement.dataset.assistant ?? null;
                await new Promise((r) => setTimeout(r, 480));
                const stillOpenAfterTimer = document.documentElement.dataset.assistant ?? null;
                closeAssistant();
                setDictations(() => []);
                return JSON.stringify({ pointerClearsRing, leavingInert, reopenedState, stillOpenAfterTimer });
            `),
            {
                pointerClearsRing: true,
                leavingInert: true,
                reopenedState: "open",
                stillOpenAfterTimer: "open",
            },
        );
        await ready(`!document.querySelector(".assistant-overlay")`);

        // 4. Mobile inline viewer Escape (real trusted click) restores focus to Open without scrolling,
        //    never resurrects the composer keyboard, handles stale openers, and keeps user-chosen targets.
        await page.setViewport(PHONE);
        await page.evaluate(`
            const { openSheet } = await import("/store.js");
            const openBtn = document.createElement("button");
            openBtn.id = "test-open-viewer";
            openBtn.type = "button";
            openBtn.textContent = "Open";
            openBtn.style.cssText = "position:fixed;top:120px;left:24px;z-index:20;padding:10px 16px;";
            openBtn.addEventListener("click", () => openSheet({ type: "viewer", id: "missing", version: 1 }));
            const otherBtn = document.createElement("button");
            otherBtn.id = "test-other-target";
            otherBtn.type = "button";
            otherBtn.textContent = "Other";
            document.querySelector(".pane")?.append(openBtn);
            document.body.append(otherBtn);
            document.body.focus();
            window.__scrollBefore = document.querySelector(".transcript")?.scrollTop ?? 0;
        `);
        await page.click({ selector: "#test-open-viewer" });
        await ready(`!!document.querySelector(".viewer")`);
        await page.press("Escape");
        await ready(`!document.querySelector(".sheet-host")`);
        const restoredFromBody = await inPage<{ restoredToOpen: boolean; scrollKept: boolean }>(`
            return JSON.stringify({
                restoredToOpen: document.activeElement === document.getElementById("test-open-viewer"),
                scrollKept: (document.querySelector(".transcript")?.scrollTop ?? 0) === window.__scrollBefore,
            });
        `);

        // Trusted click while composer textarea had focus restores to Open (no keyboard resurrection).
        await new Promise((r) => setTimeout(r, 80));
        await page.evaluate(`document.querySelector(".composer textarea")?.focus()`);
        await page.click({ selector: "#test-open-viewer" });
        await ready(`!!document.querySelector(".viewer")`);
        await page.press("Escape");
        await ready(`!document.querySelector(".sheet-host")`);
        const restoredFromComposer = await page.evaluate(
            `return String(document.activeElement === document.getElementById("test-open-viewer"))`,
        );

        // User-chosen target outside sheet-host is preserved on close.
        await new Promise((r) => setTimeout(r, 80));
        await page.click({ selector: "#test-open-viewer" });
        await ready(`!!document.querySelector(".viewer")`);
        await page.evaluate(`
            document.getElementById("test-other-target").focus({ preventScroll: true });
            (await import("/store.js")).closeSheet();
        `);
        await ready(`!document.querySelector(".sheet-host")`);
        const keptUserTarget = await page.evaluate(
            `return String(document.activeElement === document.getElementById("test-other-target"))`,
        );

        // Stale/disconnected opener does not throw or resurrect composer keyboard.
        await new Promise((r) => setTimeout(r, 80));
        await page.click({ selector: "#test-open-viewer" });
        await ready(`!!document.querySelector(".viewer")`);
        await page.evaluate(`document.getElementById("test-open-viewer")?.remove()`);
        await page.press("Escape");
        await ready(`!document.querySelector(".sheet-host")`);
        const staleOpenerSafe = await page.evaluate(
            `return String(!document.activeElement?.matches?.("input, textarea, [contenteditable]"))`,
        );

        await page.evaluate(`
            document.getElementById("test-other-target")?.remove();
            delete window.__scrollBefore;
        `);
        assert.deepEqual(
            {
                ...restoredFromBody,
                restoredFromComposer: restoredFromComposer === "true",
                keptUserTarget: keptUserTarget === "true",
                staleOpenerSafe: staleOpenerSafe === "true",
            },
            {
                restoredToOpen: true,
                scrollKept: true,
                restoredFromComposer: true,
                keptUserTarget: true,
                staleOpenerSafe: true,
            },
        );
    },
);
