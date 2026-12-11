// Tear model of agent teams and linked sessions (scratch, not for a PR).
import { rmSync } from "node:fs";
import { context, home, newSession, owner, root, say, work } from "../../helpers.ts";
import { allRawEntries } from "../../recall-helpers.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc, type EntryRecord } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";
import { HeldDoc, LinkedSessionPeersDoc } from "../../../src/server/docs.ts";
import { CLOSED, Coverage, type ExpectedError } from "../shared/harness.ts";
export const coverage = new Coverage("teams", [
    "answer-after-stop",
    "queue-order",
    "report-lost",
    "report-not-final",
    "report-order",
    "report-twice",
    "stuck",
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

let answers = 0;

function textOfContent(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    return (content as { type: string; text?: string }[])
        .flatMap((b) => (b.type === "text" ? [b.text ?? ""] : []))
        .join("\n");
}

/** Each request: the TASK tokens in the user messages since the newest assistant message, a delay, maybe a failure. */
function makeProvider() {
    const faux = fauxProvider({
        provider: "faux",
        tokensPerSecond: 1_000_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    const route = async (
        req: { messages: { role: string; content: unknown }[] },
        options?: { signal?: AbortSignal },
    ) => {
        const last = req.messages.findLastIndex((m) => m.role === "assistant");
        const fresh = req.messages
            .slice(last + 1)
            .filter((m) => m.role === "user")
            .map((m) => textOfContent(m.content))
            .join("\n");
        const report = /Linked session \S+ (finished its run|failed|was stopped)/.test(fresh);
        const tasks = report ? [] : [...fresh.matchAll(/TASK(\d+)/g)].map((m) => `TASK${m[1]}`);
        const delays = [...fresh.matchAll(/delay=(\d+)/g)].map((m) => Number(m[1]));
        const delay = delays.length === 0 ? 0 : Math.max(...delays);

        if (delay > 0) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, delay);

                options?.signal?.addEventListener("abort", () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }

        if (/FAILNOW/.test(fresh) && tasks.length > 0) {
            return {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: `fell over ${tasks.join(",")}`,
            } as never;
        }

        return fauxAssistantMessage([
            fauxText(tasks.length === 0 ? "ok" : `ANSWER#${String(answers++)}[${tasks.join(",")}]`),
        ]);
    };

    faux.setResponses(Array.from({ length: 5000 }, () => route as never));

    return faux;
}

async function open(dataDir: string): Promise<App> {
    const { PocketApp } = await import("../../../src/server/app.ts");
    const faux = makeProvider();

    return PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        home,
    });
}

const worker = gen.int({ min: 0, max: 2 });
const delay = gen.int({ min: 0, max: 8 });
const work_ = gen.int({ min: 0, max: 60 });

const action = gen.oneOf(
    gen.record({ t: gen.constant("start"), ms: work_, fail: gen.int({ min: 0, max: 5 }), delay }),
    gen.record({
        t: gen.constant("send"),
        w: worker,
        ms: work_,
        fail: gen.int({ min: 0, max: 5 }),
        mode: gen.constantFrom("steer", "followUp", "interrupt"),
        delay,
    }),
    gen.record({
        t: gen.constant("send"),
        w: worker,
        ms: work_,
        fail: gen.int({ min: 0, max: 5 }),
        mode: gen.constantFrom("steer", "followUp"),
        delay,
    }),
    gen.record({ t: gen.constant("leadStop"), w: worker, keepJobs: gen.bool(), delay }),
    gen.record({ t: gen.constant("personStop"), w: worker, delay }),
    gen.record({ t: gen.constant("archive"), w: worker, on: gen.bool(), delay }),
    gen.record({ t: gen.constant("leadBusy"), ms: work_, delay }),
    gen.record({ t: gen.constant("leadPersonStop"), delay }),
    gen.record({ t: gen.constant("reply"), w: worker, delay }),
    gen.record({ t: gen.constant("restart"), delay }),
    gen.record({ t: gen.constant("wait"), ms: work_, delay }),
);

export type Action = {
    t: string;
    w?: number;
    ms?: number;
    fail?: number;
    mode?: string;
    keepJobs?: boolean;
    on?: boolean;
    delay: number;
};

export const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 3) }),
    { minLength: 1, maxLength: Number(process.env.STEPS ?? 10) },
);

function entryText(entry: EntryRecord): string {
    return (entry.model ?? [])
        .map((m) => textOfContent((m as { content: unknown }).content))
        .join("\n");
}

const INPUT = (e: EntryRecord) =>
    e.kind === "pi.user" || (e.model?.[0] as { role?: string } | undefined)?.role === "user";
const ANSWER_OF = (e: EntryRecord) =>
    e.kind === "pi.assistant" ? /ANSWER#(\d+)/.exec(entryText(e))?.[0] : undefined;

let counter = 0;

/** Errors the actions give by design for these plans, each in full. */
const EXPECTED: readonly ExpectedError[] = [];

export async function runPlan(plan: Action[][]): Promise<void> {
    const dataDir = join(root, `teams-${String(counter++)}`);
    let app = await open(dataDir);
    const lead = await newSession(app, work);

    await say(app, lead, "hello");
    const workers: { id: ConversationId; address: string }[] = [];
    let task = 0;
    let key = 0;
    /** Per worker: the newest entry id when a stop of it (lead, person, or interrupt) returned, and the round. */
    const stops = new Map<ConversationId, { entry: number; round: number; by: string }[]>();
    const stopRound = new Map<ConversationId, number>();
    const sendOrder = new Map<ConversationId, number[]>();
    let restarting: Promise<void> | undefined;

    const latest = async (id: ConversationId) =>
        Number((await allRawEntries(app, id)).at(-1)?.id ?? 0);

    try {
        for (const [roundIndex, round] of plan.entries()) {
            const restarts = round.filter((a) => a.t === "restart");

            if (restarts.length > 1) {
                round.splice(
                    0,
                    round.length,
                    ...round.filter((a) => a.t !== "restart"),
                    restarts[0]!,
                );
            }

            const run = async (a: Action) => {
                await yields(a.delay);

                if (restarting !== undefined) {
                    await restarting;
                }

                const w = workers.length === 0 ? undefined : workers[(a.w ?? 0) % workers.length]!;

                const message = () => {
                    const t = `TASK${String(task++)}`;

                    return `${t} delay=${String(a.ms ?? 0)}${a.fail === 0 ? " FAILNOW" : ""}`;
                };

                switch (a.t) {
                    case "start": {
                        if (workers.length >= 3) {
                            return;
                        }

                        const started = await app.linkedSessions.start(
                            lead,
                            { message: message() },
                            `k${String(key++)}`,
                        );

                        workers.push({ id: started.session, address: started.address });
                        stat("start");

                        return;
                    }

                    case "send": {
                        if (w === undefined) {
                            return;
                        }

                        const text = message();
                        const n = Number(/TASK(\d+)/.exec(text)![1]);

                        await app.linkedSessions.send(
                            lead,
                            {
                                to: w.address,
                                message: text,
                                steer: a.mode !== "followUp",
                                ...(a.mode === "interrupt" ? { interrupt: true } : {}),
                            },
                            `k${String(key++)}`,
                        );

                        if (a.mode === "interrupt") {
                            stopRound.set(w.id, roundIndex);
                        }

                        sendOrder.set(w.id, [...(sendOrder.get(w.id) ?? []), n]);
                        stat(`send-${a.mode!}`);

                        return;
                    }

                    case "leadStop": {
                        if (w === undefined) {
                            return;
                        }

                        stopRound.set(w.id, roundIndex);
                        await app.linkedSessions.stop(
                            lead,
                            { to: w.address, ...(a.keepJobs ? { keepJobs: true } : {}) },
                            `k${String(key++)}`,
                        );
                        stops.set(w.id, [
                            ...(stops.get(w.id) ?? []),
                            { entry: await latest(w.id), round: roundIndex, by: "lead" },
                        ]);
                        stat("leadStop");

                        return;
                    }

                    case "personStop": {
                        if (w === undefined) {
                            return;
                        }

                        stopRound.set(w.id, roundIndex);
                        await app.commands.abort(w.id, owner(app));
                        stat("personStop");

                        return;
                    }

                    case "archive": {
                        if (w === undefined) {
                            return;
                        }

                        await app.linkedSessions.archive(
                            lead,
                            { to: w.address, archived: a.on! },
                            `k${String(key++)}`,
                        );
                        stat(`archive-${String(a.on)}`);

                        return;
                    }

                    case "leadBusy":
                        await app.commands.submit(lead, owner(app), {
                            text: `busy delay=${String(a.ms)}`,
                            requestId: `lb-${String(key++)}`,
                        });
                        stat("leadBusy");

                        return;
                    case "leadPersonStop":
                        await app.commands.abort(lead, owner(app));
                        stat("leadPersonStop");

                        return;

                    case "reply": {
                        if (w === undefined) {
                            return;
                        }

                        const peers =
                            (await app.harness.snapshot(LinkedSessionPeersDoc, w.id, context))
                                ?.peers ?? {};
                        const to = Object.entries(peers).find(([, id]) => id === Number(lead))?.[0];

                        if (to === undefined) {
                            return;
                        }

                        await app.linkedSessions.send(
                            w.id,
                            { to, message: `note from worker REPLY${String(key)}` },
                            `k${String(key++)}`,
                        );
                        stat("reply");

                        return;
                    }

                    case "restart": {
                        const old = app;

                        restarting = (async () => {
                            await old.close();
                            app = await open(dataDir);
                        })();
                        await restarting;
                        restarting = undefined;
                        stat("restart");

                        return;
                    }

                    case "wait":
                        await sleep(a.ms!);

                        return;
                }
            };

            // Only an action that a restart overlaps may meet a closed app.
            const expectedNow = round.some((a) => a.t === "restart")
                ? [...EXPECTED, ...CLOSED]
                : EXPECTED;
            const results = await Promise.allSettled(round.map((a) => run(a)));

            for (const r of results) {
                if (r.status === "rejected") {
                    coverage.expected(r.reason, expectedNow, "action");
                }
            }
        }

        // Quiet: every session idle with an empty queue, and nothing new for a while.
        const all = () => [lead, ...workers.map((w) => w.id)];
        const started = Date.now();
        let stable = 0;
        let last = "";

        while (stable < 8) {
            const busy = all().filter((id) => app.isBusy(id));
            const queued: string[] = [];

            for (const id of all()) {
                const items = (
                    (await app.harness.snapshot(InboxDoc, id, context))?.items ?? []
                ).filter((i) => i.mode !== "write");

                if (items.length > 0 && !app.isBusy(id)) {
                    queued.push(`${String(id)}:${String(items.length)}`);
                }
            }

            const now = JSON.stringify([busy, queued, await Promise.all(all().map(latest))]);

            stable = now === last && busy.length === 0 && queued.length === 0 ? stable + 1 : 0;
            last = now;
            check(
                Date.now() - started < Number(process.env.STUCK_MS ?? 15_000),
                "stuck",
                `busy=${busy.join(",")} idle-with-queue=${queued.join(",")}`,
            );
            await sleep(50);
        }

        const leadEntries = await allRawEntries(app, lead);
        const leadHeld = ((await app.harness.snapshot(HeldDoc, lead, context))?.items ?? []).map(
            (i) => JSON.stringify(i),
        );
        const reportTexts = [...leadEntries.filter(INPUT).map(entryText), ...leadHeld].filter((t) =>
            /Linked session \S+ finished its run/.test(t),
        );

        for (const w of workers) {
            const entries = await allRawEntries(app, w.id);
            const answersIn = entries.filter((e) => ANSWER_OF(e) !== undefined);

            // No report twice; no report of an answer that is not this worker's.
            for (const e of answersIn) {
                const token = ANSWER_OF(e)!;
                const count = reportTexts.filter((t) => t.includes(`${token}[`)).length;

                check(
                    count <= 1,
                    "report-twice",
                    `${token} of worker ${String(w.id)} reported ${String(count)} times`,
                );
            }

            // Order of reports from one worker follows the order of its answers.
            // Held reports (a person's Stop kept them back) are out of the order: only delivered ones count.
            const delivered = leadEntries
                .filter(INPUT)
                .map(entryText)
                .filter((t) => /Linked session \S+ finished its run/.test(t));
            const reported = delivered
                .flatMap((t) => [...t.matchAll(/ANSWER#(\d+)/g)].map((m) => Number(m[1])))
                .filter((n) => answersIn.some((e) => ANSWER_OF(e) === `ANSWER#${String(n)}`));

            if (process.env.DEBUG) {
                console.log(
                    "WORKER",
                    JSON.stringify(
                        entries.map((e) => [
                            Number(e.id),
                            e.kind,
                            entryText(e).replace(/\s+/g, " ").slice(-90),
                        ]),
                    ),
                );
                console.log(
                    "LEAD",
                    JSON.stringify(
                        leadEntries
                            .filter((e) => e.kind !== "pi.system")
                            .map((e) => [
                                Number(e.id),
                                e.kind,
                                entryText(e).replace(/\s+/g, " ").slice(0, 60),
                                entryText(e).replace(/\s+/g, " ").slice(-60),
                            ]),
                    ),
                );
            }

            for (let i = 1; i < reported.length; i++) {
                check(
                    reported[i]! > reported[i - 1]!,
                    "report-order",
                    `worker ${String(w.id)} reports ${reported.join(",")}`,
                );
            }

            // A reported answer is the end of a run: no other assistant message of the same run comes after it.
            for (const n of reported) {
                const at = entries.findIndex((e) => ANSWER_OF(e) === `ANSWER#${String(n)}`);
                const next = entries
                    .slice(at + 1)
                    .find((e) => e.kind === "pi.assistant" || INPUT(e));

                check(
                    next === undefined || INPUT(next),
                    "report-not-final",
                    `worker ${String(w.id)} reported ANSWER#${String(n)} but its run went on`,
                );
            }

            // Stop stops: after a lead's stop returned, no answer without a new input first.
            for (const s of stops.get(w.id) ?? []) {
                const after = entries.filter((e) => Number(e.id) > s.entry);
                const firstAssistant = after.findIndex((e) => e.kind === "pi.assistant");

                if (firstAssistant >= 0) {
                    check(
                        after.slice(0, firstAssistant).some(INPUT),
                        "answer-after-stop",
                        `worker ${String(w.id)} answered after the lead's stop at e#${String(s.entry)} with no new input`,
                    );
                }
            }

            // Queue order: the lead's tasks reach the worker in the order sent.
            const order = sendOrder.get(w.id) ?? [];
            const seen = entries
                .filter(INPUT)
                .flatMap((e) => [...entryText(e).matchAll(/TASK(\d+)/g)].map((m) => Number(m[1])))
                .filter((n) => order.includes(n));

            for (let i = 1; i < seen.length; i++) {
                check(
                    seen[i]! > seen[i - 1]!,
                    "queue-order",
                    `worker ${String(w.id)} got ${seen.join(",")}, sent ${order.join(",")}`,
                );
            }

            // No loss: the newest run's answer reaches the lead once, when nothing stopped that run or the worker is archived.
            const lastInput = [...entries].reverse().find(INPUT);
            const lastAnswer = [...entries].reverse().find((e) => e.kind === "pi.assistant");
            const archived = app.sessionMeta(w.id)?.archived === true;
            const quietSinceStop =
                (stopRound.get(w.id) ?? -1) < plan.length - 1 &&
                lastInput !== undefined &&
                (stops.get(w.id) ?? []).every((s) => s.entry < Number(lastInput.id));

            if (
                lastAnswer !== undefined &&
                lastInput !== undefined &&
                Number(lastAnswer.id) > Number(lastInput.id) &&
                ANSWER_OF(lastAnswer) !== undefined &&
                !archived &&
                quietSinceStop &&
                stopRound.get(w.id) === undefined
            ) {
                const token = ANSWER_OF(lastAnswer)!;
                const count = reportTexts.filter((t) => t.includes(`${token}[`)).length;

                check(
                    count === 1,
                    "report-lost",
                    `worker ${String(w.id)}'s final ${token} reported ${String(count)} times`,
                );
                stat("final-checked");
            }
        }
    } finally {
        await app.close().catch(() => {});
        rmSync(dataDir, { recursive: true, force: true });
    }
}
