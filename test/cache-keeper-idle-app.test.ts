// App-level integration tests for idle prompt-cache warming: policy persistence, permissions,
// HTTP/room/hello wiring, spend accounting & atomic reservation, invalidation, and restart safety.
// All tests run on isolated temp directories and scripted local streams — no real provider requests.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    type Api,
    type AssistantMessage,
    createAssistantMessageEventStream,
    type Model,
    type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, ProviderDoc, UsageDoc } from "@earendil-works/pi-durable";
import { SessionsDoc, SubagentsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import type {
    GlobalIdleWarmStatus,
    SessionIdleWarmStatus,
} from "../src/server/idle-warm-policy.ts";

const WARM_USAGE = {
    input: 10,
    output: 1,
    cacheRead: 50_000,
    cacheWrite: 0,
    totalTokens: 50_011,
    cost: { input: 0, output: 0.001, cacheRead: 0.014, cacheWrite: 0, total: 0.015 },
};

const REAL_USAGE = {
    input: 100,
    output: 20,
    cacheRead: 50_000,
    cacheWrite: 10_000,
    totalTokens: 60_120,
    cost: { input: 0.0003, output: 0.0003, cacheRead: 0.015, cacheWrite: 0.0375, total: 0.0531 },
};

const WARM_MODEL = {
    id: "warm-idle",
    provider: "test",
    api: "anthropic-messages",
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    // 11-second TTL refreshes 10 seconds early (every ~1 second) so tests run fast.
    promptCache: { short: 11 },
} as Model<Api>;

let dirIndex = 0;
const nextDir = (label: string) => join(root, `idle-app-${label}-${dirIndex++}`);

after(cleanUp);

async function sessionIdOf(app: App, id: ConversationId): Promise<string> {
    await until(
        async () => (await app.harness.snapshot(ProviderDoc, id, context))?.sessionId !== undefined,
        "provider session id",
    );

    return (await app.harness.snapshot(ProviderDoc, id, context))!.sessionId!;
}

type WarmResponder = (input: {
    sessionId: string;
    callIndex: number;
    options?: SimpleStreamOptions;
    resolve: (message: AssistantMessage) => void;
    fail: (error: Error) => void;
}) => void;

function createWarmHarness(
    app: App,
    options: {
        realStopReason?: "stop" | "toolUse";
        onWarm?: WarmResponder;
    } = {},
) {
    const calls: { sessionId: string; isWarm: boolean }[] = [];
    const warmResponders: ((message: AssistantMessage) => void)[] = [];
    const models = {
        streamSimple(_model: Model<Api>, _context: unknown, streamOptions?: SimpleStreamOptions) {
            const stream = createAssistantMessageEventStream();
            const isWarm = streamOptions?.maxTokens === 1;
            const sessionId = streamOptions?.sessionId ?? "";
            const callIndex = calls.length;

            calls.push({ sessionId, isWarm });

            queueMicrotask(async () => {
                await streamOptions?.onPayload?.(
                    {
                        model: WARM_MODEL.id,
                        session: sessionId,
                        max_tokens: streamOptions.maxTokens,
                    },
                    WARM_MODEL,
                );

                if (isWarm) {
                    const resolve = (message: AssistantMessage) =>
                        stream.push({
                            type: "done",
                            reason: message.stopReason === "aborted" ? "aborted" : "stop",
                            message,
                        } as never);
                    const fail = (error: Error) =>
                        stream.push({
                            type: "error",
                            reason: "error",
                            error: {
                                role: "assistant",
                                content: [],
                                api: WARM_MODEL.api,
                                provider: WARM_MODEL.provider,
                                model: WARM_MODEL.id,
                                usage: WARM_USAGE,
                                stopReason: "error",
                                errorMessage: error.message,
                                timestamp: Date.now(),
                            } as AssistantMessage,
                        });

                    if (options.onWarm !== undefined) {
                        options.onWarm({
                            sessionId,
                            callIndex,
                            options: streamOptions,
                            resolve,
                            fail,
                        });
                    } else {
                        warmResponders.push(resolve);
                        resolve({
                            role: "assistant",
                            content: [],
                            api: WARM_MODEL.api,
                            provider: WARM_MODEL.provider,
                            model: WARM_MODEL.id,
                            usage: WARM_USAGE,
                            stopReason: "stop",
                            timestamp: Date.now(),
                        });
                    }
                } else {
                    const stopReason = options.realStopReason ?? "stop";

                    stream.push({
                        type: "done",
                        reason: stopReason,
                        message: {
                            role: "assistant",
                            content: [],
                            api: WARM_MODEL.api,
                            provider: WARM_MODEL.provider,
                            model: WARM_MODEL.id,
                            usage: REAL_USAGE,
                            stopReason,
                            timestamp: Date.now(),
                        } as AssistantMessage,
                    });
                }
            });

            return stream;
        },
    };

    app.cacheKeeper.installPayloadObserver(models);
    app.cacheKeeper.install(models);

    return {
        models,
        calls,
        warmCalls: (sessionId?: string) =>
            calls.filter(
                (each) => each.isWarm && (sessionId === undefined || each.sessionId === sessionId),
            ),
        async completeCleanRequest(id: ConversationId) {
            const sessionId = await sessionIdOf(app, id);

            await models.streamSimple(WARM_MODEL, { messages: [] }, { sessionId }).result();
            // Give conversationOf(sessionId) a moment to attach before signaling runEnded.
            await new Promise((resolve) => setTimeout(resolve, 40));

            if (app.cacheKeeper.sessionIdleStatus(Number(id)).state !== "warming") {
                app.cacheKeeper.runEnded(Number(id), { clean: true });
            }

            return sessionId;
        },
    };
}

test("global default is off and enabling global auto or custom minutes is strictly forward-only", async () => {
    const app = await openApp(scriptedModel(), nextDir("forward-only"));

    try {
        assert.equal(app.config.idleCacheWarm, "off");
        const initialHello = await app.hello(owner(app));

        assert.equal(initialHello.server.idleCacheWarm, "off");
        assert.equal(initialHello.server.idleCacheWarmStatus?.warming, 0);

        const id = await newSession(app);

        await say(app, id, "first turn");
        const harness = createWarmHarness(app);

        await harness.completeCleanRequest(id);
        await new Promise((resolve) => setTimeout(resolve, 1_300));
        assert.equal(harness.warmCalls().length, 0, "global off never warms");
        assert.equal(app.cacheKeeper.idleSummary().warming, 0);

        // Enabling global "auto" or custom minutes must NOT wake the already-idle dormant session.
        const autoResult = await app.setIdleCacheWarm(owner(app), "auto");

        assert.equal(autoResult.idleCacheWarm, "auto");
        assert.equal(autoResult.idleCacheWarmStatus.warming, 0);

        const timedResult = await app.setIdleCacheWarm(owner(app), { minutes: 15 });

        assert.deepEqual(timedResult.idleCacheWarm, { minutes: 15 });
        assert.equal(timedResult.idleCacheWarmStatus.warming, 0);

        await new Promise((resolve) => setTimeout(resolve, 1_300));
        assert.equal(
            harness.warmCalls().length,
            0,
            "enabling global policy is forward-only and never wakes already-idle sessions",
        );
    } finally {
        await app.close();
    }
});

test("owner-paid session warms after clean stop, charges UsageDoc + SpendDoc once including aborted warm usage, and never appends transcript entries", async () => {
    const app = await openApp(scriptedModel(), nextDir("accounting"));

    try {
        const id = await newSession(app);
        const tab = fakeTab(id, owner(app));

        await app.attach(tab.client);
        await app.setIdleCacheWarm(owner(app), { minutes: 10 });
        await say(app, id, "hello");

        const entriesBefore = (await app.transcripts.allEntries(id, false)).length;
        let warmCount = 0;
        let finishSecondWarm: ((message: AssistantMessage) => void) | undefined;
        const harness = createWarmHarness(app, {
            onWarm: ({ resolve }) => {
                warmCount++;

                if (warmCount === 1) {
                    resolve({
                        role: "assistant",
                        content: [],
                        api: WARM_MODEL.api,
                        provider: WARM_MODEL.provider,
                        model: WARM_MODEL.id,
                        usage: WARM_USAGE,
                        stopReason: "stop",
                        timestamp: Date.now(),
                    });
                } else if (warmCount === 2) {
                    finishSecondWarm = resolve;
                }
            },
        });

        await harness.completeCleanRequest(id);
        await until(() => warmCount >= 1, "first idle warm", 4_000);
        await until(
            () => Math.abs(app.spend.personSpent(owner(app).id) - 0.015) < 1e-12,
            "first warm counted in owner spend",
            4_000,
        );
        await until(
            () => (tab.field("idleWarm") as SessionIdleWarmStatus | undefined)?.state === "warming",
            "room view receives idleWarm warming status",
            4_000,
        );
        await until(() => finishSecondWarm !== undefined, "second idle warm in flight", 4_000);

        // Stop while the second warm is in flight, then settle it as aborted with usage.
        const stopResult = app.stopSessionIdleCacheWarm(owner(app), id);

        assert.equal(stopResult.stopped, true);
        finishSecondWarm!({
            role: "assistant",
            content: [],
            api: WARM_MODEL.api,
            provider: WARM_MODEL.provider,
            model: WARM_MODEL.id,
            usage: WARM_USAGE,
            stopReason: "aborted",
            timestamp: Date.now(),
        });

        await until(
            () => Math.abs(app.spend.personSpent(owner(app).id) - 0.03) < 1e-12,
            "aborted warm usage counted once",
            4_000,
        );
        const totals = await app.harness.snapshot(UsageDoc, id, context);

        assert.equal(totals?.models["test/warm-idle"]?.cacheRead, 100_000);
        assert.ok(Math.abs((totals?.models["test/warm-idle"]?.cost.total ?? 0) - 0.03) < 1e-12);
        assert.ok(Math.abs(app.spend.sessionSpent(id) - 0.03) < 1e-12);

        const entriesAfter = (await app.transcripts.allEntries(id, false)).length;

        assert.equal(entriesAfter, entriesBefore, "idle warming never appends transcript entries");
    } finally {
        await app.close();
    }
});

test("two idle sessions sharing a team budget contend atomically via worst-case reservation", async () => {
    const app = await openApp(scriptedModel(), nextDir("team-budget"));

    try {
        const lead = await newSession(app);
        const child = await newSession(app);

        // Link child to lead so both share lead's team budget.
        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(child)];

            if (meta !== undefined) {
                meta.linkedFrom = { id: Number(lead) };
            }
        }, context);

        // Worst-case cost for one warm of 60k cached + 100 uncached tokens is ~$0.2253.
        // A $0.30 team budget allows one in-flight reservation ($0.2253 <= $0.30), NOT two ($0.4506 > $0.30).
        await app.spend.setSessionBudget(owner(app), lead, 0.3);
        await app.setIdleCacheWarm(owner(app), { minutes: 10 });

        await say(app, lead, "lead turn");
        await say(app, child, "child turn");

        const pendingResolvers: ((message: AssistantMessage) => void)[] = [];
        const harness = createWarmHarness(app, {
            onWarm: ({ resolve }) => {
                pendingResolvers.push(resolve);
            },
        });

        await Promise.all([
            harness.completeCleanRequest(lead),
            harness.completeCleanRequest(child),
        ]);

        // Wait past the ~1s refresh window for both sessions.
        await until(() => pendingResolvers.length >= 1, "one session wins reservation", 4_000);
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.equal(
            pendingResolvers.length,
            1,
            "atomic reservation prevents both sessions from dispatching past the shared team budget",
        );

        // Settle the winner's warm with $0.22 cost (leaving $0.08 < worstCaseCost), so no second warm dispatches.
        pendingResolvers[0]!({
            role: "assistant",
            content: [],
            api: WARM_MODEL.api,
            provider: WARM_MODEL.provider,
            model: WARM_MODEL.id,
            usage: {
                ...WARM_USAGE,
                cost: { input: 0, output: 0.001, cacheRead: 0, cacheWrite: 0.219, total: 0.22 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
        });
        await until(
            () => Math.abs(app.spend.budgetSpent(lead) - 0.22) < 1e-12,
            "winner spend recorded",
            4_000,
        );
        await new Promise((resolve) => setTimeout(resolve, 1_300));
        assert.equal(
            harness.warmCalls().length,
            1,
            "no second warm dispatches once remaining team budget is below worst-case reservation",
        );
    } finally {
        await app.close();
    }
});

test("guest-paid sessions are ineligible; PiP and subagents are excluded", async () => {
    const app = await openApp(scriptedModel(), nextDir("exclusions"));

    try {
        const guest = app.config.addUser("Guest", "guest").user;
        const guestSession = await newSession(app);

        await app.setIdleCacheWarm(owner(app), "auto");

        // Guest sends the request, so guest is the session's payer.
        const { submissionId } = await app.commands.submit(guestSession, guest, {
            text: "guest question",
            requestId: crypto.randomUUID(),
        });

        await (await app.harness.submission(submissionId, context))!.wait(context);

        const harness = createWarmHarness(app);

        await harness.completeCleanRequest(guestSession);
        await new Promise((resolve) => setTimeout(resolve, 1_300));
        assert.equal(harness.warmCalls().length, 0, "guest-paid session is never warmed");
        assert.equal(app.sessionIdleWarmStatus(guestSession)?.state, "ineligible");

        // PiP session exclusion.
        const pipSession = await newSession(app);

        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(pipSession)];

            if (meta !== undefined) {
                meta.pip = owner(app).id;
            }
        }, context);
        assert.equal(app.sessionIdleWarmStatus(pipSession), null);
        await assert.rejects(app.setSessionIdleCacheWarm(owner(app), pipSession, "auto"), {
            status: 400,
        });
        assert.throws(() => app.stopSessionIdleCacheWarm(owner(app), pipSession), { status: 404 });

        // Subagent exclusion (child conversation attached via SubagentsDoc).
        const subagentConv = await app.harness.createConversation(
            { ownership: { kind: "ownerless" } },
            context,
        );

        await app.harness.commit(async (tx) => {
            const subagents = await tx.doc(SubagentsDoc, guestSession);

            subagents.agents.worker = {
                conversationId: subagentConv.id,
                reported: [],
            };
        }, context);
        await until(() => app.rootOf(subagentConv.id) === guestSession, "subagent parent tracked");
        assert.equal(app.sessionIdleWarmStatus(subagentConv.id), null);
        await assert.rejects(app.setSessionIdleCacheWarm(owner(app), subagentConv.id, "auto"), {
            status: 400,
        });
    } finally {
        await app.close();
    }
});

test("permissions, scoped access, and HTTP routes enforce owner vs steerer vs viewer boundaries", async () => {
    const app = await openApp(scriptedModel(), nextDir("permissions"));
    const server = createServer(
        createHandler({ app, listen: { host: loopback, port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
    const port = (server.address() as { port: number }).port;
    const post = (path: string, body: unknown, token: string) =>
        fetch(`http://${loopback}:${port}${path}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                "x-pocket": "1",
            },
            body: JSON.stringify(body),
        });

    try {
        const shared = await newSession(app);
        const privateSession = await newSession(app);
        const steerer = app.config.addUser("Steerer", "guest", [String(shared)]);
        const viewer = app.config.addUser("Viewer", "viewer", [String(shared)]);

        // Owner sees idleCacheWarmStatus in hello; scoped guest and viewer do NOT.
        const ownerHello = await app.hello(owner(app));
        const guestHello = await app.hello(steerer.user);
        const viewerHello = await app.hello(viewer.user);

        assert.ok(ownerHello.server.idleCacheWarmStatus !== undefined);
        assert.equal("idleCacheWarmStatus" in guestHello.server, false);
        assert.equal("idleCacheWarmStatus" in viewerHello.server, false);
        assert.equal(guestHello.server.idleCacheWarm, "off");

        // Owner sets global setting via POST /api/settings.
        const globalRes = await post(
            "/api/settings",
            { idleCacheWarm: { minutes: 25 } },
            app.config.ownerToken,
        );

        assert.equal(globalRes.status, 200);
        const globalJson = (await globalRes.json()) as {
            ok: boolean;
            idleCacheWarm: unknown;
            idleCacheWarmStatus: GlobalIdleWarmStatus;
        };

        assert.equal(globalJson.ok, true);
        assert.deepEqual(globalJson.idleCacheWarm, { minutes: 25 });
        assert.equal(globalJson.idleCacheWarmStatus.warming, 0);

        // Non-owners cannot change global setting or stop-all.
        assert.equal(
            (await post("/api/settings", { idleCacheWarm: "off" }, steerer.token)).status,
            403,
        );
        assert.equal(
            (await post("/api/settings", { idleCacheWarm: "off" }, viewer.token)).status,
            403,
        );
        assert.equal((await post("/api/cache-warm/stop-all", {}, steerer.token)).status, 403);
        assert.equal((await post("/api/cache-warm/stop-all", {}, viewer.token)).status, 403);

        // Owner sets per-session custom minutes.
        const setRes = await post(
            `/api/c/${Number(shared)}/cache-warm`,
            { mode: { minutes: 45 } },
            app.config.ownerToken,
        );

        assert.equal(setRes.status, 200);
        const setJson = (await setRes.json()) as { ok: boolean; idleWarm: SessionIdleWarmStatus };

        assert.deepEqual(setJson.idleWarm.override, { minutes: 45 });

        // Steerer guest gets 403 trying to enable/raise ("auto", { minutes }, or "inherit").
        for (const mode of ["auto", { minutes: 10 }, "inherit"]) {
            assert.equal(
                (await post(`/api/c/${Number(shared)}/cache-warm`, { mode }, steerer.token)).status,
                403,
            );
        }

        // Steerer guest CAN stop or turn off on a visible session.
        assert.equal(
            (await post(`/api/c/${Number(shared)}/cache-warm/stop`, {}, steerer.token)).status,
            200,
        );
        const offRes = await post(
            `/api/c/${Number(shared)}/cache-warm`,
            { mode: "off" },
            steerer.token,
        );

        assert.equal(offRes.status, 200);
        const offJson = (await offRes.json()) as { ok: boolean; idleWarm: SessionIdleWarmStatus };

        assert.equal(offJson.idleWarm.override, "off");

        // Viewer gets 403 on both set and stop.
        assert.equal(
            (await post(`/api/c/${Number(shared)}/cache-warm`, { mode: "off" }, viewer.token))
                .status,
            403,
        );
        assert.equal(
            (await post(`/api/c/${Number(shared)}/cache-warm/stop`, {}, viewer.token)).status,
            403,
        );

        // Scoped guest gets 404 on unshared session.
        assert.equal(
            (
                await post(
                    `/api/c/${Number(privateSession)}/cache-warm`,
                    { mode: "off" },
                    steerer.token,
                )
            ).status,
            404,
        );
        assert.equal(
            (await post(`/api/c/${Number(privateSession)}/cache-warm/stop`, {}, steerer.token))
                .status,
            404,
        );

        // Owner stop-all succeeds.
        const stopAllRes = await post("/api/cache-warm/stop-all", {}, app.config.ownerToken);

        assert.equal(stopAllRes.status, 200);
    } finally {
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});

test("stop, stop-all, compaction, reset, model switch, archive, and closed LimitGate stop idle warming without rearming", async () => {
    const app = await openApp(scriptedModel(), nextDir("invalidation"));

    try {
        await app.setIdleCacheWarm(owner(app), { minutes: 10 });
        const harness = createWarmHarness(app);

        // 1. Stop cancels active warm-up and does NOT rearm for the same idle spell.
        const sStop = await newSession(app);

        await say(app, sStop, "run 1");
        await harness.completeCleanRequest(sStop);
        await until(() => app.sessionIdleWarmStatus(sStop)?.state === "warming", "sStop warming");
        const stopped = app.stopSessionIdleCacheWarm(owner(app), sStop);

        assert.equal(stopped.stopped, true);
        assert.equal(app.sessionIdleWarmStatus(sStop)?.state, "stopped");
        // Policy change during the same idle spell must not silently rearm after explicit stop.
        await app.setIdleCacheWarm(owner(app), { minutes: 20 });
        assert.notEqual(app.sessionIdleWarmStatus(sStop)?.state, "warming");

        // 2. Stop-all cancels even sessions with independent per-session overrides.
        const sOverride = await newSession(app);

        await app.setSessionIdleCacheWarm(owner(app), sOverride, { minutes: 30 });
        await say(app, sOverride, "run override");
        await harness.completeCleanRequest(sOverride);
        await until(
            () => app.sessionIdleWarmStatus(sOverride)?.state === "warming",
            "sOverride warming",
        );
        const stopAll = await app.stopAllIdleCacheWarms(owner(app));

        assert.equal(stopAll.stopped, 1);
        assert.equal(stopAll.idleCacheWarmStatus.warming, 0);
        assert.notEqual(app.sessionIdleWarmStatus(sOverride)?.state, "warming");

        // 3. New context (reset) invalidates idle warming.
        const sReset = await newSession(app);

        await say(app, sReset, "before reset");
        await harness.completeCleanRequest(sReset);
        await until(() => app.sessionIdleWarmStatus(sReset)?.state === "warming", "sReset warming");
        await app.commands.reset(sReset, owner(app), undefined);
        assert.notEqual(app.sessionIdleWarmStatus(sReset)?.state, "warming");

        // 4. Model switch invalidates idle warming.
        const sModel = await newSession(app);

        await say(app, sModel, "before switch");
        await harness.completeCleanRequest(sModel);
        await until(() => app.sessionIdleWarmStatus(sModel)?.state === "warming", "sModel warming");
        await app.commands.configure(sModel, owner(app), {
            model: { provider: "faux", modelId: "faux-2" },
            thinkingLevel: "off",
        });
        assert.notEqual(app.sessionIdleWarmStatus(sModel)?.state, "warming");

        // 5. Compaction invalidates idle warming.
        const sCompact = await newSession(app);

        await say(app, sCompact, "before compact");
        await harness.completeCleanRequest(sCompact);
        await until(
            () => app.sessionIdleWarmStatus(sCompact)?.state === "warming",
            "sCompact warming",
        );
        await app.commands.compact(sCompact, owner(app), undefined);
        assert.notEqual(app.sessionIdleWarmStatus(sCompact)?.state, "warming");

        // 6. Archive invalidates idle warming.
        const sArchive = await newSession(app);

        await say(app, sArchive, "before archive");
        await harness.completeCleanRequest(sArchive);
        await until(
            () => app.sessionIdleWarmStatus(sArchive)?.state === "warming",
            "sArchive warming",
        );
        await app.commands.updateSession(sArchive, owner(app), { archived: true });
        assert.notEqual(app.sessionIdleWarmStatus(sArchive)?.state, "warming");

        // 7. Closed LimitGate stops idle warming.
        const sLimit = await newSession(app);

        await say(app, sLimit, "before limit");
        await harness.completeCleanRequest(sLimit);
        await until(() => app.sessionIdleWarmStatus(sLimit)?.state === "warming", "sLimit warming");

        // Trigger a provider-level rate limit gate on provider "test".
        const failingModels = {
            streamSimple(_model: Model<Api>, _context: unknown, _options?: SimpleStreamOptions) {
                const stream = createAssistantMessageEventStream();

                queueMicrotask(() => {
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: {
                            role: "assistant",
                            content: [],
                            api: WARM_MODEL.api,
                            provider: WARM_MODEL.provider,
                            model: WARM_MODEL.id,
                            usage: WARM_USAGE,
                            stopReason: "error",
                            errorMessage: "529 overloaded_error",
                            timestamp: Date.now(),
                        } as AssistantMessage,
                    });
                });

                return stream;
            },
        };

        app.limits.install(failingModels);
        const controller = new AbortController();
        const pending = failingModels
            .streamSimple(WARM_MODEL, { messages: [] }, { signal: controller.signal })
            .result()
            .catch(() => {});

        await until(
            () => app.limits.isLimited(WARM_MODEL.provider, WARM_MODEL.id),
            "LimitGate closed for test provider",
            4_000,
        );
        await until(
            () => app.sessionIdleWarmStatus(sLimit)?.state !== "warming",
            "idle warm stopped by closed LimitGate",
            4_000,
        );
        controller.abort();
        await pending;
    } finally {
        await app.close();
    }
});

test("restart persists global and per-session preferences with zero replay bursts", async () => {
    const dir = nextDir("restart");
    let sessionId: ConversationId;

    const first = await openApp(scriptedModel(), dir);

    try {
        sessionId = await newSession(first);
        await first.setIdleCacheWarm(owner(first), "auto");
        await first.setSessionIdleCacheWarm(owner(first), sessionId, { minutes: 35 });
        await say(first, sessionId, "before restart");

        const harness = createWarmHarness(first);

        await harness.completeCleanRequest(sessionId);
        await until(
            () => first.sessionIdleWarmStatus(sessionId)?.state === "warming",
            "warming before restart",
        );
    } finally {
        await first.close();
    }

    const restarted = await openApp(scriptedModel(), dir);

    try {
        assert.equal(restarted.config.idleCacheWarm, "auto");
        const status = restarted.sessionIdleWarmStatus(sessionId!);

        assert.deepEqual(status?.override, { minutes: 35 });
        assert.deepEqual(status?.effective, { minutes: 35 });
        assert.notEqual(status?.state, "warming");
        assert.equal(
            restarted.cacheKeeper.idleSummary().warming,
            0,
            "restart triggers zero replay bursts until a new real request",
        );
    } finally {
        await restarted.close();
    }
});

test("existing tool-wait cache warming still works when global idle warming is off", async () => {
    const app = await openApp(
        scriptedModel(() =>
            fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], {
                stopReason: "toolUse",
            }),
        ),
        nextDir("tool-wait"),
    );

    try {
        assert.equal(app.config.idleCacheWarm, "off");
        const id = await newSession(app);

        await app.commands.submit(id, owner(app), {
            text: "long tool",
            requestId: crypto.randomUUID(),
        });
        const sessionId = await sessionIdOf(app, id);
        const harness = createWarmHarness(app, { realStopReason: "toolUse" });

        await harness.models.streamSimple(WARM_MODEL, { messages: [] }, { sessionId }).result();
        await until(() => harness.warmCalls(sessionId).length >= 1, "tool-wait warm sent", 4_000);
        await (await app.conversation(id)).abort(context);
        await until(() => !app.isBusy(id), "tool-wait run aborted");
    } finally {
        await app.close();
    }
});
