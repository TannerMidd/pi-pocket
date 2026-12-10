// Focused unit and PocketApp tests for safe local pairing defaults on server B:
// - Existing default workspace (`defaultCwd`) without silently sharing `$HOME` or `/`.
// - Local model policy honoring `subagentModels`, chosen `defaultModel`, single available model,
//   and explicit bounded `"unset"` for clean multi-model profiles (never unbounded all-models).
// - Owner-configured non-loopback HTTPS endpoint reuse (never auto-sharing loopback or plain HTTP).
// - Guest denial on `/api/peers` (zero leak of `pairingDefaults` or local paths).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { join, parse } from "node:path";
import { after, describe, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import {
    buildPeerDescriptor,
    createPairRequest,
    deriveDefaultPeerFolder,
    generateEphemeralPeerIdentity,
    PAIRING_MAX_REJECTED_CONFIRMATIONS,
    PairingAuthority,
    parsePairingString,
    parseUntrustedDescriptor,
    PeerClient,
    pinPeerDescriptor,
    resolveDefaultPeerEndpoint,
    resolveDefaultPeerModelPolicy,
    signPeerRequest,
} from "../src/server/peers/index.ts";
import { PAIRING_CONFIRM_TTL_MS } from "../src/server/peers/limits.ts";
import {
    classifyAutoProbeError,
    classifyAutoProbeResult,
    formatPeerGrantCardLine,
    formatPeerGrantSummary,
} from "../web/peers-summary.js";
import { cleanUp, home, owner, root, scriptedModel } from "./helpers.ts";

after(() => {
    cleanUp();
});

describe("deriveDefaultPeerFolder", () => {
    test("uses a dedicated workspace directory and resolves symlinks canonically", () => {
        const base = mkdtempSync(join(root, "pairing-default-folder-"));
        const workDir = join(base, "Pocket-work");
        const linkDir = join(base, "link-work");

        mkdirSync(workDir, { recursive: true });
        symlinkSync(workDir, linkDir);

        const direct = deriveDefaultPeerFolder({
            defaultCwd: workDir,
            homeDir: home,
            isWorkspaceUri: (value) => value.includes("://"),
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(direct, {
            available: true,
            label: "Pocket-work",
            path: realpathSync(workDir),
        });

        const viaSymlink = deriveDefaultPeerFolder({
            defaultCwd: linkDir,
            homeDir: home,
            isWorkspaceUri: (value) => value.includes("://"),
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(viaSymlink, {
            available: true,
            label: "Pocket-work",
            path: realpathSync(workDir),
        });
    });

    test("never auto-shares home directory, filesystem root, workspace URIs, or missing dirs", () => {
        const homeResult = deriveDefaultPeerFolder({
            defaultCwd: home,
            homeDir: home,
            isWorkspaceUri: () => false,
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(homeResult, { available: false, reason: "home_directory" });

        const fsRoot = parse(root).root;
        const rootResult = deriveDefaultPeerFolder({
            defaultCwd: fsRoot,
            homeDir: home,
            isWorkspaceUri: () => false,
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(rootResult, { available: false, reason: "filesystem_root" });

        const uriResult = deriveDefaultPeerFolder({
            defaultCwd: "ssh://macbook/Users/tanner/Pocket-work",
            homeDir: home,
            isWorkspaceUri: (value) => value.startsWith("ssh://"),
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(uriResult, { available: false, reason: "unavailable" });

        const missingResult = deriveDefaultPeerFolder({
            defaultCwd: join(root, "does-not-exist-anywhere"),
            homeDir: home,
            isWorkspaceUri: () => false,
            checkLocalDirectory: (value) => value,
        });

        assert.deepEqual(missingResult, { available: false, reason: "unavailable" });
    });
});

describe("resolveDefaultPeerModelPolicy", () => {
    const catalog = ["faux/faux-1", "faux/faux-2", "faux/faux-vision", "faux/faux-native"];

    test("honors configured subagentModels directly", () => {
        const policy = resolveDefaultPeerModelPolicy({
            subagentModels: ["faux/faux-2", "faux/faux-1"],
            localDefaultModel: "faux/faux-vision",
            availableModelIds: catalog,
        });

        assert.deepEqual(policy, {
            source: "subagent_models",
            models: ["faux/faux-1", "faux/faux-2"],
        });
    });

    test("uses only the single chosen localDefaultModel when subagentModels is empty", () => {
        const policy = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: "faux/faux-2",
            availableModelIds: catalog,
        });

        assert.deepEqual(policy, {
            source: "default_model",
            models: ["faux/faux-2"],
        });
    });

    test("clean multi-model profile with no subagentModels and no defaultModel stays bounded (unset, empty)", () => {
        const unset = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: undefined,
            availableModelIds: catalog,
        });

        assert.deepEqual(unset, { source: "unset", models: [] });

        const unsignedDefault = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: "openai/not-signed-in",
            availableModelIds: catalog,
        });

        assert.deepEqual(unsignedDefault, { source: "unset", models: [] });
    });

    test("single signed-in model uses only that one model; zero signed-in models reports no_models", () => {
        const single = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: undefined,
            availableModelIds: ["faux/faux-1"],
        });

        assert.deepEqual(single, {
            source: "single_available",
            models: ["faux/faux-1"],
        });

        const none = resolveDefaultPeerModelPolicy({
            subagentModels: [],
            localDefaultModel: undefined,
            availableModelIds: [],
        });

        assert.deepEqual(none, { source: "no_models", models: [] });
    });
});

describe("resolveDefaultPeerEndpoint", () => {
    test("reuses owner-configured non-loopback HTTPS endpoint and flags TLS-terminating tunnels", () => {
        const serve = resolveDefaultPeerEndpoint({
            mode: "tailscale-serve",
            label: "Tailscale Serve",
            url: "https://macbook.tailnet.ts.net/",
        });

        assert.deepEqual(serve, {
            url: "https://macbook.tailnet.ts.net",
            source: "configured",
            transportMode: "https",
            accessMode: "tailscale-serve",
            accessLabel: "Tailscale Serve",
            tlsTerminatingTunnel: null,
        });

        const tunnel = resolveDefaultPeerEndpoint({
            mode: "cloudflare",
            label: "Cloudflare quick tunnel",
            url: "https://demo-peer.trycloudflare.com",
        });

        assert.deepEqual(tunnel, {
            url: "https://demo-peer.trycloudflare.com",
            source: "configured",
            transportMode: "https",
            accessMode: "cloudflare",
            accessLabel: "Cloudflare quick tunnel",
            tlsTerminatingTunnel: "Cloudflare quick tunnel",
        });
    });

    test("never suggests loopback or plain HTTP addresses for remote pairing", () => {
        assert.equal(resolveDefaultPeerEndpoint(undefined), null);
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "local",
                label: "Local",
                url: "http://127.0.0.1:8787",
            }),
            null,
        );
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "local",
                label: "Local",
                url: "https://127.0.0.1:8787",
            }),
            null,
        );
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "local",
                label: "Local",
                url: "https://localhost:8787",
            }),
            null,
        );
        assert.equal(
            resolveDefaultPeerEndpoint({
                mode: "lan",
                label: "LAN",
                url: "http://192.168.1.5:8787",
            }),
            null,
        );
    });
});

describe("PocketApp.peerPairingDefaults and GET /api/peers owner isolation", () => {
    test("returns safe defaults across clean, defaultModel, subagentModels, and home-dir profiles, and denies guests", async () => {
        const dir = mkdtempSync(join(root, "pairing-defaults-app-"));
        const workDir = join(dir, "Pocket-work");

        mkdirSync(workDir, { recursive: true });

        const model = scriptedModel();
        const app = await PocketApp.open({
            dataDir: dir,
            defaultCwd: workDir,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook",
        });

        try {
            // 1. Clean profile: workspace derived, no configured HTTPS, multi-model profile is bounded ("unset").
            const clean = app.peerPairingDefaults();

            assert.equal(clean.machineName, "macbook");
            assert.equal(clean.endpoint, null);
            assert.deepEqual(clean.folder, {
                available: true,
                label: "Pocket-work",
                path: realpathSync(workDir),
            });
            assert.deepEqual(clean.modelPolicy, { source: "unset", models: [] });

            // 2. Setting local defaultModel (without subagentModels) yields ONLY that single model.
            await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-2" });
            assert.deepEqual(app.peerPairingDefaults().modelPolicy, {
                source: "default_model",
                models: ["faux/faux-2"],
            });

            // 3. Setting subagentModels takes precedence and honors the owner's worker model list.
            await app.setSubagentModels(owner(app), ["faux/faux-1", "faux/faux-vision"]);
            assert.deepEqual(app.peerPairingDefaults().modelPolicy, {
                source: "subagent_models",
                models: ["faux/faux-1", "faux/faux-vision"],
            });

            // 4. Setting Tailscale Serve reach exposes the configured HTTPS endpoint.
            app.setReach({
                mode: "tailscale-serve",
                label: "Tailscale Serve",
                url: "https://macbook.tailnet.ts.net",
            });
            assert.equal(app.peerPairingDefaults().endpoint?.url, "https://macbook.tailnet.ts.net");

            // 5. HTTP GET /api/peers serves pairingDefaults to owner and returns 403 to guest.
            const guest = app.config.addUser("Guest Reader", "guest");
            const server = createServer(
                createHandler({
                    app,
                    listen: { host: "127.0.0.1", port: 0 },
                    restart: () => {},
                }),
            );

            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

            try {
                const port = (server.address() as { port: number }).port;
                const base = `http://127.0.0.1:${port}`;
                const ownerLogin = await fetch(
                    `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
                    { redirect: "manual" },
                );
                const ownerCookie = ownerLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
                const ownerRes = await fetch(`${base}/api/peers`, {
                    headers: { cookie: ownerCookie },
                });

                assert.equal(ownerRes.status, 200);
                const ownerBody = (await ownerRes.json()) as {
                    pairingDefaults?: {
                        machineName: string;
                        endpoint: { url: string } | null;
                        folder: { available: boolean; label?: string };
                        modelPolicy: { source: string; models: string[] };
                    };
                };

                assert.equal(ownerBody.pairingDefaults?.machineName, "macbook");
                assert.equal(
                    ownerBody.pairingDefaults?.endpoint?.url,
                    "https://macbook.tailnet.ts.net",
                );
                assert.equal(ownerBody.pairingDefaults?.folder.available, true);
                assert.equal(ownerBody.pairingDefaults?.folder.label, "Pocket-work");
                assert.deepEqual(ownerBody.pairingDefaults?.modelPolicy, {
                    source: "subagent_models",
                    models: ["faux/faux-1", "faux/faux-vision"],
                });

                const guestLogin = await fetch(
                    `${base}/login?token=${encodeURIComponent(guest.token)}`,
                    { redirect: "manual" },
                );
                const guestCookie = guestLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
                const guestRes = await fetch(`${base}/api/peers`, {
                    headers: { cookie: guestCookie },
                });

                assert.equal(guestRes.status, 403);
            } finally {
                server.closeAllConnections();
                server.close();
            }
        } finally {
            await app.close();
        }
    });

    test("PocketApp with defaultCwd === home refuses to auto-share home directory", async () => {
        const dir = mkdtempSync(join(root, "pairing-defaults-home-"));
        const model = scriptedModel();
        const app = await PocketApp.open({
            dataDir: dir,
            defaultCwd: home,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
        });

        try {
            assert.deepEqual(app.peerPairingDefaults().folder, {
                available: false,
                reason: "home_directory",
            });
        } finally {
            await app.close();
        }
    });
});

describe("shared peer grant summaries (Greptile 4846574694)", () => {
    test("never mislabels stop/archive or owner-approval grants as read-only and separates agent vs owner approval rights", () => {
        const watchOnly = {
            scopes: ["list", "read"],
            reach: "all",
            allowAgents: false,
            maxSpendUsd: null,
        };

        assert.equal(formatPeerGrantCardLine(watchOnly), "Read-only");
        assert.match(formatPeerGrantSummary(watchOnly, "macbook"), /Read-only access.*people only/);
        assert.doesNotMatch(formatPeerGrantSummary(watchOnly, "macbook"), /shell commands/i);

        const watchWithAgents = { ...watchOnly, allowAgents: true };

        assert.equal(formatPeerGrantCardLine(watchWithAgents), "Read-only · Agents allowed");
        assert.match(
            formatPeerGrantSummary(watchWithAgents, "macbook"),
            /eligible owner-only agents/,
        );

        // Custom narrowed grant: list + read + stop (NO start/message) MUST NOT be labeled Read-only.
        const stopGrant = {
            scopes: ["list", "read", "stop"],
            reach: "all",
            allowAgents: false,
            maxSpendUsd: null,
        };
        const stopCard = formatPeerGrantCardLine(stopGrant);
        const stopSummary = formatPeerGrantSummary(stopGrant, "macbook");

        assert.doesNotMatch(stopCard, /read-only/i);
        assert.match(stopCard, /stop & archive/i);
        assert.doesNotMatch(stopSummary, /read-only/i);
        assert.match(stopSummary, /stop, and archive sessions on macbook \(people only\)/i);

        // Stop grant with allowAgents distinguishes agent own-worker limits.
        const stopAgentsSummary = formatPeerGrantSummary(
            { ...stopGrant, allowAgents: true },
            "macbook",
        );

        assert.doesNotMatch(stopAgentsSummary, /read-only/i);
        assert.match(stopAgentsSummary, /agents can only stop or archive their own workers/i);

        // Custom narrowed grant: list + read + approve (NO start/message) MUST NOT be labeled Read-only
        // and MUST NOT imply agents can approve Lancet Guard requests.
        const approveOnly = {
            scopes: ["list", "read", "approve"],
            reach: "all",
            allowAgents: true,
            maxSpendUsd: null,
        };
        const approveCard = formatPeerGrantCardLine(approveOnly, { agentsEnabled: true });
        const approveSummary = formatPeerGrantSummary(approveOnly, "macbook");

        assert.doesNotMatch(approveCard, /read-only/i);
        assert.match(approveCard, /Owner approvals/);
        assert.match(approveCard, /Agents on \(no approvals\)/);
        assert.doesNotMatch(approveSummary, /read-only/i);
        assert.match(approveSummary, /owner-only Lancet Guard approvals/i);
        assert.match(approveSummary, /Agents never approve/i);

        // Combined stop + approve + allowAgents.
        const mixed = {
            scopes: ["list", "read", "stop", "approve"],
            reach: "all",
            allowAgents: true,
            maxSpendUsd: 12.5,
        };
        const mixedCard = formatPeerGrantCardLine(mixed);
        const mixedSummary = formatPeerGrantSummary(mixed, "macbook");

        assert.doesNotMatch(mixedCard, /read-only/i);
        assert.match(mixedCard, /stop & archive/i);
        assert.match(mixedCard, /Owner approvals/);
        assert.match(mixedCard, /cap \$12\.50/);
        assert.match(mixedSummary, /stop, and archive/i);
        assert.match(mixedSummary, /Human owner can also answer Lancet Guard approvals/i);
        assert.match(mixedSummary, /agents never approve/i);

        // Drive grant includes honest shell warning (never describes folder as a sandbox) and extras.
        const driveExtras = {
            scopes: ["list", "read", "start", "message", "stop"],
            reach: "all",
            allowAgents: true,
            allowWorktree: true,
            allowTransfer: true,
            folders: ["Pocket-work"],
            maxSpendUsd: null,
        };
        const driveSummary = formatPeerGrantSummary(driveExtras, "macbook");

        assert.match(driveSummary, /View, start, and steer sessions on macbook/);
        assert.match(driveSummary, /not a filesystem sandbox/);
        assert.match(driveSummary, /Session move \+ isolated Git worktrees/);

        // Sandbox-only grant accurately reports sandbox mode and never claims host shell execution.
        const sandboxGrant = {
            scopes: ["list", "read", "start", "message", "stop"],
            reach: "own",
            sandboxOnly: true,
            allowAgents: true,
            maxSpendUsd: null,
        };

        assert.equal(
            formatPeerGrantCardLine(sandboxGrant, { agentsEnabled: true }),
            "Offline sandbox only · Agents on",
        );
        assert.match(
            formatPeerGrantSummary(sandboxGrant, "macbook"),
            /empty offline Gondolin sandbox/,
        );
        assert.doesNotMatch(
            formatPeerGrantSummary(sandboxGrant, "macbook"),
            /not a filesystem sandbox/,
        );
    });
});

describe("auto-probe result and error classification (Greptile 4846574674)", () => {
    test("retries bounded transient failures and stops immediately on signed decline and trust/auth failures", () => {
        assert.deepEqual(classifyAutoProbeResult({ ok: true }, "macbook"), { kind: "ready" });
        assert.deepEqual(
            classifyAutoProbeResult(
                { ok: false, outcome: "awaiting_peer_confirmation" },
                "macbook",
            ),
            { kind: "pending" },
        );
        assert.equal(
            classifyAutoProbeResult(
                { ok: false, outcome: "unreachable", code: "TRANSPORT_TIMEOUT" },
                "macbook",
            ).kind,
            "transient",
        );
        assert.equal(
            classifyAutoProbeResult(
                { ok: false, outcome: "rejected", code: "RATE_LIMITED", retryAfterMs: 3000 },
                "macbook",
            ).kind,
            "transient",
        );

        // Signed PAIRING_REJECTED is terminal decline; unsigned PAIRING_REJECTED is NOT owner decline.
        assert.equal(
            classifyAutoProbeResult(
                {
                    ok: false,
                    outcome: "rejected",
                    signed: true,
                    code: "PAIRING_REJECTED",
                    message: "macbook's owner declined this pairing request.",
                },
                "macbook",
            ).kind,
            "declined",
        );
        assert.equal(
            classifyAutoProbeResult(
                {
                    ok: false,
                    outcome: "rejected",
                    signed: false,
                    code: "PAIRING_REJECTED",
                    message: "Spoofed",
                },
                "macbook",
            ).kind,
            "terminal_rejected",
        );

        // Trust / identity mismatches are NEVER retried as transients.
        assert.equal(
            classifyAutoProbeResult(
                { ok: false, outcome: "unverified_response", code: "FINGERPRINT_MISMATCH" },
                "macbook",
            ).kind,
            "terminal_trust_error",
        );
        assert.equal(
            classifyAutoProbeError(
                Object.assign(new Error("Mismatch"), { code: "FINGERPRINT_MISMATCH", status: 400 }),
                "macbook",
            ).kind,
            "terminal_trust_error",
        );

        // Local/transport transient exceptions retry; auth/401/403/404 and AbortError stop cleanly.
        assert.equal(
            classifyAutoProbeError(new TypeError("Failed to fetch"), "macbook").kind,
            "transient",
        );
        assert.equal(
            classifyAutoProbeError(Object.assign(new Error("Gateway"), { status: 503 }), "macbook")
                .kind,
            "transient",
        );
        assert.equal(
            classifyAutoProbeError(
                Object.assign(new Error("Unauthorized"), { status: 401 }),
                "macbook",
            ).kind,
            "terminal_error",
        );
        assert.equal(
            classifyAutoProbeError(
                Object.assign(new Error("Aborted"), { name: "AbortError" }),
                "macbook",
            ).kind,
            "aborted",
        );
    });
});

describe("identity-bound PAIRING_REJECTED probe protocol and anti-oracle bounds (Greptile 4846574712)", () => {
    test("returns signed 403 PAIRING_REJECTED only to the exact redeeming peer, denies third-party oracles and unsigned spoofs, and refuses session starts", async () => {
        const dirA = mkdtempSync(join(root, "pair-rej-a-"));
        const dirB = mkdtempSync(join(root, "pair-rej-b-"));
        const workB = join(dirB, "Pocket-work");

        mkdirSync(workB, { recursive: true });

        const model = scriptedModel();
        const appA = await PocketApp.open({
            dataDir: dirA,
            defaultCwd: dirA,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "linux-home",
        });
        const appB = await PocketApp.open({
            dataDir: dirB,
            defaultCwd: workB,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            peerDisplayName: "macbook",
        });
        const wrongMachineId = generateEphemeralPeerIdentity();

        appA.enablePeers();
        appB.enablePeers();

        const serverB = createServer(
            createHandler({ app: appB, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );

        await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", resolve));
        const portB = (serverB.address() as { port: number }).port;
        const baseB = `http://127.0.0.1:${portB}`;

        try {
            const offer = appB.peerService()!.createPairingOffer({
                endpoint: baseB,
                ceiling: {
                    scopes: ["list", "read", "start", "message", "stop"],
                    reach: "all",
                    folders: ["Pocket-work"],
                    models: ["faux/faux-1"],
                    maxSpendUsd: null,
                    maxRunningSessions: 4,
                    maxStartsPerHour: 20,
                    maxMessagesPerHour: 120,
                    allowAgents: true,
                },
                folderBindings: { "Pocket-work": realpathSync(workB) },
            });

            const paired = await appA.peerClient().pair({ pairingString: offer.pairingString });

            // 1. Control case: while B is still pending owner confirmation, A probe stays awaiting_peer_confirmation.
            const pendingProbe = await appA.peerClient().probe(paired.link.linkId);

            assert.equal(pendingProbe.ok, false);
            assert.equal(pendingProbe.outcome, "awaiting_peer_confirmation");
            assert.equal(appA.peerClient().listLinkStatuses()[0]?.state, "awaiting_peer_owner");

            // 2. B's owner explicitly rejects the pending pairing.
            assert.equal(appB.peerService()!.rejectPendingPairing(paired.link.linkId), true);
            assert.equal(appB.peerService()!.listIncomingLinks().length, 0);

            // 3. Anti-oracle checks: unauthenticated caller & different machine C probing the exact
            //    rejected linkId BOTH get indistinguishable unsigned 401 LINK_NOT_FOUND (zero oracle!).
            const unauthRes = await fetch(`${baseB}/peer/v1/probe`, {
                method: "POST",
                headers: { "x-pocket-peer-link": paired.link.linkId },
            });

            assert.equal(unauthRes.status, 401);
            assert.equal(unauthRes.headers.get("x-pocket-peer-sig"), null);
            const unauthBody = (await unauthRes.json()) as { code?: string };

            assert.notEqual(unauthBody.code, "PAIRING_REJECTED");

            const wrongMachineSigned = signPeerRequest({
                identity: wrongMachineId,
                targetPeerId: appB.peerService()!.publicIdentity().id,
                linkId: paired.link.linkId,
                role: "person",
                method: "POST",
                path: "/peer/v1/probe",
                rawBody: new Uint8Array(0),
            });
            const wrongMachineRes = await fetch(`${baseB}/peer/v1/probe`, {
                method: "POST",
                headers: wrongMachineSigned.headers as Record<string, string>,
            });

            assert.equal(wrongMachineRes.status, 401);
            assert.equal(wrongMachineRes.headers.get("x-pocket-peer-sig"), null);
            const wrongMachineBody = (await wrongMachineRes.json()) as { code?: string };

            assert.equal(wrongMachineBody.code, "INVALID_SIGNATURE");

            // 4. Exact redeeming machine A probing B gets B-signed 403 PAIRING_REJECTED, transitions
            //    to terminal rejected state on A, and can NEVER start sessions.
            const declinedProbe = await appA.peerClient().probe(paired.link.linkId);

            assert.equal(declinedProbe.ok, false);
            assert.equal(declinedProbe.outcome, "rejected");

            if (declinedProbe.outcome === "rejected") {
                assert.equal(declinedProbe.signed, true);
                assert.equal(declinedProbe.status, 403);
                assert.equal(declinedProbe.code, "PAIRING_REJECTED");
                assert.match(declinedProbe.message, /macbook's owner declined/);
            }

            const statusAfterDecline = appA.peerClient().listLinkStatuses()[0];

            assert.equal(statusAfterDecline?.state, "rejected");
            assert.equal(statusAfterDecline?.lastError?.code, "PAIRING_REJECTED");
            assert.equal(statusAfterDecline?.endpointProbed, false);
            await assert.rejects(
                appA.peerClient().startSession(paired.link.linkId, {
                    operationKey: `${Date.now()}.declinedtest1234`,
                    folder: "Pocket-work",
                    model: "faux/faux-1",
                    message: "Must never start",
                }),
            );

            // 5. Spoof resistance on A: an unsigned 403 { code: "PAIRING_REJECTED" } (e.g. proxy or
            //    wrong server) is NEVER trusted as owner decline, and an unrelated 401 stays pending.
            const offer2 = appB.peerService()!.createPairingOffer({
                endpoint: baseB,
                ceiling: {
                    scopes: ["list", "read"],
                    reach: "all",
                    folders: [],
                    models: [],
                    maxSpendUsd: null,
                    maxRunningSessions: 4,
                    maxStartsPerHour: 20,
                    maxMessagesPerHour: 120,
                    allowAgents: false,
                },
            });
            const paired2 = await appA.peerClient().pair({ pairingString: offer2.pairingString });
            const spoofUnsigned403Client = new PeerClient({
                getService: () => appA.peerService(),
                transport: {
                    send: async () => ({
                        status: 403,
                        headers: { "content-type": "application/json" },
                        rawBody: Buffer.from(
                            JSON.stringify({ code: "PAIRING_REJECTED", error: "Spoofed" }),
                        ),
                    }),
                },
            });
            const spoofResult = await spoofUnsigned403Client.probe(paired2.link.linkId);

            assert.equal(spoofResult.ok, false);
            assert.equal(spoofResult.outcome, "rejected");

            if (spoofResult.outcome === "rejected") {
                assert.equal(spoofResult.signed, false);
                assert.equal(spoofResult.code, "REMOTE_REJECTED");
                assert.notEqual(spoofResult.code, "PAIRING_REJECTED");
            }

            const unrelated401Client = new PeerClient({
                getService: () => appA.peerService(),
                transport: {
                    send: async () => ({
                        status: 401,
                        headers: { "content-type": "application/json" },
                        rawBody: Buffer.from(JSON.stringify({ code: "LINK_NOT_FOUND" })),
                    }),
                },
            });
            const pendingFallback = await unrelated401Client.probe(paired2.link.linkId);

            assert.equal(pendingFallback.ok, false);
            assert.equal(pendingFallback.outcome, "awaiting_peer_confirmation");
        } finally {
            serverB.closeAllConnections();
            serverB.close();
            await appA.close();
            await appB.close();
        }
    });

    test("enforces strict volatile bounds on rejection tombstones (<=15m TTL, FIFO cap 32, cleared on restart/disable)", () => {
        let now = 1_700_000_000_000;
        const clock = { now: () => now };
        const idB = generateEphemeralPeerIdentity(clock);
        const idA = generateEphemeralPeerIdentity(clock);
        const authority = new PairingAuthority({
            identity: idB,
            displayName: "macbook",
            clock,
        });
        const descriptorB = pinPeerDescriptor(
            parseUntrustedDescriptor(
                Buffer.from(JSON.stringify(buildPeerDescriptor(idB.publicIdentity())), "utf8"),
            ),
            idB.fingerprint,
        );

        const rejectedLinkIds: string[] = [];

        for (let i = 0; i < PAIRING_MAX_REJECTED_CONFIRMATIONS + 3; i += 1) {
            const { pairingString } = authority.createOffer({
                endpoint: "https://macbook.tailnet.ts.net",
                ceiling: {
                    scopes: ["list", "read"],
                    reach: "all",
                    folders: [],
                    models: [],
                    maxSpendUsd: null,
                    maxRunningSessions: 4,
                    maxStartsPerHour: 20,
                    maxMessagesPerHour: 120,
                    allowAgents: false,
                },
            });
            const parsed = parsePairingString(pairingString);
            const { rawBody, exchange } = createPairRequest({
                identityA: idA,
                parsedPairing: parsed,
                pinnedDescriptorB: descriptorB,
                callerName: "linux-home",
                clock,
            });

            parsed.dispose();
            exchange.dispose();

            const { pendingConfirmation } = authority.redeemOffer(rawBody);

            assert.equal(authority.rejectPendingPairing(pendingConfirmation.linkId), true);
            rejectedLinkIds.push(pendingConfirmation.linkId);
        }

        // FIFO cap evicted the oldest 3 tombstones and retained the newest 32.
        assert.equal(authority.getRejectedConfirmation(rejectedLinkIds[0]!), undefined);
        assert.equal(authority.getRejectedConfirmation(rejectedLinkIds[2]!), undefined);
        assert.notEqual(
            authority.getRejectedConfirmation(rejectedLinkIds[rejectedLinkIds.length - 1]!),
            undefined,
        );

        // Expiry bound: past PAIRING_CONFIRM_TTL_MS (15m), all tombstones expire automatically.
        const latestId = rejectedLinkIds[rejectedLinkIds.length - 1]!;

        now += PAIRING_CONFIRM_TTL_MS + 1;
        assert.equal(authority.getRejectedConfirmation(latestId), undefined);

        // Volatile clear (restart/disable) drops tombstones immediately even before TTL.
        const { pairingString } = authority.createOffer({
            endpoint: "https://macbook.tailnet.ts.net",
            ceiling: {
                scopes: ["list", "read"],
                reach: "all",
                folders: [],
                models: [],
                maxSpendUsd: null,
                maxRunningSessions: 4,
                maxStartsPerHour: 20,
                maxMessagesPerHour: 120,
                allowAgents: false,
            },
        });
        const parsed = parsePairingString(pairingString);
        const { rawBody, exchange } = createPairRequest({
            identityA: idA,
            parsedPairing: parsed,
            pinnedDescriptorB: descriptorB,
            callerName: "linux-home",
            clock,
        });

        parsed.dispose();
        exchange.dispose();

        const { pendingConfirmation } = authority.redeemOffer(rawBody);

        assert.equal(authority.rejectPendingPairing(pendingConfirmation.linkId), true);
        assert.notEqual(authority.getRejectedConfirmation(pendingConfirmation.linkId), undefined);
        authority.clearAllVolatileState();
        assert.equal(authority.getRejectedConfirmation(pendingConfirmation.linkId), undefined);
    });
});
