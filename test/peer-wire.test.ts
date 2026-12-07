// M3 slice 1: canonical length-unambiguous framing, per-request/response Ed25519 bindings,
// role enforcement, body digest verification before parsing, aligned replay windows, clock
// rollback resistance, equal-timestamp boundaries, and durable replay-store restart contract (rule 36).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import {
    DOMAIN_REQUEST,
    DOMAIN_RESPONSE,
    encodeCanonicalFrame,
} from "../src/server/peers/canonical.ts";
import {
    generateEphemeralPeerIdentity,
    MAX_RESPONSE_BYTES,
    PEER_REQUEST_HEADER,
    PEER_RESPONSE_HEADER,
    PeerProtocolError,
    type PeerReplayStore,
    ReplayCache,
    SIGNATURE_WINDOW_MS,
    signPeerRequest,
    signPeerResponse,
    verifyPeerRequest,
    verifyPeerResponse,
} from "../src/server/peers/index.ts";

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

describe("length-unambiguous canonical framing", () => {
    test("distinct field boundaries, delimiters, types, and domains never collide", () => {
        const splitA = encodeCanonicalFrame(DOMAIN_REQUEST, ["ab", "c"]);
        const splitB = encodeCanonicalFrame(DOMAIN_REQUEST, ["a", "bc"]);

        assert.equal(splitA.equals(splitB), false);

        const newlineSingle = encodeCanonicalFrame(DOMAIN_REQUEST, ["a\nb"]);
        const newlineTwo = encodeCanonicalFrame(DOMAIN_REQUEST, ["a", "b"]);

        assert.equal(newlineSingle.equals(newlineTwo), false);

        const asString = encodeCanonicalFrame(DOMAIN_REQUEST, ["abc"]);
        const asBytes = encodeCanonicalFrame(DOMAIN_REQUEST, [Buffer.from("abc", "utf8")]);

        assert.equal(asString.equals(asBytes), false);

        const reqDomain = encodeCanonicalFrame(DOMAIN_REQUEST, [1]);
        const resDomain = encodeCanonicalFrame(DOMAIN_RESPONSE, [1]);

        assert.equal(reqDomain.equals(resDomain), false);
        assert.throws(() => encodeCanonicalFrame(DOMAIN_REQUEST, ["\uD800"]), /valid Unicode/);
    });
});

describe("signed peer requests and aligned replay protection (rule 36)", () => {
    test("valid person request verifies, and canonical query order matches", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const linkId = randomBytes(16).toString("hex");
        const body = Buffer.from(JSON.stringify({ message: "hello" }), "utf8");
        const signed = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/sessions/42/messages",
            query: "z=2&a=1",
            rawBody: body,
            clock,
        });
        const replayCache = new ReplayCache({ clock });
        const verified = verifyPeerRequest({
            method: "POST",
            path: "/peer/v1/sessions/42/messages",
            query: "a=1&z=2",
            headers: signed.headers,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink: (id) =>
                id === linkId
                    ? { callerPeerId: peerA.id, callerPublicKey: peerA.publicKey }
                    : undefined,
            replayCache,
        });

        assert.equal(verified.callerPeerId, peerA.id);
        assert.equal(verified.targetPeerId, peerB.id);
        assert.equal(verified.linkId, linkId);
        assert.equal(verified.role, "person");
        assert.equal(verified.route.query, "a=1&z=2");
        assert.equal(replayCache.size(), 1);
    });

    test("rejects tampered body before parsing, oversized body, wrong peer/link/route, and credentials", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const peerC = generateEphemeralPeerIdentity(clock);
        const linkId = randomBytes(16).toString("hex");
        const body = Buffer.from('{"ok":true}', "utf8");
        const signed = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock,
        });
        const resolveLink = (id: string) =>
            id === linkId
                ? { callerPeerId: peerA.id, callerPublicKey: peerA.publicKey }
                : undefined;

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "POST",
                    path: "/peer/v1/sessions",
                    headers: signed.headers,
                    rawBody: Buffer.from("<<<not-json>>>", "utf8"),
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "BODY_DIGEST_MISMATCH",
        );

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "POST",
                    path: "/peer/v1/sessions",
                    headers: signed.headers,
                    rawBody: new Uint8Array(1024),
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                    maxBodyBytes: 512,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "SIZE_LIMIT" && err.status === 413,
        );

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "POST",
                    path: "/peer/v1/sessions",
                    headers: signed.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerC.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PEER_ID_MISMATCH",
        );

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "POST",
                    path: "/peer/v1/unlink",
                    headers: signed.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "POST",
                    path: "/peer/v1/sessions",
                    headers: { ...signed.headers, cookie: "pocket_auth=secret" },
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "CREDENTIALS_FORBIDDEN" &&
                err.status === 401,
        );

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "POST",
                    path: "/peer/v1/sessions",
                    headers: {
                        ...signed.headers,
                        [PEER_REQUEST_HEADER.signature]: [
                            signed.headers[PEER_REQUEST_HEADER.signature]!,
                            "extra",
                        ],
                    },
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
    });

    test("stripped or altered x-peer-as fails signature; agent calls fail closed in P1 (§C, rule 36)", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const linkId = randomBytes(16).toString("hex");
        const body = new Uint8Array(0);
        const resolveLink = (id: string) =>
            id === linkId
                ? { callerPeerId: peerA.id, callerPublicKey: peerA.publicKey }
                : undefined;
        const personSigned = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock,
        });
        const strippedHeaders = { ...personSigned.headers };

        delete strippedHeaders[PEER_REQUEST_HEADER.role];

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: strippedHeaders,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: { ...personSigned.headers, [PEER_REQUEST_HEADER.role]: "agent" },
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        const agentSigned = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "agent",
            method: "GET",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock,
        });
        const omittedAgentHeader = { ...agentSigned.headers };

        delete omittedAgentHeader[PEER_REQUEST_HEADER.role];

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: omittedAgentHeader,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "ROLE_FORBIDDEN" &&
                err.status === 403,
        );

        // Omitting `allowAgents` on the resolved link MUST NOT pass wire approval (fails closed).
        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: omittedAgentHeader,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: new ReplayCache({ clock }),
                    allowAgentRole: true,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "ROLE_FORBIDDEN" &&
                err.status === 403,
        );

        // Explicit `allowAgents: false` also fails closed.
        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: omittedAgentHeader,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink: (id) =>
                        id === linkId
                            ? {
                                  callerPeerId: peerA.id,
                                  callerPublicKey: peerA.publicKey,
                                  allowAgents: false,
                              }
                            : undefined,
                    replayCache: new ReplayCache({ clock }),
                    allowAgentRole: true,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "ROLE_FORBIDDEN" &&
                err.status === 403,
        );

        // Explicit `allowAgents: true` + `allowAgentRole: true` passes wire approval.
        const verifiedAgent = verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: omittedAgentHeader,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink: (id) =>
                id === linkId
                    ? {
                          callerPeerId: peerA.id,
                          callerPublicKey: peerA.publicKey,
                          allowAgents: true,
                      }
                    : undefined,
            replayCache: new ReplayCache({ clock }),
            allowAgentRole: true,
        });

        assert.equal(verifiedAgent.role, "agent");
    });

    test("enforces aligned window bounds, equal-timestamp boundary, rollback resistance, capacity, and no unauth pollution", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const attacker = generateEphemeralPeerIdentity(clock);
        const linkId = randomBytes(16).toString("hex");
        const body = new Uint8Array(0);
        const resolveLink = (id: string) =>
            id === linkId
                ? { callerPeerId: peerA.id, callerPublicKey: peerA.publicKey }
                : undefined;

        // ReplayCache refuses windows wider than SIGNATURE_WINDOW_MS or <= 0
        assert.throws(
            () => new ReplayCache({ clock, windowMs: SIGNATURE_WINDOW_MS + 1 }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.throws(
            () => new ReplayCache({ clock, windowMs: 0 }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // Misconfigured custom PeerReplayStore advertising >60s window is rejected fail-closed
        const wideStore: PeerReplayStore = {
            windowMs: SIGNATURE_WINDOW_MS + 1,
            effectiveNow: () => clock.now(),
            has: () => false,
            accept: () => {},
        };
        const sampleReq = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            clock,
        });

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: sampleReq.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache: wideStore,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        const replayCache = new ReplayCache({ clock, maxEntries: 2 });

        // Forged request signed by attacker must NOT pollute replay cache
        const forged = signPeerRequest({
            identity: attacker,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock,
        });

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: { ...forged.headers, [PEER_REQUEST_HEADER.callerId]: peerA.id },
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );
        assert.equal(replayCache.size(), 0);

        // Equal-timestamp acceptance, exact boundary retention (t + 60_000), and expiry (t + 60_001)
        const startTime = clock.now();
        const eqReq = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock,
        });

        verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: eqReq.headers,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink,
            replayCache,
        });

        // Replay at exact same millisecond fails with REPLAY
        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: eqReq.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY",
        );

        // Replay at exact boundary (startTime + 60_000) STILL fails with REPLAY
        clock.set(startTime + SIGNATURE_WINDOW_MS);
        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: eqReq.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY",
        );

        // Advance past boundary (+80s) so entry is pruned, then roll wall clock BACKWARD to startTime + 10ms:
        // monotonic effectiveNow() defeats clock rollback and rejects replay with CLOCK_SKEW
        clock.set(startTime + SIGNATURE_WINDOW_MS + 20_000);
        assert.equal(replayCache.prune(), 0);
        clock.set(startTime + 10);
        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: eqReq.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "CLOCK_SKEW",
        );

        // Reset clock forward to effectiveNow for future-skew + capacity tests
        clock.set(replayCache.effectiveNow());

        const skewedClock = fakeClock(clock.now() + 55_000);
        const skewedReq = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock: skewedClock,
        });

        verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: skewedReq.headers,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink,
            replayCache,
        });

        // Advance 65s: future-skewed timestamp is now 10s in the past (still within 60s skew), MUST stay REPLAY
        clock.advance(65_000);
        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: skewedReq.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY",
        );

        // Fill capacity (2 entries) -> 3rd fails closed with REPLAY_CACHE_FULL
        const req2 = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock,
        });

        verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: req2.headers,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink,
            replayCache,
        });

        const req3 = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            rawBody: body,
            clock,
        });

        assert.throws(
            () =>
                verifyPeerRequest({
                    method: "GET",
                    path: "/peer/v1/sessions",
                    headers: req3.headers,
                    rawBody: body,
                    expectedTargetPeerId: peerB.id,
                    resolveLink,
                    replayCache,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY_CACHE_FULL",
        );
    });

    test("durable PeerReplayStore contract blocks future-skew, equal-time, and rollback replays across restart", () => {
        // Simulates the durable store Slice 2 will implement (persisted live entries + high-water mark).
        const persistedEntries = new Map<string, number>();
        let persistedWatermark = 0;

        function openSimulatedDurableStore(clock: { now(): number }): PeerReplayStore {
            return {
                windowMs: SIGNATURE_WINDOW_MS,
                effectiveNow() {
                    const now = clock.now();

                    if (now > persistedWatermark) {
                        persistedWatermark = now;
                    }

                    return persistedWatermark;
                },
                has(key: string) {
                    const exp = persistedEntries.get(key);

                    return exp !== undefined && exp >= this.effectiveNow();
                },
                accept(key: string, expiresAtMs: number) {
                    const now = this.effectiveNow();

                    for (const [k, exp] of persistedEntries) {
                        if (exp < now) {
                            persistedEntries.delete(k);
                        }
                    }

                    if (persistedEntries.has(key)) {
                        throw new PeerProtocolError("REPLAY", 401, "Replayed peer request nonce.");
                    }

                    persistedEntries.set(key, Math.max(expiresAtMs, now + SIGNATURE_WINDOW_MS));
                },
            };
        }

        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const linkId = randomBytes(16).toString("hex");
        const body = new Uint8Array(0);
        const resolveLink = (id: string) =>
            id === linkId
                ? { callerPeerId: peerA.id, callerPublicKey: peerA.publicKey }
                : undefined;

        const beforeRestartStore = openSimulatedDurableStore(clock);

        // 1. Accept equal-timestamp request (+0s) and future-skewed request (+55s) before restart
        const eqReq = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            clock,
        });
        const futureReq = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            clock: fakeClock(clock.now() + 55_000),
        });

        verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: eqReq.headers,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink,
            replayCache: beforeRestartStore,
        });
        verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: futureReq.headers,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink,
            replayCache: beforeRestartStore,
        });

        // 2. Simulated restart at the EXACT same millisecond: BOTH equal-time and future-skewed replays MUST fail
        const afterRestartStore = openSimulatedDurableStore(clock);

        for (const replayed of [eqReq, futureReq]) {
            assert.throws(
                () =>
                    verifyPeerRequest({
                        method: "GET",
                        path: "/peer/v1/sessions",
                        headers: replayed.headers,
                        rawBody: body,
                        expectedTargetPeerId: peerB.id,
                        resolveLink,
                        replayCache: afterRestartStore,
                    }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY",
            );
        }

        // Normal caller with a fresh nonce succeeds seamlessly after restart
        const freshAfterRestart = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            clock,
        });
        const verifiedFresh = verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: freshAfterRestart.headers,
            rawBody: body,
            expectedTargetPeerId: peerB.id,
            resolveLink,
            replayCache: afterRestartStore,
        });

        assert.equal(verifiedFresh.nonce, freshAfterRestart.nonce);
    });
});

describe("signed peer responses (§C OPEN-4, rule 36)", () => {
    test("validates authentic response and refuses transplanted, modified, forged, or oversized responses", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const peerC = generateEphemeralPeerIdentity(clock);
        const linkId = randomBytes(16).toString("hex");
        const req = signPeerRequest({
            identity: peerA,
            targetPeerId: peerB.id,
            linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            clock,
        });
        const responseBody = Buffer.from(JSON.stringify({ sessions: [] }), "utf8");
        const res = signPeerResponse({
            identity: peerB,
            callerPeerId: peerA.id,
            linkId,
            requestNonce: req.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
            rawBody: responseBody,
            clock,
        });
        const verified = verifyPeerResponse({
            expectedResponderPeerId: peerB.id,
            expectedResponderPublicKey: peerB.publicKey,
            expectedCallerPeerId: peerA.id,
            expectedLinkId: linkId,
            expectedRequestNonce: req.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
            headers: res.headers,
            rawBody: responseBody,
            clock,
        });

        assert.equal(verified.status, 200);
        assert.equal(verified.requestNonce, req.nonce);

        // Response moved to another request nonce -> refused
        assert.throws(
            () =>
                verifyPeerResponse({
                    expectedResponderPeerId: peerB.id,
                    expectedResponderPublicKey: peerB.publicKey,
                    expectedCallerPeerId: peerA.id,
                    expectedLinkId: linkId,
                    expectedRequestNonce: "differentNonce1234567890123456",
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 200,
                    headers: res.headers,
                    rawBody: responseBody,
                    clock,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "RESPONSE_MISMATCH",
        );

        // Altered HTTP status -> refused
        assert.throws(
            () =>
                verifyPeerResponse({
                    expectedResponderPeerId: peerB.id,
                    expectedResponderPublicKey: peerB.publicKey,
                    expectedCallerPeerId: peerA.id,
                    expectedLinkId: linkId,
                    expectedRequestNonce: req.nonce,
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 201,
                    headers: res.headers,
                    rawBody: responseBody,
                    clock,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        // Altered response body -> refused before parsing
        assert.throws(
            () =>
                verifyPeerResponse({
                    expectedResponderPeerId: peerB.id,
                    expectedResponderPublicKey: peerB.publicKey,
                    expectedCallerPeerId: peerA.id,
                    expectedLinkId: linkId,
                    expectedRequestNonce: req.nonce,
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 200,
                    headers: res.headers,
                    rawBody: Buffer.from('{"sessions":["injected"]}', "utf8"),
                    clock,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "BODY_DIGEST_MISMATCH",
        );

        // Wrong signing key -> refused
        assert.throws(
            () =>
                verifyPeerResponse({
                    expectedResponderPeerId: peerB.id,
                    expectedResponderPublicKey: peerC.publicKey,
                    expectedCallerPeerId: peerA.id,
                    expectedLinkId: linkId,
                    expectedRequestNonce: req.nonce,
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 200,
                    headers: res.headers,
                    rawBody: responseBody,
                    clock,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        // Response carrying Set-Cookie -> refused
        assert.throws(
            () =>
                verifyPeerResponse({
                    expectedResponderPeerId: peerB.id,
                    expectedResponderPublicKey: peerB.publicKey,
                    expectedCallerPeerId: peerA.id,
                    expectedLinkId: linkId,
                    expectedRequestNonce: req.nonce,
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 200,
                    headers: { ...res.headers, "set-cookie": "pocket_auth=evil" },
                    rawBody: responseBody,
                    clock,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "CREDENTIALS_FORBIDDEN",
        );

        // Oversized response (> 4 MiB cap) -> refused before signature/parsing (rule 43)
        assert.throws(
            () =>
                verifyPeerResponse({
                    expectedResponderPeerId: peerB.id,
                    expectedResponderPublicKey: peerB.publicKey,
                    expectedCallerPeerId: peerA.id,
                    expectedLinkId: linkId,
                    expectedRequestNonce: req.nonce,
                    method: "GET",
                    path: "/peer/v1/sessions",
                    status: 200,
                    headers: { ...res.headers, [PEER_RESPONSE_HEADER.bodySha256]: "0".repeat(64) },
                    rawBody: new Uint8Array(MAX_RESPONSE_BYTES + 1),
                    clock,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "SIZE_LIMIT" && err.status === 413,
        );
    });
});
