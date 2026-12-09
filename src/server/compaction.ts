/**
 * Pi's compaction settings for Pi Durable, with each model's own thresholds: Pi's `compaction.modelOverrides`, keyed
 * by `provider/modelId`, resolved by Pi itself (its checks, project over user settings). Where Pi's settings give no
 * `reserveTokens`, each model gets room for its summary (`summaryReserve`).
 */
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
    type CompactionPolicy,
    type CompactionSettings,
    DEFAULT_COMPACTION_POLICY,
} from "@earendil-works/pi-durable";
import { describe } from "./errors.ts";

/** What `summaryReserve` reads of a model. */
export type ReserveModel = {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow: number;
    readonly maxTokens: number;
};

/**
 * The most free context kept by default. Pi Durable's summary budget is then 26,214 tokens: room for a long session's
 * summary (about 16,000 tokens of output, thinking included, in the session that showed the fault), without compacting
 * much earlier than before.
 */
export const RESERVE_LIMIT = 32_768;

/** Minimum headroom above `keepRecentTokens` so auto-compaction frees context instead of looping. */
export const MIN_AUTO_COMPACT_HEADROOM = 20_000;

/**
 * The free context kept for a model when Pi's settings give none. Pi Durable writes a summary in at most 80% of it
 * (`maxTokens = 0.8 × reserveTokens`), and that budget holds the model's thinking as well as the summary. Its default,
 * 16,384, gives 13,107 tokens, and a long session's summary grows past that: each one folds in the one before, so a
 * session whose summary hits the limit can no longer compact, and every run after fails. This keeps room for all the
 * output the model can write, up to `RESERVE_LIMIT` and a quarter of its context window, and never less than Pi
 * Durable's default.
 */
export function summaryReserve(model: ReserveModel): number {
    const fallback = DEFAULT_COMPACTION_POLICY.reserveTokens;
    const output = model.maxTokens > 0 ? Math.ceil(model.maxTokens / 0.8) : RESERVE_LIMIT;
    const quarter = model.contextWindow > 0 ? Math.floor(model.contextWindow / 4) : fallback;

    return Math.max(fallback, Math.min(output, RESERVE_LIMIT, quarter));
}

/** The model names that Pi's settings (user and project, merged) give compaction values of their own. */
function overridden(raw: ReturnType<SettingsManager["getSettings"]>["compaction"]): string[] {
    return Object.keys(raw?.modelOverrides ?? {});
}

const FIELDS = ["reserveTokens", "keepRecentTokens"] as const;

const whole = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Pi's general values; one that Pi refuses is left out, not all of them. */
function readGeneral(
    settings: SettingsManager,
    once: (message: string) => void,
): Partial<CompactionPolicy> {
    try {
        return settings.getCompactionSettings();
    } catch {
        const general: Partial<CompactionPolicy> = { enabled: settings.getCompactionEnabled() };

        for (const field of FIELDS) {
            try {
                general[field] =
                    field === "reserveTokens"
                        ? settings.getCompactionReserveTokens()
                        : settings.getCompactionKeepRecentTokens();
            } catch (error) {
                once(`Pi's compaction.${field} is left out: ${describe(error)}`);
            }
        }

        return general;
    }
}

const validOverride = (
    raw: ReturnType<SettingsManager["getSettings"]>["compaction"],
    model: ReserveModel,
) => {
    const entry = raw?.modelOverrides?.[`${model.provider}/${model.id}`];

    return typeof entry === "object" &&
        entry !== null &&
        (entry.reserveTokens === undefined || whole(entry.reserveTokens)) &&
        (entry.keepRecentTokens === undefined || whole(entry.keepRecentTokens))
        ? entry
        : undefined;
};

/** A model's normal compaction `reserveTokens` (Pi override -> general -> `summaryReserve`). */
export function normalCompactionReserve(settings: SettingsManager, model: ReserveModel): number {
    const raw = settings.getSettings().compaction;
    const own = validOverride(raw, model)?.reserveTokens;

    if (own !== undefined) {
        return own;
    }

    if (raw?.reserveTokens !== undefined) {
        const general = readGeneral(settings, () => {}).reserveTokens;

        return whole(general) ? general : DEFAULT_COMPACTION_POLICY.reserveTokens;
    }

    return summaryReserve(model);
}

/** A model's normal `keepRecentTokens` (Pi override -> general -> Pi Durable default). */
export function normalKeepRecentTokens(settings: SettingsManager, model: ReserveModel): number {
    const own = validOverride(settings.getSettings().compaction, model)?.keepRecentTokens;

    if (own !== undefined) {
        return own;
    }

    const general = readGeneral(settings, () => {}).keepRecentTokens;

    return whole(general) ? general : DEFAULT_COMPACTION_POLICY.keepRecentTokens;
}

/** Lowest safe auto-compaction threshold for `model`: `keepRecentTokens + MIN_AUTO_COMPACT_HEADROOM`. */
export const minAutoCompactThreshold = (settings: SettingsManager, model: ReserveModel): number =>
    normalKeepRecentTokens(settings, model) + MIN_AUTO_COMPACT_HEADROOM;

/** Highest meaningful auto-compaction threshold for `model`: above this, its safety reserve compacts sooner. */
export const maxAutoCompactThreshold = (settings: SettingsManager, model: ReserveModel): number =>
    Math.max(0, model.contextWindow - normalCompactionReserve(settings, model));

/**
 * What Pi Durable compacts by, read afresh at each call: Pi's settings, and for each model with values of its own,
 * those, plus any optional per-model ordinary-session auto-compaction thresholds (`thresholds`). A value Pi refuses is
 * left out and reported once through `warn`, so the others still count: a general value falls back to Pi Durable's own,
 * and an override that is refused (not a whole number, or a name with no provider) goes whole.
 */
export function compactionReader(
    settings: SettingsManager,
    warn: (message: string) => void,
    models: () => Iterable<ReserveModel> = () => [],
    thresholds: () => Readonly<Record<string, number>> = () => ({}),
): () => CompactionSettings {
    const warned = new Set<string>();

    const once = (message: string) => {
        if (!warned.has(message)) {
            warned.add(message);
            warn(message);
        }
    };

    let cachedKey: string | undefined;
    let cachedModels: Iterable<ReserveModel> | undefined;
    let cachedCount: number | undefined;
    let cachedResult: CompactionSettings | undefined;

    return () => {
        const general = readGeneral(settings, once);
        const raw = settings.getSettings().compaction;
        const activeThresholds = thresholds();
        const hasThresholds = Object.keys(activeThresholds).length > 0;
        const key = JSON.stringify([general, raw, activeThresholds]);
        const list = raw?.reserveTokens === undefined || hasThresholds ? models() : undefined;
        const count = Array.isArray(list) ? list.length : undefined;

        if (
            cachedResult !== undefined &&
            key === cachedKey &&
            list === cachedModels &&
            count === cachedCount
        ) {
            return cachedResult;
        }

        const modelOverrides: Record<string, Partial<CompactionPolicy>> = {};

        for (const name of overridden(raw)) {
            try {
                const slash = name.indexOf("/");
                const entry = raw?.modelOverrides?.[name];

                if (slash <= 0) {
                    throw new Error("the name must be provider/modelId");
                }

                if (typeof entry !== "object" || entry === null) {
                    throw new Error("expected an object");
                }

                const own: Partial<CompactionPolicy> = {};

                for (const field of FIELDS) {
                    const value = entry[field] ?? general[field];

                    if (value === undefined) {
                        continue;
                    }

                    if (!whole(value)) {
                        throw new Error(
                            `${field} ${JSON.stringify(value)} is not a non-negative integer`,
                        );
                    }

                    own[field] = value;
                }

                modelOverrides[name] = own;
            } catch (error) {
                once(
                    `Pi's compaction.modelOverrides[${JSON.stringify(name)}] is left out: ${describe(error)}`,
                );
            }
        }

        // No reserve set in Pi's settings: each model gets room for its summary. One the owner gave its own keeps it.
        if (raw?.reserveTokens === undefined && list !== undefined) {
            for (const model of list) {
                const name = `${model.provider}/${model.id}`;
                const own = modelOverrides[name];

                if (own === undefined) {
                    modelOverrides[name] = { reserveTokens: summaryReserve(model) };
                } else if (raw?.modelOverrides?.[name]?.reserveTokens === undefined) {
                    own.reserveTokens = summaryReserve(model);
                }
            }
        }

        if (hasThresholds && list !== undefined) {
            const bySpec = new Map<string, ReserveModel>();

            for (const model of list) {
                bySpec.set(`${model.provider}/${model.id}`, model);
            }

            const generalKeep = whole(general.keepRecentTokens)
                ? general.keepRecentTokens
                : DEFAULT_COMPACTION_POLICY.keepRecentTokens;
            const generalReserve = whole(general.reserveTokens)
                ? general.reserveTokens
                : DEFAULT_COMPACTION_POLICY.reserveTokens;

            for (const [spec, threshold] of Object.entries(activeThresholds)) {
                const model = bySpec.get(spec);

                if (!whole(threshold) || threshold <= 0 || !model || model.contextWindow <= 0) {
                    continue;
                }

                const own = modelOverrides[spec];
                const minThreshold =
                    (own?.keepRecentTokens ?? generalKeep) + MIN_AUTO_COMPACT_HEADROOM;
                const normalReserve =
                    own?.reserveTokens ??
                    (raw?.reserveTokens !== undefined ? generalReserve : summaryReserve(model));
                const neededReserve = model.contextWindow - Math.max(threshold, minThreshold);

                if (neededReserve >= normalReserve) {
                    modelOverrides[spec] = {
                        ...(own ?? {}),
                        reserveTokens: neededReserve,
                        backgroundTokens: 0,
                    };
                }
            }
        }

        const result =
            Object.keys(modelOverrides).length === 0 ? general : { ...general, modelOverrides };

        cachedKey = key;
        cachedModels = list;
        cachedCount = count;
        cachedResult = result;

        return result;
    };
}
