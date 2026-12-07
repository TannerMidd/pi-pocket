// Real-faux-model tests for exact-task-scoped same-link peer Steer delivery at verified safe
// post-tool boundaries (M3 PR #532 review fix):
// - Same-link Steer affects the next model call BEFORE the active run ends (both when sent during
//   model request and while a tool is running), preserving captured payer purity, submission
//   lifecycle, and exact-key idempotent replay.
// - Contrasts different-link Steer, local active run, unproven/legacy/missing/continue records,
//   no-tool-boundary run + queued local followUp (never batched or leaked into InboxDoc/next payer),
//   scope revocation / disabled peers / spend cap / Stop / stale task replacement, maxTurns safe
//   fallback, and durability across server restart.
import { cleanUp, home, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    AgentDoc,
    type ConversationId,
    InboxDoc,
    LiveDoc,
    type SubmissionId,
} from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { PeerQueueDoc } from "../src/server/docs.ts";
import {
    ceilingFromPreset,
    createPairRequest,
    formatPeerOperationKey,
    generateEphemeralPeerIdentity,
    parsePairingString,
    parseUntrustedDescriptor,
    type PeerCeiling,
    type PeerIdentity,
    type PeerMutationCaller,
    pinPeerDescriptor,
    type StoredIncomingLink,
    verifyExclusivePeerRunInTx,
} from "../src/server/peers/index.ts";
import { ownRequest } from "../src/server/requests.ts";

const context = BACKGROUND_CONTEXT;
const openApps = new Set<PocketApp>();
const ALLOWED_MODEL = "faux/faux-1";
const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;

let fixtureSeq = 0;

interface FakeClock {
    now(): number;
    advance(ms: number): void;
}

function createClock(start = 1_710_500_000_000): FakeClock {
    let current = start;

    return {
        now: () => current,
        advance(ms: number) {
            current += ms;
        },
    };
}

interface Latch {
    wait(signal?: AbortSignal): Promise<void>;
    release(): void;
}

function createLatch(tracker: Latch[]): Latch {
    let released = false;
    const waiters: (() => void)[] = [];
    const latch: Latch = {
        wait(signal?: AbortSignal): Promise<void> {
            if (released || signal?.aborted) {
                return Promise.resolve();
            }

            return new Promise<void>((resolve) => {
                const done = () => {
                    signal?.removeEventListener("abort", done);
                    resolve();
                };

                signal?.addEventListener("abort", done, { once: true });
                waiters.push(done);
            });
        },
        release() {
            if (released) {
                return;
            }

            released = true;

            for (const wake of waiters.splice(0)) {
                wake();
            }
        },
    };

    tracker.push(latch);

    return latch;
}

interface PairedPeer {
    readonly identity: PeerIdentity;
    readonly link: StoredIncomingLink;
    caller(overrides?: Partial<PeerMutationCaller>): PeerMutationCaller;
}

interface SteerFixture {
    readonly dataDir: string;
    readonly folderA: string;
    readonly clock: FakeClock;
    app: PocketApp;
    pairIncoming(ceiling: PeerCeiling, peerName?: string, identity?: PeerIdentity): PairedPeer;
    reopen(options?: {
        route?: FauxResponseStep;
        costOf?: (request: unknown) => number;
    }): Promise<void>;
    close(): Promise<void>;
}

function wrapProviderWithCost(
    model: ReturnType<typeof scriptedModel>,
    costOf: ((request: unknown) => number) | undefined,
) {
    if (costOf === undefined) {
        return model.provider;
    }

    const wrapStream = (orig: (...args: unknown[]) => unknown) => {
        return (...args: unknown[]) => {
            const raw = orig(...args) as AsyncIterable<Record<string, unknown>> & {
                result: () => Promise<Record<string, unknown>>;
            };
            const req = args[1];
            const cost = costOf(req);

            const applyUsage = (msg: Record<string, unknown> | undefined) => {
                if (msg === undefined || typeof msg !== "object") {
                    return msg;
                }

                const existing = (msg.usage as Record<string, unknown> | undefined) ?? {};

                return {
                    ...msg,
                    usage: {
                        input: typeof existing.input === "number" ? existing.input : 100,
                        output: typeof existing.output === "number" ? existing.output : 50,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens:
                            typeof existing.totalTokens === "number" ? existing.totalTokens : 150,
                        cost: {
                            input: cost,
                            output: 0,
                            cacheRead: 0,
                            cacheWrite: 0,
                            total: cost,
                        },
                    },
                };
            };

            return {
                async *[Symbol.asyncIterator]() {
                    for await (const event of raw) {
                        if (event.type === "done" && event.message !== undefined) {
                            yield {
                                ...event,
                                message: applyUsage(event.message as Record<string, unknown>),
                            };
                        } else {
                            yield event;
                        }
                    }
                },
                async result() {
                    return applyUsage(await raw.result())!;
                },
            };
        };
    };

    return {
        ...model.provider,
        stream: wrapStream(model.provider.stream as unknown as (...args: unknown[]) => unknown),
        streamSimple: wrapStream(
            model.provider.streamSimple as unknown as (...args: unknown[]) => unknown,
        ),
    };
}

function allUserTexts(req: {
    messages?: { role?: string; content?: string | { type?: string; text?: string }[] }[];
}): string[] {
    const out: string[] = [];

    for (const msg of req.messages ?? []) {
        if (msg.role !== "user") {
            continue;
        }

        if (typeof msg.content === "string") {
            out.push(msg.content);
        } else if (Array.isArray(msg.content)) {
            out.push(
                msg.content
                    .filter((part) => part.type === "text" && typeof part.text === "string")
                    .map((part) => part.text!)
                    .join("\n"),
            );
        }
    }

    return out;
}

function hasToolResult(req: { messages?: { role?: string }[] }): boolean {
    return (req.messages ?? []).some((msg) => msg.role === "toolResult");
}

async function createFixture(
    name: string,
    options: {
        route?: FauxResponseStep;
        costOf?: (request: unknown) => number;
    } = {},
): Promise<SteerFixture> {
    fixtureSeq += 1;
    const baseDir = join(root, `peer-steer-${fixtureSeq}-${name}`);
    const dataDir = join(baseDir, "data");
    const folderA = join(baseDir, "folder-a");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(folderA, { recursive: true });
    writeFileSync(join(folderA, "note.txt"), "safe local fixture content\n", "utf8");

    const clock = createClock();
    let activeRoute = options.route;
    let activeCostOf = options.costOf;

    const openInstance = async (): Promise<PocketApp> => {
        const model = scriptedModel(activeRoute);
        const provider = wrapProviderWithCost(model, activeCostOf);
        const app = await PocketApp.open({
            dataDir,
            defaultCwd: folderA,
            supervised: false,
            log: () => {},
            now: () => clock.now(),
            home,
            peerFolderBindings: { "Project A": folderA },
            configureModels: (models) => models.registerNativeProvider(provider as never),
        });

        openApps.add(app);

        return app;
    };

    let app = await openInstance();

    app.enablePeers();

    return {
        dataDir,
        folderA,
        clock,
        get app() {
            return app;
        },
        set app(next: PocketApp) {
            app = next;
        },
        pairIncoming(
            ceiling: PeerCeiling,
            peerName = "Laptop A",
            providedIdentity?: PeerIdentity,
        ): PairedPeer {
            const service = app.peerService();

            assert.ok(service !== undefined, "Peers must be enabled");

            const clientIdentity = providedIdentity ?? generateEphemeralPeerIdentity();
            const offer = service.createPairingOffer({
                endpoint: "http://127.0.0.1:41234",
                ceiling,
            });
            const parsed = parsePairingString(offer.pairingString);
            const descriptor = parseUntrustedDescriptor(service.descriptor());
            const pinned = pinPeerDescriptor(descriptor, parsed.fingerprint, clock);
            const { rawBody, exchange } = createPairRequest({
                identityA: clientIdentity,
                callerName: peerName,
                parsedPairing: parsed,
                pinnedDescriptorB: pinned,
                clock,
            });
            const redeemed = service.redeemPairingOffer(rawBody);

            exchange.verifyResponse(redeemed.rawResponse, { clock });

            const confirmed = service.confirmPendingPairing(
                redeemed.pendingConfirmation.linkId,
                clientIdentity.fingerprint,
            );

            parsed.dispose();
            exchange.dispose();

            return {
                identity: clientIdentity,
                link: confirmed,
                caller(overrides: Partial<PeerMutationCaller> = {}): PeerMutationCaller {
                    const currentService = overrides.service ?? app.peerService();

                    assert.ok(currentService !== undefined, "Active PeerService required");

                    return {
                        callerPeerId: clientIdentity.id,
                        linkId: confirmed.linkId,
                        role: "person",
                        service: currentService,
                        expectedServiceGeneration:
                            overrides.expectedServiceGeneration ?? currentService.generation,
                        expectedPolicyGeneration:
                            overrides.expectedPolicyGeneration ?? currentService.policyGeneration,
                        ...overrides,
                    };
                },
            };
        },
        async reopen(reopenOpts = {}): Promise<void> {
            if (reopenOpts.route !== undefined) {
                activeRoute = reopenOpts.route;
            }

            if (reopenOpts.costOf !== undefined) {
                activeCostOf = reopenOpts.costOf;
            }

            const prev = app;

            openApps.delete(prev);
            await prev.close();
            app = await openInstance();
        },
        async close(): Promise<void> {
            openApps.delete(app);
            await app.close();
        },
    };
}

function signalOf(options: unknown): AbortSignal | undefined {
    return (options as { signal?: AbortSignal } | undefined)?.signal;
}

function opKey(clock: FakeClock, nonce: string): string {
    clock.advance(10);

    return formatPeerOperationKey(clock.now(), `steer-test-${nonce.padEnd(16, "0")}`);
}

after(async () => {
    for (const app of openApps) {
        await app.close().catch(() => {});
    }

    openApps.clear();
    await cleanUp();
});

describe("M3 same-link peer Steer at verified safe post-tool boundaries", () => {
    test("same-link Steer delivers at the next post-tool boundary before the active run ends, preserving payer purity and replay idempotency", async () => {
        const latches: Latch[] = [];
        const gate1 = createLatch(latches);
        let onCall1Reached: (() => void) | undefined;
        const call1Reached = new Promise<void>((resolve) => {
            onCall1Reached = resolve;
        });

        let callCount = 0;
        let trackedCid: ConversationId | undefined;
        let sub1Id: SubmissionId | undefined;
        let sub2Id: SubmissionId | undefined;
        let currentApp: PocketApp | undefined;

        const observedCalls: {
            callIndex: number;
            hasToolResult: boolean;
            userTexts: string[];
            requester: string | undefined;
            payer: string | undefined;
            sub1Status: string | undefined;
            sub2Status: string | undefined;
            liveInputs: number[];
        }[] = [];

        const route: FauxResponseStep = async (req, opts) => {
            const signal = signalOf(opts);

            callCount += 1;
            const callIndex = callCount;

            if (callIndex === 1) {
                onCall1Reached?.();
                onCall1Reached = undefined;
                await gate1.wait(signal);

                const app = currentApp!;
                const cid = trackedCid!;
                const live = await app.harness.snapshot(LiveDoc, cid, context);

                observedCalls.push({
                    callIndex,
                    hasToolResult: hasToolResult(req),
                    userTexts: allUserTexts(req),
                    requester: app.attribution.requesterOf(cid),
                    payer: app.spend.payer(cid),
                    sub1Status: (
                        await (await app.harness.submission(sub1Id!, context))?.status(context)
                    )?.status,
                    sub2Status: (
                        await (await app.harness.submission(sub2Id!, context))?.status(context)
                    )?.status,
                    liveInputs: (live?.run?.inputs ?? []).map(Number),
                });

                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            const app = currentApp!;
            const cid = trackedCid!;
            const live = await app.harness.snapshot(LiveDoc, cid, context);

            observedCalls.push({
                callIndex,
                hasToolResult: hasToolResult(req),
                userTexts: allUserTexts(req),
                requester: app.attribution.requesterOf(cid),
                payer: app.spend.payer(cid),
                sub1Status: (
                    await (await app.harness.submission(sub1Id!, context))?.status(context)
                )?.status,
                sub2Status: (
                    await (await app.harness.submission(sub2Id!, context))?.status(context)
                )?.status,
                liveInputs: (live?.run?.inputs ?? []).map(Number),
            });

            return fauxAssistantMessage([fauxText("Steered mid-run answer!")]);
        };

        const fixture = await createFixture("same-link-midrun", {
            route,
            costOf: () => 0.12,
        });

        currentApp = fixture.app;

        try {
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Steer Peer A",
            );
            const principalA = `peer:${peerA.link.linkId}`;

            const started = await fixture.app.peerMutations.startSession(peerA.caller(), {
                op: "start",
                operationKey: opKey(fixture.clock, "start-midrun"),
                payload: {
                    folder: "Project A",
                    message: "INITIAL_TOOL_TURN",
                    model: ALLOWED_MODEL,
                    worktree: false,
                },
            });

            assert.equal(started.status, "executed");
            const cid = started.result.sessionId as unknown as ConversationId;

            trackedCid = cid;
            sub1Id = Number(started.result.submissionId) as unknown as SubmissionId;

            await call1Reached;

            const liveDuringCall1 = await fixture.app.harness.snapshot(LiveDoc, cid, context);

            assert.ok(liveDuringCall1?.run !== undefined, "active run must exist during call 1");
            const activeTaskId = Number(liveDuringCall1.run.taskId);

            // Send same-link Steer while call 1 is in flight.
            const steerKey = opKey(fixture.clock, "steer-midrun-1");
            const steered = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: started.result.sessionId,
                operationKey: steerKey,
                payload: { text: "STEER_REDIRECT_NOW", mode: "steer" },
            });

            assert.equal(steered.status, "executed");
            sub2Id = Number(steered.result.submissionId) as unknown as SubmissionId;

            // Exact-key idempotent replay must return the same receipt/submissionId without duplicating.
            const replayed = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: started.result.sessionId,
                operationKey: steerKey,
                payload: { text: "STEER_REDIRECT_NOW", mode: "steer" },
            });

            assert.equal(replayed.status, "replayed");
            assert.equal(replayed.result.submissionId, steered.result.submissionId);

            // Peer steer MUST stay completely off Pi Durable's shared InboxDoc and pin targetRunTaskId.
            const inboxBefore = await fixture.app.harness.snapshot(InboxDoc, cid, context);
            const peerQueueBefore = await fixture.app.harness.snapshot(PeerQueueDoc, cid, context);

            assert.equal(inboxBefore?.items.length ?? 0, 0, "peer steer must never touch InboxDoc");
            assert.equal(peerQueueBefore?.items.length, 1);
            assert.equal(peerQueueBefore?.items[0]?.targetRunTaskId, activeTaskId);

            gate1.release();

            const [s1, s2] = await Promise.all([
                (await fixture.app.harness.submission(sub1Id, context))!.wait(context),
                (await fixture.app.harness.submission(sub2Id, context))!.wait(context),
            ]);

            assert.equal(s1.status, "done");
            assert.equal(s2.status, "done");
            assert.equal(
                s1.answer,
                s2.answer,
                "initial input and mid-run same-link steer must settle together on the SAME run answer",
            );

            assert.equal(observedCalls.length, 2, "must complete in 2 model calls inside 1 run");

            // Call 2 MUST observe the tool result AND the injected same-link steer BEFORE s1 finishes.
            const call2 = observedCalls[1]!;

            assert.equal(call2.hasToolResult, true);
            assert.equal(
                call2.userTexts.some((t) => t.includes("STEER_REDIRECT_NOW")),
                true,
                "same-link steer must affect the next model call before the active run ends",
            );
            assert.equal(
                call2.sub1Status,
                "placed",
                "initial run input must still be active (placed) when steered call 2 runs",
            );
            assert.equal(
                call2.sub2Status,
                "placed",
                "same-link steer must already be placed into the active run before call 2",
            );
            assert.ok(call2.liveInputs.includes(Number(sub1Id)));
            assert.ok(call2.liveInputs.includes(Number(sub2Id)));
            assert.equal(call2.requester, principalA);
            assert.equal(call2.payer, principalA);

            const peerQueueAfter = await fixture.app.harness.snapshot(PeerQueueDoc, cid, context);

            assert.equal(peerQueueAfter?.items.length ?? 0, 0);

            await fixture.app.spend.flush();
            assert.ok(
                Math.abs(fixture.app.spend.personSpent(principalA) - 0.24) < 1e-9,
                "both model calls in the steered run must be billed purely to peer A",
            );
            assert.equal(fixture.app.spend.personSpent(owner(fixture.app).id), 0);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });

    test("different-link Steer NEVER enters Link A's active run across a tool boundary and runs separately after Link A finishes", async () => {
        const latches: Latch[] = [];
        const gate1 = createLatch(latches);
        let onCall1Reached: (() => void) | undefined;
        const call1Reached = new Promise<void>((resolve) => {
            onCall1Reached = resolve;
        });

        let callCount = 0;
        let trackedCid: ConversationId | undefined;
        let currentApp: PocketApp | undefined;
        const calls: {
            callIndex: number;
            userTexts: string[];
            requester: string | undefined;
            payer: string | undefined;
        }[] = [];

        const route: FauxResponseStep = async (req, opts) => {
            const signal = signalOf(opts);

            callCount += 1;
            const callIndex = callCount;

            if (callIndex === 1) {
                onCall1Reached?.();
                onCall1Reached = undefined;
                await gate1.wait(signal);
            }

            const app = currentApp!;
            const cid = trackedCid!;

            calls.push({
                callIndex,
                userTexts: allUserTexts(req),
                requester: app.attribution.requesterOf(cid),
                payer: app.spend.payer(cid),
            });

            if (callIndex === 1) {
                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText(`done-${callIndex}`)]);
        };

        const fixture = await createFixture("different-link-isolated", {
            route,
            costOf: () => 0.1,
        });

        currentApp = fixture.app;

        try {
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Peer A",
            );
            const peerB = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Peer B",
            );
            const principalA = `peer:${peerA.link.linkId}`;
            const principalB = `peer:${peerB.link.linkId}`;
            const localOwner = owner(fixture.app);

            const { id: cid } = await fixture.app.commands.createSession(
                localOwner,
                { cwd: fixture.folderA, title: "Cross Link Isolation" },
                { model: FAUX_MODEL },
            );

            trackedCid = cid;

            const turnA = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: opKey(fixture.clock, "turn-a"),
                payload: { text: "PEER_A_ACTIVE_TOOL", mode: "followUp" },
            });

            await call1Reached;

            // Peer B attempts to steer Peer A's active run.
            const steerB = await fixture.app.peerMutations.sendMessage(peerB.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: opKey(fixture.clock, "steer-b"),
                payload: { text: "PEER_B_CROSS_LINK_STEER", mode: "steer" },
            });

            const queueBefore = await fixture.app.harness.snapshot(PeerQueueDoc, cid, context);

            assert.equal(queueBefore?.items.length, 1);
            assert.equal(
                queueBefore?.items[0]?.targetRunTaskId,
                undefined,
                "different-link steer MUST NOT target another link's active task",
            );

            gate1.release();

            const [sA, sB] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(turnA.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(steerB.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(sA.status, "done");
            assert.equal(sB.status, "done");
            assert.notEqual(sA.answer, sB.answer, "Peer B steer must run in its own separate run");
            assert.equal(calls.length, 3);

            // Call 1 & Call 2 belong strictly to Peer A and NEVER see Peer B's steer.
            assert.equal(calls[0]!.requester, principalA);
            assert.equal(calls[0]!.payer, principalA);
            assert.equal(calls[1]!.requester, principalA);
            assert.equal(calls[1]!.payer, principalA);
            assert.equal(
                calls[1]!.userTexts.some((t) => t.includes("PEER_B_CROSS_LINK_STEER")),
                false,
                "Peer B steer must never enter Peer A's post-tool model call",
            );

            // Call 3 is Peer B's own separate run.
            assert.equal(calls[2]!.requester, principalB);
            assert.equal(calls[2]!.payer, principalB);
            assert.equal(
                calls[2]!.userTexts.some((t) => t.includes("PEER_B_CROSS_LINK_STEER")),
                true,
            );

            await fixture.app.spend.flush();
            assert.ok(Math.abs(fixture.app.spend.personSpent(principalA) - 0.2) < 1e-9);
            assert.ok(Math.abs(fixture.app.spend.personSpent(principalB) - 0.1) < 1e-9);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });

    test("peer Steer fails closed against active local runs, legacy/unattributed runs, and missing/non-input records", async () => {
        const latches: Latch[] = [];
        let activeGate = createLatch(latches);
        let onGateReached: (() => void) | undefined;
        let phase: "local" | "legacy" = "local";
        let localCalls = 0;
        let legacyCalls = 0;
        let trackedCid: ConversationId | undefined;
        let currentApp: PocketApp | undefined;

        const localObserved: { userTexts: string[]; payer: string | undefined }[] = [];
        const legacyObserved: { userTexts: string[]; payer: string | undefined }[] = [];

        const route: FauxResponseStep = async (req, opts) => {
            const signal = signalOf(opts);
            const app = currentApp!;
            const cid = trackedCid!;

            if (phase === "local") {
                localCalls += 1;

                if (localCalls === 1) {
                    onGateReached?.();
                    onGateReached = undefined;
                    await activeGate.wait(signal);
                }

                localObserved.push({
                    userTexts: allUserTexts(req),
                    payer: app.spend.payer(cid),
                });

                if (localCalls === 1) {
                    return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                        stopReason: "toolUse",
                    });
                }

                return fauxAssistantMessage([fauxText(`local-reply-${localCalls}`)]);
            }

            legacyCalls += 1;

            if (legacyCalls === 1) {
                onGateReached?.();
                onGateReached = undefined;
                await activeGate.wait(signal);
            }

            legacyObserved.push({
                userTexts: allUserTexts(req),
                payer: app.spend.payer(cid),
            });

            if (legacyCalls === 1) {
                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText(`legacy-reply-${legacyCalls}`)]);
        };

        const fixture = await createFixture("local-and-legacy-isolated", {
            route,
            costOf: () => 0.1,
        });

        currentApp = fixture.app;

        try {
            const localOwner = owner(fixture.app);
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Peer A",
            );
            const principalA = `peer:${peerA.link.linkId}`;

            // Part 1: Active local run with a tool boundary.
            const { id: localCid } = await fixture.app.commands.createSession(
                localOwner,
                { cwd: fixture.folderA, title: "Local Active Run" },
                { model: FAUX_MODEL },
            );

            trackedCid = localCid;
            const localReached = new Promise<void>((resolve) => {
                onGateReached = resolve;
            });
            const localSub = await fixture.app.commands.submit(localCid, localOwner, {
                text: "LOCAL_TOOL_TURN",
                requestId: ownRequest(localOwner.id, "local-tool-1"),
            });

            await localReached;

            const peerSteerVsLocal = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: Number(localCid),
                operationKey: opKey(fixture.clock, "peer-vs-local"),
                payload: { text: "PEER_STEER_VS_LOCAL", mode: "steer" },
            });
            const queueLocal = await fixture.app.harness.snapshot(PeerQueueDoc, localCid, context);

            assert.equal(queueLocal?.items[0]?.targetRunTaskId, undefined);

            activeGate.release();

            const [sLocal, sPeerVsLocal] = await Promise.all([
                (await fixture.app.harness.submission(localSub.submissionId, context))!.wait(
                    context,
                ),
                (await fixture.app.harness.submission(
                    Number(peerSteerVsLocal.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(sLocal.status, "done");
            assert.equal(sPeerVsLocal.status, "done");
            assert.notEqual(sLocal.answer, sPeerVsLocal.answer);
            assert.equal(localObserved.length, 3);
            assert.equal(
                localObserved[1]!.userTexts.some((t) => t.includes("PEER_STEER_VS_LOCAL")),
                false,
                "peer steer must never inject into a local run's post-tool turn",
            );
            assert.equal(localObserved[1]!.payer, localOwner.id);
            assert.equal(localObserved[2]!.payer, principalA);

            // Part 2: Legacy/unattributed run (submission without requestId) with a tool boundary.
            phase = "legacy";
            activeGate = createLatch(latches);
            const { id: legacyCid } = await fixture.app.commands.createSession(
                localOwner,
                { cwd: fixture.folderA, title: "Legacy Unattributed Run" },
                { model: FAUX_MODEL },
            );

            trackedCid = legacyCid;
            const legacyReached = new Promise<void>((resolve) => {
                onGateReached = resolve;
            });
            const conv = (await fixture.app.harness.conversation(legacyCid, context))!;
            const legacyHandle = await conv.submit(
                { type: "input", content: "LEGACY_UNATTRIBUTED_TURN" },
                context,
            );

            await legacyReached;

            const peerSteerVsLegacy = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: Number(legacyCid),
                operationKey: opKey(fixture.clock, "peer-vs-legacy"),
                payload: { text: "PEER_STEER_VS_LEGACY", mode: "steer" },
            });
            const queueLegacy = await fixture.app.harness.snapshot(
                PeerQueueDoc,
                legacyCid,
                context,
            );

            assert.equal(queueLegacy?.items[0]?.targetRunTaskId, undefined);

            activeGate.release();

            const [sLegacy, sPeerVsLegacy] = await Promise.all([
                legacyHandle.wait(context),
                (await fixture.app.harness.submission(
                    Number(peerSteerVsLegacy.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(sLegacy.status, "done");
            assert.equal(sPeerVsLegacy.status, "done");
            assert.notEqual(sLegacy.answer, sPeerVsLegacy.answer);
            assert.equal(legacyObserved.length, 3);
            assert.equal(
                legacyObserved[1]!.userTexts.some((t) => t.includes("PEER_STEER_VS_LEGACY")),
                false,
                "peer steer must never inject into an unproven/legacy run",
            );

            // Part 3: Direct verification that missing submission records and empty inputs fail closed.
            const verifiedMissing = await fixture.app.harness.commit(
                (tx) =>
                    verifyExclusivePeerRunInTx(tx, fixture.app, localCid, {
                        taskId: 999999 as never,
                        inputs: [999999 as unknown as SubmissionId],
                        turns: 0,
                    }),
                context,
            );

            assert.equal(verifiedMissing, undefined);

            const verifiedEmpty = await fixture.app.harness.commit(
                (tx) =>
                    verifyExclusivePeerRunInTx(tx, fixture.app, localCid, {
                        taskId: 999999 as never,
                        inputs: [],
                        turns: 0,
                    }),
                context,
            );

            assert.equal(verifiedEmpty, undefined);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });

    test("no-tool-boundary run + queued local followUp keeps peer Steer off InboxDoc, never batches or leaks into local run, and falls back safely", async () => {
        const latches: Latch[] = [];
        const gate1 = createLatch(latches);
        let onCall1Reached: (() => void) | undefined;
        const call1Reached = new Promise<void>((resolve) => {
            onCall1Reached = resolve;
        });

        let callCount = 0;
        let trackedCid: ConversationId | undefined;
        let currentApp: PocketApp | undefined;
        const dispatches: {
            callIndex: number;
            lastText: string;
            userTexts: string[];
            requester: string | undefined;
            payer: string | undefined;
        }[] = [];

        const route: FauxResponseStep = async (req, opts) => {
            const signal = signalOf(opts);

            callCount += 1;
            const callIndex = callCount;

            if (callIndex === 1) {
                onCall1Reached?.();
                onCall1Reached = undefined;
                await gate1.wait(signal);
            }

            const app = currentApp!;
            const cid = trackedCid!;

            dispatches.push({
                callIndex,
                lastText: lastText(req).text,
                userTexts: allUserTexts(req),
                requester: app.attribution.requesterOf(cid),
                payer: app.spend.payer(cid),
            });

            // Call 1 (Peer A): plain answer WITHOUT a tool boundary.
            if (callIndex === 1) {
                return fauxAssistantMessage([fauxText("Peer A no-tool answer.")]);
            }

            // Call 2 (Local owner followUp): triggers a tool round so we ALSO prove Peer A's
            // leftover steer (scoped to T1) never enters the local run's post-tool boundary!
            if (callIndex === 2) {
                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText(`reply-${callIndex}`)]);
        };

        const fixture = await createFixture("no-tool-boundary-local-followup", {
            route,
            costOf: (req) => {
                const last = lastText(req as never);

                return last.text.includes("LOCAL_FOLLOWUP_BETWEEN") || last.role === "toolResult"
                    ? 0.2
                    : 0.1;
            },
        });

        currentApp = fixture.app;

        try {
            const localOwner = owner(fixture.app);
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Peer A",
            );
            const principalA = `peer:${peerA.link.linkId}`;

            const { id: cid } = await fixture.app.commands.createSession(
                localOwner,
                { cwd: fixture.folderA, title: "No-Tool Fallback + Local FollowUp" },
                { model: FAUX_MODEL },
            );

            trackedCid = cid;

            const turn1 = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: opKey(fixture.clock, "notool-1"),
                payload: { text: "PEER_A_NO_TOOL_TURN", mode: "followUp" },
            });

            await call1Reached;

            // Queue BOTH a local followUp (InboxDoc) AND a same-link peer Steer (PeerQueueDoc).
            const localFollowUp = await fixture.app.commands.submit(cid, localOwner, {
                text: "LOCAL_FOLLOWUP_BETWEEN",
                requestId: ownRequest(localOwner.id, "local-fu-1"),
                mode: "followUp",
            });
            const peerSteerFallback = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: opKey(fixture.clock, "notool-steer"),
                payload: { text: "PEER_A_STEER_FALLBACK", mode: "steer" },
            });

            // Verify InboxDoc holds ONLY the local followUp (never the peer steer).
            const inboxSnap = await fixture.app.harness.snapshot(InboxDoc, cid, context);

            assert.equal(inboxSnap?.items.length, 1);
            assert.equal(Number(inboxSnap?.items[0]?.id), Number(localFollowUp.submissionId));

            gate1.release();

            const [s1, sLocal, sSteer] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(turn1.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(localFollowUp.submissionId, context))!.wait(
                    context,
                ),
                (await fixture.app.harness.submission(
                    Number(peerSteerFallback.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(s1.status, "done");
            assert.equal(sLocal.status, "done");
            assert.equal(sSteer.status, "done");
            assert.notEqual(s1.answer, sLocal.answer);
            assert.notEqual(sLocal.answer, sSteer.answer);
            assert.notEqual(s1.answer, sSteer.answer);

            // Exact 4 model calls:
            // 1: Peer A initial (no tools)
            // 2: Local followUp (tool call) - ZERO peer steer mixed in!
            // 3: Local followUp post-tool answer - ZERO peer steer injected into local run!
            // 4: Peer A steer fallback (drained by pocket.peer-queue in its own pure Peer A run!)
            assert.equal(dispatches.length, 4);
            assert.equal(dispatches[0]!.payer, principalA);

            assert.equal(dispatches[1]!.payer, localOwner.id);
            assert.equal(
                dispatches[1]!.userTexts.some((t) => t.includes("PEER_A_STEER_FALLBACK")),
                false,
                "applyBoundary must never batch peer steer with local followUp",
            );

            assert.equal(dispatches[2]!.payer, localOwner.id);
            assert.equal(
                dispatches[2]!.userTexts.some((t) => t.includes("PEER_A_STEER_FALLBACK")),
                false,
                "leftover peer steer must never enter the next (local) payer's tool boundary",
            );

            assert.equal(dispatches[3]!.payer, principalA);
            assert.equal(dispatches[3]!.requester, principalA);
            assert.equal(dispatches[3]!.lastText.includes("PEER_A_STEER_FALLBACK"), true);

            await fixture.app.spend.flush();
            assert.ok(Math.abs(fixture.app.spend.personSpent(principalA) - 0.2) < 1e-9);
            assert.ok(Math.abs(fixture.app.spend.personSpent(localOwner.id) - 0.4) < 1e-9);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });

    test("revoked scope, spend cap, Stop, and stale replaced task all fail closed for same-link Steer", async () => {
        const latches: Latch[] = [];
        let activeGate = createLatch(latches);
        let onGateReached: (() => void) | undefined;
        let scenario: "revoke" | "spend" | "stop" | "stale" = "revoke";
        let callIndex = 0;
        const staleObserved: string[][] = [];
        let spendCallCount = 0;

        const route: FauxResponseStep = async (req, opts) => {
            const signal = signalOf(opts);

            callIndex += 1;

            if (scenario === "revoke") {
                if (callIndex === 1) {
                    onGateReached?.();
                    onGateReached = undefined;
                    await activeGate.wait(signal);

                    return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                        stopReason: "toolUse",
                    });
                }

                // Call 2 should NEVER contain the revoked steer!
                assert.equal(
                    allUserTexts(req).some((t) => t.includes("REVOKED_STEER_MSG")),
                    false,
                    "revoked steer must never reach next model call",
                );

                return fauxAssistantMessage([
                    fauxText("start-turn-finished-without-revoked-steer"),
                ]);
            }

            if (scenario === "spend") {
                spendCallCount += 1;

                if (spendCallCount === 1) {
                    onGateReached?.();
                    onGateReached = undefined;
                    await activeGate.wait(signal);

                    return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                        stopReason: "toolUse",
                    });
                }

                assert.fail("over-cap run must never dispatch a second model call");
            }

            if (scenario === "stop") {
                onGateReached?.();
                onGateReached = undefined;
                await activeGate.wait(signal);

                return fauxAssistantMessage([fauxText("never-reached-after-stop")]);
            }

            // scenario === "stale"
            staleObserved.push(allUserTexts(req));

            if (staleObserved.length === 1) {
                onGateReached?.();
                onGateReached = undefined;
                await activeGate.wait(signal);

                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText(`stale-scenario-reply-${staleObserved.length}`)]);
        };

        const fixture = await createFixture("revoke-spend-stop-stale", {
            route,
            costOf: () => (scenario === "spend" ? 0.3 : 0.05),
        });

        try {
            // 1. Scope revocation: remove `message` while keeping `start` before tool boundary.
            const peerRevoke = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Revoke Peer",
            );
            const revokeReached = new Promise<void>((resolve) => {
                onGateReached = resolve;
            });
            const revokeStart = await fixture.app.peerMutations.startSession(peerRevoke.caller(), {
                op: "start",
                operationKey: opKey(fixture.clock, "rev-start"),
                payload: {
                    folder: "Project A",
                    message: "REVOKE_INITIAL",
                    model: ALLOWED_MODEL,
                    worktree: false,
                },
            });
            const revokeCid = revokeStart.result.sessionId as unknown as ConversationId;

            await revokeReached;

            const revokedSteer = await fixture.app.peerMutations.sendMessage(peerRevoke.caller(), {
                op: "message",
                sessionId: revokeStart.result.sessionId,
                operationKey: opKey(fixture.clock, "rev-steer"),
                payload: { text: "REVOKED_STEER_MSG", mode: "steer" },
            });

            // Narrow scope to remove `message` (keeping `list`, `read`, `start`).
            await fixture.app.narrowIncomingPeerLink(peerRevoke.link.linkId, {
                ...peerRevoke.link.ceiling,
                scopes: ["list", "read", "start"],
            });

            activeGate.release();

            const [sRevStart, sRevSteer] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(revokeStart.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(revokedSteer.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(sRevStart.status, "done");
            assert.equal(sRevSteer.status, "unanswered");
            assert.equal(sRevSteer.reason, "aborted");

            // 2. Spend cap exceeded during first turn blocks steer + next model call.
            scenario = "spend";
            activeGate = createLatch(latches);
            const peerSpend = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                    maxSpendUsd: 0.25,
                }),
                "Spend Cap Peer",
            );
            const spendReached = new Promise<void>((resolve) => {
                onGateReached = resolve;
            });
            const spendStart = await fixture.app.peerMutations.startSession(peerSpend.caller(), {
                op: "start",
                operationKey: opKey(fixture.clock, "spend-start"),
                payload: {
                    folder: "Project A",
                    message: "SPEND_CAP_INITIAL",
                    model: ALLOWED_MODEL,
                    worktree: false,
                },
            });

            await spendReached;

            const spendSteer = await fixture.app.peerMutations.sendMessage(peerSpend.caller(), {
                op: "message",
                sessionId: spendStart.result.sessionId,
                operationKey: opKey(fixture.clock, "spend-steer"),
                payload: { text: "SPEND_CAP_STEER", mode: "steer" },
            });

            activeGate.release();

            const [sSpendStart, sSpendSteer] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(spendStart.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(spendSteer.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(sSpendStart.status, "unanswered");
            assert.equal(sSpendSteer.status, "unanswered");
            assert.equal(sSpendSteer.reason, "aborted");
            assert.equal(spendCallCount, 1);

            // 3. Peer Stop withdraws pending same-link Steer and aborts active run.
            scenario = "stop";
            activeGate = createLatch(latches);
            const peerStop = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Stop Peer",
            );
            const stopReached = new Promise<void>((resolve) => {
                onGateReached = resolve;
            });
            const stopStart = await fixture.app.peerMutations.startSession(peerStop.caller(), {
                op: "start",
                operationKey: opKey(fixture.clock, "stop-start"),
                payload: {
                    folder: "Project A",
                    message: "STOP_INITIAL",
                    model: ALLOWED_MODEL,
                    worktree: false,
                },
            });

            await stopReached;

            const stopSteer = await fixture.app.peerMutations.sendMessage(peerStop.caller(), {
                op: "message",
                sessionId: stopStart.result.sessionId,
                operationKey: opKey(fixture.clock, "stop-steer"),
                payload: { text: "STOP_PENDING_STEER", mode: "steer" },
            });

            const stopped = await fixture.app.peerMutations.stopSession(peerStop.caller(), {
                op: "stop",
                sessionId: stopStart.result.sessionId,
                operationKey: opKey(fixture.clock, "stop-run"),
                payload: {},
            });

            assert.equal(stopped.result.stopped, true);
            assert.equal(stopped.result.withdrawn, 1);

            const [sStopStart, sStopSteer] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(stopStart.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(stopSteer.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(sStopStart.status, "unanswered");
            assert.equal(sStopSteer.status, "unanswered");
            assert.equal(sStopSteer.reason, "aborted");

            // 4. Stale/replaced task: a queued steer pinned to an older taskId must NEVER inject
            //    into a replacement task's post-tool boundary (only drains after replacement ends).
            scenario = "stale";
            activeGate = createLatch(latches);
            const staleReached = new Promise<void>((resolve) => {
                onGateReached = resolve;
            });
            const stopCid = stopStart.result.sessionId as unknown as ConversationId;
            const replacementTurn = await fixture.app.peerMutations.sendMessage(peerStop.caller(), {
                op: "message",
                sessionId: stopStart.result.sessionId,
                operationKey: opKey(fixture.clock, "replace-turn"),
                payload: { text: "REPLACEMENT_RUN_TURN", mode: "followUp" },
            });

            await staleReached;

            const liveReplacement = await fixture.app.harness.snapshot(LiveDoc, stopCid, context);
            const replacementTaskId = Number(liveReplacement!.run!.taskId);
            const staleSteer = await fixture.app.peerMutations.sendMessage(peerStop.caller(), {
                op: "message",
                sessionId: stopStart.result.sessionId,
                operationKey: opKey(fixture.clock, "stale-steer"),
                payload: { text: "STALE_TARGET_STEER", mode: "steer" },
            });

            // Rewrite targetRunTaskId to a stale/older task id (replacementTaskId - 1) to prove exact-task scoping.
            await fixture.app.harness.commit(async (tx) => {
                const queue = await tx.doc(PeerQueueDoc, stopCid);

                for (const item of queue.items) {
                    if (item.submissionId === Number(staleSteer.result.submissionId)) {
                        item.targetRunTaskId = replacementTaskId - 1;
                    }
                }
            }, context);

            activeGate.release();

            const [sReplace, sStale] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(replacementTurn.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(staleSteer.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(sReplace.status, "done");
            assert.equal(sStale.status, "done");
            assert.notEqual(
                sReplace.answer,
                sStale.answer,
                "steer targeting a stale task id must NOT inject into replacement task",
            );
            assert.equal(staleObserved.length, 3);
            assert.equal(
                staleObserved[1]!.some((t) => t.includes("STALE_TARGET_STEER")),
                false,
            );
            assert.equal(
                staleObserved[2]!.some((t) => t.includes("STALE_TARGET_STEER")),
                true,
            );

            // Clean unused ref check
            assert.ok(Number(revokeCid) > 0);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });

    test("same-link Steer survives server restart and exact-key replay, still delivering at the next safe post-tool boundary", async () => {
        const latches: Latch[] = [];
        const gateBeforeRestart = createLatch(latches);
        let onGateReached: (() => void) | undefined;
        const gateReached = new Promise<void>((resolve) => {
            onGateReached = resolve;
        });

        let reopened = false;
        let postRestartCalls = 0;
        let trackedCid: ConversationId | undefined;
        let currentApp: PocketApp | undefined;
        const postRestartObserved: {
            callIndex: number;
            hasToolResult: boolean;
            userTexts: string[];
            payer: string | undefined;
        }[] = [];

        const route: FauxResponseStep = async (req, opts) => {
            const signal = signalOf(opts);

            if (!reopened) {
                onGateReached?.();
                onGateReached = undefined;
                await gateBeforeRestart.wait(signal);

                return fauxAssistantMessage([fauxText("never-before-restart")]);
            }

            postRestartCalls += 1;
            const app = currentApp!;
            const cid = trackedCid!;

            postRestartObserved.push({
                callIndex: postRestartCalls,
                hasToolResult: hasToolResult(req),
                userTexts: allUserTexts(req),
                payer: app.spend.payer(cid),
            });

            if (postRestartCalls === 1) {
                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText("restarted-steered-answer")]);
        };

        const fixture = await createFixture("restart-replay-steer", {
            route,
            costOf: () => 0.15,
        });

        currentApp = fixture.app;

        try {
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Restart Steer Peer",
            );
            const principalA = `peer:${peerA.link.linkId}`;

            const started = await fixture.app.peerMutations.startSession(peerA.caller(), {
                op: "start",
                operationKey: opKey(fixture.clock, "rst-steer-start"),
                payload: {
                    folder: "Project A",
                    message: "RESTART_INITIAL_TURN",
                    model: ALLOWED_MODEL,
                    worktree: false,
                },
            });
            const cid = started.result.sessionId as unknown as ConversationId;

            trackedCid = cid;
            await gateReached;

            const steerKey = opKey(fixture.clock, "rst-steer-msg");
            const steered = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: started.result.sessionId,
                operationKey: steerKey,
                payload: { text: "STEER_SURVIVES_RESTART", mode: "steer" },
            });

            // Reopen server (cuts off in-flight request; T1 retries with the SAME taskId!).
            reopened = true;
            await fixture.reopen({ route, costOf: () => 0.15 });
            currentApp = fixture.app;
            gateBeforeRestart.release();

            // Advance fake clock past Pi Durable's retry backoff so T1 retries promptly.
            fixture.clock.advance(10_000);
            await fixture.app.harness.wake();

            // Replaying the exact same steer operationKey after restart must return the stored receipt.
            const replayedAfterRestart = await fixture.app.peerMutations.sendMessage(
                peerA.caller(),
                {
                    op: "message",
                    sessionId: started.result.sessionId,
                    operationKey: steerKey,
                    payload: { text: "STEER_SURVIVES_RESTART", mode: "steer" },
                },
            );

            assert.equal(replayedAfterRestart.status, "replayed");
            assert.equal(replayedAfterRestart.result.submissionId, steered.result.submissionId);

            // Advance clock in bounded steps if retry backoff is still sleeping.
            await until(
                async () => {
                    fixture.clock.advance(5_000);
                    await fixture.app.harness.wake();
                    const s1 = await (await fixture.app.harness.submission(
                        Number(started.result.submissionId) as unknown as SubmissionId,
                        context,
                    ))!.status(context);
                    const s2 = await (await fixture.app.harness.submission(
                        Number(steered.result.submissionId) as unknown as SubmissionId,
                        context,
                    ))!.status(context);

                    return s1.status === "done" && s2.status === "done";
                },
                "restarted run + same-link steer completion",
                15_000,
            );

            const s1 = await (await fixture.app.harness.submission(
                Number(started.result.submissionId) as unknown as SubmissionId,
                context,
            ))!.status(context);
            const s2 = await (await fixture.app.harness.submission(
                Number(steered.result.submissionId) as unknown as SubmissionId,
                context,
            ))!.status(context);

            assert.equal(s1.status, "done");
            assert.equal(s2.status, "done");
            assert.equal(
                s1.answer,
                s2.answer,
                "same-link steer persisted across restart must still join T1's post-tool boundary",
            );
            assert.equal(postRestartObserved.length, 2);
            assert.equal(postRestartObserved[1]!.hasToolResult, true);
            assert.equal(
                postRestartObserved[1]!.userTexts.some((t) => t.includes("STEER_SURVIVES_RESTART")),
                true,
            );
            assert.equal(postRestartObserved[1]!.payer, principalA);

            await fixture.app.spend.flush();
            assert.ok(Math.abs(fixture.app.spend.personSpent(principalA) - 0.3) < 1e-9);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });

    test("maxTurns boundary does not inject same-link Steer into a doomed run and falls back safely to the peer queue", async () => {
        const latches: Latch[] = [];
        const gate1 = createLatch(latches);
        let onCall1Reached: (() => void) | undefined;
        const call1Reached = new Promise<void>((resolve) => {
            onCall1Reached = resolve;
        });

        let callCount = 0;

        const route: FauxResponseStep = async (_req, opts) => {
            const signal = signalOf(opts);

            callCount += 1;

            if (callCount === 1) {
                onCall1Reached?.();
                onCall1Reached = undefined;
                await gate1.wait(signal);

                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText("fresh-run-after-max-turns")]);
        };

        const fixture = await createFixture("max-turns-safe-fallback", { route });

        try {
            const localOwner = owner(fixture.app);
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "MaxTurns Peer",
            );

            const { id: cid } = await fixture.app.commands.createSession(
                localOwner,
                { cwd: fixture.folderA, title: "MaxTurns Fallback" },
                { model: FAUX_MODEL },
            );

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, cid)).maxTurns = 1;
            }, context);

            const turn1 = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: opKey(fixture.clock, "mt-1"),
                payload: { text: "MAX_TURNS_INITIAL", mode: "followUp" },
            });

            await call1Reached;

            const steerAfterLimit = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: opKey(fixture.clock, "mt-steer"),
                payload: { text: "STEER_SURVIVES_MAX_TURNS", mode: "steer" },
            });

            gate1.release();

            const [s1, s2] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(turn1.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(steerAfterLimit.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(s1.status, "unanswered");
            assert.equal(s1.reason, "turn_limit");
            assert.equal(
                s2.status,
                "done",
                "steer must NOT be swallowed by a turn_limit run; courier must deliver it next",
            );
            assert.equal(callCount, 2);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });

    test("same-link Steer sent while a tool is actively running delivers at that tool round's post-tool boundary", async () => {
        let callCount = 0;
        let call2UserTexts: string[] = [];
        let call2HasToolResult = false;
        let sentinelPath = "";

        const route: FauxResponseStep = (req) => {
            callCount += 1;

            if (callCount === 1) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("bash", {
                            command: `while [ ! -f ${JSON.stringify(sentinelPath)} ]; do sleep 0.02; done; echo TOOL_DONE`,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            call2UserTexts = allUserTexts(req);
            call2HasToolResult = hasToolResult(req);

            return fauxAssistantMessage([fauxText("steered-during-tool-execution")]);
        };

        const fixture = await createFixture("steer-during-active-tool", { route });

        sentinelPath = join(fixture.folderA, ".release-tool-sentinel");

        try {
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Tool-Phase Peer",
            );

            const started = await fixture.app.peerMutations.startSession(peerA.caller(), {
                op: "start",
                operationKey: opKey(fixture.clock, "tool-phase-start"),
                payload: {
                    folder: "Project A",
                    message: "START_RUNNING_TOOL",
                    model: ALLOWED_MODEL,
                    worktree: false,
                },
            });
            const cid = started.result.sessionId as unknown as ConversationId;

            // Wait until the bash tool slot is actively running (`live.tools` populated).
            await until(
                async () => {
                    const live = await fixture.app.harness.snapshot(LiveDoc, cid, context);

                    return (
                        live?.run !== undefined &&
                        (live.tools ?? []).some((slot) => slot.status === "running")
                    );
                },
                "active running tool slot",
                10_000,
            );

            const liveInTools = await fixture.app.harness.snapshot(LiveDoc, cid, context);
            const activeTaskId = Number(liveInTools!.run!.taskId);

            // Send same-link Steer while the tool is actively executing.
            const steered = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: started.result.sessionId,
                operationKey: opKey(fixture.clock, "tool-phase-steer"),
                payload: { text: "STEER_WHILE_TOOL_RUNNING", mode: "steer" },
            });
            const queueSnap = await fixture.app.harness.snapshot(PeerQueueDoc, cid, context);

            assert.equal(queueSnap?.items.length, 1);
            assert.equal(queueSnap?.items[0]?.targetRunTaskId, activeTaskId);

            // Release the running tool so `afterTools` executes immediately.
            writeFileSync(sentinelPath, "go\n", "utf8");

            const [s1, s2] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(started.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(steered.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(s1.status, "done");
            assert.equal(s2.status, "done");
            assert.equal(
                s1.answer,
                s2.answer,
                "steer sent during active tool execution must complete in the SAME run",
            );
            assert.equal(callCount, 2);
            assert.equal(call2HasToolResult, true);
            assert.equal(
                call2UserTexts.some((t) => t.includes("STEER_WHILE_TOOL_RUNNING")),
                true,
            );
        } finally {
            try {
                writeFileSync(sentinelPath, "go\n", "utf8");
            } catch {
                // ignore cleanup failure if folder already gone
            }

            await fixture.close();
        }
    });

    test("disabling Peers fails closed and aborts active run + pending same-link Steer without dispatching next model call", async () => {
        const latches: Latch[] = [];
        const gate1 = createLatch(latches);
        let onCall1Reached: (() => void) | undefined;
        const call1Reached = new Promise<void>((resolve) => {
            onCall1Reached = resolve;
        });

        let callCount = 0;

        const route: FauxResponseStep = async (_req, opts) => {
            const signal = signalOf(opts);

            callCount += 1;

            if (callCount === 1) {
                onCall1Reached?.();
                onCall1Reached = undefined;
                await gate1.wait(signal);

                return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                    stopReason: "toolUse",
                });
            }

            assert.fail("disabled peers must never dispatch a post-tool model call");
        };

        const fixture = await createFixture("disable-peers-steer", { route });

        try {
            const peerA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Disable Peer",
            );

            const started = await fixture.app.peerMutations.startSession(peerA.caller(), {
                op: "start",
                operationKey: opKey(fixture.clock, "dis-start"),
                payload: {
                    folder: "Project A",
                    message: "DISABLE_PEERS_INITIAL",
                    model: ALLOWED_MODEL,
                    worktree: false,
                },
            });

            await call1Reached;

            const steered = await fixture.app.peerMutations.sendMessage(peerA.caller(), {
                op: "message",
                sessionId: started.result.sessionId,
                operationKey: opKey(fixture.clock, "dis-steer"),
                payload: { text: "DISABLE_PEERS_STEER", mode: "steer" },
            });

            await fixture.app.disablePeers();
            gate1.release();

            const [s1, s2] = await Promise.all([
                (await fixture.app.harness.submission(
                    Number(started.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
                (await fixture.app.harness.submission(
                    Number(steered.result.submissionId) as unknown as SubmissionId,
                    context,
                ))!.wait(context),
            ]);

            assert.equal(s1.status, "unanswered");
            assert.equal(s2.status, "unanswered");
            assert.equal(s2.reason, "aborted");
            assert.equal(callCount, 1);
        } finally {
            for (const latch of latches) {
                latch.release();
            }

            await fixture.close();
        }
    });
});
