// Pure helpers for optional per-model ordinary-session auto-compaction thresholds.

/** Lowest configurable per-model auto-compaction context token threshold. */
export const MIN_AUTO_COMPACT_TOKENS = 10_000;

/**
 * Parse a human-entered token threshold (`"400k"`, `"400K"`, `"400,000"`, `"400000"`, `"0.4m"`,
 * `"1.5M"`, `"400_000"`) into a rounded positive integer. Empty/blank text returns `null`; invalid
 * input returns `NaN`.
 */
export function parseTokenThreshold(text) {
    if (text === null || text === undefined) {
        return null;
    }

    const trimmed = String(text).trim();

    if (trimmed === "") {
        return null;
    }

    const compact = trimmed.replace(/[,_\s]+/g, "");
    const match = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(compact);

    if (match === null) {
        return Number.NaN;
    }

    const base = Number(match[1]);
    const unit = match[2]?.toLowerCase();
    const factor = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
    const value = Math.round(base * factor);

    if (!Number.isSafeInteger(value) || value <= 0) {
        return Number.NaN;
    }

    return value;
}

/**
 * Format a positive token threshold into a compact lossless label such as `"400k"`, `"1.5M"`,
 * or `"45,500"`.
 */
export function formatTokenThreshold(tokens) {
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) {
        return "";
    }

    if (tokens >= 1_000_000 && tokens % 10_000 === 0) {
        return `${Number((tokens / 1_000_000).toFixed(2))}M`;
    }

    if (tokens >= 1_000 && tokens % 1_000 === 0) {
        return `${tokens / 1_000}k`;
    }

    return tokens.toLocaleString("en-US");
}

/** Look up a model's configured ordinary-session auto-compact threshold safely from `hello.server`. */
export function thresholdOf(server, model) {
    const map = server?.modelAutoCompactAt;

    if (!map || typeof map !== "object" || !model) {
        return undefined;
    }

    const id = model.modelId ?? model.id;

    if (typeof model.provider !== "string" || typeof id !== "string") {
        return undefined;
    }

    const spec = `${model.provider}/${id}`;

    if (!Object.hasOwn(map, spec)) {
        return undefined;
    }

    const value = map[spec];

    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
}
