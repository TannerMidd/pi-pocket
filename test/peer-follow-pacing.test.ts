// Focused regression tests for:
// 1. PeerRunOutcomesJournal.waitForAgentEvents lost-wakeup closure when recordRunEnded commits
//    during the initial SQLite snapshot read window.
// 2. PeerClient outbound link pacer accounting for pair, probe, descriptor refresh, capability
//    fetch, and person relay requests without tripping B's 30/60s ingress 429 lockout.
import { cleanUp, home, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { PeerRunOutcomesDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import {
    createPeerPrincipal,
    formatPeerOperationKey,
    PeerProtocolError,
    type PeerPreset,
} from "../src/server/peers/index.ts";

const ALLOWED_MODEL = "faux/faux-1";

function fakeClock(startMs = Date.now()) {
    let current = startMs;

    return {
        now: () => current,
        advance(ms: number) {
            current += ms;
        },
    };
}

interface ResourceBag {
    readonly apps: PocketApp[];
    readonly servers: HttpServer[];
    readonly cleanups: (() => void)[];
}

function makeBag(): ResourceBag {
    return { apps: [], servers: [], cleanups: [] };
}

async function closeBag(bag: ResourceBag): Promise<void> {
    for (const app of bag.apps.splice(0).reverse()) {
        await app.close();
    }

    for (const server of bag.servers.splice(0).reverse()) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    for (const fn of bag.cleanups.splice(0).reverse()) {
        try {
            fn();
        } catch {
            // best effort
        }
    }
}

async function openDisposableApp(
    bag: ResourceBag,
    prefix: string,
    extra: Partial<OpenOptions> = {},
): Promise<PocketApp> {
    const dataDir = mkdtempSync(join(root, `${prefix}-`));
    const { provider } = scriptedModel(() => fauxAssistantMessage([fauxText("ready")]));
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        browser: null,
        log: () => {},
        home,
        configureModels: (models) => models.registerNativeProvider(provider),
        ...extra,
    });

    bag.apps.push(app);
    bag.cleanups.push(() => {
        try {
            app.models.unregisterProvider(provider.id);
        } catch {
            // already closed
        }
    });

    return app;
}

async function startObservedServer(
    bag: ResourceBag,
    app: PocketApp,
): Promise<{
    readonly server: HttpServer;
    readonly base: string;
    readonly peerRequests: { readonly method: string; readonly path: string; status: number }[];
}> {
    const peerRequests: { readonly method: string; readonly path: string; status: number }[] = [];
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createHttpServer((req, res) => {
        const rawUrl = req.url ?? "";

        if (rawUrl.startsWith("/peer/v1/")) {
            const path = rawUrl.split("?")[0] ?? rawUrl;
            const entry = { method: req.method ?? "GET", path, status: 0 };

            peerRequests.push(entry);
            res.once("finish", () => {
                entry.status = res.statusCode;
            });
        }

        handler(req, res);
    });

    bag.servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        server,
        base: `http://127.0.0.1:${port}`,
        peerRequests,
    };
}

async function apiCall(
    base: string,
    token: string,
    path: string,
    options: { method?: string; body?: unknown } = {},
) {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };

    if (method !== "GET") {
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

    return { status: res.status, data };
}

async function pairApps(
    apps: { appA: PocketApp; baseA: string; appB: PocketApp; baseB: string },
    preset: PeerPreset = "drive",
): Promise<{ readonly linkId: string }> {
    const offerRes = await apiCall(apps.baseB, apps.appB.config.ownerToken, "/api/peers/offers", {
        body: {
            preset,
            endpoint: apps.baseB,
            overrides: {
                folders: ["Workspace"],
                models: [ALLOWED_MODEL],
            },
            folderBindings: { Workspace: work },
            allowLoopbackHttp: true,
        },
    });

    assert.equal(offerRes.status, 201, `offer failed: ${JSON.stringify(offerRes.data)}`);
    const { pairingString } = offerRes.data as { pairingString: string };
    const redeemRes = await apiCall(
        apps.baseA,
        apps.appA.config.ownerToken,
        "/api/peers/outgoing/pair",
        { body: { pairingString } },
    );

    assert.equal(redeemRes.status, 201, `redeem failed: ${JSON.stringify(redeemRes.data)}`);
    const { link } = redeemRes.data as { link: { linkId: string } };
    const confirmRes = await apiCall(
        apps.baseB,
        apps.appB.config.ownerToken,
        `/api/peers/pending/${link.linkId}/confirm`,
        { body: { fingerprint: apps.appA.peerService()!.publicIdentity().fingerprint } },
    );

    assert.equal(confirmRes.status, 200, `confirm failed: ${JSON.stringify(confirmRes.data)}`);
    const probeRes = await apiCall(
        apps.baseA,
        apps.appA.config.ownerToken,
        `/api/peers/outgoing/${link.linkId}/probe`,
        { body: {} },
    );

    assert.equal(probeRes.status, 200, `probe failed: ${JSON.stringify(probeRes.data)}`);

    return { linkId: link.linkId };
}

after(() => {
    cleanUp();
});

describe("Peer follow pacing and lost-wakeup regressions", () => {
    test("waitForAgentEvents wakes immediately when recordRunEnded commits during initial read", async () => {
        const bag = makeBag();

        try {
            const appA = await openDisposableApp(bag, "pfp-wake-a", { peerDisplayName: "Home A" });
            const appB = await openDisposableApp(bag, "pfp-wake-b", {
                peerDisplayName: "Remote B",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const srvA = await startObservedServer(bag, appA);
            const srvB = await startObservedServer(bag, appB);
            const { linkId } = await pairApps({
                appA,
                baseA: srvA.base,
                appB,
                baseB: srvB.base,
            });

            const started = await appA.peerClient().startSessionAsAgent(linkId, {
                operationKey: formatPeerOperationKey(Date.now(), "pfp-lost-wakeup-regression-0001"),
                folder: "Workspace",
                title: "Lost wakeup regression",
                message: "run once",
                model: ALLOWED_MODEL,
            });
            const sessionId = started.sessionId;
            const journal = appB.peerRunOutcomes()!;
            const incoming = appB.peerService()!.getIncomingLink(linkId);

            assert.ok(incoming !== undefined, "expected confirmed incoming link on B");

            const principal = createPeerPrincipal(incoming);

            await until(async () => {
                const page = await journal.readAgentEvents(principal);

                return page.events.length >= 1;
            }, "initial peer run outcome recorded");

            const baseline = await journal.readAgentEvents(principal);
            const cursor = baseline.nextCursor;

            // Intercept the initial snapshot read inside waitForAgentEvents so recordRunEnded
            // commits AFTER the snapshot is read but BEFORE waitForAgentEvents adds its poller.
            const originalSnapshot = appB.harness.snapshot.bind(appB.harness) as (
                ...args: unknown[]
            ) => Promise<unknown>;
            let intercepted = false;

            appB.harness.snapshot = (async (...args: unknown[]) => {
                const snap = await originalSnapshot(...args);

                if (!intercepted && args[0] === PeerRunOutcomesDoc) {
                    intercepted = true;
                    appB.harness.snapshot = originalSnapshot as typeof appB.harness.snapshot;

                    const recorded = await journal.recordRunEnded({
                        sessionId,
                        linkId,
                        outcome: "done",
                        submissionIds: ["sub-lost-wakeup-1"],
                        lastInputEntryId: 99_001,
                        isPeerAttributed: true,
                    });

                    assert.ok(recorded !== undefined, "expected synthetic run outcome to commit");
                }

                return snap;
            }) as typeof appB.harness.snapshot;

            const startedAt = Date.now();
            const res = await journal.waitForAgentEvents(principal, {
                cursor,
                waitMs: 5_000,
            });
            const elapsedMs = Date.now() - startedAt;

            assert.equal(
                intercepted,
                true,
                "expected initial PeerRunOutcomesDoc read interception",
            );
            assert.ok(
                elapsedMs < 500,
                `waitForAgentEvents slept ${elapsedMs}ms instead of waking immediately on committed event`,
            );
            assert.equal(res.events.length, 1);
            assert.deepEqual(res.events[0]!.submissionIds, ["sub-lost-wakeup-1"]);
            assert.equal(res.events[0]!.sessionId, sessionId);
        } finally {
            await closeBag(bag);
        }
    });

    test("PeerClient outbound pacer accounts for pair, probe, descriptor, and person traffic without 429 lockout", async () => {
        const bag = makeBag();
        const clock = fakeClock();

        try {
            const appA = await openDisposableApp(bag, "pfp-pace-a", {
                peerDisplayName: "Home A",
                now: clock.now,
                peerRelayLimits: { capabilityCacheTtlMs: 1_000 },
            });
            const appB = await openDisposableApp(bag, "pfp-pace-b", {
                peerDisplayName: "Remote B",
                now: clock.now,
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const srvA = await startObservedServer(bag, appA);
            const srvB = await startObservedServer(bag, appB);

            // 2 requests (descriptor + pair) + 1 request (initial probe) = 3 requests at t=0.
            const { linkId } = await pairApps({
                appA,
                baseA: srvA.base,
                appB,
                baseB: srvB.base,
            });
            const clientA = appA.peerClient();

            // Second probe on already-probed link: probe (1) + #refreshCapabilitiesAfterProbe descriptor (1) = +2 (total 5).
            const probe2 = await clientA.probe(linkId);

            assert.equal(probe2.ok, true, "second probe should verify cleanly");

            // Expire capability cache (1s TTL) while staying inside the 60s rolling window:
            // first person listSessions triggers #fetchPinnedCapabilitiesOnce descriptor (1) + sessions (1) = +2 (total 7).
            clock.advance(2_000);
            await clientA.listSessions(linkId);

            // 19 more person listSessions calls bring total outbound requests in the 60s window to 26
            // (= AGENT_PACER_HARD_LIMIT), strictly under B's 30/60s DEFAULT_PEER_INGRESS_LIMITS cap.
            for (let i = 0; i < 19; i += 1) {
                await clientA.listSessions(linkId);
            }

            assert.equal(
                srvB.peerRequests.length,
                26,
                `expected 26 total peer requests on B, saw ${srvB.peerRequests.length}`,
            );
            assert.equal(
                srvB.peerRequests.filter((r) => r.status === 429).length,
                0,
                "expected zero HTTP 429 responses on B",
            );

            // Advance 8s (now t=10s; oldest request at t=0 has windowRemaining = 50_000ms).
            // If every source (pair, probe, descriptor refresh, capability fetch, person relay) was
            // counted and hard-limit is NOT capped at 5_000ms, pollEventsAsAgent must schedule ~50s.
            clock.advance(8_000);

            const scheduledDelays: number[] = [];
            const originalSetTimeout = globalThis.setTimeout;

            globalThis.setTimeout = ((
                handler: (...args: unknown[]) => void,
                timeout?: number,
                ...args: unknown[]
            ) => {
                if (typeof timeout === "number") {
                    scheduledDelays.push(timeout);
                }

                return originalSetTimeout(handler, timeout, ...args);
            }) as typeof globalThis.setTimeout;

            const ac = new AbortController();
            let pollPromise: Promise<unknown>;

            try {
                pollPromise = clientA.pollEventsAsAgent(linkId, {
                    waitMs: 50,
                    signal: ac.signal,
                });
            } finally {
                globalThis.setTimeout = originalSetTimeout;
            }

            await new Promise((resolve) => setTimeout(resolve, 40));

            const maxDelay = Math.max(0, ...scheduledDelays);

            assert.ok(
                maxDelay >= 49_000,
                `expected hard-limit pacer delay >= 49_000ms (uncapped windowRemaining), saw ${JSON.stringify(scheduledDelays)}`,
            );
            assert.equal(
                srvB.peerRequests.filter((r) => r.path === "/peer/v1/events").length,
                0,
                "hard-limited pollEventsAsAgent must not fire into B's 30/60s window",
            );

            ac.abort();
            await assert.rejects(
                pollPromise,
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "TRANSPORT_ABORTED",
            );

            // Once the 60s rolling window expires on both A and B, pollEventsAsAgent fires cleanly
            // and receives HTTP 200 with zero 429s across the entire session.
            clock.advance(55_000);

            const polled = await clientA.pollEventsAsAgent(linkId, { waitMs: 50 });

            assert.deepEqual(polled.events, []);
            assert.equal(
                srvB.peerRequests.filter((r) => r.path === "/peer/v1/events" && r.status === 200)
                    .length,
                1,
                "expected post-window pollEventsAsAgent to succeed with HTTP 200",
            );
            assert.equal(
                srvB.peerRequests.filter((r) => r.status === 429).length,
                0,
                "expected zero HTTP 429 responses on B throughout test",
            );
        } finally {
            await closeBag(bag);
        }
    });
});
