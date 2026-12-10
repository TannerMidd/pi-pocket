// Focused tests for B-observed per-link spend DTO (`peer.spend.v1`, `GET /peer/v1/spend`,
// `GET /api/peers/outgoing/:linkId/spend`), B management incoming spend enrichment, and
// owner-only `hello.server.peersEnabled`.
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import {
    createNodePeerTransport,
    formatPeerOperationKey,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_PAIR_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    PEER_CAPABILITY_SPEND_V1,
    peerPrincipalId,
    type PeerTransport,
} from "../src/server/peers/index.ts";
import { cleanUp, home, owner, root, scriptedModel, work } from "./helpers.ts";

const ALLOWED_MODEL = "faux/faux-1";
const openServers = new Set<Server>();
const openApps = new Set<PocketApp>();

async function startDisposableServer(
    label: string,
    options: {
        readonly model?: ReturnType<typeof scriptedModel>;
        readonly openOptions?: Partial<OpenOptions>;
    } = {},
) {
    const dir = join(root, `spend-dto-${label}-${Math.random().toString(36).slice(2, 8)}`);
    const cwd = join(dir, "workspace");

    mkdirSync(cwd, { recursive: true });

    const model = options.model ?? scriptedModel();
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        ...(options.openOptions ?? {}),
    });

    openApps.add(app);

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer(handler);

    openServers.add(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const loginRes = await fetch(`${base}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `token=${encodeURIComponent(app.config.ownerToken)}`,
        redirect: "manual",
    });
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    return {
        app,
        server,
        dir,
        cwd,
        base,
        cookie,
        model,
        async api<T = Record<string, unknown>>(
            path: string,
            body?: unknown,
            customCookie = cookie,
        ): Promise<{ status: number; data: T }> {
            const res = await fetch(`${base}/api/${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    cookie: customCookie,
                    "X-Pocket": "1",
                    ...(body === undefined ? {} : { "content-type": "application/json" }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            const data = (await res.json()) as T;

            return { status: res.status, data };
        },
        async close() {
            openServers.delete(server);
            openApps.delete(app);
            server.closeAllConnections();
            server.close();
            await app.close();
        },
    };
}

after(async () => {
    for (const server of [...openServers]) {
        server.closeAllConnections();
        server.close();
    }

    for (const app of [...openApps]) {
        await app.close();
    }

    cleanUp();
});

describe("M3 slice 4: observed per-link spend DTO and owner hello flag", () => {
    test("exposes actual B-observed spend distinctly from cap, enforces capability+scope+owner gates, and updates hello.server.peersEnabled", async () => {
        const modelB = scriptedModel(() => {
            const msg = fauxAssistantMessage(fauxText("Spend tracked reply."));

            msg.usage.cost.total = 0.42;

            return msg;
        });
        const nodeA = await startDisposableServer("a");
        const nodeB = await startDisposableServer("b", { model: modelB });

        try {
            // 1. hello.server.peersEnabled is false initially for owner and absent for guests.
            const helloOffOwner = await nodeA.app.hello(owner(nodeA.app));

            assert.equal((helloOffOwner.server as { peersEnabled?: boolean }).peersEnabled, false);

            const guest = nodeA.app.config.addUser("Guest User", "guest");
            const guestRes = await fetch(`${nodeA.base}/login`, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: `token=${encodeURIComponent(guest.token)}`,
                redirect: "manual",
            });
            const guestCookie = (guestRes.headers.get("set-cookie") ?? "").split(";")[0]!;
            const helloGuest = await nodeA.app.hello(guest.user);

            assert.equal("peersEnabled" in helloGuest.server, false);

            // 2. Enable Peers on A and B; hello.server.peersEnabled becomes true for owner.
            assert.equal((await nodeA.api("peers/enable", {})).status, 200);
            assert.equal((await nodeB.api("peers/enable", {})).status, 200);

            const helloOnOwner = await nodeA.app.hello(owner(nodeA.app));

            assert.equal((helloOnOwner.server as { peersEnabled?: boolean }).peersEnabled, true);

            // 3. Pair A -> B with spend cap $5.00 and shared folder "App".
            const folderApp = join(work, "spend-dto-app");

            mkdirSync(folderApp, { recursive: true });

            const offerRes = await nodeB.api<{ offerId: string; pairingString: string }>(
                "peers/offers",
                {
                    endpoint: nodeB.base,
                    preset: "drive",
                    overrides: {
                        models: [ALLOWED_MODEL],
                        maxSpendUsd: 5,
                        folders: ["App"],
                    },
                    folderBindings: { App: folderApp },
                },
            );

            assert.equal(offerRes.status, 201);

            const pairRes = await nodeA.api<{ link: { linkId: string } }>("peers/outgoing/pair", {
                pairingString: offerRes.data.pairingString,
            });

            assert.equal(pairRes.status, 201);

            const linkId = pairRes.data.link.linkId;
            const pendingB = await nodeB.api<{
                pendingConfirmations: { linkId: string; callerFingerprint: string }[];
            }>("peers");

            assert.equal(pendingB.data.pendingConfirmations.length, 1);

            const confirmRes = await nodeB.api(`peers/pending/${linkId}/confirm`, {
                fingerprint: pendingB.data.pendingConfirmations[0]!.callerFingerprint,
            });

            assert.equal(confirmRes.status, 200);

            const probeRes = await nodeA.api<{ ok: boolean }>(`peers/outgoing/${linkId}/probe`, {});

            assert.equal(probeRes.status, 200);
            assert.equal(probeRes.data.ok, true);

            // 4. Before any run, observed spend is 0.00 while cap is 5.00 (never confused!).
            const spendBefore = await nodeA.api<{
                spend: {
                    observedSpendUsd: number;
                    maxSpendUsd: number | null;
                    startsInHour: number;
                };
            }>(`peers/outgoing/${linkId}/spend?refresh=1`);

            assert.equal(spendBefore.status, 200);
            assert.equal(spendBefore.data.spend.observedSpendUsd, 0);
            assert.equal(spendBefore.data.spend.maxSpendUsd, 5);
            assert.equal(spendBefore.data.spend.startsInHour, 0);

            // Guest is strictly forbidden from reading peer spend.
            const guestSpend = await nodeA.api(
                `peers/outgoing/${linkId}/spend`,
                undefined,
                guestCookie,
            );

            assert.equal(guestSpend.status, 403);

            // 5. Start a remote session on B (incurs $0.42 usage cost) and verify observed spend updates on both A and B.
            const startRes = await nodeA.api<{ sessionId: number }>(
                `peers/outgoing/${linkId}/sessions`,
                {
                    operationKey: formatPeerOperationKey(Date.now(), "spend-start-00000001"),
                    folder: "App",
                    model: ALLOWED_MODEL,
                    message: "Say hello",
                },
            );

            assert.equal(startRes.status, 201);

            // Record real model usage ($0.42) on B attributed to this link's peer principal.
            const billedMsg = fauxAssistantMessage(fauxText("Spend tracked reply."));

            billedMsg.provider = "faux";
            billedMsg.model = "faux-1";
            billedMsg.usage.cost.total = 0.42;
            await nodeB.app.spend.recordModelUsage(
                startRes.data
                    .sessionId as unknown as import("@earendil-works/pi-durable").ConversationId,
                peerPrincipalId(linkId),
                billedMsg,
            );
            await nodeB.app.spend.flush();

            const spendAfter = await nodeA.api<{
                spend: {
                    observedSpendUsd: number;
                    maxSpendUsd: number | null;
                    startsInHour: number;
                };
            }>(`peers/outgoing/${linkId}/spend?refresh=1`);

            assert.equal(spendAfter.status, 200);
            assert.equal(spendAfter.data.spend.observedSpendUsd, 0.42);
            assert.equal(spendAfter.data.spend.maxSpendUsd, 5);
            assert.equal(spendAfter.data.spend.startsInHour, 1);

            // Verify B's own owner management GET /api/peers also reports actual observedSpend on the incoming link.
            const overviewB = await nodeB.api<{
                incomingLinks: {
                    linkId: string;
                    observedSpend: { observedSpendUsd: number; maxSpendUsd: number | null } | null;
                }[];
            }>("peers");
            const incoming = overviewB.data.incomingLinks.find((item) => item.linkId === linkId);

            assert.ok(incoming?.observedSpend !== null && incoming?.observedSpend !== undefined);
            assert.equal(incoming!.observedSpend!.observedSpendUsd, 0.42);
            assert.equal(incoming!.observedSpend!.maxSpendUsd, 5);

            // 6. Peer that does NOT advertise peer.spend.v1 is rejected with CAPABILITY_REQUIRED (never falls back to cap).
            const baseTransport = createNodePeerTransport();
            const noSpendTransport: PeerTransport = {
                async send(req) {
                    const res = await baseTransport.send(req);

                    if (req.operation === "descriptor" && res.status === 200) {
                        const parsed = JSON.parse(Buffer.from(res.rawBody).toString("utf8")) as {
                            capabilities: string[];
                        };
                        const filtered = parsed.capabilities.filter(
                            (cap) => cap !== PEER_CAPABILITY_SPEND_V1,
                        );

                        assert.deepEqual(
                            filtered.includes(PEER_CAPABILITY_FENCE_V1) &&
                                filtered.includes(PEER_CAPABILITY_PAIR_V1) &&
                                filtered.includes(PEER_CAPABILITY_READ_V1) &&
                                filtered.includes(PEER_CAPABILITY_SESSIONS_V1),
                            true,
                        );

                        return {
                            ...res,
                            rawBody: Buffer.from(
                                JSON.stringify({ ...parsed, capabilities: filtered }),
                                "utf8",
                            ),
                        };
                    }

                    return res;
                },
            };

            const nodeA2 = await startDisposableServer("a2", {
                openOptions: { peerTransport: noSpendTransport },
            });

            try {
                assert.equal((await nodeA2.api("peers/enable", {})).status, 200);
                const offer2 = await nodeB.api<{ pairingString: string }>("peers/offers", {
                    endpoint: nodeB.base,
                    preset: "watch",
                    overrides: { maxSpendUsd: 10 },
                });
                const pair2 = await nodeA2.api<{ link: { linkId: string } }>(
                    "peers/outgoing/pair",
                    { pairingString: offer2.data.pairingString },
                );
                const link2 = pair2.data.link.linkId;
                const pend2 = await nodeB.api<{
                    pendingConfirmations: { linkId: string; callerFingerprint: string }[];
                }>("peers");
                const target = pend2.data.pendingConfirmations.find((p) => p.linkId === link2)!;

                await nodeB.api(`peers/pending/${link2}/confirm`, {
                    fingerprint: target.callerFingerprint,
                });
                await nodeA2.api(`peers/outgoing/${link2}/probe`, {});

                const unsupportedRes = await nodeA2.api<{ code?: string }>(
                    `peers/outgoing/${link2}/spend?refresh=1`,
                );

                assert.equal(unsupportedRes.status, 400);
                assert.equal(unsupportedRes.data.code, "CAPABILITY_REQUIRED");

                const status2 = await nodeA2.api<{
                    status: { observedSpend: unknown; actions: { canSpend: boolean } };
                }>(`peers/outgoing/${link2}/status`);

                assert.equal(status2.data.status.actions.canSpend, false);
                assert.equal(status2.data.status.observedSpend, null);
            } finally {
                await nodeA2.close();
            }
        } finally {
            await nodeA.close();
            await nodeB.close();
        }
    });
});
