// Fake-clock unit tests for idle prompt-cache warming economics, lifecycle, budget reservation, and limit-gate yield.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    type Api,
    type AssistantMessage,
    createAssistantMessageEventStream,
    type Model,
    normalizeContext,
    type SimpleStreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    CacheKeeper,
    computeIdleCosts,
    decideIdleAuto,
    hasUnsafeWarmPayload,
    IDLE_AUTO_MAX_AGE_LONG_MS,
    IDLE_AUTO_MAX_AGE_SHORT_MS,
    IDLE_HALF_LIFE_MS,
    IDLE_MIN_EXPECTED_SAVINGS,
    idleReturnProbability,
    isDirectAnthropicUrl,
    isIdleReplayable,
    type KeeperDeps,
    MAX_CONCURRENT_IDLE_WARMS,
    refreshDelayMs,
    SUPPORTED_IDLE_WARM_APIS,
    SUPPORTED_IDLE_WARM_PROVIDERS,
} from "../src/server/cache-keeper.ts";
import type { IdleWarmMode, SessionIdleWarmMode } from "../src/server/idle-warm-policy.ts";
import { LimitGate } from "../src/server/limit-gate.ts";
import { Spend } from "../src/server/spend.ts";

const SONNET_COST = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const sonnetModel = {
    id: "claude-sonnet-4-6",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    cost: SONNET_COST,
    promptCache: { short: 300, long: 3600 },
} as unknown as Model<Api>;

const tieredHaikuModel = {
    id: "claude-haiku-5-5",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    cost: {
        input: 1,
        output: 5,
        cacheRead: 0.1,
        cacheWrite: 1.25,
        tiers: [
            {
                inputTokensAbove: 100_000,
                input: 2,
                output: 10,
                cacheRead: 0.2,
                cacheWrite: 2.5,
            },
        ],
    },
    promptCache: { short: 300, long: 3600 },
} as unknown as Model<Api>;

const REFRESH_5M = refreshDelayMs(300_000)!;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeUsage(overrides: Partial<AssistantMessage["usage"]> = {}): AssistantMessage["usage"] {
    const input = overrides.input ?? 100;
    const output = overrides.output ?? 50;
    const cacheRead = overrides.cacheRead ?? 100_000;
    const cacheWrite = overrides.cacheWrite ?? 0;

    return {
        input,
        output,
        cacheRead,
        cacheWrite,
        ...(overrides.cacheWrite1h === undefined ? {} : { cacheWrite1h: overrides.cacheWrite1h }),
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: overrides.cost ?? {
            input: (input * 3) / 1e6,
            output: (output * 15) / 1e6,
            cacheRead: (cacheRead * 0.3) / 1e6,
            cacheWrite: (cacheWrite * 3.75) / 1e6,
            total: (input * 3 + output * 15 + cacheRead * 0.3 + cacheWrite * 3.75) / 1e6,
        },
    };
}

type IdleCall = {
    model: Model<Api>;
    context: TranscriptContext;
    options: SimpleStreamOptions | undefined;
    isWarm: boolean;
    settled: boolean;
    finish: (
        stopReason: "stop" | "toolUse" | "aborted" | "error",
        usage?: AssistantMessage["usage"],
    ) => void;
};

type RigOptions = {
    deps?: KeeperDeps;
    mode?: IdleWarmMode;
    modesById?: Map<number, { override: SessionIdleWarmMode; effective: IdleWarmMode }>;
    payloadFor?: (
        model: Model<Api>,
        context: TranscriptContext,
        options: SimpleStreamOptions | undefined,
        callIndex: number,
    ) => unknown;
    autoFinishWarms?: boolean;
    warmUsage?: (callIndex: number) => AssistantMessage["usage"];
};

function createRig(opts: RigOptions = {}) {
    let now = 1_000_000;
    const timers = new Map<ReturnType<typeof setTimeout>, { at: number; fn: () => void }>();
    const calls: IdleCall[] = [];
    const running = new Set<number>();
    const recorded: { id: number; message: AssistantMessage }[] = [];
    const sessions: Record<string, number> = { s1: 1, s2: 2, s3: 3 };
    let defaultMode: IdleWarmMode = opts.mode ?? "auto";
    const modesById = opts.modesById ?? new Map();
    const autoFinishWarms = opts.autoFinishWarms ?? true;
    const defaultWarmUsage = makeUsage({
        input: 100,
        output: 1,
        cacheRead: 100_000,
        cacheWrite: 0,
    });

    const models = {
        streamSimple(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
            const stream = createAssistantMessageEventStream();
            const result = Promise.withResolvers<AssistantMessage>();
            const callIndex = calls.length;
            const isWarm = options?.maxTokens === 1;
            const call: IdleCall = {
                model,
                context,
                options,
                isWarm,
                settled: false,
                finish(stopReason, usage) {
                    if (call.settled) {
                        return;
                    }

                    call.settled = true;

                    const message: AssistantMessage = {
                        role: "assistant",
                        api: model.api,
                        provider: model.provider,
                        model: model.id,
                        content:
                            stopReason === "toolUse"
                                ? [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }]
                                : [],
                        stopReason,
                        timestamp: now,
                        usage:
                            usage ??
                            (isWarm
                                ? (opts.warmUsage?.(callIndex) ?? defaultWarmUsage)
                                : makeUsage()),
                    };

                    if (stopReason === "aborted" || stopReason === "error") {
                        stream.push({ type: "error", reason: stopReason, error: message });
                    } else {
                        stream.push({ type: "done", reason: stopReason, message });
                    }

                    stream.end(message);
                    result.resolve(message);
                },
            };

            calls.push(call);

            const shaped =
                opts.payloadFor?.(model, context, options, callIndex) ??
                ({
                    model: model.id,
                    messages: context.messages,
                    max_tokens: options?.maxTokens ?? 1024,
                    stream: true,
                } as unknown);
            const payloadPromise = options?.onPayload?.(shaped, model);

            stream.result = async () => {
                await payloadPromise;

                return result.promise;
            };

            if (isWarm && autoFinishWarms) {
                queueMicrotask(async () => {
                    try {
                        await payloadPromise;
                        call.finish("stop");
                    } catch {
                        // Payload verification rejected before transmission.
                    }
                });
            }

            return stream;
        },
    };

    const keeper = new CacheKeeper({
        now: () => now,
        disabled: () => false,
        jitter: () => 0,
        conversationOf: async (sessionId) => sessions[sessionId],
        isRunning: (id) => running.has(id),
        globalIdleMode: () => defaultMode,
        idlePolicyOf: (id) => modesById.get(id) ?? { override: "inherit", effective: defaultMode },
        accountFor: (id) => ({
            check: () => true,
            recordUsage: async (message) => {
                recorded.push({ id, message });
            },
        }),
        setTimer: (fn, ms) => {
            const handle = {} as ReturnType<typeof setTimeout>;

            timers.set(handle, { at: now + ms, fn });

            return handle;
        },
        clearTimer: (handle) => {
            timers.delete(handle);
        },
        ...opts.deps,
    });

    keeper.installPayloadObserver(models);
    keeper.install(models);

    const runTurn = async (params: {
        sessionId: string;
        model?: Model<Api>;
        stopReason?: "stop" | "toolUse" | "aborted" | "error";
        usage?: AssistantMessage["usage"];
        options?: Partial<SimpleStreamOptions>;
        endClean?: boolean;
        skipRunEnded?: boolean;
    }) => {
        const id = sessions[params.sessionId]!;
        const model = params.model ?? sonnetModel;

        running.add(id);

        const request = normalizeContext({
            messages: [{ role: "user", content: `turn-${calls.length}`, timestamp: now }],
        });

        models.streamSimple(model, request, {
            sessionId: params.sessionId,
            cacheRetention: "short",
            ...params.options,
        });

        const call = calls.at(-1)!;

        call.finish(params.stopReason ?? "stop", params.usage);
        await flush();

        if (!params.skipRunEnded) {
            running.delete(id);
            keeper.runEnded(id, { clean: params.endClean ?? true });
            await flush();
        }

        return call;
    };

    const advance = async (ms: number) => {
        const target = now + ms;

        for (;;) {
            const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];

            if (next === undefined || next[1].at > target) {
                break;
            }

            timers.delete(next[0]);
            now = next[1].at;
            next[1].fn();
            await flush();
        }

        now = target;
        await flush();
    };

    const close = async () => {
        const closing = keeper.close();

        for (const call of calls) {
            call.finish("aborted");
        }

        await closing;
        await flush();
    };

    return {
        keeper,
        models,
        calls,
        timers,
        recorded,
        running,
        modesById,
        now: () => now,
        setNow: (t: number) => {
            now = t;
        },
        setDefaultMode: (m: IdleWarmMode) => {
            defaultMode = m;
        },
        runTurn,
        advance,
        close,
    };
}

// ─── 1. Pure Auto economics ──────────────────────────────────────────────────

test("auto economics: uncached suffix increases warmCost and shifts break-even", () => {
    const smallSuffix = makeUsage({ input: 100, cacheRead: 50_000, cacheWrite: 0 });
    const hugeSuffix = makeUsage({ input: 20_000, cacheRead: 50_000, cacheWrite: 0 });
    const lowCosts = computeIdleCosts(sonnetModel, smallSuffix, { cacheRetention: "short" });
    const highCosts = computeIdleCosts(sonnetModel, hugeSuffix, { cacheRetention: "short" });

    assert.equal(lowCosts.cachedPrefix, 50_000);
    assert.equal(lowCosts.uncachedSuffix, 100);
    assert.equal(highCosts.uncachedSuffix, 20_000);
    assert.ok(highCosts.warmCost > lowCosts.warmCost + 0.05);
    assert.ok(Math.abs(highCosts.missCost - lowCosts.missCost) < 1e-12);

    const dLow = decideIdleAuto({
        model: sonnetModel,
        usage: smallSuffix,
        options: { cacheRetention: "short" },
        idleAgeMs: 0,
        intervalMs: 300_000,
        spentSoFar: 0,
    });
    const dHigh = decideIdleAuto({
        model: sonnetModel,
        usage: hugeSuffix,
        options: { cacheRetention: "short" },
        idleAgeMs: 0,
        intervalMs: 300_000,
        spentSoFar: 0,
    });

    assert.equal(dLow.action, "warm");
    assert.equal(dHigh.action, "stop");
    assert.equal(dHigh.reason, "No longer expected to save money");
});

test("auto economics: 1h cacheWrite1h (2x input) and tiered pricing are computed via calculateCost", () => {
    const usage1h = makeUsage({
        input: 500,
        cacheRead: 0,
        cacheWrite: 100_000,
        cacheWrite1h: 100_000,
    });
    const costs1h = computeIdleCosts(sonnetModel, usage1h, { cacheRetention: "long" });

    assert.equal(costs1h.isLongTier, true);
    // 1h write is 2 * input ($6/M) vs cacheRead ($0.3/M) -> incremental $5.7/M * 0.1M = $0.57
    assert.ok(Math.abs(costs1h.missCost - 0.57) < 1e-9);
    // worstCaseCost = 500 * $3/M + 100_000 * $6/M + 1 * $15/M = 0.0015 + 0.6 + 0.000015 = 0.601515
    assert.ok(Math.abs(costs1h.worstCaseCost - 0.601515) < 1e-9);

    // Tiered model above 100k tokens switches from $0.1/$1.25 to $0.2/$2.5.
    const aboveTier = makeUsage({ input: 5_000, cacheRead: 120_000, cacheWrite: 0 });
    const tiered = computeIdleCosts(tieredHaikuModel, aboveTier, { cacheRetention: "short" });

    // warmCost = (5_000 * 2 + 120_000 * 0.2 + 1 * 10) / 1e6 = 0.03401
    assert.ok(Math.abs(tiered.warmCost - 0.03401) < 1e-9);
    // missCost = 120_000 * (2.5 - 0.2) / 1e6 = 0.276
    assert.ok(Math.abs(tiered.missCost - 0.276) < 1e-9);
});

test("auto economics: diminishing probability, cumulative spend guardrail, and hard age cap", () => {
    const p0 = idleReturnProbability(0, 300_000);
    const pHalf = idleReturnProbability(IDLE_HALF_LIFE_MS, 300_000);
    const pLate = idleReturnProbability(IDLE_HALF_LIFE_MS * 4, 300_000);

    assert.ok(Math.abs(p0 - 0.15) < 1e-9);
    assert.ok(pHalf < p0 && pLate < pHalf);

    const bigUsage = makeUsage({ input: 100, cacheRead: 200_000, cacheWrite: 0 });
    const costs = computeIdleCosts(sonnetModel, bigUsage, { cacheRetention: "short" });

    // Guardrail: stop once spentSoFar + warmCost > missCost.
    const guard = decideIdleAuto({
        model: sonnetModel,
        usage: bigUsage,
        options: { cacheRetention: "short" },
        idleAgeMs: 0,
        intervalMs: 300_000,
        spentSoFar: costs.missCost - costs.warmCost + 0.001,
    });

    assert.equal(guard.action, "stop");
    assert.equal(guard.reason, "Idle spend reached one cold-cache rewrite");

    // Short TTL hard age cap (2h).
    const shortCap = decideIdleAuto({
        model: sonnetModel,
        usage: bigUsage,
        options: { cacheRetention: "short" },
        idleAgeMs: IDLE_AUTO_MAX_AGE_SHORT_MS,
        intervalMs: 300_000,
        spentSoFar: 0,
    });

    assert.equal(shortCap.action, "stop");
    assert.equal(shortCap.reason, "Auto time limit reached");

    // Long TTL hard age cap (4h) still warms at 2h, stops at 4h.
    const longAt2h = decideIdleAuto({
        model: sonnetModel,
        usage: makeUsage({ input: 100, cacheRead: 200_000, cacheWrite: 0 }),
        options: { cacheRetention: "long" },
        idleAgeMs: IDLE_AUTO_MAX_AGE_SHORT_MS,
        intervalMs: 3_240_000,
        spentSoFar: 0,
    });
    const longAt4h = decideIdleAuto({
        model: sonnetModel,
        usage: makeUsage({ input: 100, cacheRead: 200_000, cacheWrite: 0 }),
        options: { cacheRetention: "long" },
        idleAgeMs: IDLE_AUTO_MAX_AGE_LONG_MS,
        intervalMs: 3_240_000,
        spentSoFar: 0,
    });

    assert.equal(longAt2h.action, "warm");
    assert.equal(longAt4h.action, "stop");
    assert.equal(longAt4h.reason, "Auto time limit reached");
    assert.ok(longAt2h.expectedSavings >= IDLE_MIN_EXPECTED_SAVINGS);
});

test("auto mode stops naturally as return probability decays during an idle stretch", async (t) => {
    const r = createRig({ mode: "auto" });

    t.after(r.close);

    // 200k cached prefix on Sonnet: positive EV for several intervals, then decays below $0.01 well before 2h.
    await r.runTurn({
        sessionId: "s1",
        usage: makeUsage({ input: 100, cacheRead: 200_000, cacheWrite: 0 }),
    });

    const armed = r.keeper.sessionIdleStatus(1);

    assert.equal(armed.state, "warming");
    await r.advance(IDLE_AUTO_MAX_AGE_SHORT_MS);

    const status = r.keeper.sessionIdleStatus(1);

    assert.equal(status.state, "stopped");
    assert.equal(status.reason, "No longer expected to save money");
    assert.ok(
        status.warms >= 2 && status.warms <= 8,
        `expected bounded auto warms, got ${status.warms}`,
    );
    assert.equal(r.timers.size, 0);
});

// ─── 2. Fixed custom minutes & strict countdown from endedAt ────────────────

test("fixed custom minutes bypasses auto economics and counts down strictly from endedAt", async (t) => {
    const r = createRig({ mode: { minutes: 17 } });

    t.after(r.close);

    // Small prefix + large uncached suffix that Auto would reject, but { minutes: 17 } warms.
    const unprofitable = makeUsage({ input: 15_000, cacheRead: 10_000, cacheWrite: 0 });
    const autoCheck = decideIdleAuto({
        model: sonnetModel,
        usage: unprofitable,
        options: { cacheRetention: "short" },
        idleAgeMs: REFRESH_5M,
        intervalMs: REFRESH_5M,
        spentSoFar: 0,
    });

    assert.equal(autoCheck.action, "stop");

    const start = r.now();

    await r.runTurn({ sessionId: "s1", usage: unprofitable });

    const status0 = r.keeper.sessionIdleStatus(1);

    assert.equal(status0.state, "warming");
    assert.equal(status0.untilAt, start + 17 * 60_000);

    // 5m cache -> 4.5m interval -> warms at 4.5m, 9m, 13.5m (covers past 17m), then stops!
    await r.advance(20 * 60_000);

    const warmCalls = r.calls.filter((c) => c.isWarm);
    const finalStatus = r.keeper.sessionIdleStatus(1);

    assert.equal(warmCalls.length, 3);
    assert.equal(finalStatus.state, "stopped");
    assert.equal(finalStatus.reason, "Window completed");
    assert.equal(finalStatus.warms, 3);
    assert.equal(r.timers.size, 0);
});

test("fixed custom { minutes: 90 } runs strictly to 90m without resetting deadline on refreshes", async (t) => {
    const r = createRig({ mode: { minutes: 90 } });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    await r.advance(120 * 60_000);

    const warmCalls = r.calls.filter((c) => c.isWarm);
    const status = r.keeper.sessionIdleStatus(1);

    // 90m / 4.5m = 20 intervals; warm #19 at 85.5m extends cache to 90.5m, covering 90m.
    assert.equal(warmCalls.length, 19);
    assert.equal(status.state, "stopped");
    assert.equal(status.reason, "Window completed");
    assert.equal(r.timers.size, 0);
});

test("fixed window shorter than initial cache TTL sends no warm", async (t) => {
    const r = createRig({ mode: { minutes: 4 } });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });

    const status = r.keeper.sessionIdleStatus(1);

    assert.equal(status.state, "stopped");
    assert.equal(status.reason, "Cache lifetime already covers the requested window");
    assert.equal(r.timers.size, 0);
});

test("fixed deadline aborts an in-flight idle warm at untilAt and still records late usage once", async (t) => {
    const r = createRig({ mode: { minutes: 10 }, autoFinishWarms: false });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });

    // Refresh 1 at 4.5m finishes cleanly.
    await r.advance(REFRESH_5M);
    assert.equal(r.calls.length, 2);
    r.calls[1]!.finish("stop");
    await flush();

    // Refresh 2 starts at 9m and hangs past the 10m deadline.
    await r.advance(REFRESH_5M);
    assert.equal(r.calls.length, 3);

    const warm2 = r.calls[2]!;

    assert.equal(warm2.options?.signal?.aborted, false);
    await r.advance(60_000 - 1);
    assert.equal(warm2.options?.signal?.aborted, false);
    await r.advance(1);
    assert.equal(warm2.options?.signal?.aborted, true, "deadline timer must abort in-flight warm");
    assert.equal(r.keeper.sessionIdleStatus(1).state, "stopped");
    assert.equal(r.keeper.sessionIdleStatus(1).reason, "Time limit reached");

    // Late provider response after abort is still accounted once in spend without inflating completed warm count.
    const spentBeforeAbort = r.keeper.sessionIdleStatus(1).spent;

    warm2.finish("aborted", makeUsage({ input: 50, output: 0, cacheRead: 100_000, cacheWrite: 0 }));
    await flush();
    assert.equal(r.recorded.length, 2);
    assert.equal(r.keeper.sessionIdleStatus(1).warms, 1);
    assert.ok(r.keeper.sessionIdleStatus(1).spent > spentBeforeAbort);
});

// ─── 3. Unsupported / unknown eligibility & payload safety ──────────────────

test("unsupported eligibility reasons are surfaced clearly and never send a warm", async (t) => {
    // Unknown TTL
    {
        const r = createRig({ mode: { minutes: 30 } });

        t.after(r.close);

        const noTtlModel = { ...sonnetModel, promptCache: undefined } as unknown as Model<Api>;

        await r.runTurn({ sessionId: "s1", model: noTtlModel });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible");
        assert.equal(r.keeper.sessionIdleStatus(1).reason, "Cache lifetime unknown for this model");
        assert.equal(r.timers.size, 0);
    }

    // Zero/unknown pricing
    {
        const r = createRig({ mode: { minutes: 30 } });

        t.after(r.close);

        const freeModel = {
            ...sonnetModel,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        } as unknown as Model<Api>;

        await r.runTurn({ sessionId: "s1", model: freeModel });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible");
        assert.equal(r.keeper.sessionIdleStatus(1).reason, "Model cache pricing unavailable");
    }

    // cachedPrefix === 0
    {
        const r = createRig({ mode: { minutes: 30 } });

        t.after(r.close);
        await r.runTurn({
            sessionId: "s1",
            usage: makeUsage({ input: 20_000, cacheRead: 0, cacheWrite: 0 }),
        });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible");
        assert.equal(
            r.keeper.sessionIdleStatus(1).reason,
            "Last response did not populate a prompt cache",
        );
    }

    // OAuth / subscription ineligible & Guest payer ineligible
    for (const reason of [
        "Idle warming is unavailable for subscription or OAuth sign-ins",
        "Idle warming requires the owner as payer",
    ]) {
        const r = createRig({
            mode: { minutes: 30 },
            deps: { idleEligibility: () => ({ eligible: false, reason }) },
        });

        t.after(r.close);
        await r.runTurn({ sessionId: "s1" });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible");
        assert.equal(r.keeper.sessionIdleStatus(1).reason, reason);
    }

    // Positive idle replay contract: direct Anthropic API-key models warm cleanly, while unsupported APIs/providers/proxies fail closed
    assert.deepEqual([...SUPPORTED_IDLE_WARM_APIS], ["anthropic-messages"]);
    assert.deepEqual([...SUPPORTED_IDLE_WARM_PROVIDERS], ["anthropic"]);
    assert.equal(isDirectAnthropicUrl("https://api.anthropic.com"), true);
    assert.equal(isDirectAnthropicUrl("https://api.anthropic.com/"), true);
    assert.equal(isDirectAnthropicUrl("https://api.anthropic.com:443/"), true);
    assert.equal(isDirectAnthropicUrl("http://api.anthropic.com"), false);
    assert.equal(isDirectAnthropicUrl("https://api.anthropic.com:8443"), false);
    assert.equal(isDirectAnthropicUrl("https://api.anthropic.com/v1"), false);
    assert.equal(isDirectAnthropicUrl("https://api.anthropic.com/?x=1"), false);
    assert.equal(isDirectAnthropicUrl("https://api.anthropic.com/#frag"), false);
    assert.equal(isDirectAnthropicUrl("https://proxy.example.com"), false);
    assert.equal(isDirectAnthropicUrl(undefined), false);
    assert.equal(isIdleReplayable(sonnetModel, { cacheRetention: "short" }), true);

    {
        const seenBaseUrls: (string | undefined)[] = [];
        const r = createRig({
            mode: { minutes: 30 },
            deps: {
                idleEligibility: (input) => {
                    seenBaseUrls.push(input.baseUrl);

                    return { eligible: true };
                },
            },
        });

        t.after(r.close);
        await r.runTurn({ sessionId: "s1" });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "warming");
        await r.advance(REFRESH_5M);
        assert.equal(r.calls.filter((c) => c.isWarm).length, 1);
        assert.equal(r.keeper.sessionIdleStatus(1).warms, 1);
        assert.deepEqual(seenBaseUrls, ["https://api.anthropic.com", "https://api.anthropic.com"]);
    }

    const rejectedModels: { name: string; model: Model<Api>; reason: string }[] = [
        {
            name: "custom-chat-api with promptCache and pricing",
            model: {
                ...sonnetModel,
                provider: "custom",
                api: "custom-chat-api",
                baseUrl: "https://custom.example.com",
            } as unknown as Model<Api>,
            reason: "Idle warming is not supported for this model API",
        },
        {
            name: "openai-responses",
            model: {
                ...sonnetModel,
                provider: "openai",
                api: "openai-responses",
                baseUrl: "https://api.openai.com/v1",
            } as unknown as Model<Api>,
            reason: "Idle warming is not supported for this model API",
        },
        {
            name: "pi-messages (Radius)",
            model: {
                ...sonnetModel,
                provider: "radius",
                api: "pi-messages",
                baseUrl: "https://api.radius.example.com",
            } as unknown as Model<Api>,
            reason: "Idle warming is not supported for this model API",
        },
        {
            name: "openai-codex-responses",
            model: {
                ...sonnetModel,
                provider: "openai-codex",
                api: "openai-codex-responses",
                baseUrl: "https://chatgpt.com/backend-api",
            } as unknown as Model<Api>,
            reason: "Idle warming is not supported for this model API",
        },
        {
            name: "github-copilot on anthropic-messages",
            model: {
                ...sonnetModel,
                provider: "github-copilot",
                api: "anthropic-messages",
                baseUrl: "https://api.githubcopilot.com",
            } as unknown as Model<Api>,
            reason: "Idle warming is only supported for direct Anthropic API-key models",
        },
        {
            name: "anthropic proxy baseUrl",
            model: {
                ...sonnetModel,
                provider: "anthropic",
                api: "anthropic-messages",
                baseUrl: "https://proxy.example.com",
            } as unknown as Model<Api>,
            reason: "Idle warming is only supported for direct Anthropic API-key models",
        },
    ];

    for (const { name, model, reason } of rejectedModels) {
        const r = createRig({ mode: { minutes: 30 } });

        t.after(r.close);
        assert.equal(isIdleReplayable(model, { cacheRetention: "short" }), false, name);
        await r.runTurn({ sessionId: "s1", model });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible", name);
        assert.equal(r.keeper.sessionIdleStatus(1).reason, reason, name);
        assert.equal(r.timers.size, 0, name);
        await r.advance(REFRESH_5M);
        assert.equal(r.calls.filter((c) => c.isWarm).length, 0, name);
    }
});

test("unsafe payloads (server tools, mcp_servers, continuation, thinking, unknown params) and payload hash mismatch are rejected", async (t) => {
    const validBase = {
        model: sonnetModel.id,
        messages: [
            { role: "user", content: "hello" },
            {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "plan" },
                    { type: "text", text: "working" },
                    { type: "tool_use", id: "t1", name: "bash", input: {} },
                ],
            },
            {
                role: "user",
                content: [
                    { type: "tool_result", tool_use_id: "t1", content: "ok" },
                    {
                        type: "tool_addition",
                        tool: {
                            type: "tool_definition",
                            definition: {
                                type: "custom",
                                name: "read",
                                description: "Read a file",
                                input_schema: { type: "object", properties: {} },
                                cache_control: { type: "ephemeral" },
                            },
                        },
                    },
                ],
            },
        ],
        max_tokens: 1024,
        stream: true,
        betas: ["prompt-caching-2024-07-31", "interleaved-thinking-2025-05-14"],
        thinking: { type: "adaptive" },
        tools: [
            { name: "bash", input_schema: { type: "object" } },
            { type: "custom", name: "edit", input_schema: { type: "object" }, strict: true },
        ],
    };

    assert.equal(hasUnsafeWarmPayload(validBase, "anthropic-messages"), undefined);
    assert.equal(
        hasUnsafeWarmPayload(
            { ...validBase, thinking: { type: "disabled" } },
            "anthropic-messages",
        ),
        undefined,
    );
    assert.equal(
        hasUnsafeWarmPayload(validBase, "openai-responses"),
        "Idle warming is not supported for this model API",
    );
    assert.equal(hasUnsafeWarmPayload(null), "Request payload could not be verified");
    assert.equal(hasUnsafeWarmPayload([]), "Request payload could not be verified");
    assert.equal(
        hasUnsafeWarmPayload({ ...validBase, previous_response_id: "resp_123" }),
        "Request uses provider continuation state",
    );
    assert.equal(
        hasUnsafeWarmPayload({ ...validBase, store: true }),
        "Request uses provider continuation state",
    );
    assert.equal(
        hasUnsafeWarmPayload({ ...validBase, thread: { type: "create" } }),
        "Request uses provider continuation state",
    );
    assert.equal(
        hasUnsafeWarmPayload({ ...validBase, conversation: "conv_1" }),
        "Request uses provider continuation state",
    );
    assert.equal(
        hasUnsafeWarmPayload({ ...validBase, container: { id: "ctr_1" } }),
        "Request uses provider continuation state",
    );
    assert.equal(
        hasUnsafeWarmPayload({ ...validBase, mcp_servers: [{ url: "https://example.com" }] }),
        "Request includes provider MCP servers",
    );
    assert.equal(
        hasUnsafeWarmPayload({ ...validBase, mcp_servers: [] }),
        "Request includes provider MCP servers",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            tools: [{ type: "web_search_20250305", name: "web_search" }],
        }),
        "Request includes provider-side tools",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            tools: [
                {
                    name: "web_search",
                    input_schema: { type: "object" },
                    allowed_domains: ["example.com"],
                },
            ],
        }),
        "Request includes provider-side tools",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_addition",
                            tool: {
                                type: "tool_definition",
                                definition: { type: "web_search_20250305", name: "web_search" },
                            },
                        },
                    ],
                },
            ],
        }),
        "Request includes provider-side tools",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            messages: [
                {
                    role: "assistant",
                    content: [{ type: "server_tool_use", id: "srv_1", name: "web_search" }],
                },
            ],
        }),
        "Request includes provider-side tools",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI." }],
        }),
        "Subscription or flat-rate providers are not kept warm",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            betas: ["oauth-2025-04-20"],
        }),
        "Subscription or flat-rate providers are not kept warm",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            betas: ["web-search-2025-03-05"],
        }),
        "Request includes provider-side tools",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            thinking: { type: "enabled", budget_tokens: 2048 },
        }),
        "Request cannot be safely replayed",
    );
    assert.equal(
        hasUnsafeWarmPayload({
            ...validBase,
            custom_session: "abc",
        }),
        "Request includes unsupported provider parameters",
    );

    // Server-side tool payload rejected at arm time
    {
        const r = createRig({
            mode: { minutes: 30 },
            payloadFor: () => ({
                model: sonnetModel.id,
                messages: [{ role: "user", content: "hello" }],
                max_tokens: 1024,
                stream: true,
                tools: [{ type: "web_search_20250305", name: "web_search" }],
            }),
        });

        t.after(r.close);
        await r.runTurn({ sessionId: "s1" });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible");
        assert.equal(r.keeper.sessionIdleStatus(1).reason, "Request includes provider-side tools");
    }

    // previous_response_id rejected at arm time
    {
        const r = createRig({
            mode: { minutes: 30 },
            payloadFor: () => ({
                model: sonnetModel.id,
                messages: [{ role: "user", content: "hello" }],
                max_tokens: 1024,
                stream: true,
                previous_response_id: "resp_abc",
            }),
        });

        t.after(r.close);
        await r.runTurn({ sessionId: "s1" });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible");
        assert.equal(
            r.keeper.sessionIdleStatus(1).reason,
            "Request uses provider continuation state",
        );
    }

    // Payload hash drift between original request and warm replay aborts before billing
    {
        const r = createRig({
            mode: { minutes: 30 },
            payloadFor: (_m, _c, options, callIndex) => ({
                model: sonnetModel.id,
                messages: [{ role: "user", content: "hello" }],
                max_tokens: options?.maxTokens ?? 1024,
                stream: true,
                system: callIndex === 0 ? "original-system" : "mutated-system",
            }),
        });

        t.after(r.close);
        await r.runTurn({ sessionId: "s1" });
        assert.equal(r.keeper.sessionIdleStatus(1).state, "warming");
        await r.advance(REFRESH_5M);
        assert.equal(r.keeper.sessionIdleStatus(1).state, "ineligible");
        assert.equal(r.keeper.sessionIdleStatus(1).reason, "Request payload changed before warm");
        assert.equal(r.recorded.length, 0, "rejected payload must never record usage");
    }
});

// ─── 4. Miss telemetry ──────────────────────────────────────────────────────

test("cache miss on a warm stops immediately after one miss and sends no second rewrite", async (t) => {
    const r = createRig({
        mode: { minutes: 30 },
        warmUsage: () =>
            makeUsage({
                input: 100,
                output: 1,
                cacheRead: 0,
                cacheWrite: 100_000,
            }),
    });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    await r.advance(REFRESH_5M);

    const status = r.keeper.sessionIdleStatus(1);

    assert.equal(status.state, "stopped");
    assert.equal(status.reason, "Prompt cache expired or missed");
    assert.equal(status.warms, 1);
    assert.equal(r.recorded.length, 1);

    await r.advance(30 * 60_000);
    assert.equal(r.calls.length, 2, "must not send a second full-miss warm");
});

// ─── 5. Rate-limit yield & LimitGate.isLimited ──────────────────────────────

test("LimitGate.isLimited reflects shared account/model gates and ignores expired/request gates", async () => {
    let now = 1_000_000;
    const gate = new LimitGate({
        hours: () => 2,
        epoch: () => 1,
        conversationOf: () => 1,
        changed: () => {},
        log: () => {},
        now: () => now,
        random: () => 0,
        tuning: {
            minWaitMs: 5_000,
            resetJitterMs: [0, 0],
            backoffMs: [10_000],
            refuseMs: 30_000,
            maxTries: 2,
        },
    });
    const models = {
        streamSimple(
            model: Model<Api>,
            _context: TranscriptContext,
            _options?: SimpleStreamOptions,
        ) {
            const stream = createAssistantMessageEventStream();
            const message: AssistantMessage = {
                role: "assistant",
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: makeUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
                stopReason: "error",
                errorMessage: "429 rate_limit_error retry after 60s",
                timestamp: now,
            };

            queueMicrotask(() => {
                stream.push({ type: "error", reason: "error", error: message });
                stream.end(message);
            });

            return stream;
        },
    };

    gate.install(models);
    assert.equal(gate.isLimited("anthropic", "claude-sonnet-4-6"), false);

    // Trigger a shared model gate (waiter aborts immediately after opening gate).
    const abort = new AbortController();
    const pending = models
        .streamSimple(sonnetModel, { messages: [] } as never, { signal: abort.signal })
        .result();

    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(gate.isLimited("anthropic", "claude-sonnet-4-6"), true);
    assert.equal(gate.isLimited("anthropic"), true);
    assert.equal(gate.isLimited("anthropic", "other-model"), false);
    assert.equal(gate.isLimited("openai", "gpt-5"), false);

    abort.abort();
    await pending;
    gate.reset("anthropic");
    assert.equal(gate.isLimited("anthropic", "claude-sonnet-4-6"), false);
    gate.close();
});

test("idle warming yields immediately when provider/model is rate-limited without probing", async (t) => {
    let limited = false;
    const r = createRig({
        mode: { minutes: 30 },
        deps: { isLimited: () => limited },
    });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    limited = true;
    await r.advance(REFRESH_5M);

    assert.equal(r.calls.length, 1, "must not call streamSimple to probe a closed limit gate");
    assert.equal(r.keeper.sessionIdleStatus(1).state, "stopped");
    assert.equal(r.keeper.sessionIdleStatus(1).reason, "Provider is rate-limited");
});

// ─── 6. Atomic worst-case reservation & concurrent budget contention ────────

function createMockSpend(opts: {
    sessionBudgets?: Record<number, number>;
    personBudgets?: Record<string, number>;
    links?: Record<number, number>;
    requesterOf?: (id: ConversationId) => string | undefined;
}) {
    const users = [
        { id: "owner", name: "Owner", role: "owner" as const },
        {
            id: "member",
            name: "Member",
            role: "guest" as const,
            ...(opts.personBudgets?.member === undefined
                ? {}
                : { budget: opts.personBudgets.member }),
        },
    ];
    const metas = new Map<number, { budget?: number; linkedFrom?: { id: number } }>();

    for (const [id, budget] of Object.entries(opts.sessionBudgets ?? {})) {
        metas.set(Number(id), { ...metas.get(Number(id)), budget });
    }

    for (const [child, parent] of Object.entries(opts.links ?? {})) {
        metas.set(Number(child), { ...metas.get(Number(child)), linkedFrom: { id: parent } });
    }

    const committedUsage: { id: number; payer: string; total: number }[] = [];
    const app = {
        rootOf: (id: ConversationId) => id,
        sessionMeta: (id: ConversationId) => metas.get(Number(id)),
        config: {
            users,
            userById: (id: string) => users.find((u) => u.id === id),
        },
        attribution: { requesterOf: (id: ConversationId) => opts.requesterOf?.(id) },
        busyConversations: () => [],
        log: () => {},
        harness: {
            commit: async (fn: (tx: unknown) => Promise<void>) => {
                const usageDoc = { models: {} as Record<string, unknown> };
                const spendDoc = {
                    counted: {} as Record<string, number>,
                    people: {} as Record<string, number>,
                };

                await fn({
                    doc: async (kind: { name?: string }) =>
                        kind.name === "pi.usage" ? usageDoc : spendDoc,
                });

                for (const [idStr, total] of Object.entries(spendDoc.counted)) {
                    const payer = Object.keys(spendDoc.people)[0] ?? "owner";

                    committedUsage.push({ id: Number(idStr), payer, total });
                }
            },
        },
    };
    const spend = new Spend(app as never);

    return { spend, committedUsage, metas, users };
}

test("Spend.reserve enforces session, team-root, person budgets, pending owed spend, and idempotent release", () => {
    const { spend } = createMockSpend({
        sessionBudgets: { 1: 1.0 },
        personBudgets: { member: 0.5 },
        links: { 2: 1 },
        requesterOf: () => "member",
    });
    const id1 = 1 as unknown as ConversationId;
    const id2 = 2 as unknown as ConversationId;

    // Invalid amounts rejected
    assert.equal(spend.reserve(id1, "owner", -1), undefined);
    assert.equal(spend.reserve(id1, "owner", Number.NaN), undefined);
    assert.equal(spend.reserve(id1, "unknown", 0.1), undefined);

    // Team budget: session 2 is linked under team root 1 ($1.00 budget).
    const rA = spend.reserve(id2, "owner", 0.6);

    assert.ok(rA, "first reservation fits team budget");
    assert.equal(spend.reserve(id1, "owner", 0.5), undefined, "exceeds shared team budget");

    const rB = spend.reserve(id1, "owner", 0.4);

    assert.ok(rB, "exact fit up to budget is allowed");
    assert.equal(spend.reserve(id1, "owner", 0), undefined, "already at budget fails");

    // Idempotent release frees capacity exactly once.
    rA();
    rA();

    const rC = spend.reserve(id1, "owner", 0.6);

    assert.ok(rC);
    rB();
    rC();

    // Person budget includes uncounted `#owed` spend from usageChanged before COUNT_AFTER_MS fires.
    spend.countedChanged({ people: { member: 0.15 } });
    spend.usageChanged(id1, {
        models: {
            "anthropic/m": {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.2 },
            },
        },
    } as never);
    // Counted 0.15 + pending owed 0.20 = 0.35 of 0.50 person budget -> 0.20 fails, 0.15 fits.
    assert.equal(spend.reserve(id1, "member", 0.2), undefined);

    const rMember = spend.reserve(id1, "member", 0.15);

    assert.ok(rMember);
    assert.equal(spend.reserve(id1, "member", 0.01), undefined);
    rMember();
    spend.close();
});

test("two concurrent idle sessions contending for one shared budget only dispatch the one that fits worst-case cost", async (t) => {
    const sharedUsage = makeUsage({ input: 100, cacheRead: 100_000, cacheWrite: 0 });
    const costs = computeIdleCosts(sonnetModel, sharedUsage, { cacheRetention: "short" });
    // Budget fits 1 cold-miss worstCaseCost (~$0.375), NOT 2 (~$0.75).
    const budget = costs.worstCaseCost * 1.2;
    const { spend } = createMockSpend({
        sessionBudgets: { 1: budget },
        links: { 2: 1 },
    });
    const recordOrder: string[] = [];

    const r = createRig({
        mode: { minutes: 30 },
        autoFinishWarms: false,
        deps: {
            accountFor: (id) => {
                const cid = id as unknown as ConversationId;

                return {
                    check: () => spend.heldBack(cid, "owner") === undefined,
                    reserve: (amount) => {
                        const rel = spend.reserve(cid, "owner", amount);

                        if (rel === undefined) {
                            return undefined;
                        }

                        return () => {
                            recordOrder.push(`release:${id}`);
                            rel();
                        };
                    },
                    recordUsage: async (message) => {
                        recordOrder.push(`record:${id}`);
                        // Verify reservation is still held while recordUsage runs!
                        assert.equal(
                            spend.reserve(cid, "owner", costs.worstCaseCost),
                            undefined,
                            "reservation must remain held until usage is committed",
                        );
                        spend.usageChanged(cid, {
                            models: {
                                "anthropic/claude-sonnet-4-6": message.usage,
                            },
                        } as never);
                    },
                };
            },
        },
    });

    t.after(async () => {
        await r.close();
        spend.close();
    });

    // Both sessions finish cleanly at the exact same timestamp and arm.
    await r.runTurn({ sessionId: "s1", usage: sharedUsage });
    await r.runTurn({ sessionId: "s2", usage: sharedUsage });
    assert.equal(r.keeper.sessionIdleStatus(1).state, "warming");
    assert.equal(r.keeper.sessionIdleStatus(2).state, "warming");

    // Both timers fire at REFRESH_5M: only session 1 reserves worstCaseCost; session 2 stops without calling provider.
    await r.advance(REFRESH_5M);
    assert.equal(r.calls.length, 3, "2 real calls + only 1 warm call");
    assert.equal(r.keeper.sessionIdleStatus(2).state, "stopped");
    assert.equal(r.keeper.sessionIdleStatus(2).reason, "Spend limit reached");

    // Finish warm 1 as aborted with usage -> recordUsage runs BEFORE release!
    r.calls[2]!.finish("aborted", sharedUsage);
    await flush();
    assert.deepEqual(recordOrder, ["record:1", "release:1"]);
});

// ─── 7. Global concurrency cap ──────────────────────────────────────────────

test("global concurrency cap limits simultaneously in-flight idle warms to MAX_CONCURRENT_IDLE_WARMS", async (t) => {
    const r = createRig({ mode: { minutes: 30 }, autoFinishWarms: false });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    await r.runTurn({ sessionId: "s2" });
    await r.runTurn({ sessionId: "s3" });
    await r.advance(REFRESH_5M);

    const activeWarms = r.calls.filter((c) => c.isWarm && !c.settled);

    assert.equal(activeWarms.length, MAX_CONCURRENT_IDLE_WARMS);

    // Finish one slot; the deferred 3rd session runs cleanly within slack.
    activeWarms[0]!.finish("stop");
    await flush();
    await r.advance(2_000);
    assert.equal(r.calls.filter((c) => c.isWarm).length, 3);
});

// ─── 8. Stop, Stop all, policy toggle, new genuine run, and tool-wait ───────

test("stopIdle and stopAllIdle cancel overridden sessions and never silently rearm on policy toggle", async (t) => {
    const modesById = new Map<number, { override: SessionIdleWarmMode; effective: IdleWarmMode }>([
        [1, { override: { minutes: 60 }, effective: { minutes: 60 } }],
        [2, { override: "inherit", effective: "auto" }],
    ]);
    const r = createRig({ mode: "auto", modesById });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    await r.runTurn({ sessionId: "s2" });
    assert.equal(r.keeper.idleSummary().warming, 2);

    // Stop all cancels BOTH, including independently overridden session 1.
    const stopped = r.keeper.stopAllIdle();

    assert.equal(stopped, 2);
    assert.equal(r.keeper.idleSummary().warming, 0);
    assert.equal(r.keeper.sessionIdleStatus(1).state, "stopped");
    assert.equal(r.keeper.sessionIdleStatus(2).state, "stopped");
    assert.equal(r.timers.size, 0);

    // Toggling policy off and back on must NEVER wake dormant or stopped sessions.
    r.setDefaultMode("off");
    r.keeper.policyChanged();
    r.setDefaultMode("auto");
    r.keeper.policyChanged();
    assert.equal(r.keeper.idleSummary().warming, 0);
    assert.equal(r.timers.size, 0);

    // Rearms ONLY after a new genuine clean run!
    await r.runTurn({ sessionId: "s1" });
    assert.equal(r.keeper.sessionIdleStatus(1).state, "warming");
    assert.equal(r.keeper.sessionIdleStatus(2).state, "stopped");

    // Non-clean run end must not arm session 2.
    await r.runTurn({ sessionId: "s2", endClean: false });
    assert.notEqual(r.keeper.sessionIdleStatus(2).state, "warming");
});

test("new genuine real request aborts active idle warm and provider sign-in change invalidates idle warm", async (t) => {
    let epoch = 1;
    const r = createRig({
        mode: { minutes: 30 },
        autoFinishWarms: false,
        deps: { signInEpoch: () => epoch },
    });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    await r.advance(REFRESH_5M);

    const warm1 = r.calls[1]!;

    assert.equal(warm1.options?.signal?.aborted, false);

    // A new real request in s1 takes priority and aborts the in-flight idle warm immediately.
    await r.runTurn({ sessionId: "s1", skipRunEnded: true });
    assert.equal(warm1.options?.signal?.aborted, true);
    warm1.finish("aborted");
    await flush();

    // Finish the new run cleanly -> re-arms with epoch 1; bumping epoch invalidates at tick.
    r.running.delete(1);
    r.keeper.runEnded(1, { clean: true });
    await flush();
    assert.equal(r.keeper.sessionIdleStatus(1).state, "warming");
    epoch = 2;
    await r.advance(REFRESH_5M);
    assert.equal(r.keeper.sessionIdleStatus(1).state, "stopped");
    assert.equal(r.keeper.sessionIdleStatus(1).reason, "Provider sign-in changed");
});

test("existing tool-wait path remains unchanged when idle mode is off and on non-idle-supported APIs", async (t) => {
    const r = createRig({ mode: "off" });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1", stopReason: "toolUse", skipRunEnded: true });
    assert.equal(r.keeper.status().warming, 1);
    assert.equal(r.keeper.idleSummary().warming, 0);

    await r.advance(REFRESH_5M);
    assert.equal(r.calls.length, 2, "tool-wait warm sent while idle mode is off");
    assert.equal(r.keeper.status().warms, 1);
    assert.equal(r.keeper.idleSummary().warms, 0);

    r.running.delete(1);
    r.keeper.runEnded(1, { clean: false });
    assert.equal(r.keeper.status().warming, 0);
    assert.equal(r.timers.size, 0);

    // Non-Anthropic APIs that fail idle eligibility still warm on the separate tool-wait path.
    const openaiResponsesModel = {
        ...sonnetModel,
        id: "gpt-5",
        provider: "openai",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
    } as unknown as Model<Api>;

    await r.runTurn({
        sessionId: "s2",
        model: openaiResponsesModel,
        stopReason: "toolUse",
        skipRunEnded: true,
    });
    assert.equal(r.keeper.status().warming, 1);
    await r.advance(REFRESH_5M);
    assert.equal(r.keeper.status().warms, 2, "tool-wait warm works on non-idle-supported API");
    assert.equal(r.keeper.idleSummary().warms, 0);
    r.running.delete(2);
    r.keeper.runEnded(2, { clean: false });
    assert.equal(r.keeper.status().warming, 0);
});

// ─── 8. Adversarial review regressions ──────────────────────────────────────

test("uncached auxiliary calls (cacheRetention: none, e.g. writeTitle) do not clobber real runs or clear suppression", async (t) => {
    const r = createRig({ mode: { minutes: 30 } });

    t.after(r.close);

    // Start a real run and overlap an uncached title call sharing the same sessionId.
    r.running.add(1);

    const realStream = r.models.streamSimple(sonnetModel, { messages: [] } as never, {
        sessionId: "s1",
        cacheRetention: "short",
    });
    const realCall = r.calls.at(-1)!;
    const titleStream = r.models.streamSimple(sonnetModel, { messages: [] } as never, {
        sessionId: "s1",
        cacheRetention: "none",
    });
    const titleCall = r.calls.at(-1)!;

    titleCall.finish("stop");
    await titleStream.result();
    realCall.finish("stop");
    await realStream.result();
    await flush();
    r.running.delete(1);
    r.keeper.runEnded(1, { clean: true });
    await flush();

    assert.equal(
        r.keeper.sessionIdleStatus(1).state,
        "warming",
        "overlapping uncached call must not clobber real turn",
    );

    // Stop idle warming, then fire another uncached call sharing s1: must NOT clear suppression.
    assert.equal(r.keeper.stopIdle(1, "Stopped by user"), true);

    const titleStream2 = r.models.streamSimple(sonnetModel, { messages: [] } as never, {
        sessionId: "s1",
        cacheRetention: "none",
    });

    r.calls.at(-1)!.finish("stop");
    await titleStream2.result();
    r.keeper.runEnded(1, { clean: true });
    await flush();
    assert.equal(r.keeper.sessionIdleStatus(1).state, "stopped");
});

test("policyChanged immediately stops active warms when budget, limit gate, or eligibility revokes them", async (t) => {
    let limited = false;
    let budgetOk = true;
    const r = createRig({
        mode: { minutes: 30 },
        deps: {
            isLimited: () => limited,
            accountFor: () => ({
                check: () => budgetOk,
                reserve: () => () => {},
                recordUsage: async () => {},
            }),
        },
    });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    assert.equal(r.keeper.sessionIdleStatus(1).state, "warming");

    limited = true;
    r.keeper.policyChanged();
    assert.equal(r.keeper.sessionIdleStatus(1).state, "stopped");
    assert.equal(r.keeper.sessionIdleStatus(1).reason, "Provider is rate-limited");

    limited = false;
    await r.runTurn({ sessionId: "s1" });
    assert.equal(r.keeper.sessionIdleStatus(1).state, "warming");

    budgetOk = false;
    r.keeper.policyChanged();
    assert.equal(r.keeper.sessionIdleStatus(1).state, "stopped");
    assert.equal(r.keeper.sessionIdleStatus(1).reason, "Spend limit reached");
});

test("pre-payload errors stop as Warm request failed without inflating warms", async (t) => {
    const r = createRig({
        mode: { minutes: 30 },
        payloadFor: (model, _ctx, options, callIndex) => {
            if (callIndex > 0) {
                throw new Error("auth failed before payload");
            }

            return {
                model: model.id,
                messages: [{ role: "user", content: "hello" }],
                max_tokens: options?.maxTokens ?? 1024,
                stream: true,
            };
        },
    });

    t.after(r.close);
    await r.runTurn({ sessionId: "s1" });
    await r.advance(REFRESH_5M);

    const status = r.keeper.sessionIdleStatus(1);

    assert.equal(status.state, "stopped");
    assert.equal(status.reason, "Warm request failed");
    assert.equal(status.warms, 0, "failed pre-payload warm must not increment warm count");
});
