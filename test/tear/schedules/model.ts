// Tear property-based model of scheduled messages (scratch, not for a PR). A fake clock that moves only when the plan
// says; a host wake (`harness.resume()`) after each move, as an alarm would. Checks every schedule against an
// independent oracle (sched-oracle.ts) after each round.
import { context, home, owner, root, work } from "../../helpers.ts";
import { allRawEntries, entryText } from "../../recall-helpers.ts";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";
import { HeldDoc, ScheduleDoc, type Schedule } from "../../../src/server/docs.ts";
import {
    firstTime,
    inWindow,
    isSlot,
    local,
    nextAfter,
    repeats,
    type Rule,
    words,
    ZONE,
} from "./oracle.ts";
import { Coverage, type ExpectedError, Failure } from "../shared/harness.ts";
export const coverage = new Coverage("schedules", [
    "after-cancel",
    "cancelled-stays",
    "compaction-settings",
    "count-unstable",
    "early",
    "first-time",
    "list-order",
    "message-lost",
    "missed",
    "next-moved",
    "next-not-a-slot",
    "next-not-future",
    "next-wrong",
    "one-shot-lost",
    "one-shot-twice",
    "outside-window",
    "parse",
    "paused-unasked",
    "replay-made-new",
    "same-slot",
    "sent-while-paused",
    "skip-count",
    "skip-without-wait",
    "stuck-due",
    "twice-for-a-slot",
    "vanished",
    "wrong-session",
]);
const stat = (name: string, n = 1): void => coverage.stat(name, n);
const check = (holds: boolean, name: string, detail: string): void =>
    coverage.check(holds, name, detail);

type App = Awaited<ReturnType<typeof import("../../../src/server/app.ts").PocketApp.open>>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const yields = async (n: number) => {
    for (let i = 0; i < n; i++) {
        await new Promise((r) => setImmediate(r));
    }
};

// ---- the model's own Pi: answers at once, or holds until released ----
let gates: (() => void)[] = [];
let released = false;

function lastUserText(request: {
    messages: readonly { role: string; content: unknown }[];
}): string {
    const last = request.messages.findLast((m) => m.role === "user");

    if (last === undefined) {
        return "";
    }

    return typeof last.content === "string"
        ? last.content
        : (last.content as { type: string; text?: string }[]).map((p) => p.text ?? "").join("");
}

function makeProvider() {
    const faux = fauxProvider({
        provider: "faux",
        tokensPerSecond: 1_000_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(
        Array.from(
            { length: 5000 },
            () => async (request: never, options?: { signal?: AbortSignal }) => {
                const text = lastUserText(request);

                // Only a turn on a HOLD message waits: a compaction's request quotes the conversation.
                if (/(^|\] )HOLD\d+\s*$/.test(text) && text.length < 80 && !released) {
                    // A real provider's request ends on the run's abort: a held one does too.
                    await new Promise<void>((r) => {
                        gates.push(r);
                        options?.signal?.addEventListener("abort", () => r(), { once: true });
                    });
                    stat("hold-ended");
                }

                return fauxAssistantMessage([fauxText("ok")]);
            },
        ) as never,
    );

    return faux;
}

let clock = 0;

async function open(dataDir: string): Promise<App> {
    const { PocketApp } = await import("../../../src/server/app.ts");
    const faux = makeProvider();

    return PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models: { registerNativeProvider: (provider: unknown) => void }) =>
            models.registerNativeProvider(faux.provider),
        home,
        now: () => clock,
        // Read by a server with the clock watch (fix/schedules-clock-jump); ignored before.
        clockCheckMs: 50,
    } as never);
}

async function newSession(app: App): Promise<ConversationId> {
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id } = await app.commands.createSession(owner(app), { cwd: work });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return id;
}

// ---- plans ----
const RULES: Rule[] = [
    { kind: "in", minutes: 10 },
    { kind: "in", minutes: 30 },
    { kind: "in", minutes: 90 },
    { kind: "at", at: "08:00" },
    { kind: "at", at: "02:30" },
    { kind: "at", at: "01:30" },
    { kind: "at", at: "09:00", tomorrow: true },
    { kind: "every", minutes: 120 },
    { kind: "every", minutes: 30 },
    { kind: "daily", at: "08:00" },
    { kind: "daily", at: "01:30" },
    { kind: "daily", at: "02:30" },
    { kind: "daily", at: "08:00", days: [1, 2, 3, 4, 5] },
    { kind: "daily", at: "09:00", days: [1, 4] },
    { kind: "window", minutes: 30, from: "09:00", to: "17:00", days: [1, 2, 3, 4, 5] },
    { kind: "window", minutes: 20, from: "01:00", to: "03:00" },
    { kind: "window", minutes: 45, from: "22:00", to: "02:00" },
    { kind: "window", minutes: 30, from: "00:30", to: "02:30", days: [0] },
];

const STARTS: Record<string, number> = {
    // Thursday 2026-06-04 07:50 CDT.
    plain: Date.UTC(2026, 5, 4, 12, 50),
    // Saturday 2026-03-07 23:50 CST: clocks go forward at 2:00 on Sunday.
    spring: Date.UTC(2026, 2, 8, 5, 50),
    // Saturday 2026-10-31 23:50 CDT: clocks go back at 2:00 on Sunday.
    fall: Date.UTC(2026, 10, 1, 4, 50),
    // Friday 2026-06-05 16:20 CDT: near a window's end and a weekend.
    friday: Date.UTC(2026, 5, 5, 21, 20),
};

const delay = gen.int({ min: 0, max: 20 });
const action = gen.oneOf(
    gen.record({
        t: gen.constant("add"),
        rule: gen.int({ min: 0, max: RULES.length - 1 }),
        compact: gen.bool(),
        session: gen.int({ min: 0, max: 1 }),
        delay,
    }),
    gen.record({
        t: gen.constant("add"),
        rule: gen.int({ min: 0, max: RULES.length - 1 }),
        compact: gen.bool(),
        session: gen.int({ min: 0, max: 1 }),
        delay,
    }),
    gen.record({
        t: gen.constant("add"),
        rule: gen.int({ min: 0, max: RULES.length - 1 }),
        compact: gen.bool(),
        session: gen.int({ min: 0, max: 1 }),
        delay,
    }),
    gen.record({ t: gen.constant("cancel"), pick: gen.int({ min: 0, max: 20 }), delay }),
    gen.record({ t: gen.constant("pause"), pick: gen.int({ min: 0, max: 20 }), delay }),
    gen.record({ t: gen.constant("resume"), pick: gen.int({ min: 0, max: 20 }), delay }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(1, 5, 10, 25, 30, 40, 60, 95, 120, 180, 400, 900, 1500, 3000),
        delay,
    }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(10, 20, 30, 45, 60),
        delay,
    }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(10, 20, 30, 45, 60),
        delay,
    }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(60, 120, 240, 480, 1440),
        delay,
    }),
    gen.record({ t: gen.constant("hold"), session: gen.int({ min: 0, max: 1 }), delay }),
    gen.record({ t: gen.constant("release"), delay }),
    gen.record({ t: gen.constant("stop"), session: gen.int({ min: 0, max: 1 }), delay }),
    gen.record({ t: gen.constant("say"), session: gen.int({ min: 0, max: 1 }), delay }),
    gen.record({ t: gen.constant("archive"), session: gen.int({ min: 0, max: 1 }), delay }),
    gen.record({ t: gen.constant("restart"), delay }),
    gen.record({ t: gen.constant("crash"), ms: gen.int({ min: 0, max: 400 }), delay }),
    gen.record({ t: gen.constant("list"), delay }),
    gen.record({ t: gen.constant("replay"), pick: gen.int({ min: 0, max: 20 }), delay }),
);

// FOCUS=time: mostly schedules and small clock moves, for the oracle's times (DST nights, window ends).
const timeAction = gen.oneOf(
    gen.record({
        t: gen.constant("add"),
        rule: gen.int({ min: 0, max: RULES.length - 1 }),
        compact: gen.constant(false),
        session: gen.int({ min: 0, max: 1 }),
        delay,
    }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(5, 10, 15, 20, 25, 30, 40, 45, 60, 90),
        delay,
    }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(5, 10, 15, 20, 25, 30, 40, 45, 60, 90),
        delay,
    }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(5, 10, 15, 20, 25, 30, 40, 45, 60, 90),
        delay,
    }),
    gen.record({
        t: gen.constant("advance"),
        minutes: gen.constantFrom(120, 300, 700, 1440),
        delay,
    }),
    gen.record({ t: gen.constant("restart"), delay }),
    gen.record({ t: gen.constant("cancel"), pick: gen.int({ min: 0, max: 20 }), delay }),
);

export type Action = {
    t: string;
    rule?: number;
    compact?: boolean;
    session?: number;
    pick?: number;
    minutes?: number;
    ms?: number;
    delay: number;
};

export const plans = gen.record({
    start: gen.constantFrom("plain", "spring", "fall", "friday"),
    rounds: gen.array(
        gen.array((process.env.FOCUS === "time" ? timeAction : action) as typeof action, {
            minLength: 1,
            maxLength: Number(process.env.WIDTH ?? 3),
        }),
        { minLength: 1, maxLength: Number(process.env.ROUNDS ?? 12) },
    ),
});

export type Plan = { start: string; rounds: Action[][] };

// ---- stats ----

/** Errors an action may meet by design, each in full; anything else fails the run. */
const EXPECTED: readonly ExpectedError[] = [
    { name: "no-schedule", message: "No such scheduled message" },
];

function expected(error: unknown, what: string): void {
    coverage.expected(error, EXPECTED, what);
}

// ---- the model's view of each schedule ----
type Mine = {
    taskId?: unknown;
    k: number;
    token: string;
    rule: Rule;
    session: number;
    id: string;
    compact: boolean;
    created: number;
    /** The oracle's next time; undefined while it is paused or after a one-shot went. */
    next: number | undefined;
    delivered: number;
    /** Delivery times, by the clock at which they were seen. */
    times: number[];
    skips: number;
    cancelled: boolean;
    /** Deliveries counted the moment the cancel returned: never more after. */
    finalCount?: number;
    paused: boolean;
    /** Changed by a pause, resume, or cancel in this round: its time may or may not have gone out. */
    touched: boolean;
    done: boolean;
};

let counter = 0;

export async function runPlan(plan: Plan): Promise<void> {
    const base = join(root, `sched-${String(counter++)}`);
    const dataDir = join(base, "data");

    mkdirSync(base, { recursive: true });
    gates = [];
    released = false;
    clock = STARTS[plan.start]!;
    let app = await open(dataDir);
    const sessions = [await newSession(app), await newSession(app)];
    const mine: Mine[] = [];
    const keyed: {
        id: ConversationId;
        key: string;
        request: { when: string; zone: string; compactBefore?: boolean };
        scheduleId: string;
        token: string;
    }[] = [];
    let token = 0;
    const compaction0 = await Promise.all(
        sessions.map(async (id) =>
            JSON.stringify((await app.harness.snapshot(AgentDoc, id, context))?.compaction ?? null),
        ),
    );

    stat(`start:${plan.start}`);

    const pickLive = (n: number, filter: (m: Mine) => boolean) => {
        const live = mine.filter((m) => !m.cancelled && !m.done && filter(m));

        return live.length === 0 ? undefined : live[n % live.length];
    };

    /**
     * Every scheduled message by token, in each session: transcript, queue, and held. The three are read one after the
     * other, and a message can move from the queue to the transcript between the reads: read until two reads agree.
     */
    const count = async (): Promise<Map<string, number[]>> => {
        let last = JSON.stringify([...(await countOnce()).entries()]);

        for (let i = 0; ; i++) {
            const again = await countOnce();
            const text = JSON.stringify([...again.entries()]);

            if (text === last) {
                return again;
            }

            stat("count-reread");
            check(i < 50, "count-unstable", text);
            last = text;
            await sleep(10);
        }
    };

    const countOnce = async (): Promise<Map<string, number[]>> => {
        const out = new Map<string, number[]>();

        for (const [index, id] of sessions.entries()) {
            const texts: string[] = [];

            for (const entry of await allRawEntries(app, id)) {
                if (entry.kind === "pi.user") {
                    texts.push(entryText(entry));
                }
            }

            for (const item of (await app.harness.snapshot(InboxDoc, id, context))?.items ?? []) {
                texts.push(JSON.stringify(item));
            }

            for (const item of (await app.harness.snapshot(HeldDoc, id, context))?.items ?? []) {
                texts.push(JSON.stringify(item));
            }

            for (const text of texts) {
                for (const match of text.matchAll(/\[scheduled\] (S\d+Z)/g)) {
                    const row = out.get(match[1]!) ?? [0, 0];

                    row[index]! += 1;
                    out.set(match[1]!, row);
                }
            }
        }

        return out;
    };

    const sessionOf = new Map<string, ConversationId>();

    const items = async (): Promise<Map<string, Schedule>> => {
        const out = new Map<string, Schedule>();

        for (const id of sessions) {
            for (const item of Object.values(
                (await app.harness.snapshot(ScheduleDoc, id, context))?.items ?? {},
            )) {
                out.set(item.id, item);
                sessionOf.set(item.id, id);
            }
        }

        return out;
    };

    /** Whether the session still has a scheduled message waiting (queued or held): a skip is allowed then. */
    const waitingFor = async (m: Mine): Promise<boolean> => {
        const id = sessions[m.session]!;
        const inbox = JSON.stringify(
            (await app.harness.snapshot(InboxDoc, id, context))?.items ?? [],
        );
        const held = JSON.stringify(
            (await app.harness.snapshot(HeldDoc, id, context))?.items ?? [],
        );

        return inbox.includes(m.token) || held.includes(m.token);
    };

    /** Wait until no live schedule is due: each went, skipped, or moved on, or is paused. */
    const settle = async (): Promise<void> => {
        const started = Date.now();

        for (;;) {
            const now = await items();
            const due = [...now.values()].filter(
                (item) =>
                    item.paused === undefined && (item.next <= clock || item.compacting === true),
            );
            // A compaction started just before a person's message made the session busy waits for that run: only a
            // compacting item in a busy session is not stuck yet.
            const stuck = due.filter(
                (item) => !(item.compacting === true && app.isBusy(sessionOf.get(item.id)!)),
            );

            if (due.length === 0) {
                check(true, "stuck-due", "");
                break;
            }

            if (stuck.length === 0 && due.length > 0) {
                stat("settle-compacting-busy");
                break;
            }

            if (Date.now() - started > Number(process.env.STUCK_MS ?? 8000)) {
                check(
                    false,
                    "stuck-due",
                    `clock ${new Date(clock).toISOString()}: ${JSON.stringify(due)}`,
                );
            }

            await sleep(15);
        }

        await sleep(Number(process.env.SETTLE_MS ?? 30));
    };

    /** Whether waiting allowed a skip, per schedule, seen at the last observation. */
    let mayWait = new Map<number, boolean>();

    const observe = async (round: number): Promise<void> => {
        const seen = await count();
        const now = await items();

        for (const m of mine) {
            const row = seen.get(m.token) ?? [0, 0];
            const other = row[1 - m.session]!;

            check(
                other === 0,
                "wrong-session",
                `${m.token} reached the other session ${String(other)} times`,
            );
            const total = row[m.session]!;
            const fresh = total - m.delivered;

            check(
                fresh >= 0,
                "message-lost",
                `${m.token} had ${String(m.delivered)}, now ${String(total)}`,
            );

            if (m.finalCount !== undefined) {
                check(
                    total <= m.finalCount,
                    "after-cancel",
                    `${m.token} (${words(m.rule)}) sent ${String(total - m.finalCount)} after its cancel returned`,
                );
            }

            const item = now.get(m.id);
            const skipsNow = item?.skipped ?? m.skips;
            const skipped = skipsNow - m.skips;

            for (let i = 0; i < fresh; i++) {
                m.times.push(clock);
            }

            m.delivered = total;
            m.skips = skipsNow;

            if (!repeats(m.rule)) {
                check(
                    total <= 1,
                    "one-shot-twice",
                    `${m.token} (${words(m.rule)}) went ${String(total)} times`,
                );
            }

            if (m.cancelled) {
                check(
                    item === undefined,
                    "cancelled-stays",
                    `${m.token} still listed after cancel`,
                );
                continue;
            }

            if (m.done) {
                check(fresh === 0, "one-shot-twice", `${m.token} went again`);
                continue;
            }

            if (item === undefined) {
                // A one-shot that went is removed. Anything else gone was lost.
                if (process.env.DEBUG !== undefined && !(!repeats(m.rule) && total === 1)) {
                    await sleep(1500);
                    const id = sessions[m.session]!;

                    console.error(
                        "DEBUG vanished",
                        m.token,
                        "recount",
                        JSON.stringify((await count()).get(m.token)),
                    );
                    const request = `u:${owner(app).id}:schedule-${String(m.taskId)}-0`;
                    const record = await app.harness.commit(
                        (tx) => tx.submissionByRequest(id, request),
                        context,
                    );

                    console.error("DEBUG submission", JSON.stringify(record));
                    console.error(
                        "DEBUG task",
                        JSON.stringify(
                            (await app.harness.getTask(m.taskId as never, context))?.state,
                        ),
                    );
                    console.error(
                        "DEBUG chat",
                        JSON.stringify(
                            (
                                (
                                    await app.harness.snapshot(
                                        (await import("../../../src/server/docs.ts")).ChatDoc,
                                        id,
                                        context,
                                    )
                                )?.messages ?? []
                            ).map((x) => x.text),
                        ),
                    );
                    console.error(
                        "DEBUG held",
                        JSON.stringify((await app.harness.snapshot(HeldDoc, id, context))?.items),
                    );
                    console.error(
                        "DEBUG inbox",
                        JSON.stringify((await app.harness.snapshot(InboxDoc, id, context))?.items),
                    );
                    console.error(
                        "DEBUG user entries",
                        JSON.stringify(
                            (await allRawEntries(app, id))
                                .filter((e) => e.kind === "pi.user")
                                .map(entryText),
                        ),
                    );
                }

                check(
                    !repeats(m.rule) && total === 1,
                    "vanished",
                    `${m.token} (${words(m.rule)}) gone with ${String(total)} sent at ${new Date(clock).toISOString()}`,
                );
                m.done = true;
                stat("one-shot-went");
                continue;
            }

            if (item.paused !== undefined) {
                check(m.paused, "paused-unasked", `${m.token} paused without a pause`);
            }

            if (m.paused && !m.touched) {
                check(
                    fresh === 0 && skipped === 0,
                    "sent-while-paused",
                    `${m.token} went ${String(fresh)} while paused`,
                );
            }

            if (m.paused || m.touched) {
                // Its next time after a pause or resume is checked for its form only.
                m.next = item.paused === undefined ? item.next : undefined;
                m.touched = false;

                if (item.paused === undefined && repeats(m.rule)) {
                    check(
                        isSlot(m.rule, item.next),
                        "next-not-a-slot",
                        `${m.token} (${words(m.rule)}) next ${new Date(item.next).toISOString()}`,
                    );
                }

                continue;
            }

            const expectedNext = m.next!;
            const due = expectedNext <= clock;

            // Due, and its compaction waits for a run that a person's message started after the compaction began: it
            // sends once that run ends. Checked again at the next observation, this schedule alone.
            if (due && item.compacting === true && fresh === 0 && skipped === 0) {
                stat("pending-compacting");
                continue;
            }

            if (!due) {
                check(
                    fresh === 0 && skipped === 0,
                    "early",
                    `${m.token} (${words(m.rule)}) went ${String(fresh)}/skipped ${String(skipped)} before ${new Date(expectedNext).toISOString()} at ${new Date(clock).toISOString()}`,
                );
                check(
                    item.next === expectedNext,
                    "next-moved",
                    `${m.token} (${words(m.rule)}) next ${new Date(item.next).toISOString()}, oracle ${new Date(expectedNext).toISOString()}`,
                );
                continue;
            }

            // Due: catch up once (docs: "one after its time sends at once"), skip once, or wait for the next window.
            const late = m.rule.kind === "window" && !inWindow(m.rule, clock);

            if (late) {
                check(
                    fresh === 0 && skipped === 0,
                    "outside-window",
                    `${m.token} (${words(m.rule)}) went at ${new Date(clock).toISOString()} (${local(clock).date} ${String(local(clock).hm)})`,
                );
                stat("late-window");
            } else if (skipped > 0) {
                check(
                    skipped === 1 && fresh === 0,
                    "skip-count",
                    `${m.token} skipped ${String(skipped)}, went ${String(fresh)}`,
                );
                check(
                    repeats(m.rule) && (mayWait.get(m.k) === true || (await waitingFor(m))),
                    "skip-without-wait",
                    `${m.token} (${words(m.rule)}) skipped though its last message did not wait`,
                );
                stat("skip");
            } else {
                check(
                    fresh >= 1,
                    "missed",
                    `${m.token} (${words(m.rule)}) went ${String(fresh)} times for ${new Date(expectedNext).toISOString()} at ${new Date(clock).toISOString()}`,
                );
                check(
                    fresh <= 1,
                    "twice-for-a-slot",
                    `${m.token} (${words(m.rule)}) went ${String(fresh)} times for ${new Date(expectedNext).toISOString()} at ${new Date(clock).toISOString()}`,
                );
                stat(`went:${m.rule.kind}`);

                if (
                    ["2026-03-08", "2026-11-01"].includes(local(clock).date) &&
                    local(clock).hm < 240
                ) {
                    stat(`went-dst-night:${m.rule.kind}`);
                }
            }

            if (!repeats(m.rule)) {
                continue;
            }

            m.next =
                m.rule.kind === "every"
                    ? clock + m.rule.minutes * 60_000
                    : nextAfter(m.rule, clock);
            check(
                item.next > clock,
                "next-not-future",
                `${m.token} next ${new Date(item.next).toISOString()} at ${new Date(clock).toISOString()}`,
            );
            check(
                item.next === m.next,
                "next-wrong",
                `${m.token} (${words(m.rule)}) next ${new Date(item.next).toISOString()}, oracle ${new Date(m.next).toISOString()}, clock ${new Date(clock).toISOString()} round ${String(round)}`,
            );
        }

        // Compaction settings: back as they were once no schedule compacts.
        for (const [index, id] of sessions.entries()) {
            const compacting = [...now.values()].some(
                (item) => item.compacting === true && sessionOf.get(item.id) === id,
            );

            if (!compacting) {
                const settings = JSON.stringify(
                    (await app.harness.snapshot(AgentDoc, id, context))?.compaction ?? null,
                );

                check(
                    settings === compaction0[index],
                    "compaction-settings",
                    `session ${String(index)}: ${settings}, was ${compaction0[index]!}`,
                );
            }
        }

        mayWait = new Map();

        for (const m of mine) {
            mayWait.set(m.k, await waitingFor(m));
        }
    };

    const crash = async (ms: number) => {
        await app.close();
        const tmp = join(base, "child-tmp");

        mkdirSync(tmp, { recursive: true });
        const child = spawn(
            process.execPath,
            [join(import.meta.dirname, "child.ts"), dataDir, String(clock)],
            {
                env: { ...process.env, TMPDIR: tmp },
                stdio: ["ignore", "pipe", "inherit"],
            },
        );

        await new Promise<void>((resolve, reject) => {
            child.stdout.on("data", (d: Buffer) => {
                if (d.toString().includes("open")) {
                    resolve();
                }
            });
            child.on("exit", (code) =>
                reject(new Error(`child exited ${String(code)} before it opened`)),
            );
        });
        await sleep(ms);
        child.kill("SIGKILL");
        await new Promise((r) => child.once("exit", r));
        rmSync(tmp, { recursive: true, force: true });
        app = await open(dataDir);
        stat("crash");
    };

    const t0 = Date.now();

    try {
        for (const [r, round] of plan.rounds.entries()) {
            if (process.env.DEBUG !== undefined) {
                console.error(
                    `round ${String(r)} clock ${new Date(clock).toISOString()} ${JSON.stringify(round)}`,
                );
            }

            // One clock move and one restart or crash a round: the move comes first, then the rest race the sendings it wakes.
            const advance = round.find((a) => a.t === "advance");
            const stopper = round.find((a) => a.t === "restart" || a.t === "crash");
            const rest = round.filter(
                (a) => a.t !== "advance" && a.t !== "restart" && a.t !== "crash",
            );

            if (advance !== undefined) {
                await settle();
                await observe(r);
                clock += advance.minutes! * 60_000;

                // NO_WAKE=1: no host wake after the clock moves, as on a machine back from a suspend.
                if (process.env.NO_WAKE === undefined) {
                    app.harness.resume();
                }

                stat("advance");
            }

            if (stopper?.t === "crash") {
                await crash(stopper.ms!);
            }

            const run = async (a: Action) => {
                await yields(a.delay);
                const id = sessions[a.session ?? 0]!;

                switch (a.t) {
                    case "add": {
                        const rule = RULES[a.rule!]!;
                        const k = token++;
                        const tokenText = `S${String(k)}Z`;
                        const created = clock;
                        // Half go through the people's command, half the way Pi's tool does: with a key, so a replay finds it.
                        const key = k % 2 === 1 ? `tool-call-${tokenText}` : undefined;
                        const request = {
                            when: `${words(rule)} ${tokenText} job`,
                            zone: ZONE,
                            ...(a.compact === true ? { compactBefore: true } : {}),
                        };
                        const schedule =
                            key === undefined
                                ? await app.commands.schedule(id, owner(app), request)
                                : await app.schedules.add(id, {
                                      ...request,
                                      by: { id: owner(app).id, name: owner(app).name },
                                      key,
                                  });

                        if (key !== undefined) {
                            keyed.push({
                                id,
                                key,
                                request,
                                scheduleId: schedule.id,
                                token: tokenText,
                            });
                        }

                        check(
                            schedule.text === `${tokenText} job`,
                            "parse",
                            `${words(rule)} gave text ${schedule.text}`,
                        );
                        const expectedFirst = firstTime(rule, created);

                        check(
                            schedule.next === expectedFirst,
                            "first-time",
                            `${words(rule)} at ${new Date(created).toISOString()}: ${new Date(schedule.next).toISOString()}, oracle ${new Date(expectedFirst).toISOString()}`,
                        );
                        mine.push({
                            taskId: schedule.taskId,
                            k,
                            token: tokenText,
                            rule,
                            session: a.session ?? 0,
                            id: schedule.id,
                            compact: a.compact === true,
                            created,
                            next: expectedFirst,
                            delivered: 0,
                            times: [],
                            skips: 0,
                            cancelled: false,
                            paused: false,
                            touched: false,
                            done: false,
                        });
                        stat(`add:${rule.kind}${a.compact === true ? ":compact" : ""}`);

                        return;
                    }

                    case "cancel": {
                        const m = pickLive(a.pick!, () => true);

                        if (m === undefined) {
                            return;
                        }

                        m.cancelled = true;
                        m.touched = true;

                        try {
                            await app.commands.cancelSchedule(
                                sessions[m.session]!,
                                owner(app),
                                m.id,
                            );
                        } catch (error) {
                            // Only a one-shot can be gone before its cancel: it went. The end checks it went once.
                            if (repeats(m.rule)) {
                                throw error;
                            }

                            expected(error, "cancel-one-shot");
                            m.cancelled = false;

                            return;
                        }

                        m.finalCount = (await count()).get(m.token)?.[m.session] ?? 0;
                        stat("cancel");

                        return;
                    }

                    case "pause":

                    case "resume": {
                        const m = pickLive(a.pick!, (x) => x.paused === (a.t === "resume"));

                        if (m === undefined) {
                            return;
                        }

                        m.paused = a.t === "pause";
                        m.touched = true;

                        try {
                            await app.commands.pauseSchedule(
                                sessions[m.session]!,
                                owner(app),
                                m.id,
                                a.t === "pause",
                            );
                            stat(a.t);
                        } catch (error) {
                            // A one-shot can go between the pick and the pause; a repeat never goes away.
                            if (repeats(m.rule)) {
                                throw error;
                            }

                            expected(error, a.t);
                            m.paused = !m.paused;
                        }

                        return;
                    }

                    case "hold": {
                        const text = `HOLD${String(token++)}`;

                        released = false;
                        await app.commands.submit(id, owner(app), {
                            text,
                            requestId: `req-${text}`,
                            mode: "followUp",
                        });
                        stat("hold");

                        return;
                    }

                    case "say": {
                        const text = `HELLO${String(token++)}`;

                        await app.commands.submit(id, owner(app), {
                            text,
                            requestId: `req-${text}`,
                            mode: "followUp",
                        });
                        stat("say");

                        return;
                    }

                    case "release":
                        released = true;
                        gates.splice(0).forEach((g) => g());
                        stat("release");

                        return;
                    case "stop":
                        await app.commands.abort(id, owner(app));
                        stat("stop");

                        return;
                    case "archive":
                        await app.commands.updateSession(id, owner(app), { archived: true });
                        stat("archive");

                        return;

                    case "replay": {
                        // Pi's tool call replayed after a restart: the same key must find the schedule it made, never make another.
                        const r = keyed.length === 0 ? undefined : keyed[a.pick! % keyed.length]!;

                        if (r === undefined) {
                            return;
                        }

                        const before = (await count()).get(r.token);
                        const m0 = mine.find((x) => x.token === r.token)!;

                        // A real replay comes at the server's start, before the schedule can go (replay-crash.ts: 8 of 8). A key
                        // that a cancel or a one-shot's sending freed makes a new schedule: an open gap in the documented
                        // contract that no real path reached. Exempt this one schedule alone.
                        if (m0.cancelled || m0.done || !(await items()).has(r.scheduleId)) {
                            coverage.exempt("replay-gone");

                            return;
                        }

                        const again = await app.schedules.add(r.id, {
                            ...r.request,
                            by: { id: owner(app).id, name: owner(app).name },
                            key: r.key,
                        });
                        const m = mine.find((x) => x.token === r.token)!;

                        check(
                            again.id === r.scheduleId,
                            "replay-made-new",
                            `${r.token} (${words(m.rule)}) replayed: new schedule ${again.id}, made ${r.scheduleId}; sent so far ${JSON.stringify(before ?? [0, 0])}, cancelled ${String(m.cancelled)}`,
                        );
                        stat("replay");

                        return;
                    }

                    case "list":
                        for (const s of sessions) {
                            const listed = await app.schedules.list(s);

                            check(
                                listed.every(
                                    (item, i) => i === 0 || listed[i - 1]!.next <= item.next,
                                ),
                                "list-order",
                                JSON.stringify(listed.map((item) => item.next)),
                            );
                        }

                        return;
                }
            };

            const results = await Promise.allSettled(rest.map((a) => run(a)));

            if (stopper?.t === "restart") {
                await app.close();
                app = await open(dataDir);
                stat("restart");
            }

            for (const res of results) {
                if (res.status === "rejected") {
                    if (res.reason instanceof Failure) {
                        throw res.reason;
                    }

                    throw new Error(
                        `unexpected error: ${(res.reason as Error).stack ?? String(res.reason)}`,
                    );
                }
            }

            await settle();
            await observe(r);
        }

        // The end: release holds, resume what is paused, and let every one-shot's time come.
        released = true;
        gates.splice(0).forEach((g) => g());

        for (const m of mine.filter((x) => x.paused && !x.cancelled && !x.done)) {
            await app.commands
                .pauseSchedule(sessions[m.session]!, owner(app), m.id, false)
                .catch((e: unknown) => {
                    if (repeats(m.rule)) {
                        throw e;
                    }

                    expected(e, "resume-end");
                });
            m.paused = false;
            m.touched = true;
        }

        await settle();
        await observe(99);

        for (const step of [1500, 1500, 1500]) {
            clock += step * 60_000;
            app.harness.resume();
            await settle();
            await observe(100);
        }

        for (const id of sessions) {
            for (const entry of await allRawEntries(app, id)) {
                stat(`entry:${entry.kind}`);
            }
        }

        for (const m of mine) {
            if (!repeats(m.rule) && !m.cancelled) {
                check(
                    m.delivered === 1,
                    "one-shot-lost",
                    `${m.token} (${words(m.rule)}) went ${String(m.delivered)} times`,
                );
                stat("one-shot-exactly-once");
            }

            if (repeats(m.rule)) {
                // No two sendings of a repeat for one slot: between two, a slot of the rule passed.
                for (let i = 1; i < m.times.length; i++) {
                    const a = m.times[i - 1]!;
                    const b = m.times[i]!;
                    const between =
                        m.rule.kind === "every"
                            ? b - a >= m.rule.minutes * 60_000
                            : nextAfter(m.rule, a) <= b;

                    check(
                        between,
                        "same-slot",
                        `${m.token} (${words(m.rule)}) went at ${new Date(a).toISOString()} and ${new Date(b).toISOString()}`,
                    );
                }
            }
        }
    } catch (error) {
        if (process.env.V !== undefined) {
            console.error(
                `FAIL after ${String(Date.now() - t0)}ms: ${String((error as Error).message).slice(0, 600)}`,
            );
        }

        throw error;
    } finally {
        if (process.env.V !== undefined) {
            console.error(
                `plan done in ${String(Date.now() - t0)}ms, ${String(plan.rounds.length)} rounds`,
            );
        }

        released = true;
        gates.splice(0).forEach((g) => g());
        await app.close().catch(() => {});
        rmSync(base, { recursive: true, force: true });
    }
}
