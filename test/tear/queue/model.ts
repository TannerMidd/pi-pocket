import { rmSync } from "node:fs";
// Tear property-based model test of the run, steer, stop, and restart queue (scratch, not for a PR).
import { context, home, newSession, owner, root, work } from "../../helpers.ts";
import { allRawEntries } from "../../recall-helpers.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";
import { HeldDoc } from "../../../src/server/docs.ts";
import { CLOSED, Coverage, type ExpectedError } from "../shared/harness.ts";
export const coverage = new Coverage("queue", [
    "delivered-and-held",
    "delivered-twice",
    "lost",
    "stuck",
    "stuck-after-quiet",
]);
const stat = (name: string, n = 1): void => coverage.stat(name, n);
const check = (holds: boolean, name: string, detail: string): void =>
    coverage.check(holds, name, detail);

type App = Awaited<ReturnType<typeof import("../../../src/server/app.ts").PocketApp.open>>;

const modelDelays: number[] = [];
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
        Array.from({ length: 2000 }, () => async () => {
            await sleep(modelDelays.shift() ?? 0);

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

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

const delay = gen.int({ min: 0, max: 20 });
const model = gen.int({ min: 0, max: 40 });

const action = gen.oneOf(
    gen.record({
        t: gen.constant("submit"),
        mode: gen.constantFrom("followUp", "steer", "interrupt"),
        model,
        delay,
    }),
    gen.record({
        t: gen.constant("submit"),
        mode: gen.constantFrom("followUp", "steer"),
        model,
        delay,
    }),
    gen.record({
        t: gen.constant("submit"),
        mode: gen.constantFrom("followUp", "steer"),
        model,
        delay,
    }),
    gen.record({ t: gen.constant("stop"), delay }),
    gen.record({ t: gen.constant("sendHeld"), delay }),
    gen.record({ t: gen.constant("restart"), delay }),
    gen.record({ t: gen.constant("wait"), ms: gen.int({ min: 0, max: 30 }), delay }),
);

type Action = {
    t: string;
    mode?: "followUp" | "steer" | "interrupt";
    model?: number;
    ms?: number;
    delay: number;
};

const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 3) }),
    { minLength: 1, maxLength: 10 },
);

let counter = 0;

export { rounds };

function textsOf(value: unknown): string {
    return JSON.stringify(value ?? null);
}

/** Errors the controls give by design for these plans, each in full. */
const EXPECTED: readonly ExpectedError[] = [];

export async function runPlan(plan: Action[][]): Promise<void> {
    const dataDir = join(root, `queue-${String(counter++)}`);
    let app = await open(dataDir);
    const id: ConversationId = await newSession(app, work);
    const sent: string[] = [];
    let token = 0;
    let restarting: Promise<void> | undefined;

    try {
        for (const round of plan) {
            if (round.filter((a) => a.t === "restart").length > 1) {
                round.splice(
                    round.findIndex((a) => a.t === "restart"),
                    1,
                );
                round.splice(
                    0,
                    round.length,
                    ...round.filter(
                        (a, i, all) =>
                            a.t !== "restart" || all.findIndex((b) => b.t === "restart") === i,
                    ),
                );
            }

            if (round.some((a) => a.t === "restart")) {
                // A restart cuts whatever is in flight: it runs after the round's other actions start.
                round.sort((a, b) => (a.t === "restart" ? 1 : 0) - (b.t === "restart" ? 1 : 0));
            }

            // Only an action that a restart overlaps may meet a closed app.
            const expectedNow = round.some((a) => a.t === "restart")
                ? [...EXPECTED, ...CLOSED]
                : EXPECTED;

            const run = async (a: Action) => {
                await yields(a.delay);

                if (restarting !== undefined) {
                    await restarting;
                }

                switch (a.t) {
                    case "submit": {
                        const text = `MSG${String(token++)}Z`;

                        modelDelays.push(a.model!);

                        try {
                            await app.commands.submit(id, owner(app), {
                                text,
                                mode: a.mode!,
                                requestId: `req-${text}`,
                            });
                            sent.push(text);
                            stat(`submit-${a.mode!}`);
                        } catch (error) {
                            // A submit cut by a restart may or may not have been stored.
                            coverage.expected(error, expectedNow, "submit");
                            sent.push(`?${text}`);
                        }

                        return;
                    }

                    case "stop":
                        await app.commands.abort(id, owner(app)).catch((error: unknown) => {
                            coverage.expected(error, expectedNow, "stop");
                        });
                        stat("stop");

                        return;
                    case "sendHeld":
                        await app.commands.sendHeld(id, owner(app)).catch((error: unknown) => {
                            coverage.expected(error, expectedNow, "sendHeld");
                        });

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

            const results = await Promise.allSettled(round.map((a) => run(a as Action)));

            for (const r of results) {
                if (r.status === "rejected") {
                    coverage.expected(r.reason, expectedNow, "action");
                }
            }
        }

        // Quiet: every run ends, with nothing left in the queue.
        const started = Date.now();

        while (
            app.isBusy(id) ||
            ((await app.harness.snapshot(InboxDoc, id, context))?.items.length ?? 0) > 0
        ) {
            check(
                Date.now() - started < Number(process.env.STUCK_MS ?? 15_000),
                "stuck",
                `busy=${String(app.isBusy(id))} inbox=${textsOf((await app.harness.snapshot(InboxDoc, id, context))?.items)}`,
            );
            await sleep(20);
        }

        await sleep(50);
        check(!app.isBusy(id), "stuck-after-quiet", "busy again with nothing queued");

        const entries = await allRawEntries(app, id);
        const userText = entries
            .filter((e) => e.model?.some((m) => m.role === "user"))
            .map((e) => textsOf(e.model?.filter((m) => m.role === "user")));
        const held = ((await app.harness.snapshot(HeldDoc, id, context))?.items ?? []).map((item) =>
            textsOf(item),
        );

        for (const raw of sent) {
            const maybe = raw.startsWith("?");
            const text = maybe ? raw.slice(1) : raw;
            const delivered = userText.filter((t) => t.includes(text)).length;
            const heldCount = held.filter((t) => t.includes(text)).length;

            check(
                delivered <= 1,
                "delivered-twice",
                `${text} delivered ${String(delivered)} times`,
            );
            check(
                delivered + heldCount <= 1,
                "delivered-and-held",
                `${text} delivered ${String(delivered)} and held ${String(heldCount)}`,
            );

            if (!maybe) {
                check(
                    delivered + heldCount === 1,
                    "lost",
                    `${text} delivered ${String(delivered)}, held ${String(heldCount)}`,
                );
            }

            stat(delivered === 1 ? "delivered" : heldCount === 1 ? "held" : "neither");
        }
    } finally {
        await app.close().catch(() => {});
        rmSync(dataDir, { recursive: true, force: true });
    }
}
