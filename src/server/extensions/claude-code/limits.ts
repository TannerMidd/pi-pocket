/** What Claude Code says of the limits of the person's plan, as `host.reportUsage` and `ProviderUsage` have them. */
import type { UsageLimit } from "pi-pocket";

/** Its names for the windows, and their length in minutes. */
const WINDOWS = [
    { name: "five_hour", minutes: 300 },
    { name: "seven_day", minutes: 10_080 },
    { name: "seven_day_opus", minutes: 10_080, model: "opus" },
    { name: "seven_day_sonnet", minutes: 10_080, model: "sonnet" },
];

type Fields = Record<string, unknown>;

/** The `rate_limit_info` that comes with an answer: a fraction used, and seconds. Most often only the windows that all models share. */
export function toldLimits(info: Fields): UsageLimit[] {
    const told = info.unifiedWindows as Record<string, Fields> | undefined;

    return WINDOWS.flatMap(({ name, ...window }) => {
        const { utilization, resetsAt, status } = told?.[name] ?? {};
        const reached = status === "rejected";

        return typeof utilization === "number" || reached
            ? {
                  ...window,
                  used: typeof utilization === "number" ? utilization * 100 : 100,
                  resetAt: Number(resetsAt) * 1000,
                  reached,
              }
            : [];
    });
}

/** The `rate_limits` of `get_usage`, as Anthropic answers it: percent used, and dates. */
export function askedLimits(limits: Fields | null | undefined): UsageLimit[] {
    const limit = (used: unknown, resets: unknown, minutes: number, model?: string) =>
        typeof used === "number"
            ? {
                  minutes,
                  used,
                  resetAt: Date.parse(String(resets)),
                  ...(model === undefined ? {} : { model }),
              }
            : [];

    return [
        ...WINDOWS.flatMap(({ name, minutes, model }) => {
            const window = limits?.[name] as Fields | null | undefined;

            return limit(window?.utilization, window?.resets_at, minutes, model);
        }),
        // The week of a model that has no name of its own above, such as Fable.
        ...((limits?.limits ?? []) as Fields[]).flatMap(({ kind, percent, resets_at, scope }) => {
            const model = (scope as { model?: { display_name?: string } } | null)?.model;

            return kind === "weekly_scoped" && model?.display_name
                ? limit(percent, resets_at, 10_080, model.display_name)
                : [];
        }),
    ];
}
