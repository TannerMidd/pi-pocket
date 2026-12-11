import { rmSync } from "node:fs";
// Tear property-based model test of compaction citations (scratch, not for a PR).
import { context, home, newSession, owner, root, say, work } from "../../helpers.ts";
import {
    appendTurns,
    allRawEntries,
    assistantTurn,
    isCompactionPrompt,
    compactionUserPrompt,
    userTurn,
} from "../../recall-helpers.ts";
import { join } from "node:path";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, EntryRecord, TaskId } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";

import { FROM_PI_ENTRY } from "../../../src/server/entry-format.ts";
import {
    TRANSCRIPT_RECALL_FILE,
    TRANSCRIPT_RECALL_MODULE,
} from "../../../src/server/transcript-recall.ts";
import { extractInlineSourceRefs } from "../../../src/server/compaction-evidence.ts";
import { Coverage, type ExpectedError, tearProperty } from "../shared/harness.ts";
export const coverage = new Coverage("compaction", [
    "cite-foreign",
    "cite-kept-tail",
    "cite-omitted",
    "cite-pre-reset",
    "cite-uncitable",
    "cited-while-off",
]);
const stat = (name: string, n = 1): void => coverage.stat(name, n);
const check = (holds: boolean, name: string, detail: string): void =>
    coverage.check(holds, name, detail);

type App = Awaited<ReturnType<typeof import("../../../src/server/app.ts").PocketApp.open>>;

const modelDelays: number[] = [];
let maxKnownId = 0;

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

    const route = async (req: TranscriptContext) => {
        if (isCompactionPrompt(req)) {
            await yields(modelDelays.shift() ?? 0);
            const prompt = compactionUserPrompt(req);

            // The worst-case summarizer: it cites every ID it can see, also with citations off.
            const ids = new Set<number>([...prompt.matchAll(/e#(\d+)/g)].map((m) => Number(m[1])));

            for (let i = 1; i <= maxKnownId + 2; i++) {
                ids.add(i);
            }

            const lines = [
                "## Goal",
                ...[...ids]
                    .sort((a, b) => a - b)
                    .map((x) => `- point ${String(x)} [src: e#${String(x)}]`),
            ];

            return fauxAssistantMessage([fauxText(lines.join("\n"))]);
        }

        return fauxAssistantMessage([fauxText("ok")]);
    };

    faux.setResponses(Array.from({ length: 400 }, () => route));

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

    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 20 } });

    return app;
}

const conv = gen.int({ min: 0, max: 1 });
const pick = gen.int({ min: 0, max: 40 });
const delay = gen.int({ min: 0, max: 30 });

const action = gen.oneOf(
    gen.record({ t: gen.constant("append"), conv, n: gen.int({ min: 2, max: 6 }), delay }),
    gen.record({ t: gen.constant("append"), conv, n: gen.int({ min: 2, max: 6 }), delay }),
    gen.record({ t: gen.constant("compact"), conv, model: delay, delay }),
    gen.record({ t: gen.constant("compact"), conv, model: delay, delay }),
    gen.record({ t: gen.constant("omit"), conv, pick, delay }),
    gen.record({ t: gen.constant("omit"), conv, pick, delay }),
    gen.record({ t: gen.constant("replace"), conv, pick, delay }),
    gen.record({ t: gen.constant("reset"), conv, delay }),
    gen.record({ t: gen.constant("citations"), on: gen.bool(), delay }),
    gen.record({ t: gen.constant("restart"), delay }),
);

type Action = {
    t: string;
    conv?: number;
    n?: number;
    pick?: number;
    on?: boolean;
    model?: number;
    delay: number;
};

const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 3) }),
    { minLength: 1, maxLength: 10 },
);

let counter = 0;

/** Errors the actions give by design for these plans, each in full. */
const EXPECTED: readonly ExpectedError[] = [];

const CITABLE = new Set(["pi.user", "pi.assistant", "pi.tool-result"]);

function textOf(entry: EntryRecord): string {
    return (entry.model ?? [])
        .map((m) =>
            typeof m.content === "string"
                ? m.content
                : (m.content as { type: string; text?: string }[])
                      .flatMap((b) => (b.type === "text" ? [b.text ?? ""] : []))
                      .join("\n"),
        )
        .join("\n");
}

async function checkConversation(
    app: App,
    id: ConversationId,
    offAll: Set<number>,
): Promise<number> {
    const raw = await allRawEntries(app, id);
    const byId = new Map(raw.map((e) => [Number(e.id), e]));
    let compactions = 0;

    for (const c of raw) {
        if (c.kind !== "pi.compaction") {
            continue;
        }

        compactions++;
        const cid = Number(c.id);
        const refs = extractInlineSourceRefs(textOf(c));

        stat(refs.length > 0 ? "compaction-with-refs" : "compaction-no-refs");
        let resetBefore = 0;
        const omittedBefore = new Set<number>();

        for (const e of raw) {
            if (Number(e.id) >= cid) {
                break;
            }

            if (e.kind === "pi.reset") {
                resetBefore = Number(e.id);
            }

            if (e.kind !== "pi.system" && e.edits !== undefined) {
                for (const edit of e.edits) {
                    if (edit.action === "omit") {
                        omittedBefore.add(Number(edit.target));
                    } else {
                        omittedBefore.delete(Number(edit.target));
                    }
                }
            }
        }

        if (offAll.has(cid)) {
            check(
                refs.length === 0,
                "cited-while-off",
                `c#${String(cid)} cites ${refs.join(",")} though citations were off all along`,
            );
        }

        for (const x of refs) {
            const target = byId.get(x);

            check(
                target !== undefined,
                "cite-foreign",
                `c#${String(cid)} in conv ${String(id)} cites e#${String(x)} outside its lineage`,
            );
            check(
                CITABLE.has(target!.kind),
                "cite-uncitable",
                `c#${String(cid)} cites e#${String(x)} of kind ${target!.kind}`,
            );
            check(
                !omittedBefore.has(x),
                "cite-omitted",
                `c#${String(cid)} cites e#${String(x)}, omitted before it was stored`,
            );
            check(
                x > resetBefore,
                "cite-pre-reset",
                `c#${String(cid)} cites e#${String(x)} at or before reset e#${String(resetBefore)}`,
            );
            check(
                c.head === undefined || x < Number(c.head),
                "cite-kept-tail",
                `c#${String(cid)} cites e#${String(x)} at or after its firstKept e#${String(c.head)}`,
            );
        }
    }

    return compactions;
}

tearProperty(
    "compaction citations stay verified under concurrent edits, resets, toggles, and restarts",
    coverage,
    rounds,
    async (plan) => {
        const dataDir = join(root, `compact-${String(counter++)}`);
        let app = await open(dataDir);

        await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
        const main = await newSession(app, work);
        const sibling = await newSession(app, work);

        await say(app, main, "BOOT main");
        await say(app, sibling, "BOOT sibling");
        const convs = [main, sibling];
        const tasks: { conv: ConversationId; task: TaskId<unknown> }[] = [];
        let citationsOn = true;
        const edited = new Set<number>();
        let token = 0;

        const refreshMax = async () => {
            for (const c of convs) {
                for (const e of await allRawEntries(app, c)) {
                    maxKnownId = Math.max(maxKnownId, Number(e.id));
                }
            }
        };

        const settle = async () => {
            for (let i = 0; i < 400; i++) {
                let busy = false;

                for (const t of tasks) {
                    const record = await app.harness.getTask(t.task as never, context);

                    if (record !== undefined && record.state.status !== "terminal") {
                        busy = true;
                    }
                }

                const live = await Promise.all(
                    convs.map(
                        async (c) => (await app.agentState(c)) as unknown as { busy?: boolean },
                    ),
                );

                if (!busy) {
                    await new Promise((r) => setTimeout(r, 30));

                    return live;
                }

                await new Promise((r) => setTimeout(r, 15));
            }

            throw new Error("compaction never settled");
        };

        try {
            for (const round of plan) {
                await refreshMax();

                if (round.some((a) => a.t === "restart")) {
                    round.push(
                        ...round
                            .splice(0)
                            .filter((a) => a.t === "restart")
                            .slice(0, 1),
                    );
                }

                const offAtStart = !citationsOn;
                const toggles = round.some((a) => a.t === "citations");
                const before = new Set<number>();

                for (const c of convs) {
                    for (const e of await allRawEntries(app, c)) {
                        if (e.kind === "pi.compaction") {
                            before.add(Number(e.id));
                        }
                    }
                }

                const run = async (a: Action) => {
                    await yields(a.delay);
                    const c = convs[(a.conv ?? 0) % convs.length]!;

                    switch (a.t) {
                        case "append": {
                            const drafts = [];

                            for (let i = 0; i < a.n!; i++) {
                                const tok = `TOK${String(token++)}X ${"pad ".repeat(20)}`;

                                drafts.push(i % 2 === 0 ? userTurn(tok) : assistantTurn(tok));
                            }

                            await appendTurns(app, c, drafts);

                            return;
                        }

                        case "compact": {
                            modelDelays.push(a.model!);
                            const task = await (
                                await app.conversation(c)
                            ).compact(undefined, context);

                            tasks.push({ conv: c, task: task as never });

                            return;
                        }

                        case "omit":

                        case "replace": {
                            const candidates = (await allRawEntries(app, c)).filter(
                                (e) => CITABLE.has(e.kind) && !edited.has(Number(e.id)),
                            );

                            if (candidates.length === 0) {
                                return;
                            }

                            const target = candidates[a.pick! % candidates.length]!.id;

                            edited.add(Number(target));
                            await app.harness.commit(async (tx) => {
                                await tx.appendEntry(c, {
                                    kind: FROM_PI_ENTRY,
                                    data: {},
                                    edits: [
                                        a.t === "omit"
                                            ? { target, action: "omit" }
                                            : {
                                                  target,
                                                  action: "replace",
                                                  messages: [
                                                      {
                                                          role: "user",
                                                          content: [
                                                              { type: "text", text: "replaced" },
                                                          ],
                                                          timestamp: 1,
                                                      },
                                                  ],
                                              },
                                    ],
                                } as never);
                            }, context);

                            return;
                        }

                        case "reset":
                            await app.commands.reset(c, owner(app), undefined);

                            return;
                        case "citations":
                            app.setExtensionSettings(owner(app), TRANSCRIPT_RECALL_MODULE, {
                                compactionCitations: a.on!,
                            });
                            citationsOn = a.on!;

                            return;
                        case "restart":
                            await app.close();
                            app = await open(dataDir);

                            return;
                    }
                };

                const results = await Promise.allSettled(round.map((a) => run(a as Action)));

                for (const r of results) {
                    if (r.status === "rejected") {
                        coverage.expected(r.reason, EXPECTED, "action");
                    }
                }

                await settle();
                const offAll = new Set<number>();

                if (offAtStart && !toggles) {
                    for (const c of convs) {
                        for (const e of await allRawEntries(app, c)) {
                            if (e.kind === "pi.compaction" && !before.has(Number(e.id))) {
                                offAll.add(Number(e.id));
                            }
                        }
                    }
                }

                let total = 0;

                for (const c of convs) {
                    total += await checkConversation(app, c, offAll);
                }

                stat(`compactions-${String(Math.min(total, 4))}`);
            }
        } finally {
            await app.close().catch(() => {});
            rmSync(dataDir, { recursive: true, force: true });
        }
    },
);
