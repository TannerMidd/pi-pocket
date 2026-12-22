// Per-model auto-compaction thresholds: bounds, runtime floor clamping, HTTP validation,
// non-looping 40k compaction under default 20k retention, model isolation, persistence, and PiP isolation.
import { type App, cleanUp, context, openApp, owner, root, say, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { AgentDoc, DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import {
    compactionReader,
    maxAutoCompactThreshold,
    minAutoCompactThreshold,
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

const closeApp = async () => {
    await app?.close();
    app = undefined;
};

const sessionOn = async (current: App, modelId: string) => {
    const who = owner(current);
    const { id } = await current.commands.createSession(who, { cwd: work });

    await current.commands.configure(id, who, {
        model: { provider: "faux", modelId },
        thinkingLevel: "off",
    });

    return id;
};

const compactionsOf = async (current: App, id: Awaited<ReturnType<typeof sessionOn>>) =>
    (await current.transcripts.allEntries(id, true)).filter((e) => e.kind === "compaction").length;

test("bounds, compactionReader floor clamp/precedence/cache, and ConfigStore defensive read/delete", () => {
    const a = { provider: "faux", id: "a", contextWindow: 200_000, maxTokens: 128_000 };
    const b = { provider: "faux", id: "b", contextWindow: 200_000, maxTokens: 128_000 };
    const models = [a, b];
    const defaults = SettingsManager.inMemory({});

    assert.equal(minAutoCompactThreshold(defaults, a), 40_000);
    assert.equal(maxAutoCompactThreshold(defaults, a), 200_000 - summaryReserve(a));

    const custom = SettingsManager.inMemory({
        compaction: {
            reserveTokens: 50_000,
            keepRecentTokens: 15_000,
            modelOverrides: { "faux/a": { keepRecentTokens: 10_000 } },
        },
    });

    assert.equal(minAutoCompactThreshold(custom, a), 30_000);
    assert.equal(minAutoCompactThreshold(custom, b), 35_000);
    assert.equal(maxAutoCompactThreshold(custom, a), 150_000);

    const broken = SettingsManager.inMemory({
        compaction: {
            reserveTokens: -1 as number,
            keepRecentTokens: -5 as number,
            modelOverrides: { "faux/a": { keepRecentTokens: -2 as number } },
        },
    });

    assert.equal(minAutoCompactThreshold(broken, a), 40_000);
    assert.equal(
        maxAutoCompactThreshold(broken, a),
        200_000 - DEFAULT_COMPACTION_POLICY.reserveTokens,
    );

    let thresholds: Record<string, number> = {};
    const read = compactionReader(
        defaults,
        () => {},
        () => models,
        () => thresholds,
    );
    const first = read();

    assert.equal(read(), first);

    // Threshold below keepRecentTokens + 20k is clamped at runtime to 40k (reserve 160k).
    thresholds = { "faux/a": 10_000 };
    const clamped = read();

    assert.notEqual(clamped, first);
    assert.equal(read(), clamped);
    assert.deepEqual(clamped.modelOverrides, {
        "faux/a": { reserveTokens: 160_000, backgroundTokens: 0 },
        "faux/b": { reserveTokens: 32_768 },
    });

    // Safety reserve wins when threshold exceeds maxAutoCompactThreshold.
    thresholds = { "faux/a": 190_000 };
    assert.deepEqual(read().modelOverrides?.["faux/a"], { reserveTokens: 32_768 });

    // Pi general reserveTokens & keepRecentTokens stay respected.
    const readGeneral = compactionReader(
        SettingsManager.inMemory({
            compaction: { reserveTokens: 20_000, keepRecentTokens: 30_000 },
        }),
        () => {},
        () => models,
        () => ({ "faux/a": 40_000 }),
    );

    assert.deepEqual(readGeneral().modelOverrides, {
        "faux/a": { reserveTokens: 150_000, backgroundTokens: 0 },
    });

    const dir = join(root, "config-defensive");
    const store = new ConfigStore(dir);

    store.setModelAutoCompactAt("faux/a", 40_000);
    const raw = JSON.parse(readFileSync(store.file, "utf8")) as Record<string, unknown>;

    raw.modelAutoCompactAt = { "faux/a": 40_000, bad: 50_000, "faux/neg": -1, "faux/str": "40k" };
    writeFileSync(store.file, `${JSON.stringify(raw, null, "\t")}\n`);

    const reopened = new ConfigStore(dir);

    assert.deepEqual(reopened.modelAutoCompactAt, { "faux/a": 40_000 });
    reopened.setModelAutoCompactAt("faux/a", undefined);
    assert.deepEqual(reopened.modelAutoCompactAt, {});
    assert.equal("modelAutoCompactAt" in JSON.parse(readFileSync(reopened.file, "utf8")), false);
});

test("HTTP validation, non-looping 40k compaction under default 20k retention, isolation, and persistence", async () => {
    await closeApp();

    const dataDir = join(root, "session-threshold-data");
    const summaryMaxTokens: number[] = [];
    const promptSizes: number[] = [];

    const makeProvider = () => {
        const faux = fauxProvider({
            tokensPerSecond: 100_000,
            models: [
                { id: "model-a", contextWindow: 200_000, maxTokens: 128_000 },
                { id: "model-b", contextWindow: 200_000, maxTokens: 128_000 },
            ],
        });

        faux.setResponses(
            Array.from({ length: 120 }, () => (req, options) => {
                if (JSON.stringify(req.messages[0]).includes("context summarization assistant")) {
                    summaryMaxTokens.push(options?.maxTokens ?? 0);

                    return fauxAssistantMessage([fauxText("## Goal\nShort summary.")]);
                }

                promptSizes.push(JSON.stringify(req.messages).length);

                return fauxAssistantMessage([fauxText("ok")]);
            }),
        );

        return faux;
    };

    app = await openApp(makeProvider() as never, dataDir);
    await app.setExtensionEnabled(owner(app), "tool-search.ts", true);
    const me = owner(app);
    const { token: guestToken } = app.config.addUser("Guest", "guest");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const { port } = server.address() as { port: number };

        const post = async (token: string, body: unknown) => {
            const res = await fetch(`http://127.0.0.1:${port}/api/model-auto-compact`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });

            return { status: res.status, json: (await res.json()) as Record<string, unknown> };
        };

        assert.equal(
            (await post(guestToken, { model: "faux/model-a", tokens: 40_000 })).status,
            403,
        );

        for (const bad of [10_000, 20_000, 39_999, 167_233]) {
            assert.equal(
                (await post(app.config.ownerToken, { model: "faux/model-a", tokens: bad })).status,
                400,
            );
        }

        const ok = await post(app.config.ownerToken, { model: "faux/model-a", tokens: 40_000 });

        assert.equal(ok.status, 200);
        assert.deepEqual(ok.json, { modelAutoCompactAt: { "faux/model-a": 40_000 } });
        assert.equal(
            (await post(app.config.ownerToken, { model: "gone/old", tokens: null })).status,
            200,
        );
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const idA = await sessionOn(app, "model-a");

    assert.equal(app.models.getModel("faux", "model-a")?.contextWindow, 200_000);
    assert.equal(
        (await app.hello(me)).models.find((m) => m.id === "model-a")?.contextWindow,
        200_000,
    );

    // Default keepRecentTokens = 20_000: crossing 40k compacts once, shrinks context, and does not loop.
    for (let i = 0; i < 12 && (await compactionsOf(app, idA)) === 0; i++) {
        await say(app, idA, `alpha-${i} `.repeat(2_000));
    }

    assert.equal(await compactionsOf(app, idA), 1);

    const peakPrompt = Math.max(...promptSizes);

    promptSizes.length = 0;
    await say(app, idA, "normal follow-up turn after compaction");
    await new Promise((resolve) => setTimeout(resolve, 250));

    assert.equal(await compactionsOf(app, idA), 1, "subsequent turn must not loop compaction");
    assert.ok(promptSizes[0]! < peakPrompt * 0.75);
    assert.ok(summaryMaxTokens.length === 1 && summaryMaxTokens[0]! <= 26_214);

    // Model isolation: model-b does not auto-compact past 40k.
    const idB = await sessionOn(app, "model-b");

    for (let i = 0; i < 10; i++) {
        await say(app, idB, `beta-${i} `.repeat(2_000));
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(await compactionsOf(app, idB), 0);

    // Persistence across reopen and clearing restores defaults.
    await closeApp();
    app = await openApp(makeProvider() as never, dataDir);
    assert.deepEqual(app.config.modelAutoCompactAt, { "faux/model-a": 40_000 });

    await app.setModelAutoCompactAt(owner(app), "faux/model-a", null);
    assert.deepEqual(app.config.modelAutoCompactAt, {});

    const idCleared = await sessionOn(app, "model-a");

    for (let i = 0; i < 10; i++) {
        await say(app, idCleared, `cleared-${i} `.repeat(2_000));
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(await compactionsOf(app, idCleared), 0);
});

test("with tool search off by default, 40k auto-compaction still compacts once, shrinks, and does not loop", async () => {
    await closeApp();

    const dataDir = join(root, "session-threshold-default");
    const summaryMaxTokens: number[] = [];
    const promptSizes: number[] = [];
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "model-a", contextWindow: 200_000, maxTokens: 128_000 }],
    });

    faux.setResponses(
        Array.from({ length: 120 }, () => (req, options) => {
            if (JSON.stringify(req.messages[0]).includes("context summarization assistant")) {
                summaryMaxTokens.push(options?.maxTokens ?? 0);

                return fauxAssistantMessage([fauxText("## Goal\nShort summary.")]);
            }

            promptSizes.push(JSON.stringify(req.messages).length);

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    app = await openApp(faux as never, dataDir);

    try {
        assert.equal(
            app.loader.list().find((each) => each.file === "tool-search.ts")!.enabled,
            false,
            "tool search is off by default",
        );
        await app.setModelAutoCompactAt(owner(app), "faux/model-a", 40_000);
        const id = await sessionOn(app, "model-a");

        for (let i = 0; i < 12 && (await compactionsOf(app, id)) === 0; i++) {
            await say(app, id, `default-${i} `.repeat(2_000));
        }

        assert.equal(await compactionsOf(app, id), 1);

        const peakPrompt = Math.max(...promptSizes);

        promptSizes.length = 0;
        await say(app, id, "normal follow-up turn after compaction");
        await new Promise((resolve) => setTimeout(resolve, 250));

        assert.equal(await compactionsOf(app, id), 1, "subsequent turn must not loop compaction");
        assert.ok(promptSizes[0]! < peakPrompt, "compaction shrinks the default prompt");
        assert.ok(summaryMaxTokens.length === 1 && summaryMaxTokens[0]! <= 26_214);
    } finally {
        await closeApp();
    }
});

test("PiP stays isolated from ordinary-session thresholds and keeps pipCompactAt independent", async () => {
    await closeApp();

    let pipSummaries = 0;
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "model-a", contextWindow: 200_000, maxTokens: 32_768 }],
    });

    faux.setResponses(
        Array.from({ length: 60 }, () => (req) => {
            if (
                JSON.stringify(req.messages[0]).includes(
                    JSON.stringify(SUMMARY_SYSTEM).slice(1, -1),
                )
            ) {
                pipSummaries++;

                return fauxAssistantMessage([fauxText("## Owner's preferences\n- Brief.")]);
            }

            return fauxAssistantMessage([fauxText("Noted.")]);
        }),
    );

    app = await openApp(faux as never, join(root, "pip-isolation-data"));
    const me = owner(app);
    const pipId = await app.pip.ensure(me);

    await app.commands.configure(pipId, me, {
        model: { provider: "faux", modelId: "model-a" },
        thinkingLevel: "off",
    });
    await app.setPipCompactAt(me, 0);
    await app.setModelAutoCompactAt(me, "faux/model-a", 40_000);
    assert.deepEqual((await app.harness.snapshot(AgentDoc, pipId, context))?.compaction, {
        modelOverrides: {
            "faux/model-a": {
                reserveTokens: 32_768,
                backgroundTokens: DEFAULT_COMPACTION_POLICY.backgroundTokens,
            },
        },
    });

    for (let i = 0; i < 10; i++) {
        await say(app, pipId, `pip-${i} `.repeat(2_000));
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(await compactionsOf(app, pipId), 0);

    app.config.pipCompactAt = 1_000;
    await say(app, pipId, "Trigger PiP's own idle compaction.");
    await until(async () => (await compactionsOf(app!, pipId)) === 1, "PiP own compaction", 15_000);
    assert.ok(pipSummaries >= 1);

    await app.setModelAutoCompactAt(me, "faux/model-a", null);
    assert.equal((await app.harness.snapshot(AgentDoc, pipId, context))?.compaction, undefined);
});
