/**
 * Owner-auth pinning and post-await/revocation tests for async owner report management routes
 * (`GET /api/peers`, `POST /api/peers/links/:linkId/reports`,
 * `POST /api/peers/outgoing/:linkId/reports`).
 *
 * Fixture disclosure:
 * - Uses isolated disposable loopback `PocketApp` servers (`127.0.0.1:0`) and scripted faux models
 *   (`faux/faux-1`) with deterministic `finally`/`after` teardown. Zero physical machines,
 *   external hosts, live sign-ins, or real model credentials.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PeerProtocolError, type PeerTransportResponse } from "../src/server/peers/index.ts";
import { cleanUp, owner, until } from "./helpers.ts";
import {
    apiJson,
    assertNoCredentialLeak,
    createDeferred as makeDeferred,
    type DisposableOwnerAuthServer as DisposablePeerServer,
    sendSplitJsonPost,
    startOwnerAuthPeerServer,
} from "./peer-test-helpers.ts";

const ALLOWED_MODEL = "faux/faux-1";

const activeServers: DisposablePeerServer[] = [];
const extraTempDirs: string[] = [];

after(async () => {
    for (const node of activeServers.splice(0).reverse()) {
        await node.close();
    }

    for (const dir of extraTempDirs.splice(0).reverse()) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

const startPeerServer = (label: string): Promise<DisposablePeerServer> =>
    startOwnerAuthPeerServer("peer-reports-owner-auth", label, {
        replyText: "ok",
        reportSenderOptions: {
            retryBaseMs: 50,
            retryMaxMs: 150,
            maxAttempts: 2,
            timeoutMs: 3_000,
        },
        tempDirs: extraTempDirs,
        activeServers,
    });

async function pairNodes(
    nodeA: DisposablePeerServer,
    nodeB: DisposablePeerServer,
): Promise<string> {
    nodeA.app.enablePeers();
    nodeB.app.enablePeers();

    const offerRes = await apiJson<{
        readonly pairingString: string;
    }>(nodeB.base, nodeB.app.config.ownerToken, "/api/peers/offers", "POST", {
        endpoint: nodeB.base,
        preset: "orchestrate",
        folderBindings: { work: nodeB.cwd },
        overrides: { models: [ALLOWED_MODEL], folders: ["work"] },
    });

    assert.equal(offerRes.status, 201);

    const pairRes = await apiJson<{
        readonly link: { readonly linkId: string };
    }>(nodeA.base, nodeA.app.config.ownerToken, "/api/peers/outgoing/pair", "POST", {
        pairingString: offerRes.data.pairingString,
    });

    assert.equal(pairRes.status, 201);

    const linkId = pairRes.data.link.linkId;
    const confirmRes = await apiJson(
        nodeB.base,
        nodeB.app.config.ownerToken,
        `/api/peers/pending/${linkId}/confirm`,
        "POST",
        {
            fingerprint: nodeA.app.peerService()!.publicIdentity().fingerprint,
            folderBindings: { work: nodeB.cwd },
        },
    );

    assert.equal(confirmRes.status, 200);

    return linkId;
}

describe("Peer report management routes: owner-auth pinning and revocation", () => {
    test("POST /api/peers/outgoing/:linkId/reports rejects with 401 when owner token rotates during delayed request body and leaves inbox/audit untouched", async () => {
        const nodeA = await startPeerServer("receive-a");
        const nodeB = await startPeerServer("receive-b");
        const linkId = await pairNodes(nodeA, nodeB);
        const outgoingLink = nodeA.app.peerService()!.getOutgoingLink(linkId)!;
        const inboxFile = join(nodeA.dir, "x.pocket-peers", "reports-inbox.json");
        const oldToken = nodeA.app.config.ownerToken;
        const oldHash = owner(nodeA.app).tokenHash;
        const baselineAudit = nodeA.app.readPeerAudit(500);

        assert.equal(existsSync(inboxFile), false);
        assert.equal(
            nodeA.app.peerReportsInbox()!.getLinkView(linkId, { peerId: outgoingLink.peerId })
                .enabled,
            false,
        );

        const inflight = sendSplitJsonPost(
            nodeA.base,
            oldToken,
            `/api/peers/outgoing/${linkId}/reports`,
            '{"enabled":',
            "true}",
        );

        try {
            await until(
                () => nodeA.activeOwnerListeners() >= 1,
                "receive opt-in route to subscribe to onOwnerChange while reading body",
            );

            const newToken = nodeA.app.config.rotateOwnerToken();
            const newHash = owner(nodeA.app).tokenHash;

            inflight.finishBody();

            const res = await inflight.response;

            assert.equal(res.status, 401);
            assert.deepEqual(res.data, { error: "Sign in again." });
            assertNoCredentialLeak(res.rawText, [oldToken, newToken, oldHash, newHash]);
            assert.equal(
                nodeA.app.peerReportsInbox()!.getLinkView(linkId, { peerId: outgoingLink.peerId })
                    .enabled,
                false,
            );
            assert.equal(existsSync(inboxFile), false);
            assert.equal(nodeA.app.readPeerAudit(500).length, baselineAudit.length);
            assert.equal(nodeA.activeOwnerListeners(), 0);
        } finally {
            inflight.abortRequest();
        }
    });

    test("POST /api/peers/links/:linkId/reports aborts verify handshake immediately and rejects with 401 when owner token rotates mid-verify (zero config/metadata/generation change)", async () => {
        const nodeA = await startPeerServer("send-a");
        const nodeB = await startPeerServer("send-b");
        const linkId = await pairNodes(nodeA, nodeB);
        const configFile = join(nodeB.dir, "x.pocket-peers", "reports-config.json");

        // Enable receive on A so verify would otherwise succeed if not aborted by B's owner rotation.
        const enableReceiveRes = await apiJson(
            nodeA.base,
            nodeA.app.config.ownerToken,
            `/api/peers/outgoing/${linkId}/reports`,
            "POST",
            { enabled: true },
        );

        assert.equal(enableReceiveRes.status, 200);

        const serviceB = nodeB.app.peerService()!;
        const baselineGeneration = serviceB.generation;
        const baselinePolicyGeneration = serviceB.linkPolicyGeneration(linkId);
        const baselineSendView = nodeB.app.peerReportSender()!.getSendView(linkId);

        assert.equal(baselineSendView.enabled, false);
        assert.equal(existsSync(configFile), false);

        // Case 1: Transport honors abort signal — verify handshake aborts synchronously on rotation.
        {
            const oldToken = nodeB.app.config.ownerToken;
            const oldHash = owner(nodeB.app).tokenHash;
            const verifyPaused = makeDeferred<void>();
            const verifyGate = makeDeferred<void>();
            let abortedImmediatelyOnRotate = false;

            nodeB.spy.setIntercept(async (req, next) => {
                if (req.operation !== "reports.deliver") {
                    return next(req);
                }

                assert.ok(req.signal !== undefined);
                assert.equal(req.signal.aborted, false);

                return new Promise<PeerTransportResponse>((resolve, reject) => {
                    const onAbort = () => {
                        abortedImmediatelyOnRotate = true;
                        reject(
                            new PeerProtocolError(
                                "TRANSPORT_ABORTED",
                                503,
                                "Verify transport aborted.",
                            ),
                        );
                    };

                    req.signal!.addEventListener("abort", onAbort, { once: true });
                    verifyPaused.resolve();
                    void verifyGate.promise.then(() => {
                        req.signal!.removeEventListener("abort", onAbort);

                        if (!abortedImmediatelyOnRotate) {
                            void next(req).then(resolve, reject);
                        }
                    });
                });
            });

            try {
                const reqPromise = apiJson<Record<string, unknown>>(
                    nodeB.base,
                    oldToken,
                    `/api/peers/links/${linkId}/reports`,
                    "POST",
                    { enabled: true, endpoint: nodeA.base },
                );

                await verifyPaused.promise;
                assert.ok(nodeB.activeOwnerListeners() >= 1);

                const newToken = nodeB.app.config.rotateOwnerToken();
                const newHash = owner(nodeB.app).tokenHash;

                assert.equal(
                    abortedImmediatelyOnRotate,
                    true,
                    "verify handshake signal must abort synchronously on owner token rotation",
                );

                verifyGate.resolve();

                const res = await reqPromise;

                assert.equal(res.status, 401);
                assert.deepEqual(res.data, { error: "Sign in again." });
                assertNoCredentialLeak(res.rawText, [oldToken, newToken, oldHash, newHash]);
                assert.deepEqual(
                    nodeB.app.peerReportSender()!.getSendView(linkId),
                    baselineSendView,
                );
                assert.equal(existsSync(configFile), false);
                assert.equal(serviceB.generation, baselineGeneration);
                assert.equal(serviceB.linkPolicyGeneration(linkId), baselinePolicyGeneration);
                assert.equal(
                    nodeB.app
                        .readPeerAudit(500)
                        .some((entry) => entry.event === "reports.config_updated"),
                    false,
                );
                assert.equal(nodeB.activeOwnerListeners(), 0);
            } finally {
                verifyGate.resolve();
                nodeB.spy.setIntercept(undefined);
            }
        }

        // Case 2: Race where transport finishes and resolves with A's real 200 ACK right after
        // owner rotation — sender still refuses commit and route returns 401 with zero persisted change.
        {
            const oldToken = nodeB.app.config.ownerToken;
            const oldHash = owner(nodeB.app).tokenHash;
            const verifyPaused = makeDeferred<void>();
            const verifyGate = makeDeferred<void>();

            nodeB.spy.setIntercept(async (req, next) => {
                if (req.operation !== "reports.deliver") {
                    return next(req);
                }

                // Perform the genuine verify request to A without forwarding abort so the response
                // resolves cleanly even after owner rotation.
                const realResponse = await next({ ...req, signal: undefined });

                verifyPaused.resolve();
                await verifyGate.promise;

                return realResponse;
            });

            try {
                const reqPromise = apiJson<Record<string, unknown>>(
                    nodeB.base,
                    oldToken,
                    `/api/peers/links/${linkId}/reports`,
                    "POST",
                    { enabled: true, endpoint: nodeA.base },
                );

                await verifyPaused.promise;
                assert.ok(nodeB.activeOwnerListeners() >= 1);

                const newToken = nodeB.app.config.rotateOwnerToken();
                const newHash = owner(nodeB.app).tokenHash;

                verifyGate.resolve();

                const res = await reqPromise;

                assert.equal(res.status, 401);
                assert.deepEqual(res.data, { error: "Sign in again." });
                assertNoCredentialLeak(res.rawText, [oldToken, newToken, oldHash, newHash]);
                assert.deepEqual(
                    nodeB.app.peerReportSender()!.getSendView(linkId),
                    baselineSendView,
                );
                assert.equal(existsSync(configFile), false);
                assert.equal(serviceB.generation, baselineGeneration);
                assert.equal(serviceB.linkPolicyGeneration(linkId), baselinePolicyGeneration);
                assert.equal(
                    nodeB.app
                        .readPeerAudit(500)
                        .some((entry) => entry.event === "reports.config_updated"),
                    false,
                );
                assert.equal(nodeB.activeOwnerListeners(), 0);
            } finally {
                verifyGate.resolve();
                nodeB.spy.setIntercept(undefined);
            }
        }

        // Case 3: Once legitimately enabled, a revoked owner rotating mid-body cannot disable it.
        const legitEnableRes = await apiJson<{ readonly send: { readonly enabled: boolean } }>(
            nodeB.base,
            nodeB.app.config.ownerToken,
            `/api/peers/links/${linkId}/reports`,
            "POST",
            { enabled: true, endpoint: nodeA.base },
        );

        assert.equal(legitEnableRes.status, 200);
        assert.equal(legitEnableRes.data.send.enabled, true);
        assert.equal(existsSync(configFile), true);

        const savedConfigBefore = readFileSync(configFile, "utf8");
        const oldTokenDisable = nodeB.app.config.ownerToken;
        const oldHashDisable = owner(nodeB.app).tokenHash;
        const inflightDisable = sendSplitJsonPost(
            nodeB.base,
            oldTokenDisable,
            `/api/peers/links/${linkId}/reports`,
            '{"enabled":',
            "false}",
        );

        try {
            await until(
                () => nodeB.activeOwnerListeners() >= 1,
                "send opt-off route to subscribe to onOwnerChange while reading body",
            );

            const newTokenDisable = nodeB.app.config.rotateOwnerToken();
            const newHashDisable = owner(nodeB.app).tokenHash;

            inflightDisable.finishBody();

            const res = await inflightDisable.response;

            assert.equal(res.status, 401);
            assert.deepEqual(res.data, { error: "Sign in again." });
            assertNoCredentialLeak(res.rawText, [
                oldTokenDisable,
                newTokenDisable,
                oldHashDisable,
                newHashDisable,
            ]);
            assert.equal(nodeB.app.peerReportSender()!.getSendView(linkId).enabled, true);
            assert.equal(readFileSync(configFile, "utf8"), savedConfigBefore);
            assert.equal(nodeB.activeOwnerListeners(), 0);
        } finally {
            inflightDisable.abortRequest();
        }
    });

    test("GET /api/peers rejects with 401 and discloses no reportReceive or reportSend summaries when owner token rotates during async overview work", async () => {
        const nodeA = await startPeerServer("overview-a");
        const nodeB = await startPeerServer("overview-b");
        const linkId = await pairNodes(nodeA, nodeB);

        // Enable receive on A and send on B so both overview responses would contain report summaries.
        const enableReceive = await apiJson(
            nodeA.base,
            nodeA.app.config.ownerToken,
            `/api/peers/outgoing/${linkId}/reports`,
            "POST",
            { enabled: true },
        );

        assert.equal(enableReceive.status, 200);

        const enableSend = await apiJson(
            nodeB.base,
            nodeB.app.config.ownerToken,
            `/api/peers/links/${linkId}/reports`,
            "POST",
            { enabled: true, endpoint: nodeA.base },
        );

        assert.equal(enableSend.status, 200);

        // Case 1: Rotate A's owner token while GET /api/peers awaits refreshPeerSandboxAvailability().
        {
            const oldToken = nodeA.app.config.ownerToken;
            const oldHash = owner(nodeA.app).tokenHash;
            const origRefresh = nodeA.app.refreshPeerSandboxAvailability.bind(nodeA.app);
            const paused = makeDeferred<void>();
            const gate = makeDeferred<void>();

            nodeA.app.refreshPeerSandboxAvailability = async () => {
                paused.resolve();
                await gate.promise;

                return origRefresh();
            };

            try {
                const reqPromise = apiJson<Record<string, unknown>>(
                    nodeA.base,
                    oldToken,
                    "/api/peers",
                );

                await paused.promise;
                assert.ok(nodeA.activeOwnerListeners() >= 1);

                const newToken = nodeA.app.config.rotateOwnerToken();
                const newHash = owner(nodeA.app).tokenHash;

                gate.resolve();

                const res = await reqPromise;

                assert.equal(res.status, 401);
                assert.equal(res.data.reportReceive, undefined);
                assert.equal(res.data.reportSend, undefined);
                assert.deepEqual(res.data, { error: "Sign in again." });
                assert.equal(res.rawText.includes("reportReceive"), false);
                assert.equal(res.rawText.includes("reportSend"), false);
                assert.equal(res.rawText.includes(linkId), false);
                assertNoCredentialLeak(res.rawText, [oldToken, newToken, oldHash, newHash]);
                assert.equal(nodeA.activeOwnerListeners(), 0);
            } finally {
                nodeA.app.refreshPeerSandboxAvailability = origRefresh;
                gate.resolve();
            }
        }

        // Case 2: Rotate B's owner token while GET /api/peers awaits enrichIncomingLinks().
        {
            const oldToken = nodeB.app.config.ownerToken;
            const oldHash = owner(nodeB.app).tokenHash;
            const admission = nodeB.app.peerMutations.admission;
            const origGetAccounting = admission.getLinkAccounting.bind(admission);
            const paused = makeDeferred<void>();
            const gate = makeDeferred<void>();

            admission.getLinkAccounting = async (targetLinkId: string) => {
                paused.resolve();
                await gate.promise;

                return origGetAccounting(targetLinkId);
            };

            try {
                const reqPromise = apiJson<Record<string, unknown>>(
                    nodeB.base,
                    oldToken,
                    "/api/peers",
                );

                await paused.promise;
                assert.ok(nodeB.activeOwnerListeners() >= 1);

                const newToken = nodeB.app.config.rotateOwnerToken();
                const newHash = owner(nodeB.app).tokenHash;

                gate.resolve();

                const res = await reqPromise;

                assert.equal(res.status, 401);
                assert.equal(res.data.reportReceive, undefined);
                assert.equal(res.data.reportSend, undefined);
                assert.deepEqual(res.data, { error: "Sign in again." });
                assert.equal(res.rawText.includes("reportReceive"), false);
                assert.equal(res.rawText.includes("reportSend"), false);
                assert.equal(res.rawText.includes(linkId), false);
                assert.equal(res.rawText.includes(nodeA.base), false);
                assertNoCredentialLeak(res.rawText, [oldToken, newToken, oldHash, newHash]);
                assert.equal(nodeB.activeOwnerListeners(), 0);
            } finally {
                admission.getLinkAccounting = origGetAccounting;
                gate.resolve();
            }
        }
    });
});
