// M4 / P2 slice 1: scoped agent authority foundation (no public agent mutation routes or tools).
// Covers explicit B-owner ceiling & A-owner per-link switch, legacy P1 fail-closed links,
// optional capability negotiation, canonical A source authority (linked-session & PiP),
// B non-owner agent validation including Drive own-origin write fencing, and one-hop provenance.
import { cleanUp, home, recordCost, root, scriptedModel, until, work } from "./helpers.ts";
import {
    apiCall,
    createAttributedSession,
    fakeClock as makeFakeClock,
    ownerOf,
    pairApps,
} from "./peer-test-helpers.ts";
import {
    clickButtonIn,
    createDisposableBrowsers,
    inPage,
    openAuthedPage,
    openMachinesViaMenu,
} from "./ui-browser-helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { PlanDoc, SessionsDoc, SubagentsDoc, TurnsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import { PEER_ADVERTISED_CAPABILITIES } from "../src/server/http/peer-routes.ts";
import {
    assertNarrowedCeiling,
    ceilingFromPreset,
    createPeerOrigin,
    DEFAULT_LOCAL_PEER_CAPABILITIES,
    evaluateAgentPeerSourceAuthority,
    evaluateIncomingPeerAuthority,
    formatPeerOperationKey,
    negotiatePeerCapabilities,
    PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
    PEER_CAPABILITY_AGENT_READ_V1,
    PEER_CAPABILITY_AGENT_SESSIONS_V1,
    PEER_CAPABILITY_APPROVE_V1,
    PEER_CAPABILITY_EVENTS_V1,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    PEER_CAPABILITY_WORKTREE_V1,
    PEER_UNFINISHED_CAPABILITIES,
    peerLinksPath,
    PeerProtocolError,
    signPeerRequest,
    type OutgoingLinkView,
} from "../src/server/peers/index.ts";
import { describeAgentScopes } from "../web/peers-summary.js";

const context = BACKGROUND_CONTEXT;
const ALLOWED_MODEL = "faux/faux-1";
const openServers: HttpServer[] = [];
const openApps: PocketApp[] = [];

const fakeClock = (startMs = 1_750_000_000_000) => makeFakeClock(startMs);

async function openApp(dataDir: string, extra: Partial<OpenOptions> = {}): Promise<PocketApp> {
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

async function startServer(app: PocketApp): Promise<{ server: HttpServer; base: string }> {
    const server = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return { server, base: `http://127.0.0.1:${port}` };
}

async function createPairedFixture(name: string) {
    const clock = fakeClock();
    const dirA = join(root, `${name}-a`);
    const dirB = join(root, `${name}-b`);
    const appA = await openApp(dirA, {
        now: clock.now,
        peerFolderBindings: { Workspace: work },
    });
    const appB = await openApp(dirB, {
        now: clock.now,
        peerFolderBindings: { Workspace: work },
    });

    appA.enablePeers();
    appB.enablePeers();

    const { base: baseA } = await startServer(appA);
    const { base: baseB } = await startServer(appB);

    return { clock, dirA, dirB, appA, appB, baseA, baseB };
}

after(async () => {
    for (const server of openServers.splice(0)) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    for (const app of openApps.splice(0)) {
        await app.close();
    }

    cleanUp();
});

describe("M4/P2 slice 1: ceilings, A-owner switch, legacy P1 links, and capability negotiation", () => {
    test("preset defaults (Watch off, Orchestrate/Drive on), A-owner switch, and legacy P1 fail-closed", async () => {
        const fixture = await createPairedFixture("m4-presets-legacy");
        const { appA, appB, baseA, baseB, dirA, dirB, clock } = fixture;
        const ownerA = ownerOf(appA);
        const sessionA = await createAttributedSession(appA, ownerA, "Owner Lead");

        // 1. Watch preset defaults off on both B and A, and cannot be toggled on on A.
        const watch = await pairApps(fixture, "watch");

        assert.equal(watch.link.ceiling.allowAgents, false);
        assert.equal(watch.link.agentsEnabled, false);

        const watchEnableRes = await apiCall(
            baseA,
            appA.config.ownerToken,
            `/api/peers/outgoing/${watch.linkId}/agents`,
            { body: { agentsEnabled: true } },
        );

        assert.equal(watchEnableRes.status, 403);
        assert.equal((watchEnableRes.data as { code: string }).code, "ROLE_FORBIDDEN");

        const watchDecision = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: sessionA,
            linkId: watch.linkId,
            operation: "list",
            targetScope: "other_ordinary",
        });

        assert.equal(watchDecision.allowed, false);
        assert.equal(watchDecision.reason, "ceiling_disallows_agents");

        // 2. Unconfirmed and confirmed-but-unprobed Orchestrate links fail closed until confirmed + probed.
        const unconfirmed = await pairApps(fixture, "orchestrate", {
            confirm: false,
            probe: false,
        });

        assert.equal(unconfirmed.link.ceiling.allowAgents, true);
        assert.equal(unconfirmed.link.agentsEnabled, true);

        const unconfirmedDecision = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: sessionA,
            linkId: unconfirmed.linkId,
            operation: "start",
        });

        assert.equal(unconfirmedDecision.allowed, false);
        assert.equal(unconfirmedDecision.reason, "link_unconfirmed");

        // Confirmed-then-re-enabled (endpoint unprobed in current lifetime) fails with link_probe_required.
        const unprobed = await pairApps(fixture, "orchestrate", { confirm: true, probe: true });

        appA.disablePeers();
        appA.enablePeers();
        const unprobedDecision = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: sessionA,
            linkId: unprobed.linkId,
            operation: "start",
        });

        assert.equal(unprobedDecision.allowed, false);
        assert.equal(unprobedDecision.reason, "link_probe_required");

        // 3. Confirmed + probed Drive link defaults agentsEnabled on and can be toggled off by A's owner.
        const drive = await pairApps(fixture, "drive");

        assert.equal(drive.link.ceiling.allowAgents, true);
        assert.equal(drive.link.agentsEnabled, true);

        const driveAllowed = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: sessionA,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(driveAllowed.allowed, true);

        // Turning A's switch off cancels live link work, bumps policy generation, and blocks agents.
        const workHandle = appA.peerService()!.registerLinkWork(drive.linkId);
        const prevPolicyGen = appA.peerService()!.linkPolicyGeneration(drive.linkId);

        try {
            const disableRes = await apiCall(
                baseA,
                appA.config.ownerToken,
                `/api/peers/outgoing/${drive.linkId}/agents`,
                { body: { agentsEnabled: false } },
            );

            assert.equal(disableRes.status, 200);
            assert.equal((disableRes.data as { link: OutgoingLinkView }).link.agentsEnabled, false);
            assert.equal(workHandle.signal.aborted, true);
            assert.equal(
                appA.peerService()!.linkPolicyGeneration(drive.linkId) > prevPolicyGen,
                true,
            );
        } finally {
            workHandle.release();
        }

        const afterSwitchOff = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: sessionA,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(afterSwitchOff.allowed, false);
        assert.equal(afterSwitchOff.reason, "link_agents_switch_off");

        // Non-owner guest cannot toggle A's agent switch.
        const addedGuest = appA.config.addUser("Guest A", "guest");
        const guestToggle = await apiCall(
            baseA,
            addedGuest.token,
            `/api/peers/outgoing/${drive.linkId}/agents`,
            {
                body: { agentsEnabled: true },
            },
        );

        assert.equal(guestToggle.status, 403);
        appA.config.removeUser(addedGuest.user.id);

        // 4. B narrowing `allowAgents: true -> false` succeeds; widening back is forbidden.
        const driveOnB = appB.peerService()!.getIncomingLink(drive.linkId)!;

        assert.equal(driveOnB.ceiling.allowAgents, true);
        const narrowedOnB = appB.peerService()!.narrowIncomingLink(drive.linkId, {
            ...driveOnB.ceiling,
            allowAgents: false,
        });

        assert.equal(narrowedOnB.ceiling.allowAgents, false);
        assert.throws(
            () =>
                appB.peerService()!.narrowIncomingLink(drive.linkId, {
                    ...narrowedOnB.ceiling,
                    allowAgents: true,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "CEILING_WIDENING",
        );

        // 5. Legacy P1 persisted link (no `agentsEnabled` field, `ceiling.allowAgents: false`)
        // fails closed across restart and never widens on probe, while P1 human relay still works.
        const legacy = await pairApps(fixture, "drive", { overrides: { allowAgents: false } });

        assert.equal(legacy.link.ceiling.allowAgents, false);
        assert.equal(legacy.link.agentsEnabled, false);

        // Rewrite A's `links.json` to exact P1 schema (strip `agentsEnabled` from legacy link).
        appA.disablePeers();
        const linksFileA = peerLinksPath(dirA);
        const parsedLinks = JSON.parse(readFileSync(linksFileA, "utf8")) as {
            version: 1;
            localPeerId: string;
            incoming: unknown[];
            outgoing: Record<string, unknown>[];
        };

        for (const rec of parsedLinks.outgoing) {
            if (rec.linkId === legacy.linkId) {
                delete rec.agentsEnabled;
            }
        }

        writeFileSync(linksFileA, `${JSON.stringify(parsedLinks, null, 4)}\n`, { mode: 0o600 });
        chmodSync(linksFileA, 0o600);
        appA.enablePeers();

        const loadedLegacy = appA.peerService()!.getOutgoingLink(legacy.linkId)!;

        assert.equal(loadedLegacy.ceiling.allowAgents, false);
        assert.equal(loadedLegacy.agentsEnabled, false);

        // Probe succeeds for human P1 relay and NEVER flips `agentsEnabled` to true.
        const probeLegacy = await apiCall(
            baseA,
            appA.config.ownerToken,
            `/api/peers/outgoing/${legacy.linkId}/probe`,
            { body: {} },
        );

        assert.equal(probeLegacy.status, 200);
        assert.equal(appA.peerService()!.getOutgoingLink(legacy.linkId)!.agentsEnabled, false);

        const humanList = await apiCall(
            baseA,
            appA.config.ownerToken,
            `/api/peers/outgoing/${legacy.linkId}/sessions`,
        );

        assert.equal(humanList.status, 200);

        const legacyAgentCheck = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: sessionA,
            linkId: legacy.linkId,
            operation: "list",
            targetScope: "other_ordinary",
        });

        assert.equal(legacyAgentCheck.allowed, false);
        assert.equal(legacyAgentCheck.reason, "ceiling_disallows_agents");

        // Tampered persisted outgoing link (`allowAgents: false` + `agentsEnabled: true`) fails closed.
        const tamperedDir = join(root, "m4-tampered-links");
        const tamperedApp = await openApp(tamperedDir, { now: clock.now });

        tamperedApp.enablePeers();
        const tamperedId = tamperedApp.peerService()!.publicIdentity().id;

        tamperedApp.disablePeers();
        writeFileSync(
            peerLinksPath(tamperedDir),
            JSON.stringify({
                version: 1,
                localPeerId: tamperedId,
                incoming: [],
                outgoing: [
                    {
                        ...loadedLegacy,
                        agentsEnabled: true,
                    },
                ],
            }),
            { mode: 0o600 },
        );
        chmodSync(peerLinksPath(tamperedDir), 0o600);
        assert.throws(
            () => tamperedApp.enablePeers(),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );

        // Verify descriptor on B never advertises unfinished P2 capabilities.
        const descRes = await fetch(`${baseB}/peer/v1/descriptor`);
        const desc = (await descRes.json()) as { capabilities: string[] };

        const expectedCapabilities = appB.peerWorktreeDestinationSafety().safe
            ? [...PEER_ADVERTISED_CAPABILITIES]
            : PEER_ADVERTISED_CAPABILITIES.filter((cap) => cap !== PEER_CAPABILITY_WORKTREE_V1);

        assert.deepEqual(desc.capabilities, expectedCapabilities);
        assert.deepEqual(desc.capabilities, [...appB.peerAdvertisedCapabilities()]);
        assert.equal(
            desc.capabilities.some((cap) => PEER_UNFINISHED_CAPABILITIES.has(cap)),
            false,
        );
        assert.equal(dirB.length > 0, true);
    });

    test("optional capability negotiation cannot widen authority or enable unfinished ops (rule 44)", () => {
        const driveCeiling = ceilingFromPreset("drive", {
            folders: ["Workspace"],
            models: [ALLOWED_MODEL],
        });
        const watchCeiling = ceilingFromPreset("watch");
        const lyingPeerCaps = [
            PEER_CAPABILITY_FENCE_V1,
            PEER_CAPABILITY_READ_V1,
            PEER_CAPABILITY_SESSIONS_V1,
            PEER_CAPABILITY_EVENTS_V1,
            PEER_CAPABILITY_AGENT_READ_V1,
            PEER_CAPABILITY_AGENT_SESSIONS_V1,
            PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
            PEER_CAPABILITY_WORKTREE_V1,
            PEER_CAPABILITY_APPROVE_V1,
            "peer.superadmin.v9",
        ];

        // 1. With Slice 3 default local capabilities, finished `peer.agent.read.v1`,
        //    `peer.agent.sessions.v1`, and `peer.agent.orchestrate.v1` are enabled; unfinished P2 ops
        //    (worktree, approve) stay unadvertised and off even if B lies.
        const defaultNeg = negotiatePeerCapabilities({
            remoteAdvertised: lyingPeerCaps,
            ceiling: driveCeiling,
            agentsEnabled: true,
        });

        assert.equal(defaultNeg.hasFence, true);
        assert.equal(defaultNeg.human.canStart, true);
        assert.equal(defaultNeg.human.canApprove, false);
        assert.equal(defaultNeg.human.canWorktree, false);
        assert.equal(defaultNeg.agent.enabled, true);
        assert.equal(defaultNeg.agent.canList, true);
        assert.equal(defaultNeg.agent.canRead, true);
        assert.equal(defaultNeg.agent.canStart, true);
        assert.equal(defaultNeg.agent.canMessage, true);
        assert.equal(defaultNeg.agent.canStop, true);
        assert.equal(defaultNeg.agent.canArchive, true);
        assert.equal(defaultNeg.agent.canOrchestrate, true);
        assert.equal(defaultNeg.agent.canWorktree, false);
        assert.equal(defaultNeg.agent.canApprove, false);
        assert.equal(defaultNeg.agent.canManage, false);
        assert.equal(defaultNeg.agent.writeReach, "own");
        assert.equal(defaultNeg.ignoredRemoteCapabilities.includes("peer.superadmin.v9"), true);
        // `peer.worktree.v1` and `peer.approve.v1` are implemented and advertised, yet Drive preset
        // keeps both off by default so capability claims NEVER widen `canWorktree` or `canApprove`.
        assert.equal(defaultNeg.commonCapabilities.includes(PEER_CAPABILITY_WORKTREE_V1), true);
        assert.equal(defaultNeg.human.canWorktree, false);
        assert.equal(defaultNeg.agent.canWorktree, false);
        assert.equal(defaultNeg.commonCapabilities.includes(PEER_CAPABILITY_APPROVE_V1), true);
        assert.equal(defaultNeg.human.canApprove, false);
        assert.equal(defaultNeg.agent.canApprove, false);

        // When remote advertises only `peer.agent.read.v1` (no sessions/orchestrate), mutations stay off.
        const readOnlyRemoteNeg = negotiatePeerCapabilities({
            remoteAdvertised: [
                PEER_CAPABILITY_FENCE_V1,
                PEER_CAPABILITY_READ_V1,
                PEER_CAPABILITY_SESSIONS_V1,
                PEER_CAPABILITY_AGENT_READ_V1,
            ],
            ceiling: driveCeiling,
            agentsEnabled: true,
        });

        assert.equal(readOnlyRemoteNeg.agent.canList, true);
        assert.equal(readOnlyRemoteNeg.agent.canRead, true);
        assert.equal(readOnlyRemoteNeg.agent.canStart, false);
        assert.equal(readOnlyRemoteNeg.agent.canMessage, false);
        assert.equal(readOnlyRemoteNeg.agent.canStop, false);
        assert.equal(readOnlyRemoteNeg.agent.canArchive, false);

        // 2. Missing `peer.fence.v1` disables EVERYTHING even if all other caps are present.
        const noFence = negotiatePeerCapabilities({
            remoteAdvertised: lyingPeerCaps.filter((c) => c !== PEER_CAPABILITY_FENCE_V1),
            localSupported: [
                ...DEFAULT_LOCAL_PEER_CAPABILITIES,
                PEER_CAPABILITY_AGENT_READ_V1,
                PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
            ],
            ceiling: driveCeiling,
            agentsEnabled: true,
        });

        assert.equal(noFence.hasFence, false);
        assert.equal(noFence.human.canList, false);
        assert.equal(noFence.agent.enabled, false);

        // 3. Even when both sides support P2 agent capabilities, Watch ceiling / switch off / empty models/folders cannot widen.
        const fullLocal = [
            ...DEFAULT_LOCAL_PEER_CAPABILITIES,
            PEER_CAPABILITY_AGENT_READ_V1,
            PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
            PEER_CAPABILITY_WORKTREE_V1,
            PEER_CAPABILITY_APPROVE_V1,
        ];
        const watchNeg = negotiatePeerCapabilities({
            remoteAdvertised: lyingPeerCaps,
            localSupported: fullLocal,
            ceiling: watchCeiling,
            agentsEnabled: true,
        });

        assert.equal(watchNeg.agent.enabled, false);
        assert.equal(watchNeg.human.canStart, false);

        const switchOffNeg = negotiatePeerCapabilities({
            remoteAdvertised: lyingPeerCaps,
            localSupported: fullLocal,
            ceiling: driveCeiling,
            agentsEnabled: false,
        });

        assert.equal(switchOffNeg.agent.enabled, false);

        const approvedNeg = negotiatePeerCapabilities({
            remoteAdvertised: lyingPeerCaps,
            localSupported: fullLocal,
            ceiling: driveCeiling,
            agentsEnabled: true,
        });

        assert.equal(approvedNeg.agent.enabled, true);
        assert.equal(approvedNeg.agent.readReach, "all");
        assert.equal(approvedNeg.agent.writeReach, "own");
        assert.equal(approvedNeg.agent.canList, true);
        assert.equal(approvedNeg.agent.canRead, true);
        assert.equal(approvedNeg.agent.canStart, true);
        assert.equal(approvedNeg.agent.canMessage, true);
        assert.equal(approvedNeg.agent.canStop, true);
        assert.equal(approvedNeg.agent.canArchive, true);
        assert.equal(approvedNeg.agent.canApprove, false);
        assert.equal(approvedNeg.agent.canManage, false);

        // Narrowing check helper still forbids widening `allowAgents`.
        assert.throws(
            () => assertNarrowedCeiling(watchCeiling, { ...watchCeiling, allowAgents: true }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "CEILING_WIDENING",
        );
    });
});

describe("M4/P2 slice 1: canonical A source authority evaluator (linked-session & PiP)", () => {
    test("real requester, owner-only visibility + async recheck, role-changed/revoked, PiP, subagent, linked worker, workspace", async () => {
        const fixture = await createPairedFixture("m4-a-source");
        const { appA } = fixture;
        const owner = ownerOf(appA);
        const drive = await pairApps(fixture, "drive");
        const orch = await pairApps(fixture, "orchestrate");

        // 1. Fresh unattributed session fails closed (never trusts caller-supplied identity).
        const { id: unattributed } = await appA.commands.createSession(owner, {
            cwd: work,
            title: "No Requester Yet",
        });
        const noReq = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: unattributed,
            linkId: drive.linkId,
            operation: "list",
            targetScope: "other_ordinary",
        });

        assert.equal(noReq.allowed, false);
        assert.equal(noReq.reason, "requester_missing");

        // 2. Solo owner ordinary lead succeeds for read and bounded agent session mutations
        //    with default Slice 2b capabilities, and fails closed if remote lacks `peer.agent.sessions.v1`.
        const lead = await createAttributedSession(appA, owner, "Owner Lead");

        for (const op of ["list", "read"] as const) {
            const ok = await evaluateAgentPeerSourceAuthority(appA, {
                sourceConversationId: lead,
                linkId: drive.linkId,
                operation: op,
            });

            assert.equal(ok.allowed, true, `expected ${op} on Drive to be allowed`);
            assert.equal(ok.sourceClass, "linked_session");
            assert.equal(ok.requesterId, owner.id);
            assert.equal(ok.targetScope, "other_ordinary");
        }

        // Remote without `peer.agent.sessions.v1` (read-only peer) fails closed for mutations,
        // while default Slice 2b capabilities enable bounded agent session mutations.
        const readOnlyRemoteCaps = DEFAULT_LOCAL_PEER_CAPABILITIES.filter(
            (cap) => cap !== PEER_CAPABILITY_AGENT_SESSIONS_V1,
        );

        for (const op of ["start", "message", "stop", "archive"] as const) {
            const unadvertised = await evaluateAgentPeerSourceAuthority(appA, {
                sourceConversationId: lead,
                linkId: drive.linkId,
                operation: op,
                remoteCapabilities: readOnlyRemoteCaps,
            });

            assert.equal(unadvertised.allowed, false);
            assert.equal(unadvertised.reason, "missing_agent_capability");

            const ok = await evaluateAgentPeerSourceAuthority(appA, {
                sourceConversationId: lead,
                linkId: drive.linkId,
                operation: op,
            });

            assert.equal(ok.allowed, true, `expected ${op} with sessions cap to be allowed`);
            assert.equal(ok.sourceClass, "linked_session");
            assert.equal(ok.requesterId, owner.id);
        }

        const driveOtherRead = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(driveOtherRead.allowed, true);
        assert.equal(driveOtherRead.ownerOnlyVisible, true);

        const orchOtherRead = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: orch.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(orchOtherRead.allowed, false);
        assert.equal(orchOtherRead.reason, "reach_own_only");

        // Writes targeting other ordinary sessions, approve, and manage are always refused on A.
        const writeOther = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "message",
            targetScope: "other_ordinary",
        });

        assert.equal(writeOther.allowed, false);
        assert.equal(writeOther.reason, "agent_write_requires_own_target");

        for (const forbiddenOp of ["approve", "manage"] as const) {
            const denied = await evaluateAgentPeerSourceAuthority(appA, {
                sourceConversationId: lead,
                linkId: drive.linkId,
                operation: forbiddenOp,
            });

            assert.equal(denied.allowed, false);
            assert.equal(denied.code, "ROLE_FORBIDDEN");
        }

        // 3. One-session guest on a DIFFERENT session does NOT pollute `lead` visibility,
        //    but sharing `lead` (or adding a global viewer) immediately blocks `other_ordinary` reads!
        const otherSession = await createAttributedSession(appA, owner, "Unrelated");
        const scopedGuest = appA.config.addUser("Scoped Guest", "guest", [String(otherSession)]);

        const stillOwnerOnly = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(stillOwnerOnly.allowed, true);

        // Async recheck before delivery: a viewer joins mid-flight -> `other_ordinary` read is DENIED!
        const viewer = appA.config.addUser("Global Viewer", "viewer");
        const recheckAfterShare = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(recheckAfterShare.allowed, false);
        assert.equal(recheckAfterShare.reason, "source_shared_with_non_owner");

        // Caller-supplied `targetScope: "own_worker"` WITHOUT verified durable ownership MUST NOT
        // bypass shared-lead visibility or reach checks.
        const unverifiedOwnRead = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "own_worker",
            remoteSessionId: 42,
        });

        assert.equal(unverifiedOwnRead.allowed, false);
        assert.equal(unverifiedOwnRead.reason, "source_shared_with_non_owner");

        // Verified own-worker reads remain allowed even when the session is visible to a viewer (rule 42).
        const ownWorkerRead = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "own_worker",
            remoteSessionId: 42,
            verifyOwnWorkerOwnership: ({ sourceConversationId, linkId, remoteSessionId }) =>
                sourceConversationId === lead && linkId === drive.linkId && remoteSessionId === 42,
        });

        assert.equal(ownWorkerRead.allowed, true);
        assert.equal(ownWorkerRead.ownerOnlyVisible, false);
        assert.equal(ownWorkerRead.targetScope, "own_worker");

        // 4. Owner's PiP is ALWAYS owner-only even while guests/viewers exist on the server!
        const pipId = await appA.pip.ensure(owner);
        const pipOtherRead = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: pipId,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(pipOtherRead.allowed, true);
        assert.equal(pipOtherRead.sourceClass, "pip");
        assert.equal(pipOtherRead.ownerOnlyVisible, true);

        // Clean up viewer/scopedGuest before testing guest requester & role change.
        appA.config.removeUser(viewer.user.id);
        appA.config.removeUser(scopedGuest.user.id);

        // 5. Guest-requested session is DENIED for ALL peer ops; role-demoted/revoked requester is DENIED.
        const globalGuest = appA.config.addUser("Global Guest", "guest");
        const guestTurnSession = await createAttributedSession(
            appA,
            globalGuest.user,
            "Guest Turn",
        );
        const guestDenied = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: guestTurnSession,
            linkId: drive.linkId,
            operation: "list",
            targetScope: "own_worker",
        });

        assert.equal(guestDenied.allowed, false);
        assert.equal(guestDenied.reason, "requester_not_owner");

        // Simulate a user who was owner when submitting, then gets demoted to guest and later removed.
        const secondOwner = appA.config.addUser("Temp Owner", "owner");
        const tempSession = await createAttributedSession(appA, secondOwner.user, "Role Change");

        secondOwner.user.role = "guest";
        const demoted = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: tempSession,
            linkId: drive.linkId,
            operation: "start",
        });

        assert.equal(demoted.allowed, false);
        assert.equal(demoted.reason, "requester_not_owner");

        appA.config.removeUser(secondOwner.user.id);
        const revokedUser = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: tempSession,
            linkId: drive.linkId,
            operation: "start",
        });

        assert.equal(revokedUser.allowed, false);
        assert.equal(revokedUser.reason, "requester_revoked");
        appA.config.removeUser(globalGuest.user.id);

        // 6. Depth-1 linked worker is DENIED from using peer links.
        const started = await appA.linkedSessions.start(
            lead,
            { title: "Local Worker", message: "Benign worker hello" },
            "m4-s1-worker-key",
        );

        const workerDenied = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: started.session,
            linkId: drive.linkId,
            operation: "start",
        });

        assert.equal(workerDenied.allowed, false);
        assert.equal(workerDenied.reason, "source_linked_worker_forbidden");

        // 7. Subagent conversation is DENIED from using peer links.
        let subagentId!: ConversationId;

        await appA.harness.commit(async (tx) => {
            const child = await tx.createConversation({ ownership: { kind: "ownerless" } });

            subagentId = child.id;
            const subs = await tx.doc(SubagentsDoc, lead);

            subs.agents["helper"] = {
                conversationId: child.id,
                reported: [],
            };
        }, context);

        const subagentDenied = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: subagentId,
            linkId: drive.linkId,
            operation: "list",
            targetScope: "own_worker",
        });

        assert.equal(subagentDenied.allowed, false);
        assert.equal(subagentDenied.reason, "source_subagent_forbidden");

        // 8. Workspace / isolated sources are DENIED (even a non-isolated workspace provider).
        const wsSession = await createAttributedSession(appA, owner, "Workspace Source");

        await appA.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(wsSession)]!.cwd = "ssh://example-host/repo";
            const agent = await tx.doc(AgentDoc, wsSession);

            agent.cwd = "ssh://example-host/repo";
        }, context);

        const wsDenied = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: wsSession,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(wsDenied.allowed, false);
        assert.equal(wsDenied.code, "WORKSPACE_FORBIDDEN");
        assert.equal(wsDenied.reason, "source_workspace_or_isolated");
    });

    test("plan mode, take-turns, spend limit, and stop exception ONLY for an already-controlled run", async () => {
        const fixture = await createPairedFixture("m4-plan-stop");
        const { appA } = fixture;
        const owner = ownerOf(appA);
        const drive = await pairApps(fixture, "drive");
        const lead = await createAttributedSession(appA, owner, "Plan Mode Lead");

        // Turn plan mode ON.
        await appA.harness.commit(async (tx) => {
            (await tx.doc(PlanDoc, lead)).on = true;
        }, context);

        // Reads still pass in plan mode.
        const readInPlan = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(readInPlan.allowed, true);

        // Start, message, archive are refused in plan mode.
        const futureOrchCaps = [
            ...DEFAULT_LOCAL_PEER_CAPABILITIES,
            PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
        ];

        for (const op of ["start", "message", "archive"] as const) {
            const blocked = await evaluateAgentPeerSourceAuthority(appA, {
                sourceConversationId: lead,
                linkId: drive.linkId,
                operation: op,
                remoteCapabilities: futureOrchCaps,
                localSupportedCapabilities: futureOrchCaps,
            });

            assert.equal(blocked.allowed, false);
            assert.equal(blocked.reason, "source_in_plan_mode");
        }

        // Stop WITHOUT a verified already-controlled run is refused in plan mode!
        const uncontrolledStop = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "stop",
            remoteSessionId: 42,
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(uncontrolledStop.allowed, false);
        assert.equal(uncontrolledStop.reason, "source_in_plan_mode");

        const falseResolverStop = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "stop",
            remoteSessionId: 42,
            isControlledActiveRun: () => false,
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(falseResolverStop.allowed, false);
        assert.equal(falseResolverStop.reason, "source_in_plan_mode");

        // Stop WITH a real control resolver confirming this source controls active run 42 PASSES!
        const controlledStop = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "stop",
            remoteSessionId: 42,
            isControlledActiveRun: ({ sourceConversationId, linkId, remoteSessionId }) =>
                sourceConversationId === lead && linkId === drive.linkId && remoteSessionId === 42,
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(controlledStop.allowed, true);
        assert.equal(controlledStop.stopExceptionApplied, true);

        // Even with the stop exception, turning off A's switch still denies stop!
        appA.peerService()!.setOutgoingAgentsEnabled(drive.linkId, false);
        const stopWithSwitchOff = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "stop",
            remoteSessionId: 42,
            isControlledActiveRun: () => true,
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(stopWithSwitchOff.allowed, false);
        assert.equal(stopWithSwitchOff.reason, "link_agents_switch_off");
        appA.peerService()!.setOutgoingAgentsEnabled(drive.linkId, true);

        // Turn plan mode OFF; verify take-turns and spend limit also honor the controlled-run stop exception.
        const driverGuest = appA.config.addUser("Driver Guest", "guest");

        await appA.harness.commit(async (tx) => {
            (await tx.doc(PlanDoc, lead)).on = false;
            const turns = await tx.doc(TurnsDoc, lead);

            turns.on = true;
            turns.driver = driverGuest.user.id;
        }, context);

        const notDriverStart = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "start",
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(notDriverStart.allowed, false);
        assert.equal(notDriverStart.reason, "source_not_driver");

        const notDriverControlledStop = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "stop",
            remoteSessionId: 42,
            isControlledActiveRun: () => true,
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(notDriverControlledStop.allowed, true);
        assert.equal(notDriverControlledStop.stopExceptionApplied, true);

        // Clear take-turns, exceed session budget -> start blocked, controlled stop allowed.
        await appA.harness.commit(async (tx) => {
            (await tx.doc(TurnsDoc, lead)).on = false;
            (await tx.doc(SessionsDoc)).items[String(lead)]!.budget = 1;
        }, context);
        await recordCost(appA, lead, 2);

        const overBudgetStart = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "start",
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(overBudgetStart.allowed, false);
        assert.equal(overBudgetStart.reason, "source_spend_limit_exceeded");

        const overBudgetControlledStop = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: lead,
            linkId: drive.linkId,
            operation: "stop",
            remoteSessionId: 42,
            isControlledActiveRun: () => true,
            remoteCapabilities: futureOrchCaps,
            localSupportedCapabilities: futureOrchCaps,
        });

        assert.equal(overBudgetControlledStop.allowed, true);
        assert.equal(overBudgetControlledStop.stopExceptionApplied, true);
    });

    test("one-hop peerOrigin provenance is preserved across forks and blocks chaining on A", async () => {
        const fixture = await createPairedFixture("m4-provenance");
        const { appA, appB, baseA, baseB } = fixture;
        const owner = ownerOf(appA);
        const outgoingAB = await pairApps(fixture, "drive");
        // Pair a real incoming link B -> A so `peerOrigin` matches an active link on A (two-way link).
        const incomingBA = await pairApps(
            { appA: appB, baseA: baseB, appB: appA, baseB: baseA },
            "orchestrate",
        );
        const realOrigin = createPeerOrigin(incomingBA.linkId);

        // Create a peer-origin session on A, attribute an owner turn, then fork it.
        const peerOriginated = await createAttributedSession(appA, owner, "From Peer");

        await appA.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(peerOriginated)]!.peerOrigin = {
                ...realOrigin,
            };
        }, context);

        const forked = await appA.commands.fork(peerOriginated, owner, {});
        const forkedOrigin = appA.peerOriginOf(forked.id);

        assert.deepEqual(forkedOrigin, realOrigin);

        // Neither the peer-origin session nor its fork can chain onto A -> B!
        const origDenied = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: peerOriginated,
            linkId: outgoingAB.linkId,
            operation: "list",
            targetScope: "other_ordinary",
        });

        assert.equal(origDenied.allowed, false);
        assert.equal(origDenied.reason, "source_peer_origin");

        const { submissionId: forkSub } = await appA.commands.submit(forked.id, owner, {
            text: "Benign fork follow-up.",
            requestId: "m4-s1-fork-turn",
        });

        await (await appA.harness.submission(forkSub, context))!.wait(context);

        const forkDenied = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: forked.id,
            linkId: outgoingAB.linkId,
            operation: "start",
        });

        assert.equal(forkDenied.allowed, false);
        assert.equal(forkDenied.reason, "source_peer_origin");

        // Even if a descendant somehow lacked direct `peerOrigin`, ancestry walk catches it!
        const strippedFork = await createAttributedSession(appA, owner, "Ancestry Check");

        await appA.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(strippedFork)]!.forkedFrom = {
                id: Number(peerOriginated),
            };
        }, context);

        assert.deepEqual(appA.peerOriginOf(strippedFork), realOrigin);
        const ancestorDenied = await evaluateAgentPeerSourceAuthority(appA, {
            sourceConversationId: strippedFork,
            linkId: outgoingAB.linkId,
            operation: "read",
            targetScope: "other_ordinary",
        });

        assert.equal(ancestorDenied.allowed, false);
        assert.equal(ancestorDenied.reason, "source_peer_origin");
    });
});

describe("M4/P2 slice 1: B non-owner agent validation & closed Slice 1 HTTP boundary", () => {
    test("B scopes agent writes to link's own peerOrigin even with Drive, blocks approve/manage, and keeps HTTP closed for agents", async () => {
        const fixture = await createPairedFixture("m4-b-fence");
        const { appA, appB, baseB, clock } = fixture;
        const ownerB = ownerOf(appB);

        const driveLink = await pairApps(fixture, "drive");
        const orchLink = await pairApps(fixture, "orchestrate");
        const watchLink = await pairApps(fixture, "watch");
        const foreignLink = await pairApps(fixture, "drive");

        // Create real sessions of every class on B.
        const ordinaryId = await createAttributedSession(appB, ownerB, "B Ordinary");
        const ownDriveId = await createAttributedSession(appB, ownerB, "Drive Own Worker");
        const ownOrchId = await createAttributedSession(appB, ownerB, "Orch Own Worker");
        const foreignId = await createAttributedSession(appB, ownerB, "Foreign Link Worker");
        const workspaceId = await createAttributedSession(appB, ownerB, "B Workspace");
        const pipIdB = await appB.pip.ensure(ownerB);

        await appB.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(ownDriveId)]!.peerOrigin = createPeerOrigin(driveLink.linkId);
            sessions.items[String(ownOrchId)]!.peerOrigin = createPeerOrigin(orchLink.linkId);
            sessions.items[String(foreignId)]!.peerOrigin = createPeerOrigin(foreignLink.linkId);
            sessions.items[String(workspaceId)]!.cwd = "ssh://remote-box/repo";
            (await tx.doc(AgentDoc, workspaceId)).cwd = "ssh://remote-box/repo";
        }, context);

        // 1. Drive link + human (`role: "person"`) preserves all P1 human flows (can write ordinary session).
        for (const op of ["read", "message", "stop", "archive"] as const) {
            const humanDrive = await evaluateIncomingPeerAuthority(appB, {
                linkId: driveLink.linkId,
                role: "person",
                operation: op,
                sessionId: Number(ordinaryId),
            });

            assert.equal(humanDrive.allowed, true, `human Drive ${op} on ordinary should succeed`);
            assert.equal(humanDrive.principal.role, "peer");
        }

        // 2. Drive link + agent (and missing role -> fail safe `"agent"`):
        //    can read ordinary session, CANNOT write ordinary session, CAN write own `peerOrigin`!
        for (const role of ["agent", undefined] as const) {
            const agentReadOrd = await evaluateIncomingPeerAuthority(appB, {
                linkId: driveLink.linkId,
                role,
                operation: "read",
                sessionId: Number(ordinaryId),
            });

            assert.equal(agentReadOrd.allowed, true);
            assert.equal(agentReadOrd.effectiveRole, "agent");

            for (const writeOp of ["message", "stop", "archive"] as const) {
                const blockedOrd = await evaluateIncomingPeerAuthority(appB, {
                    linkId: driveLink.linkId,
                    role,
                    operation: writeOp,
                    sessionId: Number(ordinaryId),
                });

                assert.equal(blockedOrd.allowed, false);
                assert.equal(blockedOrd.status, 403);
                assert.equal(blockedOrd.code, "SESSION_FORBIDDEN");
                assert.equal(blockedOrd.reason, "agent_write_requires_own_origin");

                const allowedOwn = await evaluateIncomingPeerAuthority(appB, {
                    linkId: driveLink.linkId,
                    role,
                    operation: writeOp,
                    sessionId: Number(ownDriveId),
                });

                assert.equal(allowedOwn.allowed, true);
            }

            // Foreign link's peerOrigin session -> 404 even on Drive!
            const foreignDenied = await evaluateIncomingPeerAuthority(appB, {
                linkId: driveLink.linkId,
                role,
                operation: "read",
                sessionId: Number(foreignId),
            });

            assert.equal(foreignDenied.allowed, false);
            assert.equal(foreignDenied.status, 404);
            assert.equal(foreignDenied.reason, "foreign_peer_origin");

            // PiP and workspace sessions -> 403 even on Drive!
            const pipDenied = await evaluateIncomingPeerAuthority(appB, {
                linkId: driveLink.linkId,
                role,
                operation: "read",
                sessionId: Number(pipIdB),
            });

            assert.equal(pipDenied.allowed, false);
            assert.equal(pipDenied.status, 403);
            assert.equal(pipDenied.reason, "pip");

            const wsDenied = await evaluateIncomingPeerAuthority(appB, {
                linkId: driveLink.linkId,
                role,
                operation: "read",
                sessionId: Number(workspaceId),
            });

            assert.equal(wsDenied.allowed, false);
            assert.equal(wsDenied.status, 403);
            assert.equal(wsDenied.reason, "workspace");

            // Approve and manage are ALWAYS denied for agents.
            for (const forbidden of ["approve", "manage"] as const) {
                const denied = await evaluateIncomingPeerAuthority(appB, {
                    linkId: driveLink.linkId,
                    role,
                    operation: forbidden,
                });

                assert.equal(denied.allowed, false);
                assert.equal(denied.status, 403);
                assert.equal(denied.code, "ROLE_FORBIDDEN");
            }
        }

        // 3. Orchestrate link (`reach: "own"`) denies agent reads of ordinary sessions, allows own.
        const orchOrdRead = await evaluateIncomingPeerAuthority(appB, {
            linkId: orchLink.linkId,
            role: "agent",
            operation: "read",
            sessionId: Number(ordinaryId),
        });

        assert.equal(orchOrdRead.allowed, false);
        assert.equal(orchOrdRead.status, 404);
        assert.equal(orchOrdRead.reason, "outside_own_reach");

        const orchOwnRead = await evaluateIncomingPeerAuthority(appB, {
            linkId: orchLink.linkId,
            role: "agent",
            operation: "read",
            sessionId: Number(ownOrchId),
        });

        assert.equal(orchOwnRead.allowed, true);

        // 4. Watch link (`allowAgents: false`) denies agent list/read AND refuses wire verification even with allowAgentRole: true.
        const watchAgentList = await evaluateIncomingPeerAuthority(appB, {
            linkId: watchLink.linkId,
            role: "agent",
            operation: "list",
        });

        assert.equal(watchAgentList.allowed, false);
        assert.equal(watchAgentList.code, "ROLE_FORBIDDEN");
        assert.equal(watchAgentList.reason, "ceiling_disallows_agents");

        const watchBeforeTouch = appB.peerService()!.getIncomingLink(watchLink.linkId)!.lastUsedAt;

        clock.advance(5_000);
        const signedWatchAgent = appA.peerService()!.signOutgoingRequest({
            linkId: watchLink.linkId,
            role: "agent",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        assert.throws(
            () =>
                appB.peerService()!.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: signedWatchAgent.signed.headers,
                    rawBody: new Uint8Array(0),
                    allowAgentRole: true,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "ROLE_FORBIDDEN",
        );
        // Refused agent request must NOT advance `lastUsedAt`.
        assert.equal(
            appB.peerService()!.getIncomingLink(watchLink.linkId)!.lastUsedAt,
            watchBeforeTouch,
        );

        // 5. HTTP `/peer/v1/*` boundary: non-session routes remain strictly closed (403 ROLE_FORBIDDEN)
        //    for agents even on Drive (`allowAgents: true`), and `POST /peer/v1/sessions` is refused on
        //    Watch (`allowAgents: false`) while accepted on Drive (`allowAgents: true`).
        const signedDriveAgentFolders = appA.peerService()!.signOutgoingRequest({
            linkId: driveLink.linkId,
            role: "agent",
            method: "GET",
            path: "/peer/v1/folders",
        });
        const httpAgentFolders = await fetch(`${baseB}/peer/v1/folders`, {
            method: "GET",
            headers: signedDriveAgentFolders.signed.headers,
        });

        assert.equal(httpAgentFolders.status, 403);
        assert.equal(((await httpAgentFolders.json()) as { code: string }).code, "ROLE_FORBIDDEN");

        const startBody = Buffer.from(
            JSON.stringify({
                operationKey: formatPeerOperationKey(clock.now(), "m4-s1-watch-no-agent"),
                folder: "Workspace",
                model: ALLOWED_MODEL,
                message: "Should be refused on Watch link",
            }),
            "utf8",
        );
        const signedWatchAgentStart = appA.peerService()!.signOutgoingRequest({
            linkId: watchLink.linkId,
            role: "agent",
            method: "POST",
            path: "/peer/v1/sessions",
            rawBody: startBody,
        });
        const httpWatchAgentStart = await fetch(`${baseB}/peer/v1/sessions`, {
            method: "POST",
            headers: {
                ...signedWatchAgentStart.signed.headers,
                "content-type": "application/json",
            },
            body: startBody,
        });

        assert.equal(httpWatchAgentStart.status, 403);
        assert.equal(
            ((await httpWatchAgentStart.json()) as { code: string }).code,
            "ROLE_FORBIDDEN",
        );

        const driveStartBody = Buffer.from(
            JSON.stringify({
                operationKey: formatPeerOperationKey(clock.now(), "m4-s2b-drive-agent"),
                folder: "Workspace",
                model: ALLOWED_MODEL,
                message: "Allowed on Drive with allowAgents=true",
            }),
            "utf8",
        );
        const signedDriveAgentStart = appA.peerService()!.signOutgoingRequest({
            linkId: driveLink.linkId,
            role: "agent",
            method: "POST",
            path: "/peer/v1/sessions",
            rawBody: driveStartBody,
        });
        const httpDriveAgentStart = await fetch(`${baseB}/peer/v1/sessions`, {
            method: "POST",
            headers: {
                ...signedDriveAgentStart.signed.headers,
                "content-type": "application/json",
            },
            body: driveStartBody,
        });

        assert.equal(httpDriveAgentStart.status, 201);

        // 6. Revoking link immediately denies incoming authority.
        await appB.revokeIncomingPeerLink(driveLink.linkId, { stopPeerOriginRuns: false });
        const afterRevoke = await evaluateIncomingPeerAuthority(appB, {
            linkId: driveLink.linkId,
            role: "agent",
            operation: "read",
            sessionId: Number(ownDriveId),
        });

        assert.equal(afterRevoke.allowed, false);
        assert.equal(afterRevoke.status, 401);
        assert.equal(afterRevoke.reason, "link_not_found_or_expired");

        // Silence unused import check for signPeerRequest if not directly invoked.
        assert.equal(typeof signPeerRequest, "function");
    });

    test("UI forms, Machines sheet, SECURITY.md, and peer docs truthfully describe agent defaults and scoped capabilities", () => {
        const repoRoot = join(import.meta.dirname, "..");
        const readRepo = (relPath: string) => readFileSync(join(repoRoot, relPath), "utf8");
        const bannedReadOnlyRe =
            /read-only list\/read within reach|Enabled read-only agent access|\(read-only; excludes PiP/i;
        const defaultEmptyLabel = "list/read only as scoped (no worker mutations granted)";
        const formEmptyLabel =
            "no worker mutations granted by current scopes (list/read only as scoped)";
        const workerVerbs = ["started", "messaged", "stopped", "archived"] as const;

        const assertWorkerVerbs = (
            text: string,
            expected: readonly (typeof workerVerbs)[number][],
            contextLabel: string,
        ) => {
            for (const verb of workerVerbs) {
                if (expected.includes(verb)) {
                    assert.equal(
                        text.includes(verb),
                        true,
                        `${contextLabel}: expected ${JSON.stringify(verb)} in ${JSON.stringify(text)}`,
                    );
                } else {
                    assert.equal(
                        text.includes(verb),
                        false,
                        `${contextLabel}: unexpected disallowed verb ${JSON.stringify(verb)} in ${JSON.stringify(text)}`,
                    );
                }
            }
        };

        const extractComponentSlice = (
            source: string,
            startMarker: string,
            endMarker: string,
            label: string,
        ): string => {
            const start = source.indexOf(startMarker);

            assert.notEqual(
                start,
                -1,
                `${label}: missing start marker ${JSON.stringify(startMarker)}`,
            );

            const end = source.indexOf(endMarker, start + startMarker.length);

            assert.notEqual(end, -1, `${label}: missing end marker ${JSON.stringify(endMarker)}`);

            return source.slice(start, end);
        };

        const securityMd = readRepo("SECURITY.md");
        const peersMd = readRepo("docs/peers.md");
        const featuresMd = readRepo("docs/features.md");
        const linkedMd = readRepo("docs/extensions/linked-sessions.md");
        const peersFormsJs = readRepo("web/sheets/peers-forms.js");
        const machinesJs = readRepo("web/sheets/machines.js");
        const peersSummaryJs = readRepo("web/peers-summary.js");

        // 1. Preset defaults match server code: Drive & Orchestrate enable allowAgents, Watch keeps it off,
        //    and approve/allowWorktree stay off by default in every preset.
        const drive = ceilingFromPreset("drive");
        const orchestrate = ceilingFromPreset("orchestrate");
        const watch = ceilingFromPreset("watch");

        assert.equal(drive.allowAgents, true);
        assert.equal(orchestrate.allowAgents, true);
        assert.equal(watch.allowAgents, false);
        assert.equal(drive.scopes.includes("approve"), false);
        assert.equal(orchestrate.scopes.includes("approve"), false);
        assert.equal(watch.scopes.includes("approve"), false);
        assert.notEqual(drive.allowWorktree, true);
        assert.notEqual(orchestrate.allowWorktree, true);
        assert.notEqual(watch.allowWorktree, true);

        // 2. SECURITY.md & docs/peers.md must NOT falsely say allowAgents is off in every preset,
        //    and must distinguish human-only approve (off in every preset) plus A's allowAgents+start default.
        assert.doesNotMatch(
            securityMd,
            /Agent orchestration[\s\S]{0,220}off in every preset by default/i,
        );
        assert.doesNotMatch(
            peersMd,
            /Agent access \(`allowAgents`, off in every preset by default\)/i,
        );
        assert.match(
            securityMd,
            /selected by default in new \*\*Orchestrate\*\* and \*\*Drive\*\* presets, off by default in \*\*Watch\*\*/,
        );
        assert.match(securityMd, /only when \*\*B\*\* granted both `allowAgents` and `start`/);
        assert.match(
            securityMd,
            /Human-only remote Lancet Guard approvals \(`approve`\) stay off in every preset by default/,
        );
        assert.match(
            peersMd,
            /Selected by default in new \*\*Orchestrate\*\* and \*\*Drive\*\* presets and off by default in \*\*Watch\*\*/,
        );
        assert.match(peersMd, /only\*\* when \*\*B\*\* granted both `allowAgents` and `start`/);
        assert.match(
            peersMd,
            /Remote Lancet Guard approvals \(`approve`, off in every preset by default\)/,
        );

        // 3. Unit-test describeAgentScopes across full, single/partial, and non-mutating scopes
        //    (both array and ceiling inputs, plus default vs form empty labels).
        for (const [label, input] of [
            ["full scope array", ["list", "read", "start", "message", "stop"]],
            ["full ceiling object", { scopes: ["list", "read", "start", "message", "stop"] }],
        ] as const) {
            const desc = describeAgentScopes(input);

            assert.equal(
                desc,
                "own workers can be started, messaged, stopped, archived as scoped",
                `${label} should list all worker lifecycle verbs`,
            );
            assertWorkerVerbs(desc, ["started", "messaged", "stopped", "archived"], label);
        }

        for (const [label, input, expectedText, expectedVerbs] of [
            ["start only", ["start"], "own workers can be started as scoped", ["started"]],
            ["message only", ["message"], "own workers can be messaged as scoped", ["messaged"]],
            [
                "stop only",
                ["stop"],
                "own workers can be stopped, archived as scoped",
                ["stopped", "archived"],
            ],
            [
                "list/read/start/stop",
                ["list", "read", "start", "stop"],
                "own workers can be started, stopped, archived as scoped",
                ["started", "stopped", "archived"],
            ],
            [
                "ceiling list/read/start",
                { scopes: ["list", "read", "start"] },
                "own workers can be started as scoped",
                ["started"],
            ],
        ] as const) {
            const desc = describeAgentScopes(input);

            assert.equal(desc, expectedText, `${label} must report exact scoped worker ops`);
            assertWorkerVerbs(desc, expectedVerbs, label);
        }

        for (const [label, input] of [
            ["list/read", ["list", "read"]],
            ["list/read/approve", ["list", "read", "approve"]],
            ["empty array", []],
            ["ceiling list/read", { scopes: ["list", "read"] }],
            ["null", null],
            ["empty object", {}],
        ] as const) {
            const defaultDesc = describeAgentScopes(input);

            assert.equal(
                defaultDesc,
                defaultEmptyLabel,
                `${label} should use default Machines sheet empty label`,
            );
            assertWorkerVerbs(defaultDesc, [], `${label} (default empty label)`);

            const formDesc = describeAgentScopes(input, { emptyLabel: formEmptyLabel });

            assert.equal(
                formDesc,
                formEmptyLabel,
                `${label} should respect custom form empty label`,
            );
            assertWorkerVerbs(formDesc, [], `${label} (form empty label)`);
        }

        // 4. UI files must NEVER describe agent access as blanket read-only (checked individually).
        for (const [label, source] of [
            ["web/sheets/peers-forms.js", peersFormsJs],
            ["web/sheets/machines.js", machinesJs],
            ["web/peers-summary.js", peersSummaryJs],
        ] as const) {
            assert.doesNotMatch(
                source,
                bannedReadOnlyRe,
                `${label} must not describe agent access as read-only`,
            );
        }

        // 5. Verify each distinct UI call site passes the right argument and empty-label behavior,
        //    and preserves truthful owner-only read, shared-lead, and no-approval explanations.
        assert.match(
            peersFormsJs,
            /const FORM_AGENT_SCOPE_EMPTY_LABEL\s*=\s*"no worker mutations granted by current scopes \(list\/read only as scoped\)";/,
            "web/sheets/peers-forms.js must define FORM_AGENT_SCOPE_EMPTY_LABEL",
        );

        const peerOfferViewSource = extractComponentSlice(
            peersFormsJs,
            "export function PeerOfferView(",
            "export function PeerConnectView(",
            "PeerOfferView",
        );

        assert.match(
            peerOfferViewSource,
            /describeAgentScopes\(\s*scopes,\s*\{\s*emptyLabel:\s*FORM_AGENT_SCOPE_EMPTY_LABEL\s*\}\s*\)/,
            "PeerOfferView must call describeAgentScopes with FORM_AGENT_SCOPE_EMPTY_LABEL",
        );
        assert.match(
            peerOfferViewSource,
            /Selected by default in Drive and Orchestrate, off in Watch/,
            "PeerOfferView must state Drive/Orchestrate default on and Watch default off",
        );
        assert.match(
            peerOfferViewSource,
            /ordinary in-reach reads[\s\S]*owner-only source/i,
            "PeerOfferView must state ordinary in-reach reads require an eligible owner-only source",
        );
        assert.match(
            peerOfferViewSource,
            /shared leads cannot read unrelated sessions/i,
            "PeerOfferView must state shared leads cannot read unrelated sessions",
        );
        assert.match(
            peerOfferViewSource,
            /agents never approve/i,
            "PeerOfferView must state agents never approve Lancet Guard requests",
        );

        const peerNarrowViewSource = extractComponentSlice(
            peersFormsJs,
            "export function PeerNarrowView(",
            "export function PeerLimitsView(",
            "PeerNarrowView",
        );

        assert.match(
            peerNarrowViewSource,
            /describeAgentScopes\(\s*scopes,\s*\{\s*emptyLabel:\s*FORM_AGENT_SCOPE_EMPTY_LABEL\s*\}\s*\)/,
            "PeerNarrowView must call describeAgentScopes with FORM_AGENT_SCOPE_EMPTY_LABEL",
        );

        const outgoingPeerCardSource = extractComponentSlice(
            machinesJs,
            "function OutgoingPeerCard(",
            "function IncomingPeerCard(",
            "OutgoingPeerCard",
        );

        assert.match(
            outgoingPeerCardSource,
            /describeAgentScopes\(\s*ceiling\s*\)/,
            "OutgoingPeerCard must call single-arg describeAgentScopes(ceiling)",
        );
        assert.doesNotMatch(
            outgoingPeerCardSource,
            /describeAgentScopes\([^)]*emptyLabel/,
            "OutgoingPeerCard must use default emptyLabel (no emptyLabel override)",
        );
        assert.match(
            outgoingPeerCardSource,
            /Agents may use \$\{link\.peerName\}/,
            "OutgoingPeerCard must keep the aligned A-side agent switch label",
        );
        assert.match(
            outgoingPeerCardSource,
            /ordinary in-reach reads[\s\S]*owner-only source/i,
            "OutgoingPeerCard must state ordinary in-reach reads require an eligible owner-only source",
        );
        assert.match(
            outgoingPeerCardSource,
            /shared leads cannot read unrelated sessions/i,
            "OutgoingPeerCard must state shared leads cannot read unrelated sessions",
        );
        assert.match(
            outgoingPeerCardSource,
            /agents never approve/i,
            "OutgoingPeerCard must state agents never approve Lancet Guard requests",
        );

        // 6. Aligned A-side switch label across UI and all docs.
        assert.match(machinesJs, /Agents may use \$\{link\.peerName\}/);
        assert.match(securityMd, /\*\*Agents may use `<machine>`\*\*/);
        assert.match(peersMd, /\*\*Agents may use `<machine>`\*\*/);
        assert.match(featuresMd, /\*\*Agents may use `<machine>`\*\*/);
        assert.match(linkedMd, /\*\*Agents may use `<machine>`\*\*/);
    });

    const uiSkipReason =
        findBrowser() === undefined ? "no Chromium-based browser on this machine" : false;

    test(
        "rendered PeerOfferView, PeerNarrowView, and OutgoingPeerCard truthfully show scoped agent capabilities and distinct empty copy",
        { skip: uiSkipReason, timeout: 120_000 },
        async () => {
            const bannedReadOnlyRe =
                /read-only list\/read within reach|Enabled read-only agent access|\(read-only; excludes PiP/i;
            const defaultEmptyLabel = "list/read only as scoped (no worker mutations granted)";
            const formEmptyLabel =
                "no worker mutations granted by current scopes (list/read only as scoped)";
            const workerVerbs = ["started", "messaged", "stopped", "archived"] as const;

            const assertNoVerbs = (
                text: string,
                disallowed: readonly (typeof workerVerbs)[number][],
                contextLabel: string,
            ) => {
                for (const verb of disallowed) {
                    assert.equal(
                        text.includes(verb),
                        false,
                        `${contextLabel}: unexpected disallowed verb ${JSON.stringify(verb)} in ${JSON.stringify(text)}`,
                    );
                }
            };

            const fixture = await createPairedFixture("m4-ui-agent-copy");

            const pairWithCustomScopes = async (
                scopes: readonly ("list" | "read" | "start" | "message" | "stop")[],
            ) => {
                const baseCeiling = ceilingFromPreset("drive", {
                    folders: ["Workspace"],
                    models: [ALLOWED_MODEL],
                    allowAgents: true,
                });
                const offerRes = await apiCall(
                    fixture.baseB,
                    fixture.appB.config.ownerToken,
                    "/api/peers/offers",
                    {
                        body: {
                            endpoint: fixture.baseB,
                            ceiling: { ...baseCeiling, scopes },
                            folderBindings: { Workspace: work },
                            allowLoopbackHttp: true,
                        },
                    },
                );

                assert.equal(
                    offerRes.status,
                    201,
                    `custom-scope offer failed: ${JSON.stringify(offerRes.data)}`,
                );

                const { pairingString } = offerRes.data as { pairingString: string };
                const pairRes = await apiCall(
                    fixture.baseA,
                    fixture.appA.config.ownerToken,
                    "/api/peers/outgoing/pair",
                    { body: { pairingString } },
                );

                assert.equal(
                    pairRes.status,
                    201,
                    `custom-scope pair failed: ${JSON.stringify(pairRes.data)}`,
                );

                const { link } = pairRes.data as { link: OutgoingLinkView };
                const confirmRes = await apiCall(
                    fixture.baseB,
                    fixture.appB.config.ownerToken,
                    `/api/peers/pending/${link.linkId}/confirm`,
                    {
                        body: {
                            fingerprint: fixture.appA.peerService()!.publicIdentity().fingerprint,
                        },
                    },
                );

                assert.equal(confirmRes.status, 200);

                const probeRes = await apiCall(
                    fixture.baseA,
                    fixture.appA.config.ownerToken,
                    `/api/peers/outgoing/${link.linkId}/probe`,
                    { body: {} },
                );

                assert.equal(probeRes.status, 200);
                assert.equal((probeRes.data as { outcome: string }).outcome, "verified");

                return {
                    linkId: link.linkId,
                    link: fixture.appA.peerService()!.outgoingLinkView(link.linkId)!,
                };
            };

            const fullLink = await pairApps(fixture, "drive");
            const startOnlyLink = await pairWithCustomScopes(["list", "read", "start"]);
            const stopOnlyLink = await pairWithCustomScopes(["list", "read", "stop"]);
            const readOnlyAgentLink = await pairApps(fixture, "watch", {
                overrides: { allowAgents: true },
            });
            const peopleOnlyLink = await pairApps(fixture, "watch");

            assert.deepEqual(startOnlyLink.link.ceiling.scopes, ["list", "read", "start"]);
            assert.deepEqual(stopOnlyLink.link.ceiling.scopes, ["list", "read", "stop"]);
            assert.deepEqual(readOnlyAgentLink.link.ceiling.scopes, ["list", "read"]);
            assert.equal(readOnlyAgentLink.link.ceiling.allowAgents, true);
            assert.equal(peopleOnlyLink.link.ceiling.allowAgents, false);

            const browsers = createDisposableBrowsers(join(root, "m4-ui-agent-copy-browsers"));

            try {
                // 1. Rendered PeerOfferView on B.
                const pageB = await openAuthedPage(browsers, {
                    id: 1,
                    base: fixture.baseB,
                    token: fixture.appB.config.ownerToken,
                    viewport: VIEWPORTS.desktop,
                    waitFor: "app",
                });

                const readAgentAccessFieldset = async () =>
                    await inPage<{ checked: boolean | null; text: string } | null>(
                        pageB,
                        `const subview = document.querySelector(".peer-subview");
                         if (!subview) return JSON.stringify(null);
                         const fieldsets = [...subview.querySelectorAll("fieldset")];
                         const fs = fieldsets.find(
                             (el) => el.querySelector("legend")?.textContent?.trim() === "Agent access",
                         );
                         if (!fs) return JSON.stringify(null);
                         const input = fs.querySelector('input[type="checkbox"]');
                         return JSON.stringify({
                             checked: input ? input.checked : null,
                             text: fs.textContent.replace(/\\s+/g, " ").trim(),
                         });`,
                    );

                const toggleOfferScope = async (label: string, expectedChecked: boolean) => {
                    const toggled = await inPage<boolean>(
                        pageB,
                        `const subview = document.querySelector(".peer-subview");
                         if (!subview) return JSON.stringify(false);
                         const row = [...subview.querySelectorAll("label.peer-check-row")].find(
                             (el) => el.querySelector("span")?.textContent?.trim() === ${JSON.stringify(label)},
                         );
                         const input = row?.querySelector('input[type="checkbox"]');
                         if (!input) return JSON.stringify(false);
                         input.click();
                         return JSON.stringify(true);`,
                    );

                    assert.equal(toggled, true, `Expected offer scope checkbox ${label}`);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageB,
                                `const subview = document.querySelector(".peer-subview");
                                 const row = [...(subview?.querySelectorAll("label.peer-check-row") ?? [])].find(
                                     (el) => el.querySelector("span")?.textContent?.trim() === ${JSON.stringify(label)},
                                 );
                                 const input = row?.querySelector('input[type="checkbox"]');
                                 return JSON.stringify(Boolean(input) && input.checked === ${JSON.stringify(expectedChecked)});`,
                            ),
                        `offer scope "${label}" checked=${String(expectedChecked)}`,
                    );
                };

                const selectOfferPreset = async (presetName: string) => {
                    const clicked = await inPage<boolean>(
                        pageB,
                        `const subview = document.querySelector(".peer-subview");
                         const btn = [...(subview?.querySelectorAll("button.peer-preset-card") ?? [])].find(
                             (el) => el.querySelector("strong")?.textContent?.trim() === ${JSON.stringify(presetName)},
                         );
                         if (!btn) return JSON.stringify(false);
                         btn.click();
                         return JSON.stringify(true);`,
                    );

                    assert.equal(clicked, true, `Expected preset button "${presetName}"`);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageB,
                                `const subview = document.querySelector(".peer-subview");
                                 const btn = [...(subview?.querySelectorAll("button.peer-preset-card") ?? [])].find(
                                     (el) => el.querySelector("strong")?.textContent?.trim() === ${JSON.stringify(presetName)},
                                 );
                                 return JSON.stringify(btn?.getAttribute("aria-pressed") === "true");`,
                            ),
                        `preset "${presetName}" selected`,
                    );
                };

                await openMachinesViaMenu(pageB);
                await clickButtonIn(
                    pageB,
                    '[data-part="peers-section"]',
                    "Let another Pi Pocket connect",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-offer-advanced="true"]') !== null)`,
                        ),
                    "PeerOfferView advanced options toggle",
                );
                await pageB.evaluate(`
                    const adv = document.querySelector('[data-peer-offer-advanced="true"]');
                    if (adv && !adv.open) adv.open = true;
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const details = document.querySelector('[data-peer-offer-advanced="true"]');
                             return JSON.stringify(Boolean(details && details.open));`,
                        ),
                    "PeerOfferView advanced options expanded",
                );

                // Default Drive preset
                const offerDrive = await readAgentAccessFieldset();

                assert.ok(offerDrive, "PeerOfferView should render Agent access fieldset");
                assert.equal(offerDrive.checked, true);
                assert.equal(
                    offerDrive.text.includes(
                        "Selected by default in Drive and Orchestrate, off in Watch.",
                    ),
                    true,
                );
                assert.equal(
                    offerDrive.text.includes(
                        "own workers can be started, messaged, stopped, archived as scoped",
                    ),
                    true,
                );
                assert.equal(
                    offerDrive.text.includes(
                        "ordinary in-reach reads require an eligible owner-only source (shared leads cannot read unrelated sessions)",
                    ),
                    true,
                );
                assert.equal(
                    offerDrive.text.includes("agents never approve Lancet Guard requests"),
                    true,
                );
                assert.doesNotMatch(offerDrive.text, bannedReadOnlyRe);

                // Uncheck "Send messages" -> started, stopped, archived (no messaged)
                await toggleOfferScope("Send messages", false);
                const offerNoMessage = await readAgentAccessFieldset();

                assert.ok(offerNoMessage);
                assert.equal(
                    offerNoMessage.text.includes(
                        "own workers can be started, stopped, archived as scoped",
                    ),
                    true,
                );
                assertNoVerbs(offerNoMessage.text, ["messaged"], "PeerOfferView without message");

                // Uncheck "Stop & archive" -> started only (no messaged, stopped, archived)
                await toggleOfferScope("Stop & archive", false);
                const offerStartOnly = await readAgentAccessFieldset();

                assert.ok(offerStartOnly);
                assert.equal(
                    offerStartOnly.text.includes("own workers can be started as scoped"),
                    true,
                );
                assertNoVerbs(
                    offerStartOnly.text,
                    ["messaged", "stopped", "archived"],
                    "PeerOfferView start only",
                );

                // Uncheck "Start sessions" -> form empty label (no worker verbs, no Machines empty label)
                await toggleOfferScope("Start sessions", false);
                const offerNoWorkerOps = await readAgentAccessFieldset();

                assert.ok(offerNoWorkerOps);
                assert.equal(offerNoWorkerOps.text.includes(formEmptyLabel), true);
                assert.equal(offerNoWorkerOps.text.includes(defaultEmptyLabel), false);
                assertNoVerbs(
                    offerNoWorkerOps.text,
                    workerVerbs,
                    "PeerOfferView with no worker scopes",
                );

                // Click Watch preset -> allowAgents unchecked, form empty label, no worker verbs
                await selectOfferPreset("Watch");
                const offerWatch = await readAgentAccessFieldset();

                assert.ok(offerWatch);
                assert.equal(offerWatch.checked, false);
                assert.equal(offerWatch.text.includes(formEmptyLabel), true);
                assert.equal(offerWatch.text.includes(defaultEmptyLabel), false);
                assertNoVerbs(offerWatch.text, workerVerbs, "PeerOfferView Watch preset");

                // Click Orchestrate preset -> allowAgents checked, full worker verbs restored
                await selectOfferPreset("Orchestrate");
                const offerOrchestrate = await readAgentAccessFieldset();

                assert.ok(offerOrchestrate);
                assert.equal(offerOrchestrate.checked, true);
                assert.equal(
                    offerOrchestrate.text.includes(
                        "own workers can be started, messaged, stopped, archived as scoped",
                    ),
                    true,
                );

                // 2. Rendered PeerNarrowView on B.
                await clickButtonIn(pageB, ".peer-subview", "Cancel");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-incoming-link="${fullLink.linkId}"]') !== null)`,
                        ),
                    "B Machines sheet incoming fullLink card",
                );
                await clickButtonIn(
                    pageB,
                    `[data-incoming-link="${fullLink.linkId}"]`,
                    "Narrow permissions",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-narrow-scope="message"]') !== null)`,
                        ),
                    "PeerNarrowView scope checkboxes",
                );

                const toggleNarrowScope = async (scope: string, expectedChecked: boolean) => {
                    const clicked = await inPage<boolean>(
                        pageB,
                        `const input = document.querySelector('[data-narrow-scope="${scope}"]');
                         if (!input) return JSON.stringify(false);
                         input.click();
                         return JSON.stringify(true);`,
                    );

                    assert.equal(clicked, true, `Expected narrow scope checkbox "${scope}"`);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageB,
                                `const input = document.querySelector('[data-narrow-scope="${scope}"]');
                                 return JSON.stringify(Boolean(input) && input.checked === ${JSON.stringify(expectedChecked)});`,
                            ),
                        `narrow scope "${scope}" checked=${String(expectedChecked)}`,
                    );
                };

                const narrowInitial = await readAgentAccessFieldset();

                assert.ok(narrowInitial, "PeerNarrowView should render Agent access fieldset");
                assert.equal(
                    narrowInitial.text.includes(
                        "own workers can be started, messaged, stopped, archived as scoped",
                    ),
                    true,
                );

                await toggleNarrowScope("message", false);
                const narrowNoMessage = await readAgentAccessFieldset();

                assert.ok(narrowNoMessage);
                assert.equal(
                    narrowNoMessage.text.includes(
                        "own workers can be started, stopped, archived as scoped",
                    ),
                    true,
                );
                assertNoVerbs(narrowNoMessage.text, ["messaged"], "PeerNarrowView without message");

                await toggleNarrowScope("start", false);
                const narrowStopOnly = await readAgentAccessFieldset();

                assert.ok(narrowStopOnly);
                assert.equal(
                    narrowStopOnly.text.includes("own workers can be stopped, archived as scoped"),
                    true,
                );
                assertNoVerbs(
                    narrowStopOnly.text,
                    ["started", "messaged"],
                    "PeerNarrowView stop only",
                );

                await toggleNarrowScope("stop", false);
                const narrowEmpty = await readAgentAccessFieldset();

                assert.ok(narrowEmpty);
                assert.equal(narrowEmpty.text.includes(formEmptyLabel), true);
                assert.equal(narrowEmpty.text.includes(defaultEmptyLabel), false);
                assertNoVerbs(narrowEmpty.text, workerVerbs, "PeerNarrowView no worker scopes");

                // 3. Rendered OutgoingPeerCard in MachinesSheet on A.
                const pageA = await openAuthedPage(browsers, {
                    id: 2,
                    base: fixture.baseA,
                    token: fixture.appA.config.ownerToken,
                    viewport: VIEWPORTS.desktop,
                    waitFor: "app",
                });

                await openMachinesViaMenu(pageA);

                const readOutgoingAgentSwitch = async (linkId: string) => {
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[data-peer-details-toggle="${linkId}"]') !== null)`,
                            ),
                        `outgoing card details toggle for ${linkId}`,
                    );
                    const clicked = await inPage<boolean>(
                        pageA,
                        `const btn = document.querySelector('[data-peer-details-toggle="${linkId}"]');
                         if (!btn) return JSON.stringify(false);
                         btn.click();
                         return JSON.stringify(true);`,
                    );

                    assert.equal(clicked, true, `Expected details toggle button for ${linkId}`);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[data-peer-card-details="${linkId}"] .peer-agent-switch') !== null)`,
                            ),
                        `outgoing card details expanded for ${linkId}`,
                    );

                    const info = await inPage<{
                        disabled: boolean;
                        label: string;
                        help: string;
                    } | null>(
                        pageA,
                        `const block = document.querySelector('[data-peer-card-details="${linkId}"] .peer-agent-switch');
                         if (!block) return JSON.stringify(null);
                         const input = block.querySelector('input[type="checkbox"]');
                         const label = block.querySelector("label");
                         const help = block.querySelector(".muted.small");
                         return JSON.stringify({
                             disabled: Boolean(input?.disabled),
                             label: label ? label.textContent.replace(/\\s+/g, " ").trim() : "",
                             help: help ? help.textContent.replace(/\\s+/g, " ").trim() : "",
                         });`,
                    );

                    assert.ok(info, `Expected .peer-agent-switch for ${linkId}`);

                    return info;
                };

                const fullCard = await readOutgoingAgentSwitch(fullLink.linkId);

                assert.equal(fullCard.disabled, false);
                assert.equal(fullCard.label.includes("Agents may use"), true);
                assert.equal(
                    fullCard.help.includes(
                        "own workers can be started, messaged, stopped, archived as scoped",
                    ),
                    true,
                );
                assert.equal(
                    fullCard.help.includes(
                        "ordinary in-reach reads require an eligible owner-only source (shared leads cannot read unrelated sessions)",
                    ),
                    true,
                );
                assert.equal(
                    fullCard.help.includes("agents never approve Lancet Guard requests"),
                    true,
                );
                assert.doesNotMatch(fullCard.help, bannedReadOnlyRe);

                const startOnlyCard = await readOutgoingAgentSwitch(startOnlyLink.linkId);

                assert.equal(startOnlyCard.disabled, false);
                assert.equal(
                    startOnlyCard.help.includes("own workers can be started as scoped"),
                    true,
                );
                assertNoVerbs(
                    startOnlyCard.help,
                    ["messaged", "stopped", "archived"],
                    "OutgoingPeerCard startOnlyLink",
                );

                const stopOnlyCard = await readOutgoingAgentSwitch(stopOnlyLink.linkId);

                assert.equal(stopOnlyCard.disabled, false);
                assert.equal(
                    stopOnlyCard.help.includes("own workers can be stopped, archived as scoped"),
                    true,
                );
                assertNoVerbs(
                    stopOnlyCard.help,
                    ["started", "messaged"],
                    "OutgoingPeerCard stopOnlyLink",
                );

                const readOnlyAgentCard = await readOutgoingAgentSwitch(readOnlyAgentLink.linkId);

                assert.equal(readOnlyAgentCard.disabled, false);
                assert.equal(readOnlyAgentCard.help.includes(`(${defaultEmptyLabel})`), true);
                assert.equal(
                    readOnlyAgentCard.help.includes(
                        "no worker mutations granted by current scopes",
                    ),
                    false,
                );
                assertNoVerbs(
                    readOnlyAgentCard.help,
                    workerVerbs,
                    "OutgoingPeerCard readOnlyAgentLink",
                );

                const peopleOnlyCard = await readOutgoingAgentSwitch(peopleOnlyLink.linkId);

                assert.equal(peopleOnlyCard.disabled, true);
                assert.equal(peopleOnlyCard.label.includes("(disabled by peer)"), true);
                assert.equal(
                    peopleOnlyCard.help.includes("only permits people on this link."),
                    true,
                );
                assertNoVerbs(peopleOnlyCard.help, workerVerbs, "OutgoingPeerCard peopleOnlyLink");
            } finally {
                await browsers.closeAll({ final: true });
            }
        },
    );
});
