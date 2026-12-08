// M3 slice 2b.2: home A's owner-operated outbound pairing, signed empty probe, endpoint review and
// updates, A-first signed best-effort unlink, bounded server-side transport (loopback pinning,
// TLS verification, no redirects/downgrade/env proxy, size & deadline caps), and generation
// revalidation against async disable/revoke/endpoint-change races.
import { cleanUp, home, root, scriptedModel, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import { PEER_ADVERTISED_CAPABILITIES } from "../src/server/http/peer-routes.ts";
import {
    ceilingFromPreset,
    createNodePeerTransport,
    generateEphemeralPeerIdentity,
    isLoopbackIp,
    MAX_DESCRIPTOR_BYTES,
    normalizePeerEndpoint,
    PAIRING_STRING_PREFIX,
    PEER_CAPABILITY_PAIR_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    peerAuditPath,
    peerLinksPath,
    PeerProtocolError,
    type OutboundProbeResult,
    type OutboundUnlinkResult,
    type OutgoingEndpointReview,
    type OutgoingLinkView,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
} from "../src/server/peers/index.ts";

const POSIX = process.platform !== "win32";
const openServers: (HttpServer | HttpsServer)[] = [];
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

async function startAppServer(app: PocketApp): Promise<{
    server: HttpServer;
    port: number;
    base: string;
}> {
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

    return { server, port, base: `http://127.0.0.1:${port}` };
}

async function closeServer(server: HttpServer | HttpsServer): Promise<void> {
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function apiCall(
    base: string,
    token: string | undefined,
    path: string,
    options: { method?: string; body?: unknown; csrf?: boolean } = {},
) {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = {};

    if (token !== undefined) {
        headers.authorization = `Bearer ${token}`;
    }

    if (options.csrf !== false && method !== "GET") {
        headers["x-pocket"] = "1";
    }

    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    let data: unknown = text;

    try {
        data = JSON.parse(text);
    } catch {
        // non-JSON
    }

    return { status: res.status, headers: res.headers, data, text };
}

function extractPairingSecret(pairingString: string): string {
    const raw = Buffer.from(
        pairingString.slice(PAIRING_STRING_PREFIX.length),
        "base64url",
    ).toString("utf8");

    return (JSON.parse(raw) as { s: string }).s;
}

/** Build a disposable self-signed TLS keypair/cert into the temp directory for loopback HTTPS tests. */
function makeSelfSignedCert(name: string, sanDns: string): { key: Buffer; cert: Buffer } {
    const keyPath = join(root, `${name}.key.pem`);
    const certPath = join(root, `${name}.cert.pem`);

    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            "1",
            "-subj",
            `/CN=${sanDns}`,
            "-addext",
            `subjectAltName=DNS:${sanDns}`,
        ],
        { stdio: "ignore" },
    );

    return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

/** In-memory transport routing A's requests directly into a target PocketApp's PeerService (for HTTPS endpoint tests). */
function createInMemoryPeerTransport(
    target: PocketApp,
    options: {
        readonly onRequest?: (req: PeerTransportRequest) => Promise<PeerTransportResponse | void>;
    } = {},
): { transport: PeerTransport; recorded: PeerTransportRequest[] } {
    const recorded: PeerTransportRequest[] = [];
    const transport: PeerTransport = {
        async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
            recorded.push(req);

            if (options.onRequest !== undefined) {
                const override = await options.onRequest(req);

                if (override !== undefined) {
                    return override;
                }
            }

            const service = target.peerService();

            if (service === undefined) {
                return {
                    status: 404,
                    headers: { "content-type": "application/json" },
                    rawBody: Buffer.from(JSON.stringify({ error: "Not found" }), "utf8"),
                };
            }

            if (req.operation === "descriptor") {
                return {
                    status: 200,
                    headers: { "content-type": "application/json" },
                    rawBody: Buffer.from(
                        JSON.stringify(service.descriptor([PEER_CAPABILITY_PAIR_V1])),
                        "utf8",
                    ),
                };
            }

            if (req.operation === "pair") {
                try {
                    const redeemed = service.redeemPairingOffer(req.rawBody, {
                        headers: req.headers,
                    });

                    return {
                        status: 200,
                        headers: { "content-type": "application/json" },
                        rawBody: redeemed.rawResponse,
                    };
                } catch (error) {
                    const status = error instanceof PeerProtocolError ? error.status : 400;
                    const code = error instanceof PeerProtocolError ? error.code : "INVALID_INPUT";

                    return {
                        status,
                        headers: { "content-type": "application/json" },
                        rawBody: Buffer.from(JSON.stringify({ error: "Rejected", code }), "utf8"),
                    };
                }
            }

            let verifiedResult: ReturnType<typeof service.verifyIncomingRequest>;

            try {
                verifiedResult = service.verifyIncomingRequest({
                    method: req.method,
                    path: req.path,
                    query: "",
                    headers: req.headers,
                    rawBody: req.rawBody,
                    maxBodyBytes: 0,
                    op: req.operation === "probe" ? "peer.probe" : "peer.unlink",
                });
            } catch (error) {
                const status = error instanceof PeerProtocolError ? error.status : 401;
                const code = error instanceof PeerProtocolError ? error.code : "INVALID_SIGNATURE";

                return {
                    status,
                    headers: { "content-type": "application/json" },
                    rawBody: Buffer.from(JSON.stringify({ error: "Unauthorized", code }), "utf8"),
                };
            }

            const { verified, link } = verifiedResult;
            const payload =
                req.operation === "probe"
                    ? { ok: true, peerId: service.publicIdentity().id }
                    : { ok: true, unlinked: service.revokeIncomingLink(link.linkId) };
            const bytes = Buffer.from(JSON.stringify(payload), "utf8");
            const signed = service.signIncomingResponse({
                callerPeerId: verified.callerPeerId,
                linkId: link.linkId,
                requestNonce: verified.nonce,
                method: req.method,
                path: req.path,
                status: 200,
                rawBody: bytes,
            });

            return {
                status: 200,
                headers: { "content-type": "application/json", ...signed.headers },
                rawBody: bytes,
            };
        },
    };

    return { transport, recorded };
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

describe("M3 slice 2b.2: two-PocketApp loopback pairing, probe, endpoint change, restart, and A-first unlink", () => {
    test("distinct owners pair -> pending probe -> B confirm -> verified probe -> restart re-probe -> endpoint update -> A-first unlink with zero secret leaks", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s2b2-e2e-a");
        const dirB = join(root, "s2b2-e2e-b");
        const wireCapture: {
            req: PeerTransportRequest;
            res: PeerTransportResponse;
        }[] = [];
        const realTransport = createNodePeerTransport();
        const recordingTransport: PeerTransport = {
            async send(req) {
                const res = await realTransport.send(req);

                wireCapture.push({ req, res });

                return res;
            },
        };

        const appA = await openTestApp(dirA, {
            now: clock.now,
            peerTransport: recordingTransport,
        });
        const appB = await openTestApp(dirB, { now: clock.now });
        const ownerA = appA.config.ownerToken;
        const ownerB = appB.config.ownerToken;

        assert.notEqual(ownerA, ownerB);

        const guestA = appA.config.addUser("Gale", "guest");
        const viewerA = appA.config.addUser("Vic", "viewer");
        const oneSessionA = appA.config.addUser("Sid", "guest", ["1"]);

        const { server: serverA, base: baseA } = await startAppServer(appA);
        const { server: serverB, base: baseB } = await startAppServer(appB);

        // CSP stays byte-equal when Peers is turned on (rule 49)
        const cspBefore = (await fetch(`${baseA}/`)).headers.get("content-security-policy");

        // Enable Peers on both A and B (distinct owners)
        assert.equal(
            (await apiCall(baseA, ownerB, "/api/peers/enable", { method: "POST" })).status,
            401,
        );
        assert.equal(
            (await apiCall(baseB, ownerA, "/api/peers/enable", { method: "POST" })).status,
            401,
        );

        const enabledA = await apiCall(baseA, ownerA, "/api/peers/enable", { method: "POST" });
        const enabledB = await apiCall(baseB, ownerB, "/api/peers/enable", { method: "POST" });

        assert.equal(enabledA.status, 200);
        assert.equal(enabledB.status, 200);
        assert.equal((await fetch(`${baseA}/`)).headers.get("content-security-policy"), cspBefore);

        const idA = (enabledA.data as { identity: { id: string; fingerprint: string } }).identity;
        const idB = (enabledB.data as { identity: { id: string; fingerprint: string } }).identity;

        assert.notEqual(idA.id, idB.id);

        // B's owner creates a one-time pairing offer
        const offerRes = await apiCall(baseB, ownerB, "/api/peers/offers", {
            method: "POST",
            body: {
                endpoint: baseB,
                preset: "drive",
                overrides: { folders: ["repo"], maxSpendUsd: 15 },
            },
        });

        assert.equal(offerRes.status, 201);

        const { pairingString } = offerRes.data as { pairingString: string };
        const rawSecret = extractPairingSecret(pairingString);

        // Guests / viewers / one-session users are denied (403) on EVERY outgoing management route
        for (const nonOwner of [guestA.token, viewerA.token, oneSessionA.token]) {
            assert.equal((await apiCall(baseA, nonOwner, "/api/peers/outgoing")).status, 403);
            assert.equal(
                (
                    await apiCall(baseA, nonOwner, "/api/peers/outgoing/pair", {
                        method: "POST",
                        body: { pairingString },
                    })
                ).status,
                403,
            );
            assert.equal(
                (
                    await apiCall(baseA, nonOwner, `/api/peers/outgoing/${"a".repeat(32)}/probe`, {
                        method: "POST",
                    })
                ).status,
                403,
            );
            assert.equal(
                (
                    await apiCall(
                        baseA,
                        nonOwner,
                        `/api/peers/outgoing/${"a".repeat(32)}/endpoint`,
                        { method: "POST", body: { endpoint: baseB } },
                    )
                ).status,
                403,
            );
            assert.equal(
                (
                    await apiCall(baseA, nonOwner, `/api/peers/outgoing/${"a".repeat(32)}/unlink`, {
                        method: "POST",
                    })
                ).status,
                403,
            );
        }

        // Unexpected fields (no free URL/header/body relay) are rejected
        assert.equal(
            (
                await apiCall(baseA, ownerA, "/api/peers/outgoing/pair", {
                    method: "POST",
                    body: { pairingString, headers: { "x-custom": "1" } },
                })
            ).status,
            400,
        );

        // A's owner pairs using the pasted pairing string
        const pairRes = await apiCall(baseA, ownerA, "/api/peers/outgoing/pair", {
            method: "POST",
            body: { pairingString },
        });

        assert.equal(pairRes.status, 201);
        assert.equal(pairRes.headers.get("cache-control"), "no-store");
        assert.equal(pairRes.headers.get("x-content-type-options"), "nosniff");
        // Never echo back the pairing string or secret
        assert.equal(pairRes.text.includes(pairingString), false);
        assert.equal(pairRes.text.includes(rawSecret), false);
        assert.equal(pairRes.text.includes(PAIRING_STRING_PREFIX), false);

        const paired = pairRes.data as {
            link: OutgoingLinkView;
            confirmation: string;
            capabilities: string[];
        };

        assert.equal(paired.confirmation, "awaiting_peer_owner");
        assert.equal(paired.link.confirmation, "awaiting_peer_owner");
        assert.equal(paired.link.endpointProbed, false);
        assert.equal(paired.link.endpointGeneration, 1);
        assert.equal(paired.link.peerId, idB.id);
        const expectedCapabilities = appB.peerWorktreeDestinationSafety().safe
            ? [...PEER_ADVERTISED_CAPABILITIES]
            : PEER_ADVERTISED_CAPABILITIES.filter((cap) => cap !== "peer.worktree.v1");

        assert.deepEqual(paired.capabilities, expectedCapabilities);
        assert.deepEqual(paired.capabilities, [...appB.peerAdvertisedCapabilities()]);
        assert.equal(paired.capabilities.includes(PEER_CAPABILITY_SESSIONS_V1), true);

        const linkId = paired.link.linkId;

        // Incoming vs outgoing links are separated on both A and B (rule 38: one-way)
        const linksA = (await apiCall(baseA, ownerA, "/api/peers/links")).data as {
            incoming: unknown[];
            outgoing: OutgoingLinkView[];
        };
        const linksB = (await apiCall(baseB, ownerB, "/api/peers/links")).data as {
            incoming: unknown[];
            outgoing: OutgoingLinkView[];
        };

        assert.equal(linksA.incoming.length, 0);
        assert.equal(linksA.outgoing.length, 1);
        assert.equal(linksB.incoming.length, 0);
        assert.equal(linksB.outgoing.length, 0);

        // Probe BEFORE B's owner confirms: distinct `awaiting_peer_confirmation` outcome, link NOT deleted
        const pendingProbeRes = await apiCall(
            baseA,
            ownerA,
            `/api/peers/outgoing/${linkId}/probe`,
            { method: "POST" },
        );

        assert.equal(pendingProbeRes.status, 200);
        const pendingProbe = pendingProbeRes.data as OutboundProbeResult;

        assert.equal(pendingProbe.ok, false);
        assert.equal(pendingProbe.outcome, "awaiting_peer_confirmation");
        assert.equal(appA.peerService()!.listOutgoingLinks().length, 1);
        assert.throws(
            () => appA.peerService()!.assertOutgoingEndpointProbed(linkId),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PROBE_REQUIRED",
        );

        // B's owner confirms pending pairing with A's fingerprint
        const confirmRes = await apiCall(baseB, ownerB, `/api/peers/pending/${linkId}/confirm`, {
            method: "POST",
            body: { fingerprint: idA.fingerprint },
        });

        assert.equal(confirmRes.status, 200);

        // Signed empty probe on A now succeeds and marks the link confirmed + endpoint probed
        clock.advance(5_000);
        const verifiedProbeRes = await apiCall(
            baseA,
            ownerA,
            `/api/peers/outgoing/${linkId}/probe`,
            { method: "POST" },
        );

        assert.equal(verifiedProbeRes.status, 200);
        const verifiedProbe = verifiedProbeRes.data as OutboundProbeResult;

        assert.equal(verifiedProbe.ok, true);
        assert.equal(verifiedProbe.outcome, "verified");

        if (verifiedProbe.outcome === "verified") {
            assert.equal(verifiedProbe.peerId, idB.id);
            assert.equal(verifiedProbe.link.confirmation, "confirmed");
            assert.equal(verifiedProbe.link.endpointProbed, true);
            assert.equal(verifiedProbe.endpointGeneration, 1);
        }

        // Content gate now passes because empty signed probe succeeded
        assert.equal(appA.peerService()!.assertOutgoingEndpointProbed(linkId).linkId, linkId);

        // Restart home server A: persisted confirmation remains, BUT empty signed probe is required again!
        await closeServer(serverA);
        await appA.close();

        const appA2 = await openTestApp(dirA, {
            now: clock.now,
            peerTransport: recordingTransport,
        });
        const { server: serverA2, base: baseA2 } = await startAppServer(appA2);
        const ownerA2 = appA2.config.ownerToken;
        const afterRestartGet = await apiCall(baseA2, ownerA2, `/api/peers/outgoing/${linkId}`);

        assert.equal(afterRestartGet.status, 200);
        const afterRestartLink = (afterRestartGet.data as { link: OutgoingLinkView }).link;

        assert.equal(afterRestartLink.confirmation, "confirmed");
        assert.equal(afterRestartLink.endpointProbed, false);
        assert.throws(
            () => appA2.peerService()!.assertOutgoingEndpointProbed(linkId),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PROBE_REQUIRED",
        );

        // Re-probe after restart restores probed state
        clock.advance(1_000);
        const postRestartProbe = (
            await apiCall(baseA2, ownerA2, `/api/peers/outgoing/${linkId}/probe`, {
                method: "POST",
            })
        ).data as OutboundProbeResult;

        assert.equal(postRestartProbe.ok, true);
        assert.equal(postRestartProbe.outcome, "verified");

        // Review tunnel endpoint without opt-in -> surfaces warning without mutating link or probe state
        const reviewRes = await apiCall(
            baseA2,
            ownerA2,
            `/api/peers/outgoing/${linkId}/endpoint/review`,
            {
                method: "POST",
                body: { endpoint: "https://example-demo.trycloudflare.com" },
            },
        );

        assert.equal(reviewRes.status, 200);
        const review = (reviewRes.data as { review: OutgoingEndpointReview }).review;

        assert.equal(review.allowed, false);
        assert.equal(review.requiresTunnelOptIn, true);
        assert.equal(review.tlsTerminatingTunnel, "Cloudflare quick tunnel");
        assert.ok(review.tunnelWarning?.includes("third party"));
        assert.equal(appA2.peerService()!.isOutgoingEndpointProbed(linkId), true);

        // Changing endpoint increments generation and requires a new empty signed probe
        const updatedEndpointRes = await apiCall(
            baseA2,
            ownerA2,
            `/api/peers/outgoing/${linkId}/endpoint`,
            {
                method: "POST",
                body: { endpoint: baseB },
            },
        );

        assert.equal(updatedEndpointRes.status, 200);
        const updatedBody = updatedEndpointRes.data as {
            link: OutgoingLinkView;
            requiresProbe: boolean;
        };

        assert.equal(updatedBody.requiresProbe, true);
        assert.equal(updatedBody.link.endpointGeneration, 2);
        assert.equal(updatedBody.link.endpointProbed, false);
        assert.throws(
            () => appA2.peerService()!.assertOutgoingEndpointProbed(linkId),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PROBE_REQUIRED",
        );

        // Probe generation 2 -> verified
        const probeGen2 = (
            await apiCall(baseA2, ownerA2, `/api/peers/outgoing/${linkId}/probe`, {
                method: "POST",
            })
        ).data as OutboundProbeResult;

        assert.equal(probeGen2.ok, true);
        assert.equal(probeGen2.endpointGeneration, 2);

        // Unlink A-first signed best-effort -> removes both A and B cleanly
        const unlinkRes = await apiCall(baseA2, ownerA2, `/api/peers/outgoing/${linkId}/unlink`, {
            method: "POST",
        });

        assert.equal(unlinkRes.status, 200);
        const unlinkData = unlinkRes.data as OutboundUnlinkResult;

        assert.equal(unlinkData.localRemoved, true);
        assert.deepEqual(unlinkData.remoteUnlink, { status: "confirmed", unlinked: true });

        assert.equal(appA2.peerService()!.listOutgoingLinks().length, 0);
        assert.equal(appB.peerService()!.listIncomingLinks().length, 0);

        // No secrets, owner tokens, guest tokens, or pairing strings on wire, disk, or audit!
        const allWireText = wireCapture
            .map(({ req, res }) =>
                [
                    req.endpoint.url,
                    req.path,
                    JSON.stringify(req.headers),
                    Buffer.from(req.rawBody).toString("utf8"),
                    JSON.stringify(res.headers),
                    Buffer.from(res.rawBody).toString("utf8"),
                ].join("\n"),
            )
            .join("\n");
        const diskArtifacts = [
            allWireText,
            readFileSync(peerLinksPath(dirA), "utf8"),
            readFileSync(peerLinksPath(dirB), "utf8"),
            readFileSync(peerAuditPath(dirA), "utf8"),
            readFileSync(peerAuditPath(dirB), "utf8"),
        ].join("\n");

        for (const forbidden of [
            ownerA,
            ownerB,
            guestA.token,
            viewerA.token,
            oneSessionA.token,
            pairingString,
            rawSecret,
            PAIRING_STRING_PREFIX,
        ]) {
            assert.equal(
                diskArtifacts.includes(forbidden),
                false,
                `Secret or credential leaked to wire/disk/audit: ${forbidden.slice(0, 12)}`,
            );
        }

        // Audit records on A use fixed ops
        const auditA = appA2.readPeerAudit(100);

        assert.ok(auditA.some((r) => r.event === "link.outgoing_added"));
        assert.ok(auditA.some((r) => r.event === "request.verified" && r.op === "peer.probe"));
        assert.ok(auditA.some((r) => r.event === "link.endpoint_updated"));
        assert.ok(auditA.some((r) => r.event === "link.revoked" && r.direction === "outgoing"));
        assert.ok(auditA.some((r) => r.event === "request.verified" && r.op === "peer.unlink"));

        await closeServer(serverA2);
        await closeServer(serverB);
    });
});

describe("M3 slice 2b.2: pin-before-proof, unverified/HTML responses, downgrade/tunnel consent, and honest unlink errors", () => {
    test("wrong fingerprint pin sends ZERO proof; rejects unsigned, HTML, or tampered responses; honest unlink errors", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s2b2-pin-a");
        const dirB = join(root, "s2b2-pin-b");
        const appB = await openTestApp(dirB, { now: clock.now });

        appB.enablePeers();
        const imposter = generateEphemeralPeerIdentity(clock);
        let overrideHandler:
            ((req: PeerTransportRequest) => Promise<PeerTransportResponse | void>) | undefined;
        const { transport, recorded } = createInMemoryPeerTransport(appB, {
            onRequest: async (req) => (overrideHandler ? overrideHandler(req) : undefined),
        });
        const appA = await openTestApp(dirA, { now: clock.now, peerTransport: transport });

        appA.enablePeers();

        const offer = appB.peerService()!.createPairingOffer({
            endpoint: "https://peer-b.tailnet.ts.net",
            ceiling: ceilingFromPreset("watch"),
        });
        const rawSecret = extractPairingSecret(offer.pairingString);

        // 1. Descriptor returns a different server's key -> pin fails BEFORE POST /peer/v1/pair is ever sent
        overrideHandler = async (req) => {
            if (req.operation === "descriptor") {
                return {
                    status: 200,
                    headers: { "content-type": "application/json" },
                    rawBody: Buffer.from(
                        JSON.stringify({
                            protocolVersion: 1,
                            peerId: imposter.id,
                            publicKey: imposter.publicKey,
                            capabilities: [PEER_CAPABILITY_PAIR_V1],
                        }),
                        "utf8",
                    ),
                };
            }

            return undefined;
        };

        await assert.rejects(
            () => appA.peerClient().pair({ pairingString: offer.pairingString }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "FINGERPRINT_MISMATCH" &&
                err.status === 401,
        );
        // Only descriptor was called; ZERO pair proof sent!
        assert.deepEqual(
            recorded.map((r) => r.operation),
            ["descriptor"],
        );
        assert.equal(appA.peerService()!.listOutgoingLinks().length, 0);

        // 2. Descriptor returns HTML active content -> rejected with zero pair proof sent
        recorded.length = 0;

        overrideHandler = async (req) => {
            if (req.operation === "descriptor") {
                return {
                    status: 200,
                    headers: { "content-type": "text/html" },
                    rawBody: Buffer.from("<html><script>alert(1)</script></html>", "utf8"),
                };
            }

            return undefined;
        };

        await assert.rejects(
            () => appA.peerClient().pair({ pairingString: offer.pairingString }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.deepEqual(
            recorded.map((r) => r.operation),
            ["descriptor"],
        );

        // 3. Real pairing succeeds against HTTPS endpoint; B confirms
        overrideHandler = undefined;
        const paired = await appA.peerClient().pair({ pairingString: offer.pairingString });
        const linkId = paired.link.linkId;

        appB.peerService()!.confirmPendingPairing(
            linkId,
            appA.peerService()!.publicIdentity().fingerprint,
        );

        // 4. Unsigned 200 probe response -> rejected as unverified_response (never advances lastUsedAt or probed)
        const beforeLastUsed = appA.peerService()!.getOutgoingLink(linkId)!.lastUsedAt;

        clock.advance(10_000);

        overrideHandler = async (req) => {
            if (req.operation === "probe") {
                return {
                    status: 200,
                    headers: { "content-type": "application/json" },
                    rawBody: Buffer.from(
                        JSON.stringify({
                            ok: true,
                            peerId: appB.peerService()!.publicIdentity().id,
                        }),
                        "utf8",
                    ),
                };
            }

            return undefined;
        };

        const unsignedProbe = await appA.peerClient().probe(linkId);

        assert.equal(unsignedProbe.ok, false);
        assert.equal(unsignedProbe.outcome, "unverified_response");
        assert.equal(appA.peerService()!.isOutgoingEndpointProbed(linkId), false);
        assert.equal(appA.peerService()!.getOutgoingLink(linkId)!.lastUsedAt, beforeLastUsed);

        // 5. Validly signed 200 probe containing HTML -> rejected as unverified_response
        overrideHandler = async (req) => {
            if (req.operation === "probe") {
                const html = Buffer.from("<html><script>alert(1)</script></html>", "utf8");
                const signed = appB.peerService()!.signIncomingResponse({
                    callerPeerId: appA.peerService()!.publicIdentity().id,
                    linkId,
                    requestNonce: req.headers["x-peer-nonce"]!,
                    method: "POST",
                    path: "/peer/v1/probe",
                    status: 200,
                    rawBody: html,
                });

                return {
                    status: 200,
                    headers: { "content-type": "text/html", ...signed.headers },
                    rawBody: html,
                };
            }

            return undefined;
        };

        const htmlProbe = await appA.peerClient().probe(linkId);

        assert.equal(htmlProbe.ok, false);
        assert.equal(htmlProbe.outcome, "unverified_response");
        assert.equal(appA.peerService()!.isOutgoingEndpointProbed(linkId), false);

        // 6. Validly signed 200 probe with wrong peerId in JSON body -> rejected
        overrideHandler = async (req) => {
            if (req.operation === "probe") {
                const body = Buffer.from(JSON.stringify({ ok: true, peerId: imposter.id }), "utf8");
                const signed = appB.peerService()!.signIncomingResponse({
                    callerPeerId: appA.peerService()!.publicIdentity().id,
                    linkId,
                    requestNonce: req.headers["x-peer-nonce"]!,
                    method: "POST",
                    path: "/peer/v1/probe",
                    status: 200,
                    rawBody: body,
                });

                return {
                    status: 200,
                    headers: { "content-type": "application/json", ...signed.headers },
                    rawBody: body,
                };
            }

            return undefined;
        };

        const wrongPeerBodyProbe = await appA.peerClient().probe(linkId);

        assert.equal(wrongPeerBodyProbe.ok, false);
        assert.equal(wrongPeerBodyProbe.outcome, "unverified_response");

        // 7. Real probe succeeds, then HTTPS -> HTTP downgrade and unopted tunnel are refused
        overrideHandler = undefined;
        const okProbe = await appA.peerClient().probe(linkId);

        assert.equal(okProbe.ok, true);
        assert.equal(okProbe.outcome, "verified");

        const downgradeReview = appA
            .peerService()!
            .reviewOutgoingEndpoint(linkId, "http://127.0.0.1:8080");

        assert.equal(downgradeReview.allowed, false);
        assert.equal(downgradeReview.downgrade, true);
        assert.equal(downgradeReview.errorCode, "DOWNGRADE_FORBIDDEN");
        assert.throws(
            () => appA.peerService()!.updateOutgoingEndpoint(linkId, "http://127.0.0.1:8080"),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "DOWNGRADE_FORBIDDEN",
        );

        assert.throws(
            () =>
                appA
                    .peerService()!
                    .updateOutgoingEndpoint(linkId, "https://test-hop.trycloudflare.com"),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "TLS_TUNNEL_OPT_IN_REQUIRED",
        );

        // Explicit tunnel opt-in succeeds; moving back to direct HTTPS clears tunnel consent
        const tunnelLink = appA
            .peerService()!
            .updateOutgoingEndpoint(linkId, "https://test-hop.trycloudflare.com", {
                allowTlsTerminatingTunnel: true,
            });

        assert.equal(tunnelLink.allowTlsTerminatingTunnel, true);
        assert.equal(tunnelLink.endpointGeneration, 2);

        const directLink = appA
            .peerService()!
            .updateOutgoingEndpoint(linkId, "https://peer-b-new.tailnet.ts.net");

        assert.equal(directLink.allowTlsTerminatingTunnel, false);
        assert.equal(directLink.endpointGeneration, 3);

        // 8. After B revokes a confirmed link, A's probe reports `rejected` (distinct from awaiting_peer_confirmation)
        appB.peerService()!.revokeIncomingLink(linkId);
        const revokedProbe = await appA.peerClient().probe(linkId);

        assert.equal(revokedProbe.ok, false);
        assert.equal(revokedProbe.outcome, "rejected");

        // 9. Honest distinct unlink errors:
        //    (a) unknown link -> LINK_NOT_FOUND
        await assert.rejects(
            () => appA.peerClient().unlink("f".repeat(32)),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "LINK_NOT_FOUND",
        );

        //    (b) local storage write failure -> STORAGE_DAMAGED, link NOT falsely claimed removed
        if (POSIX) {
            const linksFile = peerLinksPath(dirA);

            chmodSync(linksFile, 0o644);

            try {
                await assert.rejects(
                    () => appA.peerClient().unlink(linkId),
                    (err: unknown) =>
                        err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
                );
            } finally {
                chmodSync(linksFile, 0o600);
            }

            // Recover via disable + enable; link is still intact on disk
            appA.disablePeers();
            appA.enablePeers();
            assert.ok(appA.peerService()!.getOutgoingLink(linkId));
        }

        //    (c) local removal succeeds, remote unreachable -> localRemoved: true + remoteUnlink: unconfirmed
        overrideHandler = async () => {
            throw new PeerProtocolError("TRANSPORT_TIMEOUT", 504, "Simulated timeout.");
        };

        const unconfirmedUnlink = await appA.peerClient().unlink(linkId);

        assert.equal(unconfirmedUnlink.localRemoved, true);
        assert.equal(unconfirmedUnlink.remoteUnlink.status, "unconfirmed");

        if (unconfirmedUnlink.remoteUnlink.status === "unconfirmed") {
            assert.equal(unconfirmedUnlink.remoteUnlink.reason, "unreachable");
            assert.equal(unconfirmedUnlink.remoteUnlink.code, "TRANSPORT_TIMEOUT");
        }

        assert.equal(appA.peerService()!.listOutgoingLinks().length, 0);

        // Audit on A never leaked the pairing secret
        const rawAuditA = readFileSync(peerAuditPath(dirA), "utf8");

        assert.equal(rawAuditA.includes(rawSecret), false);
        assert.equal(rawAuditA.includes(PAIRING_STRING_PREFIX), false);
    });
});

describe("M3 slice 2b.2: bounded Node transport (loopback pinning, single DNS, TLS verification, no redirects/proxy, size & deadlines)", () => {
    test("isLoopbackIp accepts only real 127.0.0.0/8 and ::1", () => {
        assert.equal(isLoopbackIp("127.0.0.1"), true);
        assert.equal(isLoopbackIp("127.255.0.42"), true);
        assert.equal(isLoopbackIp("::1"), true);
        assert.equal(isLoopbackIp("[::1]"), true);
        assert.equal(isLoopbackIp("0:0:0:0:0:0:0:1"), true);

        for (const nonLoopback of [
            "::ffff:127.0.0.1",
            "0.0.0.0",
            "::",
            "10.0.0.1",
            "100.64.0.1",
            "192.168.1.5",
            "203.0.113.10",
            "localhost",
        ]) {
            assert.equal(isLoopbackIp(nonLoopback), false, `Expected non-loopback: ${nonLoopback}`);
        }
    });

    test("enforces single DNS lookup + real loopback on http, ignores env proxy, refuses redirects, credentials, oversized bodies, and timeouts", async () => {
        let targetHits = 0;
        let redirectTargetHits = 0;
        let proxyTrapHits = 0;

        const targetServer = createHttpServer((req, res) => {
            targetHits += 1;

            if (req.url === "/peer/v1/descriptor") {
                const mode = req.headers["x-test-mode"];

                if (mode === "redirect") {
                    res.writeHead(302, {
                        location: `http://127.0.0.1:${redirectPort}/peer/v1/descriptor`,
                    });
                    res.end();

                    return;
                }

                if (mode === "set-cookie") {
                    res.writeHead(200, {
                        "content-type": "application/json",
                        "set-cookie": "pocket_auth=evil",
                    });
                    res.end("{}");

                    return;
                }

                if (mode === "oversize-cl") {
                    const big = Buffer.alloc(MAX_DESCRIPTOR_BYTES + 10, 0x61);

                    res.writeHead(200, {
                        "content-type": "application/json",
                        "content-length": String(big.length),
                    });
                    res.end(big);

                    return;
                }

                if (mode === "oversize-chunked") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.write(Buffer.alloc(MAX_DESCRIPTOR_BYTES, 0x61));
                    res.write(Buffer.alloc(512, 0x62));
                    res.end();

                    return;
                }

                if (mode === "stall-headers") {
                    // Intentionally never write headers
                    return;
                }

                if (mode === "stall-body") {
                    res.writeHead(200, {
                        "content-type": "application/json",
                        "content-length": "50",
                    });
                    res.write('{"partial":');

                    return;
                }

                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));

                return;
            }

            res.writeHead(404);
            res.end();
        });
        const redirectServer = createHttpServer((_req, res) => {
            redirectTargetHits += 1;
            res.writeHead(200);
            res.end("{}");
        });
        const proxyTrapServer = createHttpServer((_req, res) => {
            proxyTrapHits += 1;
            res.writeHead(200);
            res.end("{}");
        });

        openServers.push(targetServer, redirectServer, proxyTrapServer);
        await Promise.all([
            new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r)),
            new Promise<void>((r) => redirectServer.listen(0, "127.0.0.1", r)),
            new Promise<void>((r) => proxyTrapServer.listen(0, "127.0.0.1", r)),
        ]);

        const targetPort = (targetServer.address() as { port: number }).port;
        const redirectPort = (redirectServer.address() as { port: number }).port;
        const proxyTrapPort = (proxyTrapServer.address() as { port: number }).port;

        // 1. Single DNS lookup for `http://localhost:<port>` -> called ONCE, no double DNS
        let dnsCalls = 0;
        const pinnedTransport = createNodePeerTransport({
            dnsLookup: async () => {
                dnsCalls += 1;

                return [{ address: "127.0.0.1", family: 4 }];
            },
        });
        const localhostEndpoint = normalizePeerEndpoint(`http://localhost:${targetPort}`);
        const okRes = await pinnedTransport.send({
            operation: "descriptor",
            endpoint: localhostEndpoint,
            method: "GET",
            path: "/peer/v1/descriptor",
            headers: {},
            rawBody: new Uint8Array(0),
            maxResponseBytes: MAX_DESCRIPTOR_BYTES,
            timeoutMs: 2_000,
        });

        assert.equal(okRes.status, 200);
        assert.equal(dnsCalls, 1);

        // 2. Poisoned `localhost` resolving to non-loopback -> refused BEFORE opening socket (0 hits!)
        const hitsBeforePoison = targetHits;
        const poisonedTransport = createNodePeerTransport({
            dnsLookup: async () => [
                { address: "127.0.0.1", family: 4 },
                { address: "203.0.113.5", family: 4 },
            ],
        });

        await assert.rejects(
            () =>
                poisonedTransport.send({
                    operation: "descriptor",
                    endpoint: localhostEndpoint,
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                    timeoutMs: 2_000,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "HTTP_FORBIDDEN",
        );
        assert.equal(targetHits, hitsBeforePoison);

        // 3. Ignores HTTP_PROXY / NODE_USE_ENV_PROXY completely
        const prevHttpProxy = process.env.HTTP_PROXY;
        const prevUseEnvProxy = process.env.NODE_USE_ENV_PROXY;

        process.env.HTTP_PROXY = `http://127.0.0.1:${proxyTrapPort}`;
        process.env.NODE_USE_ENV_PROXY = "1";

        try {
            const directTransport = createNodePeerTransport();
            const directRes = await directTransport.send({
                operation: "descriptor",
                endpoint: normalizePeerEndpoint(`http://127.0.0.1:${targetPort}`),
                method: "GET",
                path: "/peer/v1/descriptor",
                headers: {},
                rawBody: new Uint8Array(0),
                maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                timeoutMs: 2_000,
            });

            assert.equal(directRes.status, 200);
            assert.equal(proxyTrapHits, 0);
        } finally {
            if (prevHttpProxy === undefined) {
                delete process.env.HTTP_PROXY;
            } else {
                process.env.HTTP_PROXY = prevHttpProxy;
            }

            if (prevUseEnvProxy === undefined) {
                delete process.env.NODE_USE_ENV_PROXY;
            } else {
                process.env.NODE_USE_ENV_PROXY = prevUseEnvProxy;
            }
        }

        const transport = createNodePeerTransport();
        const ipEndpoint = normalizePeerEndpoint(`http://127.0.0.1:${targetPort}`);

        // 4. Redirects (302) forbidden; redirect target receives ZERO hits
        await assert.rejects(
            () =>
                transport.send({
                    operation: "descriptor",
                    endpoint: ipEndpoint,
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: { "x-test-mode": "redirect" },
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                    timeoutMs: 2_000,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "REDIRECT_FORBIDDEN",
        );
        assert.equal(redirectTargetHits, 0);

        // 5. Credential headers rejected both outbound and inbound
        await assert.rejects(
            () =>
                transport.send({
                    operation: "descriptor",
                    endpoint: ipEndpoint,
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: { cookie: "pocket_auth=secret" },
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                    timeoutMs: 2_000,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "CREDENTIALS_FORBIDDEN",
        );
        await assert.rejects(
            () =>
                transport.send({
                    operation: "descriptor",
                    endpoint: ipEndpoint,
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: { "x-test-mode": "set-cookie" },
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                    timeoutMs: 2_000,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "CREDENTIALS_FORBIDDEN",
        );

        // 6. Oversized responses (both Content-Length and chunked) rejected with SIZE_LIMIT
        for (const mode of ["oversize-cl", "oversize-chunked"] as const) {
            await assert.rejects(
                () =>
                    transport.send({
                        operation: "descriptor",
                        endpoint: ipEndpoint,
                        method: "GET",
                        path: "/peer/v1/descriptor",
                        headers: { "x-test-mode": mode },
                        rawBody: new Uint8Array(0),
                        maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                        timeoutMs: 2_000,
                    }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "SIZE_LIMIT",
            );
        }

        // 7. Strict deadlines across DNS, stalled headers, and stalled body
        const slowDnsTransport = createNodePeerTransport({
            dnsLookup: () => new Promise(() => {}),
        });

        await assert.rejects(
            () =>
                slowDnsTransport.send({
                    operation: "descriptor",
                    endpoint: localhostEndpoint,
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                    timeoutMs: 80,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "TRANSPORT_TIMEOUT",
        );

        for (const mode of ["stall-headers", "stall-body"] as const) {
            await assert.rejects(
                () =>
                    transport.send({
                        operation: "descriptor",
                        endpoint: ipEndpoint,
                        method: "GET",
                        path: "/peer/v1/descriptor",
                        headers: { "x-test-mode": mode },
                        rawBody: new Uint8Array(0),
                        maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                        timeoutMs: 100,
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "TRANSPORT_TIMEOUT",
            );
        }

        await Promise.all([
            closeServer(targetServer),
            closeServer(redirectServer),
            closeServer(proxyTrapServer),
        ]);
    });

    test("HTTPS retains TLS certificate and hostname verification while using single DNS lookup", async () => {
        const localhostCert = makeSelfSignedCert("peer-localhost", "localhost");
        const wrongHostCert = makeSelfSignedCert("peer-wronghost", "other.example.test");

        const tlsServerOk = createHttpsServer(localhostCert, (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        });
        const tlsServerWrongHost = createHttpsServer(wrongHostCert, (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        });

        openServers.push(tlsServerOk, tlsServerWrongHost);
        await Promise.all([
            new Promise<void>((r) => tlsServerOk.listen(0, "127.0.0.1", r)),
            new Promise<void>((r) => tlsServerWrongHost.listen(0, "127.0.0.1", r)),
        ]);

        const okPort = (tlsServerOk.address() as { port: number }).port;
        const wrongHostPort = (tlsServerWrongHost.address() as { port: number }).port;
        let dnsCalls = 0;

        const loopbackDns = async () => {
            dnsCalls += 1;

            return [{ address: "127.0.0.1", family: 4 as const }];
        };

        // 1. Default transport (system CA) rejects self-signed cert
        const defaultHttps = createNodePeerTransport({ dnsLookup: loopbackDns });

        await assert.rejects(
            () =>
                defaultHttps.send({
                    operation: "descriptor",
                    endpoint: normalizePeerEndpoint(`https://localhost:${okPort}`),
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                    timeoutMs: 2_000,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "TRANSPORT_ERROR",
        );

        // 2. Trusted CA with mismatched hostname (other.example.test vs localhost) -> rejected!
        const wrongHostHttps = createNodePeerTransport({
            dnsLookup: loopbackDns,
            ca: wrongHostCert.cert,
        });

        await assert.rejects(
            () =>
                wrongHostHttps.send({
                    operation: "descriptor",
                    endpoint: normalizePeerEndpoint(`https://localhost:${wrongHostPort}`),
                    method: "GET",
                    path: "/peer/v1/descriptor",
                    headers: {},
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                    timeoutMs: 2_000,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "TRANSPORT_ERROR",
        );

        // 3. Trusted CA with matching SAN DNS:localhost -> succeeds with exactly 1 DNS lookup
        dnsCalls = 0;
        const trustedHttps = createNodePeerTransport({
            dnsLookup: loopbackDns,
            ca: localhostCert.cert,
        });
        const tlsRes = await trustedHttps.send({
            operation: "descriptor",
            endpoint: normalizePeerEndpoint(`https://localhost:${okPort}`),
            method: "GET",
            path: "/peer/v1/descriptor",
            headers: {},
            rawBody: new Uint8Array(0),
            maxResponseBytes: MAX_DESCRIPTOR_BYTES,
            timeoutMs: 2_000,
        });

        assert.equal(tlsRes.status, 200);
        assert.equal(dnsCalls, 1);

        await Promise.all([closeServer(tlsServerOk), closeServer(tlsServerWrongHost)]);
    });
});

describe("M3 slice 2b.2: generation revalidation prevents pending requests from reactivating old trust", () => {
    test("disable/re-enable while pair is pending aborts work and refuses to save the link", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s2b2-race-pair-a");
        const dirB = join(root, "s2b2-race-pair-b");
        const appB = await openTestApp(dirB, { now: clock.now });

        appB.enablePeers();

        let releasePair!: () => void;
        let pairStarted!: () => void;
        const pairStartedPromise = new Promise<void>((r) => {
            pairStarted = r;
        });
        let observedPairSignal: AbortSignal | undefined;

        const base = createInMemoryPeerTransport(appB);
        const racingTransport: PeerTransport = {
            async send(req) {
                if (req.operation === "pair") {
                    observedPairSignal = req.signal;
                    // Run real B redemption first, then pause while A disables + re-enables!
                    const realReply = await base.transport.send(req);

                    pairStarted();
                    await new Promise<void>((r) => {
                        releasePair = r;
                    });

                    return realReply;
                }

                return base.transport.send(req);
            },
        };

        const appA = await openTestApp(dirA, { now: clock.now, peerTransport: racingTransport });

        appA.enablePeers();

        const offer = appB.peerService()!.createPairingOffer({
            endpoint: "https://peer-b.tailnet.ts.net",
            ceiling: ceilingFromPreset("watch"),
        });
        const pairPromise = appA.peerClient().pair({ pairingString: offer.pairingString });

        await pairStartedPromise;
        // Disable AND re-enable Peers on A while pair response is pending
        appA.disablePeers();
        assert.equal(observedPairSignal?.aborted, true);
        appA.enablePeers();
        releasePair();

        await assert.rejects(
            () => pairPromise,
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "GENERATION_MISMATCH",
        );
        // Stale pending pair NEVER wrote a link to A
        assert.equal(appA.peerService()!.listOutgoingLinks().length, 0);
    });

    test("endpoint change, disable/re-enable, or unlink while probe is pending cannot mark old trust as probed", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s2b2-race-probe-a");
        const dirB = join(root, "s2b2-race-probe-b");
        const appB = await openTestApp(dirB, { now: clock.now });

        appB.enablePeers();

        let holdNextProbe = false;
        let releaseProbe!: () => void;
        let probeStarted!: () => void;
        let probeStartedPromise = new Promise<void>((r) => {
            probeStarted = r;
        });
        let observedProbeSignal: AbortSignal | undefined;

        const base = createInMemoryPeerTransport(appB);
        const racingTransport: PeerTransport = {
            async send(req) {
                if (req.operation === "probe" && holdNextProbe) {
                    holdNextProbe = false;
                    observedProbeSignal = req.signal;
                    const realReply = await base.transport.send(req);

                    probeStarted();
                    await new Promise<void>((r) => {
                        releaseProbe = r;
                    });

                    return realReply;
                }

                return base.transport.send(req);
            },
        };

        const appA = await openTestApp(dirA, { now: clock.now, peerTransport: racingTransport });

        appA.enablePeers();

        const offer = appB.peerService()!.createPairingOffer({
            endpoint: "https://peer-b-1.tailnet.ts.net",
            ceiling: ceilingFromPreset("watch"),
        });
        const paired = await appA.peerClient().pair({ pairingString: offer.pairingString });
        const linkId = paired.link.linkId;

        appB.peerService()!.confirmPendingPairing(
            linkId,
            appA.peerService()!.publicIdentity().fingerprint,
        );

        // 1. Endpoint change while probe is pending -> aborts signal, rejects GENERATION_MISMATCH, new endpoint stays unprobed
        const lastUsedBefore = appA.peerService()!.getOutgoingLink(linkId)!.lastUsedAt;

        clock.advance(5_000);
        holdNextProbe = true;
        const probe1 = appA.peerClient().probe(linkId);

        await probeStartedPromise;
        appA.peerService()!.updateOutgoingEndpoint(linkId, "https://peer-b-2.tailnet.ts.net");
        assert.equal(observedProbeSignal?.aborted, true);
        releaseProbe();

        await assert.rejects(
            () => probe1,
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "GENERATION_MISMATCH",
        );
        assert.equal(appA.peerService()!.isOutgoingEndpointProbed(linkId), false);
        assert.equal(appA.peerService()!.getOutgoingLink(linkId)!.endpointGeneration, 2);
        assert.equal(appA.peerService()!.getOutgoingLink(linkId)!.lastUsedAt, lastUsedBefore);

        // 2. Disable + re-enable while probe is pending -> cannot mark probed or advance lastUsedAt
        probeStartedPromise = new Promise<void>((r) => {
            probeStarted = r;
        });
        holdNextProbe = true;
        clock.advance(5_000);
        const probe2 = appA.peerClient().probe(linkId);

        await probeStartedPromise;
        appA.disablePeers();
        assert.equal(observedProbeSignal?.aborted, true);
        appA.enablePeers();
        releaseProbe();

        await assert.rejects(
            () => probe2,
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "GENERATION_MISMATCH",
        );
        assert.equal(appA.peerService()!.isOutgoingEndpointProbed(linkId), false);
        assert.equal(appA.peerService()!.getOutgoingLink(linkId)!.lastUsedAt, lastUsedBefore);

        // 3. Revoke/unlink while probe is pending -> cannot resurrect deleted link
        probeStartedPromise = new Promise<void>((r) => {
            probeStarted = r;
        });
        holdNextProbe = true;
        clock.advance(5_000);
        const probe3 = appA.peerClient().probe(linkId);

        await probeStartedPromise;
        assert.equal(appA.peerService()!.revokeOutgoingLink(linkId), true);
        assert.equal(observedProbeSignal?.aborted, true);
        releaseProbe();

        await assert.rejects(
            () => probe3,
            (err: unknown) => err instanceof PeerProtocolError && err.code === "LINK_NOT_FOUND",
        );
        assert.equal(appA.peerService()!.listOutgoingLinks().length, 0);
    });
});
