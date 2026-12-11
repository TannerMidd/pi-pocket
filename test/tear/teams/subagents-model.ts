// Tear model of subagents spawned, sent to, and stopped in parallel (scratch, not for a PR).
import { rmSync } from "node:fs";
import { context, home, newSession, offerSubagents, owner, root, work } from "../../helpers.ts";
import { join } from "node:path";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";
import { SubagentsDoc } from "../../../src/server/docs.ts";
import { Coverage, type ExpectedError } from "../shared/harness.ts";
export const coverage = new Coverage("subagents", ["report-lost", "report-twice", "stuck"]);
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
const NAMES = ["a", "b", "c"];

function text(content: unknown): string {
    return typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[])
              .flatMap((b) => (b.type === "text" ? [b.text ?? ""] : []))
              .join("\n");
}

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
        const all = JSON.stringify(req.messages);
        const subagent = /You are the subagent \\"([^\\]+)\\"/.exec(all)?.[1];
        const lastAssistant = req.messages.findLastIndex((m) => m.role === "assistant");
        const fresh = req.messages
            .slice(lastAssistant + 1)
            .filter((m) => m.role === "user")
            .map((m) => text(m.content))
            .join("\n");
        const last = req.messages.at(-1)!;

        if (subagent !== undefined) {
            const tasks = [...fresh.matchAll(/SUBTASK(\d+)/g)].map((m) => `SUBTASK${m[1]}`);
            const delay = Math.max(
                0,
                ...[...fresh.matchAll(/delay=(\d+)/g)].map((m) => Number(m[1])),
            );

            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, delay);

                options?.signal?.addEventListener("abort", () => {
                    clearTimeout(timer);
                    resolve();
                });
            });

            if (/FAILNOW/.test(fresh)) {
                return {
                    role: "assistant",
                    content: [],
                    stopReason: "error",
                    errorMessage: "fell over",
                } as never;
            }

            return fauxAssistantMessage([
                fauxText(
                    tasks.length === 0 ? "ok" : `SUBANS#${String(answers++)}[${tasks.join(",")}]`,
                ),
            ]);
        }

        // The parent: a person's command becomes subagent tool calls; anything else is noted.
        if (last.role === "user") {
            const command =
                /CMD (spawn|send|stop) ([abc]) (SUBTASK\d+ delay=\d+(?: FAILNOW)?)?(followUp)?/.exec(
                    text(last.content),
                );

            if (command !== null) {
                const [, action, name, message, followUp] = command;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("subagent", {
                            action: action!,
                            name: name!,
                            ...(message === undefined ? {} : { message }),
                            ...(followUp === undefined ? {} : { followUp: true }),
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }
        }

        return fauxAssistantMessage([fauxText("noted")]);
    };

    faux.setResponses(Array.from({ length: 5000 }, () => route as never));

    return faux;
}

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

    offerSubagents(app);

    return app;
}

const name = gen.int({ min: 0, max: 2 });
const delay = gen.int({ min: 0, max: 8 });
const ms = gen.int({ min: 0, max: 60 });

const action = gen.oneOf(
    gen.record({ t: gen.constant("spawn"), n: name, ms, fail: gen.int({ min: 0, max: 6 }), delay }),
    gen.record({ t: gen.constant("spawn"), n: name, ms, fail: gen.int({ min: 0, max: 6 }), delay }),
    gen.record({
        t: gen.constant("send"),
        n: name,
        ms,
        fail: gen.int({ min: 0, max: 6 }),
        follow: gen.bool(),
        delay,
    }),
    gen.record({ t: gen.constant("stop"), n: name, delay }),
    gen.record({ t: gen.constant("personStopChild"), n: name, delay }),
    gen.record({ t: gen.constant("personStopParent"), delay }),
    gen.record({ t: gen.constant("restart"), delay }),
    gen.record({ t: gen.constant("wait"), ms, delay }),
);

export type Action = {
    t: string;
    n?: number;
    ms?: number;
    fail?: number;
    follow?: boolean;
    delay: number;
};

export const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 3) }),
    { minLength: 1, maxLength: 10 },
);

let counter = 0;

/** Errors the actions give by design for these plans, each in full. */
const EXPECTED: readonly ExpectedError[] = [];

export async function runPlan(plan: Action[][]): Promise<void> {
    const dataDir = join(root, `subs-${String(counter++)}`);
    let app = await open(dataDir);
    const parent = await newSession(app, work);
    let task = 0;
    let req = 0;
    let restarting: Promise<void> | undefined;
    const stopped = new Set<string>();

    try {
        for (const round of plan) {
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

                const n = NAMES[a.n ?? 0]!;
                const command = (c: string) =>
                    app.commands.submit(parent, owner(app), {
                        text: c,
                        mode: "steer",
                        requestId: `c-${String(req++)}`,
                    });

                switch (a.t) {
                    case "spawn":
                    case "send":
                        await command(
                            `CMD ${a.t} ${n} SUBTASK${String(task++)} delay=${String(a.ms)}${a.fail === 0 ? " FAILNOW" : ""}${a.follow === true ? "followUp" : ""}`,
                        );
                        stat(a.t);

                        return;
                    case "stop":
                        await command(`CMD stop ${n} `);
                        stopped.add(n);
                        stat("stop");

                        return;

                    case "personStopChild": {
                        const child = (await app.harness.snapshot(SubagentsDoc, parent, context))
                            ?.agents[n]?.conversationId;

                        if (child !== undefined) {
                            await app.commands.abort(child as ConversationId, owner(app));
                            stat("personStopChild");
                        }

                        return;
                    }

                    case "personStopParent":
                        await app.commands.abort(parent, owner(app));
                        stat("personStopParent");

                        return;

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

            const expectedNow = EXPECTED;
            const results = await Promise.allSettled(round.map((a) => run(a)));

            for (const r of results) {
                if (r.status === "rejected") {
                    coverage.expected(r.reason, expectedNow, "action");
                }
            }
        }

        // Quiet: parent and children idle with empty queues and no change for a while.
        const started = Date.now();
        let stable = 0;
        let last = "";

        while (stable < 45) {
            const agents =
                (await app.harness.snapshot(SubagentsDoc, parent, context))?.agents ?? {};
            const ids = [
                parent,
                ...Object.values(agents).map((each) => each.conversationId as ConversationId),
            ];
            const busy = ids.filter((id) => app.isBusy(id));
            const queued: string[] = [];

            for (const id of ids) {
                const items = (
                    (await app.harness.snapshot(InboxDoc, id, context))?.items ?? []
                ).filter((i) => i.mode !== "write");

                if (items.length > 0 && !app.isBusy(id)) {
                    queued.push(`${String(id)}:${String(items.length)}`);
                }
            }

            const view = await (await app.harness.conversation(parent, context))!.context(context);
            const now = JSON.stringify([busy, queued, view.messages.length]);

            stable = now === last && busy.length === 0 && queued.length === 0 ? stable + 1 : 0;
            last = now;
            check(
                Date.now() - started < Number(process.env.STUCK_MS ?? 20_000),
                "stuck",
                `busy=${busy.join(",")} idle-with-queue=${queued.join(",")}`,
            );
            await sleep(60);
        }

        if (process.env.DEBUG) {
            const { allRawEntries } = await import("../../recall-helpers.ts");

            console.log(
                "PARENT RAW",
                JSON.stringify(
                    (await allRawEntries(app, parent)).map((e) => [
                        e.id,
                        e.kind,
                        JSON.stringify(e.model ?? e.data ?? null).slice(0, 150),
                    ]),
                ),
            );

            for (const each of Object.values(
                (await app.harness.snapshot(SubagentsDoc, parent, context))?.agents ?? {},
            )) {
                const msgs = (
                    await (await app.harness.conversation(
                        each.conversationId as never,
                        context,
                    ))!.context(context)
                ).messages.filter((m) => m.role !== "system");

                console.log(
                    "CHILD",
                    JSON.stringify(each).slice(0, 300),
                    JSON.stringify(
                        msgs.map((m) => [m.role, JSON.stringify(m.content).slice(0, 200)]),
                    ),
                );
            }

            console.log(
                JSON.stringify(
                    (
                        await (await app.harness.conversation(parent, context))!.context(context)
                    ).messages.filter((m) => m.role !== "system"),
                ).slice(0, 3000),
            );
        }

        const parentText = JSON.stringify(
            (
                await (await app.harness.conversation(parent, context))!.context(context)
            ).messages.filter((m) => m.role === "user"),
        );

        const anyStop = plan.flat().some((a) => a.t === "stop" || a.t.startsWith("personStop"));

        if (!anyStop) {
            for (const each of Object.values(
                (await app.harness.snapshot(SubagentsDoc, parent, context))?.agents ?? {},
            )) {
                const msgs = (
                    await (await app.harness.conversation(
                        each.conversationId as never,
                        context,
                    ))!.context(context)
                ).messages;
                const final = msgs.findLast((m) => m.role === "assistant");
                const token =
                    final === undefined
                        ? undefined
                        : /SUBANS#\d+/.exec(text((final as { content: unknown }).content))?.[0];

                if (token !== undefined) {
                    check(
                        parentText.includes(`${token}[`),
                        "report-lost",
                        `${token}, the final answer of a subagent, never reached the parent`,
                    );
                    stat("final-checked");
                }
            }
        }

        for (const match of new Set([...parentText.matchAll(/SUBANS#(\d+)/g)].map((m) => m[1]))) {
            const count = parentText.split(`SUBANS#${match!}[`).length - 1;

            check(
                count <= 1,
                "report-twice",
                `SUBANS#${match!} reached the parent ${String(count)} times`,
            );
        }

        stat(
            `answers-in-parent-${String(Math.min(new Set([...parentText.matchAll(/SUBANS#(\d+)/g)].map((m) => m[1])).size, 5))}`,
        );
    } finally {
        await app.close().catch(() => {});
        rmSync(dataDir, { recursive: true, force: true });
    }
}
