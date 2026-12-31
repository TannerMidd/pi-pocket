/**
 * Provider usage: how much of each provider's limits is left, as its last response said, or as fetched on demand for
 * subscription providers when the owner opens the Usage panel. Response limit headers (`limits.ts` keeps only those)
 * are read into windows (a 5-hour window, requests per minute), and the newest of each provider is kept in memory,
 * with the time of the response. On-demand refreshes query read-only subscription usage endpoints with a per-provider
 * cooldown and single-flight deduplication so repeated clicks never spam upstream.
 *
 * Only the owner sees it (`PocketApp.usageFor`): the same people who may open the Providers sheet.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { responseFacts, retryAfter } from "./limits.ts";

/** A window is low under this many percent left. */
export const LOW_AT = 15;

/** Minimum interval between on-demand live usage fetches per provider. */
export const USAGE_REFRESH_COOLDOWN_MS = 60_000;

/** Upper bound for an upstream Retry-After cooldown on an on-demand usage check. */
const USAGE_REFRESH_MAX_RETRY_MS = 10 * 60_000;

/** Timeout for an upstream on-demand usage check. */
const USAGE_REFRESH_TIMEOUT_MS = 10_000;

/**
 * Shorter timeout for an optional plan-name request (Grok settings, Z.ai plans): it must not hold
 * back valid usage for the full check timeout.
 */
const USAGE_OPTIONAL_TIMEOUT_MS = 2_000;

/** Maximum bytes read from an upstream usage JSON body. */
const MAX_USAGE_BODY_BYTES = 64 * 1024;

/**
 * Providers with read-only usage endpoints that can be checked on demand.
 * Note: `"openai"` (Sign in with ChatGPT) issues tokens scoped strictly to `https://api.openai.com/v1`,
 * which ChatGPT's `/backend-api/wham/usage` rejects; its usage comes from response headers and persists across restarts.
 */
const REFRESHABLE_SUBSCRIPTIONS = new Set([
    "anthropic",
    "openai-codex",
    "opencode-go",
    "xai",
    "zai",
    "minimax",
    "deepseek",
]);

/** Providers whose read-only usage endpoint authenticates with an API key rather than OAuth. */
const KEY_REFRESHABLE_PROVIDERS = new Set(["opencode-go", "zai", "minimax", "deepseek"]);

/** Providers whose API key must be inspected to confirm it belongs to a usage-reporting plan. */
export const KEY_INSPECTED_USAGE_PROVIDERS = new Set(["minimax"]);

/** Anthropic OAuth usage endpoint and client headers matching pi-ai's OAuth transport. */
const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";
const ANTHROPIC_USER_AGENT = "claude-cli/2.1.322";

/** ChatGPT/Codex OAuth usage endpoint and JWT claim path matching pi-ai's Codex transport. */
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_JWT_CLAIM = "https://api.openai.com/auth";

/** OpenCode Go usage endpoint (authenticates with the provider's API key). */
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

/** Grok (xAI) OAuth usage endpoints (SuperGrok / X Premium sign-in). */
const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GROK_SETTINGS_URL = "https://cli-chat-proxy.grok.com/v1/settings";
const GROK_TOKEN_AUTH = "xai-grok-cli";

/** Z.ai GLM Coding Plan quota and subscription endpoints. */
const ZAI_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const ZAI_PLANS_URL = "https://api.z.ai/api/biz/subscription/list";
/** Z.ai's units for a window's length, in minutes (unit 5 is months, handled separately). */
const ZAI_UNIT_MINUTES: Record<number, number> = { 3: 60, 4: 1440, 6: 10_080 };

/** MiniMax Coding Plan remains endpoint (excludes pay-as-you-go `sk-api-` keys). */
const MINIMAX_USAGE_URL = "https://api.minimax.io/v1/api/openplatform/coding_plan/remains";

/** DeepSeek prepaid account balance endpoint. */
const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";

/** Whether a resolved token can query a provider's read-only usage endpoint (rejects pay-as-you-go `sk-api-` MiniMax keys). */
export function isUsableUsageToken(providerId: string, token: string | undefined): boolean {
    if (token === undefined) {
        return false;
    }

    const trimmed = token.trim();

    if (trimmed === "") {
        return false;
    }

    if (providerId === "minimax" && trimmed.startsWith("sk-api-")) {
        return false;
    }

    return true;
}

/** Whether a provider's usage can be fetched on demand without making a model call. */
export function canRefreshUsage(providerId: string, kind: UsageProvider["kind"]): boolean {
    if (!REFRESHABLE_SUBSCRIPTIONS.has(providerId)) {
        return false;
    }

    return kind === "subscription" || KEY_REFRESHABLE_PROVIDERS.has(providerId);
}

export type WindowState = "ok" | "low" | "limited";

export type UsageWindow = {
    /** Stable inside one provider: `5h`, `7d`, `requests`, `tokens`. */
    id: string;
    /** The short name the status line uses: `5h`, `7d`. Empty when the window's length is not known. */
    tag: string;
    /** `5-hour window`, `Weekly window`, `Requests per minute`. */
    label: string;
    /** Percent left, 0 to 100, rounded. Absent when the provider said only that the window is open. */
    left?: number;
    /** Less than one percent is left, but not none: `left` is 0 and the window is not limited. Shown as `<1%`. */
    tiny?: true;
    /** `1,260 of 2,000 left`, for windows that count. */
    detail?: string;
    /** When the window resets, as epoch milliseconds on the server's clock. */
    resetAt?: number;
    /** Model family substring when a window applies only to one model tier (e.g. `"sonnet"`, `"opus"`). */
    model?: string;
    state: WindowState;
};

/** The headers `limits.ts` keeps (lower case), and the status of the response. */
export type UsageFacts = { status: number; headers: Record<string, string> };

const LIMITED_STATUS = /^(rejected|limited|exhausted|exceeded|blocked|denied)$/i;

/** A time as epoch milliseconds: epoch seconds or milliseconds, or an RFC 3339 date. Undefined when it is neither. */
function timeOf(value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const text = value.trim();

    if (/^\d+(\.\d+)?$/.test(text)) {
        const number = Number(text);

        // Seconds until about the year 33658; milliseconds are far above that.
        return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
    }

    const parsed = Date.parse(text);

    return Number.isNaN(parsed) ? undefined : parsed;
}

/** A duration such as `6m0s`, `1.5s`, `20ms`, or plain seconds, in milliseconds. */
function durationOf(value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const text = value.trim();

    if (/^\d+(\.\d+)?$/.test(text)) {
        return Math.round(Number(text) * 1000);
    }

    const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|d|h|m|s)/g)];

    if (parts.length === 0 || parts.map((part) => part[0]).join("") !== text) {
        return undefined;
    }

    const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

    return Math.round(
        parts.reduce((sum, part) => sum + Number(part[1]) * unit[part[2] as keyof typeof unit], 0),
    );
}

function numberOf(value: string | undefined): number | undefined {
    if (value === undefined || value.trim() === "") {
        return undefined;
    }

    const number = Number(value);

    return Number.isFinite(number) && number >= 0 ? number : undefined;
}

const clampPercent = (value: number): number => Math.max(0, Math.min(100, Math.round(value)));

const count = (value: number): string => {
    if (value >= 1_000_000) {
        return `${Number((value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1))}M`;
    }

    if (value >= 100_000) {
        return `${Math.round(value / 1000)}k`;
    }

    return Math.round(value).toLocaleString("en-US");
};

/** The window's name from its length in minutes: `{ tag: "5h", label: "5-hour window" }`. */
export function windowName(minutes: number): { tag: string; label: string } {
    if (minutes >= 10_080 && minutes % 10_080 === 0) {
        const weeks = minutes / 10_080;

        return weeks === 1
            ? { tag: "7d", label: "Weekly window" }
            : { tag: `${weeks * 7}d`, label: `${weeks}-week window` };
    }

    if (minutes >= 1440 && minutes % 1440 === 0) {
        const days = minutes / 1440;

        return days === 1
            ? { tag: "1d", label: "Daily window" }
            : { tag: `${days}d`, label: `${days}-day window` };
    }

    if (minutes >= 60 && minutes % 60 === 0) {
        return { tag: `${minutes / 60}h`, label: `${minutes / 60}-hour window` };
    }

    return { tag: `${minutes}m`, label: `${minutes}-minute window` };
}

/**
 * What a window shows from the raw percent left (before rounding): a window is limited only when it is exhausted (`exhausted`,
 * decided by the caller from the raw numbers), never because the rounded percent is 0. Less than one percent left is `tiny`.
 */
export function measure(
    raw: number | undefined,
    exhausted: boolean,
): { left?: number; tiny?: true; state: WindowState } {
    const left = raw === undefined ? undefined : clampPercent(raw);
    const tiny = !exhausted && left === 0 ? ({ tiny: true } as const) : {};
    const state: WindowState = exhausted
        ? "limited"
        : left !== undefined && left < LOW_AT
          ? "low"
          : "ok";

    return { ...(left === undefined ? {} : { left }), ...tiny, state };
}

/** Anthropic's subscription: `anthropic-ratelimit-unified-5h-utilization`, `-status`, `-reset`, and the same for `7d`. */
function unifiedWindows(headers: Record<string, string>): UsageWindow[] {
    const ids = new Set<string>();

    for (const name of Object.keys(headers)) {
        const match =
            /^anthropic-ratelimit-unified-(\d+[hd][a-z0-9_]*)-(utilization|remaining|status|reset)$/.exec(
                name,
            );

        if (match?.[1] !== undefined) {
            ids.add(match[1]);
        }
    }

    const windows: UsageWindow[] = [];

    for (const id of [...ids].sort()) {
        const get = (part: string) => headers[`anthropic-ratelimit-unified-${id}-${part}`];
        const utilization = numberOf(get("utilization"));
        const remaining = numberOf(get("remaining"));
        // A fraction, as Claude Code reads it: 0.59 is 59 percent used.
        const raw =
            utilization !== undefined
                ? (1 - Math.min(1, utilization)) * 100
                : remaining !== undefined
                  ? Math.min(1, remaining) * 100
                  : undefined;
        const blocked = LIMITED_STATUS.test(get("status") ?? "");
        const exhausted =
            blocked || (utilization !== undefined && utilization >= 1) || remaining === 0;

        if (raw === undefined && !blocked) {
            continue;
        }

        const resetAt = timeOf(get("reset"));
        const length = /^(\d+)([hd])/.exec(id);
        const minutes =
            length === null ? undefined : Number(length[1]) * (length[2] === "d" ? 1440 : 60);
        const name = minutes === undefined ? { tag: id, label: id } : windowName(minutes);

        windows.push({
            id,
            tag: name.tag,
            label: name.label,
            ...(raw === undefined ? { left: 0 } : {}),
            ...measure(raw, exhausted),
            ...(resetAt === undefined ? {} : { resetAt }),
        });
    }

    return windows;
}

/** ChatGPT's sign-in: `x-codex-primary-used-percent`, `-window-minutes`, `-reset-at`, `-reset-after-seconds`, and `secondary`. */
function codexWindows(headers: Record<string, string>, at: number): UsageWindow[] {
    const windows: UsageWindow[] = [];

    for (const which of ["primary", "secondary"] as const) {
        const used = numberOf(headers[`x-codex-${which}-used-percent`]);

        if (used === undefined) {
            continue;
        }

        const raw = 100 - Math.min(100, used);
        const minutes = numberOf(headers[`x-codex-${which}-window-minutes`]);
        const after = numberOf(headers[`x-codex-${which}-reset-after-seconds`]);
        const resetAt =
            timeOf(headers[`x-codex-${which}-reset-at`]) ??
            (after === undefined ? undefined : at + Math.round(after * 1000));
        const name =
            minutes !== undefined && minutes > 0
                ? windowName(Math.round(minutes))
                : { tag: "", label: which === "primary" ? "Primary window" : "Secondary window" };

        windows.push({
            id: which,
            tag: name.tag,
            label: name.label,
            ...measure(raw, used >= 100),
            ...(resetAt === undefined ? {} : { resetAt }),
        });
    }

    return windows;
}

/** What a counted limit is called. */
const COUNTED = [
    { part: "requests", name: "Requests", id: "requests", tag: "req" },
    { part: "tokens", name: "Tokens", id: "tokens", tag: "tok" },
    { part: "input-tokens", name: "Input tokens", id: "input-tokens", tag: "in" },
    { part: "output-tokens", name: "Output tokens", id: "output-tokens", tag: "out" },
] as const;

/**
 * Counted limits: `x-ratelimit-limit-requests`, `-remaining-requests`, `-reset-requests` (a duration), the same for
 * tokens, and Anthropic's API `anthropic-ratelimit-requests-limit`, `-remaining`, `-reset` (a date). A counted window
 * is a minute long when the provider says it resets within two minutes, and Anthropic's always are.
 */
function countedWindows(headers: Record<string, string>, at: number): UsageWindow[] {
    const windows: UsageWindow[] = [];

    for (const each of COUNTED) {
        for (const family of ["anthropic", "openai"] as const) {
            const limit = numberOf(
                headers[
                    family === "anthropic"
                        ? `anthropic-ratelimit-${each.part}-limit`
                        : `x-ratelimit-limit-${each.part}`
                ],
            );
            const remaining = numberOf(
                headers[
                    family === "anthropic"
                        ? `anthropic-ratelimit-${each.part}-remaining`
                        : `x-ratelimit-remaining-${each.part}`
                ],
            );
            const reset =
                headers[
                    family === "anthropic"
                        ? `anthropic-ratelimit-${each.part}-reset`
                        : `x-ratelimit-reset-${each.part}`
                ];

            if (remaining === undefined || (limit === undefined && remaining > 0)) {
                continue;
            }

            const resetAt =
                family === "anthropic"
                    ? timeOf(reset)
                    : (() => {
                          const after = durationOf(reset);

                          return after === undefined ? timeOf(reset) : at + after;
                      })();
            const raw =
                limit !== undefined && limit > 0 ? (Math.min(remaining, limit) / limit) * 100 : 0;
            const minute =
                family === "anthropic" || (resetAt !== undefined && resetAt - at <= 120_000);

            // One family only: Anthropic's API sends both its own and none of the other's.
            if (windows.some((window) => window.id === each.id)) {
                continue;
            }

            windows.push({
                id: each.id,
                tag: each.tag,
                label: minute ? `${each.name} per minute` : each.name,
                ...measure(raw, remaining <= 0),
                ...(limit === undefined || limit <= 0
                    ? {}
                    : { detail: `${count(remaining)} of ${count(limit)} left` }),
                ...(resetAt === undefined ? {} : { resetAt }),
            });
        }
    }

    return windows;
}

/** One limit of a provider that sends `x-ratelimit-limit`, `-remaining`, `-reset` with no kind (OpenRouter). */
function plainWindow(headers: Record<string, string>, at: number): UsageWindow[] {
    const limit = numberOf(headers["x-ratelimit-limit"]);
    const remaining = numberOf(headers["x-ratelimit-remaining"]);

    if (limit === undefined || limit <= 0 || remaining === undefined) {
        return [];
    }

    const reset = headers["x-ratelimit-reset"];
    const after = /^\d{9,}/.test(reset ?? "") ? undefined : durationOf(reset);
    const resetAt = after === undefined ? timeOf(reset) : at + after;
    const raw = (Math.min(remaining, limit) / limit) * 100;

    return [
        {
            id: "requests",
            tag: "req",
            label: "Requests",
            ...measure(raw, remaining <= 0),
            detail: `${count(remaining)} of ${count(limit)} left`,
            ...(resetAt === undefined ? {} : { resetAt }),
        },
    ];
}

/** Read a response's limit headers into windows. Empty when the response says nothing about usage. */
export function parseUsage(facts: UsageFacts, at: number): UsageWindow[] {
    const headers = facts.headers;
    const windows = [
        ...unifiedWindows(headers),
        ...codexWindows(headers, at),
        ...countedWindows(headers, at),
        ...plainWindow(headers, at),
    ];

    // A refusal with a wait and nothing else to say: the provider has no more for now.
    if (
        (facts.status === 429 || facts.status === 529) &&
        !windows.some((window) => window.state === "limited")
    ) {
        const millis = numberOf(headers["retry-after-ms"]);
        const seconds = numberOf(headers["retry-after"]);
        const ms = millis ?? (seconds === undefined ? undefined : seconds * 1000);

        if (ms !== undefined && ms > 0) {
            windows.push({
                id: "retry",
                tag: "",
                label: "Rate limit",
                left: 0,
                resetAt: at + Math.round(ms),
                state: "limited",
            });
        }
    }

    return windows;
}

type Entry = {
    windows: UsageWindow[];
    /** When the response that gave these came. */
    at: number;
    /** A response came and said nothing about usage. */
    silent: boolean;
};

export type UsageProvider = {
    id: string;
    name: string;
    /** A sign-in with a plan, or a key. */
    kind: "subscription" | "key";
    /** `reported`: windows from a response. `no-data`: no response since the server started. `not-reported`: responses with no usage headers. */
    status: "reported" | "no-data" | "not-reported";
    /** When the response that the windows come from came. */
    asOf?: number;
    windows: UsageWindow[];
    /** True when the owner can check live subscription usage on demand without a model call. */
    refreshable?: true;
    /** The limit gate holds the whole account's requests: when it tries next, and why in fixed words. */
    held?: UsageHold;
    /** The limit gate holds single models only (another model of the provider may still answer). */
    modelHolds?: (UsageHold & { modelId: string })[];
};

export type UsageHold = { until: number; reason: string };

export type UsageSnapshot = { at: number; providers: UsageProvider[] };

export type UsageRefreshResult = UsageSnapshot & {
    refreshed: string[];
    cooldownMs: number;
    failed: string[];
};

export type UsageDeps = {
    now?: () => number;
    /** Something changed: tell the owner's tabs (throttled by the caller). */
    changed: () => void;
    /** Optional file to keep last-known non-secret usage windows across restarts. */
    file?: string;
    log?: (line: string) => void;
};

/** Parse Anthropic's `GET /api/oauth/usage` JSON body into usage windows (`utilization` is 0–100%). */
export function parseAnthropicUsage(body: unknown): UsageWindow[] {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return [];
    }

    const record = body as Record<string, unknown>;
    const specs: readonly {
        key: string;
        id: string;
        tag: string;
        label: string;
        model?: string;
    }[] = [
        { key: "five_hour", id: "5h", tag: "5h", label: "5-hour window" },
        { key: "seven_day", id: "7d", tag: "7d", label: "Weekly window" },
        {
            key: "seven_day_sonnet",
            id: "7d_sonnet",
            tag: "7d",
            label: "Weekly window (Sonnet)",
            model: "sonnet",
        },
        {
            key: "seven_day_opus",
            id: "7d_opus",
            tag: "7d",
            label: "Weekly window (Opus)",
            model: "opus",
        },
    ];
    const windows: UsageWindow[] = [];

    for (const spec of specs) {
        const entry = record[spec.key];

        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            continue;
        }

        const rawUtil = (entry as Record<string, unknown>).utilization;

        if (typeof rawUtil !== "number" || !Number.isFinite(rawUtil) || rawUtil < 0) {
            continue;
        }

        const resetsAt = (entry as Record<string, unknown>).resets_at;
        const resetAt = typeof resetsAt === "string" ? timeOf(resetsAt) : undefined;
        const raw = 100 - Math.min(100, rawUtil);

        windows.push({
            id: spec.id,
            tag: spec.tag,
            label: spec.label,
            ...measure(raw, rawUtil >= 100),
            ...(resetAt === undefined ? {} : { resetAt }),
            ...(spec.model === undefined ? {} : { model: spec.model }),
        });
    }

    return windows;
}

/** Parse ChatGPT/Codex's `GET /backend-api/wham/usage` JSON body into usage windows. */
export function parseCodexUsage(body: unknown, at: number): UsageWindow[] {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return [];
    }

    const rateLimit = (body as Record<string, unknown>).rate_limit;

    if (typeof rateLimit !== "object" || rateLimit === null || Array.isArray(rateLimit)) {
        return [];
    }

    const limitObj = rateLimit as Record<string, unknown>;
    const rawWindows: {
        which: "primary" | "secondary";
        used: number;
        minutes?: number;
        resetAt?: number;
    }[] = [];

    for (const which of ["primary", "secondary"] as const) {
        const entry = limitObj[`${which}_window`];

        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            continue;
        }

        const obj = entry as Record<string, unknown>;
        const used = obj.used_percent;

        if (typeof used !== "number" || !Number.isFinite(used) || used < 0) {
            continue;
        }

        const windowSec = obj.limit_window_seconds;
        const minutes =
            typeof windowSec === "number" && Number.isFinite(windowSec) && windowSec > 0
                ? Math.round(windowSec / 60)
                : undefined;
        const resetSec = obj.reset_at;
        const afterSec = obj.reset_after_seconds;
        const resetAt =
            typeof resetSec === "number" && Number.isFinite(resetSec) && resetSec > 0
                ? timeOf(String(resetSec))
                : typeof afterSec === "number" && Number.isFinite(afterSec) && afterSec > 0
                  ? at + Math.round(afterSec * 1000)
                  : undefined;

        rawWindows.push({ which, used, minutes, resetAt });
    }

    const anyExhausted = rawWindows.some((each) => each.used >= 100);
    const overallLimited = limitObj.limit_reached === true || limitObj.allowed === false;

    return rawWindows.map((each, index) => {
        const name =
            each.minutes === undefined
                ? {
                      tag: each.which === "primary" ? "5h" : "7d",
                      label: each.which === "primary" ? "Primary window" : "Secondary window",
                  }
                : windowName(each.minutes);
        const exhausted = each.used >= 100 || (!anyExhausted && overallLimited && index === 0);

        return {
            id: each.minutes === undefined ? each.which : name.tag,
            tag: name.tag,
            label: name.label,
            ...measure(100 - Math.min(100, each.used), exhausted),
            ...(each.resetAt === undefined ? {} : { resetAt: each.resetAt }),
        };
    });
}

/** Parse OpenCode Go's `GET /zen/go/v1/usage` JSON body into usage windows (`percent` is 0–100% used). */
export function parseOpenCodeGoUsage(body: unknown): UsageWindow[] {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return [];
    }

    const usage = (body as Record<string, unknown>).usage;

    if (typeof usage !== "object" || usage === null || Array.isArray(usage)) {
        return [];
    }

    const record = usage as Record<string, unknown>;
    const specs: readonly { key: string; id: string; tag: string; label: string }[] = [
        { key: "rolling", id: "5h", tag: "5h", label: "5-hour window" },
        { key: "weekly", id: "7d", tag: "7d", label: "Weekly window" },
        { key: "monthly", id: "30d", tag: "30d", label: "Monthly window" },
    ];
    const windows: UsageWindow[] = [];

    for (const spec of specs) {
        const entry = record[spec.key];

        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            continue;
        }

        const obj = entry as Record<string, unknown>;
        const rawUsed = obj.percent;
        const used =
            typeof rawUsed === "number" && Number.isFinite(rawUsed) && rawUsed >= 0
                ? rawUsed
                : undefined;
        const status = typeof obj.status === "string" ? obj.status.trim() : "";
        const blocked = LIMITED_STATUS.test(status);

        if (used === undefined && !blocked) {
            continue;
        }

        const resetsAt = obj.resetsAt;
        const resetAt =
            typeof resetsAt === "string"
                ? timeOf(resetsAt)
                : typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0
                  ? timeOf(String(resetsAt))
                  : undefined;
        const raw = used === undefined ? undefined : 100 - Math.min(100, used);
        const exhausted = blocked || (used !== undefined && used >= 100);

        windows.push({
            id: spec.id,
            tag: spec.tag,
            label: spec.label,
            ...(raw === undefined ? { left: 0 } : {}),
            ...measure(raw, exhausted),
            ...(resetAt === undefined ? {} : { resetAt }),
        });
    }

    return windows;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** Parse a timestamp field (ISO string, epoch seconds, or epoch ms) into epoch milliseconds. */
function parseTimestamp(value: unknown): number | undefined {
    if (typeof value === "string") {
        return timeOf(value);
    }

    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        return timeOf(String(value));
    }

    return undefined;
}

/** Parse a non-negative finite numeric amount from a number or numeric string. */
function parseAmount(value: unknown): number | undefined {
    if (typeof value === "number") {
        return Number.isFinite(value) && value >= 0 ? value : undefined;
    }

    if (typeof value === "string") {
        return numberOf(value);
    }

    return undefined;
}

/** Format money in its currency's narrow symbol, falling back to `CODE 0.00` for unknown codes. */
function formatMoney(amount: number, currency: string): string {
    try {
        return new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: currency || "CNY",
            currencyDisplay: "narrowSymbol",
        }).format(amount);
    } catch {
        return `${currency} ${amount.toFixed(2)}`.trim();
    }
}

/** `"GrokBuild"` -> `"Grok Build"`. */
const spaced = (name: string): string => name.replace(/([a-z])([A-Z])/g, "$1 $2");

/** `"video"` -> `"Video"`. */
const capitalized = (name: string): string => `${name.charAt(0).toUpperCase()}${name.slice(1)}`;

/** Extract Grok's display plan tier from `GET /v1/settings`, if present. */
function grokPlanTier(settings: unknown): string | undefined {
    if (!isRecord(settings)) {
        return undefined;
    }

    const tier = settings.subscription_tier_display;

    return typeof tier === "string" && tier.trim() !== "" ? tier.trim() : undefined;
}

/** Parse Grok's `GET /v1/billing?format=credits` proto JSON body into usage windows. */
export function parseGrokUsage(body: unknown, planTier?: string): UsageWindow[] {
    if (!isRecord(body) || !isRecord(body.config)) {
        return [];
    }

    const config = body.config;

    if (!isRecord(config.currentPeriod)) {
        return [];
    }

    const start = parseTimestamp(config.currentPeriod.start);
    const end = parseTimestamp(config.currentPeriod.end);

    if (start === undefined || end === undefined || end <= start) {
        return [];
    }

    const minutes = Math.round((end - start) / 60_000);

    if (minutes <= 0) {
        return [];
    }

    // Proto JSON omits zero-valued fields, so an omitted creditUsagePercent means 0% used.
    const rawPercent = config.creditUsagePercent;
    const used =
        rawPercent === undefined
            ? 0
            : typeof rawPercent === "number" && Number.isFinite(rawPercent) && rawPercent >= 0
              ? rawPercent
              : undefined;

    if (used === undefined) {
        return [];
    }

    const name = windowName(minutes);
    const products = (Array.isArray(config.productUsage) ? config.productUsage : [])
        .filter(
            (each): each is Record<string, unknown> =>
                isRecord(each) && typeof each.product === "string" && each.product.trim() !== "",
        )
        .map((each) => {
            const share =
                each.usagePercent === undefined
                    ? 0
                    : typeof each.usagePercent === "number" &&
                        Number.isFinite(each.usagePercent) &&
                        each.usagePercent >= 0
                      ? each.usagePercent
                      : 0;

            return `${spaced((each.product as string).trim())} ${clampPercent(share)}%`;
        });
    const parts = [
        planTier !== undefined && planTier.trim() !== "" ? planTier.trim() : undefined,
        products.length > 0 ? products.join(", ") : undefined,
    ].filter((part): part is string => part !== undefined);
    const detail = parts.length > 0 ? parts.join(" · ").slice(0, 120) : undefined;

    return [
        {
            id: name.tag,
            tag: name.tag,
            label: name.label,
            ...measure(100 - Math.min(100, used), used >= 100),
            ...(detail === undefined ? {} : { detail }),
            resetAt: end,
        },
    ];
}

/** Extract Z.ai's active plan name from `GET /api/biz/subscription/list`, if present. */
function zaiPlanName(plans: unknown): string | undefined {
    if (!isRecord(plans) || !Array.isArray(plans.data)) {
        return undefined;
    }

    const records = plans.data.filter(isRecord);
    const active =
        records.find((each) => each.status === "VALID" && each.inCurrentPeriod === true) ??
        records[0];
    const name = active?.productName;

    return typeof name === "string" && name.trim() !== "" ? name.trim() : undefined;
}

/** Map Z.ai's `(unit, number)` window descriptor to a `{ tag, label }` pair. */
function zaiWindowSpec(unit: unknown, number: unknown): { tag: string; label: string } | undefined {
    if (
        typeof unit !== "number" ||
        typeof number !== "number" ||
        !Number.isFinite(number) ||
        number <= 0
    ) {
        return undefined;
    }

    if (unit === 5) {
        const months = Math.round(number);

        return months === 1
            ? { tag: "30d", label: "Monthly window" }
            : { tag: `${months}mo`, label: `${months}-month window` };
    }

    const base = ZAI_UNIT_MINUTES[unit];

    if (base === undefined) {
        return undefined;
    }

    return windowName(Math.round(base * number));
}

/** Parse Z.ai's `GET /api/monitor/usage/quota/limit` JSON body into usage windows. */
export function parseZaiUsage(body: unknown, planName?: string): UsageWindow[] {
    if (!isRecord(body) || body.success === false) {
        return [];
    }

    const data = isRecord(body.data) ? body.data : body;
    const entries = Array.isArray(data.limits) ? data.limits.filter(isRecord) : [];
    const tokens: UsageWindow[] = [];
    const counts: UsageWindow[] = [];
    const usedIds = new Set<string>();

    const uniqueId = (base: string): string => {
        if (!usedIds.has(base)) {
            usedIds.add(base);

            return base;
        }

        let suffix = 2;

        while (usedIds.has(`${base}_${suffix}`)) {
            suffix++;
        }

        const next = `${base}_${suffix}`;

        usedIds.add(next);

        return next;
    };

    const trimmedPlan =
        planName !== undefined && planName.trim() !== ""
            ? planName.trim().slice(0, 120)
            : undefined;

    for (const entry of entries) {
        const type = entry.type ?? entry.name;
        const spec = zaiWindowSpec(entry.unit, entry.number);

        if (spec === undefined) {
            continue;
        }

        const resetAt = parseTimestamp(entry.nextResetTime);

        if (type === "TOKENS_LIMIT" || type === "CREDIT_LIMIT") {
            const pct = entry.percentage;

            if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) {
                continue;
            }

            const detail = tokens.length === 0 ? trimmedPlan : undefined;

            tokens.push({
                id: uniqueId(spec.tag),
                tag: spec.tag,
                label: spec.label,
                ...measure(100 - Math.min(100, pct), pct >= 100),
                ...(detail === undefined ? {} : { detail }),
                ...(resetAt === undefined ? {} : { resetAt }),
            });
        } else if (type === "TIME_LIMIT") {
            const used = parseAmount(entry.currentValue);
            const total = parseAmount(entry.usage);
            const hasCount = used !== undefined && total !== undefined && total > 0;
            const rawPct =
                typeof entry.percentage === "number" &&
                Number.isFinite(entry.percentage) &&
                entry.percentage >= 0
                    ? entry.percentage
                    : hasCount
                      ? (used / total) * 100
                      : undefined;

            if (rawPct === undefined) {
                continue;
            }

            const exhausted = rawPct >= 100 || (hasCount && used >= total);
            const detail = hasCount
                ? `${count(Math.max(0, total - used))} of ${count(total)} left`
                : undefined;

            counts.push({
                id: uniqueId("web-tools"),
                tag: "web",
                label: "Web tools",
                ...measure(100 - Math.min(100, rawPct), exhausted),
                ...(detail === undefined ? {} : { detail }),
                ...(resetAt === undefined ? {} : { resetAt }),
            });
        }
    }

    return [...tokens, ...counts];
}

/** Parse MiniMax's `GET /v1/api/openplatform/coding_plan/remains` JSON body into usage windows. */
export function parseMiniMaxUsage(body: unknown): UsageWindow[] {
    if (!isRecord(body) || !isRecord(body.base_resp) || body.base_resp.status_code !== 0) {
        return [];
    }

    const lanes = Array.isArray(body.model_remains) ? body.model_remains.filter(isRecord) : [];
    const general: UsageWindow[] = [];
    const others: UsageWindow[] = [];
    const usedIds = new Set<string>();

    const uniqueId = (base: string): string => {
        if (!usedIds.has(base)) {
            usedIds.add(base);

            return base;
        }

        let suffix = 2;

        while (usedIds.has(`${base}_${suffix}`)) {
            suffix++;
        }

        const next = `${base}_${suffix}`;

        usedIds.add(next);

        return next;
    };

    for (const lane of lanes) {
        const modelName =
            typeof lane.model_name === "string" && lane.model_name.trim() !== ""
                ? lane.model_name.trim()
                : "other";
        const isGeneral = modelName === "general";
        const windows = [
            {
                start: lane.start_time,
                end: lane.end_time,
                total: lane.current_interval_total_count,
                remaining: lane.current_interval_usage_count,
                left: lane.current_interval_remaining_percent,
                status: lane.current_interval_status,
            },
            {
                start: lane.weekly_start_time,
                end: lane.weekly_end_time,
                total: lane.current_weekly_total_count,
                remaining: lane.current_weekly_usage_count,
                left: lane.current_weekly_remaining_percent,
                status: lane.current_weekly_status,
            },
        ];

        for (const win of windows) {
            const start =
                typeof win.start === "number" && Number.isFinite(win.start) ? win.start : undefined;
            const end =
                typeof win.end === "number" && Number.isFinite(win.end) ? win.end : undefined;

            if (start === undefined || end === undefined || end <= start) {
                continue;
            }

            const minutes = Math.round((end - start) / 60_000);

            if (minutes <= 0) {
                continue;
            }

            // Status 3 with no quota and 100% left marks an excluded lane or a window with no limit.
            if (win.status === 3 && !(Number(win.total) > 0) && Number(win.left) >= 100) {
                continue;
            }

            // `usage_count` holds what is left, not what is used: `remaining_percent` is the surer field.
            let rawLeft: number | undefined;
            let exhausted = false;

            if (typeof win.left === "number" && Number.isFinite(win.left) && win.left >= 0) {
                rawLeft = Math.min(100, win.left);
                exhausted = win.left <= 0;
            } else {
                const total = parseAmount(win.total);
                const remaining = parseAmount(win.remaining);

                if (total !== undefined && total > 0 && remaining !== undefined) {
                    rawLeft = (Math.min(remaining, total) / total) * 100;
                    exhausted = remaining <= 0;
                }
            }

            if (rawLeft === undefined) {
                continue;
            }

            const name = windowName(minutes);
            const baseId = isGeneral ? name.tag : `${modelName.toLowerCase()}_${name.tag}`;
            const label = isGeneral ? name.label : `${name.label} (${capitalized(modelName)})`;
            const resetAt = parseTimestamp(end);
            const target = isGeneral ? general : others;

            target.push({
                id: uniqueId(baseId.slice(0, 60)),
                tag: name.tag,
                label: label.slice(0, 120),
                ...measure(rawLeft, exhausted),
                ...(resetAt === undefined ? {} : { resetAt }),
                ...(isGeneral ? {} : { model: modelName.toLowerCase().slice(0, 60) }),
            });
        }
    }

    return [...general, ...others];
}

/**
 * Parse DeepSeek's `GET /user/balance` JSON body into a prepaid-balance `UsageWindow` (no percent `left`, carrying the
 * formatted balance in `detail` and availability in `state`, so no wire protocol change is needed).
 */
export function parseDeepSeekUsage(body: unknown): UsageWindow[] {
    if (!isRecord(body) || !Array.isArray(body.balance_infos)) {
        return [];
    }

    const infos = body.balance_infos.filter(isRecord);
    const main = infos.find((info) => info.currency === "CNY") ?? infos[0];

    if (main === undefined) {
        return [];
    }

    const total = parseAmount(main.total_balance);

    if (total === undefined) {
        return [];
    }

    const granted = parseAmount(main.granted_balance) ?? 0;
    const toppedUp = parseAmount(main.topped_up_balance) ?? 0;
    const currency = typeof main.currency === "string" ? main.currency.trim() : "";
    const enough = body.is_available === true || (body.is_available !== false && total > 0);
    const totalText = formatMoney(total, currency);
    const detail = !enough
        ? `${totalText} left · not enough for calls`
        : granted > 0 && toppedUp > 0
          ? `${totalText} left · ${formatMoney(toppedUp, currency)} topped up, ${formatMoney(granted, currency)} granted`
          : `${totalText} left · available`;

    return [
        {
            id: "balance",
            tag: "",
            label: "Prepaid balance",
            detail: detail.slice(0, 120),
            state: enough ? "ok" : "limited",
        },
    ];
}

/** Extract `chatgpt_account_id` from an OpenAI OAuth JWT payload without logging or throwing. */
export function extractJwtAccountId(token: string): string | undefined {
    const parts = token.split(".");

    if (parts.length !== 3) {
        return undefined;
    }

    try {
        const decoded = Buffer.from(parts[1]!, "base64url").toString("utf8");
        const payload = JSON.parse(decoded) as Record<string, unknown>;
        const claim = payload?.[CODEX_JWT_CLAIM];

        if (typeof claim !== "object" || claim === null) {
            return undefined;
        }

        const id = (claim as Record<string, unknown>).chatgpt_account_id;

        return typeof id === "string" && id.trim() !== "" ? id : undefined;
    } catch {
        return undefined;
    }
}

/** Read at most `limit` UTF-8 bytes from a fetch response; undefined when oversized. */
async function readBoundedText(response: Response, limit: number): Promise<string | undefined> {
    const declared = numberOf(response.headers.get("content-length") ?? undefined);

    if (declared !== undefined && declared > limit) {
        await response.body?.cancel().catch(() => {});

        return undefined;
    }

    if (response.body === null) {
        const text = await response.text();

        return Buffer.byteLength(text, "utf8") <= limit ? text : undefined;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            total += value.byteLength;

            if (total > limit) {
                await reader.cancel().catch(() => {});

                return undefined;
            }

            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    return Buffer.concat(chunks).toString("utf8");
}

/** How long a 429 asks to wait, read as limits.ts reads it (seconds, a date, or ms), and kept in bounds. */
function retryAfterMs(headers: Headers, baseCooldownMs: number, now: number): number {
    const at = retryAfter(Object.fromEntries(headers), now);
    const ms = at === undefined ? undefined : at - now;

    if (ms === undefined || ms <= baseCooldownMs) {
        return baseCooldownMs;
    }

    return Math.min(USAGE_REFRESH_MAX_RETRY_MS, Math.round(ms));
}

export type UsageRefresherDeps = {
    store: UsageStore;
    getToken: (providerId: string, signal: AbortSignal) => Promise<string | undefined>;
    /** How to ask a provider that a module registered, which has no endpoint here (`app/model-providers-api.ts`). */
    ownUsage?: (
        providerId: string,
    ) => ((signal: AbortSignal) => Promise<UsageWindow[]>) | undefined;
    fetch?: typeof fetch;
    now?: () => number;
    cooldownMs?: number;
};

type SingleRefreshOutcome =
    { status: "refreshed" } | { status: "cooldown"; remainingMs: number } | { status: "failed" };

/**
 * Fetches live subscription usage on demand with per-provider cooldowns and single-flight deduplication so repeated
 * clicks never spam upstream endpoints.
 */
export class UsageRefresher {
    readonly #deps: UsageRefresherDeps;
    readonly #fetch: typeof fetch;
    readonly #now: () => number;
    readonly #cooldownMs: number;
    readonly #cooldownUntil = new Map<string, number>();
    readonly #epoch = new Map<string, number>();
    readonly #inFlight = new Map<string, Promise<SingleRefreshOutcome>>();
    readonly #controllers = new Map<string, AbortController>();

    constructor(deps: UsageRefresherDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetch ?? globalThis.fetch;
        this.#now = deps.now ?? Date.now;
        this.#cooldownMs = deps.cooldownMs ?? USAGE_REFRESH_COOLDOWN_MS;
    }

    /** Clear a provider's cooldown and invalidate any in-flight request (e.g. after sign-in or sign-out). */
    forget(providerId: string): void {
        this.#epoch.set(providerId, (this.#epoch.get(providerId) ?? 0) + 1);
        this.#cooldownUntil.delete(providerId);
        this.#inFlight.delete(providerId);
        this.#controllers.get(providerId)?.abort();
        this.#controllers.delete(providerId);
    }

    /** Refresh one or more refreshable subscription providers, honoring cooldowns and deduplicating concurrent calls. */
    async refresh(
        providerIds: readonly string[],
        signal?: AbortSignal,
    ): Promise<{ refreshed: string[]; cooldownMs: number; failed: string[] }> {
        const unique = [...new Set(providerIds)].filter(
            (id) => REFRESHABLE_SUBSCRIPTIONS.has(id) || this.#deps.ownUsage?.(id) !== undefined,
        );
        const refreshed: string[] = [];
        const failed: string[] = [];
        let cooldownMs = 0;

        await Promise.all(
            unique.map(async (providerId) => {
                const outcome = await this.#refreshOne(providerId, signal);

                if (outcome.status === "refreshed") {
                    refreshed.push(providerId);
                } else if (outcome.status === "cooldown") {
                    cooldownMs = Math.max(cooldownMs, outcome.remainingMs);
                } else {
                    failed.push(providerId);
                }
            }),
        );

        return { refreshed, cooldownMs, failed };
    }

    #refreshOne(providerId: string, signal?: AbortSignal): Promise<SingleRefreshOutcome> {
        const running = this.#inFlight.get(providerId);

        if (running !== undefined) {
            return running;
        }

        const now = this.#now();
        const until = this.#cooldownUntil.get(providerId) ?? 0;

        if (now < until) {
            return Promise.resolve({ status: "cooldown", remainingMs: until - now });
        }

        const epoch = this.#epoch.get(providerId) ?? 0;
        const controller = new AbortController();
        const work = this.#fetchProvider(providerId, epoch, controller, signal).finally(() => {
            if (this.#inFlight.get(providerId) === work) {
                this.#inFlight.delete(providerId);
            }

            if (this.#controllers.get(providerId) === controller) {
                this.#controllers.delete(providerId);
            }
        });

        this.#controllers.set(providerId, controller);
        this.#inFlight.set(providerId, work);

        return work;
    }

    async #fetchProvider(
        providerId: string,
        epoch: number,
        controller: AbortController,
        signal?: AbortSignal,
    ): Promise<SingleRefreshOutcome> {
        const stale = () => (this.#epoch.get(providerId) ?? 0) !== epoch;
        const timeout = AbortSignal.timeout(USAGE_REFRESH_TIMEOUT_MS);
        const signals =
            signal === undefined
                ? [controller.signal, timeout]
                : [controller.signal, signal, timeout];
        const combined = AbortSignal.any(signals);
        const startedAt = this.#now();

        this.#cooldownUntil.set(providerId, startedAt + this.#cooldownMs);

        try {
            const own = this.#deps.ownUsage?.(providerId);

            if (own !== undefined) {
                const windows = await own(combined);

                if (stale() || windows.length === 0) {
                    return { status: "failed" };
                }

                this.#deps.store.recordWindows(providerId, windows);

                return { status: "refreshed" };
            }

            const token = await this.#deps.getToken(providerId, combined);

            if (stale() || !isUsableUsageToken(providerId, token)) {
                return { status: "failed" };
            }

            const credential = token!.trim();
            let url: string;
            let headers: Record<string, string>;
            let optionalUrl: string | undefined;

            if (providerId === "anthropic") {
                url = ANTHROPIC_USAGE_URL;
                headers = {
                    Authorization: `Bearer ${credential}`,
                    "anthropic-beta": ANTHROPIC_OAUTH_BETA,
                    Accept: "application/json",
                    "User-Agent": ANTHROPIC_USER_AGENT,
                    "x-app": "cli",
                };
            } else if (providerId === "openai-codex") {
                url = CODEX_USAGE_URL;
                headers = {
                    Authorization: `Bearer ${credential}`,
                    Accept: "application/json",
                    originator: "pi",
                };

                const accountId = extractJwtAccountId(credential);

                if (accountId !== undefined) {
                    headers["chatgpt-account-id"] = accountId;
                }
            } else if (providerId === "opencode-go") {
                url = OPENCODE_GO_USAGE_URL;
                headers = {
                    Authorization: `Bearer ${credential}`,
                    Accept: "application/json",
                };
            } else if (providerId === "xai") {
                url = GROK_BILLING_URL;
                optionalUrl = GROK_SETTINGS_URL;
                headers = {
                    Authorization: `Bearer ${credential}`,
                    "x-xai-token-auth": GROK_TOKEN_AUTH,
                    Accept: "application/json",
                };
            } else if (providerId === "zai") {
                url = ZAI_QUOTA_URL;
                optionalUrl = ZAI_PLANS_URL;
                headers = {
                    Authorization: `Bearer ${credential}`,
                    Accept: "application/json",
                };
            } else if (providerId === "minimax") {
                url = MINIMAX_USAGE_URL;
                headers = {
                    Authorization: `Bearer ${credential}`,
                    Accept: "application/json",
                };
            } else if (providerId === "deepseek") {
                url = DEEPSEEK_BALANCE_URL;
                headers = {
                    Authorization: `Bearer ${credential}`,
                    Accept: "application/json",
                };
            } else {
                return { status: "failed" };
            }

            const secondary = optionalUrl === undefined ? undefined : new AbortController();
            const optional =
                optionalUrl === undefined
                    ? undefined
                    : this.#fetchOptionalJson(
                          optionalUrl,
                          headers,
                          AbortSignal.any([
                              combined,
                              secondary!.signal,
                              AbortSignal.timeout(USAGE_OPTIONAL_TIMEOUT_MS),
                          ]),
                      );

            try {
                const response = await this.#fetch(url, {
                    method: "GET",
                    headers,
                    redirect: "error",
                    signal: combined,
                });
                const at = this.#now();

                if (stale()) {
                    await response.body?.cancel().catch(() => {});

                    return { status: "failed" };
                }

                if (response.status === 429) {
                    const waitMs = retryAfterMs(response.headers, this.#cooldownMs, at);

                    this.#cooldownUntil.set(providerId, at + waitMs);
                    await response.body?.cancel().catch(() => {});

                    return { status: "failed" };
                }

                if (!response.ok) {
                    await response.body?.cancel().catch(() => {});

                    return { status: "failed" };
                }

                const text = await readBoundedText(response, MAX_USAGE_BODY_BYTES);

                if (stale()) {
                    return { status: "failed" };
                }

                const extra = optional === undefined ? undefined : await optional;

                if (stale()) {
                    return { status: "failed" };
                }

                let windows: UsageWindow[] = [];

                if (text !== undefined) {
                    try {
                        const parsed: unknown = JSON.parse(text);

                        windows =
                            providerId === "anthropic"
                                ? parseAnthropicUsage(parsed)
                                : providerId === "openai-codex"
                                  ? parseCodexUsage(parsed, at)
                                  : providerId === "opencode-go"
                                    ? parseOpenCodeGoUsage(parsed)
                                    : providerId === "xai"
                                      ? parseGrokUsage(parsed, grokPlanTier(extra))
                                      : providerId === "zai"
                                        ? parseZaiUsage(parsed, zaiPlanName(extra))
                                        : providerId === "minimax"
                                          ? parseMiniMaxUsage(parsed)
                                          : parseDeepSeekUsage(parsed);
                    } catch {
                        windows = [];
                    }
                }

                if (windows.length === 0) {
                    windows = parseUsage(responseFacts(response.status, response.headers), at);
                }

                if (stale() || windows.length === 0) {
                    return { status: "failed" };
                }

                this.#deps.store.recordWindows(providerId, windows, at);

                return { status: "refreshed" };
            } finally {
                secondary?.abort();
            }
        } catch {
            return { status: "failed" };
        }
    }

    /** Fetch a nice-to-have metadata endpoint (e.g. plan tier) with bounded read; never throws or fails the refresh. */
    async #fetchOptionalJson(
        url: string,
        headers: Record<string, string>,
        signal: AbortSignal,
    ): Promise<unknown> {
        try {
            const response = await this.#fetch(url, {
                method: "GET",
                headers,
                redirect: "error",
                signal,
            });

            if (!response.ok) {
                await response.body?.cancel().catch(() => {});

                return undefined;
            }

            const text = await readBoundedText(response, MAX_USAGE_BODY_BYTES);

            return text === undefined ? undefined : (JSON.parse(text) as unknown);
        } catch {
            return undefined;
        }
    }
}

const MAX_SAVED_AGE_MS = 7 * 86_400_000;

/** What each provider's newest response said about its limits. Optionally persisted (non-secret windows only). */
export class UsageStore {
    readonly #entries = new Map<string, Entry>();
    readonly #deps: UsageDeps;
    readonly #now: () => number;

    constructor(deps: UsageDeps) {
        this.#deps = deps;
        this.#now = deps.now ?? Date.now;
        this.#load();
    }

    /** A response of this provider's came. Responses that say nothing and are server errors count for nothing. */
    record(provider: string, facts: UsageFacts, at: number = this.#now()): void {
        const windows = parseUsage(facts, at);
        const before = this.#entries.get(provider);

        if (windows.length === 0) {
            // A server error says nothing about whether the provider reports usage.
            if (facts.status >= 500 || before !== undefined) {
                return;
            }

            this.#entries.set(provider, { windows: [], at, silent: true });
            this.#save();
            this.#deps.changed();

            return;
        }

        windows.push(...this.kept(provider, windows, at));
        this.#entries.set(provider, { windows, at, silent: false });
        this.#save();

        if (JSON.stringify(before?.windows) !== JSON.stringify(windows) || before?.silent) {
            this.#deps.changed();
        }
    }

    /** The windows of one model (a weekly Opus limit) that a response does not name: each holds until its reset. */
    kept(
        provider: string,
        windows: readonly UsageWindow[],
        at: number = this.#now(),
    ): UsageWindow[] {
        return (this.#entries.get(provider)?.windows ?? []).filter(
            ({ id, model, resetAt = 0 }) =>
                model !== undefined && resetAt > at && !windows.some((each) => each.id === id),
        );
    }

    /** Record windows obtained directly from an on-demand subscription usage check, always updating `asOf`. */
    recordWindows(provider: string, windows: UsageWindow[], at: number = this.#now()): void {
        if (windows.length === 0) {
            return;
        }

        this.#entries.set(provider, { windows, at, silent: false });
        this.#save();
        this.#deps.changed();
    }

    /** A sign-in or sign-out: the numbers were another account's. */
    forget(provider: string): void {
        if (this.#entries.delete(provider)) {
            this.#save();
            this.#deps.changed();
        }
    }

    /** What is known of one provider now, `held` being what the limit gate says. */
    view(
        provider: {
            id: string;
            name: string;
            kind: UsageProvider["kind"];
            refreshable?: true;
        },
        held?: UsageProvider["held"],
        modelHolds: NonNullable<UsageProvider["modelHolds"]> = [],
    ): UsageProvider {
        const entry = this.#entries.get(provider.id);

        return {
            ...provider,
            status:
                entry === undefined || (entry.silent && provider.refreshable === true)
                    ? "no-data"
                    : entry.silent
                      ? "not-reported"
                      : "reported",
            ...(entry === undefined || entry.silent ? {} : { asOf: entry.at }),
            windows: entry?.windows ?? [],
            ...(held === undefined ? {} : { held }),
            ...(modelHolds.length === 0 ? {} : { modelHolds }),
        };
    }

    /** The ids of the providers that sent a response since the server started. */
    seen(): string[] {
        return [...this.#entries.keys()];
    }

    /** Persist last-known non-secret window snapshots atomically so restarts do not blank usage. */
    #save(): void {
        const file = this.#deps.file;

        if (file === undefined) {
            return;
        }

        const entries: Record<string, Entry> = {};

        for (const [provider, entry] of this.#entries) {
            entries[provider] = entry;
        }

        try {
            writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
            renameSync(`${file}.tmp`, file);
        } catch (error) {
            this.#deps.log?.(`Provider usage not saved: ${String(error)}`);
        }
    }

    /** Restore last-known usage snapshots from disk; a missing, stale, or damaged file is ignored cleanly. */
    #load(): void {
        const file = this.#deps.file;

        if (file === undefined) {
            return;
        }

        let text: string;

        try {
            text = readFileSync(file, "utf8");
        } catch {
            return;
        }

        try {
            const saved = JSON.parse(text) as { version?: unknown; entries?: unknown };

            if (
                saved.version !== 1 ||
                typeof saved.entries !== "object" ||
                saved.entries === null ||
                Array.isArray(saved.entries)
            ) {
                return;
            }

            const now = this.#now();

            for (const [provider, raw] of Object.entries(
                saved.entries as Record<string, unknown>,
            ).slice(0, 100)) {
                if (provider === "" || provider.length > 100) {
                    continue;
                }

                const entry = this.#restoredEntry(raw, now);

                if (entry !== undefined) {
                    this.#entries.set(provider, entry);
                }
            }
        } catch (error) {
            this.#deps.log?.(`Provider usage file ignored: ${String(error)}`);
        }
    }

    #restoredEntry(raw: unknown, now: number): Entry | undefined {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return undefined;
        }

        const obj = raw as Record<string, unknown>;
        const at = obj.at;
        const silent = obj.silent;

        if (
            typeof at !== "number" ||
            !Number.isFinite(at) ||
            at > now + 60_000 ||
            at < now - MAX_SAVED_AGE_MS ||
            typeof silent !== "boolean" ||
            !Array.isArray(obj.windows)
        ) {
            return undefined;
        }

        if (silent) {
            return { windows: [], at, silent: true };
        }

        const windows: UsageWindow[] = [];

        for (const item of obj.windows.slice(0, 20)) {
            const restored = this.#restoredWindow(item);

            if (restored !== undefined) {
                windows.push(restored);
            }
        }

        if (windows.length === 0) {
            return undefined;
        }

        // Drop entries whose windows all carried reset timestamps that already passed while down.
        if (windows.every((window) => window.resetAt !== undefined && window.resetAt <= now)) {
            return undefined;
        }

        return { windows, at, silent: false };
    }

    #restoredWindow(raw: unknown): UsageWindow | undefined {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return undefined;
        }

        const obj = raw as Record<string, unknown>;
        const text = (value: unknown, max = 120) =>
            typeof value === "string" && value.length <= max ? value : undefined;
        const id = text(obj.id, 60);
        const tag = text(obj.tag, 30);
        const label = text(obj.label, 120);
        const state = obj.state;

        if (
            id === undefined ||
            id === "" ||
            tag === undefined ||
            label === undefined ||
            (state !== "ok" && state !== "low" && state !== "limited")
        ) {
            return undefined;
        }

        const left =
            typeof obj.left === "number" &&
            Number.isFinite(obj.left) &&
            obj.left >= 0 &&
            obj.left <= 100
                ? obj.left
                : undefined;
        const resetAt =
            typeof obj.resetAt === "number" && Number.isFinite(obj.resetAt) && obj.resetAt > 0
                ? obj.resetAt
                : undefined;
        const detail = text(obj.detail, 120);
        const model = text(obj.model, 60);

        return {
            id,
            tag,
            label,
            ...(left === undefined ? {} : { left }),
            ...(obj.tiny === true ? { tiny: true as const } : {}),
            ...(detail === undefined ? {} : { detail }),
            ...(resetAt === undefined ? {} : { resetAt }),
            ...(model === undefined ? {} : { model }),
            state,
        };
    }
}
