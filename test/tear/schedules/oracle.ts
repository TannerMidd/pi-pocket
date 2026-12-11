// An independent oracle of schedule times in one zone (scratch, not for a PR). It does not use src/server/when.ts:
// it scans the zone's wall clock in 5-minute steps, which is exact for times on 5-minute marks in a zone whose
// offsets are whole hours (America/Chicago).
export const ZONE = "America/Chicago";

const STEP = 5 * 60_000;
const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
});

export type Local = { date: string; hm: number };

const localCache = new Map<number, Local>();

export function local(t: number): Local {
    const key = Math.floor(t / 60_000);
    const hit = localCache.get(key);

    if (hit !== undefined) {
        return hit;
    }

    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    const value = {
        date: `${p.year}-${p.month}-${p.day}`,
        hm: Number(p.hour) * 60 + Number(p.minute),
    };

    localCache.set(key, value);

    return value;
}

function dateUtc(date: string): number {
    const [y, m, d] = date.split("-").map(Number);

    return Date.UTC(y!, m! - 1, d!);
}

export function addDays(date: string, n: number): string {
    return new Date(dateUtc(date) + n * 86_400_000).toISOString().slice(0, 10);
}

export function weekday(date: string): number {
    return new Date(dateUtc(date)).getUTCDay();
}

const dayCache = new Map<string, [number, number][]>();

/** Every 5-minute instant whose wall-clock date is `date`, with its minute of the day. */
function instants(date: string): [number, number][] {
    const hit = dayCache.get(date);

    if (hit !== undefined) {
        return hit;
    }

    const out: [number, number][] = [];
    const base = dateUtc(date);

    for (let t = base - 14 * 3_600_000; t < base + 38 * 3_600_000; t += STEP) {
        const l = local(t);

        if (l.date === date) {
            out.push([t, l.hm]);
        }
    }

    dayCache.set(date, out);

    return out;
}

const hmOf = (s: string) => {
    const [h, m] = s.split(":").map(Number);

    return h! * 60 + m!;
};

/**
 * The instant the docs give for wall-clock `at` on `date`: the first one that shows it (a time that happens twice is
 * the first); a time skipped when clocks go forward is the moment after the gap (2:30 is 3:30).
 */
export function slot(date: string, at: string): number {
    const want = hmOf(at);
    const all = instants(date);
    const exact = all.find(([, hm]) => hm === want);

    if (exact !== undefined) {
        return exact[0];
    }

    const shifted = all.find(([, hm]) => hm === want + 60);

    if (shifted === undefined) {
        throw new Error(`oracle: no instant for ${date} ${at}`);
    }

    return shifted[0];
}

export type Rule =
    | { kind: "in"; minutes: number }
    | { kind: "at"; at: string; tomorrow?: boolean }
    | { kind: "every"; minutes: number }
    | { kind: "daily"; at: string; days?: number[] }
    | { kind: "window"; minutes: number; from: string; to: string; days?: number[] };

export const repeats = (rule: Rule) =>
    rule.kind === "every" || rule.kind === "daily" || rule.kind === "window";

function windowsAround(
    rule: Extract<Rule, { kind: "window" }>,
    t: number,
    before: number,
    ahead: number,
) {
    const today = local(t).date;
    const out: { start: number; end: number; date: string }[] = [];

    for (let i = -before; i <= ahead; i++) {
        const date = addDays(today, i);

        if (rule.days !== undefined && !rule.days.includes(weekday(date))) {
            continue;
        }

        const overnight = rule.to <= rule.from;

        out.push({
            start: slot(date, rule.from),
            end: slot(overnight ? addDays(date, 1) : date, rule.to),
            date,
        });
    }

    return out;
}

/** Whether a windowed repeat's window is open at `t` (start included, end excluded). */
export function inWindow(rule: Rule, t: number): boolean {
    if (rule.kind !== "window") {
        return true;
    }

    return windowsAround(rule, t, 1, 0).some((w) => t >= w.start && t < w.end);
}

/** The first time of a clock or window repeat after `after`. */
export function nextAfter(rule: Rule, after: number): number {
    if (rule.kind === "daily") {
        const today = local(after).date;

        for (let i = 0; i <= 9; i++) {
            const date = addDays(today, i);

            if (rule.days !== undefined && !rule.days.includes(weekday(date))) {
                continue;
            }

            const s = slot(date, rule.at);

            if (s > after) {
                return s;
            }
        }

        throw new Error("oracle: no daily slot");
    }

    if (rule.kind === "window") {
        let best: number | undefined;
        const step = rule.minutes * 60_000;

        for (const w of windowsAround(rule, after, 1, 9)) {
            for (let run = w.start; run < w.end; run += step) {
                if (run > after) {
                    if (best === undefined || run < best) {
                        best = run;
                    }

                    break;
                }
            }
        }

        if (best === undefined) {
            throw new Error("oracle: no window run");
        }

        return best;
    }

    if (rule.kind === "every") {
        return after + rule.minutes * 60_000;
    }

    throw new Error("oracle: not a repeat");
}

/** When a schedule set up at `created` goes out first. */
export function firstTime(rule: Rule, created: number): number {
    switch (rule.kind) {
        case "in":
            return created + rule.minutes * 60_000;

        case "at": {
            if (rule.tomorrow === true) {
                return slot(addDays(local(created).date, 1), rule.at);
            }

            return nextAfter({ kind: "daily", at: rule.at }, created);
        }

        default:
            return nextAfter(rule, created);
    }
}

/** Whether `t` is one of the rule's times (clock and window repeats). */
export function isSlot(rule: Rule, t: number): boolean {
    if (rule.kind === "daily" || rule.kind === "window") {
        return nextAfter(rule, t - 1) === t;
    }

    return true;
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** The words a person types for the rule. */
export function words(rule: Rule): string {
    const days = (d?: number[]) =>
        d === undefined
            ? "day"
            : d.join() === "1,2,3,4,5"
              ? "weekday"
              : d.map((x) => DAYS[x]).join(",");

    switch (rule.kind) {
        case "in":
            return `in ${rule.minutes}m`;
        case "at":
            return rule.tomorrow === true ? `tomorrow ${rule.at}` : rule.at;
        case "every":
            return `every ${rule.minutes}m`;
        case "daily":
            return `every ${days(rule.days)} ${rule.at}`;
        case "window":
            return `every ${rule.minutes}m between ${rule.from} and ${rule.to}${rule.days === undefined ? "" : ` on ${days(rule.days) === "weekday" ? "weekdays" : days(rule.days)}`}`;
    }
}
