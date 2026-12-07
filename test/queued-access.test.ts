import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, InboxDoc, type Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import { Commands } from "../src/server/commands.ts";
import { HeldDoc, type HeldMessage, InterruptsDoc } from "../src/server/docs.ts";
import { HttpError } from "../src/server/errors.ts";
import { interruptTask, resendTask } from "../src/server/resend.ts";
import { TurnNotes } from "../src/server/turn-notes.ts";
import { uploadInput } from "../src/server/upload-references.ts";

const id = 1 as unknown as ConversationId;
const requester = {
    id: "current",
    role: "guest",
    name: "Pat",
    tokenHash: "",
    createdAt: 0,
} as const;
const canSteer = (target: ConversationId, by: string | undefined) =>
    target === id && by === requester.id;
const steeringUser = (target: ConversationId, by: string | undefined) =>
    canSteer(target, by) ? requester : undefined;

const noop = () => {};

const held = (requestId: string) => ({
    requestId,
    key: requestId,
    content: requestId,
    mode: "followUp" as const,
});
const ids = ["u:current:1", "u:old:2", "p:current:3", "p:old:4", "legacy-unattributed"];

test("queue cleanup settles only unauthorized inputs and preserves authorized messages and queue writes", async () => {
    const heldDoc = { items: ids.map(held) };
    const inbox = {
        items: [
            ...ids.map((_, index) => ({ id: index, mode: "followUp" })),
            { id: 6, mode: "write" },
        ],
    };
    const settled: number[] = [];
    const tx = {
        doc: (token: unknown) =>
            token === InboxDoc ? inbox : token === HeldDoc ? heldDoc : assert.fail(),
        submission: (index: number) => ({ requestId: ids[index] }),
        settleSubmission: (index: number, reason: object) => {
            assert.deepEqual(reason, { status: "unanswered", reason: "aborted" });
            settled.push(index);
        },
    };
    const commands = new Commands({
        steeringUser,
        canRunAsRequester: (target: ConversationId, by: string | undefined) =>
            steeringUser(target, by) !== undefined,
        harness: { snapshot: tx.doc, commit: (fn: (t: typeof tx) => unknown) => fn(tx) },
    } as unknown as PocketApp);

    await commands.pruneQueued([id], requester.id);
    assert.deepEqual(settled, []);
    await commands.pruneQueued([id], "old");
    assert.deepEqual(settled, [1, 3]);
    assert.deepEqual(
        heldDoc.items.map((item) => item.requestId),
        [ids[0], ids[2], ids[4]],
    );
    await commands.pruneQueued([id]);
    await commands.pruneQueued([id]);
    assert.deepEqual(settled, [1, 3, 4]);
    assert.deepEqual(
        inbox.items.map((item) => item.id),
        [0, 2, 6],
    );
    assert.deepEqual(
        heldDoc.items.map((item) => item.requestId),
        [ids[0], ids[2]],
    );
});

test("startup does not create queue documents for an empty session", async () => {
    const commands = new Commands({
        steeringUser,
        canRunAsRequester: (target: ConversationId, by: string | undefined) =>
            steeringUser(target, by) !== undefined,
        harness: { snapshot: () => undefined, commit: () => assert.fail("no document needed") },
    } as unknown as PocketApp);

    await commands.pruneQueued([id]);
});

test("sending held messages checks the original requester separately from the driver", async () => {
    const doc = { items: ids.map(held) };
    const tx = { doc: () => doc };
    const sent: string[] = [];
    const commands = new Commands({
        steeringUser,
        canRunAsRequester: (target: ConversationId, by: string | undefined) =>
            steeringUser(target, by) !== undefined,
        requireSee: noop,
        requireSteer: noop,
        requireSteerIn: noop,
        requireDriver: noop,
        pip: { ownerOf: () => undefined },
        spend: { check: noop },
        collab: { activity: noop },
        conversation: () => ({
            admit: (_tx: unknown, draft: { requestId: string }) => sent.push(draft.requestId),
        }),
        harness: {
            snapshot: () => structuredClone(doc),
            commit: (fn: (t: typeof tx) => unknown) => fn(tx),
        },
    } as unknown as PocketApp);

    assert.equal(await commands.sendHeld(id, requester), 2);
    assert.deepEqual(sent, [ids[0], ids[2]]);
    assert.deepEqual(doc.items, []);
});

test("an interrupt rechecks its sender before stopping and checks each restored input at admission", async () => {
    const sent: string[] = [];
    const interrupts = { pending: { [ids[1]!]: 10 } };
    const tx = { submissionByRequest: () => undefined, doc: () => interrupts };
    const runtime = {
        conversationId: id,
        report: (error: unknown) => assert.fail(String(error)),
        commit: (fn: (t: typeof tx) => unknown) => fn(tx),
        conversation: () => ({
            admit: (_tx: unknown, draft: { requestId: string }) => sent.push(draft.requestId),
        }),
    };
    const input = { content: "interrupt", requestId: ids[1], run: 10, others: ids.map(held) };

    await interruptTask(
        () => assert.fail("no stop"),
        canSteer,
        async () => assert.fail("unexpected image check"),
    ).definition.phases.send({ input } as never, runtime as never, BACKGROUND_CONTEXT);
    assert.deepEqual(sent, [ids[0], ids[2]]);
    assert.deepEqual(interrupts.pending, {});

    // The run can finish stopping after the person's access changes.
    let stopping = true;

    await interruptTask(
        async () => {
            stopping = false;
        },
        (target, person) => (person === "old" ? stopping : canSteer(target, person)),
        async () => assert.fail("unexpected image check"),
    ).definition.phases.send({ input } as never, runtime as never, BACKGROUND_CONTEXT);
    assert.deepEqual(sent.splice(0), [ids[0], ids[2], ids[0], ids[2]]);

    for (const by of ["old", "current"]) {
        await resendTask(canSteer, async () => new Set()).definition.phases.send(
            { input: { text: "fork", by } } as never,
            runtime as never,
            BACKGROUND_CONTEXT,
        );
    }

    assert.deepEqual(sent, ["u:current:resend"]);
});

for (const switchToText of [true, false]) {
    for (const mainKind of ["text", "promoted", "direct"] as const) {
        for (const knownQueued of [false, true]) {
            test(`interrupt checks ${mainKind} main and ${knownQueued ? "known" : "new"} queued images with a ${switchToText ? "text-only" : "vision"} model`, async () => {
                const cwd = "ssh://fixture/project";
                const main = "u:current:interrupt";
                const queued = "u:current:image";
                const plain = "u:current:text";
                const image = {
                    content: [{ type: "image" as const, mimeType: "image/png", data: "AA==" }],
                    ...uploadInput(["1/photo.png"], { modelOnly: true }),
                };
                const input = {
                    ...(mainKind === "text" ? { content: "interrupt" } : image),
                    ...(mainKind === "promoted" ? { queuedMode: "steer" as const } : {}),
                    requestId: main,
                    run: 10,
                    expectedCwd: cwd,
                    others: [{ ...held(queued), ...image }, held(plain)],
                };
                const interrupts = { pending: { [main]: input.run } };
                const heldDoc: { items: HeldMessage[] } = { items: [] };
                const known = new Set(knownQueued ? [queued] : []);
                const checks: { tx: Tx; cwd?: string }[] = [];
                const admitted: { tx: Tx; requestId: string }[] = [];
                const reports: string[] = [];
                let lastTransition: unknown;
                let active: Tx | undefined;
                let stopped = false;
                let acceptsImages = true;
                const runtime = {
                    conversationId: id,
                    now: () => 1234,
                    report: (error: Error) => reports.push(error.message),
                    commit: async (fn: (tx: Tx) => unknown) => {
                        active = {
                            submissionByRequest: (_id: ConversationId, request: string) =>
                                known.has(request) ? { id: 99 } : undefined,
                            doc: (token: unknown) =>
                                token === InterruptsDoc
                                    ? interrupts
                                    : token === HeldDoc
                                      ? heldDoc
                                      : assert.fail("unexpected document"),
                        } as unknown as Tx;
                        const before = structuredClone(heldDoc.items);

                        try {
                            lastTransition = await fn(active);

                            if (
                                (lastTransition as { status?: string } | undefined)?.status !==
                                "terminal"
                            ) {
                                assert.deepEqual(
                                    heldDoc.items,
                                    before,
                                    "hold only in the terminal commit",
                                );
                            }

                            return lastTransition;
                        } finally {
                            active = undefined;
                        }
                    },
                    conversation: () => ({
                        admit: (tx: Tx, draft: { requestId: string }) => {
                            assert.equal(tx, active);

                            if (known.has(draft.requestId)) {
                                return;
                            }

                            known.add(draft.requestId);
                            admitted.push({ tx, requestId: draft.requestId });
                        },
                    }),
                };
                const task = interruptTask(
                    async () => {
                        assert.equal(stopped, false, "a retry cannot stop a newer run");
                        stopped = true;
                        acceptsImages = !switchToText;
                    },
                    canSteer,
                    async (tx, target, expectedCwd) => {
                        assert.ok(stopped);
                        assert.equal(target, id);
                        assert.equal(tx, active);
                        checks.push({ tx, cwd: expectedCwd });

                        if (!acceptsImages) {
                            throw new HttpError(409, "text-only model");
                        }
                    },
                );
                const checkCount = Number(mainKind !== "text") + Number(!knownQueued);
                const expectedHeld = switchToText
                    ? [
                          ...(mainKind === "promoted"
                              ? [
                                    {
                                        ...image,
                                        requestId: main,
                                        mode: "steer",
                                        key: main,
                                        by: requester.id,
                                        heldAt: 1234,
                                    },
                                ]
                              : []),
                          ...(!knownQueued
                              ? [
                                    {
                                        ...input.others[0],
                                        key: queued,
                                        by: requester.id,
                                        heldAt: 1234,
                                    },
                                ]
                              : []),
                      ]
                    : [];

                await task.definition.phases.send(
                    { input } as never,
                    runtime as never,
                    BACKGROUND_CONTEXT,
                );
                assert.deepEqual(
                    checks.map((check) => check.cwd),
                    Array(checkCount).fill(cwd),
                );
                assert.deepEqual(lastTransition, {
                    status: "terminal",
                    outcome:
                        switchToText && mainKind !== "text"
                            ? { status: "failed", error: { message: "text-only model" } }
                            : { status: "completed", result: null },
                });
                assert.deepEqual(
                    admitted.map((item) => item.requestId),
                    [
                        ...(!switchToText || mainKind === "text" ? [main] : []),
                        ...(!switchToText && !knownQueued ? [queued] : []),
                        plain,
                    ],
                );
                assert.deepEqual(interrupts.pending, {});
                assert.deepEqual(heldDoc.items, expectedHeld);
                assert.equal(reports.length, switchToText ? checkCount : 0);

                for (const report of reports) {
                    assert.match(report, /text-only model/);
                }

                if (checks.length === 2) {
                    assert.notEqual(checks[0]!.tx, checks[1]!.tx);
                }

                if (!switchToText) {
                    for (const check of checks) {
                        assert.ok(admitted.some((item) => item.tx === check.tx));
                    }
                }

                if (mainKind === "text") {
                    const delivered = admitted.length;

                    await task.definition.phases.send(
                        { input } as never,
                        runtime as never,
                        BACKGROUND_CONTEXT,
                    );
                    assert.equal(admitted.length, delivered);
                    assert.deepEqual(heldDoc.items, expectedHeld, "no duplicate hold after replay");
                    assert.equal(reports.length, switchToText ? checkCount * 2 : 0);

                    for (const report of reports) {
                        assert.match(report, /text-only model/);
                    }
                }
            });
        }
    }
}

test("turn notes cannot admit a message after its requester loses access during annotation", async () => {
    let allowed = true;
    const tx = { submissionByRequest: () => undefined, doc: () => ({ items: [] }) };
    const notes = new TurnNotes({
        harness: {
            snapshot: () => ({ items: [] }),
            commit: (fn: (t: typeof tx) => unknown) => fn(tx),
        },
        hidden: { replace: (text: string) => text },
        notice: noop,
    } as unknown as PocketApp);
    const conversation = {
        id,
        entries: () => ({ items: [] }),
        admit: () => assert.fail("no annotated submission"),
    };

    notes.add("test", () => {
        allowed = false;

        return "note";
    });
    await assert.rejects(
        notes.submit(
            conversation as never,
            { type: "input", content: "message", requestId: "u:current:test" },
            { by: "current", text: "message", at: 0 },
            BACKGROUND_CONTEXT,
            () => {
                if (!allowed) {
                    throw new Error("access ended");
                }
            },
        ),
        /access ended/,
    );
});

test("a prepared input requires current steering access at admission", async () => {
    let available = true;
    const tx = { submissionByRequest: () => undefined };
    const commands = new Commands({
        steeringUser: () => (available ? requester : undefined),
        canRunAsRequester: () => available,
        requireSee: noop,
        requireSteer: noop,
        requireSteerIn: noop,
        requireDriver: noop,
        pip: { ownerOf: () => undefined },
        spend: { check: noop },
        parentOf: () => undefined,
        conversation: () => ({ id, admit: () => assert.fail("no submission") }),
        hidden: { replace: (text: string) => text },
        agentState: () => ({ model: {} }),
        models: { getModel: () => ({ input: ["text"] }) },
        config: { users: [requester] },
        harness: { commit: (fn: (t: typeof tx) => unknown) => fn(tx) },
        now: () => 0,
        turnNotes: {
            submit: () => {
                available = false;
            },
        },
    } as unknown as PocketApp);

    await assert.rejects(
        commands.submit(id, requester, { text: "message", requestId: "example" }),
        /no longer steer/,
    );
});
