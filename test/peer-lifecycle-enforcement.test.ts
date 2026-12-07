/**
 * Focused M3 slice 3b.3a security tests: live B-side peer lifecycle enforcement,
 * true fail-closed provider dispatch veto, bounded durable peer queue, explicit
 * owner revoke option (stopPeerOriginRuns on/off with distinct payers & replacement
 * protection), automatic idle expiration without inbound calls, open poll aborts,
 * temporary disable replay preservation, storage-fault fail-closed, and clean shutdown.
 */
import { cleanUp, home, owner as ownerOf, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    AgentDoc,
    type ConversationId,
    LiveDoc,
    type SubmissionId,
    ToolResultEntry,
} from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { PeerAdmissionDoc, PeerQueueDoc, PeerStartInputDoc, SpendDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import {
    ceilingFromPreset,
    createPairRequest,
    formatPeerOperationKey,
    generateEphemeralPeerIdentity,
    IDLE_LINK_EXPIRY_MS,
    type PeerCeiling,
    type PeerEventsResponse,
    type PeerMutationCaller,
    PeerMutationDelivery,
    type PeerMutationDeliveryOptions,
    peerPrincipalId,
    type PeerQueueLimits,
    type PeerServiceTimer,
    pinPeerDescriptor,
    parsePairingString,
    parseUntrustedDescriptor,
    signPeerRequest,
    type StoredIncomingLink,
    verifyPeerResponse,
} from "../src/server/peers/index.ts";
import { ownRequest } from "../src/server/requests.ts";

const context = BACKGROUND_CONTEXT;
const ALLOWED_MODEL = "faux/faux-1";
const SECOND_MODEL = "faux/faux-2";
const FAUX_MODEL = { provider: "faux", modelId: "faux-1" };

interface FakeClockWithTimers {
    now(): number;
    advance(ms: number): void;
    readonly timers: PeerServiceTimer;
    pendingTimerCount(): number;
}

/** Deterministic fake clock paired with fake `PeerServiceTimer` so 30-day expiry fires without wall waits. */
function createFakeClockWithTimers(
    initialMs = Date.UTC(2026, 6, 1, 12, 0, 0),
): FakeClockWithTimers {
    let current = initialMs;
    let nextId = 1;
    const scheduled = new Map<number, { readonly dueAt: number; readonly fn: () => void }>();

    const fireDue = () => {
        for (;;) {
            let earliestId: number | undefined;
            let earliestDue = Number.POSITIVE_INFINITY;

            for (const [id, entry] of scheduled) {
                if (entry.dueAt <= current && entry.dueAt < earliestDue) {
                    earliestDue = entry.dueAt;
                    earliestId = id;
                }
            }

            if (earliestId === undefined) {
                break;
            }

            const entry = scheduled.get(earliestId)!;

            scheduled.delete(earliestId);
            entry.fn();
        }
    };

    return {
        now: () => current,
        advance(ms: number) {
            assert.ok(ms >= 0, "fake clock advance must be non-negative");

            const target = current + ms;

            // Step through intermediate timer wakeups (including 32-bit setTimeout chunks).
            for (;;) {
                let nextDue = Number.POSITIVE_INFINITY;

                for (const entry of scheduled.values()) {
                    if (entry.dueAt < nextDue) {
                        nextDue = entry.dueAt;
                    }
                }

                if (nextDue <= target) {
                    current = Math.max(current, nextDue);
                    fireDue();
                } else {
                    current = target;
                    break;
                }
            }
        },
        timers: {
            setTimeout(fn: () => void, ms: number) {
                const id = nextId++;

                scheduled.set(id, { dueAt: current + Math.max(0, ms), fn });

                return id;
            },
            clearTimeout(handle: unknown) {
                if (typeof handle === "number") {
                    scheduled.delete(handle);
                }
            },
        },
        pendingTimerCount: () => scheduled.size,
    };
}

interface Latch {
    readonly promise: Promise<void>;
    release(): void;
    readonly released: boolean;
}

function createLatch(): Latch {
    let released = false;
    let resolveFn!: () => void;
    const promise = new Promise<void>((resolve) => {
        resolveFn = resolve;
    });

    return {
        promise,
        release() {
            if (!released) {
                released = true;
                resolveFn();
            }
        },
        get released() {
            return released;
        },
    };
}

function waitLatchOrAbort(latch: Latch, signal?: AbortSignal): Promise<"released" | "aborted"> {
    if (latch.released) {
        return Promise.resolve("released");
    }

    if (signal?.aborted) {
        return Promise.resolve("aborted");
    }

    return new Promise((resolve) => {
        let done = false;

        const finish = (outcome: "released" | "aborted") => {
            if (done) {
                return;
            }

            done = true;
            signal?.removeEventListener("abort", onAbort);
            resolve(outcome);
        };

        const onAbort = () => finish("aborted");

        signal?.addEventListener("abort", onAbort, { once: true });
        void latch.promise.then(() => finish("released"));
    });
}

async function until(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for: ${label}`);
        }

        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

interface FauxModelCall {
    readonly modelId: string;
    readonly messages: readonly { readonly role: string; readonly content: unknown }[];
    readonly lastUserText: string;
    readonly lastRole: string;
    readonly signal?: AbortSignal;
}

function extractText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (Array.isArray(content)) {
        return content
            .map((part) =>
                part !== null &&
                typeof part === "object" &&
                "text" in part &&
                typeof (part as { text: unknown }).text === "string"
                    ? (part as { text: string }).text
                    : "",
            )
            .join("\n");
    }

    return "";
}

function createFauxProvider(
    handler: (
        call: FauxModelCall,
    ) => Promise<ReturnType<typeof fauxAssistantMessage>> | ReturnType<typeof fauxAssistantMessage>,
    options: { readonly costUsd?: number } = {},
) {
    const calls: FauxModelCall[] = [];
    const costUsd = options.costUsd ?? 0.01;
    const model = scriptedModel((transcriptContext, streamOptions) => {
        const messages = transcriptContext.messages as readonly {
            readonly role: string;
            readonly content: unknown;
        }[];
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const call: FauxModelCall = {
            modelId: "faux",
            messages,
            lastUserText: extractText(lastUser?.content),
            lastRole: messages.at(-1)?.role ?? "",
            signal: streamOptions?.signal,
        };

        calls.push(call);

        return handler(call);
    });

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
                totalTokens: typeof existing.totalTokens === "number" ? existing.totalTokens : 150,
                cost: {
                    input: costUsd,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: costUsd,
                },
            },
        };
    };

    const wrapStream = (orig: (...args: unknown[]) => unknown) => {
        return (...args: unknown[]) => {
            const raw = orig(...args) as AsyncIterable<Record<string, unknown>> & {
                result: () => Promise<Record<string, unknown>>;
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

    const provider = {
        ...model.provider,
        stream: wrapStream(model.provider.stream as unknown as (...args: unknown[]) => unknown),
        streamSimple: wrapStream(
            model.provider.streamSimple as unknown as (...args: unknown[]) => unknown,
        ),
    };

    return { provider, calls };
}

interface PairedIncoming {
    readonly identityA: ReturnType<typeof generateEphemeralPeerIdentity>;
    readonly link: StoredIncomingLink;
    readonly principalId: string;
    caller(): PeerMutationCaller;
}

interface LifecycleFixture {
    readonly root: string;
    readonly dataDir: string;
    readonly folderA: string;
    readonly clock: FakeClockWithTimers;
    readonly app: PocketApp;
    readonly server: Server;
    readonly baseUrl: string;
    readonly ownerToken: string;
    readonly owner: ReturnType<typeof ownerOf>;
    readonly delivery: PeerMutationDelivery;
    readonly fauxCalls: readonly FauxModelCall[];
    pairIncoming(ceiling: PeerCeiling, name?: string): PairedIncoming;
    ownerPost<T = Record<string, unknown>>(
        path: string,
        body?: unknown,
    ): Promise<{ readonly status: number; readonly data: T }>;
    signedPeerGet<T = Record<string, unknown>>(
        paired: PairedIncoming,
        path: string,
        query?: string,
        signal?: AbortSignal,
    ): Promise<{ readonly status: number; readonly data: T; readonly signed: boolean }>;
    close(): Promise<void>;
}

async function createFixture(
    tag: string,
    handler: (
        call: FauxModelCall,
    ) => Promise<ReturnType<typeof fauxAssistantMessage>> | ReturnType<typeof fauxAssistantMessage>,
    options: {
        readonly peerQueueLimits?: Partial<PeerQueueLimits>;
        readonly deliveryOptions?: PeerMutationDeliveryOptions;
        readonly costUsd?: number;
    } = {},
): Promise<LifecycleFixture> {
    const root = mkdtempSync(join(tmpdir(), `pocket-m3-s3b3a-${tag}-`));
    const dataDir = join(root, "data");
    const folderA = join(root, "folder-a");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(folderA, { recursive: true });
    writeFileSync(join(folderA, "hello.txt"), "hello world\n", "utf8");

    const clock = createFakeClockWithTimers();
    const faux = createFauxProvider(handler, { costUsd: options.costUsd });
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: folderA,
        supervised: false,
        log: () => {},
        home,
        now: () => clock.now(),
        peerTimers: clock.timers,
        peerFolderBindings: { "Project A": folderA },
        peerQueueLimits: options.peerQueueLimits,
        configureModels: (models) => models.registerNativeProvider(faux.provider as never),
    });

    app.enablePeers();

    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    let owner: ReturnType<typeof ownerOf>;
    let ownerToken: string;
    let baseUrl: string;
    const serverPublicIdentity = app.peerService()!.publicIdentity();

    try {
        await new Promise<void>((resolve) => {
            server.listen(0, "127.0.0.1", resolve);
        });

        const port = (server.address() as AddressInfo).port;

        baseUrl = `http://127.0.0.1:${port}`;
        owner = ownerOf(app);
        ownerToken = app.config.ownerToken;
    } catch (error) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await app.close();
        rmSync(root, { recursive: true, force: true });

        throw error;
    }

    const delivery = new PeerMutationDelivery(app, {
        clock: { now: () => clock.now() },
        ...options.deliveryOptions,
    });

    const pairIncoming = (ceiling: PeerCeiling, name = "Home A"): PairedIncoming => {
        const service = app.peerService()!;
        const identityA = generateEphemeralPeerIdentity();
        const offer = service.createPairingOffer({
            endpoint: baseUrl,
            endpointOptions: { allowLoopbackHttp: true },
            ceiling,
        });
        const parsed = parsePairingString(offer.pairingString);
        const desc = parseUntrustedDescriptor(service.descriptor());
        const pinned = pinPeerDescriptor(desc, parsed.fingerprint);
        const pairReq = createPairRequest({
            identityA,
            parsedPairing: parsed,
            pinnedDescriptorB: pinned,
            callerName: name,
            clock: { now: () => clock.now() },
        });
        const redeemed = service.redeemPairingOffer(pairReq.rawBody);
        const link = service.confirmPendingPairing(
            redeemed.pendingConfirmation.linkId,
            identityA.fingerprint,
        );

        return {
            identityA,
            link,
            principalId: peerPrincipalId(link.linkId),
            caller(): PeerMutationCaller {
                const liveService = app.peerService()!;

                return {
                    service: liveService,
                    linkId: link.linkId,
                    callerPeerId: identityA.id,
                    role: "person",
                    expectedServiceGeneration: liveService.generation,
                    expectedPolicyGeneration: liveService.policyGeneration,
                };
            },
        };
    };

    const ownerPost = async <T = Record<string, unknown>>(
        path: string,
        body?: unknown,
    ): Promise<{ readonly status: number; readonly data: T }> => {
        const res = await fetch(`${baseUrl}${path}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${ownerToken}`,
                "x-pocket": "1",
                ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();

        return {
            status: res.status,
            data: (text === "" ? {} : JSON.parse(text)) as T,
        };
    };

    const signedPeerGet = async <T = Record<string, unknown>>(
        paired: PairedIncoming,
        path: string,
        query = "",
        signal?: AbortSignal,
    ): Promise<{ readonly status: number; readonly data: T; readonly signed: boolean }> => {
        const service = app.peerService();
        const targetId = service?.publicIdentity().id;

        assert.ok(
            targetId !== undefined,
            "server B must be enabled when signing a test peer request",
        );

        const signed = signPeerRequest({
            identity: paired.identityA,
            targetPeerId: targetId,
            linkId: paired.link.linkId,
            role: "person",
            method: "GET",
            path,
            query,
            rawBody: new Uint8Array(0),
            clock: { now: () => clock.now() },
        });
        const targetUrl = query === "" ? `${baseUrl}${path}` : `${baseUrl}${path}?${query}`;
        const res = await fetch(targetUrl, {
            method: "GET",
            headers: signed.headers,
            signal,
        });
        const rawBytes = new Uint8Array(await res.arrayBuffer());
        const headerObj: Record<string, string> = {};

        res.headers.forEach((value, key) => {
            headerObj[key.toLowerCase()] = value;
        });

        let responseSigned = false;

        if (headerObj["x-peer-sig"] !== undefined) {
            verifyPeerResponse({
                expectedResponderPeerId: serverPublicIdentity.id,
                expectedResponderPublicKey: serverPublicIdentity.publicKey,
                expectedCallerPeerId: paired.identityA.id,
                expectedLinkId: paired.link.linkId,
                expectedRequestNonce: signed.nonce,
                method: "GET",
                path,
                status: res.status,
                headers: headerObj,
                rawBody: rawBytes,
                clock: { now: () => clock.now() },
            });
            responseSigned = true;
        }

        const text = Buffer.from(rawBytes).toString("utf8");

        return {
            status: res.status,
            data: (text === "" ? {} : JSON.parse(text)) as T,
            signed: responseSigned,
        };
    };

    let closed = false;

    const close = async () => {
        if (closed) {
            return;
        }

        closed = true;
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await app.close();
        rmSync(root, { recursive: true, force: true });
    };

    return {
        root,
        dataDir,
        folderA,
        clock,
        app,
        server,
        baseUrl,
        ownerToken,
        owner,
        delivery,
        fauxCalls: faux.calls,
        pairIncoming,
        ownerPost,
        signedPeerGet,
        close,
    };
}

async function waitSubmission(app: PocketApp, submissionId: SubmissionId | string | undefined) {
    assert.ok(submissionId !== undefined, "submissionId must be defined");

    const id = (typeof submissionId === "string"
        ? Number(submissionId)
        : submissionId) as unknown as SubmissionId;
    const sub = await app.harness.submission(id, context);

    assert.ok(sub !== undefined, `submission ${String(submissionId)} must exist`);

    return sub.wait(context);
}

after(() => {
    cleanUp();
});

describe("M3 slice 3b.3a: live B-side peer lifecycle, provider veto, and bounded queue", () => {
    test("provider-boundary veto fails closed under delayed abortTask, failed abortTask, and beforeRequest storage error (real faux provider)", async () => {
        const delayedAbortLatch = createLatch();
        const toolLatch1 = createLatch();
        const toolLatch2 = createLatch();
        let onTool1Reached: (() => void) | undefined;
        let onTool2Reached: (() => void) | undefined;

        const fixture = await createFixture("provider-veto", async (call) => {
            if (call.lastRole === "toolResult") {
                return fauxAssistantMessage([fauxText("FORBIDDEN_POST_REVOKE_DISPATCH")]);
            }

            if (call.lastUserText.includes("DELAYED_ABORT_TURN")) {
                onTool1Reached?.();
                const outcome = await waitLatchOrAbort(toolLatch1, call.signal);

                if (outcome === "aborted") {
                    return fauxAssistantMessage([fauxText("")], { stopReason: "aborted" });
                }

                return fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })], {
                    stopReason: "toolUse",
                });
            }

            if (call.lastUserText.includes("FAILED_ABORT_TURN")) {
                onTool2Reached?.();
                const outcome = await waitLatchOrAbort(toolLatch2, call.signal);

                if (outcome === "aborted") {
                    return fauxAssistantMessage([fauxText("")], { stopReason: "aborted" });
                }

                return fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })], {
                    stopReason: "toolUse",
                });
            }

            if (call.lastUserText.includes("STORAGE_ERR_TURN")) {
                return fauxAssistantMessage([fauxText("FORBIDDEN_AFTER_STORAGE_ERROR")]);
            }

            return fauxAssistantMessage([fauxText(`ok:${call.lastUserText.slice(-30)}`)]);
        });

        const originalAbortTask = fixture.app.harness.abortTask.bind(fixture.app.harness);
        const originalSnapshot = fixture.app.harness.snapshot.bind(fixture.app.harness);

        try {
            const peer1 = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Veto Peer 1",
            );
            const peer2 = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Veto Peer 2",
            );
            const peer3 = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Veto Peer 3",
            );

            // 1. Delayed abortTask (> 50ms): hooks.each sees signal.aborted === false, yet the
            //    irrevocable provider-boundary veto MUST block the 2nd faux model call AND promote
            //    the surviving local follow-up!
            const { id: s1 } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Delayed Abort Session",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, s1)).model = FAUX_MODEL;
            }, context);

            let delayActive = false;

            fixture.app.harness.abortTask = (async (taskId, ctx) => {
                if (delayActive) {
                    await delayedAbortLatch.promise;
                }

                return originalAbortTask(taskId, ctx);
            }) as typeof fixture.app.harness.abortTask;

            const reached1 = new Promise<void>((resolve) => {
                onTool1Reached = resolve;
            });
            const msg1 = await fixture.delivery.sendMessage(peer1.caller(), {
                op: "message",
                sessionId: Number(s1),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "veto-delayed-0001"),
                payload: { text: "DELAYED_ABORT_TURN", mode: "followUp" },
            });

            await reached1;

            const localSurvivor1 = await fixture.app.commands.submit(s1, fixture.owner, {
                text: "LOCAL_SURVIVES_DELAYED_ABORT",
                requestId: ownRequest(fixture.owner.id, "local-delayed-1"),
                mode: "followUp",
            });

            delayActive = true;
            // Revoke peer1 directly (no bulk stop) so the turn reaches beforeTool -> beforeRequest!
            fixture.app.peerService()!.revokeIncomingLink(peer1.link.linkId);
            toolLatch1.release();

            const [settled1, settledLocal1] = await Promise.all([
                waitSubmission(fixture.app, msg1.result.submissionId),
                waitSubmission(fixture.app, localSurvivor1.submissionId),
            ]);

            assert.equal(settled1.status, "unanswered");
            assert.equal(settledLocal1.status, "done");
            assert.equal(
                fixture.fauxCalls.some((c) => c.lastRole === "toolResult"),
                false,
                "delayed abortTask must NEVER allow a post-revoke provider request to reach faux",
            );
            assert.ok(
                fixture.fauxCalls.some((c) =>
                    c.lastUserText.includes("LOCAL_SURVIVES_DELAYED_ABORT"),
                ),
                "surviving local follow-up must still execute after vetoed peer task",
            );

            delayActive = false;
            delayedAbortLatch.release();

            // 2. Failing abortTask (rejects immediately): ZERO provider requests reach faux,
            //    no unhandled rejection, and surviving local follow-up still executes!
            let failAbort = false;

            fixture.app.harness.abortTask = (async (taskId, ctx) => {
                if (failAbort) {
                    throw new Error("simulated abortTask failure");
                }

                return originalAbortTask(taskId, ctx);
            }) as typeof fixture.app.harness.abortTask;

            const { id: s2 } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Failed Abort Session",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, s2)).model = FAUX_MODEL;
            }, context);

            const reached2 = new Promise<void>((resolve) => {
                onTool2Reached = resolve;
            });
            const msg2 = await fixture.delivery.sendMessage(peer2.caller(), {
                op: "message",
                sessionId: Number(s2),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "veto-failed-0002"),
                payload: { text: "FAILED_ABORT_TURN", mode: "followUp" },
            });

            await reached2;

            const localSurvivor2 = await fixture.app.commands.submit(s2, fixture.owner, {
                text: "LOCAL_SURVIVES_FAILED_ABORT",
                requestId: ownRequest(fixture.owner.id, "local-failed-2"),
                mode: "followUp",
            });

            failAbort = true;
            fixture.app.peerService()!.revokeIncomingLink(peer2.link.linkId);
            toolLatch2.release();

            const [settled2, settledLocal2] = await Promise.all([
                waitSubmission(fixture.app, msg2.result.submissionId),
                waitSubmission(fixture.app, localSurvivor2.submissionId),
            ]);

            failAbort = false;
            assert.equal(settled2.status, "unanswered");
            assert.equal(settledLocal2.status, "done");
            assert.equal(
                fixture.fauxCalls.some((c) => c.lastRole === "toolResult"),
                false,
                "failed abortTask must NEVER allow a post-revoke provider request to reach faux",
            );
            assert.ok(
                fixture.fauxCalls.some((c) =>
                    c.lastUserText.includes("LOCAL_SURVIVES_FAILED_ABORT"),
                ),
            );

            // 3. Storage error inside beforeRequest fails closed at the provider boundary (zero faux calls)!
            const { id: s3 } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Storage Error BeforeRequest Session",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, s3)).model = FAUX_MODEL;
            }, context);

            let throwLiveOnce = true;

            fixture.app.harness.snapshot = (async (doc: unknown, ...rest: unknown[]) => {
                if (throwLiveOnce && doc === LiveDoc && rest[0] === s3) {
                    throwLiveOnce = false;

                    throw new Error("simulated LiveDoc snapshot fault");
                }

                return (originalSnapshot as (...args: unknown[]) => unknown)(doc, ...rest);
            }) as typeof fixture.app.harness.snapshot;

            const callsBeforeS3 = fixture.fauxCalls.length;
            const msg3 = await fixture.delivery.sendMessage(peer3.caller(), {
                op: "message",
                sessionId: Number(s3),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "veto-storage-err-0003"),
                payload: { text: "STORAGE_ERR_TURN", mode: "followUp" },
            });
            const settled3 = await waitSubmission(fixture.app, msg3.result.submissionId);

            assert.equal(settled3.status, "unanswered");
            assert.equal(
                fixture.fauxCalls.length,
                callsBeforeS3,
                "storage error inside beforeRequest must veto provider dispatch completely",
            );

            // 4. Synchronous re-check at provider boundary catches revocation AFTER beforeRequest granted permit!
            const peer4 = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Veto Peer 4",
            );
            const { id: s4 } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Post-Permit Revoke Veto Session",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, s4)).model = FAUX_MODEL;
            }, context);

            // Wrap models.streamSimple outside PocketApp's outer guard to simulate revocation
            // occurring right after beforeRequest returned an allowed permit (e.g. during LimitGate wait).
            const prevOuterStream = fixture.app.models.streamSimple.bind(fixture.app.models);
            let revokeOnceOnDispatch = true;

            fixture.app.models.streamSimple = (model, transcriptCtx, streamOpts) => {
                if (revokeOnceOnDispatch) {
                    revokeOnceOnDispatch = false;
                    fixture.app.peerService()!.revokeIncomingLink(peer4.link.linkId);
                }

                return prevOuterStream(model, transcriptCtx, streamOpts);
            };

            try {
                const callsBeforeS4 = fixture.fauxCalls.length;
                const msg4 = await fixture.delivery.sendMessage(peer4.caller(), {
                    op: "message",
                    sessionId: Number(s4),
                    operationKey: formatPeerOperationKey(
                        fixture.clock.now(),
                        "veto-post-permit-04",
                    ),
                    payload: { text: "POST_PERMIT_REVOKED_MUST_NOT_DISPATCH", mode: "followUp" },
                });
                const settled4 = await waitSubmission(fixture.app, msg4.result.submissionId);

                assert.equal(settled4.status, "unanswered");
                assert.equal(
                    fixture.fauxCalls.length,
                    callsBeforeS4,
                    "revocation after beforeRequest permit must still veto before faux provider dispatch",
                );
            } finally {
                fixture.app.models.streamSimple = prevOuterStream;
            }
        } finally {
            fixture.app.harness.abortTask = originalAbortTask;
            fixture.app.harness.snapshot = originalSnapshot;
            delayedAbortLatch.release();
            toolLatch1.release();
            toolLatch2.release();
            await fixture.close();
        }
    });

    test("bounded durable peer queue caps items/bytes per conversation and link, preserves replays, never consumes receipts or drops work on refusal, and works with Stop", async () => {
        const holdLatch = createLatch();
        const holdStopLatch = createLatch();
        let onHoldReached: (() => void) | undefined;
        let onHoldStopReached: (() => void) | undefined;
        const observedBatches: string[][] = [];

        const fixture = await createFixture(
            "bounded-queue",
            async (call) => {
                if (call.lastUserText.includes("HOLD_STOP_FULL")) {
                    onHoldStopReached?.();
                    const outcome = await waitLatchOrAbort(holdStopLatch, call.signal);

                    return fauxAssistantMessage(
                        [fauxText(outcome === "aborted" ? "" : "stop hold released")],
                        outcome === "aborted" ? { stopReason: "aborted" } : undefined,
                    );
                }

                if (call.lastUserText.includes("HOLD_BUSY")) {
                    onHoldReached?.();
                    await waitLatchOrAbort(holdLatch, call.signal);

                    return fauxAssistantMessage([fauxText("hold released")]);
                }

                const trailingUsers: string[] = [];

                for (let i = call.messages.length - 1; i >= 0; i--) {
                    const msg = call.messages[i]!;

                    if (msg.role === "assistant") {
                        break;
                    }

                    if (msg.role === "user") {
                        trailingUsers.unshift(extractText(msg.content));
                    }
                }

                observedBatches.push(trailingUsers);

                return fauxAssistantMessage([fauxText("batch done")]);
            },
            {
                peerQueueLimits: {
                    maxItemsPerConversation: 3,
                    maxItemsPerLink: 2,
                    maxBytesPerConversation: 2_000,
                    maxBytesPerLink: 1_000,
                    maxBatchScan: 1,
                },
            },
        );

        try {
            const linkA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Queue Link A",
            );
            const linkB = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Queue Link B",
            );
            const { id: cid } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Bounded Queue Session",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, cid)).model = FAUX_MODEL;
            }, context);

            const reached = new Promise<void>((resolve) => {
                onHoldReached = resolve;
            });
            const holdSub = await fixture.app.commands.submit(cid, fixture.owner, {
                text: "HOLD_BUSY",
                requestId: ownRequest(fixture.owner.id, "hold-q-1"),
            });

            await reached;

            // Enqueue 2 items from linkA (reaches maxItemsPerLink: 2).
            const kA1 = formatPeerOperationKey(fixture.clock.now(), "queue-a-item-0001");
            const kA2 = formatPeerOperationKey(fixture.clock.now(), "queue-a-item-0002");
            const kA3 = formatPeerOperationKey(fixture.clock.now(), "queue-a-item-0003");
            const mA1 = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: kA1,
                payload: { text: "QA_1", mode: "followUp" },
            });
            const mA2 = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: kA2,
                payload: { text: "QA_2", mode: "followUp" },
            });

            // 3rd item from linkA exceeds maxItemsPerLink -> 429 QUEUE_CAPACITY, NO receipt/rate consumed!
            const accountingBeforeRefusal = await fixture.delivery.admission.getLinkAccounting(
                linkA.link.linkId,
            );

            await assert.rejects(
                fixture.delivery.sendMessage(linkA.caller(), {
                    op: "message",
                    sessionId: Number(cid),
                    operationKey: kA3,
                    payload: { text: "QA_3_REFUSED", mode: "followUp" },
                }),
                { code: "QUEUE_CAPACITY", status: 429 },
            );

            const accountingAfterRefusal = await fixture.delivery.admission.getLinkAccounting(
                linkA.link.linkId,
            );

            assert.equal(
                accountingAfterRefusal.recentMessagesInHour,
                accountingBeforeRefusal.recentMessagesInHour,
                "refused enqueue must not consume hourly rate quota",
            );
            assert.equal(
                accountingAfterRefusal.receiptsCount,
                accountingBeforeRefusal.receiptsCount,
                "refused enqueue must not store or consume a receipt",
            );

            // Replay of already-accepted kA1 while queue is full MUST return the original receipt!
            const replayA1 = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: kA1,
                payload: { text: "QA_1", mode: "followUp" },
            });

            assert.equal(replayA1.status, "replayed");
            assert.equal(replayA1.result.submissionId, mA1.result.submissionId);

            // Byte cap on linkB: a single message > maxBytesPerLink (1000) is refused cleanly.
            const kBig = formatPeerOperationKey(fixture.clock.now(), "queue-b-big-0001");

            await assert.rejects(
                fixture.delivery.sendMessage(linkB.caller(), {
                    op: "message",
                    sessionId: Number(cid),
                    operationKey: kBig,
                    payload: { text: "X".repeat(1200), mode: "followUp" },
                }),
                { code: "QUEUE_CAPACITY", status: 429 },
            );

            // Valid item from linkB brings total conversation items to 3 (maxItemsPerConversation: 3).
            const kB1 = formatPeerOperationKey(fixture.clock.now(), "queue-b-item-0001");
            const kB2 = formatPeerOperationKey(fixture.clock.now(), "queue-b-item-0002");
            const mB1 = await fixture.delivery.sendMessage(linkB.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: kB1,
                payload: { text: "QB_1", mode: "followUp" },
            });

            // 2nd item from linkB exceeds maxItemsPerConversation (3) -> refused without dropping accepted work!
            await assert.rejects(
                fixture.delivery.sendMessage(linkB.caller(), {
                    op: "message",
                    sessionId: Number(cid),
                    operationKey: kB2,
                    payload: { text: "QB_2_REFUSED", mode: "followUp" },
                }),
                { code: "QUEUE_CAPACITY", status: 429 },
            );

            const queueBeforeDrain = await fixture.app.harness.snapshot(PeerQueueDoc, cid, context);

            assert.equal(
                queueBeforeDrain?.items.length,
                3,
                "all 3 accepted items must remain intact",
            );

            // Release hold -> bounded scan (maxBatchScan: 1) drains 3 separate single-item batches!
            holdLatch.release();

            const [sHold, sA1, sA2, sB1] = await Promise.all([
                waitSubmission(fixture.app, holdSub.submissionId),
                waitSubmission(fixture.app, mA1.result.submissionId),
                waitSubmission(fixture.app, mA2.result.submissionId),
                waitSubmission(fixture.app, mB1.result.submissionId),
            ]);

            assert.equal(sHold.status, "done");
            assert.equal(sA1.status, "done");
            assert.equal(sA2.status, "done");
            assert.equal(sB1.status, "done");
            assert.equal(
                observedBatches.length,
                3,
                "maxBatchScan=1 must cap each courier batch to 1 item",
            );
            assert.ok(observedBatches[0]![0]!.includes("QA_1"));
            assert.ok(observedBatches[1]![0]!.includes("QA_2"));
            assert.ok(observedBatches[2]![0]!.includes("QB_1"));

            // Verify kA3 (previously refused) is NOT consumed and succeeds now that queue space is free!
            const mA3Retry = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: kA3,
                payload: { text: "QA_3_NOW_ACCEPTED", mode: "followUp" },
            });

            assert.equal(mA3Retry.status, "executed");
            assert.equal(
                (await waitSubmission(fixture.app, mA3Retry.result.submissionId)).status,
                "done",
            );

            // Existing peer `stopSession` against a FULL bounded queue withdraws items and frees capacity!
            const { id: cid2 } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Stop Releases Bounded Queue",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, cid2)).model = FAUX_MODEL;
            }, context);

            const reachedStop = new Promise<void>((resolve) => {
                onHoldStopReached = resolve;
            });
            const holdStopSub = await fixture.app.commands.submit(cid2, fixture.owner, {
                text: "HOLD_STOP_FULL",
                requestId: ownRequest(fixture.owner.id, "hold-stop-full-1"),
            });

            await reachedStop;

            const qStop1 = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cid2),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "stop-full-q-0001"),
                payload: { text: "FULL_Q_1", mode: "followUp" },
            });
            const qStop2 = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cid2),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "stop-full-q-0002"),
                payload: { text: "FULL_Q_2", mode: "followUp" },
            });

            // 3rd enqueue is refused (maxItemsPerLink = 2).
            await assert.rejects(
                fixture.delivery.sendMessage(linkA.caller(), {
                    op: "message",
                    sessionId: Number(cid2),
                    operationKey: formatPeerOperationKey(fixture.clock.now(), "stop-full-q-0003"),
                    payload: { text: "FULL_Q_3_REFUSED", mode: "followUp" },
                }),
                { code: "QUEUE_CAPACITY", status: 429 },
            );

            // Peer Stop succeeds past queue cap, stops the run, withdraws BOTH queued peer items, and frees capacity!
            const stopCapSub = await fixture.delivery.stopSession(linkA.caller(), {
                op: "stop",
                sessionId: Number(cid2),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "stop-cap-check-0001"),
                payload: {},
            });

            assert.equal(stopCapSub.result.op, "stop");
            assert.equal(stopCapSub.result.stopped, true);
            assert.equal(stopCapSub.result.withdrawn, 2);
            assert.equal(
                (await waitSubmission(fixture.app, holdStopSub.submissionId)).status,
                "unanswered",
            );
            assert.equal(
                (await waitSubmission(fixture.app, qStop1.result.submissionId)).status,
                "unanswered",
            );
            assert.equal(
                (await waitSubmission(fixture.app, qStop2.result.submissionId)).status,
                "unanswered",
            );

            // Fresh message succeeds immediately after Stop freed the queue!
            const afterStopMsg = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cid2),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "stop-full-q-0003"),
                payload: { text: "AFTER_STOP_ACCEPTED", mode: "followUp" },
            });

            assert.equal(afterStopMsg.status, "executed");
            assert.equal(
                (await waitSubmission(fixture.app, afterStopMsg.result.submissionId)).status,
                "done",
            );
        } finally {
            holdLatch.release();
            holdStopLatch.release();
            await fixture.close();
        }
    });

    test("owner incoming-link revoke option on/off with distinct payers, replacement task protection, and one-way link preservation", async () => {
        const holdA = createLatch();
        const holdOrd = createLatch();
        const holdB = createLatch();
        const holdOffPeer = createLatch();
        const holdOffLocal = createLatch();
        const holdReplOld = createLatch();
        const holdReplNew = createLatch();
        const reached = new Map<string, () => void>();
        const waitReached = (tag: string) =>
            new Promise<void>((resolve) => {
                reached.set(tag, resolve);
            });

        const fixture = await createFixture("revoke-choice", async (call) => {
            for (const [tag, latch] of [
                ["HOLD_ORIGIN_A", holdA],
                ["HOLD_ORDINARY_LOCAL", holdOrd],
                ["HOLD_ORIGIN_B", holdB],
                ["HOLD_OFF_PEER_TOOL", holdOffPeer],
                ["HOLD_OFF_LOCAL_TOOL", holdOffLocal],
                ["HOLD_REPL_OLD", holdReplOld],
                ["HOLD_REPL_NEW", holdReplNew],
            ] as const) {
                if (call.lastRole === "user" && call.lastUserText.includes(tag)) {
                    reached.get(tag)?.();
                    const outcome = await waitLatchOrAbort(latch, call.signal);

                    if (outcome === "aborted") {
                        return fauxAssistantMessage([fauxText("")], { stopReason: "aborted" });
                    }

                    if (tag === "HOLD_OFF_PEER_TOOL" || tag === "HOLD_OFF_LOCAL_TOOL") {
                        return fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })], {
                            stopReason: "toolUse",
                        });
                    }

                    return fauxAssistantMessage([fauxText(`done:${tag}`)]);
                }
            }

            if (call.lastRole === "toolResult") {
                return fauxAssistantMessage([fauxText("tool-followup-done")]);
            }

            return fauxAssistantMessage([fauxText(`reply:${call.lastUserText.slice(-30)}`)]);
        });

        try {
            const linkA = fixture.pairIncoming(
                ceilingFromPreset("orchestrate", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Revoke Link A",
            );
            const linkB = fixture.pairIncoming(
                ceilingFromPreset("orchestrate", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Survivor Link B",
            );
            const linkOff = fixture.pairIncoming(
                ceilingFromPreset("orchestrate", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Revoke Off Link",
            );

            // Start 3 distinct sessions: linkA peerOrigin, ordinary local, linkB peerOrigin.
            const rA = waitReached("HOLD_ORIGIN_A");
            const startedA = await fixture.delivery.startSession(linkA.caller(), {
                op: "start",
                operationKey: formatPeerOperationKey(fixture.clock.now(), "rev-start-a-0001"),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "HOLD_ORIGIN_A",
                    worktree: false,
                },
            });
            const cidA = startedA.result.sessionId as unknown as ConversationId;

            await rA;

            const rOrd = waitReached("HOLD_ORDINARY_LOCAL");
            const { id: cidOrd } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Ordinary Local",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, cidOrd)).model = FAUX_MODEL;
            }, context);

            const ordSub = await fixture.app.commands.submit(cidOrd, fixture.owner, {
                text: "HOLD_ORDINARY_LOCAL",
                requestId: ownRequest(fixture.owner.id, "ord-local-1"),
            });

            await rOrd;

            const rB = waitReached("HOLD_ORIGIN_B");
            const startedB = await fixture.delivery.startSession(linkB.caller(), {
                op: "start",
                operationKey: formatPeerOperationKey(fixture.clock.now(), "rev-start-b-0001"),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "HOLD_ORIGIN_B",
                    worktree: false,
                },
            });
            const cidB = startedB.result.sessionId as unknown as ConversationId;

            await rB;

            // Queue BOTH a linkA message AND a local owner replacement message behind linkA's active run.
            const queuedPeerA = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cidA),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "rev-queued-a-0001"),
                payload: { text: "QUEUED_A_MUST_PRUNE", mode: "followUp" },
            });
            const queuedLocalReplacement = await fixture.app.commands.submit(cidA, fixture.owner, {
                text: "LOCAL_REPLACEMENT_MUST_RUN",
                requestId: ownRequest(fixture.owner.id, "local-repl-1"),
                mode: "followUp",
            });

            // Reject invalid body field on revoke route (400).
            const badRevoke = await fixture.ownerPost(
                `/api/peers/links/${linkA.link.linkId}/revoke`,
                { stopPeerOriginRuns: "yes" },
            );

            assert.equal(badRevoke.status, 400);

            // Default revoke (omitted body => stopPeerOriginRuns: true) via owner HTTP route!
            const revRes = await fixture.ownerPost<{
                ok: boolean;
                revoked: boolean;
                stopPeerOriginRuns: boolean;
                stoppedRuns: number;
            }>(`/api/peers/links/${linkA.link.linkId}/revoke`);

            assert.equal(revRes.status, 200);
            assert.equal(revRes.data.ok, true);
            assert.equal(revRes.data.revoked, true);
            assert.equal(revRes.data.stopPeerOriginRuns, true);
            assert.equal(revRes.data.stoppedRuns, 1);

            // linkA's active run aborts, linkA's queued item is pruned, local replacement runs!
            const [sA, sQueuedA, sRepl] = await Promise.all([
                waitSubmission(fixture.app, startedA.result.submissionId),
                waitSubmission(fixture.app, queuedPeerA.result.submissionId),
                waitSubmission(fixture.app, queuedLocalReplacement.submissionId),
            ]);

            assert.equal(sA.status, "unanswered");
            assert.equal(sA.reason, "aborted");
            assert.equal(sQueuedA.status, "unanswered");
            assert.equal(sQueuedA.reason, "aborted");
            assert.equal(
                sRepl.status,
                "done",
                "replacement local task on peerOrigin session must NOT be stopped",
            );

            // Ordinary local run and linkB peerOrigin run MUST STILL BE RUNNING until released!
            assert.equal(
                fixture.app.isBusy(cidOrd),
                true,
                "ordinary local run must not be aborted",
            );
            assert.equal(fixture.app.isBusy(cidB), true, "other-link run must not be aborted");
            holdOrd.release();
            holdB.release();
            assert.equal((await waitSubmission(fixture.app, ordSub.submissionId)).status, "done");
            assert.equal(
                (await waitSubmission(fixture.app, startedB.result.submissionId)).status,
                "done",
            );

            // Verify one-way invariant: server B has zero outgoing links.
            assert.equal(fixture.app.peerService()!.listOutgoingLinks().length, 0);

            // Now test `stopPeerOriginRuns: false` with TWO distinct payers in linkOff's peerOrigin sessions:
            //   1) Session 1: peer-paid run -> NOT bulk-aborted mid-flight, YET blocked at beforeTool & beforeRequest!
            //   2) Session 2: local-owner-paid run inside linkOff's peerOrigin session -> NOT aborted, completes tool + 2nd model call!
            const rOffPeer = waitReached("HOLD_OFF_PEER_TOOL");
            const sOffPeer = await fixture.delivery.startSession(linkOff.caller(), {
                op: "start",
                operationKey: formatPeerOperationKey(fixture.clock.now(), "rev-off-peer-0001"),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "HOLD_OFF_PEER_TOOL",
                    worktree: false,
                },
            });
            const cidOffPeer = sOffPeer.result.sessionId as unknown as ConversationId;

            await rOffPeer;

            // Create 2nd peerOrigin session for linkOff, let its start finish, then run a LOCAL owner tool turn there.
            const sOffSeed = await fixture.delivery.startSession(linkOff.caller(), {
                op: "start",
                operationKey: formatPeerOperationKey(fixture.clock.now(), "rev-off-seed-0001"),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "SEED_FOR_LOCAL_PAYER",
                    worktree: false,
                },
            });
            const cidOffLocal = sOffSeed.result.sessionId as unknown as ConversationId;

            assert.equal(
                (await waitSubmission(fixture.app, sOffSeed.result.submissionId)).status,
                "done",
            );

            const rOffLocal = waitReached("HOLD_OFF_LOCAL_TOOL");
            const localOnPeerOrigin = await fixture.app.commands.submit(
                cidOffLocal,
                fixture.owner,
                {
                    text: "HOLD_OFF_LOCAL_TOOL",
                    requestId: ownRequest(fixture.owner.id, "local-on-origin-1"),
                },
            );

            await rOffLocal;

            const queuedOffPeer = await fixture.delivery.sendMessage(linkOff.caller(), {
                op: "message",
                sessionId: Number(cidOffPeer),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "rev-off-queued-0001"),
                payload: { text: "QUEUED_OFF_MUST_PRUNE", mode: "followUp" },
            });

            // Revoke linkOff with `stopPeerOriginRuns: false`!
            const revOffRes = await fixture.ownerPost<{
                ok: boolean;
                revoked: boolean;
                stopPeerOriginRuns: boolean;
                stoppedRuns: number;
            }>(`/api/peers/links/${linkOff.link.linkId}/revoke`, { stopPeerOriginRuns: false });

            assert.equal(revOffRes.status, 200);
            assert.equal(revOffRes.data.revoked, true);
            assert.equal(revOffRes.data.stopPeerOriginRuns, false);
            assert.equal(revOffRes.data.stoppedRuns, 0);

            // Queued peer item MUST STILL be pruned immediately!
            const settledQueuedOff = await waitSubmission(
                fixture.app,
                queuedOffPeer.result.submissionId,
            );

            assert.equal(settledQueuedOff.status, "unanswered");
            assert.equal(settledQueuedOff.reason, "aborted");

            // Neither active run was bulk-aborted mid-flight!
            assert.equal(fixture.app.isBusy(cidOffPeer), true);
            assert.equal(fixture.app.isBusy(cidOffLocal), true);

            // Release both latches:
            // - local-paid run executes tool + 2nd model request and finishes `done`!
            // - peer-paid run is blocked at `beforeTool` AND vetoed before 2nd model request!
            const fauxCountBeforeRelease = fixture.fauxCalls.length;

            holdOffLocal.release();
            holdOffPeer.release();

            const [settledOffLocal, settledOffPeer] = await Promise.all([
                waitSubmission(fixture.app, localOnPeerOrigin.submissionId),
                waitSubmission(fixture.app, sOffPeer.result.submissionId),
            ]);

            assert.equal(
                settledOffLocal.status,
                "done",
                "local-paid run on peerOrigin session must complete when stopPeerOriginRuns=false",
            );
            assert.equal(
                settledOffPeer.status,
                "unanswered",
                "peer-paid run lacking authority cannot make another provider request even when stopPeerOriginRuns=false",
            );

            const peerEntries = await (
                await fixture.app.conversation(cidOffPeer)
            ).entries({}, 100, undefined, context);
            const peerToolTexts = peerEntries.items
                .filter((e) => ToolResultEntry.is(e))
                .map((e) => JSON.stringify(e.model ?? []));

            assert.ok(
                peerToolTexts.some((t) => t.includes("no longer authorized to run tools")),
                "revoked peer turn must block tools even with stopPeerOriginRuns=false",
            );

            // Only 1 post-release toolResult model request happened (the local-paid one, NEVER the peer-paid one)!
            const postReleaseToolCalls = fixture.fauxCalls
                .slice(fauxCountBeforeRelease)
                .filter((c) => c.lastRole === "toolResult");

            assert.equal(
                postReleaseToolCalls.length,
                1,
                "only the local-paid session may dispatch a post-tool provider request",
            );

            const spend = await fixture.app.harness.snapshot(SpendDoc, context);

            assert.ok((spend?.people[fixture.owner.id] ?? 0) > 0);
            assert.ok((spend?.people[linkB.principalId] ?? 0) > 0);

            // 3. Replacement task started before a delayed revoke `abortTask` lands is NEVER stopped!
            const linkRepl = fixture.pairIncoming(
                ceilingFromPreset("orchestrate", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Delayed Revoke Replacement Link",
            );
            const delayedRevokeLatch = createLatch();
            const originalAbort = fixture.app.harness.abortTask.bind(fixture.app.harness);
            let interceptTaskId: number | undefined;
            let onAbortIntercepted: (() => void) | undefined;

            fixture.app.harness.abortTask = (async (taskId, ctx) => {
                if (interceptTaskId !== undefined && Number(taskId) === interceptTaskId) {
                    onAbortIntercepted?.();
                    await delayedRevokeLatch.promise;
                }

                return originalAbort(taskId, ctx);
            }) as typeof fixture.app.harness.abortTask;

            try {
                const rOld = waitReached("HOLD_REPL_OLD");
                const replStart = await fixture.delivery.startSession(linkRepl.caller(), {
                    op: "start",
                    operationKey: formatPeerOperationKey(
                        fixture.clock.now(),
                        "rev-repl-start-0001",
                    ),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "HOLD_REPL_OLD",
                        worktree: false,
                    },
                });
                const cidRepl = replStart.result.sessionId as unknown as ConversationId;

                await rOld;

                const capturedOldTaskId = (
                    await fixture.app.harness.snapshot(LiveDoc, cidRepl, context)
                )?.run?.taskId;

                assert.ok(capturedOldTaskId !== undefined);
                interceptTaskId = Number(capturedOldTaskId);

                const abortIntercepted = new Promise<void>((resolve) => {
                    onAbortIntercepted = resolve;
                });
                const revokeInFlight = fixture.app.revokeIncomingPeerLink(linkRepl.link.linkId, {
                    stopPeerOriginRuns: true,
                });

                await abortIntercepted;

                // Let the old run finish and start a BRAND-NEW local replacement run BEFORE the delayed
                // revoke `abortTask(capturedOldTaskId)` resumes!
                holdReplOld.release();
                assert.equal(
                    (await waitSubmission(fixture.app, replStart.result.submissionId)).status,
                    "done",
                );

                const rNew = waitReached("HOLD_REPL_NEW");
                const replacementSub = await fixture.app.commands.submit(cidRepl, fixture.owner, {
                    text: "HOLD_REPL_NEW",
                    requestId: ownRequest(fixture.owner.id, "repl-new-after-old"),
                });

                await rNew;

                const replacementTaskId = (
                    await fixture.app.harness.snapshot(LiveDoc, cidRepl, context)
                )?.run?.taskId;

                assert.ok(
                    replacementTaskId !== undefined &&
                        Number(replacementTaskId) !== Number(capturedOldTaskId),
                );

                // Resume delayed revoke abort -> MUST NOT abort `replacementTaskId`!
                delayedRevokeLatch.release();
                await revokeInFlight;

                assert.equal(
                    fixture.app.isBusy(cidRepl),
                    true,
                    "delayed revoke abortTask on old task MUST NOT stop replacement task",
                );
                holdReplNew.release();
                assert.equal(
                    (await waitSubmission(fixture.app, replacementSub.submissionId)).status,
                    "done",
                );
            } finally {
                fixture.app.harness.abortTask = originalAbort;
                delayedRevokeLatch.release();
                holdReplOld.release();
                holdReplNew.release();
            }
        } finally {
            holdA.release();
            holdOrd.release();
            holdB.release();
            holdOffPeer.release();
            holdOffLocal.release();
            holdReplOld.release();
            holdReplNew.release();
            await fixture.close();
        }
    });

    test("narrow, automatic idle expiration without inbound calls, temporary disable (preserving replay state), storage fault, open polls, and clean shutdown", async () => {
        const holdOwn = createLatch();
        const holdOrd = createLatch();
        const holdModel2 = createLatch();
        const holdExpireQ = createLatch();
        const holdDisableQ = createLatch();
        const reached = new Map<string, () => void>();
        const waitReached = (tag: string) =>
            new Promise<void>((resolve) => {
                reached.set(tag, resolve);
            });
        let crashStartCommit2 = false;

        const fixture = await createFixture(
            "narrow-expire-disable-fault",
            async (call) => {
                for (const [tag, latch] of [
                    ["HOLD_OWN_S", holdOwn],
                    ["HOLD_ORD_S", holdOrd],
                    ["HOLD_M2_S", holdModel2],
                    ["HOLD_EXPIRE_Q", holdExpireQ],
                    ["HOLD_DISABLE_Q", holdDisableQ],
                ] as const) {
                    if (call.lastUserText.includes(tag)) {
                        reached.get(tag)?.();
                        await waitLatchOrAbort(latch, call.signal);

                        return fauxAssistantMessage([fauxText(`done:${tag}`)]);
                    }
                }

                return fauxAssistantMessage([fauxText(`ok:${call.lastUserText.slice(-30)}`)]);
            },
            {
                deliveryOptions: {
                    beforeStartInitialInput: () => {
                        if (crashStartCommit2) {
                            crashStartCommit2 = false;

                            throw new Error("simulated crash before commit 2");
                        }
                    },
                },
            },
        );

        const peerDir = join(fixture.dataDir, "x.pocket-peers");

        try {
            const linkA = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL, SECOND_MODEL],
                }),
                "Narrow Link A",
            );
            const linkB = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Survivor Link B",
            );

            // Seed 3 busy sessions:
            //   1) ownM1: peerOrigin=linkA, model=faux-1 (SURVIVES narrowing reach->own, models->[faux-1])
            //   2) ordM1: ordinary, model=faux-1 (INVALID for linkA after reach->own; VALID for linkB & local)
            //   3) ownM2: peerOrigin=linkA, model=faux-2 (INVALID for linkA after models->[faux-1])
            const rOwn = waitReached("HOLD_OWN_S");
            const sOwnStart = await fixture.delivery.startSession(linkA.caller(), {
                op: "start",
                operationKey: formatPeerOperationKey(fixture.clock.now(), "narrow-own-m1-0001"),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "HOLD_OWN_S",
                    worktree: false,
                },
            });
            const cidOwn = sOwnStart.result.sessionId as unknown as ConversationId;

            await rOwn;

            const rM2 = waitReached("HOLD_M2_S");
            const sM2Start = await fixture.delivery.startSession(linkA.caller(), {
                op: "start",
                operationKey: formatPeerOperationKey(fixture.clock.now(), "narrow-own-m2-0002"),
                payload: {
                    folder: "Project A",
                    model: SECOND_MODEL,
                    message: "HOLD_M2_S",
                    worktree: false,
                },
            });
            const cidM2 = sM2Start.result.sessionId as unknown as ConversationId;

            await rM2;

            const rOrd = waitReached("HOLD_ORD_S");
            const { id: cidOrd } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Ordinary Narrow Target",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, cidOrd)).model = FAUX_MODEL;
            }, context);

            const ordHold = await fixture.app.commands.submit(cidOrd, fixture.owner, {
                text: "HOLD_ORD_S",
                requestId: ownRequest(fixture.owner.id, "ord-hold-n1"),
            });

            await rOrd;

            // Queue peer items across all 3 sessions + a linkB item + local item on cidOrd.
            const qOwnValid = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cidOwn),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "narrow-q-own-valid"),
                payload: { text: "STILL_VALID_AFTER_NARROW", mode: "followUp" },
            });
            const qOrdInvalid = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cidOrd),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "narrow-q-ord-invalid"),
                payload: { text: "PRUNED_BY_REACH_NARROW", mode: "followUp" },
            });
            const qM2Invalid = await fixture.delivery.sendMessage(linkA.caller(), {
                op: "message",
                sessionId: Number(cidM2),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "narrow-q-m2-invalid"),
                payload: { text: "PRUNED_BY_MODEL_NARROW", mode: "followUp" },
            });
            const qLinkBSurvivor = await fixture.delivery.sendMessage(linkB.caller(), {
                op: "message",
                sessionId: Number(cidOrd),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "narrow-q-linkb-0001"),
                payload: { text: "LINKB_SURVIVES_LINKA_NARROW", mode: "followUp" },
            });
            const qLocalSurvivor = await fixture.app.commands.submit(cidOrd, fixture.owner, {
                text: "LOCAL_SURVIVES_LINKA_NARROW",
                requestId: ownRequest(fixture.owner.id, "local-surv-n1"),
                mode: "followUp",
            });

            // Also create a pending 2-commit start for linkA (will be retired when "start" scope is narrowed off!).
            crashStartCommit2 = true;
            await assert.rejects(
                fixture.delivery.startSession(linkA.caller(), {
                    op: "start",
                    operationKey: formatPeerOperationKey(fixture.clock.now(), "narrow-pend-start"),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "PENDING_START_RETIRED_BY_NARROW",
                        worktree: false,
                    },
                }),
                /simulated crash before commit 2/,
            );

            // Open live HTTP event long-polls for BOTH linkA and linkB!
            const cursorA = (
                await fixture.signedPeerGet<PeerEventsResponse>(linkA, "/peer/v1/events")
            ).data.nextCursor;
            const cursorB = (
                await fixture.signedPeerGet<PeerEventsResponse>(linkB, "/peer/v1/events")
            ).data.nextCursor;
            const pollA = fixture.signedPeerGet<{ code: string }>(
                linkA,
                "/peer/v1/events",
                `cursor=${encodeURIComponent(cursorA)}&waitMs=30000`,
            );
            const pollB = fixture.signedPeerGet<PeerEventsResponse>(
                linkB,
                "/peer/v1/events",
                `cursor=${encodeURIComponent(cursorB)}&waitMs=30000`,
            );

            await until(
                () => fixture.app.peerEvents()!.openPollerCount() === 2,
                "both open event polls registered",
            );

            // 1. NARROW linkA via owner route: reach -> "own", models -> [faux-1], remove "start" scope.
            const narrowedRes = await fixture.ownerPost(
                `/api/peers/links/${linkA.link.linkId}/narrow`,
                {
                    ceiling: {
                        ...linkA.link.ceiling,
                        scopes: ["list", "read", "message", "stop"],
                        reach: "own",
                        models: [ALLOWED_MODEL],
                    },
                },
            );

            assert.equal(narrowedRes.status, 200);

            // linkA's open poll aborts IMMEDIATELY with signed 403 GENERATION_MISMATCH!
            const pollAResult = await pollA;

            assert.equal(pollAResult.status, 403);
            assert.equal(pollAResult.signed, true);
            assert.equal(pollAResult.data.code, "GENERATION_MISMATCH");
            assert.equal(
                fixture.app.peerEvents()!.openPollerCount(linkB.link.linkId),
                1,
                "linkB's open poll must remain unaffected",
            );

            // Trigger an event visible to linkB -> linkB's poll wakes cleanly with 200!
            await fixture.app.commands.updateSession(cidOrd, fixture.owner, {
                title: "Renamed For Link B Poll",
            });
            const pollBResult = await pollB;

            assert.equal(pollBResult.status, 200);
            assert.equal(pollBResult.signed, true);
            assert.ok(pollBResult.data.events.some((e) => e.sessionId === Number(cidOrd)));

            // ONLY linkA's invalid queued items were pruned immediately!
            const [sOrdInv, sM2Inv] = await Promise.all([
                waitSubmission(fixture.app, qOrdInvalid.result.submissionId),
                waitSubmission(fixture.app, qM2Invalid.result.submissionId),
            ]);

            assert.equal(sOrdInv.status, "unanswered");
            assert.equal(sOrdInv.reason, "aborted");
            assert.equal(sM2Inv.status, "unanswered");
            assert.equal(sM2Inv.reason, "aborted");

            // linkA's pending start was promptly retired (cancelled) without needing a manual recovery call!
            const pendingAfterNarrow = await fixture.delivery.admission.listPendingReceipts();

            assert.equal(
                pendingAfterNarrow.filter((p) => p.linkId === linkA.link.linkId).length,
                0,
                "narrowing off start scope must promptly retire pending start receipt",
            );

            // Release holds: STILL-VALID linkA item on cidOwn, linkB item, and local item MUST ALL SUCCEED!
            holdOwn.release();
            holdOrd.release();
            holdModel2.release();

            const [sOwnStartDone, sOwnValidDone, sOrdDone, sLinkBDone, sLocalDone] =
                await Promise.all([
                    waitSubmission(fixture.app, sOwnStart.result.submissionId),
                    waitSubmission(fixture.app, qOwnValid.result.submissionId),
                    waitSubmission(fixture.app, ordHold.submissionId),
                    waitSubmission(fixture.app, qLinkBSurvivor.result.submissionId),
                    waitSubmission(fixture.app, qLocalSurvivor.submissionId),
                ]);

            assert.equal(sOwnStartDone.status, "done");
            assert.equal(
                sOwnValidDone.status,
                "done",
                "still-valid queued item for narrowed link MUST survive and complete",
            );
            assert.equal(sOrdDone.status, "done");
            assert.equal(sLinkBDone.status, "done");
            assert.equal(sLocalDone.status, "done");
            await waitSubmission(fixture.app, sM2Start.result.submissionId);

            // 2. AUTOMATIC IDLE EXPIRATION WITHOUT WAITING FOR THE NEXT INBOUND CALL!
            // Create a fresh linkC (for expiry) and keep linkB touched halfway so only linkC expires.
            const linkC = fixture.pairIncoming(
                ceilingFromPreset("drive", {
                    folders: ["Project A"],
                    models: [ALLOWED_MODEL],
                }),
                "Expiring Link C",
            );

            // Create a pending start for linkC before advancing the clock.
            crashStartCommit2 = true;
            await assert.rejects(
                fixture.delivery.startSession(linkC.caller(), {
                    op: "start",
                    operationKey: formatPeerOperationKey(fixture.clock.now(), "expire-pend-start"),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "EXPIRE_PENDING_START",
                        worktree: false,
                    },
                }),
                /simulated crash before commit 2/,
            );

            // Queue BOTH a linkC item AND a surviving local owner item while cidOrd is busy!
            const rExpHold = waitReached("HOLD_EXPIRE_Q");
            const expHoldSub = await fixture.app.commands.submit(cidOrd, fixture.owner, {
                text: "HOLD_EXPIRE_Q",
                requestId: ownRequest(fixture.owner.id, "exp-hold-1"),
            });

            await rExpHold;

            const qExpireLinkC = await fixture.delivery.sendMessage(linkC.caller(), {
                op: "message",
                sessionId: Number(cidOrd),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "expire-queued-c-0001"),
                payload: { text: "PRUNED_ON_IDLE_EXPIRY", mode: "followUp" },
            });
            const qExpireLocal = await fixture.app.commands.submit(cidOrd, fixture.owner, {
                text: "LOCAL_SURVIVES_IDLE_EXPIRY",
                requestId: ownRequest(fixture.owner.id, "exp-local-surv-1"),
                mode: "followUp",
            });

            // Open a live HTTP event long-poll for linkC.
            const cursorC = (
                await fixture.signedPeerGet<PeerEventsResponse>(linkC, "/peer/v1/events")
            ).data.nextCursor;
            const pollC = fixture.signedPeerGet<{ code: string }>(
                linkC,
                "/peer/v1/events",
                `cursor=${encodeURIComponent(cursorC)}&waitMs=30000`,
            );

            await until(
                () => fixture.app.peerEvents()!.openPollerCount(linkC.link.linkId) === 1,
                "linkC poll registered",
            );

            // Advance 15 days and touch linkB so linkB stays fresh while linkC ages toward 30d.
            const halfExpiryMs = Math.floor(IDLE_LINK_EXPIRY_MS / 2);

            fixture.clock.advance(halfExpiryMs);
            assert.equal(
                (await fixture.signedPeerGet<PeerEventsResponse>(linkB, "/peer/v1/events")).status,
                200,
            );
            assert.equal(fixture.app.peerService()!.hasScheduledExpiryTimer(), true);

            // Advance past IDLE_LINK_EXPIRY_MS -> single bounded idle-expiry timer fires AUTOMATICALLY
            // with ZERO inbound calls for linkC!
            fixture.clock.advance(IDLE_LINK_EXPIRY_MS - halfExpiryMs + 2);

            // linkC's open poll MUST abort immediately with signed 401 INVALID_SIGNATURE!
            const pollCResult = await pollC;

            assert.equal(pollCResult.status, 401);
            assert.equal(pollCResult.signed, true);
            assert.equal(pollCResult.data.code, "INVALID_SIGNATURE");

            await fixture.app.flushPeerLifecycle();

            // linkC's queued item was pruned immediately; local hold & queued local item survive!
            const settledExpireC = await waitSubmission(
                fixture.app,
                qExpireLinkC.result.submissionId,
            );

            assert.equal(settledExpireC.status, "unanswered");
            assert.equal(settledExpireC.reason, "aborted");
            holdExpireQ.release();
            assert.equal(
                (await waitSubmission(fixture.app, expHoldSub.submissionId)).status,
                "done",
            );
            assert.equal(
                (await waitSubmission(fixture.app, qExpireLocal.submissionId)).status,
                "done",
            );

            // linkC's pending start was promptly retired; linkB is STILL active!
            const pendingAfterExpiry = await fixture.delivery.admission.listPendingReceipts();

            assert.equal(
                pendingAfterExpiry.filter((p) => p.linkId === linkC.link.linkId).length,
                0,
                "idle expiry timer must promptly retire expired link's pending start",
            );
            assert.ok(
                fixture.app.peerService()!.getIncomingLink(linkB.link.linkId) !== undefined,
                "fresh linkB must remain active",
            );
            assert.ok(
                fixture.app
                    .readPeerAudit(50)
                    .some((r) => r.event === "link.expired" && r.linkId === linkC.link.linkId),
            );

            // 3. TEMPORARY DISABLE & RE-ENABLE: aborts open polls, clears expiry timer, preserves
            //    replay state & non-expired pending start without discarding them!
            const replayKey = formatPeerOperationKey(fixture.clock.now(), "disable-replay-keep");
            const keepMsg = await fixture.delivery.sendMessage(linkB.caller(), {
                op: "message",
                sessionId: Number(cidOrd),
                operationKey: replayKey,
                payload: { text: "KEEP_RECEIPT_ACROSS_DISABLE", mode: "followUp" },
            });

            assert.equal(
                (await waitSubmission(fixture.app, keepMsg.result.submissionId)).status,
                "done",
            );

            crashStartCommit2 = true;
            await assert.rejects(
                fixture.delivery.startSession(linkB.caller(), {
                    op: "start",
                    operationKey: formatPeerOperationKey(fixture.clock.now(), "disable-pend-keep"),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "SURVIVES_TEMP_DISABLE",
                        worktree: false,
                    },
                }),
                /simulated crash before commit 2/,
            );

            const pendingBeforeDisable = await fixture.delivery.admission.listPendingReceipts();

            assert.equal(pendingBeforeDisable.length, 1);

            const pendingStartCid = pendingBeforeDisable[0]!.pending
                .sessionId as unknown as ConversationId;

            // Queue a linkB item AND a surviving local item while cidOrd is busy before disable!
            const rDisHold = waitReached("HOLD_DISABLE_Q");
            const disHoldSub = await fixture.app.commands.submit(cidOrd, fixture.owner, {
                text: "HOLD_DISABLE_Q",
                requestId: ownRequest(fixture.owner.id, "dis-hold-1"),
            });

            await rDisHold;

            const qDisableLinkB = await fixture.delivery.sendMessage(linkB.caller(), {
                op: "message",
                sessionId: Number(cidOrd),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "disable-queued-b-0001"),
                payload: { text: "PRUNED_ON_DISABLE", mode: "followUp" },
            });
            const qDisableLocal = await fixture.app.commands.submit(cidOrd, fixture.owner, {
                text: "LOCAL_SURVIVES_DISABLE",
                requestId: ownRequest(fixture.owner.id, "dis-local-surv-1"),
                mode: "followUp",
            });

            await new Promise((resolve) => setImmediate(resolve));

            const cursorB2 = (
                await fixture.signedPeerGet<PeerEventsResponse>(linkB, "/peer/v1/events")
            ).data.nextCursor;
            const pollBDisable = fixture.signedPeerGet(
                linkB,
                "/peer/v1/events",
                `cursor=${encodeURIComponent(cursorB2)}&waitMs=30000`,
            );

            await until(
                () => fixture.app.peerEvents()!.openPollerCount(linkB.link.linkId) === 1,
                "linkB poll registered before disable",
            );

            const disableRes = await fixture.ownerPost("/api/peers/disable");

            assert.equal(disableRes.status, 200);
            assert.equal((await pollBDisable).status, 404);
            assert.equal(
                fixture.clock.pendingTimerCount(),
                0,
                "disable must clear idle-expiry timer",
            );

            // Queued peer item pruned immediately on disable while local work survives!
            const settledDisB = await waitSubmission(
                fixture.app,
                qDisableLinkB.result.submissionId,
            );

            assert.equal(settledDisB.status, "unanswered");
            assert.equal(settledDisB.reason, "aborted");
            holdDisableQ.release();
            assert.equal(
                (await waitSubmission(fixture.app, disHoldSub.submissionId)).status,
                "done",
            );
            assert.equal(
                (await waitSubmission(fixture.app, qDisableLocal.submissionId)).status,
                "done",
            );

            // Pending start & PeerAdmissionDoc receipt MUST still be intact after temporary disable!
            const admissionWhileDisabled = await fixture.app.harness.snapshot(
                PeerAdmissionDoc,
                context,
            );

            assert.ok(
                admissionWhileDisabled !== undefined &&
                    Object.keys(admissionWhileDisabled.links[linkB.link.linkId]?.receipts ?? {})
                        .length >= 2,
                "temporary disable must NOT discard durable replay/receipt state",
            );
            assert.ok(
                (await fixture.app.harness.snapshot(PeerStartInputDoc, pendingStartCid, context))
                    ?.pending !== undefined,
                "temporary disable must NOT discard pending start work item",
            );

            // Re-enable via owner HTTP route: recovers pending start & replays old receipt!
            const enableRes = await fixture.ownerPost("/api/peers/enable");

            assert.equal(enableRes.status, 200);
            assert.equal(fixture.app.peerService()!.hasScheduledExpiryTimer(), true);
            assert.equal(
                (await fixture.delivery.admission.listPendingReceipts()).length,
                0,
                "re-enable must recover deferred pending start",
            );

            const replayedAfterReenable = await fixture.delivery.sendMessage(linkB.caller(), {
                op: "message",
                sessionId: Number(cidOrd),
                operationKey: replayKey,
                payload: { text: "KEEP_RECEIPT_ACROSS_DISABLE", mode: "followUp" },
            });

            assert.equal(replayedAfterReenable.status, "replayed");
            assert.equal(replayedAfterReenable.result.submissionId, keepMsg.result.submissionId);

            // Wait for recovered pending start run to settle so its `run.ended` event does not
            // immediately wake `pollBFault` before it registers as an open poller.
            await until(() => !fixture.app.isBusy(pendingStartCid), "recovered pending start idle");
            await new Promise((resolve) => setImmediate(resolve));

            // 4. STORAGE FAULT: aborts open polls immediately with signed 503, clears timer, fails closed!
            const cursorB3 = (
                await fixture.signedPeerGet<PeerEventsResponse>(linkB, "/peer/v1/events")
            ).data.nextCursor;
            const pollBFault = fixture.signedPeerGet<{ code: string }>(
                linkB,
                "/peer/v1/events",
                `cursor=${encodeURIComponent(cursorB3)}&waitMs=30000`,
            );

            await until(
                () => fixture.app.peerEvents()!.openPollerCount(linkB.link.linkId) === 1,
                "linkB poll registered before storage fault",
            );

            chmodSync(peerDir, 0o500);

            try {
                await assert.rejects(
                    fixture.app.narrowIncomingPeerLink(linkB.link.linkId, {
                        ...linkB.link.ceiling,
                        reach: "own",
                    }),
                    { code: "STORAGE_DAMAGED", status: 503 },
                );

                assert.equal(fixture.app.peerService()!.storageFaulted, true);
                assert.equal(fixture.app.peerService()!.hasScheduledExpiryTimer(), false);

                const faultPollResult = await pollBFault;

                assert.equal(faultPollResult.status, 503);
                assert.equal(faultPollResult.signed, true);
                assert.equal(faultPollResult.data.code, "STORAGE_DAMAGED");

                // New peer mutation while storage-faulted fails closed with 503 STORAGE_DAMAGED!
                await assert.rejects(
                    fixture.delivery.sendMessage(linkB.caller(), {
                        op: "message",
                        sessionId: Number(cidOrd),
                        operationKey: formatPeerOperationKey(
                            fixture.clock.now(),
                            "fault-refused-0001",
                        ),
                        payload: { text: "MUST_REFUSE_ON_FAULT", mode: "followUp" },
                    }),
                    { code: "STORAGE_DAMAGED", status: 503 },
                );
            } finally {
                chmodSync(peerDir, 0o700);
            }

            // Recover cleanly via disable + enable and verify clean shutdown aborts an open poll & clears timer!
            fixture.app.disablePeers();
            await fixture.app.flushPeerLifecycle();
            fixture.app.enablePeers();
            assert.equal(fixture.app.peerService()!.hasScheduledExpiryTimer(), true);

            const cursorB4 = (
                await fixture.signedPeerGet<PeerEventsResponse>(linkB, "/peer/v1/events")
            ).data.nextCursor;
            const shutdownController = new AbortController();
            const pollShutdown = fixture
                .signedPeerGet(
                    linkB,
                    "/peer/v1/events",
                    `cursor=${encodeURIComponent(cursorB4)}&waitMs=30000`,
                    shutdownController.signal,
                )
                .catch(() => ({ status: 0, data: {}, signed: false }));

            await until(
                () => fixture.app.peerEvents()!.openPollerCount(linkB.link.linkId) === 1,
                "linkB poll registered before clean shutdown",
            );

            const feedRef = fixture.app.peerEvents()!;

            await fixture.close();
            shutdownController.abort();
            await pollShutdown;
            assert.equal(feedRef.openPollerCount(), 0, "shutdown must clear all open event polls");
            assert.equal(
                fixture.clock.pendingTimerCount(),
                0,
                "shutdown must clear the idle-expiry timer cleanly",
            );
        } finally {
            try {
                chmodSync(peerDir, 0o700);
            } catch {
                // Ignore if already removed by clean shutdown above.
            }

            holdOwn.release();
            holdOrd.release();
            holdModel2.release();
            holdExpireQ.release();
            holdDisableQ.release();
            await fixture.close().catch(() => {});
        }
    });

    test("signed POST /peer/v1/unlink revokes key, aborts open poll, prunes queued work, and retires pending start without bulk-stopping unrelated local runs", async () => {
        const holdLatch = createLatch();
        let onHoldReached: (() => void) | undefined;
        let crashStartCommit2 = false;

        const fixture = await createFixture(
            "signed-unlink",
            async (call) => {
                if (call.lastUserText.includes("UNLINK_LOCAL_HOLD")) {
                    onHoldReached?.();
                    await waitLatchOrAbort(holdLatch, call.signal);

                    return fauxAssistantMessage([fauxText("local survived unlink")]);
                }

                return fauxAssistantMessage([fauxText("ok")]);
            },
            {
                deliveryOptions: {
                    beforeStartInitialInput: () => {
                        if (crashStartCommit2) {
                            crashStartCommit2 = false;

                            throw new Error("simulated crash before commit 2");
                        }
                    },
                },
            },
        );

        try {
            // Link WITHOUT "stop" scope to verify /peer/v1/unlink cannot bulk-stop B's owner's local run.
            const linkNoStop = fixture.pairIncoming(
                {
                    ...ceilingFromPreset("drive", {
                        folders: ["Project A"],
                        models: [ALLOWED_MODEL],
                    }),
                    scopes: ["list", "read", "start", "message"],
                },
                "Unlink No-Stop Peer",
            );
            const { id: cid } = await fixture.app.commands.createSession(fixture.owner, {
                cwd: fixture.folderA,
                title: "Owner Running During Unlink",
            });

            await fixture.app.harness.commit(async (tx) => {
                (await tx.doc(AgentDoc, cid)).model = FAUX_MODEL;
            }, context);

            const reached = new Promise<void>((resolve) => {
                onHoldReached = resolve;
            });
            const localRun = await fixture.app.commands.submit(cid, fixture.owner, {
                text: "UNLINK_LOCAL_HOLD",
                requestId: ownRequest(fixture.owner.id, "unlink-local-1"),
            });

            await reached;

            const queuedPeer = await fixture.delivery.sendMessage(linkNoStop.caller(), {
                op: "message",
                sessionId: Number(cid),
                operationKey: formatPeerOperationKey(fixture.clock.now(), "unlink-queued-0001"),
                payload: { text: "PRUNED_ON_UNLINK", mode: "followUp" },
            });

            crashStartCommit2 = true;
            await assert.rejects(
                fixture.delivery.startSession(linkNoStop.caller(), {
                    op: "start",
                    operationKey: formatPeerOperationKey(fixture.clock.now(), "unlink-pend-0001"),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "RETIRED_ON_UNLINK",
                        worktree: false,
                    },
                }),
                /simulated crash before commit 2/,
            );

            const cursor = (
                await fixture.signedPeerGet<PeerEventsResponse>(linkNoStop, "/peer/v1/events")
            ).data.nextCursor;
            const openPoll = fixture.signedPeerGet<{ code: string }>(
                linkNoStop,
                "/peer/v1/events",
                `cursor=${encodeURIComponent(cursor)}&waitMs=30000`,
            );

            await until(
                () => fixture.app.peerEvents()!.openPollerCount(linkNoStop.link.linkId) === 1,
                "open poll registered before unlink",
            );

            // Send signed POST /peer/v1/unlink from peer A!
            const signedUnlink = signPeerRequest({
                identity: linkNoStop.identityA,
                targetPeerId: fixture.app.peerService()!.publicIdentity().id,
                linkId: linkNoStop.link.linkId,
                role: "person",
                method: "POST",
                path: "/peer/v1/unlink",
                rawBody: new Uint8Array(0),
                clock: { now: () => fixture.clock.now() },
            });
            const unlinkRes = await fetch(`${fixture.baseUrl}/peer/v1/unlink`, {
                method: "POST",
                headers: signedUnlink.headers,
            });

            assert.equal(unlinkRes.status, 200);
            assert.deepEqual(await unlinkRes.json(), { ok: true, unlinked: true });

            // Open poll aborts immediately with signed 401!
            const pollRes = await openPoll;

            assert.equal(pollRes.status, 401);
            assert.equal(pollRes.signed, true);

            // Queued peer item pruned immediately, pending start retired!
            const settledPeer = await waitSubmission(fixture.app, queuedPeer.result.submissionId);

            assert.equal(settledPeer.status, "unanswered");
            assert.equal(settledPeer.reason, "aborted");
            assert.equal((await fixture.delivery.admission.listPendingReceipts()).length, 0);

            // Owner's local run is STILL running and completes cleanly!
            assert.equal(fixture.app.isBusy(cid), true);
            holdLatch.release();
            assert.equal((await waitSubmission(fixture.app, localRun.submissionId)).status, "done");
        } finally {
            holdLatch.release();
            await fixture.close();
        }
    });
});
