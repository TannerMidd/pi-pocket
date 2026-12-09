/**
 * Idle prompt-cache warming policy types, parsers, and labels shared across config, durable session metadata, the
 * cache keeper, HTTP routes, and live views. Pure functions only.
 */
import { HttpError } from "./errors.ts";

/** Global default for idle prompt-cache warming (`config.json`). Default is `"off"`. */
export type IdleWarmMode = "off" | "auto" | { minutes: number };

/** Per-session override (`SessionMeta.idleCacheWarm`). Absent or `"inherit"` follows the global default. */
export type SessionIdleWarmMode = "inherit" | IdleWarmMode;

/** Upper bound on custom positive whole minutes (24 hours) to prevent nonsensical input while allowing any practical X. */
export const MAX_IDLE_WARM_MINUTES = 1440;

/** Optional UI quick presets in minutes; users may always enter any positive whole number of minutes. */
export const IDLE_WARM_PRESETS = [15, 30, 60, 120] as const;

export type SessionIdleWarmState = "off" | "ready" | "warming" | "stopped" | "ineligible";

/** Live idle warming status exposed for an ordinary session (never contains secrets, prompts, or credentials). */
export type SessionIdleWarmStatus = {
    /** Stored session preference (`"inherit"` when absent). */
    override: SessionIdleWarmMode;
    /** Effective policy resolved against the current global default. */
    effective: IdleWarmMode;
    /** Current runtime state for this session's idle warming. */
    state: SessionIdleWarmState;
    /** Human-readable reason when stopped or ineligible. */
    reason?: string;
    /** Warm requests sent during the current or most recent idle stretch. */
    warms: number;
    /** Dollars spent on warm requests during the current or most recent idle stretch. */
    spent: number;
    /** Epoch ms of next scheduled refresh when `state === "warming"`. */
    nextAt?: number;
    /** Epoch ms when the idle countdown or hard cap ends when `state === "warming"`. */
    untilAt?: number;
};

/** Owner-only global idle warming summary shown in Providers and returned by stop-all. */
export type GlobalIdleWarmStatus = {
    mode: IdleWarmMode;
    warming: number;
    warms: number;
    spent: number;
};

/** Normalize a stored global mode from `config.json`, falling back safely to `"off"`. */
export function normalizeIdleWarmMode(raw: unknown): IdleWarmMode {
    if (raw === "off" || raw === "auto") {
        return raw;
    }

    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const minutes = (raw as { minutes?: unknown }).minutes;

        if (
            typeof minutes === "number" &&
            Number.isSafeInteger(minutes) &&
            minutes >= 1 &&
            minutes <= MAX_IDLE_WARM_MINUTES
        ) {
            return { minutes };
        }
    }

    return "off";
}

/** Normalize a stored per-session override from `SessionMeta`, falling back safely to `"inherit"`. */
export function normalizeSessionIdleWarmMode(raw: unknown): SessionIdleWarmMode {
    if (raw === undefined || raw === null || raw === "inherit") {
        return "inherit";
    }

    if (raw === "off" || raw === "auto") {
        return raw;
    }

    if (typeof raw === "object" && !Array.isArray(raw)) {
        const minutes = (raw as { minutes?: unknown }).minutes;

        if (
            typeof minutes === "number" &&
            Number.isSafeInteger(minutes) &&
            minutes >= 1 &&
            minutes <= MAX_IDLE_WARM_MINUTES
        ) {
            return { minutes };
        }
    }

    return "inherit";
}

/** Parse and validate a global idle warming setting from an API request body. */
export function parseIdleWarmMode(raw: unknown): IdleWarmMode {
    if (raw === "off" || raw === "auto") {
        return raw;
    }

    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const keys = Object.keys(raw);
        const minutes = (raw as { minutes?: unknown }).minutes;

        if (
            keys.length === 1 &&
            keys[0] === "minutes" &&
            typeof minutes === "number" &&
            Number.isSafeInteger(minutes) &&
            minutes >= 1 &&
            minutes <= MAX_IDLE_WARM_MINUTES
        ) {
            return { minutes };
        }
    }

    throw new HttpError(
        400,
        `idleCacheWarm must be "off", "auto", or { minutes } (a whole number from 1 to ${MAX_IDLE_WARM_MINUTES})`,
    );
}

/** Parse and validate a per-session idle warming override (`"inherit"` or `null` clears the override). */
export function parseSessionIdleWarmMode(raw: unknown): SessionIdleWarmMode {
    if (raw === null || raw === "inherit") {
        return "inherit";
    }

    return parseIdleWarmMode(raw);
}

/** Resolve a session's effective mode against the global default. */
export function resolveIdleWarmMode(
    override: SessionIdleWarmMode,
    globalMode: IdleWarmMode,
): IdleWarmMode {
    return override === "inherit" ? globalMode : override;
}

/** Structural equality for idle warm modes. */
export function sameIdleWarmMode(a: SessionIdleWarmMode, b: SessionIdleWarmMode): boolean {
    if (typeof a === "string" || typeof b === "string") {
        return a === b;
    }

    return a.minutes === b.minutes;
}

/** Compact human-readable label for activity lines and UI hints. */
export function formatIdleWarmMode(mode: SessionIdleWarmMode): string {
    if (mode === "inherit") {
        return "default";
    }

    if (mode === "off") {
        return "off";
    }

    if (mode === "auto") {
        return "while worthwhile";
    }

    return mode.minutes === 1 ? "1 min" : `${mode.minutes} min`;
}
