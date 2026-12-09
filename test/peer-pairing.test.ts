// M3 slice 1: untrusted vs unforgeably pinned descriptors, capability opt-in, P1 ceilings/presets,
// and human-only two-Pi-Pocket pairing state machine (rules 34, 35, 40, 44).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import { DOMAIN_PAIR_SIG_B, encodeCanonicalFrame } from "../src/server/peers/canonical.ts";
import {
    assertFenceCapability,
    assertNarrowedCeiling,
    assertPinnedDescriptor,
    buildPeerDescriptor,
    ceilingFromPreset,
    createPairRequest,
    generateEphemeralPeerIdentity,
    hasFenceCapability,
    MAX_PAIR_REQUEST_BYTES,
    PAIRING_MAX_FAILURES,
    PAIRING_MAX_TTL_MS,
    PAIRING_STRING_PREFIX,
    PairingAuthority,
    type PairResponsePayload,
    parsePairingString,
    parseUntrustedDescriptor,
    parseVerifiedSpendReply,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_OPTIONAL_LIMITS_V1,
    PEER_CAPABILITY_PAIR_V1,
    PEER_PROTOCOL_VERSION,
    type PeerCeiling,
    PeerProtocolError,
    pinPeerDescriptor,
    type PinnedPeerDescriptor,
    ReplayCache,
    signPeerRequest,
    signPeerResponse,
    type UntrustedPeerDescriptor,
    validatePeerCeiling,
    verifyEd25519Signature,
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
    };
}

describe("untrusted vs locally pinned descriptors and P1 ceilings", () => {
    test("default descriptor advertises no unimplemented features and requires unforgeable local pin", () => {
        const clock = fakeClock();
        const peerB = generateEphemeralPeerIdentity(clock);
        const peerC = generateEphemeralPeerIdentity(clock);
        const defaultWire = buildPeerDescriptor(peerB);

        // No app version string and no unimplemented sessions/events/fence capabilities by default
        assert.equal("version" in defaultWire, false);
        assert.equal("appVersion" in defaultWire, false);
        assert.deepEqual(defaultWire.capabilities, []);
        assert.equal(hasFenceCapability(defaultWire), false);
        assert.throws(
            () => assertFenceCapability(defaultWire),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "CAPABILITY_REQUIRED",
        );

        // Explicit opt-in advertises only requested capabilities
        const fencedWire = buildPeerDescriptor(peerB, [
            PEER_CAPABILITY_PAIR_V1,
            PEER_CAPABILITY_FENCE_V1,
        ]);

        assert.equal(hasFenceCapability(fencedWire), true);

        const untrusted = parseUntrustedDescriptor(Buffer.from(JSON.stringify(fencedWire), "utf8"));

        assert.equal(untrusted.trust, "untrusted");
        assert.equal(untrusted.fingerprint, peerB.fingerprint);

        // Rejects descriptor smuggling a version string (OPEN-2, rule 40)
        assert.throws(
            () =>
                parseUntrustedDescriptor(
                    Buffer.from(JSON.stringify({ ...fencedWire, version: "0.33.1" }), "utf8"),
                ),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // Rejects wrong fingerprint pin (rule 35)
        assert.throws(
            () => pinPeerDescriptor(untrusted, peerC.fingerprint, clock),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "FINGERPRINT_MISMATCH",
        );

        // Genuine pin succeeds
        const pinned = pinPeerDescriptor(untrusted, peerB.fingerprint, clock);

        assert.equal(pinned.trust, "pinned");
        assert.equal(pinned.pinnedAt, clock.now());
        assert.equal(assertPinnedDescriptor(pinned, peerB.fingerprint), pinned);

        // Forged plain objects with `trust: "pinned"` (including JSON round-trip) MUST be rejected
        const forgedSpread = { ...untrusted, trust: "pinned", pinnedAt: clock.now() };
        const forgedJson = JSON.parse(JSON.stringify(pinned)) as unknown;

        for (const forged of [forgedSpread, forgedJson]) {
            assert.throws(
                () => assertPinnedDescriptor(forged, peerB.fingerprint),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "UNPINNED_DESCRIPTOR",
            );
        }

        // Genuine pin checked against a different expected fingerprint fails with FINGERPRINT_MISMATCH
        assert.throws(
            () => assertPinnedDescriptor(pinned, peerC.fingerprint),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "FINGERPRINT_MISMATCH",
        );
    });

    test("ceilings enforce presets (approve off by default), allowAgents/approve narrowing, and block widening (rule 40)", () => {
        const watch = ceilingFromPreset("watch");
        const orchestrate = ceilingFromPreset("orchestrate", {
            folders: ["repo"],
            models: ["anthropic/claude-sonnet-4-5"],
            maxSpendUsd: 25,
        });
        const drive = ceilingFromPreset("drive", {
            folders: ["repo", "docs"],
            models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"],
            maxSpendUsd: 50,
        });
        const driveNoAgents = ceilingFromPreset("drive", {
            folders: ["repo"],
            models: ["anthropic/claude-sonnet-4-5"],
            allowAgents: false,
        });
        const driveWithApprove = ceilingFromPreset("drive", {
            folders: ["repo"],
            models: ["anthropic/claude-sonnet-4-5"],
            allowApprove: true,
        });

        assert.deepEqual(watch.scopes, ["list", "read"]);
        assert.equal(watch.scopes.includes("approve"), false);
        assert.equal(watch.maxRunningSessions, 0);
        assert.equal(watch.maxStartsPerHour, 0);
        assert.equal(watch.maxMessagesPerHour, 0);
        assert.equal(orchestrate.scopes.includes("approve"), false);
        assert.equal(orchestrate.maxRunningSessions, null);
        assert.equal(orchestrate.maxStartsPerHour, null);
        assert.equal(orchestrate.maxMessagesPerHour, null);
        assert.equal(drive.scopes.includes("approve"), false);
        assert.equal(drive.maxRunningSessions, null);
        assert.equal(drive.maxStartsPerHour, null);
        assert.equal(drive.maxMessagesPerHour, null);
        assert.equal(driveWithApprove.scopes.includes("approve"), true);
        assert.equal(watch.reach, "all");
        assert.equal(watch.allowAgents, false);
        assert.equal(orchestrate.reach, "own");
        assert.equal(orchestrate.allowAgents, true);
        assert.equal(drive.reach, "all");
        assert.equal(drive.allowAgents, true);
        assert.equal(driveNoAgents.allowAgents, false);

        // Explicit 0 and null are valid; negative, float, NaN, Infinity, string, undefined, and >1_000_000 fail closed.
        const zeroCapped = validatePeerCeiling({
            ...orchestrate,
            maxRunningSessions: 0,
            maxStartsPerHour: 0,
            maxMessagesPerHour: 0,
        });

        assert.equal(zeroCapped.maxRunningSessions, 0);
        assert.equal(zeroCapped.maxStartsPerHour, 0);
        assert.equal(zeroCapped.maxMessagesPerHour, 0);

        for (const bad of [
            -1,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            "4",
            undefined,
            1_000_001,
        ]) {
            assert.throws(
                () => validatePeerCeiling({ ...orchestrate, maxRunningSessions: bad }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
            );
            assert.throws(
                () => validatePeerCeiling({ ...orchestrate, maxStartsPerHour: bad }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
            );
            assert.throws(
                () => validatePeerCeiling({ ...orchestrate, maxMessagesPerHour: bad }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
            );
        }

        // Existing links without `approve` cannot widen to add `approve`; links WITH `approve` can narrow it off.
        assert.throws(
            () => assertNarrowedCeiling(drive, { ...drive, scopes: [...drive.scopes, "approve"] }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "CEILING_WIDENING",
        );
        const narrowedOffApprove = assertNarrowedCeiling(driveWithApprove, {
            ...driveWithApprove,
            scopes: driveWithApprove.scopes.filter((s) => s !== "approve"),
        });

        assert.equal(narrowedOffApprove.scopes.includes("approve"), false);
        assert.throws(
            () => validatePeerCeiling({ ...drive, scopes: [...drive.scopes, "exec"] }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.throws(
            () => validatePeerCeiling({ ...drive, allowAgents: "yes" }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        const narrowed = assertNarrowedCeiling(drive, {
            ...drive,
            scopes: ["list", "read"],
            reach: "own",
            folders: ["repo"],
            models: ["anthropic/claude-sonnet-4-5"],
            maxSpendUsd: 10,
            maxRunningSessions: 2,
            maxStartsPerHour: 5,
            maxMessagesPerHour: 30,
            allowAgents: false,
        });

        assert.equal(narrowed.reach, "own");
        assert.equal(narrowed.maxSpendUsd, 10);
        assert.equal(narrowed.allowAgents, false);

        const numericOrchestrate = ceilingFromPreset("orchestrate", {
            folders: ["repo"],
            models: ["anthropic/claude-sonnet-4-5"],
            maxSpendUsd: 25,
            maxRunningSessions: 4,
            maxStartsPerHour: 20,
            maxMessagesPerHour: 120,
        });

        // Narrowing from null -> explicit cap (including 0) is allowed.
        const narrowedFromNull = assertNarrowedCeiling(orchestrate, {
            ...orchestrate,
            maxRunningSessions: 4,
            maxStartsPerHour: 0,
            maxMessagesPerHour: 30,
        });

        assert.equal(narrowedFromNull.maxRunningSessions, 4);
        assert.equal(narrowedFromNull.maxStartsPerHour, 0);
        assert.equal(narrowedFromNull.maxMessagesPerHour, 30);

        const wideningCases: [typeof orchestrate, Record<string, unknown>][] = [
            [orchestrate, { ...orchestrate, reach: "all" }],
            [watch, { ...watch, scopes: ["list", "read", "stop"] }],
            [watch, { ...watch, allowAgents: true }],
            [watch, { ...watch, maxRunningSessions: null }],
            [watch, { ...watch, maxRunningSessions: 1 }],
            [driveNoAgents, { ...driveNoAgents, allowAgents: true }],
            [orchestrate, { ...orchestrate, folders: ["repo", "extra"] }],
            [
                orchestrate,
                { ...orchestrate, models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"] },
            ],
            [orchestrate, { ...orchestrate, maxSpendUsd: 30 }],
            [orchestrate, { ...orchestrate, maxSpendUsd: null }],
            [numericOrchestrate, { ...numericOrchestrate, maxRunningSessions: 5 }],
            [numericOrchestrate, { ...numericOrchestrate, maxRunningSessions: null }],
            [numericOrchestrate, { ...numericOrchestrate, maxStartsPerHour: 21 }],
            [numericOrchestrate, { ...numericOrchestrate, maxStartsPerHour: null }],
            [numericOrchestrate, { ...numericOrchestrate, maxMessagesPerHour: 121 }],
            [numericOrchestrate, { ...numericOrchestrate, maxMessagesPerHour: null }],
        ];

        for (const [base, widened] of wideningCases) {
            assert.throws(
                () => assertNarrowedCeiling(base, widened),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "CEILING_WIDENING",
            );
        }
    });
});

describe("human-only two-Pi-Pocket pairing state machine (rules 34 and 35)", () => {
    test("full end-to-end offline pairing, unforgeable pin enforcement, B-owner confirmation, and secret hygiene", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const authorityB = new PairingAuthority({
            identity: peerB,
            displayName: "Workstation",
            clock,
        });
        const ceiling = ceilingFromPreset("drive", {
            folders: ["workspace"],
            models: ["anthropic/claude-sonnet-4-5"],
            maxSpendUsd: 20,
        });
        const offer = authorityB.createOffer({
            endpoint: "https://workstation.tailnet.ts.net",
            ceiling,
            ttlMs: 10 * 60_000,
        });

        // Extract raw secret string ONLY for asserting it never leaks into any payload/log
        const rawPairingPayload = JSON.parse(
            Buffer.from(
                offer.pairingString.slice(PAIRING_STRING_PREFIX.length),
                "base64url",
            ).toString("utf8"),
        ) as { s: string };
        const rawSecretText = rawPairingPayload.s;

        assert.equal(JSON.stringify(offer.summary).includes(rawSecretText), false);
        assert.equal(JSON.stringify(authorityB.listOpenOffers()).includes(rawSecretText), false);
        assert.equal(inspect(authorityB, { depth: 5 }).includes(rawSecretText), false);

        const parsedPairing = parsePairingString(offer.pairingString);

        assert.equal(JSON.stringify(parsedPairing).includes(rawSecretText), false);
        assert.equal(inspect(parsedPairing, { depth: 5 }).includes(rawSecretText), false);

        const untrustedB = parseUntrustedDescriptor(
            Buffer.from(
                JSON.stringify(buildPeerDescriptor(peerB, [PEER_CAPABILITY_PAIR_V1])),
                "utf8",
            ),
        );

        // Both untrusted AND forged `trust: "pinned"` objects are rejected before creating any proof
        for (const fakePinned of [
            untrustedB,
            { ...untrustedB, trust: "pinned", pinnedAt: clock.now() },
        ]) {
            assert.throws(
                () =>
                    createPairRequest({
                        identityA: peerA,
                        parsedPairing,
                        pinnedDescriptorB: fakePinned as unknown as PinnedPeerDescriptor,
                        callerName: "Laptop",
                        clock,
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "UNPINNED_DESCRIPTOR",
            );
        }

        const pinnedB = pinPeerDescriptor(untrustedB, parsedPairing.fingerprint, clock);
        const {
            payload: reqPayload,
            rawBody: reqBytes,
            exchange,
        } = createPairRequest({
            identityA: peerA,
            parsedPairing,
            pinnedDescriptorB: pinnedB,
            callerName: "Laptop",
            clock,
        });

        assert.equal(Buffer.from(reqBytes).toString("utf8").includes(rawSecretText), false);
        assert.equal(JSON.stringify(exchange).includes(rawSecretText), false);
        assert.equal(inspect(exchange, { depth: 5 }).includes(rawSecretText), false);
        assert.equal(reqPayload.callerPeerId, peerA.id);
        assert.equal(reqPayload.targetPeerId, peerB.id);

        const redeemed = authorityB.redeemOffer(reqBytes);

        assert.equal(
            Buffer.from(redeemed.rawResponse).toString("utf8").includes(rawSecretText),
            false,
        );
        assert.equal(redeemed.pendingConfirmation.status, "pending_owner_confirmation");
        assert.equal(authorityB.listOpenOffers().length, 0);
        assert.equal(authorityB.listPendingConfirmations().length, 1);

        const pairedOnA = exchange.verifyResponse(redeemed.rawResponse, { clock });

        assert.equal(pairedOnA.linkId, redeemed.pendingConfirmation.linkId);
        assert.equal(pairedOnA.peerId, peerB.id);
        assert.equal(pairedOnA.peerName, "Workstation");
        assert.equal(pairedOnA.status, "awaiting_peer_owner_confirmation");
        assert.deepEqual(pairedOnA.ceiling, ceiling);
        assert.equal(exchange.consumed, true);

        // Exchange is strictly one-use
        assert.throws(
            () => exchange.verifyResponse(redeemed.rawResponse, { clock }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PAIRING_USED",
        );

        // B's owner confirms with wrong fingerprint -> rejected, still pending
        const wrongPeer = generateEphemeralPeerIdentity(clock);

        assert.throws(
            () =>
                authorityB.confirmPendingPairing(
                    redeemed.pendingConfirmation.linkId,
                    wrongPeer.fingerprint,
                ),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "FINGERPRINT_MISMATCH",
        );
        assert.equal(authorityB.listPendingConfirmations().length, 1);

        // B's owner confirms with A's real fingerprint -> link becomes active
        const confirmedOnB = authorityB.confirmPendingPairing(
            redeemed.pendingConfirmation.linkId,
            peerA.fingerprint,
        );

        assert.equal(confirmedOnB.status, "active");
        assert.equal(confirmedOnB.callerPeerId, peerA.id);
        assert.equal(authorityB.listPendingConfirmations().length, 0);

        // Cannot confirm twice
        assert.throws(
            () => authorityB.confirmPendingPairing(confirmedOnB.linkId, peerA.fingerprint),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "PENDING_CONFIRMATION_NOT_FOUND",
        );

        // Exchange a signed request + signed response using the confirmed link
        const replayCacheB = new ReplayCache({ clock });
        const signedReq = signPeerRequest({
            identity: peerA,
            targetPeerId: pairedOnA.peerId,
            linkId: pairedOnA.linkId,
            role: "person",
            method: "GET",
            path: "/peer/v1/sessions",
            clock,
        });
        const verifiedReq = verifyPeerRequest({
            method: "GET",
            path: "/peer/v1/sessions",
            headers: signedReq.headers,
            rawBody: new Uint8Array(0),
            expectedTargetPeerId: peerB.id,
            resolveLink: (id) =>
                id === confirmedOnB.linkId
                    ? {
                          callerPeerId: confirmedOnB.callerPeerId,
                          callerPublicKey: confirmedOnB.callerPublicKey,
                      }
                    : undefined,
            replayCache: replayCacheB,
        });

        assert.equal(verifiedReq.callerPeerId, peerA.id);

        const bodyB = Buffer.from('{"sessions":[]}', "utf8");
        const signedRes = signPeerResponse({
            identity: peerB,
            callerPeerId: verifiedReq.callerPeerId,
            linkId: verifiedReq.linkId,
            requestNonce: verifiedReq.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
            rawBody: bodyB,
            clock,
        });
        const verifiedRes = verifyPeerResponse({
            expectedResponderPeerId: pairedOnA.peerId,
            expectedResponderPublicKey: pairedOnA.publicKey,
            expectedCallerPeerId: peerA.id,
            expectedLinkId: pairedOnA.linkId,
            expectedRequestNonce: signedReq.nonce,
            method: "GET",
            path: "/peer/v1/sessions",
            status: 200,
            headers: signedRes.headers,
            rawBody: bodyB,
            clock,
        });

        assert.equal(verifiedRes.status, 200);
    });

    test("enforces one-time use, <=15m expiry, restart clear, and 5-strike invalidation (rule 35)", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const authorityB = new PairingAuthority({
            identity: peerB,
            displayName: "Server B",
            clock,
        });
        const ceiling = ceilingFromPreset("watch");

        assert.throws(
            () =>
                authorityB.createOffer({
                    endpoint: "https://server-b.example.com",
                    ceiling,
                    ttlMs: PAIRING_MAX_TTL_MS + 1,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        const pinnedB = pinPeerDescriptor(
            parseUntrustedDescriptor(buildPeerDescriptor(peerB)),
            peerB.fingerprint,
            clock,
        );

        // 1. One-time use
        const offer1 = authorityB.createOffer({
            endpoint: "https://server-b.example.com",
            ceiling,
        });
        const parsed1 = parsePairingString(offer1.pairingString);
        const req1a = createPairRequest({
            identityA: peerA,
            parsedPairing: parsed1,
            pinnedDescriptorB: pinnedB,
            callerName: "Laptop",
            clock,
        });

        authorityB.redeemOffer(req1a.rawBody);

        const req1b = createPairRequest({
            identityA: peerA,
            parsedPairing: parsed1,
            pinnedDescriptorB: pinnedB,
            callerName: "Laptop",
            clock,
        });

        assert.throws(
            () => authorityB.redeemOffer(req1b.rawBody),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PAIRING_USED" &&
                err.status === 401,
        );

        // 2. Expiry
        const offer2 = authorityB.createOffer({
            endpoint: "https://server-b.example.com",
            ceiling,
            ttlMs: 5 * 60_000,
        });
        const parsed2 = parsePairingString(offer2.pairingString);

        clock.advance(5 * 60_000 + 1);

        const req2 = createPairRequest({
            identityA: peerA,
            parsedPairing: parsed2,
            pinnedDescriptorB: pinnedB,
            callerName: "Laptop",
            clock,
        });

        assert.throws(
            () => authorityB.redeemOffer(req2.rawBody),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PAIRING_EXPIRED" &&
                err.status === 401,
        );

        // 3. 5-strike invalidation
        const offer3 = authorityB.createOffer({
            endpoint: "https://server-b.example.com",
            ceiling,
        });
        const parsed3 = parsePairingString(offer3.pairingString);
        const realReq3 = createPairRequest({
            identityA: peerA,
            parsedPairing: parsed3,
            pinnedDescriptorB: pinnedB,
            callerName: "Laptop",
            clock,
        });

        for (let attempt = 0; attempt < PAIRING_MAX_FAILURES; attempt += 1) {
            const badBody = Buffer.from(
                JSON.stringify({
                    ...realReq3.payload,
                    hmacA: randomBytes(32).toString("base64url"),
                }),
                "utf8",
            );

            assert.throws(
                () => authorityB.redeemOffer(badBody),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_HMAC" &&
                    err.status === 401,
            );
        }

        // 6th attempt using the REAL secret and valid signature MUST fail with PAIRING_INVALIDATED
        assert.throws(
            () => authorityB.redeemOffer(realReq3.rawBody),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PAIRING_INVALIDATED" &&
                err.status === 401,
        );

        // 4. Restart simulation clears volatile secrets and pending confirmations
        const offer4 = authorityB.createOffer({
            endpoint: "https://server-b.example.com",
            ceiling,
        });
        const parsed4 = parsePairingString(offer4.pairingString);
        const req4 = createPairRequest({
            identityA: peerA,
            parsedPairing: parsed4,
            pinnedDescriptorB: pinnedB,
            callerName: "Laptop",
            clock,
        });

        authorityB.clearAllVolatileState();
        assert.equal(authorityB.listPendingConfirmations().length, 0);
        assert.throws(
            () => authorityB.redeemOffer(req4.rawBody),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PAIRING_NOT_FOUND" &&
                err.status === 401,
        );
    });

    test("rejects forged signatures, tampered responses, self-pairing, oversized bodies, and capacity overflow", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const authorityB = new PairingAuthority({
            identity: peerB,
            displayName: "Server B",
            clock,
            maxActiveOffers: 2,
            maxPendingConfirmations: 1,
            confirmTtlMs: 60_000,
        });
        const ceiling = ceilingFromPreset("orchestrate");
        const pinnedB = pinPeerDescriptor(
            parseUntrustedDescriptor(buildPeerDescriptor(peerB)),
            peerB.fingerprint,
            clock,
        );

        assert.throws(
            () => authorityB.redeemOffer(new Uint8Array(MAX_PAIR_REQUEST_BYTES + 1)),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "SIZE_LIMIT" && err.status === 413,
        );

        const selfOffer = authorityB.createOffer({
            endpoint: "https://server-b.example.com",
            ceiling,
        });
        const selfParsed = parsePairingString(selfOffer.pairingString);

        assert.throws(
            () =>
                createPairRequest({
                    identityA: peerB,
                    parsedPairing: selfParsed,
                    pinnedDescriptorB: pinnedB,
                    callerName: "Self",
                    clock,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "SELF_PAIRING",
        );

        const validReq = createPairRequest({
            identityA: peerA,
            parsedPairing: selfParsed,
            pinnedDescriptorB: pinnedB,
            callerName: "Laptop",
            clock,
        });
        const tamperedNameBody = Buffer.from(
            JSON.stringify({ ...validReq.payload, callerName: "Impostor" }),
            "utf8",
        );

        assert.throws(
            () => authorityB.redeemOffer(tamperedNameBody),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "INVALID_SIGNATURE" &&
                err.status === 401,
        );

        assert.throws(
            () =>
                authorityB.redeemOffer(validReq.rawBody, {
                    headers: { authorization: "Bearer owner-secret" },
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "CREDENTIALS_FORBIDDEN",
        );

        const redeemed = authorityB.redeemOffer(validReq.rawBody);
        const tamperedResponse = Buffer.from(
            JSON.stringify({
                ...redeemed.response,
                ceiling: { ...redeemed.response.ceiling, reach: "all" },
            }),
            "utf8",
        );

        assert.throws(
            () => validReq.exchange.verifyResponse(tamperedResponse, { clock }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );

        clock.advance(60_001);
        assert.throws(
            () => authorityB.confirmPendingPairing(redeemed.pendingConfirmation.linkId),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PENDING_CONFIRMATION_EXPIRED" &&
                err.status === 401,
        );

        authorityB.createOffer({ endpoint: "https://server-b.example.com", ceiling });
        authorityB.createOffer({ endpoint: "https://server-b.example.com", ceiling });
        assert.throws(
            () => authorityB.createOffer({ endpoint: "https://server-b.example.com", ceiling }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PAIRING_CAPACITY",
        );

        const offerList = authorityB.listOpenOffers();

        assert.equal(offerList.length, 2);
        assert.equal(authorityB.revokeOffer(offerList[0]!.offerId), true);
        assert.equal(authorityB.listOpenOffers().length, 1);

        const peerC = generateEphemeralPeerIdentity(clock);
        const pinnedC = pinPeerDescriptor(
            parseUntrustedDescriptor(buildPeerDescriptor(peerC)) as UntrustedPeerDescriptor,
            peerC.fingerprint,
            clock,
        );
        const freshOffer = authorityB.createOffer({
            endpoint: "https://server-b.example.com",
            ceiling,
        });

        assert.throws(
            () =>
                createPairRequest({
                    identityA: peerA,
                    parsedPairing: parsePairingString(freshOffer.pairingString),
                    pinnedDescriptorB: pinnedC,
                    callerName: "Laptop",
                    clock,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "FINGERPRINT_MISMATCH",
        );
    });

    test("binds sandboxOnly into pairSigBFrame while preserving legacy ordinary link frame bytes and rejecting ceiling tampering", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const authorityB = new PairingAuthority({
            identity: peerB,
            displayName: "Workstation",
            clock,
        });
        const pinnedB = pinPeerDescriptor(
            parseUntrustedDescriptor(buildPeerDescriptor(peerB, [PEER_CAPABILITY_PAIR_V1])),
            peerB.fingerprint,
            clock,
        );
        const models = ["anthropic/claude-sonnet-4-5"];
        const ordinary = ceilingFromPreset("orchestrate", { models });
        const withWorktree = ceilingFromPreset("orchestrate", { models, allowWorktree: true });
        const withTransfer = ceilingFromPreset("orchestrate", { models, allowTransfer: true });
        const withWorktreeAndTransfer = ceilingFromPreset("orchestrate", {
            models,
            allowWorktree: true,
            allowTransfer: true,
        });
        const sandboxCeiling = ceilingFromPreset("orchestrate", { models, sandboxOnly: true });

        const canonicalSpend = (maxSpendUsd: number | null): string | null =>
            maxSpendUsd === null ? null : String(Math.round(maxSpendUsd * 1_000_000));

        const buildLegacySigBFrame = (
            response: PairResponsePayload,
            ceiling: PeerCeiling,
        ): Buffer =>
            encodeCanonicalFrame(DOMAIN_PAIR_SIG_B, [
                PEER_PROTOCOL_VERSION,
                response.offerId,
                response.linkId,
                response.targetPeerId,
                response.targetPublicKey,
                response.callerPeerId,
                response.callerPublicKey,
                response.targetName,
                response.nonceA,
                response.nonceB,
                response.timestampMs,
                Buffer.from(response.hmacB, "base64url"),
                ceiling.scopes,
                ceiling.reach,
                ceiling.folders,
                ceiling.models,
                canonicalSpend(ceiling.maxSpendUsd),
                ceiling.maxRunningSessions,
                ceiling.maxStartsPerHour,
                ceiling.maxMessagesPerHour,
                ceiling.allowAgents,
                ...(ceiling.allowWorktree === true ? [true] : []),
                ...(ceiling.allowTransfer === true ? ["allowTransfer", true] : []),
            ]);

        const buildSandboxSigBFrame = (
            response: PairResponsePayload,
            ceiling: PeerCeiling,
        ): Buffer =>
            encodeCanonicalFrame(DOMAIN_PAIR_SIG_B, [
                PEER_PROTOCOL_VERSION,
                response.offerId,
                response.linkId,
                response.targetPeerId,
                response.targetPublicKey,
                response.callerPeerId,
                response.callerPublicKey,
                response.targetName,
                response.nonceA,
                response.nonceB,
                response.timestampMs,
                Buffer.from(response.hmacB, "base64url"),
                ceiling.scopes,
                ceiling.reach,
                ceiling.folders,
                ceiling.models,
                canonicalSpend(ceiling.maxSpendUsd),
                ceiling.maxRunningSessions,
                ceiling.maxStartsPerHour,
                ceiling.maxMessagesPerHour,
                ceiling.allowAgents,
                ...(ceiling.allowWorktree === true ? [true] : []),
                ...(ceiling.allowTransfer === true ? ["allowTransfer", true] : []),
                ...(ceiling.sandboxOnly === true ? ["sandboxOnly", true] : []),
            ]);

        const redeemForCeiling = (ceiling: PeerCeiling) => {
            const offer = authorityB.createOffer({
                endpoint: "https://workstation.tailnet.ts.net",
                ceiling,
            });
            const req = createPairRequest({
                identityA: peerA,
                parsedPairing: parsePairingString(offer.pairingString),
                pinnedDescriptorB: pinnedB,
                callerName: "Laptop",
                clock,
            });
            const redeemed = authorityB.redeemOffer(req.rawBody);

            authorityB.rejectPendingPairing(redeemed.pendingConfirmation.linkId);

            return { exchange: req.exchange, redeemed };
        };

        // 1. Legacy/ordinary links without sandboxOnly preserve exact canonical pairSigBFrame bytes.
        for (const legacyCeiling of [
            ordinary,
            withWorktree,
            withTransfer,
            withWorktreeAndTransfer,
        ]) {
            const { exchange, redeemed } = redeemForCeiling(legacyCeiling);
            const legacyFrame = buildLegacySigBFrame(redeemed.response, legacyCeiling);

            assert.equal(
                verifyEd25519Signature(peerB.publicKey, legacyFrame, redeemed.response.sigB),
                true,
            );

            const verified = exchange.verifyResponse(redeemed.rawResponse, { clock });

            assert.deepEqual(verified.ceiling, legacyCeiling);
            assert.equal(verified.ceiling.sandboxOnly, undefined);
        }

        // 2. Valid pairing with sandboxOnly: true succeeds and binds the named optional field.
        {
            const { exchange, redeemed } = redeemForCeiling(sandboxCeiling);
            const legacyWithoutSandbox = buildLegacySigBFrame(redeemed.response, ordinary);
            const expectedSandboxFrame = buildSandboxSigBFrame(redeemed.response, sandboxCeiling);

            assert.equal(
                verifyEd25519Signature(
                    peerB.publicKey,
                    legacyWithoutSandbox,
                    redeemed.response.sigB,
                ),
                false,
            );
            assert.equal(
                verifyEd25519Signature(
                    peerB.publicKey,
                    expectedSandboxFrame,
                    redeemed.response.sigB,
                ),
                true,
            );

            const verified = exchange.verifyResponse(redeemed.rawResponse, { clock });

            assert.deepEqual(verified.ceiling, sandboxCeiling);
            assert.equal(verified.ceiling.sandboxOnly, true);
        }

        // 3. Divergent sandboxOnly / allowWorktree / allowTransfer ceiling mutations fail closed.
        const tamperCases: [PeerCeiling, Record<string, unknown>][] = [
            // Strip sandboxOnly: true -> omitted
            [sandboxCeiling, { ...ordinary }],
            // Mutate sandboxOnly: true -> false
            [sandboxCeiling, { ...ordinary, sandboxOnly: false }],
            // Inject sandboxOnly: true on an ordinary link
            [ordinary, { ...sandboxCeiling }],
            // Cross-field collision checks between sandboxOnly and allowWorktree / allowTransfer
            [sandboxCeiling, { ...withWorktree }],
            [sandboxCeiling, { ...withTransfer }],
            [sandboxCeiling, { ...withWorktreeAndTransfer }],
            [withWorktree, { ...sandboxCeiling }],
            [withTransfer, { ...sandboxCeiling }],
            [withWorktreeAndTransfer, { ...sandboxCeiling }],
        ];

        for (const [signedCeiling, tamperedCeiling] of tamperCases) {
            const { exchange, redeemed } = redeemForCeiling(signedCeiling);
            const tamperedResponse = Buffer.from(
                JSON.stringify({
                    ...redeemed.response,
                    ceiling: tamperedCeiling,
                }),
                "utf8",
            );

            assert.throws(
                () => exchange.verifyResponse(tamperedResponse, { clock }),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
            );
        }
    });

    test("optional limits backward compatibility: numeric legacy B, null new B, old strict fail-closed validator, and spend reply parsing", () => {
        const clock = fakeClock();
        const peerA = generateEphemeralPeerIdentity(clock);
        const peerB = generateEphemeralPeerIdentity(clock);
        const authorityB = new PairingAuthority({
            identity: peerB,
            displayName: "CompatPeer",
            clock,
        });

        // 1. New A pairs cleanly with an Old-style numeric B ceiling (4/20/120); sigB matches legacy frame.
        const legacyNumericCeiling = ceilingFromPreset("drive", {
            folders: ["App"],
            models: ["anthropic/claude-sonnet-4-5"],
            maxRunningSessions: 4,
            maxStartsPerHour: 20,
            maxMessagesPerHour: 120,
        });
        const legacyDescB = pinPeerDescriptor(
            parseUntrustedDescriptor(
                buildPeerDescriptor(peerB, [PEER_CAPABILITY_FENCE_V1, PEER_CAPABILITY_PAIR_V1]),
            ),
            peerB.fingerprint,
            clock,
        );
        const legacyOffer = authorityB.createOffer({
            endpoint: "https://legacy-b.example.ts.net",
            ceiling: legacyNumericCeiling,
        });
        const legacyParsed = parsePairingString(legacyOffer.pairingString);
        const legacyCreated = createPairRequest({
            identityA: peerA,
            callerName: "HomeA",
            parsedPairing: legacyParsed,
            pinnedDescriptorB: legacyDescB,
            clock,
        });
        const legacyRedeemed = authorityB.redeemOffer(legacyCreated.rawBody);
        const legacyVerified = legacyCreated.exchange.verifyResponse(legacyRedeemed.rawResponse, {
            clock,
        });

        assert.equal(legacyVerified.ceiling.maxRunningSessions, 4);
        assert.equal(legacyVerified.ceiling.maxStartsPerHour, 20);
        assert.equal(legacyVerified.ceiling.maxMessagesPerHour, 120);
        legacyParsed.dispose();

        // 2. New A pairs cleanly with New B optional null limits; sigB binds null distinctly from 0.
        const optionalNullCeiling = ceilingFromPreset("drive", {
            folders: ["App"],
            models: ["anthropic/claude-sonnet-4-5"],
        });
        const newDescB = pinPeerDescriptor(
            parseUntrustedDescriptor(
                buildPeerDescriptor(peerB, [
                    PEER_CAPABILITY_FENCE_V1,
                    PEER_CAPABILITY_OPTIONAL_LIMITS_V1,
                    PEER_CAPABILITY_PAIR_V1,
                ]),
            ),
            peerB.fingerprint,
            clock,
        );
        const newOffer = authorityB.createOffer({
            endpoint: "https://new-b.example.ts.net",
            ceiling: optionalNullCeiling,
        });
        const newParsed = parsePairingString(newOffer.pairingString);
        const newCreated = createPairRequest({
            identityA: peerA,
            callerName: "HomeA",
            parsedPairing: newParsed,
            pinnedDescriptorB: newDescB,
            clock,
        });
        const newRedeemed = authorityB.redeemOffer(newCreated.rawBody);
        const newVerified = newCreated.exchange.verifyResponse(newRedeemed.rawResponse, { clock });

        assert.equal(newVerified.ceiling.maxRunningSessions, null);
        assert.equal(newVerified.ceiling.maxStartsPerHour, null);
        assert.equal(newVerified.ceiling.maxMessagesPerHour, null);

        // Tampering null -> 0 in signed response fails closed with INVALID_SIGNATURE.
        const tamperOffer = authorityB.createOffer({
            endpoint: "https://new-b.example.ts.net",
            ceiling: optionalNullCeiling,
        });
        const tamperParsed = parsePairingString(tamperOffer.pairingString);
        const tamperCreated = createPairRequest({
            identityA: peerA,
            callerName: "HomeA",
            parsedPairing: tamperParsed,
            pinnedDescriptorB: newDescB,
            clock,
        });
        const tamperRedeemed = authorityB.redeemOffer(tamperCreated.rawBody);
        const tamperedNullToZero = Buffer.from(
            JSON.stringify({
                ...tamperRedeemed.response,
                ceiling: {
                    ...tamperRedeemed.response.ceiling,
                    maxRunningSessions: 0,
                },
            }),
            "utf8",
        );

        assert.throws(
            () => tamperCreated.exchange.verifyResponse(tamperedNullToZero, { clock }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_SIGNATURE",
        );
        tamperParsed.dispose();
        newParsed.dispose();

        // 3. Old-style strict numeric validator rejects null ceilings fail-closed (never grants permission).
        function oldStrictNumericValidator(ceiling: Record<string, unknown>): void {
            for (const key of ["maxRunningSessions", "maxStartsPerHour", "maxMessagesPerHour"]) {
                const v = ceiling[key];

                if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
                    throw new PeerProtocolError("INVALID_INPUT", 400, `${key} must be an integer.`);
                }
            }
        }

        assert.doesNotThrow(() =>
            oldStrictNumericValidator(legacyNumericCeiling as unknown as Record<string, unknown>),
        );
        assert.throws(
            () =>
                oldStrictNumericValidator(
                    optionalNullCeiling as unknown as Record<string, unknown>,
                ),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // 4. GET /peer/v1/spend codec parses BOTH legacy numeric caps and new null caps cleanly.
        const parsedLegacySpend = parseVerifiedSpendReply(
            Buffer.from(
                JSON.stringify({
                    observedSpendUsd: 1.25,
                    maxSpendUsd: 10,
                    runningSessions: 2,
                    maxRunningSessions: 4,
                    startsInHour: 5,
                    maxStartsPerHour: 20,
                    messagesInHour: 12,
                    maxMessagesPerHour: 120,
                    observedAt: clock.now(),
                }),
                "utf8",
            ),
        );

        assert.equal(parsedLegacySpend.maxRunningSessions, 4);
        assert.equal(parsedLegacySpend.maxStartsPerHour, 20);
        assert.equal(parsedLegacySpend.maxMessagesPerHour, 120);

        const parsedNullSpend = parseVerifiedSpendReply(
            Buffer.from(
                JSON.stringify({
                    observedSpendUsd: 0.5,
                    maxSpendUsd: null,
                    runningSessions: 7,
                    maxRunningSessions: null,
                    startsInHour: 25,
                    maxStartsPerHour: null,
                    messagesInHour: 150,
                    maxMessagesPerHour: null,
                    observedAt: clock.now(),
                }),
                "utf8",
            ),
        );

        assert.equal(parsedNullSpend.runningSessions, 7);
        assert.equal(parsedNullSpend.maxRunningSessions, null);
        assert.equal(parsedNullSpend.startsInHour, 25);
        assert.equal(parsedNullSpend.maxStartsPerHour, null);
        assert.equal(parsedNullSpend.messagesInHour, 150);
        assert.equal(parsedNullSpend.maxMessagesPerHour, null);

        // Invalid spend caps (negative or string) still fail closed.
        assert.throws(
            () =>
                parseVerifiedSpendReply(
                    Buffer.from(
                        JSON.stringify({
                            observedSpendUsd: 0,
                            maxSpendUsd: null,
                            runningSessions: 0,
                            maxRunningSessions: -1,
                            startsInHour: 0,
                            maxStartsPerHour: null,
                            messagesInHour: 0,
                            maxMessagesPerHour: null,
                            observedAt: clock.now(),
                        }),
                        "utf8",
                    ),
                ),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
    });
});
