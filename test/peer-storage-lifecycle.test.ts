// M3 slice 2a: production peer storage and lifecycle foundation — explicit enable/disable/dispose,
// volatile pairing admission vs confirmed link persistence, one-way link schema, monotone narrowing,
// 30-day idle expiry, per-link work cancellation, crash-safe durable SQLite replay store across
// restarts/rollbacks, fail-closed damaged/missing storage, and redacted rotating audit logs.
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { HiddenValues } from "../src/server/hidden.ts";
import {
    ceilingFromPreset,
    DurableReplayStore,
    IDLE_LINK_EXPIRY_MS,
    PAIRING_STRING_PREFIX,
    PeerAuditLog,
    peerAuditPath,
    peerIdentityPath,
    peerLinksPath,
    PeerLinkStore,
    PeerProtocolError,
    peerReplayPath,
    PeerService,
    parsePairingString,
    parseUntrustedDescriptor,
    pinPeerDescriptor,
    SIGNATURE_WINDOW_MS,
    signPeerRequest,
} from "../src/server/peers/index.ts";

const POSIX = process.platform !== "win32";
const tempDirs: string[] = [];
const servicesToDispose: PeerService[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-peer-s2a-"));

    tempDirs.push(dir);

    return dir;
}

function fakeClock(startMs = 1_700_000_000_000) {
    let current = startMs;

    return {
        now: () => current,
        advance(deltaMs: number) {
            current += deltaMs;
        },
        set(ms: number) {
            current = ms;
        },
    };
}

function track(service: PeerService): PeerService {
    servicesToDispose.push(service);

    return service;
}

after(() => {
    for (const service of servicesToDispose) {
        service.dispose();
    }

    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("PeerService lifecycle: inert by default, two independent lifetimes, volatile admission", () => {
    test("construction and dispose when disabled perform zero disk I/O and refuse all calls (rule 52)", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock();
        const service = track(new PeerService({ dataDir, displayName: "Laptop", clock }));

        assert.equal(service.enabled, false);
        assert.equal(existsSync(join(dataDir, "x.pocket-peers")), false);
        assert.equal(existsSync(join(dataDir, "pocket.sqlite")), false);

        assert.throws(
            () => service.publicIdentity(),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PEERS_DISABLED" &&
                err.status === 404,
        );
        assert.throws(
            () => service.descriptor(),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PEERS_DISABLED",
        );
        assert.throws(
            () =>
                service.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: {},
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PEERS_DISABLED",
        );

        assert.deepEqual(service.readAudit(), []);
        service.disable();
        service.dispose();
        assert.equal(existsSync(join(dataDir, "x.pocket-peers")), false);
    });

    test("two independent peers pair, reject unconfirmed auth, persist confirmed links one-way, and exchange signed calls", () => {
        const dirA = makeTempDir();
        const dirB = makeTempDir();
        const clock = fakeClock();
        const serviceA = track(new PeerService({ dataDir: dirA, displayName: "Laptop A", clock }));
        const serviceB = track(new PeerService({ dataDir: dirB, displayName: "Desktop B", clock }));
        const idA = serviceA.enable();
        const idB = serviceB.enable();

        assert.notEqual(idA.id, idB.id);
        assert.equal(existsSync(join(dirA, "pocket.sqlite")), false);
        assert.equal(existsSync(join(dirB, "pocket.sqlite")), false);

        if (POSIX) {
            for (const dir of [dirA, dirB]) {
                assert.equal(statSync(join(dir, "x.pocket-peers")).mode & 0o777, 0o700);
                assert.equal(statSync(peerIdentityPath(dir)).mode & 0o777, 0o600);
                assert.equal(statSync(peerReplayPath(dir)).mode & 0o777, 0o600);
                assert.equal(statSync(peerAuditPath(dir)).mode & 0o777, 0o600);
            }
        }

        const ceiling = ceilingFromPreset("drive", {
            folders: ["project"],
            models: ["anthropic/claude-sonnet-4-5"],
            maxSpendUsd: 25,
        });
        const offer = serviceB.createPairingOffer({
            endpoint: "https://desktop-b.tailnet.ts.net",
            ceiling,
        });
        const rawSecretText = (
            JSON.parse(
                Buffer.from(
                    offer.pairingString.slice(PAIRING_STRING_PREFIX.length),
                    "base64url",
                ).toString("utf8"),
            ) as { s: string }
        ).s;
        const parsedPairing = parsePairingString(offer.pairingString);
        const pinnedB = pinPeerDescriptor(
            parseUntrustedDescriptor(serviceB.descriptor()),
            parsedPairing.fingerprint,
            clock,
        );
        const { rawBody: pairReqBytes, exchange } = serviceA.beginOutgoingPairing({
            parsedPairing,
            pinnedDescriptorB: pinnedB,
        });
        const redeemed = serviceB.redeemPairingOffer(pairReqBytes);
        const pairedOnA = exchange.verifyResponse(redeemed.rawResponse, { clock });
        const outgoingOnA = serviceA.saveOutgoingLink(pairedOnA);

        // BEFORE B's owner confirms: link is NOT persisted on B and MUST NOT authorize requests
        assert.equal(serviceB.listIncomingLinks().length, 0);
        assert.equal(serviceB.listPendingConfirmations().length, 1);

        const body = Buffer.from(JSON.stringify({ prompt: "hi" }), "utf8");
        const earlyReq = serviceA.signOutgoingRequest({
            linkId: outgoingOnA.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/sessions",
            rawBody: body,
        });

        assert.throws(
            () =>
                serviceB.verifyIncomingRequest({
                    method: "POST",
                    path: "/peer/v1/sessions",
                    headers: earlyReq.signed.headers,
                    rawBody: body,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "INVALID_SIGNATURE" &&
                err.status === 401,
        );

        // B's owner confirms with A's fingerprint -> now persisted and active
        const incomingOnB = serviceB.confirmPendingPairing(
            redeemed.pendingConfirmation.linkId,
            idA.fingerprint,
        );

        assert.equal(incomingOnB.direction, "incoming");
        assert.equal(serviceB.listOutgoingLinks().length, 0);
        assert.equal(serviceA.listIncomingLinks().length, 0);
        assert.equal("endpoint" in incomingOnB, false);

        // Verify raw links.json on B holds no home address or pairing secret (rules 34 & 38)
        const rawLinksB = readFileSync(peerLinksPath(dirB), "utf8");
        const rawAuditB = readFileSync(peerAuditPath(dirB), "utf8");

        assert.equal(rawLinksB.includes("desktop-b"), false);
        assert.equal(rawLinksB.includes("endpoint"), false);
        assert.equal(rawLinksB.includes(rawSecretText), false);
        assert.equal(rawAuditB.includes(rawSecretText), false);
        assert.equal(rawAuditB.includes(PAIRING_STRING_PREFIX), false);

        if (POSIX) {
            assert.equal(statSync(peerLinksPath(dirA)).mode & 0o777, 0o600);
            assert.equal(statSync(peerLinksPath(dirB)).mode & 0o777, 0o600);
        }

        // Now signed request/response exchange succeeds end-to-end
        const signedReq = serviceA.signOutgoingRequest({
            linkId: outgoingOnA.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/sessions",
            rawBody: body,
        });
        const verifiedOnB = serviceB.verifyIncomingRequest({
            method: "POST",
            path: "/peer/v1/sessions",
            headers: signedReq.signed.headers,
            rawBody: body,
        });

        assert.equal(verifiedOnB.link.linkId, incomingOnB.linkId);
        assert.equal(verifiedOnB.verified.role, "person");

        const resBody = Buffer.from(JSON.stringify({ id: "s1" }), "utf8");
        const signedRes = serviceB.signIncomingResponse({
            callerPeerId: verifiedOnB.verified.callerPeerId,
            linkId: verifiedOnB.link.linkId,
            requestNonce: verifiedOnB.verified.nonce,
            method: "POST",
            path: "/peer/v1/sessions",
            status: 200,
            rawBody: resBody,
        });
        const verifiedOnA = serviceA.verifyOutgoingResponse({
            linkId: outgoingOnA.linkId,
            requestNonce: signedReq.signed.nonce,
            method: "POST",
            path: "/peer/v1/sessions",
            status: 200,
            headers: signedRes.headers,
            rawBody: resBody,
        });

        assert.equal(verifiedOnA.status, 200);

        // Volatile offers & pending confirmations are cleared on restart
        const volatileOffer = serviceB.createPairingOffer({
            endpoint: "https://desktop-b.tailnet.ts.net",
            ceiling,
        });

        assert.equal(serviceB.listOpenPairingOffers().length, 1);
        serviceB.dispose();

        const restartedB = track(
            new PeerService({ dataDir: dirB, displayName: "Desktop B", clock }),
        );

        restartedB.enable();
        assert.equal(restartedB.listOpenPairingOffers().length, 0);
        assert.equal(restartedB.listPendingConfirmations().length, 0);
        assert.equal(restartedB.listIncomingLinks().length, 1);

        // Redeeming pre-restart offer fails with PAIRING_NOT_FOUND
        const parsedVolatile = parsePairingString(volatileOffer.pairingString);
        const pinnedRestartedB = pinPeerDescriptor(
            parseUntrustedDescriptor(restartedB.descriptor()),
            parsedVolatile.fingerprint,
            clock,
        );
        const { rawBody: stalePairReq } = serviceA.beginOutgoingPairing({
            parsedPairing: parsedVolatile,
            pinnedDescriptorB: pinnedRestartedB,
        });

        assert.throws(
            () => restartedB.redeemPairingOffer(stalePairReq),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PAIRING_NOT_FOUND" &&
                err.status === 401,
        );
    });
});

describe("DurableReplayStore: crash-safe persistence across restarts, boundaries, rollback, and fail-closed storage", () => {
    test("rejects equal-time, future-skew, and post-rollback replays across real SQLite restarts (rule 36)", () => {
        const dirA = makeTempDir();
        const dirB = makeTempDir();
        const clock = fakeClock();
        const serviceA = track(new PeerService({ dataDir: dirA, displayName: "A", clock }));
        const serviceB1 = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));

        const idA = serviceA.enable();

        serviceB1.enable();

        // Pair A -> B
        const offer = serviceB1.createPairingOffer({
            endpoint: "https://peer-b.example.com",
            ceiling: ceilingFromPreset("watch"),
        });
        const parsed = parsePairingString(offer.pairingString);
        const pinned = pinPeerDescriptor(
            parseUntrustedDescriptor(serviceB1.descriptor()),
            parsed.fingerprint,
            clock,
        );
        const { rawBody: pairBytes, exchange } = serviceA.beginOutgoingPairing({
            parsedPairing: parsed,
            pinnedDescriptorB: pinned,
        });
        const redeemed = serviceB1.redeemPairingOffer(pairBytes);
        const linkA = serviceA.saveOutgoingLink(
            exchange.verifyResponse(redeemed.rawResponse, { clock }),
        );

        serviceB1.confirmPendingPairing(redeemed.pendingConfirmation.linkId, idA.fingerprint);

        const t0 = clock.now();

        // 1. Accept equal-timestamp (+0ms) and future-skewed (+55s) requests before restart
        const eqReq = serviceA.signOutgoingRequest({
            linkId: linkA.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        serviceB1.verifyIncomingRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: eqReq.signed.headers,
            rawBody: new Uint8Array(0),
        });

        // Sign a +55s future-skewed request from A using a skewed clock on A
        const skewedClockA = fakeClock(t0 + 55_000);
        const serviceASkew = track(
            new PeerService({ dataDir: dirA, displayName: "A", clock: skewedClockA }),
        );

        serviceASkew.enable();

        const futureReq = serviceASkew.signOutgoingRequest({
            linkId: linkA.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        serviceB1.verifyIncomingRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: futureReq.signed.headers,
            rawBody: new Uint8Array(0),
        });

        // Dispose B1 -> simulates full process restart at the EXACT same millisecond t0
        serviceB1.dispose();

        const serviceB2 = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));

        serviceB2.enable();

        for (const replayed of [eqReq.signed, futureReq.signed]) {
            assert.throws(
                () =>
                    serviceB2.verifyIncomingRequest({
                        method: "GET",
                        path: "/peer/v1/sessions",
                        headers: replayed.headers,
                        rawBody: new Uint8Array(0),
                    }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY",
            );
        }

        // Exact boundary (t0 + 60_000ms) STILL rejects eqReq as REPLAY after restart
        clock.set(t0 + SIGNATURE_WINDOW_MS);
        assert.throws(
            () =>
                serviceB2.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: eqReq.signed.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY",
        );

        // Advance to t0 + 80_000ms and accept a fresh request (which atomically prunes eqReq and persists watermark)
        clock.set(t0 + SIGNATURE_WINDOW_MS + 20_000);
        const freshReq = serviceA.signOutgoingRequest({
            linkId: linkA.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        serviceB2.verifyIncomingRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: freshReq.signed.headers,
            rawBody: new Uint8Array(0),
        });

        // Restart B again with wall clock rolled BACKWARD to t0 + 10ms -> persisted watermark defeats rollback!
        serviceB2.dispose();
        clock.set(t0 + 10);

        const serviceB3 = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));

        serviceB3.enable();
        assert.throws(
            () =>
                serviceB3.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: eqReq.signed.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "CLOCK_SKEW",
        );
    });

    test("enforces capacity and fails closed on missing, corrupted, schema-broken, symlinked, or insecure replay store", () => {
        const clock = fakeClock();
        const localPeerId = "a".repeat(64);
        const otherPeerId = "b".repeat(64);

        // Capacity enforcement
        const dirCap = makeTempDir();
        const storeCap = new DurableReplayStore({
            dataDir: dirCap,
            localPeerId,
            clock,
            maxEntries: 2,
        });

        try {
            storeCap.accept("k1", clock.now() + 60_000);
            storeCap.accept("k2", clock.now() + 60_000);
            assert.equal(storeCap.size(), 2);
            assert.throws(
                () => storeCap.accept("k3", clock.now() + 60_000),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "REPLAY_CACHE_FULL" &&
                    err.status === 503,
            );
        } finally {
            storeCap.close();
        }

        // Mismatched localPeerId in replay.sqlite fails closed
        assert.throws(
            () =>
                new DurableReplayStore({
                    dataDir: dirCap,
                    localPeerId: otherPeerId,
                    clock,
                    expectExisting: true,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );

        // Missing expected replay store after prior enable MUST NOT silently reset trust
        const dirMissing = makeTempDir();
        const svc = track(new PeerService({ dataDir: dirMissing, displayName: "B", clock }));

        svc.enable();
        svc.dispose();
        rmSync(peerReplayPath(dirMissing));

        const svcRestart = track(new PeerService({ dataDir: dirMissing, displayName: "B", clock }));

        assert.throws(
            () => svcRestart.enable(),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "STORAGE_DAMAGED" &&
                err.status === 503,
        );
        assert.equal(svcRestart.enabled, false);
        assert.equal(existsSync(peerReplayPath(dirMissing)), false);

        // Corrupt bytes in replay.sqlite fail closed
        const dirCorrupt = makeTempDir();
        const sCorrupt = track(new PeerService({ dataDir: dirCorrupt, displayName: "B", clock }));
        const idCorrupt = sCorrupt.enable();

        sCorrupt.dispose();
        writeFileSync(peerReplayPath(dirCorrupt), "not a sqlite database", { mode: 0o600 });

        assert.throws(
            () =>
                new DurableReplayStore({
                    dataDir: dirCorrupt,
                    localPeerId: idCorrupt.id,
                    clock,
                    expectExisting: true,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );

        // Missing watermark row fails closed
        const dirNoMeta = makeTempDir();
        const sNoMeta = new DurableReplayStore({ dataDir: dirNoMeta, localPeerId, clock });

        sNoMeta.close();
        const rawDb = new DatabaseSync(peerReplayPath(dirNoMeta));

        rawDb.exec("DELETE FROM peer_replay_meta");
        rawDb.close();
        assert.throws(
            () =>
                new DurableReplayStore({
                    dataDir: dirNoMeta,
                    localPeerId,
                    clock,
                    expectExisting: true,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );

        // Insecure mode 0644 fails closed on POSIX
        if (POSIX) {
            const dirMode = makeTempDir();
            const sMode = new DurableReplayStore({ dataDir: dirMode, localPeerId, clock });

            sMode.close();
            chmodSync(peerReplayPath(dirMode), 0o644);
            assert.throws(
                () =>
                    new DurableReplayStore({
                        dataDir: dirMode,
                        localPeerId,
                        clock,
                        expectExisting: true,
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
            );
        }

        // Symlinked replay.sqlite fails closed
        const dirSym = makeTempDir();
        const outside = makeTempDir();
        const outsideDb = join(outside, "other.sqlite");
        const tmpStore = new DurableReplayStore({ dataDir: dirSym, localPeerId, clock });

        tmpStore.close();
        rmSync(peerReplayPath(dirSym));
        writeFileSync(outsideDb, "", { mode: 0o600 });
        symlinkSync(outsideDb, peerReplayPath(dirSym));
        assert.throws(
            () =>
                new DurableReplayStore({
                    dataDir: dirSym,
                    localPeerId,
                    clock,
                    expectExisting: true,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );
    });
});

describe("Link lifecycle: narrowing, downgrade guard, 30-day expiry, revoke/disable cancellation, invalid links", () => {
    test("enforces monotone narrowing, touch vs 30-day expiry, per-link work abort on revoke/expire/disable", () => {
        const dirA = makeTempDir();
        const dirB = makeTempDir();
        const clock = fakeClock();
        const serviceA = track(new PeerService({ dataDir: dirA, displayName: "A", clock }));
        const serviceB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));
        const idA = serviceA.enable();

        serviceB.enable();

        // Helper to pair one link A -> B
        const pairOne = () => {
            const offer = serviceB.createPairingOffer({
                endpoint: "https://peer-b.example.com",
                ceiling: ceilingFromPreset("drive", {
                    folders: ["app", "docs"],
                    models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"],
                    maxSpendUsd: 40,
                }),
            });
            const parsed = parsePairingString(offer.pairingString);
            const pinned = pinPeerDescriptor(
                parseUntrustedDescriptor(serviceB.descriptor()),
                parsed.fingerprint,
                clock,
            );
            const { rawBody, exchange } = serviceA.beginOutgoingPairing({
                parsedPairing: parsed,
                pinnedDescriptorB: pinned,
            });
            const redeemed = serviceB.redeemPairingOffer(rawBody);
            const outLink = serviceA.saveOutgoingLink(
                exchange.verifyResponse(redeemed.rawResponse, { clock }),
            );
            const inLink = serviceB.confirmPendingPairing(
                redeemed.pendingConfirmation.linkId,
                idA.fingerprint,
            );

            return { outLink, inLink };
        };

        const link1 = pairOne();
        const link2 = pairOne();

        // Narrowing succeeds and persists; widening fails
        const narrowed = serviceB.narrowIncomingLink(link1.inLink.linkId, {
            ...link1.inLink.ceiling,
            reach: "own",
            maxSpendUsd: 10,
            folders: ["app"],
        });

        assert.equal(narrowed.ceiling.reach, "own");
        assert.equal(narrowed.ceiling.maxSpendUsd, 10);
        assert.throws(
            () =>
                serviceB.narrowIncomingLink(link1.inLink.linkId, {
                    ...narrowed.ceiling,
                    reach: "all",
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "CEILING_WIDENING",
        );

        // Outgoing endpoint refuses https -> http downgrade and unopted tunnel
        assert.throws(
            () => serviceA.updateOutgoingEndpoint(link1.outLink.linkId, "http://127.0.0.1:3131"),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "DOWNGRADE_FORBIDDEN",
        );
        assert.throws(
            () =>
                serviceA.updateOutgoingEndpoint(
                    link1.outLink.linkId,
                    "https://abc.trycloudflare.com",
                ),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "TLS_TUNNEL_OPT_IN_REQUIRED",
        );

        // Register active local work on link1 and link2; revoking link1 aborts ONLY link1's work
        const work1a = serviceB.registerLinkWork(link1.inLink.linkId);
        const work1b = serviceB.registerLinkWork(link1.inLink.linkId);
        const work2 = serviceB.registerLinkWork(link2.inLink.linkId);

        assert.equal(work1a.signal.aborted, false);
        assert.equal(serviceB.revokeIncomingLink(link1.inLink.linkId), true);
        assert.equal(work1a.signal.aborted, true);
        assert.equal(work1a.signal.reason, "link_revoked");
        assert.equal(work1b.signal.aborted, true);
        assert.equal(work2.signal.aborted, false);

        // Requests on revoked link1 are refused immediately
        const revokedReq = serviceA.signOutgoingRequest({
            linkId: link1.outLink.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        assert.throws(
            () =>
                serviceB.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: revokedReq.signed.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        // Touch keeps link2 alive past 30 days from creation: +20d -> verified round-trip -> +20d = 40d total
        clock.advance(20 * 24 * 60 * 60_000);
        const touchReq = serviceA.signOutgoingRequest({
            linkId: link2.outLink.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });
        const verifiedTouch = serviceB.verifyIncomingRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: touchReq.signed.headers,
            rawBody: new Uint8Array(0),
        });
        const touchRes = serviceB.signIncomingResponse({
            callerPeerId: verifiedTouch.verified.callerPeerId,
            linkId: verifiedTouch.link.linkId,
            requestNonce: verifiedTouch.verified.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
        });

        serviceA.verifyOutgoingResponse({
            linkId: link2.outLink.linkId,
            requestNonce: touchReq.signed.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
            headers: touchRes.headers,
            rawBody: new Uint8Array(0),
        });

        clock.advance(20 * 24 * 60 * 60_000);
        assert.ok(serviceB.getIncomingLink(link2.inLink.linkId) !== undefined);
        assert.ok(serviceA.getOutgoingLink(link2.outLink.linkId) !== undefined);

        // Disable aborts active work on link2, preserves stored links on disk, and refuses calls
        serviceB.disable();
        assert.equal(work2.signal.aborted, true);
        assert.equal(work2.signal.reason, "peers_disabled");
        assert.equal(serviceB.enabled, false);
        assert.throws(
            () =>
                serviceB.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: touchReq.signed.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PEERS_DISABLED",
        );

        // Re-enable -> link2 is still active; advance past 30d idle -> expires & aborts active work!
        serviceB.enable();
        const work2b = serviceB.registerLinkWork(link2.inLink.linkId);

        clock.advance(IDLE_LINK_EXPIRY_MS + 1);
        const expired = serviceB.pruneExpiredLinks();

        assert.equal(expired.incoming.length, 1);
        assert.equal(expired.incoming[0]!.linkId, link2.inLink.linkId);
        assert.equal(work2b.signal.aborted, true);
        assert.equal(work2b.signal.reason, "link_expired");
        assert.equal(serviceB.getIncomingLink(link2.inLink.linkId), undefined);
    });

    test("fails closed on invalid persisted links.json (incoming endpoint field, corrupt JSON, bad mode, symlink)", () => {
        const dirA = makeTempDir();
        const dirB = makeTempDir();
        const clock = fakeClock();
        const serviceA = track(new PeerService({ dataDir: dirA, displayName: "A", clock }));
        const serviceB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));
        const idA = serviceA.enable();
        const idB = serviceB.enable();

        const offer = serviceB.createPairingOffer({
            endpoint: "https://peer-b.example.com",
            ceiling: ceilingFromPreset("watch"),
        });
        const parsed = parsePairingString(offer.pairingString);
        const pinned = pinPeerDescriptor(
            parseUntrustedDescriptor(serviceB.descriptor()),
            parsed.fingerprint,
            clock,
        );
        const { rawBody, exchange } = serviceA.beginOutgoingPairing({
            parsedPairing: parsed,
            pinnedDescriptorB: pinned,
        });
        const redeemed = serviceB.redeemPairingOffer(rawBody);

        serviceA.saveOutgoingLink(exchange.verifyResponse(redeemed.rawResponse, { clock }));
        serviceB.confirmPendingPairing(redeemed.pendingConfirmation.linkId, idA.fingerprint);
        serviceB.dispose();

        // Smuggling an `endpoint` field onto an incoming link record fails closed (rule 38)
        const linksFile = peerLinksPath(dirB);
        const original = readFileSync(linksFile, "utf8");
        const tampered = JSON.parse(original) as {
            version: number;
            incoming: Record<string, unknown>[];
            outgoing: unknown[];
        };

        tampered.incoming[0]!.endpoint = "https://home-a.example.com";
        writeFileSync(linksFile, JSON.stringify(tampered), { mode: 0o600 });
        assert.throws(
            () => new PeerLinkStore({ dataDir: dirB, localPeerId: idB.id }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );

        // Restore valid file, test insecure POSIX mode 0644 -> fails closed
        writeFileSync(linksFile, original, { mode: 0o600 });

        if (POSIX) {
            chmodSync(linksFile, 0o644);
            assert.throws(
                () => new PeerLinkStore({ dataDir: dirB, localPeerId: idB.id }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
            );
            chmodSync(linksFile, 0o600);
        }

        // Corrupt JSON fails closed and does NOT overwrite links.json
        writeFileSync(linksFile, "{broken", { mode: 0o600 });
        assert.throws(
            () => new PeerLinkStore({ dataDir: dirB, localPeerId: idB.id }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );
        assert.equal(readFileSync(linksFile, "utf8"), "{broken");
    });
});

describe("PeerAuditLog: allowlist, HiddenValues redaction, credential scrubbing, and rotation", () => {
    test("redacts HiddenValues and pairing/bearer tokens, rejects extra fields, and rotates at threshold", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock();
        const hidden = new HiddenValues();
        const secretToken = "sk-ant-super-secret-value-9999";

        hidden.add({ value: secretToken, label: "secret API_KEY" });

        const audit = new PeerAuditLog({
            dataDir,
            clock,
            hiddenValues: hidden,
            maxFileBytes: 420,
        });

        // Construction does not create audit.jsonl
        assert.equal(existsSync(peerAuditPath(dataDir)), false);

        // Unknown fields rejected fail-closed
        assert.throws(
            () =>
                audit.record({
                    event: "request.refused",
                    rawBody: "secret-payload",
                } as unknown as Parameters<PeerAuditLog["record"]>[0]),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // HiddenValues (even with embedded ANSI escape) + pairing string + bearer token redacted
        const rec1 = audit.record({
            event: "request.refused",
            direction: "incoming",
            method: "POST",
            path: "/peer/v1/sessions",
            code: "INVALID_SIGNATURE",
            reason: `leaked sk-ant-\x1b[31msuper-secret-value-9999 pocket-pair-v1:AAAA1111 Bearer tok_123`,
        });

        assert.equal(rec1.reason?.includes(secretToken), false);
        assert.equal(rec1.reason?.includes("AAAA1111"), false);
        assert.equal(rec1.reason?.includes("tok_123"), false);
        assert.equal(rec1.reason?.includes("[secret API_KEY]"), true);
        assert.equal(rec1.reason?.includes("[redacted-pairing]"), true);

        // Append more entries to trigger rotation into audit.jsonl.1
        for (let i = 0; i < 6; i += 1) {
            clock.advance(1000);
            audit.record({
                event: "pairing.failed",
                direction: "incoming",
                code: "INVALID_HMAC",
                reason: `attempt ${i}`,
            });
        }

        const activePath = peerAuditPath(dataDir);
        const backupPath = `${activePath}.1`;

        assert.equal(existsSync(activePath), true);
        assert.equal(existsSync(backupPath), true);

        if (POSIX) {
            assert.equal(statSync(activePath).mode & 0o777, 0o600);
            assert.equal(statSync(backupPath).mode & 0o777, 0o600);
        }

        const rawAll = readFileSync(activePath, "utf8") + readFileSync(backupPath, "utf8");

        assert.equal(rawAll.includes(secretToken), false);
        assert.equal(rawAll.includes("AAAA1111"), false);

        // Newest-first read across active + rotated generation, bounded by limit
        const recent = audit.readRecent(4);

        assert.equal(recent.length, 4);
        assert.equal(recent[0]!.reason, "attempt 5");
        assert.equal(recent[3]!.reason, "attempt 2");

        // Insecure mode or symlink on audit.jsonl fails closed
        if (POSIX) {
            chmodSync(activePath, 0o644);
            assert.throws(
                () => audit.record({ event: "peers.disabled" }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
            );
            chmodSync(activePath, 0o600);
        }
    });
});

// Keep signPeerRequest imported test coverage clean (unused import guard check):
describe("PeerService verifies raw signed requests directly", () => {
    test("refuses direct request signed with an unpinned ephemeral key and audits refusal", () => {
        const dirB = makeTempDir();
        const clock = fakeClock();
        const serviceB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));
        const idB = serviceB.enable();
        const rogueA = new PeerService({ dataDir: makeTempDir(), displayName: "Rogue", clock });

        track(rogueA);
        rogueA.enable();

        // Build a request with a random linkId using signPeerRequest via an ephemeral identity
        const roguePeer = rogueA.publicIdentity();

        assert.notEqual(roguePeer.id, idB.id);

        const signed = signPeerRequest({
            identity: {
                id: roguePeer.id,
                publicKey: roguePeer.publicKey,
                fingerprint: roguePeer.fingerprint,
                createdAt: clock.now(),
                sign: () => "A".repeat(86),
                publicIdentity: () => roguePeer,
            },
            targetPeerId: idB.id,
            linkId: "0123456789abcdef0123456789abcdef",
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            clock,
        });

        assert.throws(
            () =>
                serviceB.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: signed.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        const audit = serviceB.readAudit(5);

        assert.equal(audit[0]!.event, "request.refused");
        assert.equal(audit[0]!.code, "INVALID_SIGNATURE");
        assert.equal(audit[0]!.path, "/peer/v1/sessions");
    });
});

describe("Review-3 hardening: failure-atomic trust writes, local identity binding, and response-only outgoing touch", () => {
    function pairServices(serviceA: PeerService, serviceB: PeerService, clock: { now(): number }) {
        const idA = serviceA.publicIdentity();
        const offer = serviceB.createPairingOffer({
            endpoint: "https://peer-b.example.com",
            ceiling: ceilingFromPreset("drive", {
                folders: ["app", "docs"],
                models: ["anthropic/claude-sonnet-4-5"],
                maxSpendUsd: 30,
            }),
        });
        const parsed = parsePairingString(offer.pairingString);
        const pinned = pinPeerDescriptor(
            parseUntrustedDescriptor(serviceB.descriptor()),
            parsed.fingerprint,
            clock,
        );
        const { rawBody, exchange } = serviceA.beginOutgoingPairing({
            parsedPairing: parsed,
            pinnedDescriptorB: pinned,
        });
        const redeemed = serviceB.redeemPairingOffer(rawBody);
        const outLink = serviceA.saveOutgoingLink(
            exchange.verifyResponse(redeemed.rawResponse, { clock }),
        );
        const inLink = serviceB.confirmPendingPairing(
            redeemed.pendingConfirmation.linkId,
            idA.fingerprint,
        );

        return { outLink, inLink };
    }

    function withReadOnlyPeerDir(dataDir: string, fn: () => void): void {
        const peerDir = join(dataDir, "x.pocket-peers");
        const canUseReadOnlyDir = POSIX && (process.getuid?.() ?? 1) !== 0;
        const linksFile = peerLinksPath(dataDir);

        if (canUseReadOnlyDir) {
            chmodSync(peerDir, 0o500);
        } else if (POSIX && existsSync(linksFile)) {
            chmodSync(linksFile, 0o644);
        }

        try {
            fn();
        } finally {
            if (canUseReadOnlyDir) {
                chmodSync(peerDir, 0o700);
            } else if (POSIX && existsSync(linksFile)) {
                chmodSync(linksFile, 0o600);
            }
        }
    }

    test("failed add/narrow/revoke never publish uncommitted trust, cancel live work, latch fail-closed, and recover cleanly on retry + re-enable", () => {
        if (!POSIX) {
            return;
        }

        const dirA = makeTempDir();
        const dirB = makeTempDir();
        const clock = fakeClock();
        const serviceA = track(new PeerService({ dataDir: dirA, displayName: "A", clock }));
        const serviceB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));

        serviceA.enable();
        serviceB.enable();

        const { outLink, inLink } = pairServices(serviceA, serviceB, clock);

        // 1. Failed narrowing: cancels live work immediately, does NOT publish new ceiling, latches fail-closed
        const narrowWork = serviceB.registerLinkWork(inLink.linkId);
        const narrowerCeiling = { ...inLink.ceiling, reach: "own", maxSpendUsd: 5 };

        withReadOnlyPeerDir(dirB, () => {
            assert.throws(
                () => serviceB.narrowIncomingLink(inLink.linkId, narrowerCeiling),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "STORAGE_DAMAGED" &&
                    err.status === 503,
            );
        });

        assert.equal(narrowWork.signal.aborted, true);
        assert.equal(narrowWork.signal.reason, "link_narrowed");
        assert.equal(serviceB.storageFaulted, true);
        // Uncommitted narrowing was NOT published in memory, and stale wider ceiling CANNOT authorize while latched
        assert.equal(serviceB.getIncomingLink(inLink.linkId)?.ceiling.reach, "all");

        const reqDuringFault = serviceA.signOutgoingRequest({
            linkId: outLink.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        assert.throws(
            () =>
                serviceB.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: reqDuringFault.signed.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );

        // Retry narrowing now that storage is writable -> succeeds durably, then disable + enable clears latch
        const committedNarrow = serviceB.narrowIncomingLink(inLink.linkId, narrowerCeiling);

        assert.equal(committedNarrow.ceiling.reach, "own");
        serviceB.disable();
        serviceB.enable();
        assert.equal(serviceB.storageFaulted, false);
        assert.equal(serviceB.getIncomingLink(inLink.linkId)?.ceiling.reach, "own");

        // 2. Failed revocation: cancels live work immediately, NEVER claims durable revoke, and retry commits durably
        const revokeWork = serviceB.registerLinkWork(inLink.linkId);

        withReadOnlyPeerDir(dirB, () => {
            assert.throws(
                () => serviceB.revokeIncomingLink(inLink.linkId),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "STORAGE_DAMAGED" &&
                    err.status === 503,
            );
        });

        assert.equal(revokeWork.signal.aborted, true);
        assert.equal(revokeWork.signal.reason, "link_revoked");
        assert.equal(serviceB.storageFaulted, true);
        // Link is STILL present in memory/disk so retry will actually remove it rather than returning false
        assert.ok(serviceB.getIncomingLink(inLink.linkId) !== undefined);

        // Retry revocation after storage recovery succeeds and persists across shutdown + reopen
        assert.equal(serviceB.revokeIncomingLink(inLink.linkId), true);
        serviceB.dispose();

        const reopenedB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));

        reopenedB.enable();
        assert.equal(reopenedB.listIncomingLinks().length, 0);

        // 3. Failed confirmPendingPairing (add) must NOT authorize in memory or after reopen
        const offer2 = reopenedB.createPairingOffer({
            endpoint: "https://peer-b.example.com",
            ceiling: ceilingFromPreset("watch"),
        });
        const parsed2 = parsePairingString(offer2.pairingString);
        const pinned2 = pinPeerDescriptor(
            parseUntrustedDescriptor(reopenedB.descriptor()),
            parsed2.fingerprint,
            clock,
        );
        const { rawBody: pair2Body, exchange: ex2 } = serviceA.beginOutgoingPairing({
            parsedPairing: parsed2,
            pinnedDescriptorB: pinned2,
        });
        const redeemed2 = reopenedB.redeemPairingOffer(pair2Body);
        const outLink2 = serviceA.saveOutgoingLink(
            ex2.verifyResponse(redeemed2.rawResponse, { clock }),
        );

        withReadOnlyPeerDir(dirB, () => {
            assert.throws(
                () =>
                    reopenedB.confirmPendingPairing(
                        redeemed2.pendingConfirmation.linkId,
                        serviceA.publicIdentity().fingerprint,
                    ),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
            );
        });

        assert.equal(reopenedB.storageFaulted, true);
        assert.equal(reopenedB.listIncomingLinks().length, 0);
        reopenedB.disable();
        reopenedB.enable();
        assert.equal(reopenedB.listIncomingLinks().length, 0);

        const reqForFailedAdd = serviceA.signOutgoingRequest({
            linkId: outLink2.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        assert.throws(
            () =>
                reopenedB.verifyIncomingRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: reqForFailedAdd.signed.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        // 4. Outgoing revoke + signed unlink fails without returning signed unlink when write fails;
        //    succeeds after recovery and removed link cannot be re-enabled by a response
        withReadOnlyPeerDir(dirA, () => {
            assert.throws(
                () => serviceA.revokeOutgoingLinkAndSignUnlink(outLink2.linkId),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
            );
        });
        assert.equal(serviceA.storageFaulted, true);

        const unlinked = serviceA.revokeOutgoingLinkAndSignUnlink(outLink2.linkId);

        assert.ok(unlinked !== undefined);
        assert.equal(unlinked.signedUnlink.route.path, "/peer/v1/unlink");
        assert.equal(unlinked.signedUnlink.targetPeerId, reopenedB.publicIdentity().id);
        serviceA.disable();
        serviceA.enable();
        assert.equal(serviceA.getOutgoingLink(outLink2.linkId), undefined);
    });

    test("refuses replacement identity when links/replay exist, rejects mismatched localPeerId, and fails closed on incomplete init", () => {
        const dirA = makeTempDir();
        const dirB = makeTempDir();
        const dirC = makeTempDir();
        const clock = fakeClock();
        const serviceA = track(new PeerService({ dataDir: dirA, displayName: "A", clock }));
        const serviceB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));
        const serviceC = track(new PeerService({ dataDir: dirC, displayName: "C", clock }));

        serviceA.enable();
        serviceB.enable();
        serviceC.enable();
        pairServices(serviceA, serviceB, clock);

        const linksFromB = readFileSync(peerLinksPath(dirB));
        const replayFromB = readFileSync(peerReplayPath(dirB));

        serviceB.dispose();
        serviceC.dispose();

        // 1. Deleting identity.json while links.json + replay.sqlite exist MUST fail closed without generating a new key
        rmSync(peerIdentityPath(dirB));
        const missingIdB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));

        assert.throws(
            () => missingIdB.enable(),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "IDENTITY_NOT_FOUND" &&
                err.status === 503,
        );
        assert.equal(missingIdB.enabled, false);
        assert.equal(existsSync(peerIdentityPath(dirB)), false);

        // 2. Copying B's links.json into C (different local identity) fails closed on C's enable()
        writeFileSync(peerLinksPath(dirC), linksFromB, { mode: 0o600 });
        const mismatchedLinksC = track(new PeerService({ dataDir: dirC, displayName: "C", clock }));

        assert.throws(
            () => mismatchedLinksC.enable(),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );
        assert.equal(mismatchedLinksC.enabled, false);

        // 3. Copying B's replay.sqlite into C (with C's links removed) ALSO fails closed due to local_peer_id mismatch
        rmSync(peerLinksPath(dirC));
        writeFileSync(peerReplayPath(dirC), replayFromB, { mode: 0o600 });
        const mismatchedReplayC = track(
            new PeerService({ dataDir: dirC, displayName: "C", clock }),
        );

        assert.throws(
            () => mismatchedReplayC.enable(),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );

        // 4. Incomplete first init (identity.json exists alone without replay.sqlite) fails closed explicitly
        const dirIncomplete = makeTempDir();
        const initOnce = track(
            new PeerService({ dataDir: dirIncomplete, displayName: "Half", clock }),
        );

        initOnce.enable();
        initOnce.dispose();
        rmSync(peerReplayPath(dirIncomplete));
        rmSync(peerAuditPath(dirIncomplete));

        const halfRestart = track(
            new PeerService({ dataDir: dirIncomplete, displayName: "Half", clock }),
        );

        assert.throws(
            () => halfRestart.enable(),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "STORAGE_DAMAGED",
        );
    });

    test("attempted outgoing contact never extends idle expiry; only authenticated response on active link does (rule 50)", () => {
        const dirA = makeTempDir();
        const dirB = makeTempDir();
        const clock = fakeClock();
        const serviceA = track(new PeerService({ dataDir: dirA, displayName: "A", clock }));
        const serviceB = track(new PeerService({ dataDir: dirB, displayName: "B", clock }));

        serviceA.enable();
        serviceB.enable();

        const offlineLink = pairServices(serviceA, serviceB, clock);
        const onlineLink = pairServices(serviceA, serviceB, clock);
        const initialLastUsed = offlineLink.outLink.lastUsedAt;

        // Advance 20 days and poll offlineLink WITHOUT any authenticated response
        clock.advance(20 * 24 * 60 * 60_000);
        const pollAttempt = serviceA.signOutgoingRequest({
            linkId: offlineLink.outLink.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });

        assert.equal(
            serviceA.getOutgoingLink(offlineLink.outLink.linkId)?.lastUsedAt,
            initialLastUsed,
        );

        // A forged response MUST fail and MUST NOT extend lastUsedAt
        assert.throws(
            () =>
                serviceA.verifyOutgoingResponse({
                    linkId: offlineLink.outLink.linkId,
                    requestNonce: pollAttempt.signed.nonce,
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 200,
                    headers: { "x-peer-version": "1" },
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError,
        );
        assert.equal(
            serviceA.getOutgoingLink(offlineLink.outLink.linkId)?.lastUsedAt,
            initialLastUsed,
        );

        // Meanwhile onlineLink completes a real authenticated round-trip -> lastUsedAt advances
        const liveReq = serviceA.signOutgoingRequest({
            linkId: onlineLink.outLink.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });
        const verifiedB = serviceB.verifyIncomingRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: liveReq.signed.headers,
            rawBody: new Uint8Array(0),
        });
        const liveRes = serviceB.signIncomingResponse({
            callerPeerId: verifiedB.verified.callerPeerId,
            linkId: verifiedB.link.linkId,
            requestNonce: verifiedB.verified.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
        });

        serviceA.verifyOutgoingResponse({
            linkId: onlineLink.outLink.linkId,
            requestNonce: liveReq.signed.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
            headers: liveRes.headers,
            rawBody: new Uint8Array(0),
        });
        assert.equal(serviceA.getOutgoingLink(onlineLink.outLink.linkId)?.lastUsedAt, clock.now());

        // Advance 11 more days (31 days since pairing for offlineLink, 11 days since verified reply for onlineLink)
        clock.advance(11 * 24 * 60 * 60_000);
        assert.equal(serviceA.getOutgoingLink(offlineLink.outLink.linkId), undefined);
        assert.ok(serviceA.getOutgoingLink(onlineLink.outLink.linkId) !== undefined);

        // Removing onlineLink prevents a late valid response from re-enabling it
        const lateReq = serviceA.signOutgoingRequest({
            linkId: onlineLink.outLink.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
        });
        const lateVerifiedB = serviceB.verifyIncomingRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: lateReq.signed.headers,
            rawBody: new Uint8Array(0),
        });
        const lateRes = serviceB.signIncomingResponse({
            callerPeerId: lateVerifiedB.verified.callerPeerId,
            linkId: lateVerifiedB.link.linkId,
            requestNonce: lateVerifiedB.verified.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
        });

        assert.equal(serviceA.revokeOutgoingLink(onlineLink.outLink.linkId), true);
        assert.throws(
            () =>
                serviceA.verifyOutgoingResponse({
                    linkId: onlineLink.outLink.linkId,
                    requestNonce: lateReq.signed.nonce,
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 200,
                    headers: lateRes.headers,
                    rawBody: new Uint8Array(0),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "LINK_NOT_FOUND",
        );
        assert.equal(serviceA.getOutgoingLink(onlineLink.outLink.linkId), undefined);
    });
});
