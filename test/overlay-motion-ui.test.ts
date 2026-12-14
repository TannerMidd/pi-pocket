import { cleanUp, newSession, openApp, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let sessionId: ConversationId;

const ready = (condition: string) =>
    until(async () => (await page.evaluate(`return String(${condition})`)) === "true", condition);

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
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
    page = await browsers.open(1);
    await page.setViewport({ width: 1920, height: 1080, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${sessionId}`);
    await ready(
        `!!document.querySelector(".model-chip") && document.body.textContent.includes("echo:")`,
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
    "desktop dialog positioning, sheet handoff, scrim continuity, and rapid reopen",
    real,
    async () => {
        await page.setViewport({ width: 1920, height: 1080, scale: 1, mobile: false });
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "full" })`);

        // 1. Small dialog optically centers on a tall desktop viewport instead of clinging to 7vh.
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "rename" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "rename"`);
        const opened = await inPage<{
            top: number;
            height: number;
            transition: string | null;
            scrim: string | null;
            sheetAnim: string;
            overlayAnim: string;
        }>(`
        const host = document.querySelector(".sheet-host");
        const sheet = host.querySelector(".sheet");
        const overlay = host.querySelector(".overlay");
        const rect = sheet.getBoundingClientRect();

        return JSON.stringify({
            top: Math.round(rect.top),
            height: Math.round(rect.height),
            transition: host.dataset.transition ?? null,
            scrim: host.dataset.scrim ?? null,
            sheetAnim: getComputedStyle(sheet).animationName,
            overlayAnim: getComputedStyle(overlay).animationName,
        });
    `);

        assert.equal(opened.transition, "open");
        assert.equal(opened.scrim, "fresh");
        assert.notEqual(opened.sheetAnim, "none");
        assert.notEqual(opened.overlayAnim, "none");
        assert.ok(
            opened.top > 250 && opened.top + opened.height < 830,
            `expected centered small dialog, got top=${opened.top}`,
        );

        // 2. Modal -> modal swap keeps scrim and shell calm while body plays forward handoff.
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "appearance" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "appearance"`);
        const forward = await inPage<{
            transition: string | null;
            scrim: string | null;
            overlayAnim: string;
            sheetAnim: string;
            bodyAnim: string;
        }>(`
        const host = document.querySelector(".sheet-host");
        const sheet = host.querySelector(".sheet");
        const overlay = host.querySelector(".overlay");
        const body = sheet.querySelector(".sheet-body");

        return JSON.stringify({
            transition: host.dataset.transition ?? null,
            scrim: host.dataset.scrim ?? null,
            overlayAnim: getComputedStyle(overlay).animationName,
            sheetAnim: getComputedStyle(sheet).animationName,
            bodyAnim: getComputedStyle(body).animationName,
        });
    `);

        assert.equal(forward.transition, "forward");
        assert.equal(forward.scrim, "keep");
        assert.equal(forward.overlayAnim, "none");
        assert.equal(forward.sheetAnim, "none");
        assert.equal(forward.bodyAnim, "sheet-handoff-forward");

        // 3. Back to previous sheet plays back handoff.
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "rename" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "rename"`);
        const backSwap = await inPage<{ transition: string | null; bodyAnim: string }>(`
        const host = document.querySelector(".sheet-host");
        const body = host.querySelector(".sheet-body");

        return JSON.stringify({
            transition: host.dataset.transition ?? null,
            bodyAnim: getComputedStyle(body).animationName,
        });
    `);

        assert.equal(backSwap.transition, "back");
        assert.equal(backSwap.bodyAnim, "sheet-handoff-back");

        // 4. Close enters inert leaving state, and rapid reopen immediately cancels leaving.
        const closingState = await inPage<{
            leaving: boolean;
            inert: boolean;
            closingAttr: string | null;
        }>(`
        const { closeSheet } = await import("/store.js");

        closeSheet();
        await Promise.resolve();
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const host = document.querySelector(".sheet-host");
        const sheet = host?.querySelector(".sheet");

        return JSON.stringify({
            leaving: Boolean(host?.classList.contains("leaving")),
            inert: Boolean(host?.inert),
            closingAttr: sheet?.dataset.state ?? null,
        });
    `);

        assert.equal(closingState.leaving, true);
        assert.equal(closingState.inert, true);
        assert.equal(closingState.closingAttr, "closing");

        await page.evaluate(`(await import("/store.js")).openSheet({ type: "rename" })`);
        await ready(
            `document.querySelector(".sheet-host:not(.leaving) .sheet")?.dataset.sheet === "rename"`,
        );
        await ready(
            `document.activeElement === document.querySelector(".sheet-host:not(.leaving) input")`,
        );
        const reopened = await inPage<{ inert: boolean; focused: boolean }>(`
        const host = document.querySelector(".sheet-host");
        const input = host.querySelector("input");

        return JSON.stringify({
            inert: Boolean(host.inert),
            focused: document.activeElement === input,
        });
    `);

        assert.equal(reopened.inert, false);
        assert.equal(reopened.focused, true);

        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);

        // 5. Scrim-less pop-menu -> modal dialog uses a fresh scrim fade and modal entrance (no snap-in).
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "model" })`);
        await ready(`!!document.querySelector(".pop-menu.model-menu")`);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "providers" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "providers"`);
        const popToModal = await inPage<{
            scrim: string | null;
            overlayAnim: string;
            sheetAnim: string;
        }>(`
        const host = document.querySelector(".sheet-host");
        const overlay = host.querySelector(".overlay");
        const sheet = host.querySelector(".sheet");

        return JSON.stringify({
            scrim: host.dataset.scrim ?? null,
            overlayAnim: getComputedStyle(overlay).animationName,
            sheetAnim: getComputedStyle(sheet).animationName,
        });
    `);

        assert.equal(popToModal.scrim, "fresh");
        assert.notEqual(popToModal.overlayAnim, "none");
        assert.notEqual(popToModal.sheetAnim, "none");

        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);
    },
);

test(
    "popovers and menus animate out cleanly, keep viewport bounds, and respect layering",
    real,
    async () => {
        await page.setViewport({ width: 1280, height: 560, scale: 1, mobile: false });
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "full" })`);

        // Context popover opens, closes into leaving state, and returns focus on Escape.
        await page.evaluate(`document.querySelector(".status-line button.context").click()`);
        await ready(`!!document.querySelector(".context-menu:not(.leaving)")`);
        await page.evaluate(`document.querySelector(".context-menu button")?.focus()`);
        const contextLeaving = await inPage<{
            leaving: boolean;
            inert: boolean;
            state: string | null;
            anim: string;
            focusReturned: boolean;
        }>(`
        dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const pop = document.querySelector(".context-menu");

        return JSON.stringify({
            leaving: Boolean(pop?.classList.contains("leaving")),
            inert: Boolean(pop?.inert),
            state: pop?.dataset.state ?? null,
            anim: pop ? getComputedStyle(pop).animationName : "none",
            focusReturned: document.activeElement?.matches(".status-line button.context") ?? false,
        });
    `);

        assert.equal(contextLeaving.leaving, true);
        assert.equal(contextLeaving.inert, true);
        assert.equal(contextLeaving.state, "closing");
        assert.equal(contextLeaving.anim, "pop-out");
        assert.equal(contextLeaving.focusReturned, true);
        await ready(`!document.querySelector(".context-menu")`);

        // Ultra-short viewport fallback (.context-menu.free) stays inside viewport bounds.
        await page.setViewport({ width: 844, height: 260, scale: 1, mobile: false });
        await page.evaluate(`document.querySelector(".status-line button.context").click()`);
        await ready(`!!document.querySelector(".context-menu.free")`);
        const shortBounds = await inPage<{ inside: boolean; top: number; bottom: number }>(`
        const rect = document.querySelector(".context-menu.free").getBoundingClientRect();

        return JSON.stringify({
            inside: rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth,
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
        });
    `);

        assert.equal(
            shortBounds.inside,
            true,
            `expected free context menu inside viewport, got ${JSON.stringify(shortBounds)}`,
        );
        await page.press("Escape");
        await ready(`!document.querySelector(".context-menu")`);

        // Session context menu computes click-quadrant transform-origin and ignores Escape under Launcher.
        await page.setViewport({ width: 1280, height: 720, scale: 1, mobile: false });
        await page.evaluate(`
        (await import("/store.js")).openSheet({ type: "session", id: ${sessionId}, at: { x: 1240, y: 690 } });
    `);
        await ready(`!!document.querySelector(".session-menu")`);
        const origin = await page.evaluate(
            `return document.querySelector(".session-menu").style.transformOrigin`,
        );

        assert.equal(origin, "right bottom");

        // Opening Launcher over SessionMenu: Escape closes Launcher first, leaving SessionMenu open.
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        await page.press("Escape");
        await ready(`!document.querySelector(".launcher-overlay")`);
        assert.equal(
            await page.evaluate(`return String(Boolean(document.querySelector(".session-menu")))`),
            "true",
        );
        await page.press("Escape");
        await ready(`!document.querySelector(".session-menu")`);
    },
);

test(
    "reduced motion skips leaving holds immediately while forced motion overrides OS reduce",
    real,
    async () => {
        await page.setViewport({ width: 1280, height: 720, scale: 1, mobile: false });

        // Reduced motion: closing unmounts immediately with no leaving frame.
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "reduced" })`);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "rename" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "rename"`);
        const reducedGone = await page.evaluate(`
        const { closeSheet } = await import("/store.js");

        closeSheet();
        await Promise.resolve();
        await new Promise((resolve) => requestAnimationFrame(resolve));

        return String(!document.querySelector(".sheet-host"));
    `);

        assert.equal(reducedGone, "true");

        // Fluid motion on docked sidebar navigation does NOT apply floating blur or leave a floating ghost.
        await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "fluid" })`);
        await page.evaluate(
            `(await import("/store.js")).openSheet({ type: "activity", navigationRoot: true })`,
        );
        await ready(`!!document.querySelector('.sheet-host[data-navigation="sidebar"]')`);
        const dockedCheck = await inPage<{ blur: string; floatingGhost: boolean }>(`
        const dockedOverlay = document.querySelector('.sheet-host[data-navigation="sidebar"] .overlay');
        const floatingHost = document.querySelector('.sheet-host:not([data-navigation="sidebar"])');

        return JSON.stringify({
            blur: getComputedStyle(dockedOverlay).backdropFilter,
            floatingGhost: Boolean(floatingHost),
        });
    `);

        assert.equal(dockedCheck.blur, "none");
        assert.equal(dockedCheck.floatingGhost, false);
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);
    },
);

test(
    "mobile drag-to-close hands off immediately during entrance and handles cancel/close",
    real,
    async () => {
        await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "fluid" })`);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "appearance" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "appearance"`);

        // Dispatch synthetic touch drag right away during entrance, then cancel (small drag).
        const dragResult = await inPage<{
            draggedAttr: string | null;
            animDuringDrag: string;
            movedPx: number;
            stillOpenAfterCancel: boolean;
        }>(`
        const sheet = document.querySelector(".sheet");
        const head = sheet.querySelector(".sheet-head");
        const touch = (y) => new Touch({ identifier: 1, target: head, clientX: 195, clientY: y });

        head.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(200)], changedTouches: [touch(200)], bubbles: true }));
        head.dispatchEvent(new TouchEvent("touchmove", { touches: [touch(260)], changedTouches: [touch(260)], bubbles: true, cancelable: true }));
        const draggedAttr = sheet.dataset.dragged ?? null;
        const animDuringDrag = getComputedStyle(sheet).animationName;
        const transform = sheet.style.transform;
        const match = /translateY\\((\\d+(?:\\.\\d+)?)px\\)/.exec(transform);
        const movedPx = match ? Number(match[1]) : 0;

        head.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [touch(260)], bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 40));

        return JSON.stringify({
            draggedAttr,
            animDuringDrag,
            movedPx,
            stillOpenAfterCancel: Boolean(document.querySelector(".sheet-host:not(.leaving) .sheet")),
        });
    `);

        assert.equal(dragResult.draggedAttr, "true");
        assert.equal(dragResult.animDuringDrag, "none");
        assert.ok(
            dragResult.movedPx >= 45,
            `expected immediate drag transform, got ${dragResult.movedPx}`,
        );
        assert.equal(dragResult.stillOpenAfterCancel, true);

        // Drag past threshold -> closes cleanly.
        await page.evaluate(`
        const sheet = document.querySelector(".sheet");
        const head = sheet.querySelector(".sheet-head");
        const touch = (y) => new Touch({ identifier: 2, target: head, clientX: 195, clientY: y });

        head.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(180)], changedTouches: [touch(180)], bubbles: true }));
        head.dispatchEvent(new TouchEvent("touchmove", { touches: [touch(520)], changedTouches: [touch(520)], bubbles: true, cancelable: true }));
        head.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [touch(520)], bubbles: true }));
    `);
        await ready(`!document.querySelector(".sheet-host")`);
    },
);

test(
    "stateful sheet contents do not remount, QuoteReplyButton exits smoothly, and fluid .pop-menu.down exits upward",
    real,
    async () => {
        await page.setViewport({ width: 1280, height: 720, scale: 1, mobile: false });
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "fluid" })`);

        // 1. Store updates while a sheet is open do NOT remount stateful contents.
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "rename" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "rename"`);
        const keptNode = await page.evaluate(`
        const { store } = await import("/store.js");
        const input = document.querySelector(".sheet input");

        input.value = "unsaved-edit";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        store.set({});
        await Promise.resolve();
        await new Promise((resolve) => requestAnimationFrame(resolve));

        return String(document.querySelector(".sheet input") === input && input.value === "unsaved-edit");
    `);

        assert.equal(keptNode, "true");
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);

        // 2. QuoteReplyButton sets directional placement and animates out with .leaving + inert.
        await page.evaluate(`
        const reply = document.querySelector(".reply");
        const range = document.createRange();

        range.selectNodeContents(reply);
        const sel = getSelection();

        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
    `);
        await ready(`!!document.querySelector(".quote-reply-button:not(.leaving)")`);
        const quoteState = await inPage<{
            placement: string | null;
            leaving: boolean;
            inert: boolean;
            exitAnim: string;
        }>(`
        const pill = document.querySelector(".quote-reply-button");
        const placement = pill.dataset.placement ?? null;

        getSelection().removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
        await new Promise((resolve) => setTimeout(resolve, 190));
        const exiting = document.querySelector(".quote-reply-button");

        return JSON.stringify({
            placement,
            leaving: Boolean(exiting?.classList.contains("leaving")),
            inert: Boolean(exiting?.inert),
            exitAnim: exiting ? getComputedStyle(exiting).animationName : "none",
        });
    `);

        assert.ok(quoteState.placement === "above" || quoteState.placement === "below");
        assert.equal(quoteState.leaving, true);
        assert.equal(quoteState.inert, true);
        assert.notEqual(quoteState.exitAnim, "none");
        await ready(`!document.querySelector(".quote-reply-button")`);

        // 3. Fluid downward popover exits upward (fluid-pop-down-out), not downward.
        const downExitAnim = await page.evaluate(`
        const el = document.createElement("div");

        el.className = "pop-menu down leaving";
        document.body.append(el);
        const anim = getComputedStyle(el).animationName;

        el.remove();

        return anim;
    `);

        assert.equal(downExitAnim, "fluid-pop-down-out");
    },
);

test(
    "launcher handoff, over-sheet recession, frame-0 focus return, rapid reopen, back, and tap-after-springBack",
    real,
    async () => {
        await page.setViewport({ width: 1920, height: 1080, scale: 1, mobile: false });
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "fluid" })`);

        // 1. Launcher -> modal sheet keeps scrim steady with zero ghost launcher card.
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        const handoff = await inPage<{
            launcherGone: boolean;
            scrim: string | null;
            overlayAnim: string;
            sheetAnim: string;
        }>(`
            const { store, openSheet } = await import("/store.js");

            store.set({ launcher: false });
            openSheet({ type: "appearance" });
            await Promise.resolve();
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const host = document.querySelector(".sheet-host");

            return JSON.stringify({
                launcherGone: !document.querySelector(".launcher-overlay"),
                scrim: host?.dataset.scrim ?? null,
                overlayAnim: getComputedStyle(host.querySelector(".overlay")).animationName,
                sheetAnim: getComputedStyle(host.querySelector(".sheet")).animationName,
            });
        `);

        assert.equal(handoff.launcherGone, true);
        assert.equal(handoff.scrim, "keep");
        assert.equal(handoff.overlayAnim, "none");
        assert.notEqual(handoff.sheetAnim, "none");

        // 2. Launcher OVER modal sheet avoids double blur, recedes sheet, and Esc restores focus on Frame 0.
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        const overSheet = await inPage<{ over: string | null; blur: string; under: boolean }>(`
            const lo = document.querySelector(".launcher-overlay");
            const host = document.querySelector(".sheet-host");

            return JSON.stringify({
                over: lo.dataset.over ?? null,
                blur: getComputedStyle(lo).backdropFilter,
                under: host.hasAttribute("data-under-launcher"),
            });
        `);

        assert.equal(overSheet.over, "sheet");
        assert.equal(overSheet.blur, "none");
        assert.equal(overSheet.under, true);

        const frame0 = await inPage<{ leaving: boolean; inSheet: boolean; sheetOpen: boolean }>(`
            document.querySelector(".launcher input").dispatchEvent(
                new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
            );
            await Promise.resolve();
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const host = document.querySelector(".sheet-host");

            return JSON.stringify({
                leaving: Boolean(document.querySelector(".launcher-overlay.leaving")),
                inSheet: Boolean(host?.contains(document.activeElement)),
                sheetOpen: Boolean(host && !host.classList.contains("leaving")),
            });
        `);

        assert.equal(frame0.leaving, true);
        assert.equal(frame0.inSheet, true);
        assert.equal(frame0.sheetOpen, true);

        // 3. Rapid reopen mid-exit focuses fresh launcher cleanly, then Tab stays trapped in sheet after close.
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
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

        // 4. Back closes Launcher over Sheet first, then Sheet on second Back.
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        await new Promise((resolve) => setTimeout(resolve, 60));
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

        // 5. Plain tap during springBack must not clear springTimer and strand inline transition on mobile.
        await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "appearance" })`);
        await ready(`document.querySelector(".sheet")?.dataset.sheet === "appearance"`);
        const tapCleared = await page.evaluate(`
            const sheet = document.querySelector(".sheet");
            const head = sheet.querySelector(".sheet-head");
            const touch = (id, y) => new Touch({ identifier: id, target: head, clientX: 195, clientY: y });

            head.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(10, 200)], changedTouches: [touch(10, 200)], bubbles: true }));
            head.dispatchEvent(new TouchEvent("touchmove", { touches: [touch(10, 245)], changedTouches: [touch(10, 245)], bubbles: true, cancelable: true }));
            head.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [touch(10, 245)], bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 60));
            head.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(11, 200)], changedTouches: [touch(11, 200)], bubbles: true }));
            head.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [touch(11, 200)], bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 260));

            return String(sheet.style.transition === "" && sheet.style.transform === "");
        `);

        assert.equal(tapCleared, "true");
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);
    },
);

test(
    "Fluid sheet body readability, notice stack swipe continuity, and inline confirm/disclosure motion",
    real,
    async () => {
        await page.setViewport({ width: 1920, height: 1080, scale: 1, mobile: false });
        await page.evaluate(
            `(await import("/theme.js")).setPrefs({ motion: "fluid", look: "pocket", theme: "pocket-neutral" })`,
        );

        // 1. Launcher -> Appearance under Fluid keeps both columns promptly readable in unison (no faint/blank right pane).
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
        await ready(`!!document.querySelector(".launcher-overlay:not(.leaving)")`);
        const promptBody = await inPage<{
            leftOpacity: number;
            rightOpacity: number;
            leftDelay: string;
            rightDelay: string;
            scrimAnim: string;
        }>(`
            const { openSheet, store } = await import("/store.js");

            store.set({ launcher: false });
            openSheet({ type: "appearance" });
            await new Promise((resolve) => requestAnimationFrame(resolve));
            await new Promise((resolve) => requestAnimationFrame(resolve));
            await new Promise((resolve) => setTimeout(resolve, 60));
            const left = document.querySelector(".appearance-themes");
            const right = document.querySelector(".appearance-settings");
            const scrim = document.querySelector('.sheet-host .overlay[data-for="sheet"]');

            return JSON.stringify({
                leftOpacity: Number(getComputedStyle(left).opacity),
                rightOpacity: Number(getComputedStyle(right).opacity),
                leftDelay: getComputedStyle(left).animationDelay,
                rightDelay: getComputedStyle(right).animationDelay,
                scrimAnim: getComputedStyle(scrim).animationName,
            });
        `);

        assert.equal(promptBody.scrimAnim, "none");
        assert.equal(promptBody.leftDelay, "0s");
        assert.equal(promptBody.rightDelay, "0s");
        assert.ok(
            promptBody.leftOpacity >= 0.55 && promptBody.rightOpacity >= 0.55,
            `expected both Appearance panes promptly readable mid-entrance, got left=${promptBody.leftOpacity} right=${promptBody.rightOpacity}`,
        );
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);

        // 2. Notice stack shows depth cue, preserves DOM node & drag carry across multi-notice swipe swap, and skips hold in reduced motion.
        await page.evaluate(`
            const { notify } = await import("/notices.js");

            notify("info", "Stack notice one");
            notify("warning", "Stack notice two");
            notify("error", "Stack notice three");
        `);
        await ready(`document.querySelector(".notices")?.hasAttribute("data-stacked")`);
        await page.evaluate(
            `await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
        );
        const swapInfo = await inPage<{
            sameNode: boolean;
            replacing: boolean;
            inert: boolean;
            carry: string;
            promoted: boolean;
            nextText: string;
        }>(`
            const first = document.querySelector(".notice:not([hidden])");
            const rect = first.getBoundingClientRect();
            const touch = (y) => new Touch({ identifier: 21, target: first, clientX: rect.left + 40, clientY: y });

            first.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(rect.top + 30)], changedTouches: [touch(rect.top + 30)], bubbles: true }));
            first.dispatchEvent(new TouchEvent("touchmove", { touches: [touch(rect.top - 18)], changedTouches: [touch(rect.top - 18)], bubbles: true, cancelable: true }));
            first.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [touch(rect.top - 18)], bubbles: true }));
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const leaving = document.querySelector(".notice.leaving.replacing");
            const active = document.querySelector('.notice[data-promoted="true"]');

            return JSON.stringify({
                sameNode: leaving === first,
                replacing: Boolean(leaving),
                inert: Boolean(leaving?.hasAttribute("inert")),
                carry: leaving?.style.getPropertyValue("--drag-carry") ?? "",
                promoted: Boolean(active),
                nextText: active?.textContent ?? "",
            });
        `);

        assert.equal(swapInfo.sameNode, true);
        assert.equal(swapInfo.replacing, true);
        assert.equal(swapInfo.inert, true);
        assert.ok(swapInfo.carry.endsWith("px"), `expected --drag-carry px, got ${swapInfo.carry}`);
        assert.equal(swapInfo.promoted, true);
        assert.ok(swapInfo.nextText.includes("Stack notice two"));
        await ready(`!document.querySelector(".notice.leaving.replacing")`);

        // Reduced motion swaps queued notices immediately without a leaving hold.
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "reduced" })`);
        const reducedSwap = await inPage<{ replacing: boolean; text: string }>(`
            document.querySelector(".notice:not([hidden])").click();
            await new Promise((resolve) => requestAnimationFrame(resolve));

            return JSON.stringify({
                replacing: Boolean(document.querySelector(".notice.leaving.replacing")),
                text: document.querySelector(".notice:not([hidden])")?.textContent ?? "",
            });
        `);

        assert.equal(reducedSwap.replacing, false);
        assert.ok(reducedSwap.text.includes("Stack notice three"));
        await page.evaluate(`document.querySelector(".notice:not([hidden])")?.click()`);
        await ready(`!document.querySelector(".notices")`);

        // 3. Inline Confirm folds smoothly on close under Fluid, returns focus on frame 0, and <details> transitions respect reduced motion.
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "fluid" })`);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "extensions" })`);
        await ready(`!!document.querySelector(".ext-inspector-details")`);
        const disclosureMotion = await inPage<{ fluidDur: string; reducedDur: string }>(`
            const el = document.querySelector(".ext-inspector-details");
            const fluidDur = getComputedStyle(el, "::details-content").transitionDuration;
            const { setPrefs } = await import("/theme.js");

            setPrefs({ motion: "reduced" });
            const reducedDur = getComputedStyle(el, "::details-content").transitionDuration;
            setPrefs({ motion: "fluid" });

            return JSON.stringify({ fluidDur, reducedDur });
        `);

        assert.notEqual(disclosureMotion.fluidDur, "0s");
        assert.equal(disclosureMotion.reducedDur, "0s");

        // Schedules inline Confirm enter + smooth Collapse exit + frame-0 inert.
        await page.evaluate(`
            const { actions, openSheet } = await import("/store.js");

            await actions.schedule("in 2h verify inline confirm collapse");
            openSheet({ type: "schedules" });
        `);
        await ready(`!!document.querySelector(".sched-card")`);
        await page.evaluate(`document.querySelector(".sched-card").click()`);
        await ready(`!!document.querySelector(".sched-editor .button.danger")`);
        const confirmState = await inPage<{
            opened: boolean;
            leaving: boolean;
            inert: boolean;
            unmounted: boolean;
        }>(`
            document.querySelector(".sched-editor .button.danger").click();
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const opened = Boolean(document.querySelector('.models-confirm-wrap[data-state="open"]'));

            document.querySelector(".models-confirm .button:not(.danger)").click();
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const wrap = document.querySelector(".models-confirm-wrap.leaving");
            const leaving = Boolean(wrap);
            const inert = Boolean(wrap?.hasAttribute("inert"));

            await new Promise((resolve) => setTimeout(resolve, 180));
            const unmounted = !document.querySelector(".models-confirm-wrap");

            return JSON.stringify({ opened, leaving, inert, unmounted });
        `);

        assert.deepEqual(confirmState, {
            opened: true,
            leaving: true,
            inert: true,
            unmounted: true,
        });
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);
    },
);

test(
    "usePresence/Confirm zero idle loop, lazy Collapse, quick reopen focus, empty picker focus, and Extensions settle",
    real,
    async () => {
        await page.setViewport({ width: 1920, height: 1080, scale: 1, mobile: false });
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "fluid" })`);

        // 1. Confirm does not self-loop while settled open (isolated = 0 renders; Schedules <= 2 for 1s countdown tick).
        const isolatedConfirmIdle = await inPage<number>(`
            const { render, options } = await import("/vendor/preact.mjs");
            const { Confirm } = await import("/model-confirm.js");
            const { html } = await import("/ui.js");
            const host = document.createElement("div");

            document.body.appendChild(host);
            render(
                html\`<\${Confirm}
                    open=\${true}
                    title="Idle check"
                    text="Should not re-render while open"
                    yes="Delete"
                    onYes=\${() => {}}
                    onNo=\${() => {}}
                />\`,
                host,
            );
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const prev = options.diffed;
            let count = 0;

            options.diffed = (vnode) => {
                if (typeof vnode.type === "function" && vnode.type.name === "Confirm") {
                    count++;
                }

                prev?.(vnode);
            };
            await new Promise((resolve) => setTimeout(resolve, 400));
            options.diffed = prev;
            render(null, host);
            host.remove();

            return JSON.stringify(count);
        `);

        assert.equal(isolatedConfirmIdle, 0);

        // Quick mid-close reopen keeps Confirm open cleanly and restores opener focus across full/fluid/reduced.
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "schedules" })`);
        await ready(`!!document.querySelector(".sched-card")`);
        await page.evaluate(`document.querySelector(".sched-card").click()`);
        await ready(`document.activeElement?.closest(".sched-editor") !== null`);
        await page.evaluate(`
            const del = document.querySelector(".sched-actions .button.danger");

            del.focus();
            del.click();
        `);
        await ready(`!!document.querySelector(".models-confirm")`);
        await new Promise((resolve) => setTimeout(resolve, 150));

        const schedulesConfirmIdle = await inPage<number>(`
            const { options } = await import("/vendor/preact.mjs");
            const prev = options.diffed;
            let count = 0;

            options.diffed = (vnode) => {
                if (typeof vnode.type === "function" && vnode.type.name === "Confirm") {
                    count++;
                }

                prev?.(vnode);
            };
            await new Promise((resolve) => setTimeout(resolve, 400));
            options.diffed = prev;

            return JSON.stringify(count);
        `);

        // SchedulesSheet ticks at most once per second for countdown; Confirm must never self-loop (vs 30+ before fix).
        assert.ok(
            schedulesConfirmIdle <= 2,
            `expected no Confirm idle render loop in Schedules, got ${schedulesConfirmIdle}`,
        );

        for (const mode of ["full", "fluid", "reduced"]) {
            await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "${mode}" })`);
            const reopen = await inPage<{
                frame0BackToDelete: boolean;
                reopenedOpen: boolean;
                stillOpenAfterExitWindow: boolean;
                finalBackToDelete: boolean;
            }>(`
                const del = document.querySelector(".sched-actions .button.danger");

                if (!document.querySelector('.models-confirm-wrap[data-state="open"]')) {
                    del.focus();
                    del.click();
                    await new Promise((resolve) => requestAnimationFrame(resolve));
                }

                document.querySelector(".models-confirm .button:not(.danger)").click();
                await new Promise((resolve) => requestAnimationFrame(resolve));
                const frame0BackToDelete = document.activeElement === del;

                // Quick mid-close reopen before 120ms exit completes.
                del.click();
                await new Promise((resolve) => requestAnimationFrame(resolve));
                const reopenedOpen = Boolean(document.querySelector('.models-confirm-wrap[data-state="open"]'));

                await new Promise((resolve) => setTimeout(resolve, 160));
                const stillOpenAfterExitWindow = Boolean(
                    document.querySelector('.models-confirm-wrap[data-state="open"]') &&
                    document.activeElement?.closest(".models-confirm"),
                );

                document.querySelector(".models-confirm .button:not(.danger)").click();
                await new Promise((resolve) => setTimeout(resolve, 160));
                const finalBackToDelete = document.activeElement === del;

                return JSON.stringify({
                    frame0BackToDelete,
                    reopenedOpen,
                    stillOpenAfterExitWindow,
                    finalBackToDelete,
                });
            `);

            assert.deepEqual(reopen, {
                frame0BackToDelete: true,
                reopenedOpen: true,
                stillOpenAfterExitWindow: true,
                finalBackToDelete: true,
            });
        }

        // 2. Lazy Collapse evaluates closed render function 0 times, has 0 idle renders when open, and folds cleanly on close.
        await page.evaluate(`(await import("/theme.js")).setPrefs({ motion: "fluid" })`);
        const lazyCheck = await inPage<{
            closedCalls: number;
            openCalls: number;
            idleRenders: number;
            leavingInert: boolean;
            unmounted: boolean;
        }>(`
            const { render, options } = await import("/vendor/preact.mjs");
            const { Collapse, html } = await import("/ui.js");
            const host = document.createElement("div");

            document.body.appendChild(host);
            let calls = 0;
            const draw = (open) =>
                render(
                    html\`<\${Collapse} open=\${open} ms=\${120}>\${() => {
                        calls++;

                        return html\`<div class="probe-child">Lazy content</div>\`;
                    }}<//>\`,
                    host,
                );

            draw(false);
            draw(false);
            const closedCalls = calls;

            draw(true);
            const openCalls = calls;
            let idleRenders = 0;
            const prev = options.diffed;

            options.diffed = (vnode) => {
                if (typeof vnode.type === "function" && vnode.type.name === "Collapse") {
                    idleRenders++;
                }

                prev?.(vnode);
            };
            await new Promise((resolve) => setTimeout(resolve, 350));
            options.diffed = prev;

            draw(false);
            const leavingInert = Boolean(host.querySelector(".inline-collapse.leaving[inert]"));

            await new Promise((resolve) => setTimeout(resolve, 160));
            const unmounted = !host.querySelector(".inline-collapse");
            render(null, host);
            host.remove();

            return JSON.stringify({ closedCalls, openCalls, idleRenders, leavingInert, unmounted });
        `);

        assert.deepEqual(lazyCheck, {
            closedCalls: 0,
            openCalls: 1,
            idleRenders: 0,
            leavingInert: true,
            unmounted: true,
        });

        // 3. Picker keyboard focus stays visible when empty or when no .pop-menu-row.on is highlighted.
        await page.evaluate(`
            (await import("/store.js")).closeSheet();
        `);
        await ready(`!document.querySelector(".sheet-host")`);
        await page.evaluate(`
            document.querySelector(".model-chip").focus();
            (await import("/store.js")).openSheet({ type: "model", query: "zzz-no-match" });
        `);
        await ready(`!!document.querySelector(".model-menu .pop-menu-list")`);
        const emptyFocus = await inPage<{
            hasActiveRow: boolean;
            emptyListOutline: string;
        }>(`
            const list = document.querySelector(".model-menu .pop-menu-list");

            list.focus();
            const hasActiveRow = Boolean(list.querySelector(".pop-menu-row.on"));
            const emptyListOutline = getComputedStyle(list).outlineStyle;

            return JSON.stringify({ hasActiveRow, emptyListOutline });
        `);

        assert.equal(emptyFocus.hasActiveRow, false);
        assert.notEqual(emptyFocus.emptyListOutline, "none");

        // 4. Extensions Hub right-pane settles subtly on selection change without remounting or losing focus/scroll.
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "extensions" })`);
        await ready(`document.querySelectorAll(".library-row").length >= 2`);
        const extSettle = await inPage<{
            sameDetailNode: boolean;
            focusMovedToDetail: boolean;
            fluidAnimCount: number;
            scrollPreservedOnEdit: boolean;
            reducedAnimCount: number;
        }>(`
            const detail = document.querySelector(".library-detail");
            const rows = [...document.querySelectorAll(".library-row")];

            rows[1].focus();
            rows[1].click();
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const sameDetailNode = document.querySelector(".library-detail") === detail;
            const focusMovedToDetail = document.activeElement === detail;
            const fluidAnimCount = detail.getAnimations().length;

            await new Promise((resolve) => setTimeout(resolve, 180));
            detail.scrollTop = 24;
            const input = detail.querySelector("input");

            input?.focus();
            const beforeScroll = detail.scrollTop;
            const scrollPreservedOnEdit =
                detail.scrollTop === beforeScroll &&
                (!input || document.activeElement === input) &&
                detail.getAnimations().length === 0;

            const { setPrefs } = await import("/theme.js");

            setPrefs({ motion: "reduced" });
            await new Promise((resolve) => setTimeout(resolve, 20));
            rows[0].focus();
            rows[0].click();
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const reducedAnimCount = detail
                .getAnimations()
                .filter((anim) => Number(anim.effect?.getComputedTiming().duration ?? 0) > 1).length;
            setPrefs({ motion: "fluid" });

            return JSON.stringify({
                sameDetailNode,
                focusMovedToDetail,
                fluidAnimCount,
                scrollPreservedOnEdit,
                reducedAnimCount,
            });
        `);

        assert.equal(extSettle.sameDetailNode, true);
        assert.equal(extSettle.focusMovedToDetail, true);
        assert.ok(extSettle.fluidAnimCount >= 1);
        assert.equal(extSettle.scrollPreservedOnEdit, true);
        assert.equal(extSettle.reducedAnimCount, 0);

        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await ready(`!document.querySelector(".sheet-host")`);
    },
);
