// M3 slice 2b.1: real PocketApp peer lifecycle, `/peer/v1/*` raw ingress (descriptor, pair,
// signed empty probe, signed unlink), owner-only `/api/peers/*` management, credential/CSP/rate/
// chunked-size/timeout gates, and fixed-op audit hygiene on disposable loopback profiles.
import { cleanUp, openApp, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import {
    createServer,
    type IncomingMessage,
    request as httpRequest,
    type Server,
    type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { PocketApp } from "../src/server/app.ts";
import { HttpError } from "../src/server/errors.ts";
import { createHandler } from "../src/server/http.ts";
import {
    createPeerIngress,
    PEER_ADVERTISED_CAPABILITIES,
    type PeerIngressLimits,
} from "../src/server/http/peer-routes.ts";
import {
    createPairRequest,
    generateEphemeralPeerIdentity,
    MAX_PAIR_REQUEST_BYTES,
    PAIRING_STRING_PREFIX,
    parsePairingString,
    parseUntrustedDescriptor,
    PEER_CAPABILITY_SESSIONS_V1,
    peerAuditPath,
    peerLinksPath,
    PeerProtocolError,
    pinPeerDescriptor,
    signPeerRequest,
    verifyPeerResponse,
} from "../src/server/peers/index.ts";

const POSIX = process.platform !== "win32";
const openServers: Server[] = [];
const openApps: Awaited<ReturnType<typeof openApp>>[] = [];

function fakeClock(startMs = 1_700_000_000_000) {
    let current = startMs;

    return {
        now: () => current,
        advance(ms: number) {
            current += ms;
        },
    };
}

async function startTestServer(
    app: Awaited<ReturnType<typeof openApp>>,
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

/** Raw HTTP/1.1 request helper that preserves exact raw paths (no URL normalization) and supports chunked bodies. */
function rawHttp(
    port: number,
    options: {
        method: string;
        rawPath: string;
        headers?: Record<string, string>;
        body?: Buffer | string;
        chunks?: Buffer[];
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

        if (options.chunks !== undefined) {
            for (const chunk of options.chunks) {
                req.write(chunk);
            }

            req.end();
        } else if (options.body !== undefined) {
            req.end(options.body);
        } else {
            req.end();
        }
    });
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

    return { status: res.status, headers: res.headers, data };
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

describe("M3 slice 2b.1: PocketApp lifecycle, owner management, and /peer/v1/* ingress", () => {
    test("a configuration write failure leaves peer traffic disabled", async (t) => {
        const app = await openApp(scriptedModel(), join(root, "peer-config-failure"));

        openApps.push(app);

        const fail = () => {
            throw new Error("configuration write failed");
        };

        const first = t.mock.method(app.config, "save", fail);

        assert.throws(() => app.enablePeers(), /configuration write failed/);
        assert.equal(app.peerService(), undefined);
        first.mock.restore();
        app.enablePeers();
        const active = app.peerService()!;

        t.mock.method(app.config, "save", fail);
        assert.throws(() => app.disablePeers(), /configuration write failed/);
        assert.equal(active.enabled, false);
        assert.equal(app.peerService(), undefined);
    });

    test("off by default (zero disk/CSP change), owner-only gate, enable -> restart -> disable", async () => {
        const dataDir = join(root, "s2b1-lifecycle");
        const clock = fakeClock();
        const app1 = await openApp(scriptedModel(), dataDir, clock.now);

        openApps.push(app1);

        const guest = app1.config.addUser("Gale", "guest");
        const viewer = app1.config.addUser("Vic", "viewer");
        const oneSession = app1.config.addUser("Sid", "guest", ["1"]);
        const ownerToken = app1.config.ownerToken;
        const { server: s1, base: b1 } = await startTestServer(app1);

        // 1. Off by default: zero x.pocket-peers directory, all /peer/v1/* answer 404
        assert.equal(existsSync(join(dataDir, "x.pocket-peers")), false);

        const cspOff = (await fetch(`${b1}/`)).headers.get("content-security-policy");

        for (const [method, path] of [
            ["GET", "/peer/v1/descriptor"],
            ["POST", "/peer/v1/pair"],
            ["POST", "/peer/v1/probe"],
            ["POST", "/peer/v1/unlink"],
            ["GET", "/peer/v1/anything"],
        ] as const) {
            const res = await fetch(`${b1}${path}`, { method });

            assert.equal(res.status, 404, `Expected 404 for ${method} ${path} while off`);
        }

        // 2. Owner state check while off performs zero disk I/O
        const stateOff = await apiCall(b1, ownerToken, "/api/peers");

        assert.equal(stateOff.status, 200);
        assert.equal((stateOff.data as { enabled: boolean }).enabled, false);
        assert.equal(existsSync(join(dataDir, "x.pocket-peers")), false);

        // 3. Strict owner gate & CSRF check on /api/peers/*
        assert.equal((await apiCall(b1, undefined, "/api/peers")).status, 401);

        for (const nonOwner of [guest.token, viewer.token, oneSession.token]) {
            assert.equal((await apiCall(b1, nonOwner, "/api/peers")).status, 403);
            assert.equal(
                (await apiCall(b1, nonOwner, "/api/peers/enable", { method: "POST" })).status,
                403,
            );
            assert.equal(
                (
                    await apiCall(b1, nonOwner, "/api/peers/offers", {
                        method: "POST",
                        body: { endpoint: "https://b.example.com", preset: "watch" },
                    })
                ).status,
                403,
            );
            assert.equal((await apiCall(b1, nonOwner, "/api/peers/audit")).status, 403);
        }

        // Missing X-Pocket header on POST refused (CSRF)
        assert.equal(
            (await apiCall(b1, ownerToken, "/api/peers/enable", { method: "POST", csrf: false }))
                .status,
            403,
        );

        // 4. Enable persists across restart; CSP stays byte-equal (rule 49); descriptor advertises pairing only
        const enabled = await apiCall(b1, ownerToken, "/api/peers/enable", { method: "POST" });

        assert.equal(enabled.status, 200);

        const id1 = (enabled.data as { identity: { id: string; fingerprint: string } }).identity;
        const cspOn = (await fetch(`${b1}/`)).headers.get("content-security-policy");

        assert.equal(cspOn, cspOff);

        const descRes = await fetch(`${b1}/peer/v1/descriptor`);

        assert.equal(descRes.status, 200);
        assert.equal(descRes.headers.get("cache-control"), "no-store");
        assert.equal(descRes.headers.get("x-content-type-options"), "nosniff");

        const desc = (await descRes.json()) as { peerId: string; capabilities: string[] };

        const worktreeSafe = app1.peerWorktreeDestinationSafety().safe;
        const expectedCapabilities = worktreeSafe
            ? [...PEER_ADVERTISED_CAPABILITIES]
            : PEER_ADVERTISED_CAPABILITIES.filter((cap) => cap !== "peer.worktree.v1");

        assert.equal(worktreeSafe, process.platform !== "win32");
        assert.equal(desc.peerId, id1.id);
        assert.deepEqual(desc.capabilities, expectedCapabilities);
        assert.deepEqual(desc.capabilities, [...app1.peerAdvertisedCapabilities()]);
        assert.equal(desc.capabilities.includes(PEER_CAPABILITY_SESSIONS_V1), true);
        assert.equal(desc.capabilities.includes("peer.agent.read.v1"), true);
        assert.equal(desc.capabilities.includes("peer.agent.orchestrate.v1"), true);
        assert.equal(desc.capabilities.includes("peer.approve.v1"), true);
        assert.equal(desc.capabilities.includes("peer.worktree.v1"), worktreeSafe);
        assert.equal("version" in desc, false);

        // Restart PocketApp -> still enabled with same identity
        await closeServer(s1);
        await app1.close();

        const app2 = await openApp(scriptedModel(), dataDir, clock.now);

        openApps.push(app2);
        const { server: s2, base: b2 } = await startTestServer(app2);
        const stateAfterRestart = await apiCall(b2, app2.config.ownerToken, "/api/peers");

        assert.equal(stateAfterRestart.status, 200);
        assert.equal((stateAfterRestart.data as { enabled: boolean }).enabled, true);
        assert.equal((stateAfterRestart.data as { identity: { id: string } }).identity.id, id1.id);

        // Disable enforces off immediately AND survives restart
        const disabled = await apiCall(b2, app2.config.ownerToken, "/api/peers/disable", {
            method: "POST",
        });

        assert.equal(disabled.status, 200);
        assert.equal((await fetch(`${b2}/peer/v1/descriptor`)).status, 404);

        await closeServer(s2);
        await app2.close();

        const app3 = await openApp(scriptedModel(), dataDir, clock.now);

        openApps.push(app3);
        const { server: s3, base: b3 } = await startTestServer(app3);

        assert.equal((await fetch(`${b3}/peer/v1/descriptor`)).status, 404);
        await closeServer(s3);
    });

    test("end-to-end pairing pending -> confirmed, signed probe, narrowing, replay across restart, signed unlink, and signed 503 error", async () => {
        const dataDir = join(root, "s2b1-e2e");
        const clock = fakeClock();
        const appB = await openApp(scriptedModel(), dataDir, clock.now);

        openApps.push(appB);
        const ownerToken = appB.config.ownerToken;
        const { server: serverB, port: portB, base: baseB } = await startTestServer(appB);

        await apiCall(baseB, ownerToken, "/api/peers/enable", { method: "POST" });

        // Owner creates a one-time pairing offer
        const offerRes = await apiCall(baseB, ownerToken, "/api/peers/offers", {
            method: "POST",
            body: {
                endpoint: baseB,
                preset: "drive",
                overrides: { folders: ["workspace"], maxSpendUsd: 20 },
            },
        });

        assert.equal(offerRes.status, 201);
        assert.equal(offerRes.headers.get("cache-control"), "no-store");

        const { pairingString } = offerRes.data as { pairingString: string };
        const rawSecretText = (
            JSON.parse(
                Buffer.from(
                    pairingString.slice(PAIRING_STRING_PREFIX.length),
                    "base64url",
                ).toString("utf8"),
            ) as { s: string }
        ).s;

        // Disposable peer A fetches descriptor, pins fingerprint, sends POST /peer/v1/pair
        const peerA = generateEphemeralPeerIdentity(clock);
        const parsedPairing = parsePairingString(pairingString);
        const descRaw = Buffer.from(
            await (await fetch(`${baseB}/peer/v1/descriptor`)).arrayBuffer(),
        );
        const pinnedB = pinPeerDescriptor(
            parseUntrustedDescriptor(descRaw),
            parsedPairing.fingerprint,
            clock,
        );
        const { rawBody: pairReqBody, exchange } = createPairRequest({
            identityA: peerA,
            parsedPairing,
            pinnedDescriptorB: pinnedB,
            callerName: "Disposable Laptop",
            clock,
        });
        const pairHttpRes = await rawHttp(portB, {
            method: "POST",
            rawPath: "/peer/v1/pair",
            headers: { "content-type": "application/json" },
            body: Buffer.from(pairReqBody),
        });

        assert.equal(pairHttpRes.status, 200);

        const pairedA = exchange.verifyResponse(pairHttpRes.body, { clock });

        // Before owner confirmation, signed probe MUST fail (401)
        const earlyProbe = signPeerRequest({
            identity: peerA,
            targetPeerId: pairedA.peerId,
            linkId: pairedA.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/probe",
            clock,
        });
        const earlyProbeRes = await rawHttp(portB, {
            method: "POST",
            rawPath: "/peer/v1/probe",
            headers: { ...earlyProbe.headers },
        });

        assert.equal(earlyProbeRes.status, 401);

        // Wrong fingerprint on confirm -> 401; right fingerprint -> 200
        const wrongPeer = generateEphemeralPeerIdentity(clock);

        assert.equal(
            (
                await apiCall(baseB, ownerToken, `/api/peers/pending/${pairedA.linkId}/confirm`, {
                    method: "POST",
                    body: { fingerprint: wrongPeer.fingerprint },
                })
            ).status,
            401,
        );

        const confirmed = await apiCall(
            baseB,
            ownerToken,
            `/api/peers/pending/${pairedA.linkId}/confirm`,
            {
                method: "POST",
                body: { fingerprint: peerA.fingerprint },
            },
        );

        assert.equal(confirmed.status, 200);

        // Signed empty probe succeeds with a signed response verified by peer A
        const probeReq = signPeerRequest({
            identity: peerA,
            targetPeerId: pairedA.peerId,
            linkId: pairedA.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/probe",
            clock,
        });
        const probeRes = await rawHttp(portB, {
            method: "POST",
            rawPath: "/peer/v1/probe",
            headers: { ...probeReq.headers },
        });

        assert.equal(probeRes.status, 200);

        const verifiedProbeRes = verifyPeerResponse({
            expectedResponderPeerId: pairedA.peerId,
            expectedResponderPublicKey: pairedA.publicKey,
            expectedCallerPeerId: peerA.id,
            expectedLinkId: pairedA.linkId,
            expectedRequestNonce: probeReq.nonce,
            method: "POST",
            path: "/peer/v1/probe",
            status: probeRes.status,
            headers: probeRes.headers,
            rawBody: probeRes.body,
            clock,
        });

        assert.deepEqual(JSON.parse(Buffer.from(verifiedProbeRes.rawBody).toString("utf8")), {
            ok: true,
            peerId: pairedA.peerId,
        });

        // Owner narrows link; widening fails 400
        const linkBefore = (
            (await apiCall(baseB, ownerToken, "/api/peers/links")).data as {
                incoming: { linkId: string; ceiling: Record<string, unknown> }[];
            }
        ).incoming[0]!;
        const narrowed = await apiCall(
            baseB,
            ownerToken,
            `/api/peers/links/${pairedA.linkId}/narrow`,
            {
                method: "POST",
                body: { ceiling: { ...linkBefore.ceiling, reach: "own", maxSpendUsd: 5 } },
            },
        );

        assert.equal(narrowed.status, 200);
        assert.equal(
            (
                await apiCall(baseB, ownerToken, `/api/peers/links/${pairedA.linkId}/narrow`, {
                    method: "POST",
                    body: { ceiling: { ...linkBefore.ceiling, reach: "all", maxSpendUsd: 5 } },
                })
            ).status,
            400,
        );

        // Restart B: replaying probeReq fails 401 REPLAY
        await closeServer(serverB);
        await appB.close();

        const appB2 = await openApp(scriptedModel(), dataDir, clock.now);

        openApps.push(appB2);
        const { server: serverB2, port: portB2, base: baseB2 } = await startTestServer(appB2);
        const replayRes = await rawHttp(portB2, {
            method: "POST",
            rawPath: "/peer/v1/probe",
            headers: { ...probeReq.headers },
        });

        assert.equal(replayRes.status, 401);
        assert.equal(
            (JSON.parse(replayRes.body.toString("utf8")) as { code: string }).code,
            "REPLAY",
        );

        // Signed post-auth error test: make links.json insecure (0644) so verifyIncomingRequest succeeds
        // against replay.sqlite while revokeIncomingLink fails writing links.json -> signed 503!
        if (POSIX) {
            const linksFile = peerLinksPath(dataDir);
            const faultUnlinkReq = signPeerRequest({
                identity: peerA,
                targetPeerId: pairedA.peerId,
                linkId: pairedA.linkId,
                role: "person",
                method: "POST",
                path: "/peer/v1/unlink",
                clock,
            });

            chmodSync(linksFile, 0o644);

            let faultRes;

            try {
                faultRes = await rawHttp(portB2, {
                    method: "POST",
                    rawPath: "/peer/v1/unlink",
                    headers: { ...faultUnlinkReq.headers },
                });
            } finally {
                chmodSync(linksFile, 0o600);
            }

            // Even on a post-auth storage error, B signs the 503 response!
            assert.equal(faultRes.status, 503);
            verifyPeerResponse({
                expectedResponderPeerId: pairedA.peerId,
                expectedResponderPublicKey: pairedA.publicKey,
                expectedCallerPeerId: peerA.id,
                expectedLinkId: pairedA.linkId,
                expectedRequestNonce: faultUnlinkReq.nonce,
                method: "POST",
                path: "/peer/v1/unlink",
                status: faultRes.status,
                headers: faultRes.headers,
                rawBody: faultRes.body,
                clock,
            });

            // Re-enable to clear fault latch cleanly
            await apiCall(baseB2, appB2.config.ownerToken, "/api/peers/disable", {
                method: "POST",
            });
            await apiCall(baseB2, appB2.config.ownerToken, "/api/peers/enable", { method: "POST" });
        }

        // Signed POST /peer/v1/unlink succeeds with signed response and removes link
        const unlinkReq = signPeerRequest({
            identity: peerA,
            targetPeerId: pairedA.peerId,
            linkId: pairedA.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/unlink",
            clock,
        });
        const unlinkRes = await rawHttp(portB2, {
            method: "POST",
            rawPath: "/peer/v1/unlink",
            headers: { ...unlinkReq.headers },
        });

        assert.equal(unlinkRes.status, 200);
        verifyPeerResponse({
            expectedResponderPeerId: pairedA.peerId,
            expectedResponderPublicKey: pairedA.publicKey,
            expectedCallerPeerId: peerA.id,
            expectedLinkId: pairedA.linkId,
            expectedRequestNonce: unlinkReq.nonce,
            method: "POST",
            path: "/peer/v1/unlink",
            status: unlinkRes.status,
            headers: unlinkRes.headers,
            rawBody: unlinkRes.body,
            clock,
        });

        // Subsequent signed probe fails 401
        const afterUnlink = signPeerRequest({
            identity: peerA,
            targetPeerId: pairedA.peerId,
            linkId: pairedA.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/probe",
            clock,
        });
        const afterUnlinkRes = await rawHttp(portB2, {
            method: "POST",
            rawPath: "/peer/v1/probe",
            headers: { ...afterUnlink.headers },
        });

        assert.equal(afterUnlinkRes.status, 401);

        // Audit file never contains pairing string or raw pairing secret
        const rawAudit = readFileSync(peerAuditPath(dataDir), "utf8");

        assert.equal(rawAudit.includes(rawSecretText), false);
        assert.equal(rawAudit.includes(PAIRING_STRING_PREFIX), false);

        await closeServer(serverB2);
    });

    test("enforces raw targets, credential refusal, chunked size cap, rate limit ignoring X-Forwarded-For, timeout, and fixed-op audit", async () => {
        const dataDir = join(root, "s2b1-bounds");
        const clock = fakeClock();
        const app = await openApp(scriptedModel(), dataDir, clock.now);

        openApps.push(app);
        const ownerToken = app.config.ownerToken;
        const { server, port, base } = await startTestServer(app, {
            maxPerAddress: 12,
            maxGlobal: 12,
            windowMs: 60_000,
            readTimeoutMs: 120,
        });

        await apiCall(base, ownerToken, "/api/peers/enable", { method: "POST" });

        // 1. Encoded / normalized raw targets must NOT redirect to real operations
        for (const badPath of [
            "/peer/v1/%64escriptor",
            "/peer/v1/%75nlink",
            "/peer/v1/foo/../descriptor",
            "/peer/v1/descriptor/",
            "/peer/v1/untrusted-secret-segment",
        ]) {
            const res = await rawHttp(port, { method: "GET", rawPath: badPath });

            assert.equal(res.status, 404, `Expected 404 for raw path ${badPath}`);
        }

        // Unexpected query -> 400; wrong method -> 405
        assert.equal(
            (await rawHttp(port, { method: "GET", rawPath: "/peer/v1/descriptor?x=1" })).status,
            400,
        );
        const wrongMethod = await rawHttp(port, {
            method: "POST",
            rawPath: "/peer/v1/descriptor",
        });

        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers.allow, "GET");

        // 2. Cookie & Bearer rejected on every peer ingress (rule 34)
        assert.equal(
            (
                await rawHttp(port, {
                    method: "GET",
                    rawPath: "/peer/v1/descriptor",
                    headers: { cookie: `pocket_auth=${ownerToken}` },
                })
            ).status,
            401,
        );
        assert.equal(
            (
                await rawHttp(port, {
                    method: "POST",
                    rawPath: "/peer/v1/pair",
                    headers: { authorization: `Bearer ${ownerToken}` },
                })
            ).status,
            401,
        );

        // 3. Chunked oversized bodies (no Content-Length) rejected with 413 before crypto
        const chunkedTooBigPair = await rawHttp(port, {
            method: "POST",
            rawPath: "/peer/v1/pair",
            headers: { "transfer-encoding": "chunked" },
            chunks: [Buffer.alloc(10_000, 0x61), Buffer.alloc(MAX_PAIR_REQUEST_BYTES, 0x62)],
        });

        assert.equal(chunkedTooBigPair.status, 413);

        const chunkedProbeBody = await rawHttp(port, {
            method: "POST",
            rawPath: "/peer/v1/probe",
            headers: { "transfer-encoding": "chunked" },
            chunks: [Buffer.from("non-empty")],
        });

        assert.equal(chunkedProbeBody.status, 413);

        // 4. Rate limit uses socket.remoteAddress, ignores spoofed X-Forwarded-For, and does not flood audit
        const auditBeforeFlood = (
            (await apiCall(base, ownerToken, "/api/peers/audit?limit=100")).data as {
                records: { op?: string; path?: string }[];
            }
        ).records;

        // Audit records fixed op labels ONLY and never logs untrusted path segments or owner tokens
        const auditRaw = readFileSync(peerAuditPath(dataDir), "utf8");

        assert.equal(auditRaw.includes("untrusted-secret-segment"), false);
        assert.equal(auditRaw.includes(ownerToken), false);
        assert.ok(auditBeforeFlood.some((rec) => rec.op === "peer.unknown"));
        assert.ok(auditBeforeFlood.some((rec) => rec.op === "peer.descriptor"));

        // Exhaust the remaining rate-limit budget (12 total) while rotating X-Forwarded-For every request
        let got429 = false;

        for (let i = 0; i < 6; i += 1) {
            const r = await rawHttp(port, {
                method: "GET",
                rawPath: "/peer/v1/descriptor",
                headers: { "x-forwarded-for": `203.0.113.${i + 1}` },
            });

            if (r.status === 429) {
                got429 = true;
                break;
            }
        }

        assert.equal(got429, true);

        const auditAfterFlood = (
            (await apiCall(base, ownerToken, "/api/peers/audit?limit=100")).data as {
                records: unknown[];
            }
        ).records;

        // 429 rate-limited requests did not append extra disk audit entries
        assert.equal(auditAfterFlood.length, auditBeforeFlood.length);

        // 5. Read deadline aborts stalled body before crypto/audit
        clock.advance(61_000);
        const stalledStatus = await new Promise<number | "reset">((resolve) => {
            const req = httpRequest(
                {
                    host: "127.0.0.1",
                    port,
                    method: "POST",
                    path: "/peer/v1/pair",
                    headers: { "content-length": "100" },
                },
                (res) => {
                    res.resume();
                    resolve(res.statusCode ?? 0);
                },
            );

            req.on("error", () => resolve("reset"));
            req.write("partial");
            // Never call req.end() so the 120ms deadline fires!
        });

        assert.ok(stalledStatus === 408 || stalledStatus === "reset");

        await closeServer(server);
    });

    test("pre-auth body-read limits are shared across public, pair, and signed routes and release on success and error", async () => {
        type GateEntry = {
            resolve: (buf: Buffer) => void;
            reject: (err: unknown) => void;
        };

        const gates: GateEntry[] = [];
        let activeReads = 0;
        let maxActiveReads = 0;
        let readCalls = 0;
        let verifyCalls = 0;
        let descriptorCalls = 0;
        let refusalAuditCalls = 0;
        let onVerify: (() => void) | undefined;

        const fakeRequest = (
            method: string,
            remoteAddress: string,
            headers: Record<string, string> = {},
        ): IncomingMessage =>
            ({
                method,
                headers,
                socket: { remoteAddress },
            }) as unknown as IncomingMessage;

        const fakeResponse = () => {
            const out: {
                status: number;
                headers: Record<string, string>;
                body: Buffer;
                headersSent: boolean;
                destroyed: boolean;
            } = {
                status: 0,
                headers: {},
                body: Buffer.alloc(0),
                headersSent: false,
                destroyed: false,
            };

            const res = {
                get headersSent() {
                    return out.headersSent;
                },
                get destroyed() {
                    return out.destroyed;
                },
                writeHead(status: number, headers: Record<string, string>) {
                    out.status = status;
                    out.headers = { ...headers };
                    out.headersSent = true;

                    return res;
                },
                end(chunk?: Buffer | string) {
                    if (chunk !== undefined) {
                        out.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
                    }

                    return res;
                },
            } as unknown as ServerResponse;

            return { res, out };
        };

        const fakeService = {
            descriptor: () => {
                descriptorCalls += 1;

                return { ok: true };
            },
            redeemPairingOffer: () => ({
                rawResponse: Buffer.from(JSON.stringify({ ok: true }), "utf8"),
            }),
            verifyIncomingRequest: () => {
                verifyCalls += 1;
                onVerify?.();

                throw new PeerProtocolError("INVALID_SIGNATURE", 401, "Unauthorized peer request.");
            },
            recordIngressRefusal: () => {
                refusalAuditCalls += 1;
            },
        };

        const fakeApp = {
            peerService: () => fakeService,
            now: () => 1_700_000_000_000,
        } as unknown as PocketApp;

        const ingress = createPeerIngress(fakeApp, {
            maxInFlight: 3,
            maxInFlightPerAddress: 2,
            maxPerAddress: 50,
            maxGlobal: 50,
            readBody: () => {
                readCalls += 1;
                activeReads += 1;
                maxActiveReads = Math.max(maxActiveReads, activeReads);

                return new Promise<Buffer>((resolve, reject) => {
                    gates.push({
                        resolve: (buf) => {
                            activeReads -= 1;
                            resolve(buf);
                        },
                        reject: (err) => {
                            activeReads -= 1;
                            reject(err);
                        },
                    });
                });
            },
        });

        const settledAll: Promise<void>[] = [];

        try {
            // 1. Two unverified requests to signed routes from address A fill the configured
            //    per-address cap (2) — no elevated floor for signed routes.
            const signedA1 = fakeResponse();
            const signedA2 = fakeResponse();

            settledAll.push(
                ingress(fakeRequest("POST", "127.0.0.10"), signedA1.res, "/peer/v1/sessions"),
                ingress(
                    fakeRequest("GET", "127.0.0.10"),
                    signedA2.res,
                    "/peer/v1/sessions/1/entries",
                ),
            );

            assert.equal(activeReads, 2);
            assert.equal(readCalls, 2);
            assert.equal(verifyCalls, 0);

            // 3rd concurrent request from address A is rejected with 503 across EVERY route class
            // (signed, pair, and public) without entering readBody or crypto.
            for (const [method, path] of [
                ["POST", "/peer/v1/probe"],
                ["POST", "/peer/v1/pair"],
                ["GET", "/peer/v1/descriptor"],
            ] as const) {
                const blocked = fakeResponse();

                await ingress(fakeRequest(method, "127.0.0.10"), blocked.res, path);
                assert.equal(blocked.out.status, 503, `Expected 503 for ${method} ${path}`);
                assert.equal(blocked.out.headers["retry-after"], "5");
            }

            assert.equal(readCalls, 2, "rejected requests must not enter readBody");
            assert.equal(verifyCalls, 0, "rejected requests must not enter signature verification");
            assert.equal(refusalAuditCalls, 0, "503 busy rejections must not flood audit");

            // 2. One unverified request from address B uses the remaining global slot (3/3).
            const pairB1 = fakeResponse();

            settledAll.push(
                ingress(fakeRequest("POST", "127.0.0.11"), pairB1.res, "/peer/v1/pair"),
            );
            assert.equal(activeReads, 3);
            assert.equal(maxActiveReads, 3);

            // Address C is blocked by the shared global cap (3) across signed and public routes.
            for (const [method, path] of [
                ["GET", "/peer/v1/spend"],
                ["POST", "/peer/v1/sessions/1/messages"],
                ["GET", "/peer/v1/descriptor"],
            ] as const) {
                const blocked = fakeResponse();

                await ingress(fakeRequest(method, "127.0.0.12"), blocked.res, path);
                assert.equal(blocked.out.status, 503, `Expected global 503 for ${method} ${path}`);
                assert.equal(blocked.out.headers["retry-after"], "5");
            }

            assert.equal(readCalls, 3);
            assert.equal(maxActiveReads, 3);

            // 3. Releasing via error paths (413 SIZE_LIMIT, 408 timeout) and normal completion
            //    frees both per-address and global capacity cleanly.
            gates[0]!.reject(new PeerProtocolError("SIZE_LIMIT", 413, "Too big."));
            gates[1]!.reject(new HttpError(408, "Timed out."));
            gates[2]!.resolve(Buffer.alloc(0));
            await Promise.all(settledAll);
            settledAll.length = 0;

            assert.equal(signedA1.out.status, 413);
            assert.equal(signedA1.out.headers.connection, "close");
            assert.equal(signedA2.out.status, 408);
            assert.equal(pairB1.out.status, 200);
            assert.equal(activeReads, 0);

            // 4. After release, address A and address C can read again, and createPeerIngress
            //    releases its internal pre-auth slot BEFORE signature verification / post-auth
            //    handlers (such as long-poll events) execute.
            const heldA = fakeResponse();
            const afterSigned = fakeResponse();
            const probeDuringVerify = fakeResponse();
            let probeDuringVerifyPromise: Promise<void> | undefined;

            settledAll.push(
                ingress(fakeRequest("GET", "127.0.0.10"), heldA.res, "/peer/v1/sessions/1/entries"),
                ingress(fakeRequest("GET", "127.0.0.10"), afterSigned.res, "/peer/v1/events"),
            );
            assert.equal(activeReads, 2);

            onVerify = () => {
                // heldA still holds 1 slot on 127.0.0.10; afterSigned's slot must already be
                // released so a fresh request from 127.0.0.10 enters readBody (not 503).
                probeDuringVerifyPromise = ingress(
                    fakeRequest("GET", "127.0.0.10"),
                    probeDuringVerify.res,
                    "/peer/v1/descriptor",
                );
                settledAll.push(probeDuringVerifyPromise);
            };

            // Release afterSigned's body read while heldA remains in readBody.
            gates[4]!.resolve(Buffer.alloc(0));
            await settledAll[1];
            onVerify = undefined;

            assert.equal(afterSigned.out.status, 401);
            assert.equal(verifyCalls, 1);
            assert.ok(probeDuringVerifyPromise !== undefined);
            assert.equal(
                activeReads,
                2,
                "pre-auth body-read slot must be released before post-read verification/handlers",
            );

            // Release heldA and probeDuringVerify cleanly.
            gates[3]!.resolve(Buffer.alloc(0));
            gates[5]!.resolve(Buffer.alloc(0));
            await Promise.all([settledAll[0], probeDuringVerifyPromise]);
            settledAll.length = 0;

            assert.equal(heldA.out.status, 401);
            assert.equal(probeDuringVerify.out.status, 200);
            assert.equal(descriptorCalls, 1);
            assert.equal(activeReads, 0);

            // Address C can also read cleanly after global capacity was released.
            const afterPublicC = fakeResponse();
            const afterPublicCDone = ingress(
                fakeRequest("GET", "127.0.0.12"),
                afterPublicC.res,
                "/peer/v1/descriptor",
            );

            gates[6]!.resolve(Buffer.alloc(0));
            await afterPublicCDone;

            assert.equal(afterPublicC.out.status, 200);
            assert.equal(descriptorCalls, 2);
            assert.equal(activeReads, 0);
        } finally {
            for (const gate of gates) {
                gate.resolve(Buffer.alloc(0));
            }

            await Promise.allSettled(settledAll);
        }
    });
});
