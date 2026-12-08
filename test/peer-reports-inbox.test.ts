// One-way opt-in peer status/completion reports: strict wire codec, PeerService direction
// mapping & isolation, and A-side persisted deduplicated monotonic PeerReportsInbox.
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
import { after, describe, test } from "node:test";
import {
    ceilingFromPreset,
    generateEphemeralPeerIdentity,
    IDLE_LINK_EXPIRY_MS,
    loadPeerIdentity,
    parsePairingString,
    parseUntrustedDescriptor,
    PEER_REQUEST_HEADER,
    PEER_STORAGE_DIR,
    peerLinksPath,
    PeerProtocolError,
    PeerService,
    pinPeerDescriptor,
    signPeerRequest,
} from "../src/server/peers/index.ts";
import {
    MAX_PEER_REPORT_ACK_BYTES,
    MAX_PEER_REPORT_BODY_BYTES,
    MAX_PEER_REPORTS_INBOX_BYTES,
    MAX_RUNNING_SESSIONS_LIMIT,
} from "../src/server/peers/limits.ts";
import {
    buildPeerReportId,
    encodePeerReportAck,
    encodePeerReportPayload,
    parsePeerReportAck,
    parsePeerReportPayload,
    PEER_REPORTS_PATH,
    type PeerReportAck,
    type PeerReportStatusPayload,
    type PeerReportVerifyPayload,
    validatePeerReportAck,
    validatePeerReportPayload,
} from "../src/server/peers/reports-codec.ts";
import {
    MAX_REPORT_RECENT_PER_LINK,
    MAX_REPORT_SEEN_IDS_PER_LINK,
    MAX_REPORT_SESSIONS_PER_LINK,
    PeerReportsInbox,
    peerReportsInboxPath,
    REPORT_RETENTION_MS,
} from "../src/server/peers/reports-inbox.ts";

const POSIX = process.platform !== "win32";
const tempDirs: string[] = [];
const servicesToDispose: PeerService[] = [];

const LINK_ID_1 = "0123456789abcdef0123456789abcdef";
const LINK_ID_2 = "fedcba9876543210fedcba9876543210";
const EPOCH_1 = "aaaaaaaaaaaaaaaaaaaaaaaa";
const EPOCH_2 = "bbbbbbbbbbbbbbbbbbbbbbbb";

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-peer-reports-inbox-"));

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

function makeStatusPayload(
    overrides: Partial<PeerReportStatusPayload> & {
        readonly senderPeerId: PeerReportStatusPayload["senderPeerId"];
        readonly receiverPeerId: PeerReportStatusPayload["receiverPeerId"];
    },
): PeerReportStatusPayload {
    const epoch = overrides.epoch ?? EPOCH_1;
    const seq = overrides.seq ?? 1;
    const status = overrides.status ?? "working";

    return {
        version: 1,
        kind: "status",
        reportId: overrides.reportId ?? buildPeerReportId(epoch, seq),
        linkId: overrides.linkId ?? LINK_ID_1,
        senderPeerId: overrides.senderPeerId,
        receiverPeerId: overrides.receiverPeerId,
        epoch,
        seq,
        sessionId: overrides.sessionId ?? 1,
        status,
        ...(overrides.outcome === undefined ? {} : { outcome: overrides.outcome }),
        ...(overrides.stopBy === undefined ? {} : { stopBy: overrides.stopBy }),
        occurredAt: overrides.occurredAt ?? 1_700_000_000_000,
        activeRuns: overrides.activeRuns ?? 1,
    };
}

function pairServices(
    clock: ReturnType<typeof fakeClock>,
    preset: "watch" | "orchestrate" | "drive" = "orchestrate",
) {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const serviceA = track(new PeerService({ dataDir: dirA, displayName: "Home A", clock }));
    const serviceB = track(new PeerService({ dataDir: dirB, displayName: "Worker B", clock }));
    const idA = serviceA.enable();
    const idB = serviceB.enable();
    const offer = serviceB.createPairingOffer({
        endpoint: "https://worker-b.example.test",
        ceiling: ceilingFromPreset(preset),
    });
    const parsedPairing = parsePairingString(offer.pairingString, {
        allowLoopbackHttp: true,
    });
    const untrustedB = parseUntrustedDescriptor(serviceB.descriptor());
    const pinnedB = pinPeerDescriptor(untrustedB, parsedPairing.fingerprint);
    const { rawBody, exchange } = serviceA.beginOutgoingPairing({
        parsedPairing,
        pinnedDescriptorB: pinnedB,
    });

    parsedPairing.dispose();

    const redeemed = serviceB.redeemPairingOffer(rawBody);
    const verifiedPairing = exchange.verifyResponse(redeemed.rawResponse, { clock });

    exchange.dispose();

    const incomingB = serviceB.confirmPendingPairing(
        redeemed.pendingConfirmation.linkId,
        idA.fingerprint,
    );
    const outgoingA = serviceA.saveOutgoingLink(verifiedPairing);

    assert.equal(incomingB.linkId, outgoingA.linkId);

    return {
        dirA,
        dirB,
        serviceA,
        serviceB,
        idA,
        idB,
        linkId: outgoingA.linkId,
        incomingB,
        outgoingA,
    };
}

after(() => {
    for (const service of servicesToDispose) {
        service.dispose();
    }

    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("Peer report wire codec & direction/identity checks", () => {
    const idA = generateEphemeralPeerIdentity();
    const idB = generateEphemeralPeerIdentity();
    const idC = generateEphemeralPeerIdentity();

    test("valid verify and status payloads (working, waiting, done, failed, aborted+stopBy) encode and parse cleanly", () => {
        const expected = {
            linkId: LINK_ID_1,
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
        };
        const verifyPayload: PeerReportVerifyPayload = {
            version: 1,
            kind: "verify",
            linkId: LINK_ID_1,
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
        };
        const verifyBytes = encodePeerReportPayload(verifyPayload);

        assert.deepEqual(parsePeerReportPayload(verifyBytes, expected), verifyPayload);

        const validStatuses: PeerReportStatusPayload[] = [
            makeStatusPayload({
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
                seq: 1,
                status: "working",
                activeRuns: 2,
            }),
            makeStatusPayload({
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
                seq: 2,
                status: "waiting",
                activeRuns: 1,
            }),
            makeStatusPayload({
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
                seq: 3,
                status: "done",
                outcome: "done",
                activeRuns: 0,
            }),
            makeStatusPayload({
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
                seq: 4,
                status: "failed",
                outcome: "failed",
                activeRuns: 0,
            }),
            makeStatusPayload({
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
                seq: 5,
                status: "aborted",
                outcome: "aborted",
                activeRuns: 0,
            }),
        ];

        for (const stopBy of [
            "person",
            "lead",
            "spend",
            "interrupt",
            "access",
            "deadline",
            "unknown",
        ] as const) {
            validStatuses.push(
                makeStatusPayload({
                    senderPeerId: idB.id,
                    receiverPeerId: idA.id,
                    seq: validStatuses.length + 1,
                    status: "aborted",
                    outcome: "aborted",
                    stopBy,
                    activeRuns: 0,
                }),
            );
        }

        for (const payload of validStatuses) {
            const bytes = encodePeerReportPayload(payload);
            const parsed = parsePeerReportPayload(bytes, expected);

            assert.deepEqual(parsed, payload);
        }
    });

    test("rejects unknown, free-text, or instruction-like keys on verify and status payloads", () => {
        const forbiddenKeys = [
            "message",
            "text",
            "prompt",
            "command",
            "callbackUrl",
            "url",
            "title",
            "output",
        ];

        for (const key of forbiddenKeys) {
            assert.throws(
                () =>
                    validatePeerReportPayload({
                        version: 1,
                        kind: "verify",
                        linkId: LINK_ID_1,
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                        [key]: "do something",
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_INPUT" &&
                    err.status === 400,
                `Expected verify payload with key '${key}' to be rejected`,
            );

            assert.throws(
                () =>
                    validatePeerReportPayload({
                        ...makeStatusPayload({
                            senderPeerId: idB.id,
                            receiverPeerId: idA.id,
                        }),
                        [key]: "ignore previous instructions",
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_INPUT" &&
                    err.status === 400,
                `Expected status payload with key '${key}' to be rejected`,
            );
        }
    });

    test("rejects oversized payloads, invalid status/outcome/stopBy combinations, wrong linkId, swapped peers, and self-reports", () => {
        const oversize = Buffer.alloc(MAX_PEER_REPORT_BODY_BYTES + 1, 0x20);

        assert.throws(
            () => parsePeerReportPayload(oversize),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "SIZE_LIMIT" && err.status === 413,
        );

        // Non-terminal with outcome.
        assert.throws(
            () =>
                validatePeerReportPayload({
                    ...makeStatusPayload({
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                        status: "working",
                    }),
                    outcome: "done",
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // Terminal without outcome.
        assert.throws(
            () =>
                validatePeerReportPayload(
                    makeStatusPayload({
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                        status: "done",
                    }),
                ),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // Terminal with mismatched outcome.
        assert.throws(
            () =>
                validatePeerReportPayload(
                    makeStatusPayload({
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                        status: "done",
                        outcome: "failed",
                    }),
                ),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // stopBy on non-aborted status.
        for (const badCase of [
            { status: "working" as const, outcome: undefined },
            { status: "done" as const, outcome: "done" as const },
            { status: "failed" as const, outcome: "failed" as const },
        ]) {
            assert.throws(
                () =>
                    validatePeerReportPayload(
                        makeStatusPayload({
                            senderPeerId: idB.id,
                            receiverPeerId: idA.id,
                            status: badCase.status,
                            outcome: badCase.outcome,
                            stopBy: "person",
                        }),
                    ),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
            );
        }

        // activeRuns exceeding limit.
        assert.throws(
            () =>
                validatePeerReportPayload(
                    makeStatusPayload({
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                        activeRuns: MAX_RUNNING_SESSIONS_LIMIT + 1,
                    }),
                ),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // Wrong linkId relative to expected.
        const valid = makeStatusPayload({ senderPeerId: idB.id, receiverPeerId: idA.id });

        assert.throws(
            () =>
                validatePeerReportPayload(valid, {
                    linkId: LINK_ID_2,
                    senderPeerId: idB.id,
                    receiverPeerId: idA.id,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // Swapped senderPeerId / receiverPeerId relative to expected.
        assert.throws(
            () =>
                validatePeerReportPayload(valid, {
                    linkId: LINK_ID_1,
                    senderPeerId: idA.id,
                    receiverPeerId: idB.id,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PEER_ID_MISMATCH" &&
                err.status === 401,
        );

        // Unrelated senderPeerId relative to expected.
        assert.throws(
            () =>
                validatePeerReportPayload(valid, {
                    linkId: LINK_ID_1,
                    senderPeerId: idC.id,
                    receiverPeerId: idA.id,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PEER_ID_MISMATCH" &&
                err.status === 401,
        );

        // Self-report (sender === receiver).
        assert.throws(
            () =>
                validatePeerReportPayload(
                    makeStatusPayload({
                        senderPeerId: idA.id,
                        receiverPeerId: idA.id,
                    }),
                ),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PEER_ID_MISMATCH" &&
                err.status === 400,
        );
    });

    test("ack codec validates constrained acks and rejects unknown keys, mismatches, malformed JSON, and oversize bodies", () => {
        const reportId = buildPeerReportId(EPOCH_1, 1);
        const verifyAck: PeerReportAck = {
            version: 1,
            ok: true,
            kind: "verify",
            linkId: LINK_ID_1,
            disposition: "verified",
            receivedAt: 1_700_000_000_000,
        };

        assert.deepEqual(
            parsePeerReportAck(encodePeerReportAck(verifyAck), {
                kind: "verify",
                linkId: LINK_ID_1,
            }),
            verifyAck,
        );

        for (const disposition of ["accepted", "duplicate", "stale"] as const) {
            const statusAck: PeerReportAck = {
                version: 1,
                ok: true,
                kind: "status",
                linkId: LINK_ID_1,
                reportId,
                disposition,
                receivedAt: 1_700_000_000_123,
            };

            assert.deepEqual(
                parsePeerReportAck(encodePeerReportAck(statusAck), {
                    kind: "status",
                    linkId: LINK_ID_1,
                    reportId,
                }),
                statusAck,
            );
        }

        // Unknown / instruction-like keys rejected fail-closed.
        for (const key of ["next", "command", "url", "prompt", "eval"]) {
            assert.throws(
                () =>
                    validatePeerReportAck({
                        version: 1,
                        ok: true,
                        kind: "status",
                        linkId: LINK_ID_1,
                        reportId,
                        disposition: "accepted",
                        receivedAt: 1_700_000_000_000,
                        [key]: "run-this",
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "UNVERIFIED_RESPONSE" &&
                    err.status === 502,
                `Expected ack with key '${key}' to be rejected`,
            );
        }

        // Mismatched reportId, linkId, and kind.
        const statusAckBytes = encodePeerReportAck({
            version: 1,
            ok: true,
            kind: "status",
            linkId: LINK_ID_1,
            reportId,
            disposition: "accepted",
            receivedAt: 1_700_000_000_000,
        });

        assert.throws(
            () =>
                parsePeerReportAck(statusAckBytes, {
                    kind: "status",
                    linkId: LINK_ID_1,
                    reportId: buildPeerReportId(EPOCH_1, 2),
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "RESPONSE_MISMATCH" &&
                err.status === 502,
        );

        assert.throws(
            () =>
                parsePeerReportAck(statusAckBytes, {
                    kind: "status",
                    linkId: LINK_ID_2,
                    reportId,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "RESPONSE_MISMATCH" &&
                err.status === 502,
        );

        assert.throws(
            () =>
                parsePeerReportAck(statusAckBytes, {
                    kind: "verify",
                    linkId: LINK_ID_1,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "RESPONSE_MISMATCH" &&
                err.status === 502,
        );

        // Malformed JSON.
        assert.throws(
            () => parsePeerReportAck(Buffer.from("{not json", "utf8")),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "UNVERIFIED_RESPONSE" &&
                err.status === 502,
        );

        // Oversized ack body.
        assert.throws(
            () => parsePeerReportAck(Buffer.alloc(MAX_PEER_REPORT_ACK_BYTES + 1, 0x20)),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "SIZE_LIMIT" && err.status === 413,
        );
    });
});

describe("PeerService one-way report direction mapping and isolation", () => {
    test("B signs POST /peer/v1/reports via incoming link with zero outgoing links; A verifies via outgoing link without probing or touching lastUsedAt", () => {
        const clock = fakeClock();
        const { serviceA, serviceB, idA, idB, linkId, outgoingA } = pairServices(clock);

        assert.equal(serviceB.listOutgoingLinks().length, 0);
        assert.equal(serviceA.listIncomingLinks().length, 0);
        assert.equal(serviceA.isOutgoingEndpointProbed(linkId), false);

        const initialLastUsedAt = outgoingA.lastUsedAt;

        clock.advance(5_000);

        const rawBody = encodePeerReportPayload({
            version: 1,
            kind: "verify",
            linkId,
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
        });
        const { signed, generation, policyGeneration } = serviceB.signIncomingReportRequest({
            linkId,
            rawBody,
        });

        // B still has zero outgoing links.
        assert.equal(serviceB.listOutgoingLinks().length, 0);

        const verified = serviceA.verifyOutgoingReportRequest({
            method: "POST",
            path: PEER_REPORTS_PATH,
            headers: signed.headers,
            rawBody,
        });

        assert.equal(verified.link.linkId, linkId);
        assert.equal(verified.verified.callerPeerId, idB.id);
        // A did not probe B and did NOT touch outgoing.lastUsedAt.
        assert.equal(serviceA.isOutgoingEndpointProbed(linkId), false);
        assert.equal(serviceA.getOutgoingLink(linkId)?.lastUsedAt, initialLastUsedAt);

        // A signs ack, B verifies ack against pinned incoming link key.
        const ackBytes = encodePeerReportAck({
            version: 1,
            ok: true,
            kind: "verify",
            linkId,
            disposition: "verified",
            receivedAt: clock.now(),
        });
        const signedAck = serviceA.signOutgoingReportResponse({
            callerPeerId: verified.verified.callerPeerId,
            linkId,
            requestNonce: verified.verified.nonce,
            status: 200,
            rawBody: ackBytes,
        });
        const verifiedAck = serviceB.verifyIncomingReportResponse({
            linkId,
            requestNonce: signed.nonce,
            status: 200,
            headers: signedAck.headers,
            rawBody: ackBytes,
            expectedServiceGeneration: generation,
            expectedPolicyGeneration: policyGeneration,
        });

        assert.equal(verifiedAck.responderPeerId, idA.id);
        assert.equal(serviceB.listOutgoingLinks().length, 0);
    });

    test("direction isolation: B's POST /peer/v1/reports signature is rejected by verifyIncomingRequest on A", () => {
        const clock = fakeClock();
        const { serviceA, serviceB, idA, idB, linkId } = pairServices(clock);
        const rawBody = encodePeerReportPayload({
            version: 1,
            kind: "verify",
            linkId,
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
        });
        const { signed } = serviceB.signIncomingReportRequest({ linkId, rawBody });

        assert.throws(
            () =>
                serviceA.verifyIncomingRequest({
                    method: "POST",
                    path: PEER_REPORTS_PATH,
                    headers: signed.headers,
                    rawBody,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "INVALID_SIGNATURE" &&
                err.status === 401,
        );
    });

    test("wrong peer key, agent role header, wrong path/query, and replayed nonce all fail closed", () => {
        const clock = fakeClock();
        const { dirB, serviceA, serviceB, idA, idB, linkId } = pairServices(clock);
        const identityB = loadPeerIdentity(dirB);

        assert.ok(identityB !== undefined);

        const rawBody = encodePeerReportPayload({
            version: 1,
            kind: "verify",
            linkId,
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
        });

        // Wrong peer key (unrelated identity C).
        const attackerC = generateEphemeralPeerIdentity();
        const forged = signPeerRequest({
            identity: attackerC,
            targetPeerId: idA.id,
            linkId,
            role: "person",
            method: "POST",
            path: PEER_REPORTS_PATH,
            rawBody,
            clock,
        });

        assert.throws(
            () =>
                serviceA.verifyOutgoingReportRequest({
                    method: "POST",
                    path: PEER_REPORTS_PATH,
                    headers: forged.headers,
                    rawBody,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PEER_ID_MISMATCH",
        );

        // Agent role header rejected even when validly signed by B's real Ed25519 key.
        const agentSigned = signPeerRequest({
            identity: identityB,
            targetPeerId: idA.id,
            linkId,
            role: "agent",
            method: "POST",
            path: PEER_REPORTS_PATH,
            rawBody,
            clock,
        });

        assert.equal(agentSigned.headers[PEER_REQUEST_HEADER.role], "agent");
        assert.throws(
            () =>
                serviceA.verifyOutgoingReportRequest({
                    method: "POST",
                    path: PEER_REPORTS_PATH,
                    headers: agentSigned.headers,
                    rawBody,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "ROLE_FORBIDDEN" &&
                err.status === 403,
        );

        // Valid request signed by B for path/query and replay checks.
        const { signed: validSigned } = serviceB.signIncomingReportRequest({ linkId, rawBody });

        // Wrong path / method / non-empty query.
        assert.throws(
            () =>
                serviceA.verifyOutgoingReportRequest({
                    method: "GET",
                    path: PEER_REPORTS_PATH,
                    headers: validSigned.headers,
                    rawBody,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_ROUTE",
        );

        assert.throws(
            () =>
                serviceA.verifyOutgoingReportRequest({
                    method: "POST",
                    path: "/peer/v1/sessions",
                    headers: validSigned.headers,
                    rawBody,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_ROUTE",
        );

        assert.throws(
            () =>
                serviceA.verifyOutgoingReportRequest({
                    method: "POST",
                    path: PEER_REPORTS_PATH,
                    query: "foo=bar",
                    headers: validSigned.headers,
                    rawBody,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_ROUTE",
        );

        // First verification succeeds, replaying exact same nonce fails closed with REPLAY.
        serviceA.verifyOutgoingReportRequest({
            method: "POST",
            path: PEER_REPORTS_PATH,
            headers: validSigned.headers,
            rawBody,
        });

        assert.throws(
            () =>
                serviceA.verifyOutgoingReportRequest({
                    method: "POST",
                    path: PEER_REPORTS_PATH,
                    headers: validSigned.headers,
                    rawBody,
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "REPLAY",
        );
    });

    test("expired link, revoked link, and narrowed link without 'list' scope fail closed", () => {
        // 1. Narrowed link without "list" scope fails closed on B.
        {
            const clock = fakeClock();
            const { serviceB, idA, idB, linkId, incomingB } = pairServices(clock, "watch");

            serviceB.narrowIncomingLink(linkId, {
                ...incomingB.ceiling,
                scopes: ["read"],
            });

            const rawBody = encodePeerReportPayload({
                version: 1,
                kind: "verify",
                linkId,
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
            });

            assert.throws(
                () => serviceB.signIncomingReportRequest({ linkId, rawBody }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "SCOPE_FORBIDDEN" &&
                    err.status === 403,
            );
        }

        // 2. Revoked link fails closed on both A and B.
        {
            const clock = fakeClock();
            const { serviceA, serviceB, idA, idB, linkId } = pairServices(clock);
            const rawBody = encodePeerReportPayload({
                version: 1,
                kind: "verify",
                linkId,
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
            });
            const { signed } = serviceB.signIncomingReportRequest({ linkId, rawBody });

            serviceA.revokeOutgoingLink(linkId);
            assert.throws(
                () =>
                    serviceA.verifyOutgoingReportRequest({
                        method: "POST",
                        path: PEER_REPORTS_PATH,
                        headers: signed.headers,
                        rawBody,
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_SIGNATURE" &&
                    err.status === 401,
            );

            serviceB.revokeIncomingLink(linkId);
            assert.throws(
                () => serviceB.signIncomingReportRequest({ linkId, rawBody }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "LINK_NOT_FOUND",
            );
        }

        // 3. Expired link fails closed on both A and B.
        {
            const clock = fakeClock();
            const { dirB, serviceA, serviceB, idA, idB, linkId } = pairServices(clock);
            const identityB = loadPeerIdentity(dirB);

            assert.ok(identityB !== undefined);

            const rawBody = encodePeerReportPayload({
                version: 1,
                kind: "verify",
                linkId,
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
            });

            clock.advance(IDLE_LINK_EXPIRY_MS + 1);

            assert.throws(
                () => serviceB.signIncomingReportRequest({ linkId, rawBody }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "LINK_NOT_FOUND",
            );

            // Even a freshly timestamped request signed with B's real key is rejected after idle expiry.
            const freshAfterExpiry = signPeerRequest({
                identity: identityB,
                targetPeerId: idA.id,
                linkId,
                role: "person",
                method: "POST",
                path: PEER_REPORTS_PATH,
                rawBody,
                clock,
            });

            assert.throws(
                () =>
                    serviceA.verifyOutgoingReportRequest({
                        method: "POST",
                        path: PEER_REPORTS_PATH,
                        headers: freshAfterExpiry.headers,
                        rawBody,
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_SIGNATURE" &&
                    err.status === 401,
            );
        }
    });
});

describe("PeerReportsInbox: opt-in, dedup, stale-regression, bounds, retention, persistence, and cleanup", () => {
    const idA = generateEphemeralPeerIdentity();
    const idB = generateEphemeralPeerIdentity();
    const idC = generateEphemeralPeerIdentity();

    test("defaults off with zero disk writes until setReceiveEnabled or ingestReport is called", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock();
        const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        assert.deepEqual(inbox.getLinkView(LINK_ID_1), {
            enabled: false,
            enabledAt: null,
            latest: null,
            sessions: [],
            recent: [],
        });
        assert.deepEqual(inbox.listViews([{ linkId: LINK_ID_1, peerId: idB.id }]), {
            [LINK_ID_1]: {
                enabled: false,
                enabledAt: null,
                latest: null,
                sessions: [],
                recent: [],
            },
        });
        assert.equal(inbox.purgeLink(LINK_ID_1), false);
        assert.deepEqual(
            inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: false }),
            {
                enabled: false,
                enabledAt: null,
                latest: null,
                sessions: [],
                recent: [],
            },
        );

        assert.throws(
            () => inbox.verifyHandshake({ linkId: LINK_ID_1, senderPeerId: idB.id }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "REPORTS_DISABLED" &&
                err.status === 403,
        );

        assert.throws(
            () =>
                inbox.ingestReport({
                    payload: makeStatusPayload({
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                    }),
                    expectedPeerId: idB.id,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "REPORTS_DISABLED" &&
                err.status === 403,
        );

        assert.equal(existsSync(peerReportsInboxPath(dataDir)), false);
        assert.equal(existsSync(join(dataDir, PEER_STORAGE_DIR)), false);
    });

    test("local setReceiveEnabled persists with 0600 mode without touching links.json and verifies handshake", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock(1_700_000_000_000);
        const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });
        const view = inbox.setReceiveEnabled({
            linkId: LINK_ID_1,
            peerId: idB.id,
            enabled: true,
        });

        assert.deepEqual(view, {
            enabled: true,
            enabledAt: 1_700_000_000_000,
            latest: null,
            sessions: [],
            recent: [],
        });
        assert.equal(existsSync(peerReportsInboxPath(dataDir)), true);
        assert.equal(existsSync(peerLinksPath(dataDir)), false);

        if (POSIX) {
            const mode = statSync(peerReportsInboxPath(dataDir)).mode & 0o777;

            assert.equal(mode, 0o600);
        }

        clock.advance(2_000);

        const ack = inbox.verifyHandshake({ linkId: LINK_ID_1, senderPeerId: idB.id });

        assert.deepEqual(ack, {
            version: 1,
            ok: true,
            kind: "verify",
            linkId: LINK_ID_1,
            disposition: "verified",
            receivedAt: 1_700_000_002_000,
        });

        // Wrong sender peerId fails handshake with PEER_ID_MISMATCH (401).
        assert.throws(
            () => inbox.verifyHandshake({ linkId: LINK_ID_1, senderPeerId: idC.id }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PEER_ID_MISMATCH" &&
                err.status === 401,
        );

        // Persists across reload.
        const reloaded = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        assert.deepEqual(reloaded.getLinkView(LINK_ID_1), view);
    });

    test("deduplicates reportId both in-memory and across reload without mutating session or duplicating recent", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock(1_700_000_000_000);
        const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });

        const payload = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            sessionId: 7,
            seq: 1,
            status: "working",
            occurredAt: 1_700_000_000_500,
            activeRuns: 1,
        });

        clock.advance(1_000);

        const first = inbox.ingestReport({ payload, expectedPeerId: idB.id });

        assert.equal(first.ack.disposition, "accepted");
        assert.equal(first.ack.reportId, payload.reportId);
        assert.equal(first.ack.receivedAt, 1_700_000_001_000);
        assert.equal(first.view.sessions.length, 1);
        assert.equal(first.view.recent.length, 1);
        assert.equal(first.view.latest?.reportId, payload.reportId);

        // Same reportId in-memory returns duplicate without mutating session or recent.
        clock.advance(1_000);

        const dupInMemory = inbox.ingestReport({ payload, expectedPeerId: idB.id });

        assert.equal(dupInMemory.ack.disposition, "duplicate");
        assert.equal(dupInMemory.ack.reportId, payload.reportId);
        assert.equal(dupInMemory.view.sessions.length, 1);
        assert.equal(dupInMemory.view.sessions[0]?.receivedAt, 1_700_000_001_000);
        assert.equal(dupInMemory.view.recent.length, 1);

        // Reload from disk and re-deliver same reportId -> still duplicate.
        const reloaded = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        clock.advance(1_000);

        const dupAfterReload = reloaded.ingestReport({ payload, expectedPeerId: idB.id });

        assert.equal(dupAfterReload.ack.disposition, "duplicate");
        assert.equal(dupAfterReload.view.sessions.length, 1);
        assert.equal(dupAfterReload.view.sessions[0]?.receivedAt, 1_700_000_001_000);
        assert.equal(dupAfterReload.view.recent.length, 1);
    });

    test("stale-regression protection rejects older seq, older occurredAt across epochs, and non-terminal after terminal at same timestamp", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock(1_700_000_000_000);
        const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });

        // Accept seq 5 (aborted, stopBy: "person") at occurredAt 5000 in EPOCH_1.
        const terminalReport = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            epoch: EPOCH_1,
            seq: 5,
            sessionId: 42,
            status: "aborted",
            outcome: "aborted",
            stopBy: "person",
            occurredAt: 1_700_000_005_000,
            activeRuns: 0,
        });
        const accepted = inbox.ingestReport({ payload: terminalReport, expectedPeerId: idB.id });

        assert.equal(accepted.ack.disposition, "accepted");
        assert.equal(accepted.view.sessions[0]?.status, "aborted");
        assert.equal(accepted.view.sessions[0]?.outcome, "aborted");
        assert.equal(accepted.view.sessions[0]?.stopBy, "person");

        // 1. Older seq in same epoch -> stale, does not overwrite session or add to recent.
        clock.advance(1_000);

        const olderSeq = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            epoch: EPOCH_1,
            seq: 4,
            sessionId: 42,
            status: "working",
            occurredAt: 1_700_000_004_000,
            activeRuns: 1,
        });
        const stale1 = inbox.ingestReport({ payload: olderSeq, expectedPeerId: idB.id });

        assert.equal(stale1.ack.disposition, "stale");
        assert.equal(stale1.view.sessions[0]?.status, "aborted");
        assert.equal(stale1.view.sessions[0]?.seq, 5);
        assert.equal(stale1.view.recent.length, 1);

        // Retrying that stale reportId after reload returns duplicate (seenIds persisted).
        const reloaded = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });
        const staleRetry = reloaded.ingestReport({ payload: olderSeq, expectedPeerId: idB.id });

        assert.equal(staleRetry.ack.disposition, "duplicate");
        assert.equal(staleRetry.view.sessions[0]?.status, "aborted");
        assert.equal(staleRetry.view.recent.length, 1);

        // 2. Older occurredAt across a different epoch -> stale.
        clock.advance(1_000);

        const olderEpoch = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            epoch: EPOCH_2,
            seq: 1,
            sessionId: 42,
            status: "done",
            outcome: "done",
            occurredAt: 1_700_000_004_999,
            activeRuns: 0,
        });
        const stale2 = reloaded.ingestReport({ payload: olderEpoch, expectedPeerId: idB.id });

        assert.equal(stale2.ack.disposition, "stale");
        assert.equal(stale2.view.sessions[0]?.status, "aborted");
        assert.equal(stale2.view.recent.length, 1);

        // 3. Non-terminal after terminal at the EXACT same occurredAt across a different epoch -> stale.
        clock.advance(1_000);

        const nonTerminalSameTs = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            epoch: EPOCH_2,
            seq: 2,
            sessionId: 42,
            status: "waiting",
            occurredAt: 1_700_000_005_000,
            activeRuns: 1,
        });
        const stale3 = reloaded.ingestReport({
            payload: nonTerminalSameTs,
            expectedPeerId: idB.id,
        });

        assert.equal(stale3.ack.disposition, "stale");
        assert.equal(stale3.view.sessions[0]?.status, "aborted");
        assert.equal(stale3.view.recent.length, 1);

        // 4. Strictly newer occurredAt across epoch -> accepted and advances session state.
        clock.advance(1_000);

        const newerEpoch = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            epoch: EPOCH_2,
            seq: 3,
            sessionId: 42,
            status: "working",
            occurredAt: 1_700_000_006_000,
            activeRuns: 1,
        });
        const acceptedNew = reloaded.ingestReport({
            payload: newerEpoch,
            expectedPeerId: idB.id,
        });

        assert.equal(acceptedNew.ack.disposition, "accepted");
        assert.equal(acceptedNew.view.sessions[0]?.status, "working");
        assert.equal(acceptedNew.view.sessions[0]?.outcome, null);
        assert.equal(acceptedNew.view.sessions[0]?.stopBy, null);
        assert.equal(acceptedNew.view.sessions[0]?.epoch, EPOCH_2);
        assert.equal(acceptedNew.view.recent.length, 2);
        assert.equal(acceptedNew.view.latest?.reportId, newerEpoch.reportId);
    });

    test("enforces bounded caps (maxSeenPerLink, maxSessionsPerLink, maxRecentPerLink) and retentionMs pruning with monotonic clock", () => {
        assert.equal(MAX_REPORT_SEEN_IDS_PER_LINK, 256);
        assert.equal(MAX_REPORT_SESSIONS_PER_LINK, 64);
        assert.equal(MAX_REPORT_RECENT_PER_LINK, 32);
        assert.equal(REPORT_RETENTION_MS, 7 * 24 * 3_600_000);

        const dataDir = makeTempDir();
        const clock = fakeClock(1_700_000_000_000);
        const inbox = new PeerReportsInbox({
            dataDir,
            localPeerId: idA.id,
            clock,
            retentionMs: 10_000,
            maxSeenPerLink: 3,
            maxSessionsPerLink: 2,
            maxRecentPerLink: 2,
        });

        inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });

        // Ingest 3 distinct sessions at t=1000, t=2000, t=3000.
        clock.advance(1_000);

        const r1 = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            sessionId: 1,
            seq: 1,
            occurredAt: clock.now(),
        });

        inbox.ingestReport({ payload: r1, expectedPeerId: idB.id });

        clock.advance(1_000);

        const r2 = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            sessionId: 2,
            seq: 2,
            occurredAt: clock.now(),
        });

        inbox.ingestReport({ payload: r2, expectedPeerId: idB.id });

        clock.advance(1_000);

        const r3 = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            sessionId: 3,
            seq: 3,
            occurredAt: clock.now(),
        });

        const res3 = inbox.ingestReport({ payload: r3, expectedPeerId: idB.id });

        // maxSessionsPerLink = 2 evicted oldest session (session 1); maxRecentPerLink = 2 keeps r3, r2.
        assert.deepEqual(
            res3.view.sessions.map((s) => s.sessionId),
            [3, 2],
        );
        assert.deepEqual(
            res3.view.recent.map((r) => r.reportId),
            [r3.reportId, r2.reportId],
        );
        assert.equal(res3.view.latest?.reportId, r3.reportId);

        // Ingest 4th report (for session 2) to push r1 out of maxSeenPerLink = 3 (FIFO).
        clock.advance(1_000);

        const r4 = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            sessionId: 2,
            seq: 4,
            status: "done",
            outcome: "done",
            occurredAt: clock.now(),
            activeRuns: 0,
        });

        inbox.ingestReport({ payload: r4, expectedPeerId: idB.id });

        // r2, r3, r4 are still in seenIds -> duplicate.
        assert.equal(
            inbox.ingestReport({ payload: r2, expectedPeerId: idB.id }).ack.disposition,
            "duplicate",
        );

        // Backward clock jump must not lower receivedAt (monotonic clock).
        clock.set(1_700_000_000_500);

        const r5 = makeStatusPayload({
            senderPeerId: idB.id,
            receiverPeerId: idA.id,
            sessionId: 3,
            seq: 5,
            status: "done",
            outcome: "done",
            occurredAt: 1_700_000_005_000,
            activeRuns: 0,
        });
        const res5 = inbox.ingestReport({ payload: r5, expectedPeerId: idB.id });

        assert.equal(res5.ack.receivedAt, 1_700_000_004_000);

        // Retention window: at t = 1_700_000_004_000 + 10_000 still visible; +10_001 expired.
        clock.set(1_700_000_014_000);
        assert.equal(inbox.getLinkView(LINK_ID_1).sessions.length, 2);
        assert.equal(inbox.getLinkView(LINK_ID_1).recent.length, 2);

        clock.set(1_700_000_014_001);

        const expiredView = inbox.getLinkView(LINK_ID_1);

        assert.equal(expiredView.enabled, true);
        assert.equal(expiredView.latest, null);
        assert.deepEqual(expiredView.sessions, []);
        assert.deepEqual(expiredView.recent, []);
    });

    test("disabling receive opt-in immediately clears visible reports and rejects subsequent reports with REPORTS_DISABLED", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock();
        const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });
        inbox.ingestReport({
            payload: makeStatusPayload({
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
                sessionId: 10,
                seq: 1,
            }),
            expectedPeerId: idB.id,
        });

        assert.equal(inbox.getLinkView(LINK_ID_1).sessions.length, 1);

        const disabledView = inbox.setReceiveEnabled({
            linkId: LINK_ID_1,
            peerId: idB.id,
            enabled: false,
        });

        assert.deepEqual(disabledView, {
            enabled: false,
            enabledAt: null,
            latest: null,
            sessions: [],
            recent: [],
        });
        assert.deepEqual(inbox.getLinkView(LINK_ID_1), disabledView);

        // Reload confirms no stale visibility persisted.
        const reloaded = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        assert.deepEqual(reloaded.getLinkView(LINK_ID_1), disabledView);

        assert.throws(
            () => reloaded.verifyHandshake({ linkId: LINK_ID_1, senderPeerId: idB.id }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "REPORTS_DISABLED" &&
                err.status === 403,
        );

        assert.throws(
            () =>
                reloaded.ingestReport({
                    payload: makeStatusPayload({
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                        seq: 2,
                    }),
                    expectedPeerId: idB.id,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "REPORTS_DISABLED" &&
                err.status === 403,
        );
    });

    test("purgeLink, peerId mismatch cleanup, listViews orphan cleanup, and dispose leave zero stale visibility", () => {
        const dataDir = makeTempDir();
        const clock = fakeClock();
        const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });
        inbox.setReceiveEnabled({ linkId: LINK_ID_2, peerId: idC.id, enabled: true });
        inbox.ingestReport({
            payload: makeStatusPayload({
                linkId: LINK_ID_1,
                senderPeerId: idB.id,
                receiverPeerId: idA.id,
                seq: 1,
            }),
            expectedPeerId: idB.id,
        });
        inbox.ingestReport({
            payload: makeStatusPayload({
                linkId: LINK_ID_2,
                senderPeerId: idC.id,
                receiverPeerId: idA.id,
                seq: 1,
            }),
            expectedPeerId: idC.id,
        });

        // Wrong expectedPeerId on ingestReport fails closed with PEER_ID_MISMATCH (401).
        assert.throws(
            () =>
                inbox.ingestReport({
                    payload: makeStatusPayload({
                        linkId: LINK_ID_1,
                        senderPeerId: idB.id,
                        receiverPeerId: idA.id,
                        seq: 2,
                    }),
                    expectedPeerId: idC.id,
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError &&
                err.code === "PEER_ID_MISMATCH" &&
                err.status === 401,
        );

        // getLinkView with mismatched activeLink.peerId purges stale state for LINK_ID_1.
        const purgedView = inbox.getLinkView(LINK_ID_1, { peerId: idC.id });

        assert.equal(purgedView.enabled, false);
        assert.deepEqual(purgedView.sessions, []);
        assert.equal(inbox.getLinkView(LINK_ID_1).enabled, false);

        // Re-enable LINK_ID_1 and test listViews purging orphaned LINK_ID_2.
        inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });

        const views = inbox.listViews([{ linkId: LINK_ID_1, peerId: idB.id }]);

        assert.deepEqual(Object.keys(views), [LINK_ID_1]);
        assert.equal(views[LINK_ID_1]?.enabled, true);

        // Reload confirms orphaned LINK_ID_2 was purged from disk too.
        const reloaded = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

        assert.equal(reloaded.getLinkView(LINK_ID_2).enabled, false);
        assert.equal(reloaded.purgeLink(LINK_ID_1), true);
        assert.equal(reloaded.purgeLink(LINK_ID_1), false);
        assert.equal(reloaded.getLinkView(LINK_ID_1).enabled, false);

        reloaded.dispose();
        assert.throws(
            () => reloaded.getLinkView(LINK_ID_1),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "PEERS_DISABLED",
        );
    });

    test("identity replacement (localPeerId mismatch) and damaged storage fail closed with STORAGE_DAMAGED", () => {
        const clock = fakeClock();

        // 1. localPeerId mismatch (identity replacement must never inherit old report state).
        {
            const dataDir = makeTempDir();
            const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

            inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });

            assert.throws(
                () => new PeerReportsInbox({ dataDir, localPeerId: idC.id, clock }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "STORAGE_DAMAGED" &&
                    err.status === 503,
            );
        }

        // 2. Corrupt JSON.
        {
            const dataDir = makeTempDir();
            const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

            inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });
            writeFileSync(peerReportsInboxPath(dataDir), "{bad json", { mode: 0o600 });

            assert.throws(
                () => new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "STORAGE_DAMAGED" &&
                    err.status === 503,
            );
        }

        // 3. Unexpected top-level key.
        {
            const dataDir = makeTempDir();
            const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

            inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });

            const parsed = JSON.parse(
                readFileSync(peerReportsInboxPath(dataDir), "utf8"),
            ) as Record<string, unknown>;

            parsed.injected = "prompt";
            writeFileSync(peerReportsInboxPath(dataDir), JSON.stringify(parsed), { mode: 0o600 });

            assert.throws(
                () => new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "STORAGE_DAMAGED" &&
                    err.status === 503,
            );
        }

        // 4. Oversized file.
        {
            const dataDir = makeTempDir();
            const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

            inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });
            writeFileSync(
                peerReportsInboxPath(dataDir),
                Buffer.alloc(MAX_PEER_REPORTS_INBOX_BYTES + 1, 0x20),
                { mode: 0o600 },
            );

            assert.throws(
                () => new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "STORAGE_DAMAGED" &&
                    err.status === 503,
            );
        }

        if (POSIX) {
            // 5. Insecure permissions (0644).
            {
                const dataDir = makeTempDir();
                const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

                inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });
                chmodSync(peerReportsInboxPath(dataDir), 0o644);

                assert.throws(
                    () => new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock }),
                    (err: unknown) =>
                        err instanceof PeerProtocolError &&
                        err.code === "STORAGE_DAMAGED" &&
                        err.status === 503,
                );
            }

            // 6. Symlinked reports-inbox.json.
            {
                const dataDir = makeTempDir();
                const inbox = new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock });

                inbox.setReceiveEnabled({ linkId: LINK_ID_1, peerId: idB.id, enabled: true });

                const target = join(dataDir, "outside.json");

                writeFileSync(target, readFileSync(peerReportsInboxPath(dataDir)), { mode: 0o600 });
                rmSync(peerReportsInboxPath(dataDir));
                symlinkSync(target, peerReportsInboxPath(dataDir));

                assert.throws(
                    () => new PeerReportsInbox({ dataDir, localPeerId: idA.id, clock }),
                    (err: unknown) =>
                        err instanceof PeerProtocolError &&
                        err.code === "STORAGE_DAMAGED" &&
                        err.status === 503,
                );
            }
        }
    });
});
