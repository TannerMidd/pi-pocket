// M3 slice 3a: B-side human peer principal, immutable `peerOrigin` provenance across forks,
// linked sessions, extension sessions, and subagents, single narrow fence policy, and bounded
// read-only signed `/peer/v1/*` routes (`sessions`, `sessions/:id/entries`, `events`, `folders`,
// `models`) with post-async revalidation and strict DTO sanitization.
import { cleanUp, home, loadTools, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
    AssistantEntry,
    CompactionEntry,
    type ConversationId,
    type EntryRecord,
    ToolResultEntry,
    UserEntry,
} from "@earendil-works/pi-durable";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { DeletedDoc, SessionsDoc, SubagentsDoc } from "../src/server/docs.ts";
import {
    ATTACHMENTS_HEADING,
    COMMAND_ENTRY,
    CONTEXT_BLOCK,
    FILE_BLOCK,
    NOTE_ENTRY,
    SHELL_ENTRY,
    UPLOAD_INPUT,
} from "../src/server/entry-format.ts";
import { isUserEntryKind } from "../src/server/entry-format.ts";
import { createHandler } from "../src/server/http.ts";
import {
    PEER_ADVERTISED_CAPABILITIES,
    type PeerIngressLimits,
} from "../src/server/http/peer-routes.ts";
import {
    assertPeerScope,
    assertPeerSessionAccess,
    ceilingFromPreset,
    createPairRequest,
    createPeerOrigin,
    createPeerPrincipal,
    evaluatePeerSessionAccess,
    GENERIC_PEER_MODEL_ERROR,
    GENERIC_PEER_RUN_FAILURE,
    generateEphemeralPeerIdentity,
    isPeerPrincipalId,
    parsePairingString,
    parseUntrustedDescriptor,
    PEER_CAPABILITY_SESSIONS_V1,
    peerAuditPath,
    peerPrincipalId,
    PeerProtocolError,
    pinPeerDescriptor,
    projectPeerSessionEntries,
    projectRawEntryToPeer,
    resolvePeerAllowedFolders,
    resolvePeerAllowedModels,
    sanitizePeerOneLine,
    sanitizePeerPlainText,
    signPeerRequest,
    validatePeerFolderBindings,
    validatePeerOrigin,
    verifyPeerResponse,
    type PeerEntriesResponse,
    type PeerEventsResponse,
    type PeerFoldersResponse,
    type PeerModelsResponse,
    type PeerSessionsListResponse,
    type StoredIncomingLink,
} from "../src/server/peers/index.ts";

const context = BACKGROUND_CONTEXT;
const openServers: Server[] = [];
const openApps: PocketApp[] = [];

function fakeClock(startMs = 1_700_000_000_000) {
    let current = startMs;

    return {
        now: () => current,
        advance(ms: number) {
            current += ms;
        },
    };
}

async function openTestApp(dataDir: string, extra: Partial<OpenOptions> = {}): Promise<PocketApp> {
    const model = scriptedModel();
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        ...extra,
    });

    openApps.push(app);

    return app;
}

async function startTestServer(
    app: PocketApp,
    peerIngress?: Partial<PeerIngressLimits>,
): Promise<{ server: Server; port: number; base: string }> {
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
            peerIngress,
        }),
    );

    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return { server, port, base: `http://127.0.0.1:${port}` };
}

async function closeServer(server: Server): Promise<void> {
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

function rawHttp(
    port: number,
    options: {
        method: string;
        rawPath: string;
        headers?: Record<string, string>;
        body?: Buffer | string;
    },
): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
}> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                host: "127.0.0.1",
                port,
                method: options.method,
                path: options.rawPath,
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];

                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    }),
                );
            },
        );

        req.on("error", reject);

        if (options.body !== undefined) {
            req.end(options.body);
        } else {
            req.end();
        }
    });
}

/** Pair and confirm one incoming peer link on B directly via PeerService (disposable test identity). */
function pairIncomingOnB(
    appB: PocketApp,
    clock: ReturnType<typeof fakeClock>,
    ceiling: ReturnType<typeof ceilingFromPreset>,
    callerName: string,
) {
    const serviceB = appB.peerService()!;
    const peerA = generateEphemeralPeerIdentity(clock);
    const offer = serviceB.createPairingOffer({
        endpoint: "https://peer-b.example.test",
        ceiling,
    });
    const parsed = parsePairingString(offer.pairingString);
    const pinnedB = pinPeerDescriptor(
        parseUntrustedDescriptor(serviceB.descriptor(PEER_ADVERTISED_CAPABILITIES)),
        parsed.fingerprint,
        clock,
    );
    const { rawBody, exchange } = createPairRequest({
        identityA: peerA,
        parsedPairing: parsed,
        pinnedDescriptorB: pinnedB,
        callerName,
        clock,
    });
    const redeemed = serviceB.redeemPairingOffer(rawBody);
    const paired = exchange.verifyResponse(redeemed.rawResponse, { clock });
    const incoming = serviceB.confirmPendingPairing(
        redeemed.pendingConfirmation.linkId,
        peerA.fingerprint,
    );

    parsed.dispose();
    exchange.dispose();

    return { peerA, paired, incoming };
}

/** Sign and send one GET/POST peer request to B and verify B's signed reply. */
async function signedPeerCall<T = unknown>(
    port: number,
    clock: ReturnType<typeof fakeClock>,
    ctx: ReturnType<typeof pairIncomingOnB>,
    method: "GET" | "POST",
    path: string,
    query = "",
    options: { role?: "person" | "agent"; expectSigned?: boolean } = {},
): Promise<{ status: number; data: T; rawBody: Buffer }> {
    const signed = signPeerRequest({
        identity: ctx.peerA,
        targetPeerId: ctx.paired.peerId,
        linkId: ctx.incoming.linkId,
        role: options.role ?? "person",
        method,
        path,
        query,
        clock,
    });
    const rawTarget = query === "" ? path : `${path}?${query}`;
    const res = await rawHttp(port, {
        method,
        rawPath: rawTarget,
        headers: { ...signed.headers },
    });

    if (options.expectSigned !== false) {
        verifyPeerResponse({
            expectedResponderPeerId: ctx.paired.peerId,
            expectedResponderPublicKey: ctx.paired.publicKey,
            expectedCallerPeerId: ctx.peerA.id,
            expectedLinkId: ctx.incoming.linkId,
            expectedRequestNonce: signed.nonce,
            method,
            path,
            status: res.status,
            headers: res.headers,
            rawBody: res.body,
            clock,
        });
    }

    return {
        status: res.status,
        data: JSON.parse(res.body.toString("utf8")) as T,
        rawBody: res.body,
    };
}

after(async () => {
    for (const server of openServers) {
        await closeServer(server).catch(() => {});
    }

    for (const app of openApps) {
        await app.close().catch(() => {});
    }

    cleanUp();
});

describe("M3 slice 3a: PeerPrincipal, PeerOrigin validation, and single narrow fence policy", () => {
    test("enforces non-owner principal, immutable PeerOrigin schema, full reach/exclusion matrix, folders default-deny, and model scope", () => {
        const clock = fakeClock();
        const idA = generateEphemeralPeerIdentity(clock);
        const linkId1 = "1".repeat(32);
        const linkId2 = "2".repeat(32);
        const origin1 = createPeerOrigin(linkId1);
        const origin2 = createPeerOrigin(linkId2);

        assert.equal(origin1.principalId, peerPrincipalId(linkId1));
        assert.equal(isPeerPrincipalId(origin1.principalId), true);
        assert.equal(isPeerPrincipalId("owner"), false);

        // Rejects forged PeerOrigin fields (paths, mismatched principal, extra keys)
        assert.throws(
            () =>
                validatePeerOrigin({
                    linkId: linkId1,
                    principalId: peerPrincipalId(linkId2),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.throws(
            () =>
                validatePeerOrigin({
                    linkId: linkId1,
                    principalId: peerPrincipalId(linkId1),
                    cwd: "/tmp/secret",
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        const makeLink = (
            linkId: string,
            reach: "own" | "all",
            scopes: ("list" | "read" | "start")[],
        ) =>
            ({
                direction: "incoming",
                linkId,
                peerId: idA.id,
                publicKey: idA.publicKey,
                fingerprint: idA.fingerprint,
                peerName: "Laptop",
                ceiling: ceilingFromPreset(reach === "own" ? "orchestrate" : "drive", {
                    folders: ["project", "unmapped"],
                    models: ["faux/faux-1"],
                }),
                confirmedAt: 1000,
                lastUsedAt: 1000,
            }) as StoredIncomingLink;

        const ownLink = makeLink(linkId1, "own", ["list", "read", "start"]);
        const allLink: StoredIncomingLink = {
            ...makeLink(linkId2, "all", ["list", "read"]),
            ceiling: ceilingFromPreset("watch"),
        };
        const pOwn = createPeerPrincipal(ownLink);
        const pAll = createPeerPrincipal(allLink);

        assert.equal(pOwn.role, "peer");
        assert.equal(pOwn.kind, "peer");
        assert.equal(pOwn.id, `peer:${linkId1}`);
        assert.equal("token" in pOwn, false);
        assert.equal("tokenHash" in pOwn, false);

        // Scope enforcement
        assertPeerScope(pOwn, "start");
        assert.throws(
            () => assertPeerScope(pAll, "start"),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "SCOPE_FORBIDDEN" &&
                err.status === 403,
        );

        const ordinary = {
            sessionId: 10,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: false,
            isWorkspace: false,
            peerOrigin: undefined,
        };
        const ownSession = { ...ordinary, sessionId: 11, peerOrigin: origin1 };
        const foreignSession = { ...ordinary, sessionId: 12, peerOrigin: origin2 };
        const pipSession = { ...ordinary, sessionId: 13, isPip: true };
        const workspaceSession = { ...ordinary, sessionId: 14, isWorkspace: true };
        const removedSession = { ...ordinary, sessionId: 15, removed: true };
        const internalSession = { ...ordinary, sessionId: 16, isSubagentOrInternal: true };
        const missingSession = { ...ordinary, sessionId: 17, exists: false };

        // Reach "own": ONLY ownSession allowed
        assert.equal(evaluatePeerSessionAccess(pOwn, ownSession).allowed, true);
        assert.deepEqual(evaluatePeerSessionAccess(pOwn, ordinary), {
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "outside_own_reach",
        });
        assert.deepEqual(evaluatePeerSessionAccess(pOwn, foreignSession), {
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "foreign_peer_origin",
        });

        // Reach "all": ordinary + own (origin2) allowed; foreign origin1 STILL 404 (rule 41)!
        assert.equal(evaluatePeerSessionAccess(pAll, ordinary).allowed, true);
        assert.equal(evaluatePeerSessionAccess(pAll, foreignSession).allowed, true);
        assert.deepEqual(evaluatePeerSessionAccess(pAll, ownSession), {
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "foreign_peer_origin",
        });

        // PiP, workspace, removed, internal, missing ALWAYS denied for BOTH own & all
        for (const p of [pOwn, pAll]) {
            assert.equal(evaluatePeerSessionAccess(p, pipSession).allowed, false);
            assert.throws(
                () => assertPeerSessionAccess(p, pipSession),
                (err: unknown) => err instanceof PeerProtocolError && err.status === 403,
            );
            assert.throws(
                () => assertPeerSessionAccess(p, workspaceSession),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "WORKSPACE_FORBIDDEN" &&
                    err.status === 403,
            );
            assert.throws(
                () => assertPeerSessionAccess(p, removedSession),
                (err: unknown) => err instanceof PeerProtocolError && err.status === 404,
            );
            assert.throws(
                () => assertPeerSessionAccess(p, internalSession),
                (err: unknown) => err instanceof PeerProtocolError && err.status === 404,
            );
            assert.throws(
                () => assertPeerSessionAccess(p, missingSession),
                (err: unknown) => err instanceof PeerProtocolError && err.status === 404,
            );
        }

        // Folder bindings: default-deny when empty, rejects workspace URIs, returns labels only
        const emptyBindings = validatePeerFolderBindings(undefined, {
            isWorkspaceUri: (p) => p.includes("://"),
            checkLocalDirectory: (p) => p,
        });

        assert.deepEqual(resolvePeerAllowedFolders(pOwn.ceiling, emptyBindings), []);
        assert.throws(
            () =>
                validatePeerFolderBindings(
                    { project: "ssh://box/repo" },
                    {
                        isWorkspaceUri: (p) => p.includes("://"),
                        checkLocalDirectory: (p) => p,
                    },
                ),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "WORKSPACE_FORBIDDEN",
        );

        const realBindings = validatePeerFolderBindings(
            { project: work },
            {
                isWorkspaceUri: (p) => p.includes("://"),
                checkLocalDirectory: (p) => p,
            },
        );
        const folders = resolvePeerAllowedFolders(pOwn.ceiling, realBindings);

        assert.deepEqual(folders, [{ label: "project" }]);
        assert.equal(JSON.stringify(folders).includes(work), false);

        // Allowed models: ONLY the intersection of stored ceiling.models and current availability.
        // An empty ceiling.models list ALWAYS authorizes zero models (never falls back or widens).
        assert.deepEqual(resolvePeerAllowedModels(pOwn.ceiling, ["faux/faux-1", "faux/faux-2"]), [
            "faux/faux-1",
        ]);
        assert.deepEqual(resolvePeerAllowedModels(pOwn.ceiling, ["faux/faux-2"]), []);
        assert.deepEqual(
            resolvePeerAllowedModels(pAll.ceiling, ["faux/faux-1", "faux/faux-2"]),
            [],
        );
    });
});

describe("M3 slice 3a: real PocketApp peerOrigin propagation, immutability, workspace & model guards", () => {
    test("propagates peerOrigin across nested forks, linked sessions, extension sessions, and subagents; blocks browser forging, workspace URIs, and out-of-scope models", async () => {
        const clock = fakeClock();
        const dir = join(root, "s3a-lineage");
        const app = await openTestApp(dir, { now: clock.now });
        const owner = app.config.users[0]!;
        const { server, base } = await startTestServer(app);

        app.enablePeers();

        // Register a mock `ssh` workspace provider so workspace URI tests exercise real provider guards
        app.registerWorkspaceProvider("ssh", {
            isolated: false,
            env: () => ({}) as never,
            resolveCwd: async (uri) => uri,
            describe: (cwd) => ({ displayPath: cwd }),
        });

        const link = pairIncomingOnB(
            app,
            clock,
            ceilingFromPreset("orchestrate", { models: ["faux/faux-1"] }),
            "Home A",
        );
        const origin = createPeerOrigin(link.incoming.linkId);

        // Peer principal is NEVER in People (`config.users`) and cannot sign in to `/api/*`
        assert.equal(
            app.config.users.some((u) => u.id === origin.principalId),
            false,
        );

        // 1. Browser POST /api/sessions CANNOT forge or supply `peerOrigin`
        const browserCreate = await fetch(`${base}/api/sessions`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify({
                cwd: work,
                title: "Ordinary from browser",
                peerOrigin: origin,
            }),
        });

        assert.equal(browserCreate.status, 200);
        const ordinaryId = ((await browserCreate.json()) as { id: number })
            .id as unknown as ConversationId;

        assert.equal(app.sessionMeta(ordinaryId)?.peerOrigin, undefined);
        assert.equal(app.peerOriginOf(ordinaryId), undefined);

        // 2. Trusted creation with `peerOrigin` blocks workspace URIs, stamps local session cleanly
        await assert.rejects(
            () =>
                app.commands.createSession(
                    owner,
                    { cwd: "ssh://box/secret", title: "Bad peer workspace" },
                    { peerOrigin: origin },
                ),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );

        const { id: peerSessionId } = await app.commands.createSession(
            owner,
            { cwd: work, title: "Peer Root" },
            {
                peerOrigin: origin,
                model: { provider: "faux", modelId: "faux-1" },
            },
        );

        assert.deepEqual(app.sessionMeta(peerSessionId)?.peerOrigin, origin);

        // Rename / archive NEVER clears or overrides peerOrigin
        await app.commands.updateSession(peerSessionId, owner, { title: "Peer Root Renamed" });
        assert.deepEqual(app.sessionMeta(peerSessionId)?.peerOrigin, origin);

        // 3. Nested forks inherit exact immutable `peerOrigin`
        const { id: fork1 } = await app.commands.fork(peerSessionId, owner, {});
        const { id: fork2 } = await app.commands.fork(fork1, owner, {});

        assert.deepEqual(app.sessionMeta(fork1)?.peerOrigin, origin);
        assert.deepEqual(app.sessionMeta(fork2)?.peerOrigin, origin);

        // 4. Configure on peer-origin session blocks workspace moves AND out-of-scope model changes
        await assert.rejects(
            () => app.commands.configure(peerSessionId, owner, { cwd: "ssh://box/secret" }),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        await assert.rejects(
            () =>
                app.commands.configure(fork2, owner, {
                    model: { provider: "faux", modelId: "faux-2" },
                }),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        // Allowed model within link ceiling succeeds
        await app.commands.configure(fork2, owner, {
            model: { provider: "faux", modelId: "faux-1" },
        });

        // 5. Linked session (`team start`): blocks workspace URI (403) and propagates `peerOrigin` on local start
        app.config.subagentModels = ["faux/faux-1", "faux/faux-2"];
        await app.commands.submit(peerSessionId, owner, { text: "hello", requestId: "req-1" });
        await until(() => !app.isBusy(peerSessionId), "peerSessionId idle");

        await assert.rejects(
            () =>
                app.linkedSessions.start(
                    peerSessionId,
                    {
                        title: "Remote Worker",
                        message: "run on box",
                        cwd: "ssh://box/secret",
                        model: "faux/faux-1",
                    },
                    "key-remote",
                ),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        await assert.rejects(
            () =>
                app.linkedSessions.start(
                    peerSessionId,
                    {
                        title: "Bad Model Worker",
                        message: "use forbidden model",
                        cwd: work,
                        model: "faux/faux-2",
                    },
                    "key-bad-model",
                ),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );

        const linkedChild = await app.linkedSessions.start(
            peerSessionId,
            {
                title: "Local Worker",
                message: "local work",
                cwd: work,
                model: "faux/faux-1",
            },
            "key-local",
        );

        await until(() => !app.isBusy(linkedChild.session), "linkedChild idle");
        assert.deepEqual(app.sessionMeta(linkedChild.session)?.peerOrigin, origin);

        // 6. ExtensionSessions.start from a peer-origin session blocks workspace URIs and propagates `peerOrigin`
        await assert.rejects(
            () =>
                app.extensionSessions.start(
                    peerSessionId,
                    { title: "Ext Remote", cwd: "ssh://box/secret" },
                    "ext-remote",
                ),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        const extChild = await app.extensionSessions.start(
            peerSessionId,
            { title: "Ext Local", cwd: work, model: "faux/faux-1" },
            "ext-local",
        );

        assert.deepEqual(app.sessionMeta(extChild.session)?.peerOrigin, origin);

        // 7. Subagent descendant inherits `peerOrigin` via `rootOf(subagentId)`
        let subagentId!: ConversationId;

        await app.harness.commit(async (tx) => {
            const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
            const subs = await tx.doc(SubagentsDoc, peerSessionId);

            subs.agents["helper"] = { conversationId: child.id, reported: [] };
            subagentId = child.id;
        }, context);
        await until(() => app.parentOf(subagentId) === peerSessionId, "subagent parent tracked");
        assert.deepEqual(app.peerOriginOf(subagentId), origin);
        assert.equal(app.isPeerOriginConversation(subagentId), true);
        assert.equal(app.peerSessionSubject(subagentId).isSubagentOrInternal, true);

        await closeServer(server);
    });
});

describe("M3 slice 3a: B read-only signed /peer/v1/* routes, DTO sanitization, events, folders/models, and post-async revalidation", () => {
    test("fences sessions, entries, events, folders, and models across real PocketApp records and rechecks on narrow/revoke/disable", async () => {
        const clock = fakeClock();
        const dir = join(root, "s3a-routes");
        const boundDir = join(root, "s3a-bound-project");

        mkdirSync(boundDir, { recursive: true });

        let afterEntriesHook:
            ((sessionId: number, linkId: string) => Promise<void> | void) | undefined;
        const app = await openTestApp(dir, {
            now: clock.now,
            peerFolderBindings: { project: boundDir },
        });
        const owner = app.config.users[0]!;
        const { server, port } = await startTestServer(app, {
            maxPerAddress: 200,
            maxGlobal: 400,
            afterEntriesRead: async (sessionId, linkId) => {
                await afterEntriesHook?.(sessionId, linkId);
            },
        });

        app.enablePeers();
        app.registerWorkspaceProvider("ssh", {
            isolated: false,
            env: () => ({}) as never,
            resolveCwd: async (uri) => uri,
            describe: (cwd) => ({ displayPath: cwd }),
        });

        // Two distinct confirmed links:
        // linkOwn: reach "own", scopes list/read/start, folders ["project", "unmapped"], models ["faux/faux-1"]
        // linkAll: reach "all", scopes list/read only (watch preset — NO start scope)
        const linkOwn = pairIncomingOnB(
            app,
            clock,
            ceilingFromPreset("orchestrate", {
                folders: ["project", "unmapped"],
                models: ["faux/faux-1"],
            }),
            "Own Link A",
        );
        const linkAll = pairIncomingOnB(
            app,
            clock,
            ceilingFromPreset("watch", { models: ["faux/faux-1"] }),
            "Watch Link A",
        );

        // 1. Descriptor advertises implemented P1 capabilities ONLY (no worktree, approve, or agent capability)
        const descRes = await rawHttp(port, { method: "GET", rawPath: "/peer/v1/descriptor" });

        assert.equal(descRes.status, 200);
        const desc = JSON.parse(descRes.body.toString("utf8")) as { capabilities: string[] };

        const expectedCapabilities = app.peerWorktreeDestinationSafety().safe
            ? [...PEER_ADVERTISED_CAPABILITIES]
            : PEER_ADVERTISED_CAPABILITIES.filter((cap) => cap !== "peer.worktree.v1");

        assert.deepEqual(desc.capabilities, expectedCapabilities);
        assert.deepEqual(desc.capabilities, [...app.peerAdvertisedCapabilities()]);
        assert.equal(desc.capabilities.includes(PEER_CAPABILITY_SESSIONS_V1), true);

        // Unsigned session mutation routes are refused with 401; encoded/non-exact routes stay 404
        assert.equal(
            (await rawHttp(port, { method: "POST", rawPath: "/peer/v1/sessions" })).status,
            401,
        );
        assert.equal(
            (await rawHttp(port, { method: "POST", rawPath: "/peer/v1/sessions/1/messages" }))
                .status,
            401,
        );
        assert.equal(
            (await rawHttp(port, { method: "POST", rawPath: "/peer/v1/sessions/1/stop" })).status,
            401,
        );
        assert.equal(
            (await rawHttp(port, { method: "GET", rawPath: "/peer/v1/sessions/%31/entries" }))
                .status,
            404,
        );

        // Unauth and agent calls refused
        assert.equal(
            (await rawHttp(port, { method: "GET", rawPath: "/peer/v1/sessions" })).status,
            401,
        );
        const agentDenied = await signedPeerCall<{ code: string }>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/sessions",
            "",
            { role: "agent", expectSigned: false },
        );

        assert.equal(agentDenied.status, 403);
        assert.equal(agentDenied.data.code, "ROLE_FORBIDDEN");

        // 2. Create real sessions of every kind on B
        const { id: ordinaryId } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Ordinary \u202eHiddenBidi\nSecondLine",
        });

        app.setStep(ordinaryId, {
            text: "\x1b[31mBuilding\u202e\nnext\x1b[0m",
            at: clock.now(),
        });

        const { id: ownPeerId } = await app.commands.createSession(
            owner,
            { cwd: work, title: "LinkOwn Session" },
            {
                peerOrigin: createPeerOrigin(linkOwn.incoming.linkId),
                model: { provider: "faux", modelId: "faux-1" },
            },
        );
        const { id: ownForkId } = await app.commands.fork(ownPeerId, owner, {});
        const { id: foreignPeerId } = await app.commands.createSession(
            owner,
            { cwd: work, title: "LinkAll Own Session" },
            {
                peerOrigin: createPeerOrigin(linkAll.incoming.linkId),
                model: { provider: "faux", modelId: "faux-1" },
            },
        );
        const { id: workspaceId } = await app.commands.createSession(owner, {
            cwd: "ssh://secret-box/private-repo",
            title: "SSH Secret Session",
        });
        const { id: pipId } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Owner PiP",
        });

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(pipId)]!.pip = owner.id;
        }, context);

        // Create and remove a session to verify removed sessions stay excluded
        const { id: removedId } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Removed Session",
        });

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const deleted = await tx.doc(DeletedDoc);

            delete sessions.items[String(removedId)];
            deleted.items[String(removedId)] = {
                title: "Removed Session",
                cwd: work,
                conversations: [Number(removedId)],
                by: owner.id,
                at: clock.now(),
            };
        }, context);

        // Create an internal subagent conversation under ordinaryId
        let subagentId!: ConversationId;

        await app.harness.commit(async (tx) => {
            const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
            const subs = await tx.doc(SubagentsDoc, ordinaryId);

            subs.agents["worker"] = { conversationId: child.id, reported: [] };
            subagentId = child.id;
        }, context);
        await until(() => app.parentOf(subagentId) === ordinaryId, "subagent parent tracked");

        // Populate rich entries on `ordinaryId` with sensitive paths, raw tool results, HTML, and shell output
        await app.harness.commit(async (tx) => {
            await tx.appendEntry(ordinaryId, {
                kind: UserEntry.kind,
                model: [
                    {
                        role: "user",
                        content: `Check the build${ATTACHMENTS_HEADING}- /etc/shadow-secret-path.txt`,
                        timestamp: clock.now(),
                    },
                ],
            });
            await tx.appendEntry(ordinaryId, {
                kind: AssistantEntry.kind,
                model: [
                    {
                        role: "assistant",
                        content: [
                            { type: "thinking", thinking: "TOP_SECRET_THOUGHT" },
                            { type: "text", text: "Running check now.\u202e" },
                            {
                                type: "toolCall",
                                id: "call-1",
                                name: "read",
                                arguments: { path: "/home/secret/private-key.pem" },
                            },
                        ],
                        api: "anthropic-messages",
                        provider: "faux",
                        model: "faux-1",
                        usage: {
                            input: 1,
                            output: 1,
                            cacheRead: 0,
                            cacheWrite: 0,
                            totalTokens: 2,
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                        },
                        stopReason: "toolUse",
                        timestamp: clock.now(),
                    },
                ],
            });
            await tx.appendEntry(ordinaryId, {
                kind: ToolResultEntry.kind,
                model: [
                    {
                        role: "toolResult",
                        toolCallId: "call-1",
                        toolName: "read",
                        content: [
                            {
                                type: "text",
                                text: "RAW_TOOL_SECRET_OUTPUT <html><script>alert(1)</script></html>",
                            },
                        ],
                        details: { hostPath: "/home/secret/private-key.pem" },
                        isError: false,
                        timestamp: clock.now(),
                    },
                ],
            });
            await tx.appendEntry(ordinaryId, {
                kind: SHELL_ENTRY,
                data: {
                    command: "cat /etc/secret-shell-cmd",
                    output: "RAW_SHELL_STDOUT_SECRET",
                    code: 0,
                },
            });
        }, context);

        // 3. GET /peer/v1/sessions — reach "own" vs "all", exclusions, sanitization, zero paths
        const listOwn = await signedPeerCall<PeerSessionsListResponse>(
            port,
            clock,
            linkOwn,
            "GET",
            "/peer/v1/sessions",
        );

        assert.equal(listOwn.status, 200);
        const ownIds = listOwn.data.sessions.map((s) => s.id).sort((a, b) => a - b);

        assert.deepEqual(
            ownIds,
            [Number(ownPeerId), Number(ownForkId)].sort((a, b) => a - b),
        );
        assert.equal(
            listOwn.data.sessions.every((s) => s.ownOrigin === true),
            true,
        );

        const listAll = await signedPeerCall<PeerSessionsListResponse>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/sessions",
        );

        assert.equal(listAll.status, 200);
        const allIds = listAll.data.sessions.map((s) => s.id).sort((a, b) => a - b);

        assert.deepEqual(
            allIds,
            [Number(ordinaryId), Number(foreignPeerId)].sort((a, b) => a - b),
        );
        // Never includes linkOwn's foreign peerOrigin, PiP, workspace, removed, or subagent!
        assert.equal(allIds.includes(Number(ownPeerId)), false);
        assert.equal(allIds.includes(Number(ownForkId)), false);
        assert.equal(allIds.includes(Number(pipId)), false);
        assert.equal(allIds.includes(Number(workspaceId)), false);
        assert.equal(allIds.includes(Number(removedId)), false);
        assert.equal(allIds.includes(Number(subagentId)), false);

        const ordinaryRow = listAll.data.sessions.find((s) => s.id === Number(ordinaryId))!;

        assert.equal(ordinaryRow.title, "Ordinary HiddenBidi SecondLine");
        assert.equal(ordinaryRow.step, "Building next");
        assert.equal(listAll.rawBody.toString("utf8").includes(work), false);
        assert.equal(listAll.rawBody.toString("utf8").includes("ssh://"), false);

        // 4. GET /peer/v1/sessions/:id/entries — paging, strict DTO redaction, fence denials
        const page1 = await signedPeerCall<PeerEntriesResponse>(
            port,
            clock,
            linkAll,
            "GET",
            `/peer/v1/sessions/${Number(ordinaryId)}/entries`,
            "after=0&limit=2",
        );

        assert.equal(page1.status, 200);
        assert.equal(page1.data.entries.length, 2);
        assert.equal(page1.data.hasMore, true);

        const page2 = await signedPeerCall<PeerEntriesResponse>(
            port,
            clock,
            linkAll,
            "GET",
            `/peer/v1/sessions/${Number(ordinaryId)}/entries`,
            `after=${page1.data.nextAfter}&limit=10`,
        );

        assert.equal(page2.status, 200);
        assert.equal(page2.data.entries.length, 2);
        assert.equal(page2.data.hasMore, false);

        const combinedEntries = [...page1.data.entries, ...page2.data.entries];
        const combinedText = JSON.stringify(combinedEntries);

        assert.equal(combinedEntries[0]?.kind, "user");
        assert.equal(combinedEntries[1]?.kind, "assistant");
        assert.equal(combinedEntries[2]?.kind, "tool_summary");
        assert.equal(combinedEntries[3]?.kind, "notice");

        // Zero disclosure of raw tool output, tool args/paths, thinking, attachment paths, or shell stdout!
        for (const leaked of [
            "shadow-secret-path",
            "TOP_SECRET_THOUGHT",
            "private-key.pem",
            "RAW_TOOL_SECRET_OUTPUT",
            "<script>",
            "secret-shell-cmd",
            "RAW_SHELL_STDOUT_SECRET",
            work,
        ]) {
            assert.equal(
                combinedText.includes(leaked),
                false,
                `Leaked forbidden transcript content: ${leaked}`,
            );
        }

        // Fence denials on direct entries reads (all signed!)
        assert.equal(
            (
                await signedPeerCall(
                    port,
                    clock,
                    linkOwn,
                    "GET",
                    `/peer/v1/sessions/${Number(ordinaryId)}/entries`,
                )
            ).status,
            404,
        );
        assert.equal(
            (
                await signedPeerCall(
                    port,
                    clock,
                    linkAll,
                    "GET",
                    `/peer/v1/sessions/${Number(ownPeerId)}/entries`,
                )
            ).status,
            404,
        );
        assert.equal(
            (
                await signedPeerCall(
                    port,
                    clock,
                    linkAll,
                    "GET",
                    `/peer/v1/sessions/${Number(pipId)}/entries`,
                )
            ).status,
            403,
        );
        assert.equal(
            (
                await signedPeerCall(
                    port,
                    clock,
                    linkAll,
                    "GET",
                    `/peer/v1/sessions/${Number(workspaceId)}/entries`,
                )
            ).status,
            403,
        );
        assert.equal(
            (
                await signedPeerCall(
                    port,
                    clock,
                    linkAll,
                    "GET",
                    `/peer/v1/sessions/${Number(removedId)}/entries`,
                )
            ).status,
            404,
        );
        assert.equal(
            (
                await signedPeerCall(
                    port,
                    clock,
                    linkAll,
                    "GET",
                    `/peer/v1/sessions/${Number(subagentId)}/entries`,
                )
            ).status,
            404,
        );

        // 5. GET /peer/v1/folders & /peer/v1/models — scope gated, explicit owner bindings only, zero paths
        assert.equal(
            (await signedPeerCall(port, clock, linkAll, "GET", "/peer/v1/folders")).status,
            403,
        );
        assert.equal(
            (await signedPeerCall(port, clock, linkAll, "GET", "/peer/v1/models")).status,
            403,
        );

        const foldersRes = await signedPeerCall<PeerFoldersResponse>(
            port,
            clock,
            linkOwn,
            "GET",
            "/peer/v1/folders",
        );

        assert.equal(foldersRes.status, 200);
        assert.deepEqual(foldersRes.data.folders, [{ label: "project" }]);
        assert.equal(foldersRes.rawBody.toString("utf8").includes(boundDir), false);

        const modelsRes = await signedPeerCall<PeerModelsResponse>(
            port,
            clock,
            linkOwn,
            "GET",
            "/peer/v1/models",
        );

        assert.equal(modelsRes.status, 200);
        assert.deepEqual(
            modelsRes.data.models.map((m) => m.id),
            ["faux/faux-1"],
        );

        // 6. GET /peer/v1/events — link-scoped opaque cursor, fenced by reach, cross-link cursor rejected
        await app.commands.updateSession(ordinaryId, owner, { title: "Ordinary Renamed" });
        await app.commands.updateSession(ownPeerId, owner, { title: "LinkOwn Renamed" });
        await app.commands.updateSession(workspaceId, owner, { title: "SSH Renamed" });

        // Let queued AppEventBus microtasks deliver to PeerEventFeed
        await new Promise((resolve) => setImmediate(resolve));

        const evOwn = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            linkOwn,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(evOwn.status, 200);
        assert.ok(evOwn.data.events.some((e) => e.sessionId === Number(ownPeerId)));
        assert.equal(
            evOwn.data.events.some(
                (e) =>
                    e.sessionId === Number(ordinaryId) ||
                    e.sessionId === Number(workspaceId) ||
                    e.sessionId === Number(foreignPeerId),
            ),
            false,
        );

        // Using linkOwn's opaque cursor on linkAll fails closed with signed 400
        const stolenCursor = await signedPeerCall<{ code: string }>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/events",
            `cursor=${encodeURIComponent(evOwn.data.nextCursor)}`,
        );

        assert.equal(stolenCursor.status, 400);
        assert.equal(stolenCursor.data.code, "INVALID_INPUT");

        const evAll = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(evAll.status, 200);
        assert.ok(evAll.data.events.some((e) => e.sessionId === Number(ordinaryId)));
        assert.equal(
            evAll.data.events.some(
                (e) => e.sessionId === Number(ownPeerId) || e.sessionId === Number(workspaceId),
            ),
            false,
        );

        // 7. Post-async revalidation: narrow / revoke / disable during async entries read releases ZERO data
        afterEntriesHook = (_sid, lid) => {
            const current = app.peerService()!.getIncomingLink(lid)!;

            app.peerService()!.narrowIncomingLink(lid, {
                ...current.ceiling,
                reach: "own",
            });
        };

        const narrowedMidRead = await signedPeerCall<{ code: string }>(
            port,
            clock,
            linkAll,
            "GET",
            `/peer/v1/sessions/${Number(ordinaryId)}/entries`,
        );

        assert.equal(narrowedMidRead.status, 404);
        assert.equal(narrowedMidRead.rawBody.toString("utf8").includes("Check the build"), false);

        // Now linkAll has reach "own" — buffered ordinary events are also hidden immediately
        const evAllAfterNarrow = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(
            evAllAfterNarrow.data.events.some((e) => e.sessionId === Number(ordinaryId)),
            false,
        );

        // Revoke mid-flight during async entries read of linkAll's own session -> signed 401, ZERO data
        afterEntriesHook = (_sid, lid) => {
            app.peerService()!.revokeIncomingLink(lid);
        };

        const revokedMidRead = await signedPeerCall<{ code: string }>(
            port,
            clock,
            linkAll,
            "GET",
            `/peer/v1/sessions/${Number(foreignPeerId)}/entries`,
        );

        assert.equal(revokedMidRead.status, 401);
        assert.equal(revokedMidRead.rawBody.toString("utf8").includes("entries"), false);

        // Disable mid-flight during async entries read of linkOwn -> 404, ZERO data
        afterEntriesHook = () => {
            app.disablePeers();
        };

        const disabledMidRead = await signedPeerCall(
            port,
            clock,
            linkOwn,
            "GET",
            `/peer/v1/sessions/${Number(ownPeerId)}/entries`,
            "",
            { expectSigned: false },
        );

        assert.equal(disabledMidRead.status, 404);
        assert.equal(disabledMidRead.rawBody.toString("utf8").includes("entries"), false);

        // Audit on B recorded fixed op labels and never leaked raw paths
        const rawAudit = readFileSync(peerAuditPath(dir), "utf8");

        assert.equal(rawAudit.includes("private-key.pem"), false);
        assert.equal(rawAudit.includes(boundDir), false);
        assert.ok(rawAudit.includes("peer.sessions.entries"));
        assert.ok(rawAudit.includes("peer.folders"));

        await closeServer(server);
    });

    test("default-deny folders when no owner peerFolderBindings are configured, and enforces response byte cap", async () => {
        const clock = fakeClock();
        const dir = join(root, "s3a-bounds");
        const app = await openTestApp(dir, { now: clock.now });
        const owner = app.config.users[0]!;
        const { server, port } = await startTestServer(app, {
            maxResponseBytes: 180,
        });

        app.enablePeers();

        const link = pairIncomingOnB(
            app,
            clock,
            ceilingFromPreset("drive", { folders: ["workspace"] }),
            "Bounded A",
        );

        // Without explicit owner folder bindings -> default-deny empty list
        const foldersRes = await signedPeerCall<PeerFoldersResponse>(
            port,
            clock,
            link,
            "GET",
            "/peer/v1/folders",
        );

        assert.equal(foldersRes.status, 200);
        assert.deepEqual(foldersRes.data.folders, []);

        // Create a session with an entry larger than the 180-byte test cap -> signed 413 SIZE_LIMIT
        const { id: bigSession } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Big Session",
        });

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(bigSession, {
                kind: UserEntry.kind,
                model: [
                    {
                        role: "user",
                        content: "x".repeat(400),
                        timestamp: clock.now(),
                    },
                ],
            });
        }, context);

        const overflowRes = await signedPeerCall<{ code: string }>(
            port,
            clock,
            link,
            "GET",
            `/peer/v1/sessions/${Number(bigSession)}/entries`,
        );

        assert.equal(overflowRes.status, 413);
        assert.equal(overflowRes.data.code, "SIZE_LIMIT");

        await closeServer(server);
    });
});

describe("M3 slice 3a fixes (review-7): model grant narrowing, secret redaction, raw projection, cancellation, and lazy SQLite", () => {
    test("snapshots default models on omitted offers, honors explicitly empty lists, never widens on default changes or narrowing to zero, and rechecks all commit-time model selections", async () => {
        const clock = fakeClock();
        const dir = join(root, "s3a-fix-models");
        let spawnArgs: Record<string, string> | undefined;
        let sentFirstTurn = false;
        const model = scriptedModel((ctx) => {
            if (spawnArgs !== undefined && !sentFirstTurn) {
                sentFirstTurn = true;
                const callArgs = spawnArgs;

                spawnArgs = undefined;

                return fauxAssistantMessage([fauxToolCall("subagent", callArgs)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText(`ok:${ctx.messages.length}`)]);
        });
        const app = await PocketApp.open({
            dataDir: dir,
            defaultCwd: work,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            now: clock.now,
        });

        openApps.push(app);
        const owner = app.config.users[0]!;
        const { server, port, base } = await startTestServer(app, {
            maxPerAddress: 200,
            maxGlobal: 400,
        });

        // Ordinary sessions work cleanly when Peers is OFF (no peer storage or peer lookups required)
        const { id: ordinaryOff } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Ordinary While Peers Off",
        });

        await app.commands.configure(ordinaryOff, owner, {
            model: { provider: "faux", modelId: "faux-2" },
        });
        const { id: ordinaryForkOff } = await app.commands.fork(ordinaryOff, owner, {});

        assert.equal(app.peerOriginOf(ordinaryForkOff), undefined);

        // Enable Peers and set initial owner default models (`subagentModels`)
        app.enablePeers();
        app.config.subagentModels = ["faux/faux-1"];

        const ownerPost = async (path: string, body: unknown) => {
            const res = await fetch(`${base}${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });

            return { status: res.status, data: (await res.json()) as Record<string, unknown> };
        };

        const completePairFromOffer = async (pairingString: string, callerName: string) => {
            const peerA = generateEphemeralPeerIdentity(clock);
            const parsed = parsePairingString(pairingString, { allowLoopbackHttp: true });
            const descRes = await rawHttp(port, { method: "GET", rawPath: "/peer/v1/descriptor" });
            const pinnedB = pinPeerDescriptor(
                parseUntrustedDescriptor(descRes.body),
                parsed.fingerprint,
                clock,
            );
            const { rawBody, exchange } = createPairRequest({
                identityA: peerA,
                parsedPairing: parsed,
                pinnedDescriptorB: pinnedB,
                callerName,
                clock,
            });
            const pairRes = await rawHttp(port, {
                method: "POST",
                rawPath: "/peer/v1/pair",
                headers: { "content-type": "application/json" },
                body: Buffer.from(rawBody),
            });

            assert.equal(pairRes.status, 200);
            const paired = exchange.verifyResponse(pairRes.body, { clock });
            const confirmRes = await ownerPost(`/api/peers/pending/${paired.linkId}/confirm`, {
                fingerprint: peerA.fingerprint,
            });

            assert.equal(confirmRes.status, 200);
            parsed.dispose();
            exchange.dispose();

            return {
                peerA,
                paired,
                incoming: confirmRes.data.link as StoredIncomingLink,
            };
        };

        // 1. Real owner API: preset with OMITTED `models` snapshots current `subagentModels` (["faux/faux-1"])
        const omittedPresetOffer = await ownerPost("/api/peers/offers", {
            endpoint: base,
            preset: "drive",
            allowLoopbackHttp: true,
        });

        assert.equal(omittedPresetOffer.status, 201);
        assert.deepEqual(
            (omittedPresetOffer.data.summary as { ceiling: { models: string[] } }).ceiling.models,
            ["faux/faux-1"],
        );
        const linkOmitted = await completePairFromOffer(
            omittedPresetOffer.data.pairingString as string,
            "Omitted Preset A",
        );

        assert.deepEqual(linkOmitted.paired.ceiling.models, ["faux/faux-1"]);

        // 2. Real owner API: preset with EXPLICITLY EMPTY `models: []` authorizes ZERO models
        const explicitEmptyPresetOffer = await ownerPost("/api/peers/offers", {
            endpoint: base,
            preset: "drive",
            overrides: { models: [] },
            allowLoopbackHttp: true,
        });

        assert.equal(explicitEmptyPresetOffer.status, 201);
        assert.deepEqual(
            (explicitEmptyPresetOffer.data.summary as { ceiling: { models: string[] } }).ceiling
                .models,
            [],
        );
        const linkExplicitEmpty = await completePairFromOffer(
            explicitEmptyPresetOffer.data.pairingString as string,
            "Explicit Empty A",
        );

        assert.deepEqual(linkExplicitEmpty.paired.ceiling.models, []);

        // 3. Real owner API: raw `ceiling` omitting `models` vs explicit `models: []`
        const rawCeilingBase = {
            scopes: ["list", "read", "start", "message", "stop"],
            reach: "own",
            folders: [],
            maxSpendUsd: null,
            maxRunningSessions: 2,
            maxStartsPerHour: 10,
            maxMessagesPerHour: 60,
            allowAgents: false,
        };
        const rawOmittedOffer = await ownerPost("/api/peers/offers", {
            endpoint: base,
            ceiling: rawCeilingBase,
            allowLoopbackHttp: true,
        });
        const rawEmptyOffer = await ownerPost("/api/peers/offers", {
            endpoint: base,
            ceiling: { ...rawCeilingBase, models: [] },
            allowLoopbackHttp: true,
        });

        assert.equal(rawOmittedOffer.status, 201);
        assert.deepEqual(
            (rawOmittedOffer.data.summary as { ceiling: { models: string[] } }).ceiling.models,
            ["faux/faux-1"],
        );
        assert.equal(rawEmptyOffer.status, 201);
        assert.deepEqual(
            (rawEmptyOffer.data.summary as { ceiling: { models: string[] } }).ceiling.models,
            [],
        );

        // 4. Enlarging local `subagentModels` after pairing MUST NOT widen existing links
        app.config.subagentModels = ["faux/faux-1", "faux/faux-2"];

        const modelsOmittedAfterEnlarge = await signedPeerCall<PeerModelsResponse>(
            port,
            clock,
            linkOmitted,
            "GET",
            "/peer/v1/models",
        );

        assert.equal(modelsOmittedAfterEnlarge.status, 200);
        assert.deepEqual(
            modelsOmittedAfterEnlarge.data.models.map((m) => m.id),
            ["faux/faux-1"],
        );

        const modelsEmptyAfterEnlarge = await signedPeerCall<PeerModelsResponse>(
            port,
            clock,
            linkExplicitEmpty,
            "GET",
            "/peer/v1/models",
        );

        assert.equal(modelsEmptyAfterEnlarge.status, 200);
        assert.deepEqual(modelsEmptyAfterEnlarge.data.models, []);

        // 5. Create a peer-origin session under linkOmitted while `faux/faux-1` is allowed
        const originOmitted = createPeerOrigin(linkOmitted.incoming.linkId);
        const { id: peerRootId } = await app.commands.createSession(
            owner,
            { cwd: work, title: "Peer Model Scope Root" },
            { peerOrigin: originOmitted, model: { provider: "faux", modelId: "faux-1" } },
        );

        await loadTools(app, peerRootId, "subagent");

        // First submit a normal user message so we have a real user entry id for `resend`
        await app.commands.submit(peerRootId, owner, { text: "initial turn", requestId: "m-1" });
        await until(() => !app.isBusy(peerRootId), "peerRootId idle");

        const userEntries = (
            await (
                await app.conversation(peerRootId)
            ).entries({ order: "ascending" }, 20, undefined, context)
        ).items.filter((e) => isUserEntryKind(e.kind));
        const firstUserEntryId = Number(userEntries[0]!.id);

        // Subagent spawn with forbidden model (in server subagentModels, outside link ceiling) is blocked!
        spawnArgs = {
            action: "spawn",
            name: "forbidden-worker",
            message: "try faux-2",
            model: "faux/faux-2",
        };
        sentFirstTurn = false;
        await app.commands.submit(peerRootId, owner, {
            text: "spawn bad subagent",
            requestId: "m-2",
        });
        await until(() => !app.isBusy(peerRootId), "peerRootId idle after bad subagent");
        const subsAfterBad = await app.harness.snapshot(SubagentsDoc, peerRootId, context);

        assert.equal(subsAfterBad?.agents["forbidden-worker"], undefined);
        const badToolResults = (
            await (
                await app.conversation(peerRootId)
            ).entries({ order: "ascending" }, 50, undefined, context)
        ).items.filter((e) => e.kind === ToolResultEntry.kind);

        assert.ok(
            badToolResults.some((e) =>
                JSON.stringify(e.model).includes("outside the peer link's allowed model scope"),
            ),
            "expected subagent tool result to report peer model scope denial",
        );

        // Subagent spawn with allowed model succeeds while link grants `faux/faux-1`
        spawnArgs = {
            action: "spawn",
            name: "allowed-worker",
            message: "allowed initial work",
        };
        sentFirstTurn = false;
        await app.commands.submit(peerRootId, owner, {
            text: "spawn allowed subagent",
            requestId: "m-2b",
        });
        await until(() => !app.isBusy(peerRootId), "peerRootId idle after allowed subagent");
        const subsAfterAllowed = await app.harness.snapshot(SubagentsDoc, peerRootId, context);

        assert.ok(subsAfterAllowed?.agents["allowed-worker"] !== undefined);
        const allowedSubId = subsAfterAllowed!.agents["allowed-worker"]!.conversationId;

        await until(() => !app.isBusy(allowedSubId), "allowed-worker idle");
        const entriesBeforeNarrowSend = (
            await (
                await app.conversation(allowedSubId)
            ).entries({ order: "ascending" }, 50, undefined, context)
        ).items.length;

        // 6. Narrow linkOmitted live via owner API to `models: []` (ZERO models!)
        const narrowRes = await ownerPost(
            `/api/peers/links/${linkOmitted.incoming.linkId}/narrow`,
            {
                ceiling: { ...linkOmitted.incoming.ceiling, models: [] },
            },
        );

        assert.equal(narrowRes.status, 200);
        assert.deepEqual((narrowRes.data.link as StoredIncomingLink).ceiling.models, []);

        // Narrowing back up to ["faux/faux-1"] must be refused (400 CEILING_WIDENING)
        const widenRes = await ownerPost(`/api/peers/links/${linkOmitted.incoming.linkId}/narrow`, {
            ceiling: { ...linkOmitted.incoming.ceiling, models: ["faux/faux-1"] },
        });

        assert.equal(widenRes.status, 400);
        assert.equal(widenRes.data.code, "CEILING_WIDENING");

        // GET /peer/v1/models now authorizes ZERO models (NOT `app.config.subagentModels`!)
        const modelsAfterNarrowZero = await signedPeerCall<PeerModelsResponse>(
            port,
            clock,
            linkOmitted,
            "GET",
            "/peer/v1/models",
        );

        assert.equal(modelsAfterNarrowZero.status, 200);
        assert.deepEqual(modelsAfterNarrowZero.data.models, []);

        // 7. Commit-time model checks MUST reject default/inherited/resend/child/subagent models now!
        // (a) createSession with omitted model (default model)
        await assert.rejects(
            () =>
                app.commands.createSession(
                    owner,
                    { cwd: work, title: "Default Blocked" },
                    { peerOrigin: originOmitted },
                ),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        // (b) configure with previously-allowed model
        await assert.rejects(
            () =>
                app.commands.configure(peerRootId, owner, {
                    model: { provider: "faux", modelId: "faux-1" },
                }),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        // (c) fork (inheriting parent's model)
        await assert.rejects(
            () => app.commands.fork(peerRootId, owner, {}),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        // (d) resend WITHOUT model override (inheriting parent's model!)
        await assert.rejects(
            () => app.commands.resend(peerRootId, owner, { entryId: firstUserEntryId }),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        // (e) linkedSessions.start WITHOUT explicit model override (inheriting parent's model!)
        await assert.rejects(
            () =>
                app.linkedSessions.start(
                    peerRootId,
                    { title: "Inherited Child", message: "work", cwd: work },
                    "key-inherited-zero",
                ),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        // (f) extensionSessions.start WITHOUT explicit model override (using default model!)
        await assert.rejects(
            () =>
                app.extensionSessions.start(
                    peerRootId,
                    { title: "Ext Default Zero", cwd: work },
                    "ext-default-zero",
                ),
            (err: unknown) => (err as { status?: number })?.status === 403,
        );
        // (g) subagent spawn WITHOUT explicit model (inheriting parent's model!)
        spawnArgs = {
            action: "spawn",
            name: "inherited-worker",
            message: "inherit faux-1",
        };
        sentFirstTurn = false;
        await app.commands.submit(peerRootId, owner, {
            text: "spawn inherited subagent",
            requestId: "m-3",
        });
        await until(() => !app.isBusy(peerRootId), "peerRootId idle after inherited subagent");
        const subsAfterInherited = await app.harness.snapshot(SubagentsDoc, peerRootId, context);

        assert.equal(subsAfterInherited?.agents["inherited-worker"], undefined);

        // (h) subagent send to an already-spawned subagent after link narrowed to zero models is also refused!
        spawnArgs = {
            action: "send",
            name: "allowed-worker",
            message: "work after narrow",
        };
        sentFirstTurn = false;
        await app.commands.submit(peerRootId, owner, {
            text: "send to existing subagent after narrow",
            requestId: "m-4",
        });
        await until(() => !app.isBusy(peerRootId), "peerRootId idle after blocked subagent send");
        const entriesAfterNarrowSend = (
            await (
                await app.conversation(allowedSubId)
            ).entries({ order: "ascending" }, 50, undefined, context)
        ).items.length;

        assert.equal(entriesAfterNarrowSend, entriesBeforeNarrowSend);

        await closeServer(server);
    });

    test("redacts newly hidden values before truncation across sessions, entries, and buffered events; emits generic failure text; never inspects raw tool/file/context blocks", async () => {
        // 1. Unit proof: redaction runs BEFORE truncation (secret spanning boundary never leaks partial prefix)
        const boundarySecret = "SECRET_BOUNDARY_TOKEN_XYZ";
        const redactBoundary = (text: string) =>
            text.split(boundarySecret).join("[secret BOUNDARY]");
        const oneLine = sanitizePeerOneLine(`1234567890${boundarySecret}tail`, 18, redactBoundary);

        assert.equal(oneLine.includes("SECRET_"), false);
        assert.equal(oneLine.startsWith("1234567890[secret"), true);

        const plain = sanitizePeerPlainText(`prefix:${boundarySecret}:suffix`, 20, redactBoundary);

        assert.equal(plain.truncated, true);
        assert.equal(plain.text.includes("SECRET_"), false);
        assert.equal(plain.text.startsWith("prefix:[secret"), true);

        // 2. Unit proof: `projectRawEntryToPeer` NEVER accesses raw tool outputs, details, args, thinking, or shell output
        const poison = (label: string) => ({
            enumerable: true,
            get() {
                throw new Error(`FORBIDDEN_INSPECTION:${label}`);
            },
        });

        const toolResultMsg: Record<string, unknown> = {
            role: "toolResult",
            toolCallId: "call-poison",
            toolName: "bash",
            isError: true,
            timestamp: 12345,
        };

        Object.defineProperty(toolResultMsg, "content", poison("toolResult.content"));
        Object.defineProperty(toolResultMsg, "details", poison("toolResult.details"));

        const projectedTool = projectRawEntryToPeer({
            id: 1 as unknown as EntryRecord["id"],
            kind: ToolResultEntry.kind,
            model: [toolResultMsg as never],
        } as unknown as EntryRecord);

        assert.deepEqual(projectedTool, {
            id: 1,
            kind: "tool_summary",
            callId: "call-poison",
            name: "bash",
            isError: true,
            summary: "Tool call failed.",
            at: 12345,
        });

        const toolCallBlock: Record<string, unknown> = {
            type: "toolCall",
            id: "call-2",
            name: "read",
        };

        Object.defineProperty(toolCallBlock, "arguments", poison("toolCall.arguments"));
        const thinkingBlock: Record<string, unknown> = { type: "thinking" };

        Object.defineProperty(thinkingBlock, "thinking", poison("thinking.thinking"));

        const projectedAssistant = projectRawEntryToPeer({
            id: 2 as unknown as EntryRecord["id"],
            kind: AssistantEntry.kind,
            model: [
                {
                    role: "assistant",
                    content: [thinkingBlock, { type: "text", text: "Done." }, toolCallBlock],
                    stopReason: "error",
                    errorMessage: "Provider raw error: Bearer sk-live-raw-provider-secret",
                    model: "faux-1",
                    timestamp: 23456,
                } as never,
            ],
        } as unknown as EntryRecord);

        assert.deepEqual(projectedAssistant, {
            id: 2,
            kind: "assistant",
            text: "Done.",
            truncated: false,
            tools: [{ id: "call-2", name: "read" }],
            stopReason: "error",
            error: GENERIC_PEER_MODEL_ERROR,
            model: "faux-1",
            at: 23456,
        });

        const shellData: Record<string, unknown> = { code: 2 };

        Object.defineProperty(shellData, "command", poison("shell.command"));
        Object.defineProperty(shellData, "output", poison("shell.output"));
        const projectedShell = projectRawEntryToPeer({
            id: 3 as unknown as EntryRecord["id"],
            kind: SHELL_ENTRY,
            data: shellData,
        } as EntryRecord);

        assert.deepEqual(projectedShell, {
            id: 3,
            kind: "notice",
            category: "shell",
            text: "Shell command exited with code 2.",
            truncated: false,
            at: null,
        });

        const commandData: Record<string, unknown> = { name: "deploy" };

        Object.defineProperty(commandData, "command", poison("command.command"));
        Object.defineProperty(commandData, "output", poison("command.output"));
        const projectedCommand = projectRawEntryToPeer({
            id: 4 as unknown as EntryRecord["id"],
            kind: COMMAND_ENTRY,
            data: commandData,
        } as EntryRecord);

        assert.deepEqual(projectedCommand, {
            id: 4,
            kind: "notice",
            category: "command",
            text: "Command deploy ran.",
            truncated: false,
            at: null,
        });

        // 3. Real PocketApp integration: secrets hidden AFTER data was stored/buffered are redacted everywhere
        const clock = fakeClock();
        const dir = join(root, "s3a-fix-redaction");
        const rawProviderFailure = "HTTP 401 sk-provider-raw-failure-secret";
        const failingModel = scriptedModel(() =>
            fauxAssistantMessage([], {
                stopReason: "error",
                errorMessage: rawProviderFailure,
            }),
        );
        const app = await PocketApp.open({
            dataDir: dir,
            defaultCwd: work,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(failingModel.provider),
            home,
            now: clock.now,
        });

        openApps.push(app);
        const owner = app.config.users[0]!;
        const { server, port } = await startTestServer(app, {
            maxPerAddress: 200,
            maxGlobal: 400,
        });

        app.enablePeers();
        const link = pairIncomingOnB(app, clock, ceilingFromPreset("watch"), "Watcher A");

        const secretTitle = "SECRET_TITLE_987654";
        const secretStep = "SECRET_STEP_987654";
        const secretEventTitle = "SECRET_EVENT_TITLE_987654";
        const secretUser = "SECRET_USER_987654";
        const secretAssistant = "SECRET_ASSISTANT_987654";
        const secretNote = "SECRET_NOTE_987654";
        const secretCompaction = "SECRET_COMPACTION_987654";
        const rawEventFailure = "HTTP 500 sk-event-provider-failure-secret";

        const { id: sid } = await app.commands.createSession(
            owner,
            {
                cwd: work,
                title: `Deploy ${secretTitle}`,
            },
            { model: { provider: "faux", modelId: "faux-1" } },
        );

        // Trigger a REAL failing model run so `app.sessions()` holds raw provider failure text and emits `run.ended`
        await app.commands.submit(sid, owner, {
            text: "trigger provider failure",
            requestId: "redact-fail-1",
        });
        await until(() => !app.isBusy(sid), "failing run settled");

        app.setStep(sid, { text: `Running with ${secretStep}`, at: clock.now() });

        // Rename BEFORE hiding `secretEventTitle` so PeerEventFeed already buffered the raw title
        await app.commands.updateSession(sid, owner, { title: `Renamed ${secretEventTitle}` });
        app.events.emit("run.ended", {
            conversationId: Number(sid),
            session: Number(sid),
            outcome: "failed",
            failure: rawEventFailure,
        });
        await new Promise((resolve) => setImmediate(resolve));

        // Append entries predating `app.hidden.add(...)` including file/context blocks, relative+absolute attachments, notes, compaction, and ordinary path prose
        await app.harness.commit(async (tx) => {
            await tx.appendEntry(sid, {
                kind: UserEntry.kind,
                model: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: `Discuss src/server/app.ts and /etc/hosts with ${secretUser}${ATTACHMENTS_HEADING}- notes/relative-attach.txt\n- /var/secret/absolute-attach.pem`,
                            },
                            {
                                type: "text",
                                text: `${FILE_BLOCK}rel/hidden-file.ts">\nFILE_BLOCK_SECRET_BYTES_123\n</file>`,
                            },
                            {
                                type: "text",
                                text: `${CONTEXT_BLOCK} session="1" title="t" folder="/host/secret/dir">CONTEXT_BLOCK_SECRET_BYTES_456</pocket-context>`,
                            },
                        ],
                        timestamp: clock.now(),
                    },
                ],
            });
            await tx.appendEntry(sid, {
                kind: UPLOAD_INPUT,
                data: { uploads: ["rel/upload-secret.txt", "/abs/upload-secret.bin"] },
                model: [
                    {
                        role: "user",
                        content: "Uploaded note only.",
                        timestamp: clock.now(),
                    },
                ],
            });
            await tx.appendEntry(sid, {
                kind: AssistantEntry.kind,
                model: [
                    {
                        role: "assistant",
                        content: [{ type: "text", text: `Answer containing ${secretAssistant}` }],
                        api: "anthropic-messages",
                        provider: "faux",
                        model: "faux-1",
                        usage: {
                            input: 1,
                            output: 1,
                            cacheRead: 0,
                            cacheWrite: 0,
                            totalTokens: 2,
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                        },
                        stopReason: "error",
                        errorMessage: rawProviderFailure,
                        timestamp: clock.now(),
                    },
                ],
            });
            await tx.appendEntry(sid, {
                kind: NOTE_ENTRY,
                data: { text: `Stored note with ${secretNote}`, name: "Owner" },
            });
            await tx.appendEntry(sid, {
                kind: CompactionEntry.kind,
                model: [
                    {
                        role: "user",
                        content: `Compacted summary with ${secretCompaction}`,
                        timestamp: clock.now(),
                    },
                ],
            });
        }, context);

        // NOW hide all secrets AFTER titles, steps, entries, and events were already stored/buffered!
        const sessionNum = Number(sid);

        app.hidden.add({ value: secretTitle, label: "secret TITLE", conversationId: sessionNum });
        app.hidden.add({ value: secretStep, label: "secret STEP", conversationId: sessionNum });
        app.hidden.add({
            value: secretEventTitle,
            label: "secret EV_TITLE",
            conversationId: sessionNum,
        });
        app.hidden.add({ value: secretUser, label: "secret USER", conversationId: sessionNum });
        app.hidden.add({
            value: secretAssistant,
            label: "secret ASST",
            conversationId: sessionNum,
        });
        app.hidden.add({ value: secretNote, label: "secret NOTE", conversationId: sessionNum });
        app.hidden.add({
            value: secretCompaction,
            label: "secret COMPACT",
            conversationId: sessionNum,
        });

        const sessionsRes = await signedPeerCall<PeerSessionsListResponse>(
            port,
            clock,
            link,
            "GET",
            "/peer/v1/sessions",
        );
        const entriesRes = await signedPeerCall<PeerEntriesResponse>(
            port,
            clock,
            link,
            "GET",
            `/peer/v1/sessions/${sessionNum}/entries`,
        );
        const eventsRes = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            link,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(sessionsRes.status, 200);
        assert.equal(entriesRes.status, 200);
        assert.equal(eventsRes.status, 200);

        const allBodies = [
            sessionsRes.rawBody.toString("utf8"),
            entriesRes.rawBody.toString("utf8"),
            eventsRes.rawBody.toString("utf8"),
        ].join("\n");

        // Zero secrets, raw provider errors, file/context bytes, or relative/absolute attachment path fields!
        for (const forbidden of [
            secretTitle,
            secretStep,
            secretEventTitle,
            secretUser,
            secretAssistant,
            secretNote,
            secretCompaction,
            rawProviderFailure,
            rawEventFailure,
            "relative-attach.txt",
            "absolute-attach.pem",
            "hidden-file.ts",
            "FILE_BLOCK_SECRET_BYTES_123",
            "CONTEXT_BLOCK_SECRET_BYTES_456",
            "/host/secret/dir",
            "upload-secret.txt",
            "upload-secret.bin",
        ]) {
            assert.equal(
                allBodies.includes(forbidden),
                false,
                `Forbidden content crossed peer boundary: ${forbidden}`,
            );
        }

        // Verify redacted labels and generic failure statuses ARE emitted
        const sessionRow = sessionsRes.data.sessions.find((s) => s.id === sessionNum)!;

        assert.equal(sessionRow.title, "Renamed [secret EV_TITLE]");
        assert.equal(sessionRow.step, "Running with [secret STEP]");
        assert.equal(sessionRow.failure, GENERIC_PEER_RUN_FAILURE);

        const userRow = entriesRes.data.entries.find(
            (e) => e.kind === "user" && e.text.includes("Discuss"),
        )!;

        assert.equal(userRow.kind, "user");
        assert.equal(userRow.hasAttachments, true);
        // Ordinary user-written path discussion stays rendered as plain text!
        assert.equal(userRow.text.includes("src/server/app.ts"), true);
        assert.equal(userRow.text.includes("/etc/hosts"), true);
        assert.equal(userRow.text.includes("[secret USER]"), true);

        const uploadRow = entriesRes.data.entries.find(
            (e) => e.kind === "user" && e.text === "Uploaded note only.",
        )!;

        assert.equal(uploadRow.kind, "user");
        assert.equal(uploadRow.hasAttachments, true);

        const failedAsstRow = entriesRes.data.entries.find(
            (e) => e.kind === "assistant" && e.text === "",
        )!;

        assert.equal(failedAsstRow.kind, "assistant");
        assert.equal(failedAsstRow.error, GENERIC_PEER_MODEL_ERROR);

        const asstRow = entriesRes.data.entries.find(
            (e) => e.kind === "assistant" && e.text.includes("Answer containing"),
        )!;

        assert.equal(asstRow.kind, "assistant");
        assert.equal(asstRow.text, "Answer containing [secret ASST]");
        assert.equal(asstRow.error, GENERIC_PEER_MODEL_ERROR);

        const noteRow = entriesRes.data.entries.find(
            (e) => e.kind === "notice" && e.category === "note",
        )!;

        assert.equal(noteRow.kind, "notice");
        assert.equal(noteRow.text, "Stored note with [secret NOTE]");

        const compactRow = entriesRes.data.entries.find(
            (e) => e.kind === "notice" && e.category === "compaction",
        )!;

        assert.equal(compactRow.kind, "notice");
        assert.equal(compactRow.text, "Compacted summary with [secret COMPACT]");

        const renamedEv = eventsRes.data.events.find(
            (e) => e.type === "session.updated" && e.sessionId === sessionNum,
        )!;

        assert.equal(renamedEv.title, "Renamed [secret EV_TITLE]");

        const failedEv = eventsRes.data.events.find(
            (e) => e.type === "run.ended" && e.sessionId === sessionNum,
        )!;

        assert.equal(failedEv.failure, GENERIC_PEER_RUN_FAILURE);

        await closeServer(server);
    });

    test("cancels in-flight multi-page entry reads on revoke, disable, and client disconnect and forwards abort into storage Context", async () => {
        // 1. Direct unit proof: signal propagates into storage Context and stops pagination after page 1
        const controller = new AbortController();
        const observedSignals: (AbortSignal | undefined)[] = [];
        let entriesCalls = 0;
        const stubConversation = {
            async entries(
                _query: unknown,
                _batchSize: number,
                _cursor: unknown,
                ctx: { abortSignal?: AbortSignal },
            ) {
                entriesCalls += 1;
                observedSignals.push(ctx.abortSignal);
                ctx.abortSignal?.throwIfAborted();

                return {
                    items: [
                        {
                            id: entriesCalls as unknown as EntryRecord["id"],
                            kind: UserEntry.kind,
                            model: [{ role: "user", content: `msg ${entriesCalls}` }],
                        },
                    ],
                    next: "cursor-page-2" as never,
                };
            },
        };
        const stubApp = {
            peerSessionSubject: () => ({
                sessionId: 1,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: undefined,
            }),
            conversation: async (_id: ConversationId, ctx?: { abortSignal?: AbortSignal }) => {
                ctx?.abortSignal?.throwIfAborted();

                return stubConversation;
            },
            hidden: { replace: (text: string) => text },
        } as unknown as PocketApp;
        const stubIdentity = generateEphemeralPeerIdentity(fakeClock());
        const stubLink: StoredIncomingLink = {
            direction: "incoming",
            linkId: "a".repeat(32),
            peerId: stubIdentity.id,
            publicKey: stubIdentity.publicKey,
            fingerprint: stubIdentity.fingerprint,
            peerName: "A",
            ceiling: ceilingFromPreset("watch"),
            confirmedAt: 1,
            lastUsedAt: 1,
        };

        await assert.rejects(() =>
            projectPeerSessionEntries(stubApp, createPeerPrincipal(stubLink), 1, {
                limit: 10,
                signal: controller.signal,
                onPage: () => {
                    controller.abort(new Error("cancelled"));
                },
            }),
        );
        assert.equal(entriesCalls, 1);
        assert.equal(observedSignals.length, 1);
        assert.equal(observedSignals[0]?.aborted, true);

        // 2. Real PocketApp + HTTP multi-page session (140 entries -> 3 storage pages of 64)
        const clock = fakeClock();
        const dir = join(root, "s3a-fix-cancel");
        const app = await openTestApp(dir, { now: clock.now });
        const owner = app.config.users[0]!;
        let pageHook:
            | ((pageIndex: number, sessionId: number, linkId: string) => Promise<void> | void)
            | undefined;
        const { server, port } = await startTestServer(app, {
            maxPerAddress: 200,
            maxGlobal: 400,
            onEntriesPage: async (pageIndex, sessionId, linkId) => {
                await pageHook?.(pageIndex, sessionId, linkId);
            },
        });

        app.enablePeers();
        const { id: multiPageSession } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Multi Page Session",
        });

        await app.harness.commit(async (tx) => {
            for (let i = 1; i <= 140; i += 1) {
                await tx.appendEntry(multiPageSession, {
                    kind: UserEntry.kind,
                    model: [{ role: "user", content: `entry-${i}`, timestamp: clock.now() + i }],
                });
            }
        }, context);

        // (a) Revoke after page 1 -> storage stops after 1 page and returns signed 401 with zero data
        const linkRevoke = pairIncomingOnB(app, clock, ceilingFromPreset("watch"), "Revoke A");
        let pagesSeenRevoke = 0;

        pageHook = (pageIndex, _sid, lid) => {
            pagesSeenRevoke = pageIndex;

            if (pageIndex === 1) {
                app.peerService()!.revokeIncomingLink(lid);
            }
        };

        const revokedRes = await signedPeerCall<{ code: string }>(
            port,
            clock,
            linkRevoke,
            "GET",
            `/peer/v1/sessions/${Number(multiPageSession)}/entries`,
            "after=0&limit=100",
        );

        assert.equal(revokedRes.status, 401);
        assert.equal(pagesSeenRevoke, 1);
        assert.equal(revokedRes.rawBody.toString("utf8").includes("entry-1"), false);

        // (b) Client HTTP disconnect after page 1 -> storage stops after 1 page
        const linkDisconnect = pairIncomingOnB(
            app,
            clock,
            ceilingFromPreset("watch"),
            "Disconnect A",
        );
        let pagesSeenDisconnect = 0;
        let releasePage1!: () => void;
        let page1Reached!: () => void;
        const reachedPromise = new Promise<void>((resolve) => {
            page1Reached = resolve;
        });
        const gatePromise = new Promise<void>((resolve) => {
            releasePage1 = resolve;
        });

        pageHook = async (pageIndex) => {
            pagesSeenDisconnect = pageIndex;

            if (pageIndex === 1) {
                page1Reached();
                await gatePromise;
            }
        };

        const disconnectPath = `/peer/v1/sessions/${Number(multiPageSession)}/entries`;
        const disconnectQuery = "after=0&limit=100";
        const signedDisconnect = signPeerRequest({
            identity: linkDisconnect.peerA,
            targetPeerId: linkDisconnect.paired.peerId,
            linkId: linkDisconnect.incoming.linkId,
            role: "person",
            method: "GET",
            path: disconnectPath,
            query: disconnectQuery,
            clock,
        });
        const clientReq = httpRequest({
            host: "127.0.0.1",
            port,
            method: "GET",
            path: `${disconnectPath}?${disconnectQuery}`,
            headers: { ...signedDisconnect.headers },
        });

        clientReq.on("error", () => {});
        clientReq.end();

        await reachedPromise;
        clientReq.destroy();
        // Give the server socket close event a turn to trigger `disconnectSignal` before releasing page 1.
        await new Promise((resolve) => setTimeout(resolve, 40));
        releasePage1();
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(pagesSeenDisconnect, 1);

        // (c) Disable Peers after page 1 -> storage stops after 1 page and returns 404 with zero data
        let pagesSeenDisable = 0;

        pageHook = (pageIndex) => {
            pagesSeenDisable = pageIndex;

            if (pageIndex === 1) {
                app.disablePeers();
            }
        };

        const disabledRes = await signedPeerCall(
            port,
            clock,
            linkDisconnect,
            "GET",
            `/peer/v1/sessions/${Number(multiPageSession)}/entries`,
            "after=0&limit=100",
            { expectSigned: false },
        );

        assert.equal(disabledRes.status, 404);
        assert.equal(pagesSeenDisable, 1);
        assert.equal(disabledRes.rawBody.toString("utf8").includes("entry-1"), false);

        await closeServer(server);
    });

    test("keeps default-off peer imports and 404 ingress working when node:sqlite runtime is unavailable", () => {
        const scratchDir = join(root, "s3a-no-sqlite");

        mkdirSync(scratchDir, { recursive: true });
        const script = `
            import assert from "node:assert/strict";
            import { existsSync } from "node:fs";
            import { createPeerIngress } from "./src/server/http/peer-routes.ts";
            import { PeerProtocolError, PeerService, peerIdentityPath } from "./src/server/peers/index.ts";

            // 1. Default-off ingress answers 404 without touching SQLite
            const ingress = createPeerIngress({ peerService: () => undefined, now: () => 1000 });
            let status = 0;
            let body = "";
            const fakeRes = {
                headersSent: false,
                destroyed: false,
                writeHead(code) { status = code; },
                end(buf) { body = String(buf); },
            };
            await ingress({ method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } }, fakeRes, "/peer/v1/descriptor");
            assert.equal(status, 404);
            assert.equal(JSON.parse(body).error, "Not found");

            // 2. Enabling Peers when node:sqlite is unavailable fails closed with STORAGE_DAMAGED (503) and leaves no stray identity
            const dataDir = process.env.TEST_DATA_DIR;
            const service = new PeerService({ dataDir, displayName: "No SQLite B" });
            assert.throws(
                () => service.enable(),
                (err) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED" && err.status === 503,
            );
            assert.equal(service.enabled, false);
            assert.equal(existsSync(peerIdentityPath(dataDir)), false);
            console.log("NO_SQLITE_OK");
        `;
        const out = execFileSync(
            process.execPath,
            ["--no-experimental-sqlite", "--input-type=module", "-e", script],
            {
                cwd: process.cwd(),
                env: { ...process.env, TEST_DATA_DIR: scratchDir },
                encoding: "utf8",
            },
        );

        assert.equal(out.trim(), "NO_SQLITE_OK");
    });
});

describe("M3 slice 3a fixes (review-8): workspace cwd discrepancies, authoritative removal classification, and oversize buffered titles", () => {
    test("excludes sessions when either stored meta.cwd or actual AgentDoc cwd is a workspace across list, entries (including post-await), events, and removal with zero workspace transport", async () => {
        const clock = fakeClock();
        const dir = join(root, "s3a-fix2-mismatch");
        let afterEntriesHook:
            ((sessionId: number, linkId: string) => Promise<void> | void) | undefined;
        const app = await openTestApp(dir, { now: clock.now });
        const owner = app.config.users[0]!;
        const { server, port } = await startTestServer(app, {
            maxPerAddress: 200,
            maxGlobal: 400,
            afterEntriesRead: async (sessionId, linkId) => {
                await afterEntriesHook?.(sessionId, linkId);
            },
        });

        app.enablePeers();

        let envCalls = 0;
        let resolveCwdCalls = 0;
        let describeCalls = 0;

        app.registerWorkspaceProvider("ssh", {
            isolated: false,
            env: () => {
                envCalls += 1;

                throw new Error("FORBIDDEN_WORKSPACE_TRANSPORT");
            },
            resolveCwd: async (uri) => {
                resolveCwdCalls += 1;

                return uri;
            },
            describe: (cwd) => {
                describeCalls += 1;

                return { displayPath: cwd };
            },
        });

        const linkAll = pairIncomingOnB(app, clock, ceilingFromPreset("watch"), "Watch A");

        const appendUserText = async (sid: ConversationId, text: string) => {
            await app.harness.commit(async (tx) => {
                await tx.appendEntry(sid, {
                    kind: UserEntry.kind,
                    model: [{ role: "user", content: text, timestamp: clock.now() }],
                });
            }, context);
        };

        // 1. Mismatch A: saved SessionsDoc meta.cwd is local, actual AgentDoc cwd is workspace
        const { id: localMetaAgentWs } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Local Meta Agent Workspace",
        });

        await appendUserText(localMetaAgentWs, "MISMATCH_A_SECRET_ENTRY");
        await app.commands.updateSession(localMetaAgentWs, owner, { title: "Before Mismatch A" });
        await new Promise((resolve) => setImmediate(resolve));

        // Update ONLY AgentDoc cwd (leaving SessionsDoc meta.cwd local — the window between configure commits)
        await (
            await app.conversation(localMetaAgentWs)
        ).configure({ cwd: "ssh://box/actual-ws-a" }, context);

        assert.equal(app.sessionMeta(localMetaAgentWs)?.cwd, work);
        assert.equal((await app.agentState(localMetaAgentWs))?.cwd, "ssh://box/actual-ws-a");
        assert.equal(app.peerSessionSubject(localMetaAgentWs).isWorkspace, true);

        // 2. Mismatch B (reverse): saved SessionsDoc meta.cwd is workspace, actual AgentDoc cwd is local
        const { id: wsMetaAgentLocal } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Workspace Meta Agent Local",
        });

        await appendUserText(wsMetaAgentLocal, "MISMATCH_B_SECRET_ENTRY");
        await app.commands.updateSession(wsMetaAgentLocal, owner, { title: "Before Mismatch B" });
        await new Promise((resolve) => setImmediate(resolve));

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(wsMetaAgentLocal)]!.cwd = "ssh://box/meta-ws-b";
        }, context);

        assert.equal(app.sessionMeta(wsMetaAgentLocal)?.cwd, "ssh://box/meta-ws-b");
        assert.equal((await app.agentState(wsMetaAgentLocal))?.cwd, work);
        assert.equal(app.peerSessionSubject(wsMetaAgentLocal).isWorkspace, true);

        // 3. Control session for post-await revalidation when AgentDoc moves to workspace mid-read
        const { id: midReadMove } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Mid Read Move",
        });

        await appendUserText(midReadMove, "MID_READ_SECRET_ENTRY");

        envCalls = 0;
        resolveCwdCalls = 0;
        describeCalls = 0;

        // List excludes BOTH mismatches while still including control local session
        const listRes = await signedPeerCall<PeerSessionsListResponse>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/sessions",
        );

        assert.equal(listRes.status, 200);
        const listedIds = listRes.data.sessions.map((s) => s.id);

        assert.equal(listedIds.includes(Number(localMetaAgentWs)), false);
        assert.equal(listedIds.includes(Number(wsMetaAgentLocal)), false);
        assert.equal(listedIds.includes(Number(midReadMove)), true);

        // Entry reads refuse BOTH mismatches with signed 403 WORKSPACE_FORBIDDEN and zero entry leak
        for (const [sid, marker] of [
            [localMetaAgentWs, "MISMATCH_A_SECRET_ENTRY"],
            [wsMetaAgentLocal, "MISMATCH_B_SECRET_ENTRY"],
        ] as const) {
            const entriesRes = await signedPeerCall<{ code: string }>(
                port,
                clock,
                linkAll,
                "GET",
                `/peer/v1/sessions/${Number(sid)}/entries`,
            );

            assert.equal(entriesRes.status, 403);
            assert.equal(entriesRes.data.code, "WORKSPACE_FORBIDDEN");
            assert.equal(entriesRes.rawBody.toString("utf8").includes(marker), false);
        }

        // Rename both mismatched sessions, then verify BOTH prior buffered events and new events are excluded
        await app.commands.updateSession(localMetaAgentWs, owner, { title: "During Mismatch A" });
        await app.commands.updateSession(wsMetaAgentLocal, owner, { title: "During Mismatch B" });
        await new Promise((resolve) => setImmediate(resolve));

        const evDuringMismatch = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(evDuringMismatch.status, 200);
        assert.equal(
            evDuringMismatch.data.events.some(
                (e) =>
                    e.sessionId === Number(localMetaAgentWs) ||
                    e.sessionId === Number(wsMetaAgentLocal),
            ),
            false,
        );

        // Post-await revalidation catches an AgentDoc workspace transition occurring mid-read
        afterEntriesHook = async (sid) => {
            if (sid === Number(midReadMove)) {
                await (
                    await app.conversation(midReadMove)
                ).configure({ cwd: "ssh://box/mid-read-ws" }, context);
            }
        };

        const midReadRes = await signedPeerCall<{ code: string }>(
            port,
            clock,
            linkAll,
            "GET",
            `/peer/v1/sessions/${Number(midReadMove)}/entries`,
        );

        afterEntriesHook = undefined;
        assert.equal(midReadRes.status, 403);
        assert.equal(midReadRes.data.code, "WORKSPACE_FORBIDDEN");
        assert.equal(midReadRes.rawBody.toString("utf8").includes("MID_READ_SECRET_ENTRY"), false);

        // Removing either mismatched session via real cleanup emits ZERO removal events
        await app.commands.updateSession(localMetaAgentWs, owner, { archived: true });
        await app.commands.updateSession(wsMetaAgentLocal, owner, { archived: true });
        const removeMismatchOutcomes = await app.sessionCleanup.remove(owner.id, [
            localMetaAgentWs,
            wsMetaAgentLocal,
        ]);

        assert.deepEqual(
            removeMismatchOutcomes.map((o) => o.done),
            [true, true],
        );
        await new Promise((resolve) => setImmediate(resolve));

        const evAfterRemoveMismatch = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(evAfterRemoveMismatch.status, 200);
        assert.equal(
            evAfterRemoveMismatch.data.events.some(
                (e) =>
                    e.sessionId === Number(localMetaAgentWs) ||
                    e.sessionId === Number(wsMetaAgentLocal),
            ),
            false,
        );

        // Zero workspace provider transport/resolution calls occurred during peer list/read/events/removal
        assert.equal(envCalls, 0);
        assert.equal(resolveCwdCalls, 0);
        assert.equal(describeCalls, 0);

        await closeServer(server);
    });

    test("evaluates removal from authoritative pre-removal classification (local->workspace->remove emits no events, ordinary and foreign removals stay fenced) and omits oversize buffered titles", async () => {
        const clock = fakeClock();
        const dir = join(root, "s3a-fix2-removal");
        const app = await openTestApp(dir, { now: clock.now });
        const owner = app.config.users[0]!;
        const { server, port } = await startTestServer(app, {
            maxPerAddress: 200,
            maxGlobal: 400,
        });

        app.enablePeers();

        let envCalls = 0;

        app.registerWorkspaceProvider("ssh", {
            isolated: false,
            env: () => {
                envCalls += 1;

                throw new Error("FORBIDDEN_WORKSPACE_TRANSPORT");
            },
            resolveCwd: async (uri) => uri,
            describe: (cwd) => ({ displayPath: cwd }),
        });

        const linkAll = pairIncomingOnB(app, clock, ceilingFromPreset("watch"), "Watch All A");
        const linkOwn = pairIncomingOnB(
            app,
            clock,
            ceilingFromPreset("orchestrate", { models: ["faux/faux-1"] }),
            "Own Link A",
        );

        // Capture public extension `session.removed` payloads to verify cwd is NOT exposed there
        const publicRemovedEvents: Record<string, unknown>[] = [];
        const unsubPublic = app.events.on("session.removed", (data) => {
            publicRemovedEvents.push({ ...(data as Record<string, unknown>) });
        });

        // 1. local -> archive -> configure(workspace) -> remove (NO AppEvents between move and remove!)
        const { id: movedAfterArchive } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Move After Archive",
        });

        await app.commands.updateSession(movedAfterArchive, owner, { archived: true });
        await new Promise((resolve) => setImmediate(resolve));

        const beforeMoveEv = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            linkAll,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(beforeMoveEv.status, 200);
        assert.ok(
            beforeMoveEv.data.events.some((e) => e.sessionId === Number(movedAfterArchive)),
            "expected ordinary session to be visible before move to workspace",
        );
        const cursorBeforeMove = beforeMoveEv.data.nextCursor;

        // Real configure moves local -> workspace without firing any AppEvent
        await app.commands.configure(movedAfterArchive, owner, {
            cwd: "ssh://box/moved-after-archive",
        });

        // 2. Also cover local -> configure(workspace) -> archive -> remove
        const { id: movedBeforeArchive } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Move Before Archive",
        });

        await app.commands.configure(movedBeforeArchive, owner, {
            cwd: "ssh://box/moved-before-archive",
        });
        await app.commands.updateSession(movedBeforeArchive, owner, { archived: true });

        // 3. Ordinary local session removed
        const { id: ordinaryRemoved } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Ordinary Removed",
        });

        await app.commands.updateSession(ordinaryRemoved, owner, { archived: true });

        // 4. Foreign-link peerOrigin local session removed (owned by linkOwn, must be hidden from linkAll!)
        const { id: foreignRemoved } = await app.commands.createSession(
            owner,
            { cwd: work, title: "Foreign LinkOwn Removed" },
            {
                peerOrigin: createPeerOrigin(linkOwn.incoming.linkId),
                model: { provider: "faux", modelId: "faux-1" },
            },
        );

        await app.commands.updateSession(foreignRemoved, owner, { archived: true });

        const removeOutcomes = await app.sessionCleanup.remove(owner.id, [
            movedAfterArchive,
            movedBeforeArchive,
            ordinaryRemoved,
            foreignRemoved,
        ]);

        assert.deepEqual(
            removeOutcomes.map((o) => o.done),
            [true, true, true, true],
        );

        // 5. Missing authoritative classification fails closed (omits notice)
        app.peerEvents()!.recordSessionRemoved(undefined);
        app.events.emit("session.removed", { conversationId: 987654 });

        // 6. Browser updateSession keeps normal 120-char title semantics, while an oversize (>512 chars)
        // `session.renamed` event (e.g. direct doc write / legacy title) omits `title` rather than
        // pre-truncating a secret before `HiddenValues` can see the full text.
        const { id: longTitleId } = await app.commands.createSession(owner, {
            cwd: work,
            title: "Normal Title",
        });

        await app.commands.updateSession(longTitleId, owner, { title: "B".repeat(200) });
        assert.equal(app.sessionMeta(longTitleId)?.title, "B".repeat(120));

        const spanSecret = "SECRET_BOUNDARY_512_TOKEN";
        const oversizeTitle = `${"A".repeat(508)}${spanSecret}`;

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(longTitleId)]!.title = oversizeTitle;
        }, context);
        await new Promise((resolve) => setImmediate(resolve));
        app.hidden.add({
            value: spanSecret,
            label: "secret SPAN",
            conversationId: Number(longTitleId),
        });

        // Public extension API still exposes ONLY `{ conversationId }` on `session.removed`
        assert.ok(publicRemovedEvents.length >= 4);

        for (const ev of publicRemovedEvents) {
            assert.deepEqual(Object.keys(ev), ["conversationId"]);
        }

        unsubPublic();

        // Check linkAll (reach "all") events both from cursorBeforeMove AND from beginning ("")
        for (const query of [`cursor=${encodeURIComponent(cursorBeforeMove)}`, ""]) {
            const evAll = await signedPeerCall<PeerEventsResponse>(
                port,
                clock,
                linkAll,
                "GET",
                "/peer/v1/events",
                query,
            );

            assert.equal(evAll.status, 200);
            // local -> workspace -> remove emits ZERO events of any kind
            assert.equal(
                evAll.data.events.some(
                    (e) =>
                        e.sessionId === Number(movedAfterArchive) ||
                        e.sessionId === Number(movedBeforeArchive),
                ),
                false,
            );
            // Ordinary local removal IS emitted to reach "all"
            assert.equal(
                evAll.data.events.some(
                    (e) => e.type === "session.removed" && e.sessionId === Number(ordinaryRemoved),
                ),
                true,
            );
            // Foreign linkOwn removal is NEVER emitted to linkAll (even with reach "all"!)
            assert.equal(
                evAll.data.events.some((e) => e.sessionId === Number(foreignRemoved)),
                false,
            );
            // Unauthoritative removal emits ZERO events
            assert.equal(
                evAll.data.events.some((e) => e.sessionId === 987654),
                false,
            );
            // Normal 120-char rename keeps its title; oversize (>512 chars) buffered title is omitted
            // (never pre-truncated before HiddenValues!)
            const longTitleUpdates = evAll.data.events.filter(
                (e) => e.type === "session.updated" && e.sessionId === Number(longTitleId),
            );

            assert.equal(longTitleUpdates.length, 2);
            assert.equal(longTitleUpdates[0]?.title, "B".repeat(120));
            assert.equal(longTitleUpdates[1]?.title, undefined);
            assert.equal(evAll.rawBody.toString("utf8").includes("SECRET_"), false);
        }

        // Check linkOwn (reach "own") events: receives ONLY its own foreignRemoved removal
        const evOwn = await signedPeerCall<PeerEventsResponse>(
            port,
            clock,
            linkOwn,
            "GET",
            "/peer/v1/events",
        );

        assert.equal(evOwn.status, 200);
        assert.equal(
            evOwn.data.events.some(
                (e) => e.type === "session.removed" && e.sessionId === Number(foreignRemoved),
            ),
            true,
        );
        assert.equal(
            evOwn.data.events.some(
                (e) =>
                    e.sessionId === Number(ordinaryRemoved) ||
                    e.sessionId === Number(movedAfterArchive) ||
                    e.sessionId === Number(movedBeforeArchive) ||
                    e.sessionId === 987654,
            ),
            false,
        );
        assert.equal(envCalls, 0);

        await closeServer(server);
    });
});
