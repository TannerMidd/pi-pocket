// Tear model of background jobs: starts, stops, guarded stops and resumes, restarts, heavy turns (scratch, not for a PR).
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { context, home, newSession, owner, root, work } from "../../helpers.ts";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, type EntryRecord, InboxDoc } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";
import { BackgroundDoc, HeldDoc } from "../../../src/server/docs.ts";
import type { BackgroundTask } from "../../../src/server/background.ts";
import { CLOSED, Coverage, type ExpectedError, Failure, matchExpected } from "../shared/harness.ts";
export const coverage = new Coverage("background", [
    "double-resume",
    "heavy-overlap",
    "heavy-starved",
    "jobs-duplicate",
    "jobs-missing",
    "jobs-not-newest",
    "notice-lost",
    "notice-twice",
    "notice-when-off",
    "resume-error",
    "rows-match-processes",
    "stale-accepted",
    "stale-rejected",
    "stopJob-error",
    "stopResume-error",
    "stopped-came-back",
    "stopped-survivor",
    "stuck",
    "survivor-after-stop-all",
    "two-live-attempts",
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

function makeProvider() {
    const faux = fauxProvider({
        provider: "faux",
        tokensPerSecond: 1_000_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(
        Array.from({ length: 5000 }, () => (() => fauxAssistantMessage([fauxText("ok")])) as never),
    );

    return faux;
}

const TIMING = { look: 50, grace: 400, starting: 2000, sweep: 60_000 };

async function open(dataDir: string): Promise<App> {
    const { PocketApp } = await import("../../../src/server/app.ts");
    const faux = makeProvider();
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        home,
    });

    app.background.timing = { ...TIMING };

    return app;
}

const KINDS = ["short", "long", "quiet", "noisy", "daemon", "exit3", "heavy", "heavy"] as const;

type Kind = (typeof KINDS)[number];

const delay = gen.int({ min: 0, max: 8 });
const target = gen.int({ min: 0, max: 9 });
const sess = gen.int({ min: 0, max: 1 });

const action = gen.oneOf(
    gen.record({
        t: gen.constant("start"),
        s: sess,
        kind: gen.constantFrom(...KINDS),
        notify: gen.bool(),
        delay,
    }),
    gen.record({
        t: gen.constant("start"),
        s: sess,
        kind: gen.constantFrom(...KINDS),
        notify: gen.bool(),
        delay,
    }),
    gen.record({ t: gen.constant("stop"), j: target, by: gen.constantFrom("pi", "person"), delay }),
    gen.record({ t: gen.constant("stopJob"), j: target, stale: gen.bool(), delay }),
    gen.record({
        t: gen.constant("resume"),
        j: target,
        stale: gen.bool(),
        kind: gen.constantFrom(...KINDS),
        notify: gen.bool(),
        delay,
    }),
    gen.record({
        t: gen.constant("stopResume"),
        j: target,
        kind: gen.constantFrom(...KINDS),
        delay,
    }),
    gen.record({ t: gen.constant("restart"), delay }),
    gen.record({ t: gen.constant("crash"), ms: gen.int({ min: 0, max: 300 }), delay }),
    gen.record({ t: gen.constant("killProc"), j: target, delay }),
    gen.record({ t: gen.constant("abortSession"), s: sess, delay }),
    gen.record({ t: gen.constant("archive"), s: sess, on: gen.bool(), delay }),
    gen.record({ t: gen.constant("wait"), ms: gen.int({ min: 0, max: 400 }), delay }),
);

export type Action = {
    t: string;
    s?: number;
    kind?: Kind;
    notify?: boolean;
    j?: number;
    by?: "pi" | "person";
    stale?: boolean;
    ms?: number;
    on?: boolean;
    delay: number;
};

export const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 3) }),
    { minLength: 1, maxLength: 10 },
);

/** The processes of this data folder's tasks: pid → marker. Never another data folder's (the owner's real ones). */
function markedProcesses(dataDir: string): Map<number, string> {
    const found = new Map<number, string>();

    for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) {
            continue;
        }

        try {
            const env = readFileSync(`/proc/${name}/environ`, "latin1").split("\0");
            const marker = env
                .find((v) => v.startsWith("PI_POCKET_BACKGROUND="))
                ?.slice("PI_POCKET_BACKGROUND=".length);

            if (marker?.startsWith(`${dataDir}#`)) {
                const stat = readFileSync(`/proc/${name}/stat`, "utf8");
                const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);

                if (state !== "Z") {
                    found.set(Number(name), marker);
                }
            }
        } catch {
            // Gone, or not ours to read.
        }
    }

    return found;
}

function killMarked(dataDir: string): void {
    for (const pid of markedProcesses(dataDir).keys()) {
        try {
            process.kill(pid, "SIGKILL");
        } catch {
            // Gone.
        }
    }
}

/** The errors a control may meet by design, each by its exact status and words; anything else fails the run. */
const EXPECTED: readonly ExpectedError[] = [
    {
        name: "not-current",
        status: 409,
        message: "The job or expected attempt is no longer current. Check jobs.",
    },
    {
        name: "not-ended",
        status: 409,
        message:
            "Cannot confirm the expected attempt ended with no remaining processes. Check jobs before resuming.",
    },
    { name: "gone", status: 409, message: "The expected attempt is no longer available." },
    {
        name: "stopped-before-start",
        status: 409,
        message: "The task was stopped before it started.",
    },
];

/** The name of an expected error, or undefined; it counts nothing and throws nothing. */
function expected(error: unknown): string | undefined {
    return matchExpected(error, EXPECTED);
}

/** Only for an action that a restart or a crash overlapped. */
function closed(error: unknown): boolean {
    return matchExpected(error, CLOSED) !== undefined;
}

let counter = 0;

type Attempt = {
    id: string;
    jobId: string;
    s: number;
    kind: Kind;
    notify: boolean;
    piStopped: boolean;
    personStopped?: true;
    stoppedAt?: number;
    resumedFrom?: string;
};

export async function runPlan(plan: Action[][]): Promise<void> {
    const dataDir = join(root, `bg-${String(process.pid)}-${String(counter++)}`);
    const heavyLog = join(dataDir, "heavy.log");
    let app = await open(dataDir);
    let restarting: Promise<void> | undefined;
    let epoch = 0;
    const closedOk = (error: unknown, began: number) =>
        (epoch !== began || restarting !== undefined) && closed(error)
            ? "closed-by-restart"
            : undefined;
    const sessions: ConversationId[] = [await newSession(app, work), await newSession(app, work)];
    const attempts: Attempt[] = [];
    const jobs: string[] = [];
    /** A stop that resolved "stopped": the attempt must stay stopped, with no process left. */
    const stopped: { id: string; s: number; at: number }[] = [];
    const concurrentResumeAfterStop: string[] = [];
    const resumes = new Map<string, string[]>();
    let n = 0;

    const command = (
        kind: Kind,
        id: number,
    ): { command: string; quietMinutes?: number; heavy?: boolean } => {
        switch (kind) {
            case "short":
                return { command: `sleep 0.0${String(id % 9)}; echo done ${String(id)}` };
            case "long":
                return { command: "sleep 30", quietMinutes: 0 };
            case "quiet":
                return { command: "sleep 30", quietMinutes: 0.004 };
            case "noisy":
                return { command: "for i in $(seq 1 30); do echo line $i; sleep 0.02; done" };
            case "daemon":
                return {
                    command: "setsid sh -c 'sleep 30' >/dev/null 2>&1 < /dev/null & echo started",
                };
            case "exit3":
                return { command: "sleep 0.05; exit 3" };
            case "heavy":
                return {
                    // Ticks while it runs: a run killed without a trap (SIGKILL) just stops ticking.
                    command: `echo "S H${String(id)} $(date +%s%N)" >> ${heavyLog}; for i in $(seq 1 30); do sleep 0.01; echo "T H${String(id)} $(date +%s%N)" >> ${heavyLog}; done; echo "E H${String(id)} $(date +%s%N)" >> ${heavyLog}`,
                    heavy: true,
                    quietMinutes: 0,
                };
        }
    };

    const items = async (s: number): Promise<Record<string, BackgroundTask>> =>
        (await app.harness.snapshot(BackgroundDoc, sessions[s]!, context))?.items ?? {};
    const allItems = async () => [
        ...Object.values(await items(0)).map((i) => [0, i] as const),
        ...Object.values(await items(1)).map((i) => [1, i] as const),
    ];

    const head = async (j: number) => {
        const jobId = jobs[j % Math.max(1, jobs.length)];

        if (jobId === undefined) {
            return undefined;
        }

        const chain = attempts.filter((a) => a.jobId === jobId);

        return {
            jobId,
            current: chain.at(-1)!,
            stale: chain.length > 1 ? chain[0] : undefined,
            s: chain[0]!.s,
        };
    };

    const liveCheck = async (where: string) => {
        const byJob = new Map<string, string[]>();

        for (const [, item] of await allItems()) {
            if (item.status === "running" || item.status === "starting") {
                byJob.set(item.jobId ?? item.id, [
                    ...(byJob.get(item.jobId ?? item.id) ?? []),
                    item.id,
                ]);
            }
        }

        for (const [jobId, live] of byJob) {
            check(
                live.length <= 1,
                "two-live-attempts",
                `${where}: job ${jobId} has ${live.join(",")} live`,
            );
        }
    };

    const doStart = async (
        s: number,
        kind: Kind,
        notify: boolean,
        resume?: { jobId: string; expectedAttempt: string },
    ) => {
        const id = n++;
        const view = await app.background.start(sessions[s]!, {
            ...command(kind, id),
            notify,
            requestedBy: owner(app).id,
            key: `k${String(id)}`,
            ...(resume ?? {}),
        });

        if (resume === undefined) {
            jobs.push(view.jobId!);
        } else {
            const key = `${String(s)}/${resume.expectedAttempt}`;

            resumes.set(key, [...(resumes.get(key) ?? []), view.id]);
        }

        attempts.push({
            id: view.id,
            jobId: view.jobId!,
            s,
            kind,
            notify,
            piStopped: false,
            ...(resume === undefined ? {} : { resumedFrom: resume.expectedAttempt }),
        });
        stat(resume === undefined ? `start-${kind}` : `resume-ok-${kind}`);

        return view;
    };

    const markStopped = (s: number, view: BackgroundTask | undefined, by: "pi" | "person") => {
        if (view === undefined) {
            return;
        }

        const a = attempts.find((x) => x.id === view.id && x.s === s);

        // Only a stop that stopped it exempts it from a notice; one that found it ended by itself does not.
        if (a !== undefined && by === "pi" && view.status === "stopped") {
            a.piStopped = true;
        }

        if (view.status === "stopped") {
            stopped.push({ id: view.id, s, at: Date.now() });
        }
    };

    try {
        for (const round of plan) {
            const restarts = round.filter((a) => a.t === "restart" || a.t === "crash");

            if (restarts.length > 1) {
                round.splice(
                    0,
                    round.length,
                    ...round.filter((a) => a.t !== "restart" && a.t !== "crash"),
                    restarts[0]!,
                );
            }

            const began: number[] = [];

            const run = async (a: Action, at: number) => {
                await yields(a.delay);

                if (restarting !== undefined) {
                    await restarting;
                }

                began[at] = epoch;
                const mine = epoch;

                switch (a.t) {
                    case "start":
                        await doStart(a.s!, a.kind!, a.notify!);

                        return;

                    case "stop": {
                        const h = await head(a.j!);

                        if (h === undefined) {
                            return;
                        }

                        if (a.by === "person") {
                            // Kept by the model, not read back from the app: a lost "by" must not hide a lost notice.
                            h.current.personStopped = true;
                        }

                        const view = await app.background.stop(sessions[h.s]!, h.current.id, a.by!);

                        markStopped(h.s, view, a.by!);
                        stat(`stop-${a.by!}-${view?.status ?? "none"}`);

                        return;
                    }

                    case "stopJob": {
                        const h = await head(a.j!);

                        if (h === undefined || (a.stale! && h.stale === undefined)) {
                            return;
                        }

                        const exp = a.stale! ? h.stale! : h.current;

                        try {
                            const view = await app.background.stopJob(
                                sessions[h.s]!,
                                h.jobId,
                                exp.id,
                                owner(app).id,
                            );

                            // Each accepted call is checked: a stale attempt is never accepted.
                            check(
                                !a.stale!,
                                "stale-accepted",
                                `stopJob with stale attempt ${exp.id} (current ${h.current.id}) was accepted`,
                            );

                            markStopped(h.s, view, "pi");
                            stat(`stopJob-${view.status}`);
                        } catch (error) {
                            if (error instanceof Failure) {
                                throw error;
                            }

                            const label = expected(error) ?? closedOk(error, mine);

                            check(
                                label !== undefined,
                                "stopJob-error",
                                String((error as Error).stack),
                            );

                            if (a.stale!) {
                                check(
                                    label === "not-current" || label === "closed-by-restart",
                                    "stale-rejected",
                                    `a stale stopJob got ${String(label)}`,
                                );
                            }

                            stat(`stopJob-rejected-${a.stale! ? "stale" : "current"}-${label!}`);
                        }

                        return;
                    }

                    case "resume": {
                        const h = await head(a.j!);

                        if (h === undefined || (a.stale! && h.stale === undefined)) {
                            return;
                        }

                        const exp = a.stale! ? h.stale! : h.current;

                        try {
                            await doStart(h.s, a.kind!, a.notify!, {
                                jobId: h.jobId,
                                expectedAttempt: exp.id,
                            });

                            // Each accepted call is checked: a stale attempt is never accepted.
                            check(
                                !a.stale!,
                                "stale-accepted",
                                `resume with stale attempt ${exp.id} (current ${h.current.id}) was accepted`,
                            );
                        } catch (error) {
                            if (error instanceof Failure) {
                                throw error;
                            }

                            const label = expected(error) ?? closedOk(error, mine);

                            check(
                                label !== undefined,
                                "resume-error",
                                String((error as Error).stack),
                            );

                            if (a.stale!) {
                                check(
                                    label === "not-current" || label === "closed-by-restart",
                                    "stale-rejected",
                                    `a stale resume got ${String(label)}`,
                                );
                            }

                            stat(`resume-rejected-${a.stale! ? "stale" : "current"}-${label!}`);
                        }

                        return;
                    }

                    case "stopResume": {
                        const h = await head(a.j!);

                        if (h === undefined) {
                            return;
                        }

                        const [stop, resume] = await Promise.allSettled([
                            app.background.stopJob(
                                sessions[h.s]!,
                                h.jobId,
                                h.current.id,
                                owner(app).id,
                            ),
                            doStart(h.s, a.kind!, false, {
                                jobId: h.jobId,
                                expectedAttempt: h.current.id,
                            }),
                        ]);

                        if (stop.status === "fulfilled") {
                            markStopped(h.s, stop.value, "pi");
                        }

                        for (const r of [stop, resume]) {
                            if (r.status === "rejected") {
                                if (r.reason instanceof Failure) {
                                    throw r.reason;
                                }

                                check(
                                    (expected(r.reason) ?? closedOk(r.reason, mine)) !== undefined,
                                    "stopResume-error",
                                    String((r.reason as Error).stack),
                                );
                            }
                        }

                        if (stop.status === "fulfilled" && resume.status === "fulfilled") {
                            concurrentResumeAfterStop.push(resume.value.id);
                        }

                        stat(
                            `stopResume-${stop.status === "fulfilled" ? "ok" : (expected(stop.reason) ?? "closed")}-${resume.status === "fulfilled" ? "ok" : (expected(resume.reason) ?? "closed")}`,
                        );

                        return;
                    }

                    case "restart": {
                        const old = app;

                        epoch++;
                        restarting = (async () => {
                            await old.close();
                            app = await open(dataDir);
                        })();
                        await restarting;
                        restarting = undefined;
                        stat("restart");
                        await sleep(150);
                        await liveCheck("after restart");

                        return;
                    }

                    case "crash": {
                        // Not a clean close: storage goes first, with watches and starts in flight, as a crash leaves them.
                        if (a.ms !== undefined && a.ms > 0) {
                            await sleep(a.ms);
                        }

                        const old = app;

                        epoch++;
                        restarting = (async () => {
                            await old.harness.close(context).catch(() => {});
                            await old.close().catch(() => {});
                            app = await open(dataDir);
                        })();
                        await restarting;
                        restarting = undefined;
                        stat("crash");
                        await sleep(150);
                        await liveCheck("after crash");

                        return;
                    }

                    case "killProc": {
                        const h = await head(a.j!);
                        const item = h === undefined ? undefined : (await items(h.s))[h.current.id];

                        if (item === undefined || item.status !== "running" || item.pid <= 0) {
                            return;
                        }

                        try {
                            process.kill(-item.pid, "SIGKILL");
                            stat("killProc");

                            // SIGKILL runs no trap: its heavy interval ends now.
                            if (h!.current.kind === "heavy") {
                                const { appendFileSync } = await import("node:fs");
                                const num = /H(\d+)/.exec(item.command)?.[1];

                                if (num !== undefined) {
                                    appendFileSync(
                                        heavyLog,
                                        `E H${num} ${String(BigInt(Date.now()) * 1_000_000n)}\n`,
                                    );
                                }
                            }
                        } catch {
                            stat("killProc-gone");
                        }

                        return;
                    }

                    case "abortSession":
                        await app.commands.abort(sessions[a.s!]!, owner(app));
                        stat("abortSession");

                        return;
                    case "archive":
                        await app.commands.updateSession(sessions[a.s!]!, owner(app), {
                            archived: a.on!,
                        });
                        stat(`archive-${String(a.on)}`);

                        return;
                    case "wait":
                        await sleep(a.ms!);

                        return;
                }
            };

            const results = await Promise.allSettled(round.map((a, at) => run(a, at)));

            for (const [at, r] of results.entries()) {
                if (r.status === "rejected") {
                    if (r.reason instanceof Failure) {
                        throw r.reason;
                    }

                    const label = expected(r.reason) ?? closedOk(r.reason, began[at] ?? -1);

                    if (label !== undefined) {
                        stat(`swallowed-${label}`);
                        continue;
                    }

                    throw new Error(
                        `unexpected error: ${(r.reason as Error).stack ?? String(r.reason)}`,
                    );
                }
            }

            await liveCheck("after a round");
        }

        // Settle: let short work end, then check that what shows running is alive and what runs is tracked.
        await sleep(1200);
        await liveCheck("settled");

        for (let tries = 0; ; tries++) {
            const problems: string[] = [];
            const all = await allItems();
            const procs = markedProcesses(dataDir);

            for (const [s, item] of all) {
                if (item.status === "running") {
                    const alive = await app.background.aliveNow(sessions[s]!, item);

                    if (alive === false) {
                        problems.push(
                            `running-but-dead: ${item.id} (${item.command.slice(0, 30)})`,
                        );
                    }
                }
            }

            for (const [pid, marker] of procs) {
                const id = marker.split("/").at(-1)!;
                const s = Number(/#(\d+)\//.exec(marker)?.[1]) === Number(sessions[0]) ? 0 : 1;
                const item = all.find(([si, i]) => si === s && i.id === id)?.[1];
                const tracked =
                    item !== undefined &&
                    (item.status === "running" ||
                        item.status === "starting" ||
                        (item.left ?? []).includes(pid));

                if (!tracked) {
                    problems.push(
                        `untracked-process: pid ${String(pid)} of ${id} (${item?.status ?? "no row"}, left ${JSON.stringify(item?.left ?? [])})`,
                    );
                }
            }

            // Rows and processes agree: no running row without its process, no process without its row.
            if (problems.length === 0 || tries >= 40) {
                check(problems.length === 0, "rows-match-processes", problems.join("; "));
                break;
            }

            await sleep(100);
        }

        // A stopped attempt has no process left, daemons too, and stays stopped.
        for (const st of stopped) {
            const procs = markedProcesses(dataDir);
            const mine = [...procs.entries()].filter(
                ([, m]) =>
                    m.endsWith(`/${st.id}`) &&
                    Number(/#(\d+)\//.exec(m)?.[1]) === Number(sessions[st.s]),
            );

            check(
                mine.length === 0,
                "stopped-survivor",
                `attempt ${st.id} was stopped but pids ${mine.map(([p]) => p).join(",")} still run`,
            );
            check(
                (await items(st.s))[st.id]?.status === "stopped",
                "stopped-came-back",
                `attempt ${st.id} is now ${(await items(st.s))[st.id]?.status}`,
            );
        }

        // A resume from one attempt starts at most one new attempt.
        for (const [from, started] of resumes) {
            check(
                new Set(started).size <= 1,
                "double-resume",
                `attempt ${from} was resumed as ${started.join(",")}`,
            );
        }

        // Heavy jobs never ran two at once, and none waited forever.
        const heavy = attempts.filter((a) => a.kind === "heavy");

        for (const a of heavy) {
            const item = (await items(a.s))[a.id];

            if (item !== undefined && (item.status === "running" || item.status === "starting")) {
                // Waits for its turn: give it time; starvation is a heavy that never gets one.
                const until = Date.now() + 8000;

                while (
                    Date.now() < until &&
                    ["running", "starting"].includes((await items(a.s))[a.id]?.status ?? "")
                ) {
                    await sleep(100);
                }

                const now = (await items(a.s))[a.id];

                check(
                    !["running", "starting"].includes(now?.status ?? ""),
                    "heavy-starved",
                    `heavy ${a.id} still ${now?.status} after 8s (queued: ${String(app.background.queuedCount(sessions[a.s]!))})`,
                );
            }
        }

        if (existsSync(heavyLog)) {
            const events = readFileSync(heavyLog, "utf8")
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((l) => l.split(" "));
            const span = new Map<string, { from: bigint; to: bigint }>();

            for (const [type, who, at] of events) {
                const t = BigInt(at!);
                const now = span.get(who!);

                span.set(
                    who!,
                    type === "S"
                        ? { from: t, to: t }
                        : { from: now?.from ?? t, to: t > (now?.to ?? t) ? t : (now?.to ?? t) },
                );
            }

            // Two heavy commands at once: one wrote a mark after the other had started and before that one's last mark.
            for (const [x, a] of span) {
                for (const [y, b] of span) {
                    if (x !== y) {
                        check(
                            !(b.from > a.from && b.from < a.to),
                            "heavy-overlap",
                            `${y} started while ${x} still ran (${x} marked ${String((a.to - b.from) / 1_000_000n)} ms after ${y} started); log ${JSON.stringify(events.filter((e) => e[1] === x || e[1] === y))}`,
                        );
                    }
                }
            }

            if (span.size >= 2) {
                check(true, "heavy-overlap", "");
            }

            stat(`heavy-ran-${String(Math.min(events.filter((e) => e[0] === "S").length, 4))}`);
        }

        // Stop everything left (Pi's stop: no message), then let the messages settle.
        for (const [s, item] of await allItems()) {
            if (
                item.status === "running" ||
                item.status === "starting" ||
                (item.left ?? []).length > 0
            ) {
                const view = await app.background
                    .stop(sessions[s]!, item.id, "pi")
                    .catch(() => undefined);

                markStopped(s, view, "pi");
            }
        }

        await sleep(600);
        check(
            markedProcesses(dataDir).size === 0,
            "survivor-after-stop-all",
            `pids ${[...markedProcesses(dataDir).keys()].join(",")} still run after every task was stopped`,
        );

        const quietSince = Date.now();
        let last = "";
        let stable = 0;

        while (stable < 25) {
            const busy = sessions.filter((id) => app.isBusy(id));
            const queued: string[] = [];

            for (const id of sessions) {
                const items = (
                    (await app.harness.snapshot(InboxDoc, id, context))?.items ?? []
                ).filter((i) => i.mode !== "write");

                if (items.length > 0 && !app.isBusy(id)) {
                    queued.push(String(id));
                }
            }

            const untold = (await allItems())
                .filter(([, i]) => i.untold === true && i.notify)
                .map(([, i]) => i.id);
            const now = JSON.stringify([busy, queued, untold]);

            stable = now === last && busy.length === 0 ? stable + 1 : 0;
            last = now;
            check(
                Date.now() - quietSince < Number(process.env.STUCK_MS ?? 15_000),
                "stuck",
                `busy=${busy.join(",")} idle-with-queue=${queued.join(",")} untold=${untold.join(",")}`,
            );
            await sleep(60);
        }

        // Exactly one end notice per attempt that ended by itself or by a person's stop or a quiet limit, with notify;
        // none with notify off.
        for (let s = 0; s < 2; s++) {
            const id = sessions[s]!;
            const conv = (await app.harness.conversation(id, context))!;
            const texts: string[] = [];
            let cursor: Parameters<typeof conv.entries>[2];

            do {
                const page = await conv.entries({}, 200, cursor, context);

                texts.push(
                    ...page.items
                        .filter((e: EntryRecord) => e.kind === "pi.user")
                        .map((e: EntryRecord) => JSON.stringify(e.model))
                        .filter((t) => t.includes("[background]")),
                );
                cursor = page.next;
            } while (cursor !== undefined);

            const held = ((await app.harness.snapshot(HeldDoc, id, context))?.items ?? [])
                .map((i) => JSON.stringify(i))
                .filter((t) => t.includes("[background]"));
            const pending = ((await app.harness.snapshot(InboxDoc, id, context))?.items ?? [])
                .map((i) => JSON.stringify(i))
                .filter((t) => t.includes("[background]"));
            const all = [...texts, ...held, ...pending];

            for (const item of Object.values(await items(s))) {
                const a = attempts.find((x) => x.id === item.id && x.s === s);
                const count = all.filter((t) => t.includes(`Task ${item.id} `)).length;
                const self =
                    item.status === "exited" ||
                    a?.personStopped === true ||
                    item.why !== undefined ||
                    item.status === "lost";

                check(
                    count <= 1,
                    "notice-twice",
                    `attempt ${item.id} (${a?.kind}) told ${String(count)} times`,
                );

                if (!item.notify) {
                    check(
                        count === 0,
                        "notice-when-off",
                        `attempt ${item.id} (${a?.kind}, ${item.status}) has notify off but was told`,
                    );
                } else if (
                    self &&
                    !(
                        a?.piStopped === true &&
                        item.status === "stopped" &&
                        item.why === undefined
                    ) &&
                    item.launchFailed !== true
                ) {
                    check(
                        count === 1,
                        "notice-lost",
                        `attempt ${item.id} (${a?.kind}, ${item.status}${item.why ? `, ${item.why}` : ""}${item.by ? `, by ${item.by}` : ""}) was not told (untold ${String(item.untold)}, toldAt ${String(item.toldAt)}, superseded ${String(item.superseded)}, archived ${String(app.sessionMeta(id)?.archived)})`,
                    );
                    stat("notice-checked");
                }
            }
        }

        // The jobs view: one row per job, on its newest attempt.
        for (let s = 0; s < 2; s++) {
            const view = await app.background.jobs(sessions[s]!);
            const seen = new Set<string>();

            const docJobs = new Set(Object.values(await items(s)).map((r) => r.jobId ?? r.id));

            if (docJobs.size <= 20 && !view.truncated) {
                check(
                    docJobs.size === view.jobs.length,
                    "jobs-missing",
                    `jobs() shows ${String(view.jobs.length)} of ${String(docJobs.size)} jobs`,
                );
            }

            for (const row of view.jobs) {
                check(
                    !seen.has(row.jobId),
                    "jobs-duplicate",
                    `job ${row.jobId} shows twice in jobs()`,
                );
                seen.add(row.jobId);
                // The highest attempt of the job in the document, by number: not the app's own "superseded" filter.
                const chain = Object.values(await items(s)).filter((r) => r.jobId === row.jobId);
                const top = chain.reduce((x, y) => ((y.attempt ?? 1) > (x.attempt ?? 1) ? y : x));

                check(
                    row.attemptId === top.id,
                    "jobs-not-newest",
                    `job ${row.jobId} shows ${row.attemptId}, its highest attempt is ${top.id}`,
                );
            }
        }

        stat(
            `resume-after-concurrent-stop-${String(Math.min(concurrentResumeAfterStop.length, 2))}`,
        );
        stat("checked");
    } finally {
        await app.close().catch(() => {});
        killMarked(dataDir);
        rmSync(dataDir, { recursive: true, force: true });
    }
}
