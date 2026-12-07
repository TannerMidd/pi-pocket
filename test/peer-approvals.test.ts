// Bounded two-app real Lancet Guard tests for M4 slice 4a: human-owner-only P2 approval relay
// (§D, §E, §G, rule 48). Uses disposable loopback PocketApp instances and scripted fake providers
// only (no real shell payloads, credentials, external endpoints, or listeners beyond 127.0.0.1).
import {
    cleanUp,
    home,
    lastText,
    newSession,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { ChatDoc, DecisionsDoc, SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import type { PeerIngressLimits } from "../src/server/http/peer-routes.ts";
import {
    assertNarrowedCeiling,
    ceilingFromPreset,
    computePeerApprovalPayloadHash,
    evaluateAgentPeerSourceAuthority,
    evaluateExactSafeApprovalDisplay,
    negotiatePeerCapabilities,
    parseVerifiedApprovalsReply,
    PEER_CAPABILITY_APPROVE_V1,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_WORKTREE_V1,
    PeerProtocolError,
    peerAuditPath,
    peerPrincipalId,
    validatePeerCeiling,
    type PeerApprovalItem,
    type PeerPreset,
} from "../src/server/peers/index.ts";

const context = BACKGROUND_CONTEXT;

function isSessionBusy(app: PocketApp, id: ConversationId): boolean {
    return app.sessions().find((each) => each.id === Number(id))?.busy === true;
}

interface RunningApp {
    app: PocketApp;
    server: Server;
    base: string;
    dir: string;
    cwd: string;
    folderDir: string;
    token: string;
    close(): Promise<void>;
}

const cleanupStack: (() => Promise<void> | void)[] = [];

after(async () => {
    while (cleanupStack.length > 0) {
        const fn = cleanupStack.pop()!;

        try {
            await fn();
        } catch {
            // Best-effort bounded teardown.
        }
    }

    cleanUp();
});

async function startLoopbackApp(
    label: string,
    options: {
        script?: Parameters<typeof scriptedModel>[0];
        ingress?: Partial<PeerIngressLimits>;
        dataDir?: string;
        cwd?: string;
        folderDir?: string;
    } = {},
): Promise<RunningApp> {
    const dir = options.dataDir ?? mkdtempSync(join(root, `peer-approvals-${label}-`));
    const cwd = options.cwd ?? join(dir, "workspace");
    const folderDir = options.folderDir ?? join(dir, "shared-repo");

    mkdirSync(cwd, { recursive: true });
    mkdirSync(folderDir, { recursive: true });

    const model = scriptedModel(
        options.script ?? (() => fauxAssistantMessage([fauxText("synthetic ok")])),
    );
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
    });

    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
        peerIngress: options.ingress,
    });
    const server = createServer(handler);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    let closed = false;

    const close = async () => {
        if (closed) {
            return;
        }

        closed = true;

        try {
            app.models.unregisterProvider(model.provider.id);
        } catch {
            // already closed or unregistered
        }

        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await app.close();
    };

    cleanupStack.push(close);

    return {
        app,
        server,
        base,
        dir,
        cwd,
        folderDir,
        token: app.config.ownerToken,
        close,
    };
}

async function apiJson<T = Record<string, unknown>>(
    base: string,
    token: string,
    path: string,
    options: { method?: "GET" | "POST"; body?: unknown; omitCsrf?: boolean } = {},
): Promise<{ status: number; data: T }> {
    const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
    const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
    };

    if (method !== "GET" && options.omitCsrf !== true) {
        headers["x-pocket"] = "1";
    }

    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await res.text();
    const data = (text === "" ? {} : JSON.parse(text)) as T;

    return { status: res.status, data };
}

async function pairLink(
    nodeA: RunningApp,
    nodeB: RunningApp,
    options: {
        preset?: PeerPreset;
        allowApprove?: boolean;
        allowAgents?: boolean;
    } = {},
): Promise<{ linkId: string; modelSpec: string }> {
    const models = nodeB.app.models.getAvailableSnapshot();
    const modelSpec = `${models[0]!.provider}/${models[0]!.id}`;

    if (!nodeA.app.peersEnabled) {
        nodeA.app.enablePeers();
    }

    if (!nodeB.app.peersEnabled) {
        nodeB.app.enablePeers();
    }

    const offerRes = await apiJson<{ pairingString: string; offerId: string }>(
        nodeB.base,
        nodeB.token,
        "/api/peers/offers",
        {
            body: {
                endpoint: nodeB.base,
                preset: options.preset ?? "drive",
                overrides: {
                    folders: ["Repo"],
                    models: [modelSpec],
                    ...(options.allowApprove === undefined
                        ? {}
                        : { allowApprove: options.allowApprove }),
                    ...(options.allowAgents === undefined
                        ? {}
                        : { allowAgents: options.allowAgents }),
                },
                folderBindings: { Repo: nodeB.folderDir },
                allowLoopbackHttp: true,
            },
        },
    );

    assert.equal(offerRes.status, 201, JSON.stringify(offerRes.data));

    const pairRes = await apiJson<{ link: { linkId: string } }>(
        nodeA.base,
        nodeA.token,
        "/api/peers/outgoing/pair",
        {
            body: { pairingString: offerRes.data.pairingString },
        },
    );

    assert.equal(pairRes.status, 201, JSON.stringify(pairRes.data));
    const linkId = pairRes.data.link.linkId;
    const fpA = nodeA.app.peerService()!.publicIdentity().fingerprint;

    const confirmRes = await apiJson(
        nodeB.base,
        nodeB.token,
        `/api/peers/pending/${linkId}/confirm`,
        {
            body: { fingerprint: fpA, folderBindings: { Repo: nodeB.folderDir } },
        },
    );

    assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.data));

    const probeRes = await apiJson<{ ok: boolean }>(
        nodeA.base,
        nodeA.token,
        `/api/peers/outgoing/${linkId}/probe`,
        {
            body: {},
        },
    );

    assert.equal(probeRes.status, 200);
    assert.equal(probeRes.data.ok, true);

    return { linkId, modelSpec };
}

function makeOpKey(tag: string): string {
    return `${Date.now()}.${tag}-${Math.random().toString(16).slice(2, 10)}${Math.random().toString(16).slice(2, 10)}`;
}

function installSyntheticWriteGuard(
    appB: PocketApp,
    reason = "Synthetic guard asks before write",
): void {
    const originalJudge = appB.guard.judge.bind(appB.guard);

    appB.guard.judge = async (tool, args, cwd) => {
        if (tool === "write") {
            const target = typeof args.path === "string" ? args.path : "unknown";

            return {
                subject: `write ${target}`,
                decision: {
                    action: "ask",
                    source: "synthetic-guard",
                    reason,
                    score: 0.75,
                },
            };
        }

        return originalJudge(tool, args, cwd);
    };
}

describe("peer approvals — policy, safe display, and codec", () => {
    test("approve is off in every preset by default, cannot be widened, narrows off, and is always false for agents", () => {
        for (const preset of ["watch", "orchestrate", "drive"] as const) {
            const ceiling = ceilingFromPreset(preset, {
                folders: ["Repo"],
                models: ["faux/test"],
            });

            assert.equal(
                ceiling.scopes.includes("approve"),
                false,
                `${preset} must have approve off by default`,
            );
            assert.throws(
                () =>
                    assertNarrowedCeiling(ceiling, {
                        ...ceiling,
                        scopes: [...ceiling.scopes, "approve"],
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "CEILING_WIDENING",
            );
        }

        const optedIn = ceilingFromPreset("drive", {
            folders: ["Repo"],
            models: ["faux/test"],
            allowApprove: true,
        });

        assert.equal(optedIn.scopes.includes("approve"), true);

        const negotiated = negotiatePeerCapabilities({
            remoteAdvertised: [PEER_CAPABILITY_FENCE_V1, PEER_CAPABILITY_APPROVE_V1],
            ceiling: optedIn,
            agentsEnabled: true,
        });

        assert.equal(negotiated.human.canApprove, true);
        assert.equal(negotiated.agent.canApprove, false);
        assert.equal(negotiated.human.canWorktree, false);
        assert.equal(negotiated.agent.canWorktree, false);

        // Without `peer.approve.v1` advertised by B, human.canApprove stays false even if granted.
        const noCap = negotiatePeerCapabilities({
            remoteAdvertised: [PEER_CAPABILITY_FENCE_V1],
            ceiling: optedIn,
            agentsEnabled: true,
        });

        assert.equal(noCap.human.canApprove, false);
        assert.equal(noCap.agent.canApprove, false);

        // Worktree remains unfinished and ignored even when advertised.
        const withWorktree = negotiatePeerCapabilities({
            remoteAdvertised: [
                PEER_CAPABILITY_FENCE_V1,
                PEER_CAPABILITY_APPROVE_V1,
                PEER_CAPABILITY_WORKTREE_V1,
            ],
            ceiling: optedIn,
            agentsEnabled: true,
        });

        assert.equal(withWorktree.human.canWorktree, false);
        assert.equal(withWorktree.agent.canWorktree, false);
        assert.equal(
            withWorktree.ignoredRemoteCapabilities.includes(PEER_CAPABILITY_WORKTREE_V1),
            true,
        );

        // Narrowing removes `approve` monotonically.
        const narrowed = assertNarrowedCeiling(optedIn, {
            ...optedIn,
            scopes: optedIn.scopes.filter((s) => s !== "approve"),
        });

        assert.equal(narrowed.scopes.includes("approve"), false);
        assert.deepEqual(validatePeerCeiling(narrowed).scopes, [
            "list",
            "read",
            "start",
            "message",
            "stop",
        ]);
    });

    test("evaluateExactSafeApprovalDisplay rejects hidden values, secrets, control/ambiguous text, and oversize", () => {
        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: "write synthetic-note.txt",
                reason: "Synthetic guard check (score 0.50)",
            }),
            { ok: true },
        );
        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: "line1\nline2",
                reason: "Multiline command is allowed when LF-only",
            }),
            { ok: true },
        );

        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: "write SYNTHETIC_HIDDEN_MARKER_42",
                reason: "Synthetic guard check",
                hidden: {
                    replace: (text) => text.replace("SYNTHETIC_HIDDEN_MARKER_42", "[hidden]"),
                },
            }),
            { ok: false, reason: "hidden_value" },
        );

        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: "-----BEGIN PRIVATE KEY-----",
                reason: "Synthetic guard check",
            }),
            { ok: false, reason: "likely_secret" },
        );

        for (const badSubject of [
            "safe\roverwrite",
            "safe\tcmd",
            "\x1b[31mred\x1b[0m",
            "safe\u202ecmd",
            "safe\u200bcmd",
            "safe\u00a0cmd",
        ]) {
            assert.deepEqual(
                evaluateExactSafeApprovalDisplay({
                    subject: badSubject,
                    reason: "Synthetic guard check",
                }),
                { ok: false, reason: "ambiguous_text" },
            );
        }

        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: "write safe.txt",
                reason: "line1\nline2",
            }),
            { ok: false, reason: "ambiguous_text" },
        );

        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: "a".repeat(4097),
                reason: "Synthetic guard check",
            }),
            { ok: false, reason: "oversize" },
        );
        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: Array.from({ length: 41 }, (_, i) => `l${i}`).join("\n"),
                reason: "Synthetic guard check",
            }),
            { ok: false, reason: "oversize" },
        );
        assert.deepEqual(
            evaluateExactSafeApprovalDisplay({
                subject: "write safe.txt",
                reason: "r".repeat(1025),
            }),
            { ok: false, reason: "oversize" },
        );
    });

    test("A-side parseVerifiedApprovalsReply rejects tampered/unsafe wire replies and downgrades A-local hidden values", () => {
        const subject = "write synthetic-a.txt";
        const reason = "Synthetic guard check";
        const createdAt = 1_700_000_000_000;
        const payloadHash = computePeerApprovalPayloadHash({
            sessionId: 7,
            tool: "write",
            subject,
            reason,
            score: null,
            createdAt,
        });
        const challenge = "a".repeat(64);
        const validWire = Buffer.from(
            JSON.stringify({
                approvals: [
                    {
                        displayable: true,
                        challenge,
                        payloadHash,
                        sessionId: 7,
                        tool: "write",
                        subject,
                        reason,
                        score: null,
                        createdAt,
                    },
                ],
                truncated: false,
            }),
            "utf8",
        );

        const ok = parseVerifiedApprovalsReply(validWire, { expectedSessionId: 7 });

        assert.equal(ok.approvals.length, 1);
        assert.equal(ok.approvals[0]!.displayable, true);

        const downgraded = parseVerifiedApprovalsReply(validWire, {
            expectedSessionId: 7,
            hidden: { replace: (t) => t.replace("synthetic-a.txt", "[a-hidden]") },
        });

        assert.equal(downgraded.approvals.length, 1);
        assert.equal(downgraded.approvals[0]!.displayable, false);
        assert.equal("challenge" in downgraded.approvals[0]!, false);
        assert.equal("subject" in downgraded.approvals[0]!, false);

        const tampered = Buffer.from(
            JSON.stringify({
                approvals: [
                    {
                        displayable: true,
                        challenge,
                        payloadHash: "b".repeat(64),
                        sessionId: 7,
                        tool: "write",
                        subject,
                        reason,
                        score: null,
                        createdAt,
                    },
                ],
                truncated: false,
            }),
            "utf8",
        );

        assert.throws(
            () => parseVerifiedApprovalsReply(tampered, { expectedSessionId: 7 }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "UNVERIFIED_RESPONSE",
        );

        assert.throws(
            () => parseVerifiedApprovalsReply(validWire, { expectedSessionId: 8 }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "UNVERIFIED_RESPONSE",
        );
    });
});

describe("peer approvals — two-app real Lancet Guard end-to-end", () => {
    test("off-by-default blocks approvals; opted-in owner denies and allows real guard requests, audited as peer principal with zero command/reason leak", async () => {
        const nodeA = await startLoopbackApp("e2e-a");
        const nodeB = await startLoopbackApp("e2e-b", {
            script: (request) => {
                const { role, text } = lastText(request as never);

                if (role === "toolResult") {
                    return fauxAssistantMessage([fauxText(`tool-done:${text.slice(0, 60)}`)]);
                }

                if (text.includes("trigger-deny")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("write", {
                                path: "denied-artifact.txt",
                                content: "must-not-be-written",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                if (text.includes("trigger-allow")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("write", {
                                path: "allowed-artifact.txt",
                                content: "approved-write-ok",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                if (text.includes("trigger-live-db")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("bash", {
                                command: "true synthetic-live-db-marker pocket.sqlite",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("idle-ok")]);
            },
        });

        installSyntheticWriteGuard(nodeB.app, "Synthetic guard policy asks before file write");

        // 1. Default Drive link (approve OFF): rejected fail-closed on A and B.
        const defaultLink = await pairLink(nodeA, nodeB, { preset: "drive" });
        const defaultGet = await apiJson<{ code?: string }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${defaultLink.linkId}/approvals`,
        );

        assert.equal(defaultGet.status, 403);
        assert.equal(defaultGet.data.code, "SCOPE_FORBIDDEN");

        // Direct signed request to B on default link (without `approve` scope) -> 403 SCOPE_FORBIDDEN.
        const signedDefault = nodeA.app.peerService()!.signOutgoingRequest({
            linkId: defaultLink.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/approvals",
        });
        const directDefaultRes = await fetch(`${nodeB.base}/peer/v1/approvals`, {
            headers: signedDefault.signed.headers as Record<string, string>,
        });

        assert.equal(directDefaultRes.status, 403);

        // 2. Opt-in Drive link (`allowApprove: true`).
        const optedLink = await pairLink(nodeA, nodeB, {
            preset: "drive",
            allowApprove: true,
        });

        // Guest, viewer, one-session invitee, and missing-CSRF POST are all refused on A.
        const guest = nodeA.app.config.addUser("GuestA", "guest");
        const viewer = nodeA.app.config.addUser("ViewerA", "viewer");

        assert.equal(
            (
                await apiJson(
                    nodeA.base,
                    guest.token,
                    `/api/peers/outgoing/${optedLink.linkId}/approvals`,
                )
            ).status,
            403,
        );
        assert.equal(
            (
                await apiJson(
                    nodeA.base,
                    viewer.token,
                    `/api/peers/outgoing/${optedLink.linkId}/approvals`,
                )
            ).status,
            403,
        );
        assert.equal(
            (
                await apiJson(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${optedLink.linkId}/approvals/${"a".repeat(64)}`,
                    {
                        method: "POST",
                        body: { sessionId: 1, decision: "allow", payloadHash: "b".repeat(64) },
                        omitCsrf: true,
                    },
                )
            ).status,
            403,
        );

        // Agent source authority on A ALWAYS refuses `approve`.
        const agentDeny = await evaluateAgentPeerSourceAuthority(nodeA.app, {
            sourceConversationId: 1 as unknown as ConversationId,
            linkId: optedLink.linkId,
            operation: "approve",
        });

        assert.equal(agentDeny.allowed, false);
        assert.equal(agentDeny.code, "ROLE_FORBIDDEN");

        // 3. Start a peer-origin session on B that hits the real guard (`trigger-deny`).
        const startRes = await apiJson<{ sessionId: number }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${optedLink.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("start-deny"),
                    folder: "Repo",
                    model: optedLink.modelSpec,
                    message: "trigger-deny",
                },
            },
        );

        assert.equal(startRes.status, 201);
        const sid = startRes.data.sessionId;
        const convId = sid as unknown as ConversationId;

        await until(
            () => nodeB.app.approvals.forConversation(convId).length === 1,
            "guard ask on B for trigger-deny",
            10_000,
        );

        // Signed `role: "agent"` directly to B `/peer/v1/approvals` -> 403 ROLE_FORBIDDEN!
        const signedAgentList = nodeA.app.peerService()!.signOutgoingRequest({
            linkId: optedLink.linkId,
            role: "agent",
            method: "GET",
            path: "/peer/v1/approvals",
        });
        const agentListRes = await fetch(`${nodeB.base}/peer/v1/approvals`, {
            headers: signedAgentList.signed.headers as Record<string, string>,
        });

        assert.equal(agentListRes.status, 403);
        const agentListBody = (await agentListRes.json()) as { code: string };

        assert.equal(agentListBody.code, "ROLE_FORBIDDEN");

        // Owner on A fetches the approval through the human relay.
        const list1 = await apiJson<{ approvals: PeerApprovalItem[] }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${optedLink.linkId}/approvals?sessionId=${sid}`,
        );

        assert.equal(list1.status, 200);
        assert.equal(list1.data.approvals.length, 1);
        const item1 = list1.data.approvals[0]!;

        assert.equal(item1.displayable, true);

        if (item1.displayable) {
            assert.equal(item1.sessionId, sid);
            assert.equal(item1.tool, "write");
            assert.equal(item1.subject, "write denied-artifact.txt");
            assert.match(item1.reason, /Synthetic guard policy asks before file write/);

            // Signed `role: "agent"` directly to B `POST /peer/v1/approvals/:challenge` -> 403 ROLE_FORBIDDEN!
            const agentDecideBody = Buffer.from(
                JSON.stringify({
                    challenge: item1.challenge,
                    sessionId: sid,
                    decision: "allow",
                    payloadHash: item1.payloadHash,
                }),
                "utf8",
            );
            const signedAgentDecide = nodeA.app.peerService()!.signOutgoingRequest({
                linkId: optedLink.linkId,
                role: "agent",
                method: "POST",
                path: `/peer/v1/approvals/${item1.challenge}`,
                rawBody: agentDecideBody,
            });
            const agentDecideRes = await fetch(
                `${nodeB.base}/peer/v1/approvals/${item1.challenge}`,
                {
                    method: "POST",
                    headers: {
                        ...(signedAgentDecide.signed.headers as Record<string, string>),
                        "content-type": "application/json",
                    },
                    body: agentDecideBody,
                },
            );

            assert.equal(agentDecideRes.status, 403);

            // Guest on A attempting POST decide -> 403!
            assert.equal(
                (
                    await apiJson(
                        nodeA.base,
                        guest.token,
                        `/api/peers/outgoing/${optedLink.linkId}/approvals/${item1.challenge}`,
                        {
                            body: {
                                sessionId: sid,
                                decision: "allow",
                                payloadHash: item1.payloadHash,
                            },
                        },
                    )
                ).status,
                403,
            );

            // Owner on A explicitly DENIES.
            const denyRes = await apiJson<Record<string, unknown>>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${optedLink.linkId}/approvals/${item1.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "deny",
                        payloadHash: item1.payloadHash,
                    },
                },
            );

            assert.equal(denyRes.status, 200);
            assert.equal(denyRes.data.ok, true);
            assert.equal(denyRes.data.decision, "deny");
            assert.equal(denyRes.data.status, "decided");
            // Approval result contains ZERO command or guard reason text.
            const denyJson = JSON.stringify(denyRes.data);

            assert.equal(denyJson.includes("denied-artifact.txt"), false);
            assert.equal(denyJson.includes("Synthetic guard"), false);
        }

        // Wait for turn to finish; verify denied file was NEVER created on B.
        await until(() => !isSessionBusy(nodeB.app, convId), "denied turn settles on B", 10_000);
        assert.equal(existsSync(join(nodeB.folderDir, "denied-artifact.txt")), false);

        // 4. Send `trigger-allow` in the same peer session -> Owner ALLOWS -> file IS created by B's tool lifecycle.
        const msgAllow = await apiJson(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${optedLink.linkId}/sessions/${sid}/messages`,
            {
                body: {
                    operationKey: makeOpKey("msg-allow"),
                    text: "trigger-allow",
                    mode: "followUp",
                },
            },
        );

        assert.equal(msgAllow.status, 200);

        await until(
            () => nodeB.app.approvals.forConversation(convId).length === 1,
            "guard ask on B for trigger-allow",
            10_000,
        );

        const list2 = await apiJson<{ approvals: PeerApprovalItem[] }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${optedLink.linkId}/approvals?sessionId=${sid}`,
        );

        assert.equal(list2.status, 200);
        assert.equal(list2.data.approvals.length, 1);
        const item2 = list2.data.approvals[0]!;

        assert.equal(item2.displayable, true);

        if (item2.displayable) {
            assert.equal(item2.subject, "write allowed-artifact.txt");

            const allowRes = await apiJson<Record<string, unknown>>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${optedLink.linkId}/approvals/${item2.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "allow",
                        payloadHash: item2.payloadHash,
                    },
                },
            );

            assert.equal(allowRes.status, 200);
            assert.equal(allowRes.data.decision, "allow");
            assert.equal(JSON.stringify(allowRes.data).includes("allowed-artifact.txt"), false);
        }

        await until(
            () =>
                !isSessionBusy(nodeB.app, convId) &&
                existsSync(join(nodeB.folderDir, "allowed-artifact.txt")),
            "allowed write completes on B",
            10_000,
        );
        assert.equal(
            readFileSync(join(nodeB.folderDir, "allowed-artifact.txt"), "utf8"),
            "approved-write-ok",
        );

        // 5. Verify built-in unmodified Lancet Guard `live-database` rule (`true synthetic-live-db-marker pocket.sqlite`).
        const msgLiveDb = await apiJson(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${optedLink.linkId}/sessions/${sid}/messages`,
            {
                body: {
                    operationKey: makeOpKey("msg-livedb"),
                    text: "trigger-live-db",
                    mode: "followUp",
                },
            },
        );

        assert.equal(msgLiveDb.status, 200);

        await until(
            () => nodeB.app.approvals.forConversation(convId).length === 1,
            "built-in live-database guard ask on B",
            10_000,
        );

        const list3 = await apiJson<{ approvals: PeerApprovalItem[] }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${optedLink.linkId}/approvals?sessionId=${sid}`,
        );

        assert.equal(list3.status, 200);
        assert.equal(list3.data.approvals.length, 1);
        const item3 = list3.data.approvals[0]!;

        assert.equal(item3.displayable, true);

        if (item3.displayable) {
            assert.equal(item3.tool, "bash");
            assert.equal(item3.subject, "true synthetic-live-db-marker pocket.sqlite");
            assert.match(item3.reason, /SQLite database/i);

            const allow3 = await apiJson(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${optedLink.linkId}/approvals/${item3.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "allow",
                        payloadHash: item3.payloadHash,
                    },
                },
            );

            assert.equal(allow3.status, 200);
        }

        await until(
            () => !isSessionBusy(nodeB.app, convId),
            "live-database turn completes",
            10_000,
        );

        // 6. Verify DecisionsDoc, ChatDoc, and audit.jsonl attribute to peer principal (NOT B owner)
        //    and contain ZERO command text or guard reason!
        const expectedPrincipal = peerPrincipalId(optedLink.linkId);
        const ownerB = owner(nodeB.app);
        const decisions = await nodeB.app.harness.snapshot(DecisionsDoc, convId, context);

        assert.ok(decisions);

        const decisionList = Object.values(decisions.calls);

        assert.equal(decisionList.length, 3);

        for (const d of decisionList) {
            assert.equal(d.userId, expectedPrincipal);
            assert.notEqual(d.userId, ownerB.id);
            assert.match(d.by, /^peer: /);
        }

        const chat = await nodeB.app.harness.snapshot(ChatDoc, convId, context);

        assert.ok(chat);

        const activityLines = chat.messages.filter((m) => m.userId === expectedPrincipal);

        assert.equal(activityLines.length, 3);

        for (const line of activityLines) {
            assert.notEqual(line.userId, ownerB.id);
            assert.match(line.name, /^peer: /);
        }

        const chatDump = JSON.stringify(activityLines);

        assert.equal(chatDump.includes("denied-artifact.txt"), false);
        assert.equal(chatDump.includes("allowed-artifact.txt"), false);
        assert.equal(chatDump.includes("synthetic-live-db-marker"), false);
        assert.equal(chatDump.includes("Synthetic guard policy"), false);

        const auditB = nodeB.app.readPeerAudit(200);
        const auditA = nodeA.app.readPeerAudit(200);
        const decidedB = auditB.filter((r) => r.event === "approval.decided");
        const decidedA = auditA.filter((r) => r.event === "approval.decided");

        assert.equal(decidedB.length, 3);
        assert.equal(decidedA.length, 3);

        for (const dump of [JSON.stringify(auditB), JSON.stringify(auditA)]) {
            assert.equal(dump.includes("denied-artifact.txt"), false);
            assert.equal(dump.includes("allowed-artifact.txt"), false);
            assert.equal(dump.includes("synthetic-live-db-marker"), false);
            assert.equal(dump.includes("Synthetic guard policy"), false);
        }
    });

    test("isolation: unrelated local, other-link, PiP, workspace, B-local-turn, and form approvals are NEVER visible or decidable", async () => {
        const nodeA1 = await startLoopbackApp("iso-a1");
        const nodeA2 = await startLoopbackApp("iso-a2");
        const nodeB = await startLoopbackApp("iso-b", {
            script: (request) => {
                const { role, text } = lastText(request as never);

                if (role === "toolResult") {
                    return fauxAssistantMessage([fauxText("done")]);
                }

                if (text.includes("ask-write")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("write", {
                                path: "iso-target.txt",
                                content: "iso",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("ok")]);
            },
        });

        installSyntheticWriteGuard(nodeB.app, "Isolation synthetic guard");

        // Pair BOTH A1 and A2 with Drive (`reach: "all"`) + `approve`!
        const link1 = await pairLink(nodeA1, nodeB, { preset: "drive", allowApprove: true });
        const link2 = await pairLink(nodeA2, nodeB, { preset: "drive", allowApprove: true });
        const ownerB = owner(nodeB.app);

        // (a) Unrelated local ordinary session on B with a pending guard ask (visible in list because reach="all").
        const localSid = await newSession(nodeB.app);

        await nodeB.app.commands.submit(localSid, ownerB, {
            text: "ask-write",
            requestId: "local-1",
        });
        await until(
            () => nodeB.app.approvals.forConversation(localSid).length === 1,
            "local session guard ask",
            10_000,
        );

        // (b) Link 2's peer-started session on B with a pending peer-guard ask.
        const start2 = await apiJson<{ sessionId: number }>(
            nodeA2.base,
            nodeA2.token,
            `/api/peers/outgoing/${link2.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("link2-start"),
                    folder: "Repo",
                    model: link2.modelSpec,
                    message: "ask-write",
                },
            },
        );

        assert.equal(start2.status, 201);
        const sid2 = start2.data.sessionId;
        const conv2 = sid2 as unknown as ConversationId;

        await until(
            () => nodeB.app.approvals.forConversation(conv2).length === 1,
            "link2 peer-guard ask",
            10_000,
        );

        // (c) Synthetic PiP session + pending approval on B.
        const pipSid = await newSession(nodeB.app);

        await nodeB.app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(pipSid)] = {
                ...sessions.items[String(pipSid)]!,
                pip: ownerB.id,
            };
        }, context);
        const pipPending = nodeB.app.approvals.request(
            {
                id: "pip-approval-1",
                conversationId: pipSid,
                taskId: 901 as never,
                callId: "call-pip-1",
                tool: "bash",
                subject: "true pip-secret",
                reason: "PiP guard",
                createdAt: Date.now(),
            },
            context,
        );

        // (d) Synthetic workspace (`ssh://`) session + pending approval on B.
        const wsSid = await newSession(nodeB.app);

        await nodeB.app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(wsSid)] = {
                ...sessions.items[String(wsSid)]!,
                cwd: "ssh://synthetic-host/workspace",
            };
        }, context);
        const wsPending = nodeB.app.approvals.request(
            {
                id: "ws-approval-1",
                conversationId: wsSid,
                taskId: 902 as never,
                callId: "call-ws-1",
                tool: "bash",
                subject: "true ws-secret",
                reason: "Workspace guard",
                createdAt: Date.now(),
            },
            context,
        );

        // (e) Link 1's own peer-started session where B's LOCAL owner triggers a turn (NOT a peer turn!)
        //     plus an interactive `host.ask` form approval in Link 1's own session.
        const start1 = await apiJson<{ sessionId: number }>(
            nodeA1.base,
            nodeA1.token,
            `/api/peers/outgoing/${link1.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("link1-idle"),
                    folder: "Repo",
                    model: link1.modelSpec,
                    message: "just say hello",
                },
            },
        );

        assert.equal(start1.status, 201);
        const sid1 = start1.data.sessionId;
        const conv1 = sid1 as unknown as ConversationId;

        await until(() => !isSessionBusy(nodeB.app, conv1), "link1 initial idle turn", 10_000);

        // Now B's LOCAL owner sends `ask-write` in Link 1's session -> local owner turn, NOT peer turn!
        await nodeB.app.commands.submit(conv1, ownerB, {
            text: "ask-write",
            requestId: "b-owner-turn-1",
        });
        await until(
            () => nodeB.app.approvals.forConversation(conv1).length === 1,
            "B local owner turn guard ask inside link1 session",
            10_000,
        );

        // Also register an interactive `host.ask` form on Link 1's session.
        const formPending = nodeB.app.approvals.request(
            {
                id: "form-approval-1",
                conversationId: conv1,
                taskId: 903 as never,
                callId: "call-form-1",
                tool: "ask",
                subject: "Question",
                reason: "Form prompt",
                form: {
                    title: "Need input",
                    fields: [{ name: "answer", label: "Answer" }],
                    submit: "Send",
                },
                createdAt: Date.now(),
            },
            context,
        );

        try {
            // Link 1 (Drive + approve) MUST see ZERO of those 6 unrelated/local/form approvals!
            const list1All = await apiJson<{ approvals: PeerApprovalItem[] }>(
                nodeA1.base,
                nodeA1.token,
                `/api/peers/outgoing/${link1.linkId}/approvals`,
            );

            assert.equal(list1All.status, 200);
            assert.deepEqual(list1All.data.approvals, []);

            // Querying each forbidden session explicitly by ?sessionId= is refused!
            assert.equal(
                (
                    await apiJson(
                        nodeA1.base,
                        nodeA1.token,
                        `/api/peers/outgoing/${link1.linkId}/approvals?sessionId=${Number(localSid)}`,
                    )
                ).status,
                403,
            );
            assert.equal(
                (
                    await apiJson(
                        nodeA1.base,
                        nodeA1.token,
                        `/api/peers/outgoing/${link1.linkId}/approvals?sessionId=${sid2}`,
                    )
                ).status,
                404,
            );
            assert.equal(
                (
                    await apiJson(
                        nodeA1.base,
                        nodeA1.token,
                        `/api/peers/outgoing/${link1.linkId}/approvals?sessionId=${Number(pipSid)}`,
                    )
                ).status,
                403,
            );
            assert.equal(
                (
                    await apiJson(
                        nodeA1.base,
                        nodeA1.token,
                        `/api/peers/outgoing/${link1.linkId}/approvals?sessionId=${Number(wsSid)}`,
                    )
                ).status,
                403,
            );

            // Link 2 sees ONLY its own peer-guard ask; Link 1 CANNOT use Link 2's challenge!
            const list2 = await apiJson<{ approvals: PeerApprovalItem[] }>(
                nodeA2.base,
                nodeA2.token,
                `/api/peers/outgoing/${link2.linkId}/approvals`,
            );

            assert.equal(list2.status, 200);
            assert.equal(list2.data.approvals.length, 1);
            const item2 = list2.data.approvals[0]!;

            assert.equal(item2.displayable, true);

            if (item2.displayable) {
                const crossAttempt = await apiJson<{ code?: string }>(
                    nodeA1.base,
                    nodeA1.token,
                    `/api/peers/outgoing/${link1.linkId}/approvals/${item2.challenge}`,
                    {
                        body: {
                            sessionId: sid2,
                            decision: "allow",
                            payloadHash: item2.payloadHash,
                        },
                    },
                );

                assert.equal(crossAttempt.status, 409);
                assert.equal(crossAttempt.data.code, "APPROVAL_STALE");
                // Link 2's pending approval was NOT consumed by Link 1's cross-link attempt!
                assert.equal(nodeB.app.approvals.forConversation(conv2).length, 1);
            }
        } finally {
            // Release all pending synthetic approvals cleanly before fixture teardown.
            for (const req of nodeB.app.approvals.all()) {
                nodeB.app.approvals.answer(req.id, { allow: false, by: "cleanup" });
            }

            await Promise.allSettled([pipPending, wsPending, formPending]);
        }
    });

    test("unsafe display (hidden value, bidi/CR control chars, oversize) returns local-only without payload/challenge while B-local stays usable", async () => {
        const nodeA = await startLoopbackApp("unsafe-a");
        const nodeB = await startLoopbackApp("unsafe-b", {
            script: (request) => {
                const { role, text } = lastText(request as never);

                if (role === "toolResult") {
                    return fauxAssistantMessage([fauxText("done")]);
                }

                if (text.includes("case-hidden")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("bash", {
                                command: "true SYNTHETIC_HIDDEN_MARKER_42 pocket.sqlite",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                if (text.includes("case-bidi")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("bash", {
                                command: "true safe\u202ehidden pocket.sqlite",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                if (text.includes("case-oversize")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("bash", {
                                command: `true ${"x".repeat(4200)} pocket.sqlite`,
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("ok")]);
            },
        });

        const unhide = nodeB.app.hidden.add({
            value: "SYNTHETIC_HIDDEN_MARKER_42",
            label: "synthetic-hidden",
        });

        cleanupStack.push(unhide);

        const link = await pairLink(nodeA, nodeB, { preset: "drive", allowApprove: true });
        const startRes = await apiJson<{ sessionId: number }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("unsafe-start"),
                    folder: "Repo",
                    model: link.modelSpec,
                    message: "case-hidden",
                },
            },
        );

        assert.equal(startRes.status, 201);
        const sid = startRes.data.sessionId;
        const convId = sid as unknown as ConversationId;
        const ownerB = owner(nodeB.app);

        const cases: [string | null, "hidden_value" | "ambiguous_text" | "oversize"][] = [
            [null, "hidden_value"],
            ["case-bidi", "ambiguous_text"],
            ["case-oversize", "oversize"],
        ];

        for (const [prompt, expectedReason] of cases) {
            if (prompt !== null) {
                const msg = await apiJson(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${link.linkId}/sessions/${sid}/messages`,
                    {
                        body: {
                            operationKey: makeOpKey(prompt),
                            text: prompt,
                            mode: "followUp",
                        },
                    },
                );

                assert.equal(msg.status, 200);
            }

            await until(
                () => nodeB.app.approvals.forConversation(convId).length === 1,
                `guard ask for ${expectedReason}`,
                10_000,
            );

            const listed = await apiJson<{ approvals: PeerApprovalItem[] }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals?sessionId=${sid}`,
            );

            assert.equal(listed.status, 200);
            assert.equal(listed.data.approvals.length, 1);
            const item = listed.data.approvals[0]!;

            assert.equal(item.displayable, false);

            if (!item.displayable) {
                assert.equal(item.localOnlyReason, expectedReason);
                assert.equal("subject" in item, false);
                assert.equal("reason" in item, false);
                assert.equal("challenge" in item, false);
            }

            // Raw response MUST NOT contain the hidden value or raw command text.
            const serialized = JSON.stringify(listed.data);

            assert.equal(serialized.includes("SYNTHETIC_HIDDEN_MARKER_42"), false);
            assert.equal(serialized.includes("\u202e"), false);

            // B-local owner CAN still deny it locally and keep the session moving!
            const pendingId = nodeB.app.approvals.forConversation(convId)[0]!.id;

            assert.equal(await nodeB.app.answerApproval(pendingId, false, ownerB), true);
            await until(
                () => !isSessionBusy(nodeB.app, convId),
                `settled after B-local deny (${expectedReason})`,
                10_000,
            );
        }
    });

    test("races & restart: local-vs-remote, double-POST, narrow, revoke, and restart never double-consume or authorize", async () => {
        let beforeDecideHook:
            ((linkId: string, challenge: string) => Promise<void> | void) | undefined;
        const nodeA = await startLoopbackApp("race-a");
        const nodeB = await startLoopbackApp("race-b", {
            script: (request) => {
                const { role, text } = lastText(request as never);

                if (role === "toolResult") {
                    return fauxAssistantMessage([fauxText("done")]);
                }

                if (text.includes("restart-live-db")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("bash", {
                                command: "true synthetic-restart-intent pocket.sqlite",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                const match = /write-file:([a-z0-9-]+\.txt)/.exec(text);

                if (match !== null) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("write", {
                                path: match[1]!,
                                content: "raced-content",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("ok")]);
            },
            ingress: {
                beforeApprovalDecide: async (linkId: string, challenge: string) => {
                    await beforeDecideHook?.(linkId, challenge);
                },
            },
        });

        installSyntheticWriteGuard(nodeB.app, "Race test guard");

        const link = await pairLink(nodeA, nodeB, { preset: "drive", allowApprove: true });
        const ownerB = owner(nodeB.app);
        const startRes = await apiJson<{ sessionId: number }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("race-start"),
                    folder: "Repo",
                    model: link.modelSpec,
                    message: "write-file:race-local-wins.txt",
                },
            },
        );

        assert.equal(startRes.status, 201);
        const sid = startRes.data.sessionId;
        const convId = sid as unknown as ConversationId;

        const fetchOne = async () => {
            await until(
                () => nodeB.app.approvals.forConversation(convId).length === 1,
                "pending guard ask on B",
                10_000,
            );
            const listed = await apiJson<{ approvals: PeerApprovalItem[] }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals?sessionId=${sid}`,
            );

            assert.equal(listed.status, 200);
            assert.equal(listed.data.approvals.length, 1);
            const item = listed.data.approvals[0]!;

            assert.equal(item.displayable, true);

            return item as Extract<PeerApprovalItem, { displayable: true }>;
        };

        // (a) Race 1: B-local owner DENIES right before remote ALLOW commits -> remote gets 409 APPROVAL_STALE, file NOT written!
        const itemLocalWins = await fetchOne();

        beforeDecideHook = async () => {
            const liveId = nodeB.app.approvals.forConversation(convId)[0]!.id;

            assert.equal(await nodeB.app.answerApproval(liveId, false, ownerB), true);
        };

        try {
            const remoteLate = await apiJson<{ code?: string }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals/${itemLocalWins.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "allow",
                        payloadHash: itemLocalWins.payloadHash,
                    },
                },
            );

            assert.equal(remoteLate.status, 409);
            assert.equal(remoteLate.data.code, "APPROVAL_STALE");
        } finally {
            beforeDecideHook = undefined;
        }

        await until(() => !isSessionBusy(nodeB.app, convId), "race 1 settles", 10_000);
        assert.equal(existsSync(join(nodeB.folderDir, "race-local-wins.txt")), false);

        // (b) Race 2: Concurrent double-POST from A -> exactly ONE succeeds (200), the other fails (409 APPROVAL_STALE).
        await apiJson(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/sessions/${sid}/messages`,
            {
                body: {
                    operationKey: makeOpKey("race-double"),
                    text: "write-file:race-double.txt",
                    mode: "followUp",
                },
            },
        );
        const itemDouble = await fetchOne();
        const [r1, r2] = await Promise.all([
            apiJson<{ code?: string }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals/${itemDouble.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "deny",
                        payloadHash: itemDouble.payloadHash,
                    },
                },
            ),
            apiJson<{ code?: string }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals/${itemDouble.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "allow",
                        payloadHash: itemDouble.payloadHash,
                    },
                },
            ),
        ]);
        const statuses = [r1.status, r2.status].sort((a, b) => a - b);

        assert.deepEqual(statuses, [200, 409]);
        await until(() => !isSessionBusy(nodeB.app, convId), "race 2 settles", 10_000);

        // (c) Race 3: Peers disable + re-enable (fresh bridge serverInstanceId, restart equivalent) invalidates prior challenge!
        await apiJson(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/sessions/${sid}/messages`,
            {
                body: {
                    operationKey: makeOpKey("race-restart"),
                    text: "write-file:race-restart.txt",
                    mode: "followUp",
                },
            },
        );
        const itemPreRestart = await fetchOne();

        nodeB.app.disablePeers();
        nodeB.app.enablePeers();

        const staleAfterReset = await apiJson<{ code?: string }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/approvals/${itemPreRestart.challenge}`,
            {
                body: {
                    sessionId: sid,
                    decision: "allow",
                    payloadHash: itemPreRestart.payloadHash,
                },
            },
        );

        assert.equal(staleAfterReset.status, 409);
        assert.equal(staleAfterReset.data.code, "APPROVAL_STALE");
        assert.equal(existsSync(join(nodeB.folderDir, "race-restart.txt")), false);

        // (d) Race 4: Narrow removes `approve` right before remote ALLOW commits -> refused (403), file NOT written!
        const itemBeforeNarrow = await fetchOne();

        beforeDecideHook = async () => {
            const current = nodeB.app.peerService()!.getIncomingLink(link.linkId)!;

            await nodeB.app.narrowIncomingPeerLink(link.linkId, {
                ...current.ceiling,
                scopes: current.ceiling.scopes.filter((s) => s !== "approve"),
            });
        };

        try {
            const narrowedRes = await apiJson<{ code?: string }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals/${itemBeforeNarrow.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "allow",
                        payloadHash: itemBeforeNarrow.payloadHash,
                    },
                },
            );

            assert.equal(narrowedRes.status, 403);
            assert.equal(narrowedRes.data.code, "SCOPE_FORBIDDEN");
        } finally {
            beforeDecideHook = undefined;
        }

        assert.equal(existsSync(join(nodeB.folderDir, "race-restart.txt")), false);
        // B-local owner can still deny the pending approval cleanly!
        const livePendingId = nodeB.app.approvals.forConversation(convId)[0]!.id;

        assert.equal(await nodeB.app.answerApproval(livePendingId, false, ownerB), true);
        await until(() => !isSessionBusy(nodeB.app, convId), "settled after narrow race", 10_000);

        // (e) Race 5: Revoke link right before remote ALLOW commits -> refused, file NOT written!
        const linkRevoke = await pairLink(nodeA, nodeB, { preset: "drive", allowApprove: true });
        const startRev = await apiJson<{ sessionId: number }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${linkRevoke.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("race-revoke"),
                    folder: "Repo",
                    model: linkRevoke.modelSpec,
                    message: "write-file:race-revoke.txt",
                },
            },
        );

        assert.equal(startRev.status, 201);
        const sidRev = startRev.data.sessionId;
        const convRev = sidRev as unknown as ConversationId;

        await until(
            () => nodeB.app.approvals.forConversation(convRev).length === 1,
            "revoke race guard ask",
            10_000,
        );
        const revList = await apiJson<{ approvals: PeerApprovalItem[] }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${linkRevoke.linkId}/approvals?sessionId=${sidRev}`,
        );
        const itemRev = revList.data.approvals[0]!;

        assert.equal(itemRev.displayable, true);

        beforeDecideHook = async () => {
            await nodeB.app.revokeIncomingPeerLink(linkRevoke.linkId, {
                stopPeerOriginRuns: true,
            });
        };

        try {
            if (itemRev.displayable) {
                const revokedRes = await apiJson(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${linkRevoke.linkId}/approvals/${itemRev.challenge}`,
                    {
                        body: {
                            sessionId: sidRev,
                            decision: "allow",
                            payloadHash: itemRev.payloadHash,
                        },
                    },
                );

                assert.ok(
                    revokedRes.status === 401 ||
                        revokedRes.status === 502 ||
                        revokedRes.status === 409,
                    `expected revoke refusal, got ${revokedRes.status}`,
                );
            }
        } finally {
            beforeDecideHook = undefined;
        }

        assert.equal(existsSync(join(nodeB.folderDir, "race-revoke.txt")), false);
        await until(() => !isSessionBusy(nodeB.app, convRev), "revoked run stops cleanly", 10_000);
    });

    test("storage faults fail closed without releasing allow and preserve safe B-local recovery", async () => {
        const nodeA = await startLoopbackApp("fault-a");
        const nodeB = await startLoopbackApp("fault-b", {
            script: (request) => {
                const { role, text } = lastText(request as never);

                if (role === "toolResult") {
                    return fauxAssistantMessage([fauxText("done")]);
                }

                if (text.includes("restart-live-db")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("bash", {
                                command: "true synthetic-restart-intent pocket.sqlite",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                const match = /write-file:([a-z0-9-]+\.txt)/.exec(text);

                if (match !== null) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("write", {
                                path: match[1]!,
                                content: "must-not-write-on-fault",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("ok")]);
            },
        });

        installSyntheticWriteGuard(nodeB.app, "Fault test guard");

        const link = await pairLink(nodeA, nodeB, { preset: "drive", allowApprove: true });
        const ownerB = owner(nodeB.app);
        const startRes = await apiJson<{ sessionId: number }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("fault-start"),
                    folder: "Repo",
                    model: link.modelSpec,
                    message: "write-file:fault-db-allow.txt",
                },
            },
        );

        assert.equal(startRes.status, 201);
        const sid = startRes.data.sessionId;
        const convId = sid as unknown as ConversationId;

        await until(
            () => nodeB.app.approvals.forConversation(convId).length === 1,
            "pending guard ask for DB storage fault",
            10_000,
        );
        const pendingBefore = nodeB.app.approvals.forConversation(convId)[0]!;
        const listed1 = await apiJson<{ approvals: PeerApprovalItem[] }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/approvals?sessionId=${sid}`,
        );
        const item1 = listed1.data.approvals[0]!;

        assert.equal(item1.displayable, true);

        // (a) Simulate durable storage failure on Phase 1 intent commit: remote ALLOW MUST fail closed!
        const origCommit = nodeB.app.harness.commit.bind(nodeB.app.harness);

        nodeB.app.harness.commit = (async () => {
            throw new Error("simulated sqlite EIO");
        }) as typeof nodeB.app.harness.commit;

        try {
            if (item1.displayable) {
                const faultRes = await apiJson<{ code?: string; error?: string }>(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${link.linkId}/approvals/${item1.challenge}`,
                    {
                        body: {
                            sessionId: sid,
                            decision: "allow",
                            payloadHash: item1.payloadHash,
                        },
                    },
                );

                assert.equal(faultRes.status, 503);
                assert.equal(faultRes.data.code, "REMOTE_REJECTED");
            }
        } finally {
            nodeB.app.harness.commit = origCommit;
        }

        // Guard MUST remain pending (exact same request), file NOT written, zero false attribution!
        assert.equal(nodeB.app.approvals.getPending(pendingBefore.id), pendingBefore);
        assert.equal(existsSync(join(nodeB.folderDir, "fault-db-allow.txt")), false);

        const decisionsAfterDbFault = await nodeB.app.harness.snapshot(
            DecisionsDoc,
            convId,
            context,
        );

        assert.equal(decisionsAfterDbFault?.calls[pendingBefore.callId!], undefined);
        assert.equal(decisionsAfterDbFault?.peerIntents, undefined);

        const chatAfterDbFault = await nodeB.app.harness.snapshot(ChatDoc, convId, context);

        assert.equal(
            (chatAfterDbFault?.messages ?? []).some((m) => m.text.includes("via peer approval")),
            false,
        );

        const auditAfterDbFault = nodeB.app.readPeerAudit(50);

        assert.equal(
            auditAfterDbFault.some((r) => r.event === "approval.decided"),
            false,
        );

        // Safe B-local owner recovery: owner on B denies cleanly and owns the winning decision!
        assert.equal(await nodeB.app.answerApproval(pendingBefore.id, false, ownerB), true);
        await until(
            () => !isSessionBusy(nodeB.app, convId),
            "settled after DB fault recovery",
            10_000,
        );
        assert.equal(existsSync(join(nodeB.folderDir, "fault-db-allow.txt")), false);

        const decisionsAfterLocal = await nodeB.app.harness.snapshot(DecisionsDoc, convId, context);

        assert.equal(decisionsAfterLocal?.calls[pendingBefore.callId!]?.allow, false);
        assert.equal(decisionsAfterLocal?.calls[pendingBefore.callId!]?.userId, ownerB.id);

        // (b) Simulate peer audit log fault (`audit.jsonl` insecure mode 0644 -> PeerAuditLog fails closed):
        assert.equal(
            (
                await apiJson(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${link.linkId}/sessions/${sid}/messages`,
                    {
                        body: {
                            operationKey: makeOpKey("fault-audit"),
                            text: "write-file:fault-audit-allow.txt",
                            mode: "followUp",
                        },
                    },
                )
            ).status,
            200,
        );
        await until(
            () => nodeB.app.approvals.forConversation(convId).length === 1,
            "pending guard ask for audit fault",
            10_000,
        );
        const pendingAudit = nodeB.app.approvals.forConversation(convId)[0]!;
        const listed2 = await apiJson<{ approvals: PeerApprovalItem[] }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/approvals?sessionId=${sid}`,
        );
        const item2 = listed2.data.approvals[0]!;

        assert.equal(item2.displayable, true);

        const auditFile = peerAuditPath(nodeB.dir);

        chmodSync(auditFile, 0o644);

        try {
            if (item2.displayable) {
                const auditFaultRes = await apiJson<{ code?: string }>(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${link.linkId}/approvals/${item2.challenge}`,
                    {
                        body: {
                            sessionId: sid,
                            decision: "allow",
                            payloadHash: item2.payloadHash,
                        },
                    },
                );

                assert.equal(auditFaultRes.status, 503);
                assert.equal(auditFaultRes.data.code, "REMOTE_REJECTED");
            }
        } finally {
            chmodSync(auditFile, 0o600);
        }

        // Guard MUST still be pending on B, file NOT written, peerIntents cleaned up, no false winner!
        assert.equal(nodeB.app.peerService()!.storageFaulted, true);
        assert.equal(nodeB.app.approvals.getPending(pendingAudit.id), pendingAudit);
        assert.equal(existsSync(join(nodeB.folderDir, "fault-audit-allow.txt")), false);

        const decisionsAfterAuditFault = await nodeB.app.harness.snapshot(
            DecisionsDoc,
            convId,
            context,
        );

        assert.equal(decisionsAfterAuditFault?.calls[pendingAudit.callId!], undefined);
        assert.equal(decisionsAfterAuditFault?.peerIntents, undefined);

        // B-local owner still recovers cleanly!
        assert.equal(await nodeB.app.answerApproval(pendingAudit.id, false, ownerB), true);
        await until(
            () => !isSessionBusy(nodeB.app, convId),
            "settled after audit fault recovery",
            10_000,
        );
        assert.equal(existsSync(join(nodeB.folderDir, "fault-audit-allow.txt")), false);
    });

    test("delayed durable intent races: local win, narrow, task cancel, and real B restart never phantom-approve or misattribute", async () => {
        let afterIntentHook:
            ((linkId: string, challenge: string) => Promise<void> | void) | undefined;
        let hookError: unknown;

        const scriptB: Parameters<typeof scriptedModel>[0] = (request) => {
            const { role, text } = lastText(request as never);

            if (role === "toolResult") {
                return fauxAssistantMessage([fauxText("done")]);
            }

            if (text.includes("restart-live-db")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("bash", {
                            command: "true synthetic-restart-intent pocket.sqlite",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            const match = /write-file:([a-z0-9-]+\.txt)/.exec(text);

            if (match !== null) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("write", {
                            path: match[1]!,
                            content: "must-not-phantom-write",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("ok")]);
        };

        const nodeA = await startLoopbackApp("delayed-a");
        const nodeB = await startLoopbackApp("delayed-b", {
            script: scriptB,
            ingress: {
                afterApprovalIntentPersisted: async (linkId: string, challenge: string) => {
                    try {
                        await afterIntentHook?.(linkId, challenge);
                    } catch (err) {
                        hookError = err;

                        throw err;
                    }
                },
            },
        });

        installSyntheticWriteGuard(nodeB.app, "Delayed race guard");

        const link = await pairLink(nodeA, nodeB, { preset: "drive", allowApprove: true });
        const ownerB = owner(nodeB.app);
        const startRes = await apiJson<{ sessionId: number }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("delayed-start"),
                    folder: "Repo",
                    model: link.modelSpec,
                    message: "write-file:delayed-local-win.txt",
                },
            },
        );

        assert.equal(startRes.status, 201);
        const sid = startRes.data.sessionId;
        const convId = sid as unknown as ConversationId;

        const fetchPending = async (activeLinkId: string, activeSid: number) => {
            const activeConv = activeSid as unknown as ConversationId;

            await until(
                () => nodeB.app.approvals.forConversation(activeConv).length === 1,
                "pending guard ask on B",
                10_000,
            );
            const listed = await apiJson<{ approvals: PeerApprovalItem[] }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${activeLinkId}/approvals?sessionId=${activeSid}`,
            );

            assert.equal(listed.status, 200);
            assert.equal(listed.data.approvals.length, 1);
            const item = listed.data.approvals[0]!;

            assert.equal(item.displayable, true);

            return {
                item: item as Extract<PeerApprovalItem, { displayable: true }>,
                pending: nodeB.app.approvals.forConversation(activeConv)[0]!,
            };
        };

        // (a) Delayed intent + B-local Deny wins AFTER Phase 1 commits, BEFORE Phase 2 consume!
        const { item: itemLocal, pending: pendingLocal } = await fetchPending(link.linkId, sid);
        let sawPersistedIntent = false;

        afterIntentHook = async (_linkId, challenge) => {
            const snap = await nodeB.app.harness.snapshot(DecisionsDoc, convId, context);
            const intent = snap?.peerIntents?.[challenge];

            assert.ok(intent !== undefined, "expected durable intent before guard release");
            assert.equal(intent.challenge, challenge);
            assert.equal(intent.linkId, link.linkId);
            assert.equal(intent.principalId, peerPrincipalId(link.linkId));
            assert.equal(intent.sessionId, sid);
            assert.equal(intent.approvalId, pendingLocal.id);
            assert.equal(intent.taskId, pendingLocal.taskId);
            assert.equal(intent.callId, pendingLocal.callId);
            assert.equal(intent.tool, "write");
            assert.equal(intent.allow, true);
            assert.equal(intent.payloadHash, itemLocal.payloadHash);
            // Zero command text or guard reason stored in durable intent!
            const rawSnap = JSON.stringify(snap);

            assert.equal(rawSnap.includes("delayed-local-win.txt"), false);
            assert.equal(rawSnap.includes("Delayed race guard"), false);
            // Winning decision is NOT written yet, and guard is NOT released yet!
            assert.equal(snap?.calls[pendingLocal.callId!], undefined);
            assert.equal(existsSync(join(nodeB.folderDir, "delayed-local-win.txt")), false);
            assert.equal(nodeB.app.approvals.getPending(pendingLocal.id), pendingLocal);
            sawPersistedIntent = true;

            // B-local owner wins the race with DENY!
            assert.equal(await nodeB.app.answerApproval(pendingLocal.id, false, ownerB), true);
        };

        try {
            const remoteRes = await apiJson<{ code?: string }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals/${itemLocal.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "allow",
                        payloadHash: itemLocal.payloadHash,
                    },
                },
            );

            if (hookError !== undefined) {
                throw hookError;
            }

            assert.equal(remoteRes.status, 409, JSON.stringify(remoteRes.data));
            assert.equal(remoteRes.data.code, "APPROVAL_STALE");
        } finally {
            afterIntentHook = undefined;
        }

        assert.equal(sawPersistedIntent, true);
        await until(() => !isSessionBusy(nodeB.app, convId), "delayed local-win settles", 10_000);
        assert.equal(existsSync(join(nodeB.folderDir, "delayed-local-win.txt")), false);

        const afterLocalWin = await nodeB.app.harness.snapshot(DecisionsDoc, convId, context);

        assert.equal(afterLocalWin?.calls[pendingLocal.callId!]?.allow, false);
        assert.equal(afterLocalWin?.calls[pendingLocal.callId!]?.userId, ownerB.id);
        assert.equal(afterLocalWin?.peerIntents, undefined);
        assert.equal(
            nodeB.app.readPeerAudit(50).some((r) => r.event === "approval.decided"),
            false,
        );

        // (b) Delayed intent + Narrow removes `approve` AFTER Phase 1 commits, BEFORE Phase 2!
        assert.equal(
            (
                await apiJson(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${link.linkId}/sessions/${sid}/messages`,
                    {
                        body: {
                            operationKey: makeOpKey("delayed-narrow"),
                            text: "write-file:delayed-narrow.txt",
                            mode: "followUp",
                        },
                    },
                )
            ).status,
            200,
        );
        const { item: itemNarrow, pending: pendingNarrow } = await fetchPending(link.linkId, sid);

        afterIntentHook = async () => {
            const current = nodeB.app.peerService()!.getIncomingLink(link.linkId)!;

            await nodeB.app.narrowIncomingPeerLink(link.linkId, {
                ...current.ceiling,
                scopes: current.ceiling.scopes.filter((s) => s !== "approve"),
            });
        };

        try {
            const narrowRes = await apiJson<{ code?: string }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link.linkId}/approvals/${itemNarrow.challenge}`,
                {
                    body: {
                        sessionId: sid,
                        decision: "allow",
                        payloadHash: itemNarrow.payloadHash,
                    },
                },
            );

            assert.equal(narrowRes.status, 403);
            assert.equal(narrowRes.data.code, "SCOPE_FORBIDDEN");
        } finally {
            afterIntentHook = undefined;
        }

        assert.equal(existsSync(join(nodeB.folderDir, "delayed-narrow.txt")), false);
        const afterNarrowSnap = await nodeB.app.harness.snapshot(DecisionsDoc, convId, context);

        assert.equal(afterNarrowSnap?.calls[pendingNarrow.callId!], undefined);
        assert.equal(afterNarrowSnap?.peerIntents, undefined);
        assert.equal(
            nodeB.app.readPeerAudit(50).some((r) => r.event === "approval.decided"),
            false,
        );
        // B-local recovery still works cleanly!
        assert.equal(await nodeB.app.answerApproval(pendingNarrow.id, false, ownerB), true);
        await until(() => !isSessionBusy(nodeB.app, convId), "delayed narrow settles", 10_000);

        // (c) Delayed intent + Task cancellation AFTER Phase 1 commits, BEFORE Phase 2!
        const link2 = await pairLink(nodeA, nodeB, { preset: "drive", allowApprove: true });
        const start2 = await apiJson<{ sessionId: number }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link2.linkId}/sessions`,
            {
                body: {
                    operationKey: makeOpKey("delayed-cancel-start"),
                    folder: "Repo",
                    model: link2.modelSpec,
                    message: "write-file:delayed-cancel.txt",
                },
            },
        );

        assert.equal(start2.status, 201);
        const sid2 = start2.data.sessionId;
        const conv2 = sid2 as unknown as ConversationId;
        const { item: itemCancel, pending: pendingCancel } = await fetchPending(link2.linkId, sid2);

        afterIntentHook = async () => {
            await nodeB.app.commands.abort(conv2, ownerB);
            await until(
                () => nodeB.app.approvals.getPending(pendingCancel.id) === undefined,
                "cancelled guard removed",
                10_000,
            );
        };

        hookError = undefined;

        try {
            const cancelRes = await apiJson<{ code?: string }>(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link2.linkId}/approvals/${itemCancel.challenge}`,
                {
                    body: {
                        sessionId: sid2,
                        decision: "allow",
                        payloadHash: itemCancel.payloadHash,
                    },
                },
            );

            if (hookError !== undefined) {
                throw hookError;
            }

            assert.equal(cancelRes.status, 409);
            assert.equal(cancelRes.data.code, "APPROVAL_STALE");
        } finally {
            afterIntentHook = undefined;
        }

        await until(() => !isSessionBusy(nodeB.app, conv2), "cancelled run settles", 10_000);
        assert.equal(existsSync(join(nodeB.folderDir, "delayed-cancel.txt")), false);
        const afterCancelSnap = await nodeB.app.harness.snapshot(DecisionsDoc, conv2, context);

        assert.equal(afterCancelSnap?.calls[pendingCancel.callId!], undefined);
        assert.equal(afterCancelSnap?.peerIntents, undefined);
        assert.equal(
            nodeB.app.readPeerAudit(50).some((r) => r.event === "approval.decided"),
            false,
        );

        // (d) Pending durable intent across REAL B restart is NOT an effective grant on replay!
        // Uses the real built-in `live-database` Lancet Guard rule (`pocket.sqlite`) so the guard
        // runs natively during `PocketApp.open` recovery with zero monkey-patch timing window.
        assert.equal(
            (
                await apiJson(
                    nodeA.base,
                    nodeA.token,
                    `/api/peers/outgoing/${link2.linkId}/sessions/${sid2}/messages`,
                    {
                        body: {
                            operationKey: makeOpKey("delayed-restart"),
                            text: "restart-live-db",
                            mode: "followUp",
                        },
                    },
                )
            ).status,
            200,
        );
        const { item: itemRestart, pending: pendingRestart } = await fetchPending(
            link2.linkId,
            sid2,
        );
        let closeStarted!: Promise<void>;

        afterIntentHook = async (_linkId, challenge) => {
            const snap = await nodeB.app.harness.snapshot(DecisionsDoc, conv2, context);

            assert.ok(snap?.peerIntents?.[challenge] !== undefined);
            assert.equal(snap?.calls[pendingRestart.callId!], undefined);
            // Simulate hard stop/restart right after Phase 1 committed intent, before Phase 2!
            closeStarted = nodeB.close();
            await closeStarted;
        };

        try {
            const restartRes = await apiJson(
                nodeA.base,
                nodeA.token,
                `/api/peers/outgoing/${link2.linkId}/approvals/${itemRestart.challenge}`,
                {
                    body: {
                        sessionId: sid2,
                        decision: "allow",
                        payloadHash: itemRestart.payloadHash,
                    },
                },
            );

            assert.notEqual(restartRes.status, 200);
        } finally {
            afterIntentHook = undefined;
        }

        await closeStarted;

        // Reopen B on the exact same `dataDir`: persisted `peerIntents` MUST NOT grant the call!
        const nodeB2 = await startLoopbackApp("delayed-b-restarted", {
            dataDir: nodeB.dir,
            cwd: nodeB.cwd,
            folderDir: nodeB.folderDir,
            script: scriptB,
        });

        // Wait for restarted B's guard hook to replay and re-ask (NOT auto-allow from intent!).
        await until(
            () => nodeB2.app.approvals.forConversation(conv2).length === 1,
            "restarted B re-asks guard instead of honoring stale intent",
            10_000,
        );
        assert.equal(isSessionBusy(nodeB2.app, conv2), true);

        const afterRestartSnap = await nodeB2.app.harness.snapshot(DecisionsDoc, conv2, context);

        assert.equal(afterRestartSnap?.calls[pendingRestart.callId!], undefined);
        assert.ok(
            afterRestartSnap?.peerIntents?.[itemRestart.challenge] !== undefined,
            "durable pre-crash intent remains non-grant forensic state until settled",
        );

        // Point A at restarted B and verify replaying old challenge is refused with 409 APPROVAL_STALE!
        nodeA.app.peerService()!.updateOutgoingEndpoint(link2.linkId, nodeB2.base);
        await nodeA.app.peerClient().probe(link2.linkId);

        const replayOld = await apiJson<{ code?: string }>(
            nodeA.base,
            nodeA.token,
            `/api/peers/outgoing/${link2.linkId}/approvals/${itemRestart.challenge}`,
            {
                body: {
                    sessionId: sid2,
                    decision: "allow",
                    payloadHash: itemRestart.payloadHash,
                },
            },
        );

        assert.equal(replayOld.status, 409);
        assert.equal(replayOld.data.code, "APPROVAL_STALE");
        assert.equal(nodeB2.app.approvals.forConversation(conv2).length, 1);

        // B-local owner denies the re-asked guard cleanly (pruning the stale intent too)!
        const reAsked = nodeB2.app.approvals.forConversation(conv2)[0]!;

        assert.equal(await nodeB2.app.answerApproval(reAsked.id, false, owner(nodeB2.app)), true);
        await until(() => !isSessionBusy(nodeB2.app, conv2), "restarted B settles cleanly", 10_000);

        const finalSnap = await nodeB2.app.harness.snapshot(DecisionsDoc, conv2, context);

        assert.equal(finalSnap?.calls[pendingRestart.callId!]?.allow, false);
        assert.equal(finalSnap?.calls[pendingRestart.callId!]?.userId, owner(nodeB2.app).id);
        assert.equal(finalSnap?.peerIntents, undefined);
    });
});
