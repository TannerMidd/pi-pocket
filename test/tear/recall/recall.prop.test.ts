import { rmSync } from "node:fs";
// Tear property-based model test of Total Recall's control index (scratch, not for a PR).
import { context, home, newSession, owner, root, say, work } from "../../helpers.ts";
import { appendTurns, allRawEntries, assistantTurn, userTurn } from "../../recall-helpers.ts";
import { join } from "node:path";
import { after } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";

import { FROM_PI_ENTRY } from "../../../src/server/entry-format.ts";
import {
    TRANSCRIPT_RECALL_FILE,
    TRANSCRIPT_RECALL_MODULE,
} from "../../../src/server/transcript-recall.ts";
import { Coverage, tearProperty, type ExpectedError, Failure, whole } from "../shared/harness.ts";
export const coverage = new Coverage("recall", [
    "read-replaced-original",
    "read-visible",
    "search-duplicate",
    "search-lossless",
    "search-order",
    "search-progress",
    "search-replaced-original",
    "search-visible",
    "search-withheld",
    "verify-visible",
]);
const stat = (name: string, n = 1): void => coverage.stat(name, n);
const check = (holds: boolean, name: string, detail: string): void =>
    coverage.check(holds, name, detail);

type App = Awaited<ReturnType<typeof import("../../../src/server/app.ts").PocketApp.open>>;

const PROVIDERS = ["faux", "faux-b"] as const;

function makeProviders() {
    const respond = () => fauxAssistantMessage([fauxText("ok")]);
    const a = fauxProvider({
        provider: "faux",
        api: "faux-a-api",
        tokensPerSecond: 1_000_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });
    const b = fauxProvider({
        provider: "faux-b",
        api: "faux-b-api",
        tokensPerSecond: 1_000_000,
        models: [{ id: "faux-b-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    a.setResponses(Array.from({ length: 200 }, () => respond));
    b.setResponses(Array.from({ length: 200 }, () => respond));

    return [a, b];
}

async function open(dataDir: string): Promise<App> {
    const { PocketApp } = await import("../../../src/server/app.ts");
    const [a, b] = makeProviders();

    return PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => {
            models.registerNativeProvider(a!.provider);
            models.registerNativeProvider(b!.provider);
        },
        home,
    });
}

const conv = gen.int({ min: 0, max: 2 });
const pick = gen.int({ min: 0, max: 30 });
const delay = gen.int({ min: 0, max: 4 });

const action = gen.oneOf(
    gen.record({
        t: gen.constant("append"),
        conv,
        n: gen.int({ min: 1, max: 3 }),
        provider: gen.constantFrom(...PROVIDERS),
        delay,
    }),
    gen.record({
        t: gen.constant("append"),
        conv,
        n: gen.int({ min: 1, max: 3 }),
        provider: gen.constantFrom(...PROVIDERS),
        delay,
    }),
    gen.record({ t: gen.constant("omit"), conv, pick, delay }),
    gen.record({ t: gen.constant("replace"), conv, pick, delay }),
    gen.record({ t: gen.constant("reset"), conv, delay }),
    gen.record({ t: gen.constant("fork"), conv, pick, delay }),
    gen.record({
        t: gen.constant("switch"),
        conv,
        provider: gen.constantFrom(...PROVIDERS),
        delay,
    }),
    gen.record({ t: gen.constant("recall"), on: gen.bool(), delay }),
    gen.record({ t: gen.constant("cross"), on: gen.bool(), delay }),
    gen.record({ t: gen.constant("restart"), delay }),
    gen.record({ t: gen.constant("search"), conv, limit: gen.int({ min: 1, max: 3 }), delay }),
    gen.record({ t: gen.constant("search"), conv, limit: gen.int({ min: 1, max: 3 }), delay }),
    gen.record({
        t: gen.constant("read"),
        conv,
        pick,
        before: gen.int({ min: 0, max: 2 }),
        after: gen.int({ min: 0, max: 2 }),
        delay,
    }),
    gen.record({ t: gen.constant("verify"), conv, delay }),
);

type Action = {
    t: string;
    conv?: number;
    n?: number;
    provider?: string;
    pick?: number;
    on?: boolean;
    limit?: number;
    before?: number;
    after?: number;
    delay: number;
};

const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 2) }),
    { minLength: 1, maxLength: 14 },
);

let counter = 0;
let calls = 0;
const openApps: App[] = [];

after(async () => {
    for (const app of openApps) {
        await app.close().catch(() => {});
    }
});

/** What storage says a conversation must never return, at one moment. */
type Truth = {
    lineage: Set<number>;
    omitted: Set<number>;
    resetId: number;
    replacedTokens: Set<string>;
    otherIds: Set<number>;
    /** Entry id -> effective text, for entries that a "common" search must find. */
    searchable: Map<number, { text: string; provider?: string; role: string }>;
};

function textOf(messages: readonly { role: string; content: unknown }[] | undefined): string {
    if (messages === undefined) {
        return "";
    }

    return messages
        .map((m) =>
            typeof m.content === "string"
                ? m.content
                : (m.content as { type: string; text?: string }[])
                      .flatMap((b) => (b.type === "text" ? [b.text ?? ""] : []))
                      .join("\n"),
        )
        .join("\n");
}

async function truthOf(app: App, id: ConversationId, allIds: Set<number>): Promise<Truth> {
    const raw = await allRawEntries(app, id);
    const lineage = new Set(raw.map((e) => Number(e.id)));
    const lastEdit = new Map<
        number,
        { action: string; messages?: { role: string; content: unknown }[] }
    >();
    let resetId = 0;

    for (const entry of raw) {
        if (entry.kind === "pi.reset") {
            resetId = Number(entry.id);
        }

        if (entry.kind !== "pi.system" && entry.edits !== undefined) {
            for (const edit of entry.edits) {
                lastEdit.set(Number(edit.target), edit as never);
            }
        }
    }

    const omitted = new Set<number>();
    const replacedTokens = new Set<string>();
    const searchable = new Map<number, { text: string; provider?: string; role: string }>();

    for (const entry of raw) {
        const eid = Number(entry.id);
        const edit = lastEdit.get(eid);
        const original = textOf(entry.model as never);

        if (edit?.action === "omit") {
            omitted.add(eid);
            continue;
        }

        if (edit?.action === "replace") {
            for (const token of original.match(/TOK\d+X/g) ?? []) {
                replacedTokens.add(token);
            }
        }

        const effective = edit?.action === "replace" ? textOf(edit.messages) : original;

        if (
            eid > resetId &&
            (entry.kind === "pi.user" || entry.kind === "pi.assistant") &&
            effective.includes("common")
        ) {
            const model = (edit?.action === "replace" ? edit.messages : entry.model) as {
                role: string;
                provider?: string;
            }[];
            const assistant = model.find((m) => m.role === "assistant");

            searchable.set(eid, {
                text: effective,
                role: model[0]!.role,
                ...(assistant?.provider === undefined ? {} : { provider: assistant.provider }),
            });
        }
    }

    const otherIds = new Set([...allIds].filter((x) => !lineage.has(x)));

    return { lineage, omitted, resetId, replacedTokens, otherIds, searchable };
}

function forbidden(truth: Truth, entryId: number): string | undefined {
    if (truth.otherIds.has(entryId)) {
        return "outside-lineage";
    }

    if (truth.omitted.has(entryId)) {
        return "omitted";
    }

    if (entryId <= truth.resetId) {
        return "pre-reset";
    }

    return undefined;
}

/** Errors the controls give by design for these plans, each in full. */
const EXPECTED: readonly ExpectedError[] = [
    { name: "entry-not-found", message: "Entry not found." },
    { name: "recall-off", message: "Total Recall is turned off." },
    { name: "recall-in-pip", message: "Total Recall is not available in PiP." },
    {
        name: "recall-unauthorized",
        message: "Total Recall requires an authorized steering user in this session.",
    },
    {
        name: "turn-budget",
        message: whole(
            /^Per-turn Total Recall (character budget|call limit) \(\d+\) reached\. Continue with what you already recalled or verify live state directly\.$/,
        ),
    },
    { name: "no-message", status: 404, message: "No such message" },
    { name: "fork-not-reply", status: 400, message: "Fork from one of Pi's finished replies." },
    // A change of a setting while Total Recall is off: the module is not loaded, and the model keeps its old state.
    { name: "no-settings", status: 404, message: "That module has no settings here." },
];

tearProperty(
    "Total Recall control index never leaks and pages losslessly",
    coverage,
    rounds,
    async (plan) => {
        const dataDir = join(root, `recall-${String(counter++)}`);
        let app = await open(dataDir);

        await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
        const main = await newSession(app, work);

        await say(app, main, "BOOT");
        const convs: ConversationId[] = [main];
        const allIds = new Set<number>();
        const ours = new Map<ConversationId, number[]>();
        let token = 0;
        let recallOn = true;
        let crossOn = true;
        const currentProvider = new Map<ConversationId, string>([[main, "faux"]]);
        const edited = new Set<number>();

        const record = async () => {
            for (const c of convs) {
                for (const e of await allRawEntries(app, c)) {
                    allIds.add(Number(e.id));
                }
            }
        };

        try {
            for (const [roundIndex, round] of plan.entries()) {
                await record();
                const truths = new Map<ConversationId, Truth>();

                for (const c of convs) {
                    truths.set(c, await truthOf(app, c, allIds));
                }

                const solo = round.length === 1;
                const mutating = round.some(
                    (a) => a.t !== "search" && a.t !== "read" && a.t !== "verify",
                );
                const providerStable = !round.some(
                    (a) =>
                        a.t === "switch" ||
                        a.t === "cross" ||
                        a.t === "restart" ||
                        a.t === "recall",
                );
                const crossAtStart = crossOn;
                const recallAtStart = recallOn;

                if (round.some((a) => a.t === "restart")) {
                    round.splice(0, round.length, { t: "restart", delay: 0 });
                }

                const run = async (a: Action) => {
                    for (let i = 0; i < a.delay; i++) {
                        await new Promise((r) => setImmediate(r));
                    }

                    const c = convs[(a.conv ?? 0) % convs.length]!;
                    const mine = ours.get(c) ?? [];

                    switch (a.t) {
                        case "append": {
                            const drafts = [];

                            for (let i = 0; i < (a.n ?? 1); i++) {
                                const tok = `TOK${String(token++)}X`;

                                drafts.push(
                                    i % 2 === 0
                                        ? userTurn(`common ${tok}`)
                                        : assistantTurn(`common ${tok}`, { provider: a.provider! }),
                                );
                            }

                            const ids = await appendTurns(app, c, drafts);

                            ours.set(c, [...mine, ...ids]);

                            return;
                        }

                        case "omit":

                        case "replace": {
                            const candidates = (await allRawEntries(app, c))
                                .filter(
                                    (e) =>
                                        (e.kind === "pi.user" || e.kind === "pi.assistant") &&
                                        !edited.has(Number(e.id)),
                                )
                                .map((e) => e.id);

                            if (candidates.length === 0) {
                                return;
                            }

                            const target = candidates[a.pick! % candidates.length]!;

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
                                                              {
                                                                  type: "text",
                                                                  text: `common REPL${String(token++)}Y`,
                                                              },
                                                          ],
                                                          timestamp: Date.now(),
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

                        case "fork": {
                            const candidates = (await allRawEntries(app, c)).filter(
                                (e) =>
                                    e.kind === "pi.assistant" &&
                                    (e.model?.[0] as { stopReason?: string })?.stopReason ===
                                        "stop",
                            );

                            if (candidates.length === 0 || convs.length >= 3) {
                                return;
                            }

                            const at = candidates[a.pick! % candidates.length]!;
                            const { id } = await app.commands.fork(c, owner(app), {
                                entryId: at.id,
                            });

                            convs.push(id);
                            currentProvider.set(id, currentProvider.get(c) ?? "faux");

                            return;
                        }

                        case "switch":
                            await app.commands.configure(c, owner(app), {
                                model:
                                    a.provider === "faux"
                                        ? { provider: "faux", modelId: "faux-1" }
                                        : { provider: "faux-b", modelId: "faux-b-1" },
                            });
                            currentProvider.set(c, a.provider!);

                            return;
                        case "recall":
                            await app.setExtensionEnabled(
                                owner(app),
                                TRANSCRIPT_RECALL_FILE,
                                a.on!,
                            );
                            recallOn = a.on!;

                            return;
                        case "cross":
                            app.setExtensionSettings(owner(app), TRANSCRIPT_RECALL_MODULE, {
                                crossProviderRecall: a.on!,
                            });
                            crossOn = a.on!;

                            return;
                        case "restart":
                            await app.close();
                            app = await open(dataDir);
                            openApps.push(app);

                            return;

                        case "search": {
                            const truth = truths.get(c);

                            if (truth === undefined) {
                                return;
                            }

                            const providerBefore = (await app.agentState(c))?.model?.provider;
                            const seen = new Set<number>();
                            let before: number | undefined;
                            let snapshot: number | undefined;
                            let complete = true;

                            for (let page = 0; page < 40; page++) {
                                const result = await app.transcriptRecall.search(
                                    c,
                                    {
                                        query: "common",
                                        limit: a.limit!,
                                        ...(before === undefined ? {} : { beforeEntryId: before }),
                                        ...(snapshot === undefined
                                            ? {}
                                            : { snapshotEntryId: snapshot }),
                                    },
                                    {
                                        turnKey: `k${String(counter)}-${String(roundIndex)}-${String(page)}-${String(calls++)}`,
                                    },
                                );
                                const d = result.details;

                                if (d.indexingInProgress === true || d.limitExceeded === true) {
                                    complete = false;
                                    break;
                                }

                                for (const hit of d.hits) {
                                    const why = forbidden(truth, hit.entryId);

                                    check(
                                        why === undefined,
                                        "search-visible",
                                        `conv ${String(c)} returned e#${String(hit.entryId)} (${why}) page ${String(page)}; truth reset=${String(truth.resetId)} omitted=${[...truth.omitted].join(",")}`,
                                    );
                                    check(
                                        !seen.has(hit.entryId),
                                        "search-duplicate",
                                        `e#${String(hit.entryId)} twice across pages`,
                                    );
                                    check(
                                        before === undefined || hit.entryId < before,
                                        "search-order",
                                        `e#${String(hit.entryId)} not below before=${String(before)}`,
                                    );
                                    seen.add(hit.entryId);

                                    for (const tok of truth.replacedTokens) {
                                        check(
                                            !hit.snippet.includes(tok),
                                            "search-replaced-original",
                                            `${tok} in e#${String(hit.entryId)}`,
                                        );
                                    }

                                    if (!crossAtStart && !crossOn && providerStable) {
                                        const info = truth.searchable.get(hit.entryId);
                                        const providerNow = (await app.agentState(c))?.model
                                            ?.provider;

                                        if (
                                            providerNow === providerBefore &&
                                            !hit.snippet.includes("REPL")
                                        ) {
                                            check(
                                                info?.provider === undefined ||
                                                    info.provider === providerNow,
                                                "search-withheld",
                                                `e#${String(hit.entryId)} provider ${String(info?.provider)} current ${String(providerNow)} snippet ${hit.snippet}`,
                                            );
                                        }
                                    }
                                }

                                stat(d.hits.length > 0 ? "search-page-hits" : "search-page-empty");
                                snapshot = d.snapshotEntryId;

                                if (d.nextBeforeEntryId === undefined) {
                                    break;
                                }

                                check(
                                    before === undefined || d.nextBeforeEntryId < before,
                                    "search-progress",
                                    `next ${String(d.nextBeforeEntryId)} >= before ${String(before)}`,
                                );
                                before = d.nextBeforeEntryId;
                            }

                            if (complete && solo && !mutating && recallAtStart && crossOn) {
                                const want = [...truth.searchable.keys()].filter(
                                    (x) =>
                                        forbidden(truth, x) === undefined &&
                                        x <= (snapshot ?? Infinity),
                                );
                                const missing = want.filter((x) => !seen.has(x));

                                stat(want.length > 0 ? "lossless-nonempty" : "lossless-empty");
                                check(
                                    missing.length === 0,
                                    "search-lossless",
                                    `conv ${String(c)} missing ${missing.join(",")} of ${want.join(",")} seen ${[...seen].join(",")}`,
                                );
                            }

                            return;
                        }

                        case "read": {
                            const truth = truths.get(c);

                            if (truth === undefined) {
                                return;
                            }

                            const pool = [...allIds].sort((x, y) => x - y);
                            const target = pool[a.pick! % Math.max(1, pool.length)] ?? 1;
                            const result = await app.transcriptRecall.read(
                                c,
                                { entryId: target, before: a.before!, after: a.after! },
                                { turnKey: `r${String(calls++)}` },
                            );

                            if (
                                result.details.incomplete === true ||
                                result.details.limitExceeded === true
                            ) {
                                return;
                            }

                            stat(result.details.entries.length > 0 ? "read-hit" : "read-withheld");

                            for (const entry of result.details.entries) {
                                const why = forbidden(truth, entry.entryId);

                                check(
                                    why === undefined,
                                    "read-visible",
                                    `conv ${String(c)} read e#${String(target)} returned e#${String(entry.entryId)} (${why})`,
                                );
                            }

                            for (const tok of truth.replacedTokens) {
                                check(
                                    !result.text.includes(tok),
                                    "read-replaced-original",
                                    `${tok} in read of e#${String(target)}`,
                                );
                            }

                            return;
                        }

                        case "verify": {
                            const truth = truths.get(c);

                            if (truth === undefined) {
                                return;
                            }

                            const verified = await app.transcriptRecall.verifyCompactionSources(c, [
                                ...allIds,
                            ]);

                            if (verified.incomplete === true) {
                                return;
                            }

                            stat(`verify-valid-${String(Math.min(verified.valid.size, 3))}`);

                            for (const entryId of verified.valid.keys()) {
                                const why = forbidden(truth, entryId);

                                check(
                                    why === undefined,
                                    "verify-visible",
                                    `conv ${String(c)} certified e#${String(entryId)} (${why})`,
                                );
                            }

                            return;
                        }
                    }
                };

                const results = await Promise.allSettled(round.map((a) => run(a as Action)));

                for (const r of results) {
                    if (r.status === "rejected") {
                        if (r.reason instanceof Failure) {
                            throw r.reason;
                        }

                        coverage.expected(r.reason, EXPECTED, "action");
                    }
                }
            }
        } finally {
            await app.close().catch(() => {});
            rmSync(dataDir, { recursive: true, force: true });
        }
    },
);
