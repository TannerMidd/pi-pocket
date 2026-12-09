/**
 * The cache keeper: keeps a session's prompt cache warm by re-sending the last vetted model request with a one-token
 * output cap just before its prompt cache entry expires.
 *
 * Two independent phases share the payload-verification and accounting machinery:
 * 1. Tool-wait warming (on by default; `PI_POCKET_CACHE_KEEPER=off` turns the keeper off): while a run waits on a tool
 *    call (`stopReason === "toolUse"`), warms when `TOOL_HAZARD * missCost > warmCost`, bounded by `MAX_AGE_MS` (30m).
 * 2. Idle warming (off by default, opt-in per global default or per-session override): after a genuine clean answer
 *    (`stopReason === "stop"` + clean `runEnded`), warms either in `"auto"` mode (transparent decaying return hazard
 *    with uncached-suffix and tier-aware pricing, spending guardrail, and hard age cap) or for a fixed custom duration
 *    `{ minutes }` counted strictly from the last genuine clean answer (never reset by refreshes).
 *
 * `install` wraps `models.streamSimple` in place, as `timing.ts` and `limit-gate.ts` do. Warm requests go to the
 * wrapped function with `noWait`, `maxTokens: 1`, `disableContinuation: true`, `maxRetries: 0`, and final-payload
 * verification before transmission.
 */
import { createHash } from "node:crypto";
import {
    type Api,
    type AssistantMessage,
    type AssistantMessageEventStream,
    calculateCost,
    getCacheWarmingDelayMs,
    getCacheWarmingRequestOptions,
    getPromptCacheTtlMs,
    isCacheWarmingReplayable,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
    type Usage,
} from "@earendil-works/pi-ai";
import type {
    GlobalIdleWarmStatus,
    IdleWarmMode,
    SessionIdleWarmMode,
    SessionIdleWarmState,
    SessionIdleWarmStatus,
} from "./idle-warm-policy.ts";
import { isClaudeCodeRequest } from "./anthropic-shape.ts";
import { noWait } from "./limit-gate.ts";

type StreamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

const FINAL_PAYLOAD = Symbol("cache-keeper-final-payload");

type ObservedOptions = SimpleStreamOptions & { [FINAL_PAYLOAD]?: (payload: unknown) => void };

/** Hash the JSON sent to the provider. Only provider output-cap fields may differ on a warm. */
function payloadHash(payload: unknown): string {
    const caps = new Set(
        [
            ["max_tokens"],
            ["max_completion_tokens"],
            ["max_output_tokens"],
            ["maxTokens"],
            ["options", "maxTokens"],
            ["config", "maxOutputTokens"],
            ["inferenceConfig", "maxTokens"],
            ["generationConfig", "maxOutputTokens"],
        ].map((path) => JSON.stringify(path)),
    );

    const canonical = (value: unknown, path: string[] = []): unknown => {
        if (Array.isArray(value)) {
            return value.map((item, index) => canonical(item, [...path, String(index)]));
        }

        if (value !== null && typeof value === "object") {
            return Object.fromEntries(
                Object.entries(value)
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .flatMap(([key, item]) => {
                        const next = [...path, key];

                        return caps.has(JSON.stringify(next)) ? [] : [[key, canonical(item, next)]];
                    }),
            );
        }

        return value;
    };

    // Match wire JSON semantics (undefined fields, toJSON), without retaining another prompt copy.
    return createHash("sha256")
        .update(JSON.stringify(canonical(JSON.parse(JSON.stringify(payload)))))
        .digest("hex");
}

/** Refresh at 90% of the lifetime, and never closer than 10 seconds to its end. */
export function refreshDelayMs(ttlMs: number): number | undefined {
    return getCacheWarmingDelayMs(ttlMs);
}

/** Warming during a tool wait never goes on past this long after the real request that started it. */
export const MAX_AGE_MS = 30 * 60_000;
/** Chance of a real request in the next interval after a tool call: the run goes on when the tool ends. */
export const TOOL_HAZARD = 0.9;

/** Baseline probability of a follow-up within the first 5 idle minutes. */
export const IDLE_BASE_PROBABILITY_5M = 0.15;
/** Inactivity half-life for the idle continuation hazard rate. */
export const IDLE_HALF_LIFE_MS = 30 * 60_000;
/** Minimum expected dollar savings required for an idle Auto refresh. */
export const IDLE_MIN_EXPECTED_SAVINGS = 0.01;
/** Hard age ceiling for idle Auto warming on short-TTL (<= 10m) caches. */
export const IDLE_AUTO_MAX_AGE_SHORT_MS = 2 * 60 * 60_000;
/** Hard age ceiling for idle Auto warming on long-TTL (> 10m) caches. */
export const IDLE_AUTO_MAX_AGE_LONG_MS = 4 * 60 * 60_000;
/** Global cap on simultaneously in-flight idle warm requests. */
export const MAX_CONCURRENT_IDLE_WARMS = 2;

export type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type Decision = {
    action: "warm" | "stop";
    warmCost: number;
    missCost: number;
    hazard: number;
    expectedSavings: number;
};

/** Dollars. `rates` are per million tokens, as `Model.cost` is. */
export function decide(input: {
    promptTokens: number;
    rates: Rates;
    /** What a cache write costs per million tokens for the tier in use (the 1h tier costs more than the 5m tier). */
    writeRate: number;
    hazard: number;
}): Decision {
    const { promptTokens, rates, writeRate, hazard } = input;
    const warmCost = (promptTokens * rates.cacheRead + rates.output) / 1e6;
    const missCost = (promptTokens * (writeRate - rates.cacheRead)) / 1e6;
    const expectedSavings = hazard * missCost - warmCost;

    return {
        action: expectedSavings > 0 ? "warm" : "stop",
        warmCost,
        missCost,
        hazard,
        expectedSavings,
    };
}

/** Whether a one-token replay leaves the cache entry alone: budget-based thinking would change `budget_tokens`. */
export function isReplayable(model: Model<Api>, options: SimpleStreamOptions | undefined): boolean {
    return isCacheWarmingReplayable(model, options);
}

/** APIs supported by the positive idle prompt-cache warming contract. */
export const SUPPORTED_IDLE_WARM_APIS: ReadonlySet<Api> = new Set(["anthropic-messages"]);
/** Providers supported by the positive idle prompt-cache warming contract. */
export const SUPPORTED_IDLE_WARM_PROVIDERS: ReadonlySet<string> = new Set(["anthropic"]);

const ALLOWED_ANTHROPIC_PAYLOAD_KEYS = new Set([
    "model",
    "messages",
    "max_tokens",
    "stream",
    "betas",
    "system",
    "temperature",
    "top_p",
    "top_k",
    "stop_sequences",
    "tools",
    "tool_choice",
    "thinking",
    "output_config",
    "metadata",
    "fallbacks",
    "service_tier",
    "cache_control",
]);

const ALLOWED_ANTHROPIC_TOOL_KEYS = new Set([
    "type",
    "name",
    "description",
    "input_schema",
    "cache_control",
    "eager_input_streaming",
    "strict",
    "defer_loading",
]);

const ALLOWED_ANTHROPIC_BLOCK_TYPES = new Set([
    "text",
    "image",
    "thinking",
    "redacted_thinking",
    "tool_use",
    "tool_result",
    "tool_addition",
    "tool_removal",
]);

const SUBSCRIPTION_BETA_PREFIXES = ["oauth-", "claude-code-"] as const;
const SERVER_TOOL_BETA_PREFIXES = [
    "mcp-client-",
    "code-execution-",
    "computer-use-",
    "web-search-",
    "web-fetch-",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Whether `baseUrl` points strictly at Anthropic's direct Messages API origin (`https://api.anthropic.com`). */
export function isDirectAnthropicUrl(baseUrl: string | undefined): boolean {
    if (baseUrl === undefined || baseUrl === "") {
        return false;
    }

    try {
        const url = new URL(baseUrl);

        return (
            url.protocol === "https:" &&
            url.hostname === "api.anthropic.com" &&
            (url.port === "" || url.port === "443") &&
            (url.pathname === "" || url.pathname === "/") &&
            url.search === "" &&
            url.hash === "" &&
            url.username === "" &&
            url.password === ""
        );
    } catch {
        return false;
    }
}

function hasClaudeCodeSystemBlock(record: Record<string, unknown>): boolean {
    if (isClaudeCodeRequest(record)) {
        return true;
    }

    if (!Array.isArray(record.system)) {
        return false;
    }

    return record.system.some((block) => {
        if (!isPlainObject(block) || typeof block.text !== "string") {
            return false;
        }

        return (
            block.text.startsWith("You are Claude Code") ||
            block.text.startsWith("x-anthropic-billing-header:")
        );
    });
}

function isSafeAnthropicClientTool(tool: unknown): boolean {
    if (!isPlainObject(tool)) {
        return false;
    }

    if (tool.type !== undefined && tool.type !== "custom") {
        return false;
    }

    if (typeof tool.name !== "string" || tool.name.length === 0) {
        return false;
    }

    if (!isPlainObject(tool.input_schema)) {
        return false;
    }

    for (const [key, value] of Object.entries(tool)) {
        if (value !== undefined && !ALLOWED_ANTHROPIC_TOOL_KEYS.has(key)) {
            return false;
        }
    }

    return true;
}

/**
 * Inspect the final shaped provider payload before idle replay under a strict positive Anthropic Messages contract.
 * Returns a human-readable reason when the payload is unsupported or unsafe to replay; `undefined` when safe.
 */
export function hasUnsafeWarmPayload(payload: unknown, api?: Api): string | undefined {
    if (api !== undefined && !SUPPORTED_IDLE_WARM_APIS.has(api)) {
        return "Idle warming is not supported for this model API";
    }

    if (!isPlainObject(payload)) {
        return "Request payload could not be verified";
    }

    // OAuth Claude Code subscription tokens (including ANTHROPIC_OAUTH_TOKEN env) inject the Claude Code identity block.
    if (hasClaudeCodeSystemBlock(payload)) {
        return "Subscription or flat-rate providers are not kept warm";
    }

    if (
        payload.previous_response_id !== undefined ||
        payload.store === true ||
        payload.thread !== undefined ||
        payload.conversation !== undefined ||
        payload.container !== undefined
    ) {
        return "Request uses provider continuation state";
    }

    if (payload.mcp_servers !== undefined) {
        return "Request includes provider MCP servers";
    }

    if (
        typeof payload.model !== "string" ||
        payload.model.length === 0 ||
        !Array.isArray(payload.messages)
    ) {
        return "Request payload could not be verified";
    }

    for (const [key, value] of Object.entries(payload)) {
        if (value !== undefined && !ALLOWED_ANTHROPIC_PAYLOAD_KEYS.has(key)) {
            return "Request includes unsupported provider parameters";
        }
    }

    if (payload.betas !== undefined) {
        if (!Array.isArray(payload.betas)) {
            return "Request payload could not be verified";
        }

        for (const beta of payload.betas) {
            if (typeof beta !== "string") {
                return "Request payload could not be verified";
            }

            if (SUBSCRIPTION_BETA_PREFIXES.some((prefix) => beta.startsWith(prefix))) {
                return "Subscription or flat-rate providers are not kept warm";
            }

            if (SERVER_TOOL_BETA_PREFIXES.some((prefix) => beta.startsWith(prefix))) {
                return "Request includes provider-side tools";
            }
        }
    }

    if (payload.thinking !== undefined) {
        if (
            !isPlainObject(payload.thinking) ||
            (payload.thinking.type !== "disabled" && payload.thinking.type !== "adaptive")
        ) {
            return "Request cannot be safely replayed";
        }
    }

    if (payload.tools !== undefined) {
        if (!Array.isArray(payload.tools)) {
            return "Request payload could not be verified";
        }

        for (const tool of payload.tools) {
            if (!isSafeAnthropicClientTool(tool)) {
                return "Request includes provider-side tools";
            }
        }
    }

    for (const message of payload.messages) {
        if (
            !isPlainObject(message) ||
            (message.role !== "user" && message.role !== "assistant" && message.role !== "system")
        ) {
            return "Request payload could not be verified";
        }

        if (typeof message.content === "string") {
            continue;
        }

        if (!Array.isArray(message.content)) {
            return "Request payload could not be verified";
        }

        for (const block of message.content) {
            if (!isPlainObject(block) || typeof block.type !== "string") {
                return "Request payload could not be verified";
            }

            if (!ALLOWED_ANTHROPIC_BLOCK_TYPES.has(block.type)) {
                return "Request includes provider-side tools";
            }

            if (block.type === "tool_addition") {
                if (
                    !isPlainObject(block.tool) ||
                    block.tool.type !== "tool_definition" ||
                    !isSafeAnthropicClientTool(block.tool.definition)
                ) {
                    return "Request includes provider-side tools";
                }
            }
        }
    }

    return undefined;
}

/**
 * Positive fail-closed eligibility check for idle replay: only direct Anthropic Messages API-key models whose request
 * options are safely replayable may be warmed while idle.
 */
export function idleReplayProblem(
    model: Model<Api>,
    options: SimpleStreamOptions | undefined,
): string | undefined {
    if (!SUPPORTED_IDLE_WARM_APIS.has(model.api)) {
        return "Idle warming is not supported for this model API";
    }

    if (!SUPPORTED_IDLE_WARM_PROVIDERS.has(model.provider)) {
        return "Idle warming is only supported for direct Anthropic API-key models";
    }

    if (!isDirectAnthropicUrl(model.baseUrl)) {
        return "Idle warming is only supported for direct Anthropic API-key models";
    }

    if (!isCacheWarmingReplayable(model, options)) {
        return "Request cannot be safely replayed";
    }

    return undefined;
}

/** Whether a model and request options satisfy the positive idle warming replay contract. */
export function isIdleReplayable(
    model: Model<Api>,
    options: SimpleStreamOptions | undefined,
): boolean {
    return idleReplayProblem(model, options) === undefined;
}

function priceTokens(
    model: Model<Api>,
    tokens: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        cacheWrite1h?: number;
    },
): number {
    const usage: Usage = {
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cacheRead,
        cacheWrite: tokens.cacheWrite,
        ...(tokens.cacheWrite1h === undefined ? {} : { cacheWrite1h: tokens.cacheWrite1h }),
        totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    return calculateCost(model, usage).total;
}

export type IdleCosts = {
    cachedPrefix: number;
    uncachedSuffix: number;
    isLongTier: boolean;
    warmCost: number;
    hitPrefixCost: number;
    coldPrefixCost: number;
    missCost: number;
    worstCaseCost: number;
    economicsAvailable: boolean;
};

/**
 * Compute tier- and suffix-accurate dollar costs for one idle warm refresh using `pi-ai`'s `calculateCost` (honoring
 * `model.cost.tiers` and 1h `cacheWrite1h` pricing).
 */
export function computeIdleCosts(
    model: Model<Api>,
    usage: AssistantMessage["usage"],
    options: SimpleStreamOptions | undefined,
): IdleCosts {
    const cachedPrefix = Math.max(0, (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0));
    const uncachedSuffix = Math.max(0, usage.input ?? 0);
    const retention =
        options?.cacheRetention ??
        ((options?.env?.PI_CACHE_RETENTION ?? process.env.PI_CACHE_RETENTION) === "long"
            ? "long"
            : "short");
    const isLongTier =
        (usage.cacheWrite1h ?? 0) > 0 ||
        (retention === "long" &&
            model.api === "anthropic-messages" &&
            model.cost.cacheWrite > 0 &&
            (model.compat as { supportsLongCacheRetention?: boolean } | undefined)
                ?.supportsLongCacheRetention !== false &&
            model.promptCache?.long !== undefined);
    const minWarmOutputTokens = model.api === "openai-responses" ? 16 : 1;
    const warmCost = priceTokens(model, {
        input: uncachedSuffix,
        output: minWarmOutputTokens,
        cacheRead: cachedPrefix,
        cacheWrite: 0,
    });
    const hitPrefixCost = priceTokens(model, {
        input: uncachedSuffix,
        output: 0,
        cacheRead: cachedPrefix,
        cacheWrite: 0,
    });
    const coldTokens = isLongTier
        ? {
              input: uncachedSuffix,
              output: 0,
              cacheRead: 0,
              cacheWrite: cachedPrefix,
              cacheWrite1h: cachedPrefix,
          }
        : model.cost.cacheWrite > 0
          ? {
                input: uncachedSuffix,
                output: 0,
                cacheRead: 0,
                cacheWrite: cachedPrefix,
            }
          : {
                input: uncachedSuffix + cachedPrefix,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
            };
    const coldPrefixCost = priceTokens(model, coldTokens);
    const missCost = Math.max(0, coldPrefixCost - hitPrefixCost);
    const worstCaseCost = priceTokens(model, { ...coldTokens, output: minWarmOutputTokens });
    const economicsAvailable =
        cachedPrefix > 0 &&
        warmCost > 0 &&
        missCost > 0 &&
        Number.isFinite(warmCost) &&
        Number.isFinite(missCost) &&
        Number.isFinite(worstCaseCost);

    return {
        cachedPrefix,
        uncachedSuffix,
        isLongTier,
        warmCost,
        hitPrefixCost,
        coldPrefixCost,
        missCost,
        worstCaseCost,
        economicsAvailable,
    };
}

/** Decaying probability of a follow-up arriving during the next `intervalMs` after `idleAgeMs` of inactivity. */
export function idleReturnProbability(idleAgeMs: number, intervalMs: number): number {
    const lambda0 = -Math.log(1 - IDLE_BASE_PROBABILITY_5M) / 300_000;
    const decay = Math.pow(2, -Math.max(0, idleAgeMs) / IDLE_HALF_LIFE_MS);
    const dt = Math.min(Math.max(1, intervalMs), 3_600_000);

    return 1 - Math.exp(-lambda0 * decay * dt);
}

export type IdleAutoDecision = {
    action: "warm" | "stop";
    reason?: string;
    costs: IdleCosts;
    probability: number;
    expectedSavings: number;
};

/** Transparent marginal EV, spending-guardrail, and hard-age decision for one idle Auto refresh interval. */
export function decideIdleAuto(input: {
    model: Model<Api>;
    usage: AssistantMessage["usage"];
    options: SimpleStreamOptions | undefined;
    idleAgeMs: number;
    intervalMs: number;
    spentSoFar: number;
    ttlMs?: number;
}): IdleAutoDecision {
    const costs = computeIdleCosts(input.model, input.usage, input.options);
    const probability = idleReturnProbability(input.idleAgeMs, input.intervalMs);
    const expectedSavings = probability * costs.missCost - costs.warmCost;

    if (costs.cachedPrefix === 0) {
        return {
            action: "stop",
            reason: "Last response did not populate a prompt cache",
            costs,
            probability,
            expectedSavings,
        };
    }

    if (!costs.economicsAvailable) {
        return {
            action: "stop",
            reason: "Model cache pricing unavailable",
            costs,
            probability,
            expectedSavings,
        };
    }

    const ttlMs = input.ttlMs ?? getPromptCacheTtlMs(input.model, input.options);
    const maxAge =
        ttlMs !== undefined && ttlMs > 600_000
            ? IDLE_AUTO_MAX_AGE_LONG_MS
            : IDLE_AUTO_MAX_AGE_SHORT_MS;

    if (input.idleAgeMs >= maxAge) {
        return {
            action: "stop",
            reason: "Auto time limit reached",
            costs,
            probability,
            expectedSavings,
        };
    }

    if (input.spentSoFar + costs.warmCost > costs.missCost) {
        return {
            action: "stop",
            reason: "Idle spend reached one cold-cache rewrite",
            costs,
            probability,
            expectedSavings,
        };
    }

    if (expectedSavings < IDLE_MIN_EXPECTED_SAVINGS) {
        return {
            action: "stop",
            reason: "No longer expected to save money",
            costs,
            probability,
            expectedSavings,
        };
    }

    return {
        action: "warm",
        costs,
        probability,
        expectedSavings,
    };
}

function ttlMsOf(model: Model<Api>, options: SimpleStreamOptions | undefined): number | undefined {
    return getPromptCacheTtlMs(model, options);
}

type Entry = {
    model: Model<Api>;
    context: TranscriptContext;
    options: SimpleStreamOptions;
    promptTokens: number;
    ttlMs: number;
    payloadHash: string;
    /** The conversation this session belongs to, once known. */
    conversationId?: number;
    warms: number;
    spent: number;
    /** When the real request ended; the age cap counts from here, not from a refresh. */
    endedAt: number;
    /** When the next refresh should go out; a refresh later than the slack after it would pay a full rewrite. */
    dueAt: number;
    timer?: ReturnType<typeof setTimeout>;
    abort?: AbortController;
    deadline?: ReturnType<typeof setTimeout>;
    account?: WarmAccount;
};

type IdleCandidate = {
    model: Model<Api>;
    context: TranscriptContext;
    options: SimpleStreamOptions | undefined;
    usage: AssistantMessage["usage"];
    ttlMs: number | undefined;
    payloadHash: string | undefined;
    unsafeReason: string | undefined;
    endedAt: number;
    signInEpoch: number | undefined;
    sessionId: string;
};

type IdleEntry = {
    spellId: number;
    model: Model<Api>;
    context: TranscriptContext;
    options: SimpleStreamOptions;
    usage: AssistantMessage["usage"];
    costs: IdleCosts;
    ttlMs: number;
    payloadHash: string;
    signInEpoch: number | undefined;
    /** When the last genuine clean answer ended; never reset by refreshes. */
    endedAt: number;
    /** Hard countdown or Auto age cap epoch ms. */
    untilAt: number;
    /** Scheduled refresh epoch ms (used for sleep/late-timer slack). */
    dueAt: number;
    warms: number;
    spent: number;
    timer?: ReturnType<typeof setTimeout>;
    abort?: AbortController;
    deadline?: ReturnType<typeof setTimeout>;
    account: WarmAccount;
};

type IdleRecord = {
    spellId?: number;
    state: SessionIdleWarmState;
    reason?: string;
    warms: number;
    spent: number;
};

export type IdleEligibility = { eligible: true } | { eligible: false; reason: string };

export type WarmAccount = {
    /** Check the captured payer's current spend limits immediately before each warm. */
    check: (phase?: "toolWait" | "idle") => boolean;
    /** Atomically reserve worst-case spend before dispatching an idle warm. */
    reserve?: (amount: number) => (() => void) | undefined;
    /** Count even failed, aborted, or superseded responses when the provider reports usage. */
    recordUsage: (message: AssistantMessage) => Promise<void>;
};

export type KeeperStatus = { warming: number; warms: number; spent: number };
export type KeeperDeps = {
    now?: () => number;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
    log?: (line: string) => void;
    /** The conversation that sends requests under a provider session id, so `runEnded` can find its warm. */
    conversationOf?: (sessionId: string) => Promise<number | undefined>;
    /** Whether a conversation is in a run now. */
    isRunning?: (conversationId: number) => boolean;
    /** Capture who pays for this run, with its spend check and usage recorder. */
    accountFor?: (conversationId: number) => WarmAccount | undefined;
    /** True turns the keeper off. Read at each decision. */
    disabled?: () => boolean;
    /** Global default idle mode (used by `idleSummary()` when no mode argument is supplied). */
    globalIdleMode?: () => IdleWarmMode;
    /** Resolve a conversation's stored override and effective idle warm mode. */
    idlePolicyOf?: (conversationId: number) => {
        override: SessionIdleWarmMode;
        effective: IdleWarmMode;
    };
    /** App-level eligibility checks (ordinary session, owner-paid, non-OAuth/flat-rate, etc.). */
    idleEligibility?: (input: {
        conversationId: number;
        provider: string;
        modelId: string;
        api: Api;
        baseUrl?: string;
    }) => IdleEligibility;
    /** True when a shared provider or model limit gate is closed (idle warming yields without probing). */
    isLimited?: (provider: string, modelId: string) => boolean;
    /** Provider sign-in epoch, so auth changes immediately invalidate active idle warming. */
    signInEpoch?: (provider: string) => number;
    /** Deterministic jitter source in `[-1, 1]`, defaulting to `Math.random() * 2 - 1`. */
    jitter?: () => number;
    /** Called when idle warming state changes for a conversation (or globally when undefined). */
    onIdleChanged?: (conversationId?: number) => void;
};

type OptionalKeeperDeps =
    | "conversationOf"
    | "isRunning"
    | "accountFor"
    | "globalIdleMode"
    | "idlePolicyOf"
    | "idleEligibility"
    | "isLimited"
    | "signInEpoch"
    | "onIdleChanged";

export class CacheKeeper {
    readonly #deps: Required<Omit<KeeperDeps, OptionalKeeperDeps>> &
        Pick<KeeperDeps, OptionalKeeperDeps>;
    readonly #entries = new Map<string, Entry>();
    readonly #requests = new Map<string, { conversationId?: number; startedSeq: number }>();
    readonly #sessionConversations = new Map<string, number>();
    readonly #idleEntries = new Map<number, IdleEntry>();
    readonly #idleCandidates = new Map<number, IdleCandidate>();
    readonly #pendingIdleCandidates = new Map<
        string,
        { candidate: IdleCandidate; startedSeq: number }
    >();
    readonly #recentCleanRunEnd = new Map<number, number>();
    readonly #lastUncleanEndSeq = new Map<number, number>();
    readonly #idleStatus = new Map<number, IdleRecord>();
    readonly #suppressedIdle = new Set<number>();
    readonly #pending = new Set<Promise<void>>();
    #underlying: StreamSimple | undefined;
    #closed = false;
    #warms = 0;
    #spent = 0;
    #idleWarms = 0;
    #idleSpent = 0;
    #activeIdleInFlight = 0;
    #nextSpellId = 1;
    #lifecycleSeq = 1;

    constructor(deps: KeeperDeps = {}) {
        this.#deps = {
            now: Date.now,
            setTimer: (fn, ms) => {
                const timer = setTimeout(fn, ms);

                timer.unref();

                return timer;
            },
            clearTimer: clearTimeout,
            log: () => {},
            disabled: () => process.env.PI_POCKET_CACHE_KEEPER === "off",
            jitter: () => Math.random() * 2 - 1,
            ...deps,
        };
    }

    status(): KeeperStatus {
        return {
            warming: this.#entries.size + this.#idleEntries.size,
            warms: this.#warms + this.#idleWarms,
            spent: this.#spent + this.#idleSpent,
        };
    }

    idleSummary(mode?: IdleWarmMode): GlobalIdleWarmStatus {
        return {
            mode: mode ?? this.#deps.globalIdleMode?.() ?? "off",
            warming: this.#idleEntries.size,
            warms: this.#idleWarms,
            spent: this.#idleSpent,
        };
    }

    sessionIdleStatus(conversationId: number): SessionIdleWarmStatus {
        const policy = this.#deps.idlePolicyOf?.(conversationId) ?? {
            override: "inherit" as const,
            effective: "off" as const,
        };
        const active = this.#idleEntries.get(conversationId);

        if (active !== undefined) {
            return {
                override: policy.override,
                effective: policy.effective,
                state: "warming",
                warms: active.warms,
                spent: active.spent,
                nextAt: active.dueAt,
                untilAt: active.untilAt,
            };
        }

        const record = this.#idleStatus.get(conversationId);

        if (policy.effective === "off") {
            return {
                override: policy.override,
                effective: policy.effective,
                state: "off",
                warms: record?.warms ?? 0,
                spent: record?.spent ?? 0,
            };
        }

        if (record !== undefined && (record.state === "stopped" || record.state === "ineligible")) {
            return {
                override: policy.override,
                effective: policy.effective,
                state: record.state,
                ...(record.reason === undefined ? {} : { reason: record.reason }),
                warms: record.warms,
                spent: record.spent,
            };
        }

        return {
            override: policy.override,
            effective: policy.effective,
            state: "ready",
            warms: record?.warms ?? 0,
            spent: record?.spent ?? 0,
        };
    }

    /** Shutdown: no warm goes out after this. */
    async close(): Promise<void> {
        this.#closed = true;
        this.#requests.clear();
        this.#idleCandidates.clear();
        this.#pendingIdleCandidates.clear();
        this.#recentCleanRunEnd.clear();

        for (const key of [...this.#entries.keys()]) {
            this.#drop(key);
        }

        for (const [id, entry] of [...this.#idleEntries]) {
            this.#stopIdleEntry(id, entry, "Server shutting down");
        }

        // Keep the usage listener and storage open until aborted responses have been counted.
        await Promise.allSettled([...this.#pending]);
    }

    /** Install before request shaping, so this callback sees its final output at the adapter boundary. */
    installPayloadObserver(models: { streamSimple: StreamSimple }): void {
        const underlying = models.streamSimple.bind(models);

        models.streamSimple = (model, context, options) => {
            const observe = (options as ObservedOptions | undefined)?.[FINAL_PAYLOAD];

            if (observe === undefined) {
                return underlying(model, context, options);
            }

            return underlying(model, context, {
                ...options,
                onPayload: async (payload, payloadModel) => {
                    const shaped = await options?.onPayload?.(payload, payloadModel);

                    observe(shaped === undefined ? payload : shaped);

                    return shaped;
                },
            });
        };
    }

    install(models: { streamSimple: StreamSimple }): void {
        const underlying = models.streamSimple.bind(models);

        this.#underlying = underlying;
        models.streamSimple = (model, context, options) =>
            this.#stream(underlying, model, context, options);
    }

    #onRealRequestStart(conversationId: number): void {
        const hadEntry = this.#idleEntries.has(conversationId);
        const hadStatus = this.#idleStatus.has(conversationId);

        this.#suppressedIdle.delete(conversationId);
        this.#idleCandidates.delete(conversationId);
        this.#recentCleanRunEnd.delete(conversationId);
        this.#idleStatus.delete(conversationId);

        const active = this.#idleEntries.get(conversationId);

        if (active !== undefined) {
            this.#clearIdleEntryTimers(active);
            active.abort?.abort();
            this.#idleEntries.delete(conversationId);
        }

        if (hadEntry || hadStatus) {
            this.#deps.onIdleChanged?.(conversationId);
        }
    }

    /** A new run started: immediately yield/cancel any active idle warming before the model call begins. */
    runStarted(conversationId: number): void {
        this.#onRealRequestStart(conversationId);
    }

    /** Forget cached provider-session mappings when a conversation is deleted/removed. */
    forgetConversation(conversationId: number): void {
        this.invalidate(conversationId, "Session removed");
        this.#idleStatus.delete(conversationId);
        this.#suppressedIdle.delete(conversationId);
        this.#recentCleanRunEnd.delete(conversationId);
        this.#lastUncleanEndSeq.delete(conversationId);

        for (const [key, id] of [...this.#sessionConversations]) {
            if (id === conversationId) {
                this.#sessionConversations.delete(key);
            }
        }
    }

    #stream(
        underlying: StreamSimple,
        model: Model<Api>,
        context: TranscriptContext,
        options: SimpleStreamOptions | undefined,
    ): AssistantMessageEventStream {
        const key = options?.sessionId;
        const ttlMs = ttlMsOf(model, options);
        const idleEnabled = this.#deps.idlePolicyOf !== undefined;

        // Without a session id, or explicitly uncached (`cacheRetention: "none"`, e.g. titles/compaction), leave
        // existing tool-wait and idle entries untouched so auxiliary calls never clobber real runs or suppression.
        if (
            key === undefined ||
            options?.cacheRetention === "none" ||
            (ttlMs === undefined && !idleEnabled)
        ) {
            return underlying(model, context, options);
        }

        const delay = ttlMs === undefined ? undefined : refreshDelayMs(ttlMs);
        const toolWaitEligible =
            !this.#closed &&
            !this.#deps.disabled() &&
            isReplayable(model, options) &&
            delay !== undefined &&
            delay < MAX_AGE_MS;
        const idleObservable =
            !this.#closed &&
            !this.#deps.disabled() &&
            idleEnabled &&
            ttlMs !== undefined &&
            idleReplayProblem(model, options) === undefined;
        let fingerprint: string | undefined;
        let unsafeReason: string | undefined;
        const observed: ObservedOptions = {
            ...options,
            [FINAL_PAYLOAD]: (payload) => {
                unsafeReason = hasUnsafeWarmPayload(payload, model.api);

                try {
                    fingerprint = payloadHash(payload);
                } catch {
                    // A payload we cannot compare can serve the real request, but must never be warmed.
                    fingerprint = undefined;
                }
            },
        };
        const stream = underlying(
            model,
            context,
            toolWaitEligible || idleObservable ? observed : options,
        );

        // A real request that writes the cache replaces the tool-wait entry; unknown-TTL calls leave it alone.
        if (ttlMs !== undefined) {
            this.#drop(key);
        }

        this.#pendingIdleCandidates.delete(key);

        const knownConversation = this.#sessionConversations.get(key);

        if (knownConversation !== undefined && idleEnabled) {
            this.#onRealRequestStart(knownConversation);
        }

        const startedSeq = ++this.#lifecycleSeq;
        const request: { conversationId?: number; startedSeq: number } =
            knownConversation === undefined
                ? { startedSeq }
                : { conversationId: knownConversation, startedSeq };

        this.#requests.set(key, request);
        void this.#deps.conversationOf?.(key).then(
            (id) => {
                if (id === undefined) {
                    return;
                }

                const wasUnknown = request.conversationId === undefined;

                this.#sessionConversations.set(key, id);
                request.conversationId = id;

                if (wasUnknown && idleEnabled && this.#requests.get(key) === request) {
                    this.#onRealRequestStart(id);
                }
            },
            () => {},
        );
        void stream.result().then(
            (message) => {
                if (this.#requests.get(key) !== request) {
                    return;
                }

                this.#requests.delete(key);
                this.#onSettled(
                    key,
                    model,
                    context,
                    options,
                    message,
                    fingerprint,
                    unsafeReason,
                    request.conversationId,
                    request.startedSeq,
                );
            },
            () => {
                if (this.#requests.get(key) === request) {
                    this.#requests.delete(key);
                }
            },
        );

        return stream;
    }

    #onSettled(
        key: string,
        model: Model<Api>,
        context: TranscriptContext,
        options: SimpleStreamOptions | undefined,
        message: AssistantMessage,
        fingerprint: string | undefined,
        unsafeReason: string | undefined,
        conversationId: number | undefined,
        startedSeq: number,
    ): void {
        if (message.stopReason === "stop" && this.#deps.idlePolicyOf !== undefined) {
            if (this.#closed) {
                return;
            }

            const candidate: IdleCandidate = {
                model,
                context,
                options,
                usage: message.usage,
                ttlMs: ttlMsOf(model, options),
                payloadHash: fingerprint,
                unsafeReason,
                endedAt: this.#deps.now(),
                signInEpoch: this.#deps.signInEpoch?.(model.provider),
                sessionId: key,
            };
            const resolvedId = conversationId ?? this.#sessionConversations.get(key);

            if (resolvedId !== undefined) {
                if ((this.#lastUncleanEndSeq.get(resolvedId) ?? 0) > startedSeq) {
                    return;
                }

                const cleanSeq = this.#recentCleanRunEnd.get(resolvedId);

                if (cleanSeq !== undefined && cleanSeq > startedSeq) {
                    this.#recentCleanRunEnd.delete(resolvedId);
                    this.#armIdle(resolvedId, candidate);
                } else {
                    this.#idleCandidates.set(resolvedId, candidate);
                }

                return;
            }

            if (this.#deps.conversationOf === undefined) {
                return;
            }

            const pendingEntry = { candidate, startedSeq };

            this.#pendingIdleCandidates.set(key, pendingEntry);
            void this.#deps.conversationOf(key).then(
                (id) => {
                    if (this.#pendingIdleCandidates.get(key) !== pendingEntry) {
                        return;
                    }

                    this.#pendingIdleCandidates.delete(key);

                    if (id === undefined) {
                        return;
                    }

                    this.#sessionConversations.set(key, id);

                    if ((this.#lastUncleanEndSeq.get(id) ?? 0) > startedSeq) {
                        return;
                    }

                    const cleanSeq = this.#recentCleanRunEnd.get(id);

                    if (cleanSeq !== undefined && cleanSeq > startedSeq) {
                        this.#recentCleanRunEnd.delete(id);

                        if (this.#deps.isRunning?.(id) !== true) {
                            this.#armIdle(id, candidate);
                        }
                    } else if (this.#deps.isRunning?.(id) !== false) {
                        this.#idleCandidates.set(id, candidate);
                    }
                },
                () => {
                    if (this.#pendingIdleCandidates.get(key) === pendingEntry) {
                        this.#pendingIdleCandidates.delete(key);
                    }
                },
            );

            return;
        }

        // Only a request that ended in a tool call is followed by another one soon.
        if (
            message.stopReason !== "toolUse" ||
            options === undefined ||
            fingerprint === undefined
        ) {
            return;
        }

        if (this.#closed || this.#deps.disabled() || !isReplayable(model, options)) {
            return;
        }

        const ttlMs = ttlMsOf(model, options);
        const usage = message.usage;
        const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
        const delay = ttlMs === undefined ? undefined : refreshDelayMs(ttlMs);

        // The first refresh must fall inside the cap: a longer cache outlives any wait the cap allows.
        if (
            ttlMs === undefined ||
            delay === undefined ||
            delay >= MAX_AGE_MS ||
            promptTokens === 0
        ) {
            return;
        }

        const now = this.#deps.now();
        const entry: Entry = {
            model,
            context,
            options,
            promptTokens,
            ttlMs,
            payloadHash: fingerprint,
            endedAt: now,
            dueAt: now + delay,
            warms: 0,
            spent: 0,
        };

        this.#entries.set(key, entry);
        this.#schedule(key, entry, delay);

        // Which conversation it is, so that the run's end can stop it. It still warms when this is not known.
        void this.#deps.conversationOf?.(key).then(
            (id) => {
                if (id === undefined || this.#entries.get(key) !== entry) {
                    return;
                }

                entry.conversationId = id;
                entry.account = this.#deps.accountFor?.(id);

                // The run ended before the lookup came back: its end was missed, so stop now.
                if (this.#deps.isRunning?.(id) === false) {
                    this.#drop(key);
                }
            },
            () => {},
        );
    }

    /** A run ended or was stopped: no request follows its last tool call; a clean end may arm idle warming. */
    runEnded(conversationId: number, options?: { clean?: boolean }): void {
        const endSeq = ++this.#lifecycleSeq;

        for (const [key, request] of this.#requests) {
            if (request.conversationId === conversationId) {
                this.#requests.delete(key);
            }
        }

        // An unresolved tool-wait lookup cannot prove which run owns the entry. Discard it rather than charge a later run.
        for (const [key, entry] of [...this.#entries]) {
            if (entry.conversationId === undefined || entry.conversationId === conversationId) {
                this.#drop(key);
            }
        }

        if (this.#deps.idlePolicyOf === undefined || this.#closed) {
            return;
        }

        const clean = options?.clean === true;
        const candidate = this.#idleCandidates.get(conversationId);

        this.#idleCandidates.delete(conversationId);

        if (!clean) {
            this.#lastUncleanEndSeq.set(conversationId, endSeq);
            this.#recentCleanRunEnd.delete(conversationId);

            for (const [key] of [...this.#pendingIdleCandidates]) {
                if (this.#sessionConversations.get(key) === conversationId) {
                    this.#pendingIdleCandidates.delete(key);
                }
            }

            const active = this.#idleEntries.get(conversationId);

            if (active !== undefined) {
                this.#stopIdleEntry(conversationId, active, "Run did not finish cleanly");
            }

            return;
        }

        if (candidate !== undefined) {
            this.#recentCleanRunEnd.delete(conversationId);
            this.#armIdle(conversationId, candidate);
        } else if (this.#pendingIdleCandidates.size > 0) {
            this.#recentCleanRunEnd.set(conversationId, endSeq);
        }
    }

    /** Stop active idle warming for one conversation and suppress rearming for this idle spell. */
    stopIdle(conversationId: number, reason = "Stopped"): boolean {
        this.#lastUncleanEndSeq.set(conversationId, ++this.#lifecycleSeq);
        this.#suppressedIdle.add(conversationId);
        this.#idleCandidates.delete(conversationId);
        this.#recentCleanRunEnd.delete(conversationId);

        for (const [key] of [...this.#pendingIdleCandidates]) {
            if (this.#sessionConversations.get(key) === conversationId) {
                this.#pendingIdleCandidates.delete(key);
            }
        }

        const entry = this.#idleEntries.get(conversationId);

        if (entry === undefined) {
            return false;
        }

        this.#stopIdleEntry(conversationId, entry, reason);

        return true;
    }

    /** Stop every active idle warm-up across all conversations (including independently overridden sessions). */
    stopAllIdle(reason = "Stopped all"): number {
        let stopped = 0;
        const ids = new Set<number>([
            ...this.#idleEntries.keys(),
            ...this.#idleCandidates.keys(),
            ...this.#recentCleanRunEnd.keys(),
        ]);

        this.#pendingIdleCandidates.clear();

        for (const id of ids) {
            if (this.stopIdle(id, reason)) {
                stopped++;
            }
        }

        if (stopped > 0) {
            this.#deps.onIdleChanged?.();
        }

        return stopped;
    }

    /** Invalidate a session's idle warming on state changes (model/payer/auth/permission/compaction/archive/delete). */
    invalidate(conversationId: number, reason = "Stopped"): void {
        this.stopIdle(conversationId, reason);
    }

    /** Invalidate every active or pending idle warm-up for a provider (e.g. sign-in or sign-out). */
    invalidateProvider(provider: string, reason = "Provider sign-in changed"): void {
        for (const [id, entry] of [...this.#idleEntries]) {
            if (entry.model.provider === provider) {
                this.invalidate(id, reason);
            }
        }

        for (const [id, candidate] of [...this.#idleCandidates]) {
            if (candidate.model.provider === provider) {
                this.#idleCandidates.delete(id);
                this.#suppressedIdle.add(id);
            }
        }

        for (const [key, pending] of [...this.#pendingIdleCandidates]) {
            if (pending.candidate.model.provider === provider) {
                this.#pendingIdleCandidates.delete(key);
            }
        }
    }

    /** Re-evaluate active idle warm-ups after a policy, limit, auth, or budget change. Never wakes dormant sessions. */
    policyChanged(conversationId?: number): void {
        const targets =
            conversationId === undefined ? [...this.#idleEntries.keys()] : [conversationId];
        const now = this.#deps.now();

        for (const id of targets) {
            const entry = this.#idleEntries.get(id);

            if (entry === undefined) {
                continue;
            }

            if (this.#deps.disabled()) {
                this.#stopIdleEntry(id, entry, "Cache keeper is disabled");

                continue;
            }

            const policy = this.#deps.idlePolicyOf?.(id);

            if (policy === undefined || policy.effective === "off") {
                this.#stopIdleEntry(id, entry, "Turned off");

                continue;
            }

            const eligibility = this.#deps.idleEligibility?.({
                conversationId: id,
                provider: entry.model.provider,
                modelId: entry.model.id,
                api: entry.model.api,
                baseUrl: entry.model.baseUrl,
            });

            if (eligibility !== undefined && !eligibility.eligible) {
                this.#stopIdleEntry(id, entry, eligibility.reason, "ineligible");

                continue;
            }

            if (this.#deps.isLimited?.(entry.model.provider, entry.model.id) === true) {
                this.#stopIdleEntry(id, entry, "Provider is rate-limited");

                continue;
            }

            if (!entry.account.check("idle")) {
                this.#stopIdleEntry(id, entry, "Spend limit reached");

                continue;
            }

            if (typeof policy.effective === "object") {
                const nextUntil = entry.endedAt + policy.effective.minutes * 60_000;

                entry.untilAt = nextUntil;

                if (now >= nextUntil) {
                    this.#stopIdleEntry(id, entry, "Time limit reached");

                    continue;
                }

                if (entry.abort === undefined && entry.dueAt >= nextUntil) {
                    this.#stopIdleEntry(id, entry, "Window completed");

                    continue;
                }

                this.#rescheduleIdleDeadline(id, entry, now);
                this.#deps.onIdleChanged?.(id);

                continue;
            }

            const maxAge =
                entry.ttlMs > 600_000 ? IDLE_AUTO_MAX_AGE_LONG_MS : IDLE_AUTO_MAX_AGE_SHORT_MS;
            const nextUntil = entry.endedAt + maxAge;

            entry.untilAt = nextUntil;

            if (now >= nextUntil) {
                this.#stopIdleEntry(id, entry, "Auto time limit reached");

                continue;
            }

            if (entry.abort === undefined && entry.dueAt >= nextUntil) {
                this.#stopIdleEntry(id, entry, "Window completed");

                continue;
            }

            const delay = refreshDelayMs(entry.ttlMs);

            if (delay !== undefined) {
                const decision = decideIdleAuto({
                    model: entry.model,
                    usage: entry.usage,
                    options: entry.options,
                    idleAgeMs: Math.max(0, entry.dueAt - entry.endedAt),
                    intervalMs: delay,
                    spentSoFar: entry.spent,
                    ttlMs: entry.ttlMs,
                });

                if (decision.action === "stop") {
                    this.#stopIdleEntry(
                        id,
                        entry,
                        decision.reason ?? "No longer expected to save money",
                    );

                    continue;
                }
            }

            this.#rescheduleIdleDeadline(id, entry, now);
            this.#deps.onIdleChanged?.(id);
        }

        this.#deps.onIdleChanged?.(conversationId);
    }

    // ─── Idle warming internals ─────────────────────────────────────────────

    #setIdleStatus(conversationId: number, record: IdleRecord): void {
        this.#idleStatus.set(conversationId, record);
        this.#deps.onIdleChanged?.(conversationId);
    }

    #rejectIdle(
        conversationId: number,
        reason: string,
        state: "ineligible" | "stopped" = "ineligible",
    ): void {
        this.#setIdleStatus(conversationId, { state, reason, warms: 0, spent: 0 });
    }

    #armIdle(conversationId: number, candidate: IdleCandidate): void {
        if (this.#closed || this.#suppressedIdle.has(conversationId)) {
            return;
        }

        const policy = this.#deps.idlePolicyOf?.(conversationId);

        if (policy === undefined || policy.effective === "off") {
            this.#setIdleStatus(conversationId, { state: "off", warms: 0, spent: 0 });

            return;
        }

        if (this.#deps.disabled()) {
            return this.#rejectIdle(conversationId, "Cache keeper is disabled");
        }

        const eligibility = this.#deps.idleEligibility?.({
            conversationId,
            provider: candidate.model.provider,
            modelId: candidate.model.id,
            api: candidate.model.api,
            baseUrl: candidate.model.baseUrl,
        });

        if (eligibility !== undefined && !eligibility.eligible) {
            return this.#rejectIdle(conversationId, eligibility.reason);
        }

        if (candidate.options?.cacheRetention === "none") {
            return this.#rejectIdle(conversationId, "Prompt caching is off for this request");
        }

        const replayProblem = idleReplayProblem(candidate.model, candidate.options);

        if (replayProblem !== undefined) {
            return this.#rejectIdle(conversationId, replayProblem);
        }

        const delay =
            candidate.ttlMs === undefined ? undefined : getCacheWarmingDelayMs(candidate.ttlMs);

        if (candidate.ttlMs === undefined || delay === undefined) {
            return this.#rejectIdle(conversationId, "Cache lifetime unknown for this model");
        }

        if (candidate.unsafeReason !== undefined) {
            return this.#rejectIdle(conversationId, candidate.unsafeReason);
        }

        if (candidate.payloadHash === undefined || candidate.options === undefined) {
            return this.#rejectIdle(conversationId, "Request payload could not be verified");
        }

        const costs = computeIdleCosts(candidate.model, candidate.usage, candidate.options);

        if (costs.cachedPrefix === 0) {
            return this.#rejectIdle(
                conversationId,
                "Last response did not populate a prompt cache",
            );
        }

        if (!costs.economicsAvailable) {
            return this.#rejectIdle(conversationId, "Model cache pricing unavailable");
        }

        const account = this.#deps.accountFor?.(conversationId);

        if (account === undefined) {
            return this.#rejectIdle(
                conversationId,
                "Spend accounting unavailable for this session",
            );
        }

        if (!account.check("idle")) {
            return this.#rejectIdle(conversationId, "Spend limit reached", "stopped");
        }

        const now = this.#deps.now();
        let untilAt: number;

        if (typeof policy.effective === "object") {
            untilAt = candidate.endedAt + policy.effective.minutes * 60_000;

            if (now + delay >= untilAt) {
                return this.#rejectIdle(
                    conversationId,
                    "Cache lifetime already covers the requested window",
                    "stopped",
                );
            }
        } else {
            const maxAge =
                candidate.ttlMs > 600_000 ? IDLE_AUTO_MAX_AGE_LONG_MS : IDLE_AUTO_MAX_AGE_SHORT_MS;

            untilAt = candidate.endedAt + maxAge;

            const decision = decideIdleAuto({
                model: candidate.model,
                usage: candidate.usage,
                options: candidate.options,
                idleAgeMs: Math.max(0, now + delay - candidate.endedAt),
                intervalMs: delay,
                spentSoFar: 0,
                ttlMs: candidate.ttlMs,
            });

            if (decision.action === "stop") {
                return this.#rejectIdle(
                    conversationId,
                    decision.reason ?? "No longer expected to save money",
                    "stopped",
                );
            }
        }

        const existing = this.#idleEntries.get(conversationId);

        if (existing !== undefined) {
            this.#clearIdleEntryTimers(existing);
            existing.abort?.abort();
            this.#idleEntries.delete(conversationId);
        }

        const entry: IdleEntry = {
            spellId: this.#nextSpellId++,
            model: candidate.model,
            context: candidate.context,
            options: candidate.options,
            usage: candidate.usage,
            costs,
            ttlMs: candidate.ttlMs,
            payloadHash: candidate.payloadHash,
            signInEpoch: candidate.signInEpoch,
            endedAt: candidate.endedAt,
            untilAt,
            dueAt: now + delay,
            warms: 0,
            spent: 0,
            account,
        };

        this.#idleEntries.set(conversationId, entry);
        this.#idleStatus.delete(conversationId);
        this.#scheduleIdle(conversationId, entry, delay);
        this.#deps.onIdleChanged?.(conversationId);
    }

    #scheduleIdle(conversationId: number, entry: IdleEntry, delay: number): void {
        const now = this.#deps.now();
        const maxJitter = Math.min(
            5_000,
            Math.floor((entry.ttlMs - delay) / 4),
            Math.floor(delay / 4),
        );
        const unit = Math.max(-1, Math.min(1, this.#deps.jitter()));
        const rawDelay = delay + Math.round(unit * maxJitter);
        const maxAllowed = Math.max(1, entry.untilAt - now - 1);
        const boundedDelay = Math.max(1, Math.min(rawDelay, maxAllowed));

        entry.dueAt = now + boundedDelay;
        entry.timer = this.#deps.setTimer(() => {
            delete entry.timer;

            const pending = this.#idleTick(conversationId, entry);

            this.#pending.add(pending);
            void pending.finally(() => this.#pending.delete(pending));
        }, boundedDelay);
    }

    #rescheduleIdleDeadline(conversationId: number, entry: IdleEntry, now: number): void {
        if (entry.deadline === undefined) {
            return;
        }

        this.#deps.clearTimer(entry.deadline);
        entry.deadline = this.#deps.setTimer(
            () => {
                if (this.#idleEntries.get(conversationId) === entry) {
                    const mode = this.#deps.idlePolicyOf?.(conversationId)?.effective;

                    this.#stopIdleEntry(
                        conversationId,
                        entry,
                        mode === "auto" ? "Auto time limit reached" : "Time limit reached",
                    );
                }
            },
            Math.max(0, entry.untilAt - now),
        );
    }

    #clearIdleEntryTimers(entry: IdleEntry): void {
        if (entry.timer !== undefined) {
            this.#deps.clearTimer(entry.timer);
            delete entry.timer;
        }

        if (entry.deadline !== undefined) {
            this.#deps.clearTimer(entry.deadline);
            delete entry.deadline;
        }
    }

    #stopIdleEntry(
        conversationId: number,
        entry: IdleEntry,
        reason: string,
        state: "stopped" | "ineligible" = "stopped",
    ): void {
        if (this.#idleEntries.get(conversationId) !== entry) {
            return;
        }

        this.#clearIdleEntryTimers(entry);
        entry.abort?.abort();
        this.#idleEntries.delete(conversationId);

        if (entry.warms > 0) {
            this.#deps.log(
                `Idle cache keeper: ${String(entry.warms)} warm requests, $${entry.spent.toFixed(4)} (${reason}).`,
            );
        }

        this.#idleStatus.set(conversationId, {
            spellId: entry.spellId,
            state,
            reason,
            warms: entry.warms,
            spent: entry.spent,
        });
        this.#deps.onIdleChanged?.(conversationId);
    }

    #updateIdleRecordAfterUsage(conversationId: number, entry: IdleEntry): void {
        const record = this.#idleStatus.get(conversationId);

        if (record !== undefined && record.spellId === entry.spellId) {
            record.warms = entry.warms;
            record.spent = entry.spent;
            this.#deps.onIdleChanged?.(conversationId);
        }
    }

    async #idleTick(conversationId: number, entry: IdleEntry): Promise<void> {
        if (this.#idleEntries.get(conversationId) !== entry || this.#closed) {
            return;
        }

        if (this.#deps.disabled()) {
            this.#stopIdleEntry(conversationId, entry, "Cache keeper is disabled");

            return;
        }

        if (this.#deps.isRunning?.(conversationId) === true) {
            this.#clearIdleEntryTimers(entry);
            entry.abort?.abort();
            this.#idleEntries.delete(conversationId);
            this.#deps.onIdleChanged?.(conversationId);

            return;
        }

        if (
            entry.signInEpoch !== undefined &&
            this.#deps.signInEpoch?.(entry.model.provider) !== entry.signInEpoch
        ) {
            this.#stopIdleEntry(conversationId, entry, "Provider sign-in changed");

            return;
        }

        const policy = this.#deps.idlePolicyOf?.(conversationId);

        if (policy === undefined || policy.effective === "off") {
            this.#stopIdleEntry(conversationId, entry, "Turned off");

            return;
        }

        const eligibility = this.#deps.idleEligibility?.({
            conversationId,
            provider: entry.model.provider,
            modelId: entry.model.id,
            api: entry.model.api,
            baseUrl: entry.model.baseUrl,
        });

        if (eligibility !== undefined && !eligibility.eligible) {
            this.#stopIdleEntry(conversationId, entry, eligibility.reason, "ineligible");

            return;
        }

        const now = this.#deps.now();
        const delay = getCacheWarmingDelayMs(entry.ttlMs) as number;
        const slack = (entry.ttlMs - delay) / 2;

        if (now >= entry.untilAt) {
            this.#stopIdleEntry(
                conversationId,
                entry,
                policy.effective === "auto" ? "Auto time limit reached" : "Time limit reached",
            );

            return;
        }

        if (now > entry.dueAt + slack) {
            this.#stopIdleEntry(conversationId, entry, "Missed refresh window");

            return;
        }

        if (this.#deps.isLimited?.(entry.model.provider, entry.model.id) === true) {
            this.#stopIdleEntry(conversationId, entry, "Provider is rate-limited");

            return;
        }

        if (policy.effective === "auto") {
            const decision = decideIdleAuto({
                model: entry.model,
                usage: entry.usage,
                options: entry.options,
                idleAgeMs: Math.max(0, now - entry.endedAt),
                intervalMs: delay,
                spentSoFar: entry.spent,
                ttlMs: entry.ttlMs,
            });

            if (decision.action === "stop") {
                this.#stopIdleEntry(
                    conversationId,
                    entry,
                    decision.reason ?? "No longer expected to save money",
                );

                return;
            }
        }

        if (this.#activeIdleInFlight >= MAX_CONCURRENT_IDLE_WARMS) {
            const deferMs = Math.max(1, Math.min(2_000, Math.floor(slack / 2)));

            if (now + deferMs <= entry.dueAt + slack && now + deferMs < entry.untilAt) {
                entry.timer = this.#deps.setTimer(() => {
                    delete entry.timer;

                    const pending = this.#idleTick(conversationId, entry);

                    this.#pending.add(pending);
                    void pending.finally(() => this.#pending.delete(pending));
                }, deferMs);

                return;
            }

            this.#stopIdleEntry(conversationId, entry, "Skipped due to warm concurrency limit");

            return;
        }

        if (!entry.account.check("idle")) {
            this.#stopIdleEntry(conversationId, entry, "Spend limit reached");

            return;
        }

        const release = entry.account.reserve
            ? entry.account.reserve(entry.costs.worstCaseCost)
            : () => {};

        if (release === undefined) {
            this.#stopIdleEntry(conversationId, entry, "Spend limit reached");

            return;
        }

        // Strip invocation-bound callbacks from the original caller (e.g. Pi Durable's `onPayload`, which throws once
        // the generation task ends). Request shapers installed below the keeper still run on replay, and any payload
        // mutation that came only from a dropped caller callback is caught fail-closed by the payload hash check.
        const {
            signal: _signal,
            telemetry: _telemetry,
            onPayload: _onPayload,
            onResponse: _onResponse,
            onProviderStreamEvent: _onProviderStreamEvent,
            ...rest
        } = entry.options as SimpleStreamOptions & { telemetry?: unknown };
        const abort = new AbortController();

        entry.abort = abort;
        entry.deadline = this.#deps.setTimer(
            () => {
                if (this.#idleEntries.get(conversationId) === entry) {
                    const mode = this.#deps.idlePolicyOf?.(conversationId)?.effective;

                    this.#stopIdleEntry(
                        conversationId,
                        entry,
                        mode === "auto" ? "Auto time limit reached" : "Time limit reached",
                    );
                }
            },
            Math.max(0, entry.untilAt - now),
        );

        let payloadVerified = false;
        let payloadRejectReason: string | undefined;
        const warmOptions: ObservedOptions = {
            ...getCacheWarmingRequestOptions(rest, abort.signal),
            [FINAL_PAYLOAD]: (payload) => {
                payloadVerified = false;
                abort.signal.throwIfAborted();

                const unsafe = hasUnsafeWarmPayload(payload, entry.model.api);

                if (unsafe !== undefined) {
                    payloadRejectReason = unsafe;

                    if (this.#idleEntries.get(conversationId) === entry) {
                        this.#stopIdleEntry(conversationId, entry, unsafe, "ineligible");
                    }

                    throw new Error(unsafe);
                }

                let matches = false;

                try {
                    matches = payloadHash(payload) === entry.payloadHash;
                } catch {
                    // Fail closed when the shaped payload no longer has a comparable JSON representation.
                }

                if (!matches) {
                    payloadRejectReason = "Request payload changed before warm";

                    if (this.#idleEntries.get(conversationId) === entry) {
                        this.#stopIdleEntry(
                            conversationId,
                            entry,
                            "Request payload changed before warm",
                            "ineligible",
                        );
                    }

                    throw new Error("The warm payload differs from the cached request.");
                }

                payloadVerified = true;
            },
        };

        this.#activeIdleInFlight++;

        try {
            const stream = (this.#underlying as StreamSimple)(
                entry.model,
                entry.context,
                noWait(warmOptions),
            );
            const message = await stream.result();

            if (payloadRejectReason !== undefined) {
                if (this.#idleEntries.get(conversationId) === entry) {
                    this.#stopIdleEntry(conversationId, entry, payloadRejectReason, "ineligible");
                }

                return;
            }

            const hasBillableUsage = message.usage.totalTokens > 0 || message.usage.cost.total > 0;

            if (payloadVerified && hasBillableUsage) {
                // Commit actual usage before releasing the worst-case budget reservation.
                await entry.account.recordUsage(message);

                const cost = message.usage.cost.total;

                this.#idleSpent += cost;
                entry.spent += cost;
            }

            const succeeded =
                payloadVerified &&
                message.stopReason !== "error" &&
                message.stopReason !== "aborted";

            if (succeeded) {
                this.#idleWarms++;
                entry.warms++;
            }

            if (succeeded || (payloadVerified && hasBillableUsage)) {
                this.#updateIdleRecordAfterUsage(conversationId, entry);
            }

            if (this.#idleEntries.get(conversationId) !== entry) {
                return;
            }

            if (!succeeded) {
                const reason =
                    this.#deps.isLimited?.(entry.model.provider, entry.model.id) === true
                        ? "Provider is rate-limited"
                        : "Warm request failed";

                this.#stopIdleEntry(conversationId, entry, reason);

                return;
            }

            // Detect cold misses immediately so we never send a second full-miss refresh.
            const observedRead = message.usage.cacheRead ?? 0;
            const observedWrite = message.usage.cacheWrite ?? 0;

            if (observedRead < entry.costs.cachedPrefix * 0.5 || observedWrite > observedRead) {
                this.#stopIdleEntry(conversationId, entry, "Prompt cache expired or missed");

                return;
            }

            const afterNow = this.#deps.now();
            const currentMode = this.#deps.idlePolicyOf?.(conversationId)?.effective;

            if (currentMode === undefined || currentMode === "off") {
                this.#stopIdleEntry(conversationId, entry, "Turned off");

                return;
            }

            if (afterNow >= entry.untilAt) {
                this.#stopIdleEntry(
                    conversationId,
                    entry,
                    currentMode === "auto" ? "Auto time limit reached" : "Time limit reached",
                );

                return;
            }

            if (afterNow + delay >= entry.untilAt) {
                this.#stopIdleEntry(
                    conversationId,
                    entry,
                    currentMode === "auto" ? "Auto time limit reached" : "Window completed",
                );

                return;
            }

            if (currentMode === "auto") {
                const nextDecision = decideIdleAuto({
                    model: entry.model,
                    usage: entry.usage,
                    options: entry.options,
                    idleAgeMs: Math.max(0, afterNow + delay - entry.endedAt),
                    intervalMs: delay,
                    spentSoFar: entry.spent,
                    ttlMs: entry.ttlMs,
                });

                if (nextDecision.action === "stop") {
                    this.#stopIdleEntry(
                        conversationId,
                        entry,
                        nextDecision.reason ?? "No longer expected to save money",
                    );

                    return;
                }
            }

            delete entry.abort;
            this.#scheduleIdle(conversationId, entry, delay);
            this.#deps.onIdleChanged?.(conversationId);
        } catch (error) {
            this.#deps.log(
                `Idle cache keeper stopped for a session: ${error instanceof Error ? error.message : String(error)}`,
            );

            if (this.#idleEntries.get(conversationId) === entry) {
                const reason =
                    payloadRejectReason ??
                    (this.#deps.isLimited?.(entry.model.provider, entry.model.id) === true
                        ? "Provider is rate-limited"
                        : "Warm request failed");

                this.#stopIdleEntry(
                    conversationId,
                    entry,
                    reason,
                    payloadRejectReason !== undefined ? "ineligible" : "stopped",
                );
            }
        } finally {
            this.#activeIdleInFlight--;
            release();

            if (entry.deadline !== undefined) {
                this.#deps.clearTimer(entry.deadline);
                delete entry.deadline;
            }
        }
    }

    // ─── Tool-wait warming internals ────────────────────────────────────────

    #schedule(key: string, entry: Entry, delay: number): void {
        entry.dueAt = this.#deps.now() + delay;
        entry.timer = this.#deps.setTimer(
            () => {
                const pending = this.#tick(key, entry);

                this.#pending.add(pending);
                void pending.finally(() => this.#pending.delete(pending));
            },
            Math.min(delay, Math.max(0, entry.endedAt + MAX_AGE_MS - this.#deps.now())),
        );
    }

    #decision(entry: Entry): Decision {
        // Only the 5m tier is ever warmed (see `#onSettled`), which writes at the model's `cacheWrite` price.
        const writeRate = entry.model.cost.cacheWrite || entry.model.cost.input;

        return decide({
            promptTokens: entry.promptTokens,
            rates: entry.model.cost,
            writeRate,
            hazard: TOOL_HAZARD,
        });
    }

    async #tick(key: string, entry: Entry): Promise<void> {
        if (this.#entries.get(key) !== entry) {
            return;
        }

        const now = this.#deps.now();
        const delay = refreshDelayMs(entry.ttlMs) as number;
        // A timer that fired late (the machine slept) would send its refresh after the entry expired.
        const slack = (entry.ttlMs - delay) / 2;

        if (
            this.#deps.disabled() ||
            now - entry.endedAt >= MAX_AGE_MS ||
            now > entry.dueAt + slack
        ) {
            return this.#drop(key);
        }

        if (
            this.#decision(entry).action === "stop" ||
            (this.#deps.accountFor !== undefined && entry.account === undefined) ||
            entry.account?.check("toolWait") === false
        ) {
            return this.#drop(key);
        }

        const {
            signal: _signal,
            telemetry: _telemetry,
            ...rest
        } = entry.options as SimpleStreamOptions & {
            telemetry?: unknown;
        };
        const abort = new AbortController();

        entry.abort = abort;
        entry.deadline = this.#deps.setTimer(
            () => {
                if (this.#entries.get(key) === entry) {
                    this.#drop(key);
                }
            },
            entry.endedAt + MAX_AGE_MS - now,
        );

        let rejected = true;
        const options: ObservedOptions = {
            ...getCacheWarmingRequestOptions(rest, abort.signal),
            [FINAL_PAYLOAD]: (payload) => {
                rejected = true;
                abort.signal.throwIfAborted();

                let matches = false;

                try {
                    matches = payloadHash(payload) === entry.payloadHash;
                } catch {
                    // Fail closed when the shaped payload no longer has a comparable JSON representation.
                }

                if (!matches) {
                    if (this.#entries.get(key) === entry) {
                        this.#drop(key);
                    }

                    // This callback runs after all shapers, outside their error handlers, before transmission.
                    throw new Error("The warm payload differs from the cached request.");
                }

                rejected = false;
            },
        };

        try {
            // `noWait`: a warm request that meets a limit fails; it must not queue behind the limit gate.
            const stream = (this.#underlying as StreamSimple)(
                entry.model,
                entry.context,
                noWait(options),
            );
            const message = await stream.result();

            if (rejected) {
                if (this.#entries.get(key) === entry) {
                    this.#drop(key);
                }

                return;
            }

            // A request can cost money even when a new request or Stop superseded it.
            await entry.account?.recordUsage(message);
            this.#warms++;
            this.#spent += message.usage.cost.total;
            entry.warms++;
            entry.spent += message.usage.cost.total;

            if (this.#entries.get(key) !== entry) {
                return;
            }

            if (message.stopReason === "error" || message.stopReason === "aborted") {
                return this.#drop(key);
            }

            this.#schedule(key, entry, delay);
        } catch (error) {
            this.#deps.log(
                `Cache keeper stopped for a session: ${error instanceof Error ? error.message : String(error)}`,
            );

            if (this.#entries.get(key) === entry) {
                this.#drop(key);
            }
        } finally {
            if (entry.deadline !== undefined) {
                this.#deps.clearTimer(entry.deadline);
            }
        }
    }

    #drop(key: string): void {
        const entry = this.#entries.get(key);

        if (entry === undefined) {
            return;
        }

        if (entry.timer !== undefined) {
            this.#deps.clearTimer(entry.timer);
        }

        if (entry.deadline !== undefined) {
            this.#deps.clearTimer(entry.deadline);
        }

        // A diagnostic only: production requests also count in the conversation's usage and spend.
        if (entry.warms > 0) {
            this.#deps.log(
                `Cache keeper: ${String(entry.warms)} warm requests for one tool wait, $${entry.spent.toFixed(4)}.`,
            );
        }

        entry.abort?.abort();
        this.#entries.delete(key);
    }
}
