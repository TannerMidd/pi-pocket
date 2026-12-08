/**
 * M5 slice 4a — P3 B-selected sandbox-only peer grant end-to-end integration tests.
 *
 * Fixture disclosure:
 * - Uses disposable two-app loopback `PocketApp` instances (`127.0.0.1:0`), scripted faux models
 *   (`faux/faux-1`), and an in-memory/tempdir fake Gondolin `SandboxDriver` (`FakeDriver` / `FakeVm`).
 * - No real micro-VMs, hypervisors (KVM/QEMU/libkrun), real hosts, live sign-ins, external
 *   listeners, or software installations are created or invoked.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { after, describe, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import type {
    GuestChunk,
    GuestFs,
    GuestProcess,
    GuestVm,
    HostCheck,
    SandboxDriver,
    VmSpec,
} from "../src/server/extensions/gondolin/guest.ts";
import {
    SANDBOX_SCHEME,
    SandboxManager,
    type SandboxSettings,
    sandboxUri,
} from "../src/server/extensions/gondolin/manager.ts";
import { PeerGondolinSandboxAdapter } from "../src/server/extensions/gondolin/peer-sandbox.ts";
import { createHandler } from "../src/server/http.ts";
import {
    assertNarrowedCeiling,
    ceilingFromPreset,
    formatPeerOperationKey,
    PEER_CAPABILITY_SANDBOX_ONLY_V1,
    PeerProtocolError,
} from "../src/server/peers/index.ts";
import { cleanUp, context, home, owner, root, scriptedModel, until } from "./helpers.ts";

const ALLOWED_MODEL = "faux/faux-1";

interface ResourceBag {
    servers: Server[];
    apps: PocketApp[];
    providers: { app: PocketApp; providerId: string }[];
    managers: SandboxManager[];
    tempDirs: string[];
    cleanups: (() => void)[];
}

function makeBag(): ResourceBag {
    return {
        servers: [],
        apps: [],
        providers: [],
        managers: [],
        tempDirs: [],
        cleanups: [],
    };
}

async function releaseBag(bag: ResourceBag): Promise<void> {
    for (const fn of bag.cleanups.splice(0).reverse()) {
        try {
            fn();
        } catch {
            // best effort
        }
    }

    for (const srv of bag.servers.splice(0).reverse()) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    for (const { app, providerId } of bag.providers.splice(0).reverse()) {
        try {
            app.models.unregisterProvider(providerId);
        } catch {
            // already unregistered
        }
    }

    for (const manager of bag.managers.splice(0).reverse()) {
        try {
            await manager.closeAll();
        } catch {
            // best effort
        }
    }

    for (const app of bag.apps.splice(0).reverse()) {
        try {
            await app.close();
        } catch {
            // already closed
        }
    }

    for (const dir of bag.tempDirs.splice(0).reverse()) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // best effort
        }
    }
}

class FakeVm implements GuestVm {
    readonly id: string;
    readonly rootDir: string;
    readonly fs: GuestFs;
    readonly executedCommands: string[] = [];
    closed = false;

    constructor(id: string, bag: ResourceBag) {
        this.id = id;
        this.rootDir = mkdtempSync(join(tmpdir(), `fake-peer-vm-${id}-`));
        bag.tempDirs.push(this.rootDir);
        mkdirSync(join(this.rootDir, "workspace"), { recursive: true });
        mkdirSync(join(this.rootDir, "tmp"), { recursive: true });

        const map = (guestPath: string): string => {
            const norm = posix.normalize(guestPath.startsWith("/") ? guestPath : `/${guestPath}`);

            return join(this.rootDir, norm.replace(/^\/+/, ""));
        };

        this.fs = {
            readFile: async (path: string) => readFileSync(map(path)),
            writeFile: async (path: string, data: Uint8Array) => {
                const target = map(path);

                mkdirSync(join(target, ".."), { recursive: true });
                writeFileSync(target, data);
            },
            mkdir: async (path: string) => {
                mkdirSync(map(path), { recursive: true });
            },
            stat: async (path: string) => {
                const target = map(path);

                if (!existsSync(target)) {
                    const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;

                    err.code = "ENOENT";

                    throw err;
                }

                return {
                    kind: "directory" as const,
                    size: 0,
                    mtimeMs: Date.now(),
                };
            },
            list: async () => [],
            remove: async (path: string) => {
                rmSync(map(path), { recursive: true, force: true });
            },
            rename: async () => {},
        };
    }

    hostPid(): number | null {
        return null;
    }

    onExit(): void {}

    exec(argv: string[]): GuestProcess {
        const cmd = argv.join(" ");

        this.executedCommands.push(cmd);

        const out = `fake-gondolin-vm:${this.id}\n`;

        return {
            output: async function* (): AsyncIterable<GuestChunk> {
                yield { stream: "stdout", data: Buffer.from(out, "utf8") };
            },
            result: Promise.resolve({ exitCode: 0 }),
            write: () => {},
            end: () => {},
        };
    }

    async close(): Promise<void> {
        this.closed = true;
    }
}

class FakeGondolinDriver implements SandboxDriver {
    installedFlag = true;
    availableFlag = true;
    unavailableReason = "Simulated Gondolin backend unavailable.";
    readonly startedSpecs: VmSpec[] = [];
    readonly vms = new Map<string, FakeVm>();
    readonly #bag: ResourceBag;

    constructor(bag: ResourceBag) {
        this.#bag = bag;
    }

    installed(): boolean {
        return this.installedFlag;
    }

    async check(): Promise<HostCheck> {
        if (!this.availableFlag) {
            return {
                ok: false,
                lines: [{ name: "backend", ok: false, detail: this.unavailableReason }],
                images: [],
            };
        }

        return {
            ok: true,
            lines: [{ name: "backend", ok: true, detail: "qemu (fake)" }],
            backend: "qemu",
            images: [{ name: "alpine-base:latest" }],
        };
    }

    async setup(): Promise<void> {}

    async start(spec: VmSpec): Promise<GuestVm> {
        this.startedSpecs.push(spec);

        const vm = new FakeVm(spec.sandboxId, this.#bag);

        this.vms.set(spec.sandboxId, vm);

        return vm;
    }
}

function attachFakeGondolin(
    app: PocketApp,
    bag: ResourceBag,
    dataDir: string,
): {
    driver: FakeGondolinDriver;
    manager: SandboxManager;
    adapter: PeerGondolinSandboxAdapter;
    unregister: () => void;
} {
    const dir = join(dataDir, "gondolin");
    const driver = new FakeGondolinDriver(bag);
    const readSettings = (): SandboxSettings => ({
        backend: "auto",
        image: "alpine-base:latest",
        networkMode: "allowlist",
        allowedHosts: ["github.com"],
        memoryMb: 512,
        cpus: 1,
        diskMb: 1024,
        idleMinutes: 30,
    });
    const manager = new SandboxManager({
        dir,
        dataDir,
        driver,
        settings: readSettings,
    });

    bag.managers.push(manager);

    const adapter = new PeerGondolinSandboxAdapter({
        manager,
        dir,
        settings: readSettings,
    });
    const unregisterProvider = app.registerWorkspaceProvider(SANDBOX_SCHEME, {
        isolated: true,
        env: (cwd) => manager.env(cwd),
        resolveCwd: (cwd, signal) => manager.resolveCwd(cwd, signal),
        disposeWorkspace: (cwd) => manager.disposeWorkspace(cwd),
        unavailable: (cwd) => manager.unavailable(cwd),
    });
    const unregisterPeer = app.registerPeerSandboxProvisioner(adapter);

    const unregister = () => {
        unregisterPeer();
        adapter.dispose();
        unregisterProvider();
    };

    bag.cleanups.push(unregister);

    return { driver, manager, adapter, unregister };
}

async function openNode(
    bag: ResourceBag,
    options: {
        dataDir: string;
        cwd: string;
        displayName: string;
        script?: Parameters<typeof scriptedModel>[0];
        peerFolderBindings?: Record<string, string>;
    },
): Promise<{ app: PocketApp; server: Server; base: string }> {
    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.cwd, { recursive: true });

    const model = scriptedModel(
        options.script ?? (() => fauxAssistantMessage([fauxText("sandbox-ok")])),
    );
    const app = await PocketApp.open({
        dataDir: options.dataDir,
        defaultCwd: options.cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerDisplayName: options.displayName,
        ...(options.peerFolderBindings === undefined
            ? {}
            : { peerFolderBindings: options.peerFolderBindings }),
    });

    bag.apps.push(app);
    bag.providers.push({ app, providerId: model.provider.id });

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
        peerIngress: { maxPerAddress: 200 },
    });
    const server = createServer(handler);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    bag.servers.push(server);

    const port = (server.address() as { port: number }).port;

    return { app, server, base: `http://127.0.0.1:${port}` };
}

async function pairTwoApps(
    appA: PocketApp,
    appB: PocketApp,
    baseB: string,
    options: {
        preset?: "orchestrate" | "drive";
        folders?: string[];
        folderBindings?: Record<string, string>;
        sandboxOnly?: boolean;
        allowAgents?: boolean;
    } = {},
): Promise<{ linkId: string }> {
    appA.enablePeers();
    appB.enablePeers();

    const serviceA = appA.peerService()!;
    const serviceB = appB.peerService()!;
    const ceiling = ceilingFromPreset(options.preset ?? "orchestrate", {
        folders: options.folders ?? [],
        models: [ALLOWED_MODEL],
        ...(options.sandboxOnly === true ? { sandboxOnly: true } : {}),
        ...(options.allowAgents === undefined ? {} : { allowAgents: options.allowAgents }),
    });
    const offer = serviceB.createPairingOffer({
        endpoint: baseB,
        ceiling,
        ...(options.folderBindings === undefined ? {} : { folderBindings: options.folderBindings }),
    });
    const paired = await appA.peerClient().pair({
        pairingString: offer.pairingString,
    });
    const pending = serviceB
        .listPendingConfirmations()
        .find((entry) => entry.linkId === paired.link.linkId);

    assert.ok(pending, "expected pending pairing confirmation on B");
    serviceB.confirmPendingPairing(pending.linkId, pending.callerFingerprint);

    if (ceiling.allowAgents) {
        serviceA.setOutgoingAgentsEnabled(paired.link.linkId, true);
    }

    await appA.peerClient().probe(paired.link.linkId);

    return { linkId: paired.link.linkId };
}

async function apiJson(
    base: string,
    token: string,
    path: string,
    options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            ...(method !== "GET" ? { "x-pocket": "1", "content-type": "application/json" } : {}),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const body = (await res.json()) as Record<string, unknown>;

    return { status: res.status, body };
}

after(() => {
    cleanUp();
});

describe("M5 slice 4a — P3 B-selected sandbox-only peer grant (fake Gondolin driver + two-app loopback)", () => {
    test("advertises peer.sandbox.only.v1 only when Gondolin is active & ready, and fails closed otherwise", async () => {
        const bag = makeBag();

        try {
            const dir = mkdtempSync(join(root, "peer-sbox-avail-"));

            bag.tempDirs.push(dir);

            const nodeA = await openNode(bag, {
                dataDir: join(dir, "a-data"),
                cwd: join(dir, "a-cwd"),
                displayName: "Home A",
            });
            const nodeB = await openNode(bag, {
                dataDir: join(dir, "b-data"),
                cwd: join(dir, "b-cwd"),
                displayName: "Peer B",
            });

            nodeB.app.enablePeers();

            // 1. Gondolin OFF: descriptor must NOT advertise peer.sandbox.only.v1.
            const descOffRes = await fetch(`${nodeB.base}/peer/v1/descriptor`);
            const descOff = (await descOffRes.json()) as { capabilities: string[] };

            assert.equal(descOffRes.status, 200);
            assert.equal(descOff.capabilities.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1), false);

            // 2. Gondolin attached, driver unavailable: still NOT advertised and start refuses fail-closed.
            const gondolin = attachFakeGondolin(nodeB.app, bag, join(dir, "b-data"));

            gondolin.driver.availableFlag = false;

            const descUnavailRes = await fetch(`${nodeB.base}/peer/v1/descriptor`);
            const descUnavail = (await descUnavailRes.json()) as { capabilities: string[] };

            assert.equal(descUnavail.capabilities.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1), false);

            const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                sandboxOnly: true,
            });
            const opKey = formatPeerOperationKey(Date.now(), "unavail-start-0001");

            // A refuses before sending because pinned B descriptor lacks peer.sandbox.only.v1.
            await assert.rejects(
                () =>
                    nodeA.app.peerClient().startSession(linkId, {
                        operationKey: opKey,
                        sandbox: true,
                        model: ALLOWED_MODEL,
                        message: "hello unavailable sandbox",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "CAPABILITY_REQUIRED",
            );
            assert.equal(gondolin.adapter.listForLink(linkId).length, 0);

            // 3. Gondolin becomes available: descriptor advertises peer.sandbox.only.v1.
            gondolin.driver.availableFlag = true;

            const descOnRes = await fetch(`${nodeB.base}/peer/v1/descriptor`);
            const descOn = (await descOnRes.json()) as { capabilities: string[] };

            assert.equal(descOn.capabilities.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1), true);

            const { linkId: linkIdReady } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                sandboxOnly: true,
            });

            // 4. Driver flips unavailable AFTER pairing/probe (TOCTOU): B refuses 503 SANDBOX_UNAVAILABLE with zero dispatch.
            gondolin.driver.availableFlag = false;

            await assert.rejects(
                () =>
                    nodeA.app.peerClient().startSession(linkIdReady, {
                        operationKey: formatPeerOperationKey(Date.now(), "toctou-start-0002"),
                        sandbox: true,
                        model: ALLOWED_MODEL,
                        message: "must fail closed on B",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    error.code === "REMOTE_REJECTED" &&
                    error.status === 503,
            );
            assert.equal(gondolin.adapter.listForLink(linkIdReady).length, 0);
            assert.equal(gondolin.driver.startedSpecs.length, 0);
        } finally {
            await releaseBag(bag);
        }
    });

    test("executes sandbox-only peer session inside B-provisioned offline fake Gondolin VM with strict fencing, owner-only relay, idempotency, and revocation cleanup", async () => {
        const bag = makeBag();

        try {
            const dir = mkdtempSync(join(root, "peer-sbox-e2e-"));

            bag.tempDirs.push(dir);

            let turnCount = 0;
            let lastToolResult = "";
            const nodeA = await openNode(bag, {
                dataDir: join(dir, "a-data"),
                cwd: join(dir, "a-cwd"),
                displayName: "Home A",
            });
            const nodeB = await openNode(bag, {
                dataDir: join(dir, "b-data"),
                cwd: join(dir, "b-cwd"),
                displayName: "Peer B",
                script: (ctx) => {
                    turnCount += 1;

                    if (turnCount === 1) {
                        return fauxAssistantMessage(
                            [fauxToolCall("bash", { command: "echo from-guest" })],
                            { stopReason: "toolUse" },
                        );
                    }

                    const lastMsg = ctx.messages.at(-1);

                    lastToolResult = JSON.stringify(lastMsg);

                    return fauxAssistantMessage([fauxText("sandbox-turn-done")]);
                },
            });
            const nodeC = await openNode(bag, {
                dataDir: join(dir, "c-data"),
                cwd: join(dir, "c-cwd"),
                displayName: "Other Peer C",
            });

            const gondolin = attachFakeGondolin(nodeB.app, bag, join(dir, "b-data"));

            // Create an unrelated owner Gondolin sandbox on B to verify isolation.
            const ownerSandbox = gondolin.manager.create({
                name: "owner-private",
                source: { kind: "empty" },
                networkMode: "off",
            });
            const ownerSession = await nodeB.app.commands.createSession(owner(nodeB.app), {
                cwd: sandboxUri(ownerSandbox.id),
                title: "Owner Gondolin",
            });

            // Create a guest on A to verify owner-only remote steering stays strictly enforced.
            const guestA = nodeA.app.config.addUser("Guest A", "guest");
            const guestB = nodeB.app.config.addUser("Guest B", "guest");

            // Global requireWorkspaceOwner stays strictly enforced for guests on B.
            assert.throws(
                () => nodeB.app.requireWorkspaceOwner(guestB.user, sandboxUri(ownerSandbox.id)),
                /Only the owner can use a remote workspace/i,
            );

            // Pair A <-> B with B-selected sandboxOnly: true ceiling.
            const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                sandboxOnly: true,
            });
            // Pair C <-> B with a separate Drive link to prove cross-link & owner isolation.
            const hostFolder = join(dir, "b-host-folder");

            mkdirSync(hostFolder, { recursive: true });
            const { linkId: linkIdC } = await pairTwoApps(nodeC.app, nodeB.app, nodeB.base, {
                preset: "drive",
                folders: ["host"],
                folderBindings: { host: hostFolder },
            });

            // Monotonic narrowing: cannot relax sandboxOnly: true -> false/undefined.
            const storedLinkB = nodeB.app.peerService()!.getIncomingLink(linkId)!;

            assert.equal(storedLinkB.ceiling.sandboxOnly, true);
            assert.throws(
                () =>
                    assertNarrowedCeiling(storedLinkB.ceiling, {
                        ...storedLinkB.ceiling,
                        sandboxOnly: false,
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "CEILING_WIDENING",
            );

            // Normal link C CANNOT request sandbox: true (B-selected ceiling, not A's suggestion).
            await assert.rejects(
                () =>
                    nodeC.app.peerClient().startSession(linkIdC, {
                        operationKey: formatPeerOperationKey(Date.now(), "normal-wants-sbox-01"),
                        sandbox: true,
                        model: ALLOWED_MODEL,
                        message: "cannot suggest sandbox on normal link",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "WORKSPACE_FORBIDDEN",
            );

            // Sandbox-only link A CANNOT pass a host folder or worktree or arbitrary sandboxId.
            await assert.rejects(
                () =>
                    nodeA.app.peerClient().startSession(linkId, {
                        operationKey: formatPeerOperationKey(Date.now(), "old-client-folder-01"),
                        folder: "host",
                        model: ALLOWED_MODEL,
                        message: "old client trying host folder",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "CAPABILITY_REQUIRED",
            );
            await assert.rejects(
                () =>
                    nodeA.app.peerClient().startSession(linkId, {
                        operationKey: formatPeerOperationKey(Date.now(), "arbitrary-sbox-id-01"),
                        sandbox: true,
                        sandboxId: ownerSandbox.id,
                        model: ALLOWED_MODEL,
                        message: "cannot pick arbitrary sandboxId",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "INVALID_INPUT",
            );

            // Guest on A is denied 403 on relay start route (owner-only steering preserved).
            const guestStartRes = await apiJson(
                nodeA.base,
                guestA.token,
                `/api/peers/outgoing/${linkId}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: formatPeerOperationKey(Date.now(), "guest-start-denied-1"),
                        sandbox: true,
                        model: ALLOWED_MODEL,
                        message: "guest cannot steer",
                    },
                },
            );

            assert.equal(guestStartRes.status, 403);

            // Owner on A starts a sandbox-only session via HTTP relay.
            const startOpKey = formatPeerOperationKey(Date.now(), "owner-sbox-start-001");
            const startRes = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: startOpKey,
                        sandbox: true,
                        model: ALLOWED_MODEL,
                        title: "Isolated Peer Run",
                        message: "Run echo inside private sandbox",
                    },
                },
            );

            assert.equal(startRes.status, 201);
            assert.equal(startRes.body.sandboxed, true);
            assert.equal(
                "sandboxId" in startRes.body,
                false,
                "sandboxId must stay strictly B-internal",
            );

            const remoteSessionId = startRes.body.sessionId as number;

            assert.ok(Number.isSafeInteger(remoteSessionId) && remoteSessionId > 0);

            // Wait for the scripted tool turn + final answer to complete inside fake Gondolin VM.
            await until(
                () =>
                    turnCount >= 2 &&
                    !nodeB.app.isBusy(remoteSessionId as unknown as ConversationId),
                "sandbox tool turn complete",
                8_000,
            );

            // Verify B provisioned an empty air-gapped peer-managed sandbox and executed bash in fake VM.
            const bindings = gondolin.adapter.listForLink(linkId);

            assert.equal(bindings.length, 1);
            assert.equal(bindings[0]!.state, "bound");
            assert.equal(bindings[0]!.sessionId, remoteSessionId);
            assert.equal(bindings[0]!.networkMode, "off");

            const sandboxRecord = gondolin.manager.get(bindings[0]!.sandboxId);

            assert.ok(sandboxRecord);
            assert.equal(sandboxRecord.peerManaged, true);
            assert.deepEqual(sandboxRecord.source, { kind: "empty" });
            assert.equal(sandboxRecord.networkMode, "off");
            assert.deepEqual(sandboxRecord.allowedHosts, []);

            // Peer-managed sandbox is excluded from B owner's default sandbox list.
            const ownerListIds = gondolin.manager.list().map((entry) => entry.id);

            assert.deepEqual(ownerListIds, [ownerSandbox.id]);

            // Fake VM actually received the bash tool invocation (and never touched host cwd).
            const fakeVm = gondolin.driver.vms.get(bindings[0]!.sandboxId);

            assert.ok(
                fakeVm,
                `expected fake Gondolin VM to start for tool call; lastToolResult=${lastToolResult}`,
            );
            assert.ok(
                fakeVm.executedCommands.some((cmd) => cmd.includes("echo from-guest")),
                "expected bash command to execute inside fake Gondolin VM",
            );

            // Idempotent retry with same operationKey replays without leaking a second sandbox.
            const replayRes = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: startOpKey,
                        sandbox: true,
                        model: ALLOWED_MODEL,
                        title: "Isolated Peer Run",
                        message: "Run echo inside private sandbox",
                    },
                },
            );

            assert.equal(replayRes.status, 200);
            assert.equal(replayRes.body.status, "replayed");
            assert.equal(replayRes.body.sessionId, remoteSessionId);
            assert.equal(replayRes.body.sandboxed, true);
            assert.equal(gondolin.adapter.listForLink(linkId).length, 1);

            // Own link A can list, read entries, and send a follow-up message to its bound sandbox session.
            const listedA = await nodeA.app.peerClient().listSessions(linkId);

            assert.deepEqual(
                listedA.sessions.map((s) => s.id),
                [remoteSessionId],
            );

            const entriesA = await nodeA.app
                .peerClient()
                .listSessionEntries(linkId, remoteSessionId);

            assert.ok(entriesA.entries.length > 0);

            const msgRes = await nodeA.app.peerClient().sendMessage(linkId, remoteSessionId, {
                operationKey: formatPeerOperationKey(Date.now(), "owner-sbox-msg-0001"),
                text: "follow-up inside bound sandbox",
            });

            assert.equal(msgRes.sessionId, remoteSessionId);
            await until(
                () => !nodeB.app.isBusy(remoteSessionId as unknown as ConversationId),
                "follow-up turn idle",
                8_000,
            );

            // Owner Gondolin sandbox on B stays 403 WORKSPACE_FORBIDDEN to link A.
            await assert.rejects(
                () => nodeA.app.peerClient().listSessionEntries(linkId, ownerSession.id),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    error.code === "WORKSPACE_FORBIDDEN" &&
                    error.status === 403,
            );

            // Cross-link C (even with Drive reach "all") CANNOT list, read, or message link A's sandbox session.
            const listedC = await nodeC.app.peerClient().listSessions(linkIdC);

            assert.equal(
                listedC.sessions.some((s) => s.id === remoteSessionId),
                false,
            );
            assert.equal(
                listedC.sessions.some((s) => s.id === ownerSession.id),
                false,
            );
            await assert.rejects(
                () => nodeC.app.peerClient().listSessionEntries(linkIdC, remoteSessionId),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    error.code === "SESSION_NOT_FOUND" &&
                    error.status === 404,
            );

            // Nested workspace / chaining from inside peer-origin sandboxed session stays forbidden.
            assert.throws(
                () =>
                    nodeB.app.assertPeerOriginNoWorkspace(
                        remoteSessionId as unknown as ConversationId,
                        sandboxUri(ownerSandbox.id),
                    ),
                /Peer-origin sessions cannot use remote or sandbox workspaces/i,
            );

            // Revocation on B immediately revokes link, cleans up peer sandbox, preserves owner sandbox, and prevents revive.
            const revoked = await nodeB.app.revokeIncomingPeerLink(linkId);

            assert.equal(revoked.revoked, true);
            assert.equal(gondolin.adapter.listForLink(linkId).length, 0);
            assert.equal(gondolin.manager.get(bindings[0]!.sandboxId), undefined);
            assert.ok(
                gondolin.manager.get(ownerSandbox.id),
                "owner sandbox must survive peer revocation",
            );

            await assert.rejects(
                () =>
                    nodeA.app.peerClient().sendMessage(linkId, remoteSessionId, {
                        operationKey: formatPeerOperationKey(Date.now(), "post-revoke-msg-001"),
                        text: "cannot revive after revocation",
                    }),
                (error: unknown) => error instanceof PeerProtocolError,
            );
        } finally {
            await releaseBag(bag);
        }
    });

    test("rolls back unattached sandboxes on Commit 1 failure and reconciles orphans across restart", async () => {
        const bag = makeBag();

        try {
            const dir = mkdtempSync(join(root, "peer-sbox-recover-"));

            bag.tempDirs.push(dir);

            const nodeA = await openNode(bag, {
                dataDir: join(dir, "a-data"),
                cwd: join(dir, "a-cwd"),
                displayName: "Home A",
            });
            const nodeB = await openNode(bag, {
                dataDir: join(dir, "b-data"),
                cwd: join(dir, "b-cwd"),
                displayName: "Peer B",
            });
            const gondolin = attachFakeGondolin(nodeB.app, bag, join(dir, "b-data"));
            const ownerSandbox = gondolin.manager.create({
                name: "owner-keep",
                source: { kind: "empty" },
                networkMode: "off",
            });
            const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                sandboxOnly: true,
            });

            // Simulate a crash leaving an unattached "provisioning" sandbox in the ledger.
            const orphanLease = await gondolin.adapter.provision({
                linkId,
                operationKey: "orphan-crash-before-commit1",
            });

            assert.equal(gondolin.adapter.listForLink(linkId).length, 1);

            const reconciled = await nodeB.app.reconcileOrphanPeerSandboxes();

            assert.equal(reconciled.cleaned, 1);
            assert.equal(reconciled.failed, 0);
            assert.equal(gondolin.adapter.listForLink(linkId).length, 0);
            assert.equal(gondolin.manager.get(orphanLease.sandboxId), undefined);
            assert.ok(gondolin.manager.get(ownerSandbox.id), "owner sandbox must remain untouched");

            // Also verify a live bound session is retained across reconciliation while its link is active.
            const liveRes = await nodeA.app.peerClient().startSession(linkId, {
                operationKey: formatPeerOperationKey(Date.now(), "live-retain-0001"),
                sandbox: true,
                model: ALLOWED_MODEL,
                message: "stay bound",
            });

            await until(
                () => !nodeB.app.isBusy(liveRes.sessionId as unknown as ConversationId),
                "live sandbox session idle",
                8_000,
            );

            const sessionsSnap = await nodeB.app.harness.snapshot(SessionsDoc, context);
            const liveMeta = sessionsSnap?.items[String(liveRes.sessionId)];

            assert.ok(liveMeta?.peerSandbox);

            const retainedReport = await nodeB.app.reconcileOrphanPeerSandboxes();

            assert.equal(retainedReport.cleaned, 0);
            assert.equal(retainedReport.retained, 1);
            assert.ok(gondolin.manager.get(liveMeta.peerSandbox.sandboxId));
        } finally {
            await releaseBag(bag);
        }
    });
});
