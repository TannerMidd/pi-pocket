// Shared parts of the tear models: coverage counts, exact expected errors, the property wrapper, and replays.
import { after } from "node:test";
import { type Gen, property, registerProfile } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";

/** A broken invariant: the run fails, and tear shrinks the plan. */
export class Failure extends Error {}

/** An error an action may meet by design: its exact message, or an anchored pattern for a message with an ID in it. */
export type ExpectedError = {
    readonly name: string;
    readonly message: string | RegExp;
    readonly status?: number;
};

/** What an action meets when a restart or a crash closes the app under it. Expected only for such an action. */
export const CLOSED: readonly ExpectedError[] = [
    { name: "session-closed", message: "Session is closed" },
    { name: "harness-closed", message: "Harness is closed" },
];

/** The name of the entry of `list` that matches `error` in full (and in status, when the entry has one), or undefined. */
export function matchExpected(error: unknown, list: readonly ExpectedError[]): string | undefined {
    const message = error instanceof Error ? error.message : String(error);
    const status = (error as { status?: unknown } | undefined)?.status;

    return list.find(
        (each) =>
            (each.status === undefined || each.status === status) &&
            (typeof each.message === "string"
                ? each.message === message
                : each.message.test(message)),
    )?.name;
}

/** The invariants and events of one model, each counted each time it is really checked or seen. */
export class Coverage {
    readonly area: string;
    readonly counts = new Map<string, number>();
    readonly #invariants: ReadonlySet<string>;

    constructor(area: string, invariants: readonly string[]) {
        this.area = area;
        this.#invariants = new Set(invariants);

        for (const name of invariants) {
            this.counts.set(`check:${name}`, 0);
        }
    }

    /** Count an event of the plan: an action done, a path taken. */
    stat(name: string, n = 1): void {
        this.counts.set(name, (this.counts.get(name) ?? 0) + n);
    }

    /** Check an invariant, and count the check. An invariant the model did not declare is a mistake in the model. */
    check(holds: boolean, name: string, detail: string): void {
        if (!this.#invariants.has(name)) {
            throw new Error(`${this.area}: invariant "${name}" is not declared`);
        }

        this.stat(`check:${name}`);

        if (!holds) {
            throw new Failure(`${name}: ${detail}`);
        }
    }

    /** One item that an invariant leaves out, for a reason the model states. Counted apart from the checks. */
    exempt(name: string): void {
        this.stat(`exempt:${name}`);
    }

    /**
     * The name of an expected error, counted, or a throw: an error that no entry of `list` matches in full (and in status,
     * when the entry has one) fails the run.
     */
    expected(error: unknown, list: readonly ExpectedError[], where: string): string {
        if (error instanceof Failure) {
            throw error;
        }

        const known = matchExpected(error, list);

        if (known === undefined) {
            throw new Error(
                `${this.area}: unexpected error in ${where}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
            );
        }

        this.stat(`expected:${where}:${known}`);

        return known;
    }

    /** The coverage table: each invariant's checks (a 0 is marked), then the events. */
    table(): string {
        const rows = [...this.counts.entries()].sort(([a], [b]) => a.localeCompare(b));
        const width = Math.max(10, ...rows.map(([name]) => name.length));
        const lines = [`coverage ${this.area}`, `${"name".padEnd(width)}  count`];

        for (const [name, count] of rows) {
            const unchecked = name.startsWith("check:") && count === 0 ? "  <- never checked" : "";

            lines.push(`${name.padEnd(width)}  ${String(count).padStart(5)}${unchecked}`);
        }

        return lines.join("\n");
    }
}

/** An anchored pattern for one expected error message: it must match the whole message. */
export function whole(pattern: RegExp): RegExp {
    if (!pattern.source.startsWith("^") || !pattern.source.endsWith("$")) {
        throw new Error(`expected-error pattern must match the whole message: ${String(pattern)}`);
    }

    return pattern;
}

/** A positive integer from the environment, or `fallback`. */
export function knob(name: string, fallback: number): number {
    const value = process.env[name];

    if (value === undefined || value === "") {
        return fallback;
    }

    const n = Number(value);

    if (!Number.isInteger(n) || n < 0) {
        throw new Error(`${name} must be a whole number, not "${value}"`);
    }

    return n;
}

registerProfile(
    "pocket",
    {
        totalGenerationTimeoutMs: null,
        slowCaseMs: null,
        maxShrinkTrials: knob("SHRINK", 300),
    },
    "nightly",
);

/**
 * One tear property of an area under node:test. `RUNS` sets the number of plans and `PBT_REPLAY` replays a token (tear
 * reads it). The coverage table goes to stderr when the file ends.
 */
export function tearProperty<T>(
    name: string,
    coverage: Coverage,
    plans: Gen<T>,
    run: (plan: T) => Promise<void>,
    options: { runs?: number; cleanUp?: () => void } = {},
): void {
    after(() => {
        process.stderr.write(`${coverage.table()}\n`);
        options.cleanUp?.();
    });

    propTest(
        name,
        {
            profile: "pocket",
            showStats: true,
            maxRuns: knob("RUNS", options.runs ?? 10),
            timeout: 3_600_000,
        },
        property(plans, run),
    );
}

/** Run one plan (`PLAN`, JSON) `N` times; with `V=1`, print each failure. For `node test/tear/<area>/repro.ts`. */
export async function replayPlan(
    coverage: Coverage,
    run: (plan: never) => Promise<void>,
    cleanUp?: () => void,
): Promise<never> {
    const source = process.env.PLAN;

    if (source === undefined) {
        throw new Error("PLAN must hold the plan as JSON, as tear prints it");
    }

    const plan: unknown = JSON.parse(source);
    const n = knob("N", 3);
    let fails = 0;

    for (let i = 0; i < n; i++) {
        try {
            await run(structuredClone(plan) as never);
        } catch (error) {
            fails++;

            if (process.env.V !== undefined) {
                console.log(String((error as Error).message).slice(0, 800));
            }
        }
    }

    console.log(`fails ${String(fails)}/${String(n)}`);
    console.log(coverage.table());
    cleanUp?.();
    process.exit(fails === 0 ? 0 : 1);
}
