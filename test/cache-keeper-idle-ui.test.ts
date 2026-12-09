// End-to-end Chromium UI tests for idle prompt-cache warming (Providers, status line, session sheet, roles).
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
    type Api,
    createAssistantMessageEventStream,
    createProvider,
    type Model,
    type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

/** A scripted local provider whose responses carry cached usage and a short 11s TTL (1s refresh delay). */
function createWarmProvider() {
    const stream = (model: Model<Api>, _context: unknown, options?: SimpleStreamOptions) => {
        const out = createAssistantMessageEventStream();
        const isWarm = options?.maxTokens === 1;
        const message = {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: isWarm ? "." : "Cached reply ready." }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
                input: 10,
                output: isWarm ? 1 : 5,
                cacheRead: 50_000,
                cacheWrite: 0,
                totalTokens: isWarm ? 50_011 : 50_015,
                cost: {
                    input: 0,
                    output: 0.001,
                    cacheRead: 0.014,
                    cacheWrite: 0,
                    total: 0.015,
                },
            },
            stopReason: "stop" as const,
            timestamp: Date.now(),
        };

        queueMicrotask(async () => {
            try {
                await options?.onPayload?.(
                    {
                        model: model.id,
                        messages: [{ role: "user", content: "hi" }],
                        max_tokens: options?.maxTokens,
                        stream: true,
                    },
                    model,
                );
            } catch (error) {
                out.push({
                    type: "error",
                    reason: "error",
                    error: {
                        ...message,
                        stopReason: "error",
                        errorMessage: error instanceof Error ? error.message : String(error),
                    },
                });

                return;
            }

            out.push({ type: "done", reason: "stop", message });
        });

        return out;
    };

    return createProvider({
        id: "anthropic",
        auth: { apiKey: { name: "Anthropic", resolve: async () => ({ auth: {} }) } },
        models: [
            {
                id: "claude-sonnet-4-6-warm",
                name: "Warm Test Model",
                api: "anthropic-messages",
                provider: "anthropic",
                baseUrl: "https://api.anthropic.com",
                reasoning: false,
                input: ["text"],
                cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
                contextWindow: 200_000,
                maxTokens: 4096,
                promptCache: { short: 11 },
            },
        ],
        api: {
            stream,
            streamSimple: stream,
        },
    });
}

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

async function inPage<T>(target: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await target.evaluate(script)) as T;
}

async function setInputValue(target: BrowserPage, selector: string, value: string): Promise<void> {
    await target.evaluate(`
        const input = document.querySelector(${JSON.stringify(selector)});
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;

        setter.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
}

async function assertNoHorizontalOverflow(target: BrowserPage, context: string): Promise<void> {
    const metrics = await inPage<{ scrollWidth: number; innerWidth: number }>(
        target,
        `return JSON.stringify({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })`,
    );

    assert.ok(
        metrics.scrollWidth <= metrics.innerWidth + 1,
        `${context}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`,
    );
}

async function newWarmSession(): Promise<ConversationId> {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6-warm" },
        thinkingLevel: "off",
    });

    return id;
}

async function openSessionInPage(target: BrowserPage, id: ConversationId): Promise<void> {
    await target.evaluate(`(await import("/store.js")).navigate(${Number(id)})`);
    await until(
        async () =>
            (await inPage<boolean>(
                target,
                `
                    const { store } = await import("/store.js");

                    return JSON.stringify(
                        store.state.connection === "open" &&
                        store.state.view.conversation?.id === ${Number(id)},
                    );
                `,
            )) === true,
        `session ${id} open`,
        15_000,
    );
}

async function tap(target: BrowserPage, selector: string): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(
                target,
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        selector,
        15_000,
    );
    await target.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function openSheetInPage(target: BrowserPage, sheet: Record<string, unknown>): Promise<void> {
    await target.evaluate(`(await import("/store.js")).openSheet(${JSON.stringify(sheet)})`);
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    app.models.registerNativeProvider(createWarmProvider());
    await app.models.setRuntimeApiKey("anthropic", "sk-ant-test-key");
    await until(async () => {
        await app.models.getAvailable();

        return app.models.getModel("anthropic", "claude-sonnet-4-6-warm") !== undefined;
    }, "warm test model registered");

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "idle-warm-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                page,
                `return JSON.stringify((await import("/store.js")).store.state.me?.role === "owner")`,
            )) === true,
        "owner signed in",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "Providers sheet: owner defaults to Off, sets custom minutes, While worthwhile, and Stop all warming",
    real,
    async () => {
        const sessionId = await newWarmSession();

        await page.setViewport(VIEWPORTS.desktop);
        await openSessionInPage(page, sessionId);
        await openSheetInPage(page, { type: "providers" });
        assert.ok(await page.waitFor({ selector: '[data-part="idle-warm-global"]' }));
        await assertNoHorizontalOverflow(page, "Providers desktop");

        const initial = await inPage<{
            offPressed: string | null;
            stopDisabled: boolean;
            summary: string;
        }>(
            page,
            `return JSON.stringify({
                offPressed: document.querySelector('[data-part="idle-warm-global"] [data-warm-mode="off"]')?.getAttribute("aria-pressed") ?? null,
                stopDisabled: Boolean(document.querySelector('[data-part="idle-warm-stop-all"]')?.disabled),
                summary: document.querySelector('[data-part="idle-warm-global-summary"]')?.textContent?.trim() ?? "",
            })`,
        );

        assert.equal(initial.offPressed, "true");
        assert.equal(initial.stopDisabled, true);
        assert.match(initial.summary, /None active/);

        // Custom whole minutes input (17) persists and updates server state.
        await setInputValue(
            page,
            '[data-part="idle-warm-global"] input[aria-label="Custom idle warming minutes"]',
            "17",
        );
        await page.click({
            selector: '[data-part="idle-warm-global"] [data-part="idle-warm-apply"]',
        });
        await until(
            async () =>
                (await inPage<number | null>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.server?.idleCacheWarm?.minutes ?? null)`,
                )) === 17,
            "global custom minutes 17 persisted",
        );

        // Trigger a clean reply with cached usage under custom minutes (17m) so the short-TTL test model warms.
        await say(app, sessionId, "trigger idle warm");
        await until(
            async () =>
                (await inPage<number>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.server?.idleCacheWarmStatus?.warming ?? 0)`,
                )) >= 1,
            "active warming in global status",
            15_000,
        );

        // Also check mobile viewport layout of Providers global controls while warming is active.
        await page.setViewport(VIEWPORTS.mobile);
        await assertNoHorizontalOverflow(page, "Providers mobile");

        const activeSummary = await inPage<{ stopDisabled: boolean; summary: string }>(
            page,
            `return JSON.stringify({
                stopDisabled: Boolean(document.querySelector('[data-part="idle-warm-stop-all"]')?.disabled),
                summary: document.querySelector('[data-part="idle-warm-global-summary"]')?.textContent?.trim() ?? "",
            })`,
        );

        assert.equal(activeSummary.stopDisabled, false);
        assert.match(activeSummary.summary, /1 active/);

        // Click Stop all warming and verify active count returns to 0.
        await tap(page, '[data-part="idle-warm-stop-all"]');
        await until(
            async () =>
                (await inPage<number>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.server?.idleCacheWarmStatus?.warming ?? -1)`,
                )) === 0,
            "stop-all clears active warming",
        );

        // Switch to While worthwhile ("auto") and verify it persists cleanly.
        await tap(page, '[data-part="idle-warm-global"] [data-warm-mode="auto"]');
        await until(
            async () =>
                (await inPage<string | null>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.server?.idleCacheWarm ?? null)`,
                )) === "auto",
            "global auto mode persisted",
        );

        // Reset global default back to Off cleanly.
        await tap(page, '[data-part="idle-warm-global"] [data-warm-mode="off"]');
        await until(
            async () =>
                (await inPage<string | null>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.server?.idleCacheWarm ?? null)`,
                )) === "off",
            "global reset to off",
        );
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.sheet === null && document.querySelector(".sheet") === null)`,
                )) === true,
            "providers sheet closed",
        );
    },
);

test(
    "Session UI (mobile 390x844 & desktop): menu -> Keep cache warm sheet, status-line cache popover, and Stop",
    real,
    async () => {
        const sessionId = await newWarmSession();

        await page.setViewport(VIEWPORTS.mobile);
        await openSessionInPage(page, sessionId);

        // Navigate via top bar Menu -> More session commands -> Pi and context -> Keep cache warm.
        await tap(page, '.topbar [aria-label="Menu"]');
        assert.ok(await page.waitFor({ selector: ".nav-menu" }));
        await page.evaluate(`
            const clickByText = (pattern) => {
                const button = [...document.querySelectorAll(".nav-menu button, .sheet button")]
                    .find((el) => pattern.test(el.textContent ?? ""));

                if (!button) {
                    throw new Error("Button not found: " + pattern);
                }

                button.click();
            };

            clickByText(/More session commands/);
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    page,
                    `return JSON.stringify([...document.querySelectorAll(".nav-menu button")].some((el) => /Pi and context/.test(el.textContent ?? "")))`,
                )) === true,
            "session commands page",
        );
        await page.evaluate(`
            [...document.querySelectorAll(".nav-menu button")]
                .find((el) => /Pi and context/.test(el.textContent ?? ""))
                .click();
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    page,
                    `return JSON.stringify([...document.querySelectorAll(".nav-menu button")].some((el) => /Keep cache warm/.test(el.textContent ?? "")))`,
                )) === true,
            "Keep cache warm menu row",
        );
        await page.evaluate(`
            [...document.querySelectorAll(".nav-menu button")]
                .find((el) => /Keep cache warm/.test(el.textContent ?? ""))
                .click();
        `);

        assert.ok(await page.waitFor({ selector: '[data-part="idle-warm-sheet"]' }));
        await assertNoHorizontalOverflow(page, "Keep cache warm sheet mobile");

        // Enter custom X minutes (23) and Apply.
        await setInputValue(
            page,
            '[data-part="idle-warm-sheet"] input[aria-label="Custom idle warming minutes"]',
            "23",
        );
        await tap(page, '[data-part="idle-warm-sheet"] [data-part="idle-warm-apply"]');
        await until(
            async () =>
                (await inPage<number | null>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm?.override?.minutes ?? null)`,
                )) === 23,
            "session custom override 23",
        );

        // Quick preset chip 30m also applies cleanly.
        await tap(page, '[data-part="idle-warm-sheet"] [data-warm-preset="30"]');
        await until(
            async () =>
                (await inPage<number | null>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm?.override?.minutes ?? null)`,
                )) === 30,
            "session preset 30m",
        );

        // Close sheet and send a clean reply so idle warming starts and fires at least one warm ping.
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await say(app, sessionId, "warm this cache");
        await until(
            async () =>
                (await inPage<boolean>(
                    page,
                    `
                        const warm = (await import("/store.js")).store.state.view.idleWarm;

                        return JSON.stringify(warm?.state === "warming" && (warm?.warms ?? 0) >= 1);
                    `,
                )) === true,
            "session warming with >= 1 warm ping",
            15_000,
        );

        // Status line core:cache shows active warm indicator and opens popover with warm count/cost + Stop.
        assert.ok(await page.waitFor({ selector: '[data-part="status-cache"]' }));
        const statusText = await inPage<{ text: string; active: boolean }>(
            page,
            `
                const button = document.querySelector('[data-part="status-cache"]');

                return JSON.stringify({
                    text: button?.textContent?.trim() ?? "",
                    active: button?.classList.contains("warm-active") ?? false,
                });
            `,
        );

        assert.equal(statusText.active, true);
        assert.match(statusText.text, /warm \d+/);

        await tap(page, '[data-part="status-cache"]');
        assert.ok(await page.waitFor({ selector: ".cache-menu" }));
        await assertNoHorizontalOverflow(page, "Cache popover mobile");

        const popText = await inPage<string>(
            page,
            `return JSON.stringify(document.querySelector(".cache-menu")?.textContent ?? "")`,
        );

        assert.match(popText, /Warming/);
        assert.match(popText, /\$\d+\.\d{3}/);
        assert.ok(await page.waitFor({ selector: '[data-part="status-cache-stop"]' }));

        // Open Keep cache warm sheet from popover Settings… button and stop active warming.
        await tap(page, '[data-part="status-cache-settings"]');
        assert.ok(await page.waitFor({ selector: '[data-part="idle-warm-stop"]' }));
        await assertNoHorizontalOverflow(page, "Keep cache warm sheet warming mobile");

        // Verify desktop viewport layout as well before stopping.
        await page.setViewport(VIEWPORTS.desktop);
        await assertNoHorizontalOverflow(page, "Keep cache warm sheet warming desktop");

        await tap(page, '[data-part="idle-warm-stop"]');
        await until(
            async () =>
                (await inPage<string | null>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm?.state ?? null)`,
                )) === "stopped",
            "session warming stopped",
        );

        const stoppedBadge = await inPage<string>(
            page,
            `return JSON.stringify(document.querySelector('[data-part="idle-warm-state"]')?.textContent?.trim() ?? "")`,
        );

        assert.equal(stoppedBadge, "Stopped");
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
    },
);

test(
    "Roles: guest steerer can only stop/turn off, viewer sees read-only status with no write controls",
    real,
    async () => {
        const sessionId = await newWarmSession();
        const guest = app.config.addUser("Guest Steerer", "guest", [String(sessionId)]);
        const viewer = app.config.addUser("Read Viewer", "viewer", [String(sessionId)]);
        const guestBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "idle-warm-guest-")),
            load: async () => undefined,
            save: () => {},
        });
        const viewerBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "idle-warm-viewer-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            // Owner enables session warming (15 min) and triggers an active warm stretch.
            await page.setViewport(VIEWPORTS.desktop);
            await openSessionInPage(page, sessionId);
            await page.evaluate(
                `await (await import("/store.js")).api("c/${sessionId}/cache-warm", { mode: { minutes: 15 } })`,
            );
            await say(app, sessionId, "warm for guest test");
            await until(
                async () =>
                    (await inPage<string | null>(
                        page,
                        `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm?.state ?? null)`,
                    )) === "warming",
                "owner session warming",
                15_000,
            );

            // Guest steerer opens the session.
            const guestPage = await guestBrowsers.open(1);

            await guestPage.setViewport(VIEWPORTS.mobile);
            await guestPage.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
            await until(
                async () =>
                    (await inPage<boolean>(
                        guestPage,
                        `return JSON.stringify((await import("/store.js")).store.state.me?.id === ${JSON.stringify(guest.user.id)})`,
                    )) === true,
                "guest signed in",
                20_000,
            );
            await openSessionInPage(guestPage, sessionId);
            await until(
                async () =>
                    (await inPage<string | null>(
                        guestPage,
                        `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm?.state ?? null)`,
                    )) === "warming",
                "guest sees active warming state",
                15_000,
            );
            await openSheetInPage(guestPage, { type: "idle-warm", id: sessionId });
            assert.ok(await guestPage.waitFor({ selector: '[data-part="idle-warm-sheet"]' }));
            await assertNoHorizontalOverflow(guestPage, "Guest idle-warm sheet mobile");

            const guestControls = await inPage<{
                offDisabled: boolean;
                autoDisabled: boolean;
                presetDisabled: boolean;
                inputDisabled: boolean;
                applyDisabled: boolean;
                stopPresent: boolean;
                stopDisabled: boolean;
            }>(
                guestPage,
                `
                    const sheet = document.querySelector('[data-part="idle-warm-sheet"]');

                    return JSON.stringify({
                        offDisabled: Boolean(sheet.querySelector('[data-warm-mode="off"]')?.disabled),
                        autoDisabled: Boolean(sheet.querySelector('[data-warm-mode="auto"]')?.disabled),
                        presetDisabled: Boolean(sheet.querySelector('[data-warm-preset="15"]')?.disabled),
                        inputDisabled: Boolean(sheet.querySelector('input[aria-label="Custom idle warming minutes"]')?.disabled),
                        applyDisabled: Boolean(sheet.querySelector('[data-part="idle-warm-apply"]')?.disabled),
                        stopPresent: sheet.querySelector('[data-part="idle-warm-stop"]') !== null,
                        stopDisabled: Boolean(sheet.querySelector('[data-part="idle-warm-stop"]')?.disabled),
                    });
                `,
            );

            assert.equal(guestControls.offDisabled, false, "guest can choose Off");
            assert.equal(guestControls.autoDisabled, true, "guest cannot choose While worthwhile");
            assert.equal(guestControls.presetDisabled, true, "guest cannot choose preset minutes");
            assert.equal(guestControls.inputDisabled, true, "guest cannot enter custom minutes");
            assert.equal(guestControls.applyDisabled, true, "guest cannot apply custom minutes");
            assert.equal(guestControls.stopPresent, true, "guest sees Stop warming");
            assert.equal(guestControls.stopDisabled, false, "guest can click Stop warming");

            // Guest clicks Stop warming and stops active warming.
            await tap(guestPage, '[data-part="idle-warm-stop"]');
            await until(
                async () =>
                    (await inPage<string | null>(
                        guestPage,
                        `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm?.state ?? null)`,
                    )) === "stopped",
                "guest stopped active warming",
            );

            // Re-arm warming for the viewer check.
            await say(app, sessionId, "warm for viewer test");
            await until(
                async () =>
                    (await inPage<string | null>(
                        page,
                        `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm?.state ?? null)`,
                    )) === "warming",
                "owner session warming again",
                15_000,
            );

            // Viewer opens the session: read-only status, no Stop/Off write controls.
            const viewerPage = await viewerBrowsers.open(1);

            await viewerPage.setViewport(VIEWPORTS.mobile);
            await viewerPage.navigate(`${base}/login?token=${encodeURIComponent(viewer.token)}`);
            await until(
                async () =>
                    (await inPage<boolean>(
                        viewerPage,
                        `return JSON.stringify((await import("/store.js")).store.state.me?.id === ${JSON.stringify(viewer.user.id)})`,
                    )) === true,
                "viewer signed in",
                20_000,
            );
            await openSessionInPage(viewerPage, sessionId);

            // Status line cache popover hides Stop warming for viewers.
            assert.ok(await viewerPage.waitFor({ selector: '[data-part="status-cache"]' }));
            await tap(viewerPage, '[data-part="status-cache"]');
            assert.ok(await viewerPage.waitFor({ selector: ".cache-menu" }));

            const viewerPopStop = await inPage<boolean>(
                viewerPage,
                `return JSON.stringify(document.querySelector('[data-part="status-cache-stop"]') !== null)`,
            );

            assert.equal(viewerPopStop, false, "viewer has no Stop button in cache popover");

            // Opening Settings… shows read-only status with no Stop or Off write controls.
            await tap(viewerPage, '[data-part="status-cache-settings"]');
            assert.ok(await viewerPage.waitFor({ selector: '[data-part="idle-warm-sheet"]' }));
            await assertNoHorizontalOverflow(viewerPage, "Viewer idle-warm sheet mobile");

            const viewerSheet = await inPage<{
                hasReadonly: boolean;
                hasStop: boolean;
                hasOff: boolean;
                hasControls: boolean;
            }>(
                viewerPage,
                `
                    const sheet = document.querySelector('[data-part="idle-warm-sheet"]');

                    return JSON.stringify({
                        hasReadonly: sheet.querySelector('[data-part="idle-warm-readonly"]') !== null,
                        hasStop: sheet.querySelector('[data-part="idle-warm-stop"]') !== null,
                        hasOff: sheet.querySelector('[data-warm-mode="off"]') !== null,
                        hasControls: sheet.querySelector('[data-part="idle-warm-controls"]') !== null,
                    });
                `,
            );

            assert.equal(viewerSheet.hasReadonly, true, "viewer sees read-only status");
            assert.equal(viewerSheet.hasStop, false, "viewer has no Stop button");
            assert.equal(viewerSheet.hasOff, false, "viewer has no Off button");
            assert.equal(viewerSheet.hasControls, false, "viewer has no mode controls");

            // Clean up active warming.
            await page.evaluate(
                `await (await import("/store.js")).api("c/${sessionId}/cache-warm/stop", {})`,
            );
        } finally {
            await guestBrowsers.closeAll({ final: true });
            await viewerBrowsers.closeAll({ final: true });
            app.config.removeUser(guest.user.id);
            app.config.removeUser(viewer.user.id);
        }
    },
);

test(
    "Linked team worker: view.idleWarm is null, Keep cache warm is hidden in menu/launcher, and direct sheet shows no controls",
    real,
    async () => {
        const lead = await newWarmSession();
        const worker = await newWarmSession();

        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(worker)];

            if (meta !== undefined) {
                meta.linkedFrom = { id: Number(lead) };
            }
        }, context);

        await page.setViewport(VIEWPORTS.desktop);
        await openSessionInPage(page, worker);

        const workerIdleWarm = await inPage<unknown>(
            page,
            `return JSON.stringify((await import("/store.js")).store.state.view.idleWarm)`,
        );

        assert.equal(workerIdleWarm, null, "linked worker view.idleWarm is null");

        // Session menu (Pi and context) hides Keep cache warm for linked workers.
        await openSheetInPage(page, { type: "menu", section: "context" });
        assert.ok(await page.waitFor({ selector: ".nav-menu" }));

        const menuHasWarm = await inPage<boolean>(
            page,
            `return JSON.stringify([...document.querySelectorAll(".nav-menu button")].some((el) => /Keep cache warm/.test(el.textContent ?? "")))`,
        );

        assert.equal(menuHasWarm, false, "linked worker hides Keep cache warm in Pi and context");
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    page,
                    `return JSON.stringify((await import("/store.js")).store.state.sheet === null && document.querySelector(".sheet") === null)`,
                )) === true,
            "context menu closed",
        );

        // Launcher (Mod+K) hides Keep cache warm for linked workers.
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
        assert.ok(await page.waitFor({ selector: '[data-part="launcher"]' }));
        await setInputValue(page, '[data-part="launcher"] input', ">Keep cache warm");
        await until(
            async () =>
                (await inPage<boolean>(
                    page,
                    `return JSON.stringify([...document.querySelectorAll('[data-part="launcher"] .launcher-item')].every((el) => !/Appearance/.test(el.textContent ?? "")))`,
                )) === true,
            "launcher filtered for Keep cache warm",
        );

        const launcherHasWarm = await inPage<boolean>(
            page,
            `return JSON.stringify([...document.querySelectorAll('[data-part="launcher"] .launcher-item')].some((el) => /Keep cache warm/.test(el.textContent ?? "")))`,
        );

        assert.equal(launcherHasWarm, false, "linked worker hides Keep cache warm in launcher");
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: false })`);
        await until(
            async () =>
                (await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('[data-part="launcher"]') === null)`,
                )) === true,
            "launcher closed",
        );

        // Opening IdleWarmSheet directly for a linked worker shows no write controls.
        await openSheetInPage(page, { type: "idle-warm", id: worker });
        assert.ok(await page.waitFor({ selector: '[data-part="idle-warm-sheet"]' }));

        const directSheet = await inPage<{
            hasControls: boolean;
            hasStop: boolean;
            hasUnavailable: boolean;
        }>(
            page,
            `
                const sheet = document.querySelector('[data-part="idle-warm-sheet"]');

                return JSON.stringify({
                    hasControls: sheet.querySelector('[data-part="idle-warm-controls"]') !== null,
                    hasStop: sheet.querySelector('[data-part="idle-warm-stop"]') !== null,
                    hasUnavailable: sheet.querySelector('[data-part="idle-warm-unavailable"]') !== null,
                });
            `,
        );

        assert.equal(
            directSheet.hasControls,
            false,
            "linked worker sheet shows no idle-warm-controls",
        );
        assert.equal(directSheet.hasStop, false, "linked worker sheet shows no Stop button");
        assert.equal(
            directSheet.hasUnavailable,
            true,
            "linked worker sheet shows unavailable notice",
        );
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
    },
);
