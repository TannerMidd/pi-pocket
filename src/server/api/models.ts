/** Model matching and thinking-level selection. These helpers neither select an account nor authorize a model. */
import {
    type Api,
    getSupportedThinkingLevels,
    type Model,
    type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";

// A record, so a level Pi adds fails the type check until it is here too.
const LEVELS: Record<ModelThinkingLevel, true> = {
    off: true,
    minimal: true,
    low: true,
    medium: true,
    high: true,
    xhigh: true,
    max: true,
};

/** Every thinking level, lowest first: what a session's model picker, the default model, and the subagent tool take. */
export const THINKING_LEVELS: readonly ModelThinkingLevel[] = Object.freeze(
    Object.keys(LEVELS) as ModelThinkingLevel[],
);

/** Whether `level` names a thinking level. */
export function isThinkingLevel(level: unknown): level is ModelThinkingLevel {
    return typeof level === "string" && Object.hasOwn(LEVELS, level);
}

/** The highest of `model`'s thinking levels that is not above `level`; undefined when even its lowest is. */
export function levelAtMost(
    model: Model<Api>,
    level: ModelThinkingLevel,
): ModelThinkingLevel | undefined {
    const supported = model.reasoning ? getSupportedThinkingLevels(model) : ["off"];

    return THINKING_LEVELS.slice(0, THINKING_LEVELS.indexOf(level) + 1)
        .reverse()
        .find((each) => supported.includes(each));
}

/** The level a model thinks at when `level` is asked: `level` itself, else its nearest lower one, else its lowest. */
export function levelFor(model: Model<Api>, level: ModelThinkingLevel): ModelThinkingLevel {
    const supported = model.reasoning ? getSupportedThinkingLevels(model) : ["off"];

    return levelAtMost(model, level) ?? THINKING_LEVELS.find((each) => supported.includes(each))!;
}

/** Whether `spec` (`provider/id`, or an id alone) names the model `ref`. */
export function sameModel(spec: string, ref: ModelRef | undefined): boolean {
    const trimmed = spec.trim();

    return (
        ref !== undefined &&
        (trimmed === `${ref.provider}/${ref.modelId}` || trimmed === ref.modelId)
    );
}
