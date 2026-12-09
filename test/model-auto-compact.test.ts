// Per-model ordinary-session auto-compaction thresholds: unit tests for compaction policy, config storage, and web
// helpers, plus integration tests for ordinary-session early compaction, true contextWindow preservation, summary
// maxTokens capping, model isolation, persistence, manual/overflow compaction, HTTP validation/auth, and PiP isolation.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    openApp,
    owner,
    root,
    say,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { AgentDoc, DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import {
    compactionReader,
    maxAutoCompactThreshold,
    MIN_AUTO_COMPACT_TOKENS,
    normalCompactionReserve,
    summaryReserve,
} from "../src/server/compaction.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";
import { SUMMARY_SYSTEM } from "../src/server/pip-compact.ts";

let app: App | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

const model = (id: string, contextWindow: number, maxTokens: number, provider = "faux") => ({
    provider,
    id,
    contextWindow,
    maxTokens,
});

async function closeApp(): Promise<void> {
    if (app !== undefined) {
        await app.close();
        app = undefined;
    }
}

test("normalCompactionReserve and maxAutoCompactThreshold respect Pi settings and invalid values safely", () => {
    const big = model("opus", 1_000_000, 128_000, "anthropic");
    const zero = model("zero", 0, 16_384, "anthropic");

    // Default Pi settings: uses summaryReserve(model).
    const empty = SettingsManager.inMemory({});

    assert.equal(normalCompactionReserve(empty, big), summaryReserve(big));
    assert.equal(maxAutoCompactThreshold(empty, big), 1_000_000 - summaryReserve(big));
    assert.equal(maxAutoCompactThreshold(empty, zero), 0);

    // General Pi reserveTokens wins over summaryReserve.
    const general = SettingsManager.inMemory({ compaction: { reserveTokens: 50_000 } });

    assert.equal(normalCompactionReserve(general, big), 50_000);
    assert.equal(maxAutoCompactThreshold(general, big), 950_000);

    // Per-model Pi override wins over general reserveTokens.
    const perModel = SettingsManager.inMemory({
        compaction: {
            reserveTokens: 50_000,
            modelOverrides: { "anthropic/opus": { reserveTokens: 80_000 } },
        },
    });

    assert.equal(normalCompactionReserve(perModel, big), 80_000);
    assert.equal(maxAutoCompactThreshold(perModel, big), 920_000);

    // Invalid Pi settings fall back safely without throwing.
    const broken = SettingsManager.inMemory({
        compaction: {
            reserveTokens: -5 as number,
            modelOverrides: { "anthropic/opus": { reserveTokens: -1 as number } },
        },
    });

    assert.equal(normalCompactionReserve(broken, big), DEFAULT_COMPACTION_POLICY.reserveTokens);
});

test("compactionReader applies thresholds, preserves safety reserve, keeps Pi settings precedence, and invalidates cache", () => {
    const settings = SettingsManager.inMemory({
        compaction: {
            modelOverrides: {
                "faux/model-a": { keepRecentTokens: 9_000 },
            },
        },
    });
    const list = [model("model-a", 200_000, 128_000), model("model-b", 200_000, 128_000)];
    let thresholds: Record<string, number> = {};
    const read = compactionReader(
        settings,
        () => {},
        () => list,
        () => thresholds,
    );

    const initial = read();

    assert.equal(read(), initial, "unchanged inputs reuse cached result");
    assert.deepEqual(initial.modelOverrides, {
        "faux/model-a": { reserveTokens: 32_768, keepRecentTokens: 9_000 },
        "faux/model-b": { reserveTokens: 32_768 },
    });

    // Setting a lower threshold raises reserveTokens and sets backgroundTokens: 0 while preserving keepRecentTokens.
    thresholds = { "faux/model-a": 40_000 };
    const withThreshold = read();

    assert.notEqual(withThreshold, initial, "changing thresholds invalidates cache immediately");
    assert.equal(read(), withThreshold, "stable thresholds reuse cached result");
    assert.deepEqual(withThreshold.modelOverrides, {
        "faux/model-a": {
            reserveTokens: 160_000,
            keepRecentTokens: 9_000,
            backgroundTokens: 0,
        },
        "faux/model-b": { reserveTokens: 32_768 },
    });
    assert.equal("enabled" in (withThreshold.modelOverrides?.["faux/model-a"] ?? {}), false);

    // Safety reserve ALWAYS wins when threshold >= contextWindow - normalReserve (e.g. if a model window later shrank).
    thresholds = { "faux/model-a": 190_000 };
    const tooHigh = read();

    assert.deepEqual(tooHigh.modelOverrides?.["faux/model-a"], {
        reserveTokens: 32_768,
        keepRecentTokens: 9_000,
    });

    // Clearing threshold restores normal defaults immediately.
    thresholds = {};
    assert.deepEqual(read().modelOverrides, {
        "faux/model-a": { reserveTokens: 32_768, keepRecentTokens: 9_000 },
        "faux/model-b": { reserveTokens: 32_768 },
    });

    // When Pi sets general reserveTokens, non-thresholded models do not get summaryReserve overrides, while a
    // thresholded model still gets its threshold override.
    const generalSettings = SettingsManager.inMemory({ compaction: { reserveTokens: 20_000 } });
    let generalThresholds: Record<string, number> = { "faux/model-a": 50_000 };
    const readGeneral = compactionReader(
        generalSettings,
        () => {},
        () => list,
        () => generalThresholds,
    );

    assert.deepEqual(readGeneral().modelOverrides, {
        "faux/model-a": { reserveTokens: 150_000, backgroundTokens: 0 },
    });
    generalThresholds = {};
    assert.equal(readGeneral().modelOverrides, undefined);
});

test("ConfigStore validates modelAutoCompactAt defensively and deletes empty map", () => {
    const dir = join(root, "config-validation");
    const store = new ConfigStore(dir);

    assert.deepEqual(store.modelAutoCompactAt, {});
    store.setModelAutoCompactAt("faux/model-a", 40_000);
    assert.deepEqual(store.modelAutoCompactAt, { "faux/model-a": 40_000 });

    // Hand-edited invalid keys/values are ignored on read.
    const raw = JSON.parse(readFileSync(store.file, "utf8")) as Record<string, unknown>;

    raw.modelAutoCompactAt = {
        "faux/model-a": 40_000,
        badkey: 50_000,
        "/leading": 50_000,
        "trailing/": 50_000,
        constructor: 50_000,
        prototype: 50_000,
        "faux/neg": -10,
        "faux/float": 12.5,
        "faux/str": "400k",
    };
    writeFileSync(store.file, `${JSON.stringify(raw, null, "\t")}\n`);

    const reopened = new ConfigStore(dir);

    assert.deepEqual(reopened.modelAutoCompactAt, { "faux/model-a": 40_000 });

    reopened.setModelAutoCompactAt("faux/model-a", undefined);
    assert.deepEqual(reopened.modelAutoCompactAt, {});
    const saved = JSON.parse(readFileSync(reopened.file, "utf8")) as Record<string, unknown>;

    assert.equal("modelAutoCompactAt" in saved, false);
});

test("web/auto-compact.js parses, formats, and looks up thresholds cleanly", async () => {
    const {
        formatTokenThreshold,
        MIN_AUTO_COMPACT_TOKENS: webMin,
        parseTokenThreshold,
        thresholdOf,
    } = (await import(new URL("../web/auto-compact.js", import.meta.url).href)) as {
        MIN_AUTO_COMPACT_TOKENS: number;
        parseTokenThreshold: (text: unknown) => number | null;
        formatTokenThreshold: (tokens: number) => string;
        thresholdOf: (
            server: { modelAutoCompactAt?: Record<string, number> } | undefined,
            model: { provider?: string; id?: string; modelId?: string } | undefined,
        ) => number | undefined;
    };

    assert.equal(webMin, MIN_AUTO_COMPACT_TOKENS);
    assert.equal(parseTokenThreshold(""), null);
    assert.equal(parseTokenThreshold("   "), null);
    assert.equal(parseTokenThreshold(null), null);
    assert.equal(parseTokenThreshold("400k"), 400_000);
    assert.equal(parseTokenThreshold("400K"), 400_000);
    assert.equal(parseTokenThreshold("400,000"), 400_000);
    assert.equal(parseTokenThreshold("400000"), 400_000);
    assert.equal(parseTokenThreshold("400_000"), 400_000);
    assert.equal(parseTokenThreshold("0.4m"), 400_000);
    assert.equal(parseTokenThreshold("1.5M"), 1_500_000);
    assert.equal(parseTokenThreshold("45.5k"), 45_500);
    assert.ok(Number.isNaN(parseTokenThreshold("0")));
    assert.ok(Number.isNaN(parseTokenThreshold("-400k")));
    assert.ok(Number.isNaN(parseTokenThreshold("abc")));
    assert.ok(Number.isNaN(parseTokenThreshold("400x")));
    assert.ok(Number.isNaN(parseTokenThreshold("1.2.3m")));

    assert.equal(formatTokenThreshold(400_000), "400k");
    assert.equal(formatTokenThreshold(1_500_000), "1.5M");
    assert.equal(formatTokenThreshold(1_000_000), "1M");
    assert.equal(formatTokenThreshold(45_000), "45k");
    assert.equal(formatTokenThreshold(45_500), "45,500");

    const server = { modelAutoCompactAt: { "anthropic/opus": 400_000 } };

    assert.equal(thresholdOf(server, { provider: "anthropic", id: "opus" }), 400_000);
    assert.equal(thresholdOf(server, { provider: "anthropic", modelId: "opus" }), 400_000);
    assert.equal(thresholdOf(server, { provider: "anthropic", id: "sonnet" }), undefined);
    assert.equal(thresholdOf(server, { provider: "", id: "toString" }), undefined);
});

test("ordinary session auto-compacts at per-model threshold, keeps true contextWindow, caps summary maxTokens, isolates other models, and persists", async () => {
    await closeApp();

    const dataDir = join(root, "session-threshold-data");
    const summaryMaxTokens: number[] = [];
    let forceOverflowOnce = false;

    const makeProvider = () => {
        const faux = fauxProvider({
            tokensPerSecond: 100_000,
            models: [
                { id: "model-a", contextWindow: 200_000, maxTokens: 128_000 },
                { id: "model-b", contextWindow: 200_000, maxTokens: 128_000 },
                { id: "tiny", contextWindow: 20_000, maxTokens: 4_096 },
            ],
        });

        faux.setResponses(
            Array.from({ length: 200 }, () => (requestContext, options) => {
                const system = JSON.stringify(
                    requestContext.messages.filter((each) => each.role === "system"),
                );

                if (system.includes("context summarization assistant")) {
                    summaryMaxTokens.push(options?.maxTokens ?? 0);

                    return fauxAssistantMessage([fauxText("## Goal\nCompacted summary for test.")]);
                }

                if (forceOverflowOnce) {
                    forceOverflowOnce = false;

                    return fauxAssistantMessage([], {
                        stopReason: "error",
                        errorMessage: "prompt is too long: maximum context length exceeded",
                    }) as AssistantMessage;
                }

                return fauxAssistantMessage([
                    fauxText(`ok: ${lastText(requestContext as never).text.length}`),
                ]);
            }),
        );

        return faux;
    };

    app = await openApp(makeProvider() as never, dataDir);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });
    const me = owner(app);

    // Set 40k threshold on model-a only (true contextWindow is 200k).
    const updated = await app.setModelAutoCompactAt(me, "faux/model-a", 40_000);

    assert.deepEqual(updated, { "faux/model-a": 40_000 });

    const createSessionOn = async (currentApp: App, modelId: string) => {
        const currentOwner = owner(currentApp);
        const { id } = await currentApp.commands.createSession(currentOwner, { cwd: work });

        await currentApp.commands.configure(id, currentOwner, {
            model: { provider: "faux", modelId },
            thinkingLevel: "off",
        });

        return id;
    };

    const idA = await createSessionOn(app, "model-a");

    const tab = fakeTab(idA, me);

    await app.attach(tab.client);

    try {
        // True context capacity is preserved everywhere.
        assert.equal(app.models.getModel("faux", "model-a")?.contextWindow, 200_000);
        const hello = await app.hello(me);

        assert.equal(hello.models.find((each) => each.id === "model-a")?.contextWindow, 200_000);
        assert.deepEqual(hello.server.modelAutoCompactAt, { "faux/model-a": 40_000 });
        assert.equal(
            (tab.field("agent") as { contextWindow?: number } | undefined)?.contextWindow,
            200_000,
        );

        // Push context past 40k tokens (well below normal 134k background / 167k blocking thresholds).
        for (let turn = 0; turn < 6; turn++) {
            await say(app, idA, `alpha-${turn} `.repeat(4_000));
        }

        await until(
            async () =>
                (await app!.transcripts.allEntries(idA, true)).some(
                    (entry) => entry.kind === "compaction",
                ),
            "model-a auto-compaction at 40k threshold",
            15_000,
        );
        assert.ok(summaryMaxTokens.length >= 1, "summary call was made");
        // Normal summary budget is floor(0.8 * 32_768) = 26_214, NOT inflated to model.maxTokens (128_000).
        const expectedCap = Math.floor(0.8 * summaryReserve(model("model-a", 200_000, 128_000)));

        assert.ok(
            summaryMaxTokens.every((tokens) => tokens <= expectedCap),
            `expected summary maxTokens <= ${expectedCap}, got ${summaryMaxTokens.join(", ")}`,
        );

        // Model isolation: model-b (no threshold) does NOT auto-compact at 40k.
        const idB = await createSessionOn(app, "model-b");

        for (let turn = 0; turn < 6; turn++) {
            await say(app, idB, `beta-${turn} `.repeat(4_000));
        }

        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(
            (await app.transcripts.allEntries(idB, true)).some(
                (entry) => entry.kind === "compaction",
            ),
            false,
            "model-b without threshold must not auto-compact at 40k",
        );

        // Switching session B back to model-a applies model-a's 40k threshold on the next turn.
        await app.commands.configure(idB, me, {
            model: { provider: "faux", modelId: "model-a" },
            thinkingLevel: "off",
        });
        await say(app, idB, "now on model-a");
        await until(
            async () =>
                (await app!.transcripts.allEntries(idB, true)).some(
                    (entry) => entry.kind === "compaction",
                ),
            "session switched to model-a to auto-compact",
            15_000,
        );

        // Manual compaction (/compact) still works normally.
        const beforeManual = (await app.transcripts.allEntries(idA, true)).filter(
            (entry) => entry.kind === "compaction",
        ).length;

        await say(app, idA, "extra context before manual compact ".repeat(80));
        await app.commands.compact(idA, me, "keep test details");
        await until(
            async () =>
                (await app!.transcripts.allEntries(idA, true)).filter(
                    (entry) => entry.kind === "compaction",
                ).length ===
                beforeManual + 1,
            "manual compaction to complete",
            15_000,
        );

        // Overflow safety compaction still works normally.
        const beforeOverflow = (await app.transcripts.allEntries(idA, true)).filter(
            (entry) => entry.kind === "compaction",
        ).length;

        await say(app, idA, "context before overflow ".repeat(80));
        forceOverflowOnce = true;
        await say(app, idA, "trigger provider overflow");
        await until(
            async () =>
                (await app!.transcripts.allEntries(idA, true)).filter(
                    (entry) => entry.kind === "compaction",
                ).length ===
                beforeOverflow + 1,
            "overflow compaction to complete",
            15_000,
        );
    } finally {
        app.detach(tab.client);
    }

    // Persistence across restart on the same dataDir.
    await closeApp();
    app = await openApp(makeProvider() as never, dataDir);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });
    const meAfterRestart = owner(app);

    assert.deepEqual(app.config.modelAutoCompactAt, { "faux/model-a": 40_000 });
    assert.deepEqual((await app.hello(meAfterRestart)).server.modelAutoCompactAt, {
        "faux/model-a": 40_000,
    });

    // Clearing threshold restores normal behavior: a fresh model-a session does NOT auto-compact at 40k.
    const cleared = await app.setModelAutoCompactAt(meAfterRestart, "faux/model-a", null);

    assert.deepEqual(cleared, {});
    const idCleared = await createSessionOn(app, "model-a");

    for (let turn = 0; turn < 6; turn++) {
        await say(app, idCleared, `cleared-${turn} `.repeat(4_000));
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
        (await app.transcripts.allEntries(idCleared, true)).some(
            (entry) => entry.kind === "compaction",
        ),
        false,
        "cleared threshold restores normal compaction behavior",
    );
});

test("POST /api/model-auto-compact validates owner auth, model, and range, and clears unknown models", async () => {
    await closeApp();

    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [
            { id: "big", contextWindow: 200_000, maxTokens: 32_768 },
            { id: "tiny", contextWindow: 20_000, maxTokens: 8_192 },
            { id: "zero", contextWindow: 0, maxTokens: 8_192 },
        ],
    });

    faux.setResponses([() => fauxAssistantMessage([fauxText("ok")])]);
    app = await openApp(faux as never, join(root, "api-validation-data"));
    const me = owner(app);
    const { token: guestToken } = app.config.addUser("Guest", "guest");
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;

        const post = async (token: string, body: unknown) => {
            const response = await fetch(`http://127.0.0.1:${port}/api/model-auto-compact`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });

            return {
                status: response.status,
                json: (await response.json()) as Record<string, unknown>,
            };
        };

        // Non-owner gets 403.
        const forbidden = await post(guestToken, { model: "faux/big", tokens: 50_000 });

        assert.equal(forbidden.status, 403);

        // Invalid model format / unknown model / zero context window / out-of-range tokens get 400.
        assert.equal(
            (await post(app.config.ownerToken, { model: "noslash", tokens: 50_000 })).status,
            400,
        );
        assert.equal(
            (await post(app.config.ownerToken, { model: "faux/missing", tokens: 50_000 })).status,
            400,
        );
        assert.equal(
            (await post(app.config.ownerToken, { model: "faux/zero", tokens: 50_000 })).status,
            400,
        );
        assert.equal(
            (
                await post(app.config.ownerToken, {
                    model: "faux/big",
                    tokens: MIN_AUTO_COMPACT_TOKENS - 1,
                })
            ).status,
            400,
        );
        assert.equal(
            (await post(app.config.ownerToken, { model: "faux/big", tokens: 40_000.5 })).status,
            400,
        );
        assert.equal(
            (await post(app.config.ownerToken, { model: "faux/big", tokens: "400k" })).status,
            400,
        );

        const tooHigh = await post(app.config.ownerToken, { model: "faux/big", tokens: 190_000 });

        assert.equal(tooHigh.status, 400);
        assert.match(String(tooHigh.json.error ?? ""), /200,000/);
        assert.match(String(tooHigh.json.error ?? ""), /167,232/);

        // Tiny window where max < MIN_AUTO_COMPACT_TOKENS gets 400.
        assert.equal(
            (await post(app.config.ownerToken, { model: "faux/tiny", tokens: 10_000 })).status,
            400,
        );

        // Valid save succeeds and returns updated map.
        const ok = await post(app.config.ownerToken, { model: "faux/big", tokens: 80_000 });

        assert.equal(ok.status, 200);
        assert.deepEqual(ok.json, { modelAutoCompactAt: { "faux/big": 80_000 } });

        // Clearing an unknown / signed-out model succeeds cleanly.
        app.config.setModelAutoCompactAt("gone/old-model", 60_000);
        const clearedGone = await post(app.config.ownerToken, {
            model: "gone/old-model",
            tokens: null,
        });

        assert.equal(clearedGone.status, 200);
        assert.deepEqual(clearedGone.json, { modelAutoCompactAt: { "faux/big": 80_000 } });
        assert.deepEqual((await app.hello(me)).server.modelAutoCompactAt, { "faux/big": 80_000 });
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("PiP stays isolated from ordinary-session per-model auto-compact thresholds and keeps pipCompactAt independent", async () => {
    await closeApp();

    const pipSummaries: number[] = [];
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "model-a", contextWindow: 200_000, maxTokens: 32_768 }],
    });

    faux.setResponses(
        Array.from({ length: 100 }, () => (requestContext) => {
            const system = JSON.stringify(
                requestContext.messages.filter((each) => each.role === "system"),
            );

            if (system.includes(JSON.stringify(SUMMARY_SYSTEM).slice(1, -1))) {
                pipSummaries.push(Date.now());

                return fauxAssistantMessage([fauxText("## Owner's preferences\n- Keep concise.")]);
            }

            if (system.includes("context summarization assistant")) {
                return fauxAssistantMessage([fauxText("## Goal\nSession summary.")]);
            }

            return fauxAssistantMessage([fauxText("Noted.")]);
        }),
    );

    app = await openApp(faux as never, join(root, "pip-isolation-data"));
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });
    const me = owner(app);
    const pipId = await app.pip.ensure(me);

    await app.commands.configure(pipId, me, {
        model: { provider: "faux", modelId: "model-a" },
        thinkingLevel: "off",
    });
    await app.setPipCompactAt(me, 0);

    // Set ordinary-session threshold 40k for model-a: PiP gets base compaction override via tuneAll.
    await app.setModelAutoCompactAt(me, "faux/model-a", 40_000);
    const pipAgent = await app.harness.snapshot(AgentDoc, pipId, context);

    assert.deepEqual(pipAgent?.compaction, {
        modelOverrides: {
            "faux/model-a": {
                reserveTokens: 32_768,
                backgroundTokens: DEFAULT_COMPACTION_POLICY.backgroundTokens,
            },
        },
    });

    // Push PiP past 40k tokens: with pipCompactAt = 0, PiP MUST NOT auto-compact at model-a's 40k threshold.
    for (let turn = 0; turn < 6; turn++) {
        await say(app, pipId, `pip-turn-${turn} `.repeat(4_000));
    }

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(
        (await app.transcripts.allEntries(pipId, true)).some(
            (entry) => entry.kind === "compaction",
        ),
        false,
        "PiP must not inherit ordinary-session per-model auto-compact threshold",
    );

    // pipCompactAt still works independently when turned on.
    app.config.pipCompactAt = 1_000;
    await say(app, pipId, "Trigger PiP's own idle compaction.");
    await until(
        async () =>
            (await app!.transcripts.allEntries(pipId, true)).some(
                (entry) => entry.kind === "compaction",
            ),
        "PiP's own pipCompactAt compaction",
        15_000,
    );
    assert.ok(pipSummaries.length >= 1, "PiP used its own summarizer");

    // Clearing all ordinary-session thresholds removes PiP's stored compaction override cleanly.
    await app.setModelAutoCompactAt(me, "faux/model-a", null);
    const pipAgentAfter = await app.harness.snapshot(AgentDoc, pipId, context);

    assert.equal(pipAgentAfter?.compaction, undefined);
});
