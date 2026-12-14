import { cleanUp, newSession, openApp, owner, root, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let releaseHold: (() => void) | undefined;
const heldTurn = new Promise<void>((resolve) => {
    releaseHold = resolve;
});

const faux = fauxProvider({
    tokensPerSecond: 2000,
    models: [
        { id: "faux-1", name: "Faux Alpha", reasoning: true },
        { id: "faux-2", name: "Faux Beta", reasoning: true },
    ],
});

faux.setResponses([() => heldTurn.then(() => fauxAssistantMessage([fauxText("ok")]))]);

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let pipId: ConversationId;
let sessionId: ConversationId;

const inPage = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(faux, join(root, "pip-board-model-data"));
    const me = owner(app);

    await app.setDefaultModel(me, {
        provider: "faux",
        modelId: "faux-1",
        thinkingLevel: "off",
    });
    sessionId = await newSession(app);
    pipId = await app.pip.ensure(me);
    await app.commands.configure(pipId, me, {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
        pipPanel: true,
    });

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "pip-board-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        () =>
            inPage<boolean>(`
                const { store } = await import("/store.js");
                return JSON.stringify(store.state.me !== null);
            `),
        "signed in",
        15_000,
    );
    await page.evaluate(`(await import("/theme.js")).setPrefs({ pip: "board" })`);
    await page.navigate(`${base}/s/${Number(pipId)}`);
    await until(
        () =>
            inPage<boolean>(`
                const chip = document.querySelector(".pip-board-box .pip-board-model");
                return JSON.stringify(chip !== null && !chip.disabled);
            `),
        "cold PiP board model chip ready",
        15_000,
    );
});

after(async () => {
    releaseHold?.();
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "PiP board picks PiP model and thinking from board state, preserves session defaults, guards busy turns, and returns cleanly to floating",
    real,
    async () => {
        // Cold board open never loaded floating pipView; the chip uses board state.view.
        assert.deepEqual(
            await inPage(`
                const { store } = await import("/store.js");
                return JSON.stringify({
                    pipOpen: store.state.pipOpen,
                    hasPipView: store.state.pipView.conversation !== null,
                    viewId: store.state.view.conversation?.id ?? null,
                    panels: document.querySelectorAll(".pip-panel").length,
                    chips: document.querySelectorAll(".model-chip").length,
                });
            `),
            { pipOpen: false, hasPipView: false, viewId: Number(pipId), panels: 0, chips: 1 },
        );

        await page.evaluate(`document.querySelector(".pip-board-model").click()`);
        await until(
            () => inPage<boolean>(`return JSON.stringify(!!document.querySelector(".model-menu"))`),
            "board model picker",
        );
        assert.deepEqual(
            await inPage(`
                return JSON.stringify({
                    locked: document.querySelector(".model-locked") !== null,
                    makeDefault: document.querySelector(".pop-menu-default") !== null,
                });
            `),
            { locked: false, makeDefault: false },
        );

        await page.evaluate(`
            [...document.querySelectorAll(".model-levels button")]
                .find((el) => el.textContent.trim() === "high")
                .click();
        `);
        await until(
            async () =>
                (await app.agentState(pipId))?.thinkingLevel === "high" &&
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".model-menu")?.getAttribute("aria-busy") === "false")`,
                )),
            "thinking level saved",
        );

        await page.evaluate(`
            [...document.querySelectorAll(".model-menu .pop-menu-row")]
                .find((el) => el.textContent.includes("Faux Beta"))
                .click();
        `);
        await until(
            () =>
                inPage<boolean>(`
                    const text = document.querySelector(".pip-board-model")?.textContent?.toLowerCase() ?? "";
                    return JSON.stringify(!document.querySelector(".model-menu") && text.includes("faux beta") && text.includes("high"));
                `),
            "board chip updated to Faux Beta + high",
        );

        const pipState = await app.agentState(pipId);
        const sessionState = await app.agentState(sessionId);
        const fresh = await app.commands.createSession(owner(app), { cwd: work });
        const freshState = await app.agentState(fresh.id);

        assert.equal(pipState?.model?.modelId, "faux-2");
        assert.equal(pipState?.thinkingLevel, "high");
        assert.equal(sessionState?.model?.modelId, "faux-1");
        assert.equal(sessionState?.thinkingLevel, "off");
        assert.equal(app.config.defaultModel?.modelId, "faux-1");
        assert.equal(app.config.lastModel?.modelId, "faux-1");
        assert.equal(freshState?.model?.modelId, "faux-1");
        assert.equal(freshState?.thinkingLevel, "off");

        await app.commands.submit(pipId, owner(app), { text: "hold", requestId: "busy-1" });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".pip-board-model")?.disabled === true)`,
                ),
            "board chip disabled while busy",
        );
        releaseHold?.();
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".pip-board-model")?.disabled === false)`,
                ),
            "board chip re-enabled after run",
        );

        await page.evaluate(`(await import("/theme.js")).setPrefs({ pip: "floating" })`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(!!document.querySelector(".pip-panel .pip-model") && !document.querySelector(".pip-board-model"))`,
                ),
            "switched back to floating panel",
        );
        assert.deepEqual(
            await inPage(`
                return JSON.stringify({
                    chips: document.querySelectorAll(".model-chip").length,
                    hasBeta: (document.querySelector(".pip-panel .pip-model")?.textContent ?? "").includes("Faux Beta"),
                });
            `),
            { chips: 1, hasBeta: true },
        );
    },
);
