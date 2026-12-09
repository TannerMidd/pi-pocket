/**
 * Targeted deterministic acceptance tests at the intersection of Remote Machines (SSH + Paired Peers
 * + One-Way Reporting #537) and Delegation (Provenance + Step 2 Plans #530).
 *
 * Fixture disclosure:
 * - Uses only isolated synthetic owners/guests, scripted faux models (`faux/faux-1`), disposable
 *   workspaces, a pair of local loopback servers (`127.0.0.1:0`), and a disposable loopback `sshd`.
 * - Zero real machines, tailnet, external hosts, signed-in connectors, live profiles, or model keys.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { DelegationDoc, PeerWorkerProxiesDoc, RequestRefsDoc } from "../src/server/docs.ts";
import { isUserEntryKind } from "../src/server/entry-format.ts";
import { MachineConnections } from "../src/server/extensions/remote-machines/connections.ts";
import { createHandler } from "../src/server/http.ts";
import {
    createNodePeerTransport,
    encodePeerReportPayload,
    PEER_REPORTS_PATH,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
} from "../src/server/peers/index.ts";
import { cleanUp, fakeTab, home, owner, root, scriptedModel, until } from "./helpers.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const context = BACKGROUND_CONTEXT;
const ALLOWED_MODEL = "faux/faux-1";
const currentUser = userInfo().username;
const { fixture: sshFixture, skip: sshSkip } = await startSshdOrSkip({ baseDir: root });

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(root, `${prefix}-`));

    tempDirs.push(dir);

    return dir;
}

after(async () => {
    await sshFixture?.stop();

    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

function extractMessageText(message: Record<string, unknown> | undefined): string {
    if (message === undefined) {
        return "";
    }

    if (typeof message.content === "string") {
        return message.content;
    }

    if (!Array.isArray(message.content)) {
        return "";
    }

    return (message.content as { type?: string; text?: string }[])
        .flatMap((part) =>
            part.type === "text" && typeof part.text === "string" ? [part.text] : [],
        )
        .join("");
}

interface ToolCallSpec {
    readonly name: string;
    readonly arguments: Record<string, JsonValue | undefined>;
}

interface ToolDriverResult {
    readonly toolName: string;
    readonly text: string;
    readonly isError: boolean;
    readonly details: unknown;
}

function makeToolDriverModel() {
    const pendingByTag = new Map<string, { call: ToolCallSpec; toolCallId: string }>();
    const resultsByCallId = new Map<string, ToolDriverResult>();
    const seenPrompts: string[] = [];
    let callSeq = 0;

    const model = scriptedModel((ctx) => {
        const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
        const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
        const tail = messages.slice(lastAssistantIdx + 1);
        let sawToolResult = false;

        for (const msg of tail) {
            if (msg.role === "toolResult") {
                sawToolResult = true;
                const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";

                if (toolCallId !== "") {
                    resultsByCallId.set(toolCallId, {
                        toolName: typeof msg.toolName === "string" ? msg.toolName : "",
                        text: extractMessageText(msg),
                        isError: msg.isError === true,
                        details: msg.details,
                    });
                }
            }
        }

        if (sawToolResult) {
            return fauxAssistantMessage([fauxText("tool-done")]);
        }

        const promptText = tail
            .filter((m) => m.role === "user")
            .map((m) => extractMessageText(m))
            .join("\n");

        seenPrompts.push(promptText);

        for (const [tag, entry] of pendingByTag.entries()) {
            if (promptText.includes(tag)) {
                pendingByTag.delete(tag);

                return fauxAssistantMessage(
                    [
                        fauxToolCall(
                            entry.call.name,
                            entry.call.arguments as { [key: string]: JsonValue },
                            {
                                id: entry.toolCallId,
                            },
                        ),
                    ],
                    { stopReason: "toolUse" },
                );
            }
        }

        return fauxAssistantMessage([fauxText("idle-reply")]);
    });

    const invoke = async (
        app: PocketApp,
        sessionId: ConversationId,
        user: ReturnType<typeof owner>,
        call: ToolCallSpec,
        promptPrefix = "Execute",
    ): Promise<ToolDriverResult> => {
        callSeq += 1;
        const tag = `[[CALL-${String(callSeq)}]]`;
        const toolCallId = `tc-${String(callSeq)}`;

        pendingByTag.set(tag, { call, toolCallId });
        const { submissionId } = await app.commands.submit(sessionId, user, {
            text: `${promptPrefix} ${tag}`,
            requestId: `req-call-${String(callSeq)}`,
        });

        await (await app.harness.submission(submissionId, context))!.wait(context);
        await until(() => resultsByCallId.has(toolCallId), `tool result ${toolCallId}`, 10_000);

        return resultsByCallId.get(toolCallId)!;
    };

    return { model, invoke, seenPrompts };
}

interface SpyTransport {
    readonly transport: PeerTransport;
    readonly requests: { method: string; path: string; body: string }[];
    clear(): void;
}

function makeSpyTransport(): SpyTransport {
    const base = createNodePeerTransport();
    const requests: { method: string; path: string; body: string }[] = [];

    return {
        requests,
        clear() {
            requests.length = 0;
        },
        transport: {
            async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
                requests.push({
                    method: req.method,
                    path: req.path,
                    body: Buffer.from(req.rawBody).toString("utf8"),
                });

                return base.send(req);
            },
        },
    };
}

interface DisposableNode {
    readonly app: PocketApp;
    readonly server: Server;
    readonly origin: string;
    readonly dataDir: string;
    readonly workDir: string;
    readonly ownerToken: string;
    close(): Promise<void>;
}

async function openNode(
    label: string,
    model: ReturnType<typeof scriptedModel>,
    options: {
        peerTransport?: PeerTransport;
        allowLoopbackHttp?: boolean;
        onUserPrompt?: (prompt: string) => void;
    } = {},
): Promise<DisposableNode> {
    const dataDir = makeTempDir(`${label}-data`);
    const workDir = makeTempDir(`${label}-work`);
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: workDir,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        ...(options.peerTransport === undefined ? {} : { peerTransport: options.peerTransport }),
        peerWorkerFollowOptions: {
            pollWaitMs: 300,
            backoffBaseMs: 50,
            backoffMaxMs: 200,
            holdMs: 50,
        },
        peerReportSenderOptions: {
            retryBaseMs: 50,
            retryMaxMs: 150,
            maxAttempts: 4,
            timeoutMs: 3_000,
        },
    });
    const me = owner(app);

    await app.setExtensionEnabled(me, "agent-teams.ts", true);
    await app.setExtensionEnabled(me, "tool-search.ts", false);
    app.enablePeers();
    app.setDefaultModel(me, { provider: "faux", modelId: "faux-1" });
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer(handler);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    assert.ok(address && typeof address === "object");
    const origin = `http://127.0.0.1:${String(address.port)}`;
    const ownerToken = app.config.ownerToken;

    return {
        app,
        server,
        origin,
        dataDir,
        workDir,
        ownerToken,
        async close() {
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close();
        },
    };
}

async function apiJson(
    origin: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
    const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            ...(method === "GET" ? {} : { "x-pocket": "1" }),
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};

    try {
        parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
        parsed = { raw: text };
    }

    return { status: response.status, json: parsed };
}

async function pairNodes(
    nodeA: DisposableNode,
    nodeB: DisposableNode,
    options: { allowWorktree?: boolean; name?: string } = {},
): Promise<{ linkIdA: string; linkIdB: string; machineName: string }> {
    const repoDir = join(nodeB.workDir, "repo");
    const otherDir = join(nodeB.workDir, "other");

    mkdirSync(repoDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    const offerRes = await apiJson(nodeB.origin, nodeB.ownerToken, "POST", "/api/peers/offers", {
        endpoint: nodeB.origin,
        preset: "orchestrate",
        folderBindings: { repo: repoDir, other: otherDir },
        overrides: {
            models: [ALLOWED_MODEL],
            folders: ["repo", "other"],
            allowAgents: true,
            allowWorktree: options.allowWorktree === true,
        },
    });

    assert.equal(offerRes.status, 201, JSON.stringify(offerRes.json));
    const pairingString = String(offerRes.json.pairingString);
    const pairRes = await apiJson(
        nodeA.origin,
        nodeA.ownerToken,
        "POST",
        "/api/peers/outgoing/pair",
        {
            pairingString,
            agentsEnabled: true,
        },
    );

    assert.equal(pairRes.status, 201, JSON.stringify(pairRes.json));
    const linkObj = pairRes.json.link as { linkId: string; peerName: string };
    const linkIdA = String(linkObj.linkId);
    const machineName = String(linkObj.peerName);

    const confirmRes = await apiJson(
        nodeB.origin,
        nodeB.ownerToken,
        "POST",
        `/api/peers/pending/${encodeURIComponent(linkIdA)}/confirm`,
        {
            fingerprint: nodeA.app.peerService()!.publicIdentity().fingerprint,
            folderBindings: { repo: repoDir, other: otherDir },
        },
    );

    assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.json));
    const probed = await apiJson(
        nodeA.origin,
        nodeA.ownerToken,
        "POST",
        `/api/peers/outgoing/${encodeURIComponent(linkIdA)}/probe`,
        {},
    );

    assert.equal(probed.status, 200, JSON.stringify(probed.json));

    return { linkIdA, linkIdB: linkIdA, machineName };
}

describe("Combined Remote Machines + Delegation intersections", () => {
    test("remote Team/PiP dispatch enforces approved-plan boundary, destination/settings pinning, provenance envelope, settlement, cancellation, and retry limits", async () => {
        const driverA = makeToolDriverModel();
        const spy = makeSpyTransport();
        const bPrompts: string[] = [];
        const bHoldResolvers = new Map<string, () => void>();

        const releaseRemoteHold = (token: string) => {
            const resolve = bHoldResolvers.get(token);

            if (resolve !== undefined) {
                bHoldResolvers.delete(token);
                resolve();
            }
        };

        const releaseAllRemoteHolds = () => {
            for (const resolve of [...bHoldResolvers.values()]) {
                resolve();
            }

            bHoldResolvers.clear();
        };

        let bShouldFailNext = false;

        const modelB = scriptedModel(async (ctx) => {
            const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
            const lastUser = messages.findLast((m) => m.role === "user");
            const text = extractMessageText(lastUser);

            bPrompts.push(text);

            const holdToken = /HOLD_REMOTE_RUN_\d+/.exec(text)?.[0];

            if (holdToken !== undefined) {
                await new Promise<void>((resolve) => {
                    bHoldResolvers.set(holdToken, resolve);
                });
            }

            if (bShouldFailNext) {
                bShouldFailNext = false;

                throw new Error("synthetic remote worker failure");
            }

            return fauxAssistantMessage([fauxText("remote-worker-ok")]);
        });

        const nodeA = await openNode("inter-a", driverA.model, { peerTransport: spy.transport });
        const nodeB = await openNode("inter-b", modelB);

        try {
            const { linkIdA, machineName } = await pairNodes(nodeA, nodeB);
            const me = owner(nodeA.app);
            const addedGuest = nodeA.app.config.addUser("Guest", "guest");
            const guest = addedGuest.user;
            const { id: leadId } = await nodeA.app.commands.createSession(me, {
                cwd: nodeA.workDir,
                title: "Combined Lead",
            });

            // 1. Raw `message:` is rejected on remote `team start` (no plan/provenance bypass).
            const rawMsgRes = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "repo",
                        message: "bypass delegation",
                    },
                },
                "Owner asks to check repo",
            );

            assert.equal(rawMsgRes.isError, true);
            assert.match(rawMsgRes.text, /free-text "message" field is removed/i);

            // 2. Concurrent unconfirmed owner-authorized remote workers run side-by-side on B
            //    without requiring a plan and without interfering with each other.
            const firstStart = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "repo",
                        request: ["m1", "m2"],
                        notes: "HOLD_REMOTE_RUN_1 first remote worker",
                    },
                },
                "Run first worker",
            );

            assert.equal(firstStart.isError, false, firstStart.text);

            const addr1 = /Started remote worker (peerw:[a-f0-9]+)/.exec(firstStart.text)?.[1];

            assert.ok(addr1, `expected remote worker address in: ${firstStart.text}`);
            await until(() => bHoldResolvers.has("HOLD_REMOTE_RUN_1"), "B holds first remote run");

            const concurrentRes = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "repo",
                        request: ["m1", "m2", "m3"],
                        notes: "HOLD_REMOTE_RUN_2 second concurrent worker without plan",
                    },
                },
                "Try second concurrent worker",
            );

            assert.equal(concurrentRes.isError, false, concurrentRes.text);

            const addr2 = /Started remote worker (peerw:[a-f0-9]+)/.exec(concurrentRes.text)?.[1];

            assert.ok(addr2, `expected second remote worker address in: ${concurrentRes.text}`);
            assert.notEqual(addr2, addr1, "concurrent remote workers receive distinct addresses");
            await until(() => bHoldResolvers.has("HOLD_REMOTE_RUN_2"), "B holds second remote run");
            assert.equal(
                bHoldResolvers.has("HOLD_REMOTE_RUN_1"),
                true,
                "B holds worker 1 and worker 2 simultaneously",
            );

            const bothRunningSnap = await nodeA.app.harness.snapshot(
                DelegationDoc,
                leadId,
                context,
            );

            assert.equal(bothRunningSnap?.handoffs?.[addr1]?.status, "running");
            assert.equal(bothRunningSnap?.handoffs?.[addr2]?.status, "running");

            const proxies = await nodeA.app.harness.snapshot(PeerWorkerProxiesDoc, leadId, context);
            const proxy1 = proxies?.items[addr1];
            const proxy2 = proxies?.items[addr2];

            assert.ok(proxy1, "proxy1 recorded");
            assert.ok(proxy2, "proxy2 recorded");
            assert.notEqual(proxy1.remoteSessionId, proxy2.remoteSessionId);

            const bWorker1Page = await (
                await nodeB.app.conversation(proxy1.remoteSessionId as unknown as ConversationId)
            ).entries({}, 20, undefined, context);

            assert.equal(
                bWorker1Page.items.filter((e) => isUserEntryKind(e.kind)).length,
                1,
                "worker 1 on B received only its initial handoff (no steer/stop/pause prompt)",
            );
            assert.equal(
                spy.requests.filter(
                    (r) =>
                        r.method === "POST" &&
                        r.path.startsWith(`/peer/v1/sessions/${String(proxy1.remoteSessionId)}/`),
                ).length,
                0,
                "starting worker 2 sends zero follow-up/stop/pause calls to worker 1 on B",
            );

            // Release worker 2 first: worker 2 settles while worker 1 stays running.
            releaseRemoteHold("HOLD_REMOTE_RUN_2");
            await until(async () => {
                const status = await nodeA.app.delegation.status(leadId);

                return status.handoffs.find((h) => h.workerId === addr2)?.status === "finished";
            }, "remote worker 2 settles in DelegationDoc");

            const statusAfterW2 = await nodeA.app.delegation.status(leadId);

            assert.equal(
                statusAfterW2.handoffs.find((h) => h.workerId === addr1)?.status,
                "running",
                "worker 1 remains running after worker 2 settles",
            );
            assert.equal(bHoldResolvers.has("HOLD_REMOTE_RUN_1"), true);

            // Release worker 1 and confirm both remote handoffs settle cleanly via worker-follow.
            releaseRemoteHold("HOLD_REMOTE_RUN_1");
            await until(async () => {
                const status = await nodeA.app.delegation.status(leadId);

                return status.handoffs.every((h) => h.status !== "running");
            }, "remote worker 1 settles in DelegationDoc");
            await until(() => !nodeA.app.isBusy(leadId), "lead idle after remote worker reports");

            // 3. Propose a 2-slot remote plan (`slot-a` -> `slot-b`) on Build Box / repo with explicit confirmation.
            const proposeRes = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "delegation",
                    arguments: {
                        action: "propose",
                        confirm: true,
                        summary: "Two-stage remote Build Box run",
                        slots: [
                            {
                                slot: "slot-a",
                                target: "team",
                                title: "Stage A remote",
                                on: machineName,
                                folder: "repo",
                                request: ["m1", "m2", "m3", "m4"],
                                notes: "Execute approved stage A on repo",
                            },
                            {
                                slot: "slot-b",
                                target: "team",
                                title: "Stage B remote",
                                on: machineName,
                                folder: "repo",
                                dependsOn: ["slot-a"],
                                request: ["m1", "m2", "m3", "m4"],
                                notes: "Execute approved stage B on repo",
                            },
                        ],
                    },
                },
                "Propose remote plan",
            );

            assert.equal(proposeRes.isError, false, proposeRes.text);
            const docSnap = await nodeA.app.harness.snapshot(DelegationDoc, leadId, context);
            const plan = Object.values(docSnap?.plans ?? {})[0]!;

            assert.equal(plan.status, "pending");
            assert.equal(plan.ownerOnly, true);
            assert.equal(plan.slots[0]!.on, machineName);
            assert.equal(plan.slots[0]!.peerLinkId, linkIdA);
            assert.ok(plan.slots[0]!.peerId);

            // Room projection shows `on` machine name to human, hides internal linkId/peerId,
            // and withholds `canApprove` from guests.
            const loadedReqs = await nodeA.app.delegation.loadPlanRequests(leadId, docSnap);
            const ownerView = nodeA.app.delegation.projectPlansSync(
                docSnap,
                loadedReqs,
                me,
                leadId,
            );
            const guestView = nodeA.app.delegation.projectPlansSync(
                docSnap,
                loadedReqs,
                guest,
                leadId,
            );

            assert.equal(ownerView[0]!.canApprove, true);
            assert.equal(ownerView[0]!.slots[0]!.on, machineName);
            assert.equal("peerLinkId" in ownerView[0]!.slots[0]!, false);
            assert.equal(guestView[0]!.canApprove, false);

            // Guest cannot approve the remote plan via HTTP.
            const guestApprove = await apiJson(
                nodeA.origin,
                addedGuest.token,
                "POST",
                `/api/c/${String(leadId)}/delegation-plans/${encodeURIComponent(plan.id)}/decide`,
                { decision: "approve", planHash: plan.planHash },
            );

            assert.equal(guestApprove.status, 403);

            // Unapproved plan cannot launch (without sending a new user message that supersedes it).
            spy.clear();
            await assert.rejects(
                () =>
                    nodeA.app.linkedSessions.startPeer(
                        leadId,
                        {
                            on: machineName,
                            plan: plan.id,
                            slot: "slot-a",
                        },
                        "unapproved-remote-try",
                    ),
                /not been confirmed/i,
            );
            assert.equal(
                spy.requests.filter((r) => r.path === "/peer/v1/sessions").length,
                0,
                "unapproved dispatch must make zero B start calls",
            );

            // Owner approves with exact planHash.
            const approveRes = await apiJson(
                nodeA.origin,
                nodeA.ownerToken,
                "POST",
                `/api/c/${String(leadId)}/delegation-plans/${encodeURIComponent(plan.id)}/decide`,
                { decision: "approve", planHash: plan.planHash },
            );

            assert.equal(approveRes.status, 200, JSON.stringify(approveRes.json));

            // 4. Mismatched destination/settings MUST fail closed with ZERO B calls:
            //    a) Local dispatch against a remote slot
            spy.clear();
            const localMismatch = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        plan: plan.id,
                        slot: "slot-a",
                    },
                },
                "Try local dispatch for remote slot",
            );

            assert.equal(localMismatch.isError, true);
            assert.match(localMismatch.text, /remote machine/i);

            //    b) Different B folder label ("other" instead of approved "repo")
            const folderMismatch = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "other",
                        plan: plan.id,
                        slot: "slot-a",
                    },
                },
                "Try wrong folder",
            );

            assert.equal(folderMismatch.isError, true);
            assert.match(folderMismatch.text, /folder/i);

            //    c) Worktree override (worktree: true when slot approved false)
            const worktreeMismatch = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "repo",
                        worktree: true,
                        plan: plan.id,
                        slot: "slot-a",
                    },
                },
                "Try worktree override",
            );

            assert.equal(worktreeMismatch.isError, true);
            assert.match(worktreeMismatch.text, /worktree/i);

            //    d) Dependency order (`slot-b` before `slot-a` finishes)
            const depEarly = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        plan: plan.id,
                        slot: "slot-b",
                    },
                },
                "Try slot-b early",
            );

            assert.equal(depEarly.isError, true);
            assert.match(depEarly.text, /prerequisite slot "slot-a"/i);
            assert.equal(
                spy.requests.filter((r) => r.path === "/peer/v1/sessions").length,
                0,
                "mismatched/premature dispatches must make zero B start calls",
            );

            // 5. Allowed owner dispatch of `slot-a` runs ONCE with approved inputs & verbatim envelope.
            const beforePromptCount = bPrompts.length;
            const dispatchA = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        plan: plan.id,
                        slot: "slot-a",
                    },
                },
                "Dispatch approved slot-a",
            );

            assert.equal(dispatchA.isError, false, dispatchA.text);
            assert.match(dispatchA.text, /Started remote worker peerw:/);
            assert.equal(
                spy.requests.filter((r) => r.path === "/peer/v1/sessions").length,
                1,
                "approved slot-a dispatches exactly once",
            );

            // Verify source delegation card metadata is preserved on the tool result.
            const details = dispatchA.details as {
                delegation?: {
                    requests?: { text: string }[];
                    notes?: string;
                    plan?: { id: string };
                };
            };

            assert.ok(details.delegation);
            assert.equal(details.delegation.plan?.id, plan.id);
            assert.equal(details.delegation.notes, "Execute approved stage A on repo");
            assert.ok(
                details.delegation.requests?.some((r) =>
                    r.text.includes("Owner asks to check repo"),
                ),
            );

            // Verify B worker received verbatim human request + agent notes + approved plan metadata.
            await until(() => bPrompts.length > beforePromptCount, "B received slot-a prompt");
            const workerPrompt = bPrompts.at(-1)!;

            assert.match(workerPrompt, /<peer-agent-message/);
            assert.match(workerPrompt, /Owner asks to check repo/);
            assert.match(workerPrompt, /Execute approved stage A on repo/);
            assert.match(workerPrompt, /<human-request /);
            assert.match(workerPrompt, /<\/human-request>/);
            assert.match(workerPrompt, /<approved-plan plan="p1" slot="slot-a"/);
            assert.match(workerPrompt, /<\/approved-plan>/);
            assert.match(workerPrompt, /<agent-notes>/);
            assert.match(workerPrompt, /<\/agent-notes>/);

            // Wait for slot-a to settle finished.
            await until(async () => {
                const snap = await nodeA.app.harness.snapshot(DelegationDoc, leadId, context);

                return snap?.plans?.[plan.id]?.slots[0]?.status === "finished";
            }, "slot-a settles finished");

            // 6. Cancel approved plan before slot-b starts -> slot-b fails closed with ZERO B calls.
            const cancelRes = await apiJson(
                nodeA.origin,
                nodeA.ownerToken,
                "POST",
                `/api/c/${String(leadId)}/delegation-plans/${encodeURIComponent(plan.id)}/decide`,
                { decision: "cancel" },
            );

            assert.equal(cancelRes.status, 200);
            spy.clear();
            const blockedB = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        plan: plan.id,
                        slot: "slot-b",
                    },
                },
                "Try cancelled slot-b",
            );

            assert.equal(blockedB.isError, true);
            assert.match(blockedB.text, /cancelled/i);
            assert.equal(
                spy.requests.filter((r) => r.path === "/peer/v1/sessions").length,
                0,
                "cancelled plan slot must never call B",
            );

            // 7. Unlimited unchanged retries after remote failure on owner-authorized formal plan
            //    (activates immediately without routine confirmation): 1st run fails -> 1st retry fails -> 2nd retry succeeds.
            const retryPlanRes = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "delegation",
                    arguments: {
                        action: "propose",
                        summary: "Retry boundary remote plan",
                        slots: [
                            {
                                slot: "retry-slot",
                                target: "team",
                                title: "Retry remote",
                                on: machineName,
                                folder: "repo",
                                request: ["m11"],
                                notes: "Run retryable remote task",
                            },
                        ],
                    },
                },
                "Propose retry plan",
            );

            assert.equal(retryPlanRes.isError, false, retryPlanRes.text);
            const snapAfterRetryPropose = await nodeA.app.harness.snapshot(
                DelegationDoc,
                leadId,
                context,
            );
            const retryPlan = Object.values(snapAfterRetryPropose?.plans ?? {}).find(
                (p) => p.summary === "Retry boundary remote plan",
            )!;

            assert.equal(retryPlan.status, "approved");
            bShouldFailNext = true;
            const firstTry = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        plan: retryPlan.id,
                        slot: "retry-slot",
                    },
                },
                "First try (will fail)",
            );

            assert.equal(firstTry.isError, false, firstTry.text);
            await until(async () => {
                const snap = await nodeA.app.harness.snapshot(DelegationDoc, leadId, context);

                return snap?.plans?.[retryPlan.id]?.slots[0]?.status === "failed";
            }, "retry-slot settles failed");

            // First retry also fails -> retries === 1.
            bShouldFailNext = true;
            const secondTry = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        plan: retryPlan.id,
                        slot: "retry-slot",
                    },
                },
                "First retry (will fail)",
            );

            assert.equal(secondTry.isError, false, secondTry.text);
            await until(async () => {
                const snap = await nodeA.app.harness.snapshot(DelegationDoc, leadId, context);
                const slot = snap?.plans?.[retryPlan.id]?.slots[0];

                return slot?.status === "failed" && (slot.retries ?? 0) === 1;
            }, "retry-slot settles failed after first retry");

            // Second retry succeeds (no artificial per-slot retry cap) -> retries === 2 and settles finished.
            spy.clear();
            const thirdTry = await driverA.invoke(
                nodeA.app,
                leadId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        plan: retryPlan.id,
                        slot: "retry-slot",
                    },
                },
                "Second retry (succeeds)",
            );

            assert.equal(thirdTry.isError, false, thirdTry.text);
            await until(async () => {
                const snap = await nodeA.app.harness.snapshot(DelegationDoc, leadId, context);
                const slot = snap?.plans?.[retryPlan.id]?.slots[0];

                return slot?.status === "finished" && (slot.retries ?? 0) === 2;
            }, "retry-slot settles finished after second retry");
            assert.equal(spy.requests.filter((r) => r.path === "/peer/v1/sessions").length, 1);
        } finally {
            releaseAllRemoteHolds();
            await nodeA.close();
            await nodeB.close();
        }
    });

    test("no guest remote steering directly or via agent, guest refs excluded from owner remote dispatch, revocation blocks launch, and B peer turns block delegation tool", async () => {
        const driverA = makeToolDriverModel();
        const spy = makeSpyTransport();
        const bPrompts: string[] = [];
        let bTryDelegation = false;
        let bDelegationResult: ToolDriverResult | undefined;

        const modelB = scriptedModel((ctx) => {
            const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
            const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
            const tail = messages.slice(lastAssistantIdx + 1);

            for (const msg of tail) {
                if (msg.role === "toolResult" && msg.toolName === "delegation") {
                    bDelegationResult = {
                        toolName: "delegation",
                        text: extractMessageText(msg),
                        isError: msg.isError === true,
                        details: msg.details,
                    };

                    return fauxAssistantMessage([fauxText("blocked-delegation-ack")]);
                }
            }

            const promptText = tail
                .filter((m) => m.role === "user")
                .map((m) => extractMessageText(m))
                .join("\n");

            bPrompts.push(promptText);

            if (bTryDelegation) {
                bTryDelegation = false;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("delegation", {
                            action: "propose",
                            summary: "Peer worker attempting delegation plan",
                            slots: [
                                {
                                    slot: "rogue",
                                    target: "team",
                                    title: "Rogue",
                                    notes: "Should be blocked",
                                },
                            ],
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("b-done")]);
        });

        const nodeA = await openNode("guest-a", driverA.model, { peerTransport: spy.transport });
        const nodeB = await openNode("guest-b", modelB);

        try {
            const { linkIdA, machineName } = await pairNodes(nodeA, nodeB);
            const me = owner(nodeA.app);
            const addedGuest = nodeA.app.config.addUser("Guest", "guest");
            const guest = addedGuest.user;
            const { id: sharedId } = await nodeA.app.commands.createSession(me, {
                cwd: nodeA.workDir,
                title: "Shared Room",
            });

            // 1. Guest message (m1): guest cannot propose a remote `on:` plan or launch a remote worker.
            const guestPropose = await driverA.invoke(
                nodeA.app,
                sharedId,
                guest,
                {
                    name: "delegation",
                    arguments: {
                        action: "propose",
                        summary: "Guest trying remote peer plan",
                        slots: [
                            {
                                slot: "g1",
                                target: "team",
                                title: "Guest remote",
                                on: machineName,
                                folder: "repo",
                                request: ["m1"],
                                notes: "Guest should not steer remote machine",
                            },
                        ],
                    },
                },
                "GUEST_SECRET_STEER_TEXT",
            );

            assert.equal(guestPropose.isError, true);
            assert.match(guestPropose.text, /owner/i);

            const guestDirectTeam = await driverA.invoke(
                nodeA.app,
                sharedId,
                guest,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "repo",
                        request: ["m1", "m2"],
                        notes: "Guest trying direct remote start",
                    },
                },
                "GUEST_SECOND_TRY",
            );

            assert.equal(guestDirectTeam.isError, true);
            assert.equal(
                spy.requests.filter((r) => r.path === "/peer/v1/sessions").length,
                0,
                "guest turn must never reach B",
            );

            // 2. Owner turn in the SAME shared room: passing guest-only ref fails closed,
            //    and passing [m1 (guest), m3 (owner)] omits guest text cleanly!
            const ownerWithGuestOnly = await driverA.invoke(
                nodeA.app,
                sharedId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "repo",
                        request: ["m1"],
                        notes: "Forward only guest ref",
                    },
                },
                "Owner follow-up check",
            );

            assert.equal(ownerWithGuestOnly.isError, true);

            bTryDelegation = true;
            const ownerWithMixed = await driverA.invoke(
                nodeA.app,
                sharedId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        folder: "repo",
                        request: ["m1", "m2", "m3", "m4"],
                        notes: "Owner-authorized remote inspection",
                    },
                },
                "OWNER_APPROVED_WORDS",
            );

            assert.equal(ownerWithMixed.isError, false, ownerWithMixed.text);
            await until(() => bPrompts.length > 0, "B received owner remote prompt");
            const sentPrompt = bPrompts.at(-1)!;

            assert.match(sentPrompt, /OWNER_APPROVED_WORDS/);
            assert.doesNotMatch(sentPrompt, /GUEST_SECRET_STEER_TEXT/);
            assert.doesNotMatch(sentPrompt, /GUEST_SECOND_TRY/);
            assert.match(sentPrompt, /omitted from this owner-only run/i);

            // 3. On B, the remote peer worker's attempt to call `delegation` tool is blocked!
            await until(() => bDelegationResult !== undefined, "B blocked delegation tool");
            assert.equal(bDelegationResult!.isError, true);
            assert.match(bDelegationResult!.text, /cannot propose or manage delegation plans/i);

            // Wait for first worker to settle so concurrency slot frees up.
            await until(async () => {
                const status = await nodeA.app.delegation.status(sharedId);

                return status.handoffs.every((h) => h.status !== "running");
            }, "shared room remote worker settles");

            // 4. Revocation boundary: propose & approve a remote plan, then revoke link on A -> launch fails closed.
            const revPlanRes = await driverA.invoke(
                nodeA.app,
                sharedId,
                me,
                {
                    name: "delegation",
                    arguments: {
                        action: "propose",
                        confirm: true,
                        summary: "Plan before link revocation",
                        slots: [
                            {
                                slot: "rev-slot",
                                target: "team",
                                title: "After revoke",
                                on: machineName,
                                folder: "repo",
                                request: ["m5"],
                                notes: "Should fail after revoke",
                            },
                        ],
                    },
                },
                "Propose before revoke",
            );

            assert.equal(revPlanRes.isError, false, revPlanRes.text);
            const snap = await nodeA.app.harness.snapshot(DelegationDoc, sharedId, context);
            const revPlan = Object.values(snap?.plans ?? {}).find(
                (p) => p.summary === "Plan before link revocation",
            )!;
            const approveRev = await apiJson(
                nodeA.origin,
                nodeA.ownerToken,
                "POST",
                `/api/c/${String(sharedId)}/delegation-plans/${encodeURIComponent(revPlan.id)}/decide`,
                { decision: "approve", planHash: revPlan.planHash },
            );

            assert.equal(approveRev.status, 200);

            // Turn off agentsEnabled on A for that link (revocation).
            const revokeRes = await apiJson(
                nodeA.origin,
                nodeA.ownerToken,
                "POST",
                `/api/peers/outgoing/${encodeURIComponent(linkIdA)}/agents`,
                { agentsEnabled: false },
            );

            assert.equal(revokeRes.status, 200);
            spy.clear();
            const postRevokeDispatch = await driverA.invoke(
                nodeA.app,
                sharedId,
                me,
                {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: machineName,
                        plan: revPlan.id,
                        slot: "rev-slot",
                    },
                },
                "Attempt after revoke",
            );

            assert.equal(postRevokeDispatch.isError, true);
            assert.equal(
                spy.requests.filter((r) => r.path === "/peer/v1/sessions").length,
                0,
                "revoked link must block before calling B",
            );
        } finally {
            await nodeA.close();
            await nodeB.close();
        }
    });

    test("one-way reports (#537) are strictly data-only: no raw command path, no ref minting, no delegation wake, and owner-only visibility", async () => {
        const driverA = makeToolDriverModel();
        const modelB = scriptedModel(() => fauxAssistantMessage([fauxText("b-report-done")]));
        const nodeA = await openNode("rep-a", driverA.model);
        const nodeB = await openNode("rep-b", modelB);

        try {
            const { linkIdA, linkIdB } = await pairNodes(nodeA, nodeB);
            const addedGuestA = nodeA.app.config.addUser("GuestA", "guest");
            const { id: localSessionA } = await nodeA.app.commands.createSession(owner(nodeA.app), {
                cwd: nodeA.workDir,
                title: "A Local Session",
            });

            // Enable opt-in one-way reporting on A (receiver) and B (sender).
            const enableA = await apiJson(
                nodeA.origin,
                nodeA.ownerToken,
                "POST",
                `/api/peers/outgoing/${encodeURIComponent(linkIdA)}/reports`,
                { enabled: true },
            );

            assert.equal(enableA.status, 200, JSON.stringify(enableA.json));
            const enableB = await apiJson(
                nodeB.origin,
                nodeB.ownerToken,
                "POST",
                `/api/peers/links/${encodeURIComponent(linkIdB)}/reports`,
                { enabled: true, endpoint: nodeA.origin },
            );

            assert.equal(enableB.status, 200, JSON.stringify(enableB.json));

            // Start a peer-origin session on B via A's human relay route, then observe B->A one-way report.
            const startedOnB = await apiJson(
                nodeA.origin,
                nodeA.ownerToken,
                "POST",
                `/api/peers/outgoing/${encodeURIComponent(linkIdA)}/sessions`,
                {
                    operationKey: `${String(Date.now())}.report-test-0001`,
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    message: "Do harmless check on B",
                },
            );

            assert.equal(startedOnB.status, 201, JSON.stringify(startedOnB.json));

            // Wait until A's reports inbox records the terminal completion report.
            await until(async () => {
                const res = await apiJson(
                    nodeA.origin,
                    nodeA.ownerToken,
                    "GET",
                    `/api/peers/outgoing/${encodeURIComponent(linkIdA)}/reports`,
                );
                const receive = res.json.receive as {
                    latest?: { status?: string; outcome?: string } | null;
                };

                return (
                    receive?.latest !== null &&
                    receive?.latest !== undefined &&
                    (receive.latest.status === "idle" || receive.latest.outcome === "done")
                );
            }, "A received terminal one-way report from B");

            // Confirm A's reports are owner-only (guest gets 403).
            const guestReports = await apiJson(
                nodeA.origin,
                addedGuestA.token,
                "GET",
                `/api/peers/outgoing/${encodeURIComponent(linkIdA)}/reports`,
            );

            assert.equal(guestReports.status, 403);

            // Confirm one-way report created ZERO sessions, ZERO model calls, ZERO refs, ZERO delegation plans on A.
            assert.equal(
                driverA.seenPrompts.length,
                0,
                "one-way report must never invoke model on A",
            );
            const refsDoc = await nodeA.app.harness.snapshot(
                RequestRefsDoc,
                localSessionA,
                context,
            );
            const delDoc = await nodeA.app.harness.snapshot(DelegationDoc, localSessionA, context);

            assert.equal(refsDoc?.items.length ?? 0, 0);
            assert.equal(Object.keys(delDoc?.plans ?? {}).length, 0);
            assert.equal(Object.keys(delDoc?.handoffs ?? {}).length, 0);

            // Confirm closed wire schema rejects any raw command / prompt field on POST /peer/v1/reports.
            const serviceB = nodeB.app.peerService()!;
            const serviceA = nodeA.app.peerService()!;
            const rawCommandPayload = JSON.stringify({
                version: 1,
                kind: "status",
                reportId: "rpt-command-injection-1",
                linkId: linkIdB,
                senderPeerId: serviceB.publicIdentity().id,
                receiverPeerId: serviceA.publicIdentity().id,
                epoch: 1,
                seq: 999,
                sessionId: 1,
                status: "idle",
                outcome: "done",
                occurredAt: Date.now(),
                activeRuns: 0,
                command: "rm -rf /",
            });
            const { signed } = serviceB.signIncomingReportRequest({
                linkId: linkIdB,
                rawBody: Buffer.from(rawCommandPayload, "utf8"),
            });
            const badResp = await fetch(`${nodeA.origin}${PEER_REPORTS_PATH}`, {
                method: "POST",
                headers: {
                    ...signed.headers,
                    "content-type": "application/json",
                },
                body: rawCommandPayload,
            });

            assert.equal(badResp.status, 400);
            assert.equal(driverA.seenPrompts.length, 0);

            // Also verify valid encoder rejects unknown fields locally.
            assert.throws(() =>
                encodePeerReportPayload({
                    version: 1,
                    kind: "verify",
                    linkId: linkIdB,
                    senderPeerId: serviceB.publicIdentity().id,
                    receiverPeerId: serviceA.publicIdentity().id,
                    occurredAt: Date.now(),
                    prompt: "wake up",
                } as unknown as Parameters<typeof encodePeerReportPayload>[0]),
            );
        } finally {
            await nodeA.close();
            await nodeB.close();
        }
    });

    test(
        "loopback SSH fixture x Delegation: owner runs SSH + standalone local delegation while guests are blocked from SSH steering, SSH plan approval, and SSH webhook triggers",
        { skip: sshSkip },
        async () => {
            const sshd = sshFixture!;
            const driver = makeToolDriverModel();
            const node = await openNode("ssh-del", driver.model);

            try {
                const me = owner(node.app);
                const addedGuest = node.app.config.addUser("GuestSsh", "guest");
                const guest = addedGuest.user;
                const remoteWorkDir = makeTempDir("ssh-remote-work");
                const sshCfgDir = makeTempDir("ssh-cfg");
                const connections = new MachineConnections({
                    configFile: join(sshCfgDir, "ssh_config"),
                    knownHostsFile: join(sshCfgDir, "known_hosts"),
                    machines: [
                        {
                            id: "box",
                            host: "127.0.0.1",
                            port: sshd.port,
                            user: currentUser,
                            identityFile: sshd.userKeyFile,
                        },
                    ],
                });

                const scanned = await connections.scanHostKey("box");

                assert.ok(scanned.lines.length > 0);
                await connections.acceptHostKey("box", scanned.lines);

                const unregister = node.app.registerWorkspaceProvider("ssh", {
                    isolated: true,
                    env(cwd: string) {
                        const remotePath = cwd.startsWith("ssh://box")
                            ? cwd.slice("ssh://box".length)
                            : cwd;

                        return connections.env("box", remotePath || "/");
                    },
                    resolveCwd: async (cwd: string) => cwd,
                    describe: (cwd: string) => ({
                        platform: "linux",
                        displayPath: cwd.replace(/^ssh:\/\/[^/]+/, ""),
                    }),
                    maySteer: (_cwd, user) => user.role === "owner",
                });

                try {
                    const sshCwd = `ssh://box${remoteWorkDir}`;
                    const { id: sshId } = await node.app.commands.createSession(me, {
                        cwd: sshCwd,
                        title: "Loopback SSH Session",
                    });

                    // 1. Owner executes real bash tool over loopback sshd.
                    const bashRes = await driver.invoke(
                        node.app,
                        sshId,
                        me,
                        {
                            name: "bash",
                            arguments: { command: "printf 'SSH_OK_LOOPBACK'" },
                        },
                        "Owner runs SSH command",
                    );

                    assert.equal(bashRes.isError, false, bashRes.text);
                    assert.match(bashRes.text, /SSH_OK_LOOPBACK/);

                    // 2. Guest sees read-only view (`steerBlocked !== null`), cannot steer SSH,
                    //    and cannot see/approve any delegation plan in that SSH room.
                    const guestTab = fakeTab(sshId, guest);

                    await node.app.attach(guestTab.client);

                    try {
                        await until(() => guestTab.last("view") !== undefined, "guest SSH view");
                        assert.equal(typeof guestTab.field("steerBlocked"), "string");
                    } finally {
                        node.app.detach(guestTab.client);
                    }

                    const guestSubmit = await apiJson(
                        node.origin,
                        addedGuest.token,
                        "POST",
                        `/api/c/${String(sshId)}/submit`,
                        { text: "guest trying to steer ssh", requestId: "g-ssh-1" },
                    );

                    assert.equal(guestSubmit.status, 403);

                    // Even if a plan exists in a local session targeting an `ssh://` folder:
                    // guest cannot propose it, and owner's proposal is ownerOnly (guest gets 403).
                    const { id: localId } = await node.app.commands.createSession(me, {
                        cwd: node.workDir,
                        title: "Local Companion Session",
                    });
                    const guestSshPlan = await driver.invoke(
                        node.app,
                        localId,
                        guest,
                        {
                            name: "delegation",
                            arguments: {
                                action: "propose",
                                summary: "Guest trying ssh folder plan",
                                slots: [
                                    {
                                        slot: "g-ssh",
                                        target: "team",
                                        title: "Guest SSH",
                                        folder: sshCwd,
                                        request: ["m1"],
                                        notes: "nope",
                                    },
                                ],
                            },
                        },
                        "Guest asks for SSH slot",
                    );

                    assert.equal(guestSshPlan.isError, true);
                    assert.match(guestSshPlan.text, /owner/i);

                    const ownerSshPlan = await driver.invoke(
                        node.app,
                        localId,
                        me,
                        {
                            name: "delegation",
                            arguments: {
                                action: "propose",
                                confirm: true,
                                summary: "Owner SSH plan",
                                slots: [
                                    {
                                        slot: "o-ssh",
                                        target: "team",
                                        title: "Owner SSH",
                                        folder: sshCwd,
                                        request: ["m2"],
                                        notes: "Inspect remote dir",
                                    },
                                ],
                            },
                        },
                        "Owner asks for SSH slot",
                    );

                    assert.equal(ownerSshPlan.isError, false, ownerSshPlan.text);
                    const localSnap = await node.app.harness.snapshot(
                        DelegationDoc,
                        localId,
                        context,
                    );
                    const sshPlan = Object.values(localSnap?.plans ?? {})[0]!;

                    assert.equal(sshPlan.ownerOnly, true);
                    const guestDecide = await apiJson(
                        node.origin,
                        addedGuest.token,
                        "POST",
                        `/api/c/${String(localId)}/delegation-plans/${encodeURIComponent(sshPlan.id)}/decide`,
                        { decision: "approve", planHash: sshPlan.planHash },
                    );

                    assert.equal(guestDecide.status, 403);

                    // 3. Ordinary standalone local Team delegation still works beside SSH & Peers.
                    const localTeam = await driver.invoke(
                        node.app,
                        localId,
                        me,
                        {
                            name: "team",
                            arguments: {
                                action: "start",
                                request: ["m1", "m2", "m3"],
                                notes: "Ordinary standalone local worker",
                            },
                        },
                        "Start ordinary local team worker",
                    );

                    assert.equal(localTeam.isError, false, localTeam.text);
                    assert.match(localTeam.text, /Started linked session/);

                    const page = await (
                        await node.app.conversation(localId)
                    ).entries({}, 20, undefined, context);

                    assert.ok(page.items.some((e) => isUserEntryKind(e.kind)));

                    // Verify PeerWorkerProxiesDoc remains clean/unused for local worker.
                    const proxies = await node.app.harness.snapshot(
                        PeerWorkerProxiesDoc,
                        localId,
                        context,
                    );

                    assert.equal(Object.keys(proxies?.items ?? {}).length, 0);
                } finally {
                    unregister();
                    connections.close();
                }
            } finally {
                await node.close();
            }
        },
    );
});
