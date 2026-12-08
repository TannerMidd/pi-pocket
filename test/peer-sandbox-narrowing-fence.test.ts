/**
 * M5 P3 slice 4b — Sandbox-only narrowing fence, queue/restart/pending-receipt, approval/outcome,
 * and post-narrowing Gondolin sandbox regression tests.
 *
 * Fixture disclosure:
 * - Uses disposable loopback `PocketApp` instances (`127.0.0.1:0`), scripted faux models
 *   (`faux/faux-1`), and an in-memory/tempdir fake Gondolin `SandboxDriver` (`FakeGondolinDriver` /
 *   `FakeVm`).
 * - No real micro-VMs, hypervisors (KVM/QEMU/libkrun), real hosts, live sign-ins, external
 *   listeners, or software installations are created or invoked.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { after, describe, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId, SubmissionId, TaskId } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import {
    PeerAdmissionDoc,
    PeerQueueDoc,
    PeerStartInputDoc,
    SessionsDoc,
} from "../src/server/docs.ts";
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
} from "../src/server/extensions/gondolin/manager.ts";
import { PeerGondolinSandboxAdapter } from "../src/server/extensions/gondolin/peer-sandbox.ts";
import { createHandler } from "../src/server/http.ts";
import {
    assertPeerSessionAccess,
    ceilingFromPreset,
    createPeerOrigin,
    createPeerPrincipal,
    evaluatePeerIncomingOperationAccess,
    evaluatePeerSessionAccess,
    formatPeerOperationKey,
    generateEphemeralPeerIdentity,
    PEER_LINKS_FILE,
    PEER_STORAGE_DIR,
    type PeerApprovalItem,
    type PeerCallerRole,
    type PeerHttpMethod,
    PeerMutationDelivery,
    type PeerPrincipal,
    PeerProtocolError,
    type PeerSessionSubject,
    type PeerSessionSummary,
    pruneFolderBindingsToCeiling,
    pruneWorktreeRepoRootsToCeiling,
    resolvePeerAllowedFolders,
} from "../src/server/peers/index.ts";
import {
    cleanUp,
    context,
    home,
    lastText,
    modelTexts,
    newSession,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";

const ALLOWED_MODEL = "faux/faux-1";

interface Latch {
    readonly promise: Promise<void>;
    release(): void;
}

function makeLatch(): Latch {
    let releaseFn: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
        releaseFn = resolve;
    });

    return {
        promise,
        release() {
            releaseFn?.();
        },
    };
}

async function waitLatchOrAbort(latch: Latch, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return;
    }

    await new Promise<void>((resolve) => {
        const onAbort = () => resolve();

        signal?.addEventListener("abort", onAbort, { once: true });
        void latch.promise.then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        });
    });
}

interface ResourceBag {
    latches: Latch[];
    servers: Server[];
    apps: PocketApp[];
    providers: { app: PocketApp; providerId: string }[];
    managers: SandboxManager[];
    tempDirs: string[];
    cleanups: (() => void)[];
}

function makeBag(): ResourceBag {
    return {
        latches: [],
        servers: [],
        apps: [],
        providers: [],
        managers: [],
        tempDirs: [],
        cleanups: [],
    };
}

async function releaseBag(bag: ResourceBag): Promise<void> {
    for (const latch of bag.latches.splice(0)) {
        try {
            latch.release();
        } catch {
            // best effort
        }
    }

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
        this.rootDir = mkdtempSync(join(tmpdir(), `fake-narrow-vm-${id}-`));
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

        const out = `fake-vm:${this.id}\n`;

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
                lines: [{ name: "backend", ok: false, detail: "unavailable (fake)" }],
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
} {
    const dir = join(dataDir, "gondolin");
    const driver = new FakeGondolinDriver(bag);
    const readSettings = (): SandboxSettings => ({
        backend: "auto",
        image: "alpine-base:latest",
        networkMode: "allowlist",
        allowedHosts: ["example.com"],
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

    bag.cleanups.push(() => {
        unregisterPeer();
        adapter.dispose();
        unregisterProvider();
    });

    return { driver, manager, adapter };
}

function initGitRepo(repoDir: string): void {
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# host repo\n", "utf8");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test Owner"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "owner@example.test"], {
        cwd: repoDir,
        stdio: "ignore",
    });
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });
}

interface ScriptCall {
    readonly lastUserText: string;
    readonly signal?: AbortSignal;
}

async function openNode(
    bag: ResourceBag,
    options: {
        dataDir: string;
        cwd: string;
        displayName: string;
        script?: (
            call: ScriptCall,
        ) =>
            | Promise<ReturnType<typeof fauxAssistantMessage>>
            | ReturnType<typeof fauxAssistantMessage>;
        peerFolderBindings?: Record<string, string>;
    },
): Promise<{ app: PocketApp; server: Server; base: string }> {
    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.cwd, { recursive: true });

    const model = scriptedModel((transcriptContext, streamOptions) => {
        const text = lastText(
            transcriptContext as { messages: readonly { role: string; content: unknown }[] },
        ).text;

        if (options.script === undefined) {
            return fauxAssistantMessage([fauxText("ok")]);
        }

        return options.script({
            lastUserText: text,
            signal: streamOptions?.signal,
        });
    });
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
        peerIngress: { maxPerAddress: 300 },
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
        allowWorktree?: boolean;
        allowApprove?: boolean;
        allowAgents?: boolean;
        sandboxOnly?: boolean;
    } = {},
): Promise<{ linkId: string }> {
    appA.enablePeers();
    appB.enablePeers();

    const serviceA = appA.peerService()!;
    const serviceB = appB.peerService()!;
    const ceiling = ceilingFromPreset(options.preset ?? "orchestrate", {
        folders: options.folders ?? [],
        models: [ALLOWED_MODEL],
        ...(options.allowWorktree === true ? { allowWorktree: true } : {}),
        ...(options.allowApprove === true ? { allowApprove: true } : {}),
        ...(options.allowAgents === undefined ? {} : { allowAgents: options.allowAgents }),
        ...(options.sandboxOnly === true ? { sandboxOnly: true } : {}),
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

async function signedPeerRequest<T = Record<string, unknown>>(
    appA: PocketApp,
    baseB: string,
    linkId: string,
    options: {
        method: PeerHttpMethod;
        path: string;
        query?: string;
        role?: PeerCallerRole;
        body?: unknown;
    },
): Promise<{ status: number; data: T }> {
    const rawBody =
        options.body === undefined
            ? new Uint8Array(0)
            : Buffer.from(JSON.stringify(options.body), "utf8");
    const signed = appA.peerService()!.signOutgoingRequest({
        linkId,
        role: options.role ?? "person",
        method: options.method,
        path: options.path,
        ...(options.query === undefined ? {} : { query: options.query }),
        rawBody,
    });
    const url =
        options.query === undefined
            ? `${baseB}${options.path}`
            : `${baseB}${options.path}?${options.query}`;
    const res = await fetch(url, {
        method: options.method,
        headers: {
            ...(signed.signed.headers as Record<string, string>),
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: rawBody }),
    });
    const text = await res.text();
    const data = (text === "" ? {} : JSON.parse(text)) as T;

    return { status: res.status, data };
}

function makeSandboxPrincipal(linkId: string): PeerPrincipal {
    const id = generateEphemeralPeerIdentity();
    const ceiling = ceilingFromPreset("orchestrate", {
        folders: [],
        models: [ALLOWED_MODEL],
        allowApprove: true,
        allowAgents: true,
        sandboxOnly: true,
    });

    return createPeerPrincipal({
        direction: "incoming",
        linkId,
        peerId: id.id,
        publicKey: id.publicKey,
        fingerprint: id.fingerprint,
        peerName: "Home A",
        ceiling,
        folderBindings: Object.freeze({}),
        confirmedAt: 1_000,
        lastUsedAt: 1_000,
    });
}

after(() => {
    cleanUp();
});

describe("M5 P3 slice 4b — sandbox-only narrowing fence, queue/restart/pending-receipt, and sandbox isolation", () => {
    test("(a) pure fence unit tests enforce sandboxOnly ceiling fail-closed without existence oracles", () => {
        const linkA = "a".repeat(32);
        const linkB = "b".repeat(32);
        const originA = createPeerOrigin(linkA);
        const originB = createPeerOrigin(linkB);
        const sandboxPrincipal = makeSandboxPrincipal(linkA);
        const normalPrincipal = createPeerPrincipal({
            direction: "incoming",
            linkId: linkA,
            peerId: sandboxPrincipal.peerId,
            publicKey: generateEphemeralPeerIdentity().publicKey,
            fingerprint: generateEphemeralPeerIdentity().fingerprint,
            peerName: "Home A",
            ceiling: ceilingFromPreset("orchestrate", {
                folders: ["repo"],
                models: [ALLOWED_MODEL],
                allowWorktree: true,
            }),
            folderBindings: Object.freeze({ repo: "/srv/repo" }),
            worktreeRepoRoots: Object.freeze({ repo: "/srv/repo" }),
            confirmedAt: 1_000,
            lastUsedAt: 1_000,
        });

        const baseSubject: Omit<PeerSessionSubject, "sessionId"> = {
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: false,
            isWorkspace: false,
            peerOrigin: undefined,
        };

        const preNarrowHost: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 10,
            peerOrigin: originA,
        };
        const preNarrowWorktree: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 11,
            peerOrigin: originA,
        };
        const unrelatedLocal: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 12,
        };
        const foreignSandboxActive: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 13,
            isWorkspace: true,
            peerOrigin: originB,
            peerSandboxLinkId: linkB,
        };
        const foreignSandboxDestroyed: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 14,
            isWorkspace: true,
            peerOrigin: originB,
        };
        const ownerSandbox: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 15,
            isWorkspace: true,
        };
        const staleOwnSandbox: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 16,
            isWorkspace: true,
            peerOrigin: originA,
        };
        const forgedSandboxLinkId: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 17,
            isWorkspace: true,
            peerOrigin: originA,
            peerSandboxLinkId: linkB,
        };
        const forgedUnownedSandbox: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 18,
            isWorkspace: true,
            peerOrigin: undefined,
            peerSandboxLinkId: linkA,
        };
        const verifiedOwnSandbox: PeerSessionSubject = {
            ...baseSubject,
            sessionId: 19,
            isWorkspace: true,
            peerOrigin: originA,
            peerSandboxLinkId: linkA,
        };

        // Pre-narrowing own-link host & worktree sessions -> 403 WORKSPACE_FORBIDDEN ("sandbox_required")
        for (const subject of [preNarrowHost, preNarrowWorktree]) {
            assert.deepEqual(evaluatePeerSessionAccess(sandboxPrincipal, subject), {
                allowed: false,
                status: 403,
                code: "WORKSPACE_FORBIDDEN",
                reason: "sandbox_required",
            });
            assert.throws(
                () => assertPeerSessionAccess(sandboxPrincipal, subject),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    error.status === 403 &&
                    error.code === "WORKSPACE_FORBIDDEN" &&
                    !error.message.includes("/") &&
                    !error.message.includes("gondolin"),
            );

            for (const op of ["read", "message", "stop", "archive", "approve", "start"] as const) {
                const decision = evaluatePeerIncomingOperationAccess({
                    principal: sandboxPrincipal,
                    role: "person",
                    operation: op,
                    subject,
                });

                assert.equal(decision.allowed, false, `op=${op} must deny pre-narrow host session`);

                if (!decision.allowed) {
                    assert.equal(decision.status, 403);
                    assert.equal(decision.code, "WORKSPACE_FORBIDDEN");
                    assert.equal(decision.reason, "sandbox_required");
                }
            }
        }

        // Unrelated local non-workspace session -> 404 SESSION_NOT_FOUND ("outside_own_reach")
        assert.deepEqual(evaluatePeerSessionAccess(sandboxPrincipal, unrelatedLocal), {
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "outside_own_reach",
        });

        // Foreign-link sandboxes (active or destroyed) -> 404 SESSION_NOT_FOUND ("foreign_peer_origin")
        for (const foreign of [foreignSandboxActive, foreignSandboxDestroyed]) {
            assert.deepEqual(evaluatePeerSessionAccess(sandboxPrincipal, foreign), {
                allowed: false,
                status: 404,
                code: "SESSION_NOT_FOUND",
                reason: "foreign_peer_origin",
            });
        }

        // Owner Gondolin sandbox + stale/forged peerSandboxLinkId -> 403 WORKSPACE_FORBIDDEN ("workspace")
        for (const badWs of [
            ownerSandbox,
            staleOwnSandbox,
            forgedSandboxLinkId,
            forgedUnownedSandbox,
        ]) {
            assert.deepEqual(evaluatePeerSessionAccess(sandboxPrincipal, badWs), {
                allowed: false,
                status: 403,
                code: "WORKSPACE_FORBIDDEN",
                reason: "workspace",
            });
        }

        // Exact B-issued verified own-link sandbox -> allowed for sandboxOnly principal!
        assert.deepEqual(evaluatePeerSessionAccess(sandboxPrincipal, verifiedOwnSandbox), {
            allowed: true,
        });

        for (const op of ["read", "message", "stop", "archive", "approve", "start"] as const) {
            const personDecision = evaluatePeerIncomingOperationAccess({
                principal: sandboxPrincipal,
                role: "person",
                operation: op,
                subject: verifiedOwnSandbox,
            });

            assert.equal(
                personDecision.allowed,
                true,
                `person op=${op} must be allowed on sandbox`,
            );
        }

        // Agent still cannot approve even on its own verified sandbox
        const agentApprove = evaluatePeerIncomingOperationAccess({
            principal: sandboxPrincipal,
            role: "agent",
            operation: "approve",
            subject: verifiedOwnSandbox,
        });

        assert.equal(agentApprove.allowed, false);

        // Normal (non-sandboxOnly) principal must NEVER access workspace sessions even if peerSandboxLinkId is set
        assert.deepEqual(evaluatePeerSessionAccess(normalPrincipal, verifiedOwnSandbox), {
            allowed: false,
            status: 403,
            code: "WORKSPACE_FORBIDDEN",
            reason: "workspace",
        });

        // Narrowing helpers clear host folder bindings & worktree roots cleanly for sandboxOnly
        const narrowedBindings = pruneFolderBindingsToCeiling(
            { repo: "/srv/repo" },
            sandboxPrincipal.ceiling,
        );
        const narrowedFromUndefined = pruneFolderBindingsToCeiling(
            undefined,
            sandboxPrincipal.ceiling,
        );
        const narrowedWorktrees = pruneWorktreeRepoRootsToCeiling(
            { repo: "/srv/repo" },
            sandboxPrincipal.ceiling,
            narrowedBindings,
        );

        assert.deepEqual(narrowedBindings, {});
        assert.deepEqual(narrowedFromUndefined, {});
        assert.equal(narrowedWorktrees, undefined);
        assert.deepEqual(
            resolvePeerAllowedFolders(
                sandboxPrincipal.ceiling,
                new Map([["repo", "/srv/repo"]]),
                new Set(["repo"]),
            ),
            [],
        );
    });

    test("(b & d) normal -> sandboxOnly narrowing clears host bindings, fences pre-narrowing session across list/read/entries/message/stop/archive/approve/outcomes, and preserves B owner local work", async () => {
        const bag = makeBag();

        try {
            const dir = mkdtempSync(join(root, "peer-sbox-narrow-e2e-"));

            bag.tempDirs.push(dir);

            const hostRepo = join(dir, "host-repo");

            initGitRepo(hostRepo);

            const guardTurnHold = makeLatch();

            bag.latches.push(guardTurnHold);

            let guardTurnReached: (() => void) | undefined;
            const guardTurnReady = new Promise<void>((resolve) => {
                guardTurnReached = resolve;
            });

            const nodeA = await openNode(bag, {
                dataDir: join(dir, "a-data"),
                cwd: join(dir, "a-cwd"),
                displayName: "Home A",
            });
            const nodeB = await openNode(bag, {
                dataDir: join(dir, "b-data"),
                cwd: join(dir, "b-cwd"),
                displayName: "Peer B",
                script: async (call) => {
                    if (call.lastUserText.includes("HOLD_FOR_GUARD_CHECK")) {
                        guardTurnReached?.();
                        await waitLatchOrAbort(guardTurnHold, call.signal);

                        return fauxAssistantMessage([fauxText("held-turn-finished")]);
                    }

                    if (call.lastUserText.includes("LOCAL_OWNER_PING")) {
                        return fauxAssistantMessage([fauxText("owner-local-pong")]);
                    }

                    return fauxAssistantMessage([fauxText("host-session-reply")]);
                },
            });

            attachFakeGondolin(nodeB.app, bag, join(dir, "b-data"));
            await nodeB.app.refreshPeerSandboxAvailability();

            // Pair a normal Orchestrate link with pinned folder binding, worktree repo root, approve, and agents.
            const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                preset: "orchestrate",
                folders: ["repo"],
                folderBindings: { repo: hostRepo },
                allowWorktree: true,
                allowApprove: true,
                allowAgents: true,
            });

            const beforeLink = nodeB.app.peerService()!.getIncomingLink(linkId)!;

            assert.ok(beforeLink.folderBindings?.repo, "expected pinned host folder binding");
            assert.ok(beforeLink.worktreeRepoRoots?.repo, "expected pinned worktree repo root");

            // 1. Start an ordinary host session before narrowing and verify it runs cleanly.
            const startedRes = await signedPeerRequest<{
                sessionId: number;
                submissionId: string;
            }>(nodeA.app, nodeB.base, linkId, {
                method: "POST",
                path: "/peer/v1/sessions",
                body: {
                    operationKey: formatPeerOperationKey(Date.now(), "pre-narrow-host-start"),
                    folder: "repo",
                    model: ALLOWED_MODEL,
                    message: "hello host session before narrow",
                    title: "Pre-narrow Host Session",
                },
            });

            assert.equal(startedRes.status, 201);
            const hostSid = startedRes.data.sessionId;
            const hostCid = hostSid as unknown as ConversationId;

            await until(
                async () => {
                    const texts = await modelTexts(nodeB.app, hostCid);

                    return texts.some((t) => t.includes("host-session-reply"));
                },
                "pre-narrow host session reply written",
                8_000,
            );
            await until(() => !nodeB.app.isBusy(hostCid), "pre-narrow host session idle", 8_000);
            await nodeB.app.peerRunOutcomes()!.flushPendingWrites();

            const listBefore = await signedPeerRequest<{ sessions: PeerSessionSummary[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: "/peer/v1/sessions" },
            );

            assert.equal(listBefore.status, 200);
            assert.equal(
                listBefore.data.sessions.some((s) => s.id === hostSid),
                true,
            );

            const entriesBefore = await signedPeerRequest<{ entries: unknown[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: `/peer/v1/sessions/${hostSid}/entries` },
            );

            assert.equal(entriesBefore.status, 200);
            assert.ok(entriesBefore.data.entries.length > 0);

            const prePrincipal = createPeerPrincipal(beforeLink);
            const outcomesBefore = await nodeB.app.peerRunOutcomes()!.readAgentEvents(prePrincipal);

            assert.equal(
                outcomesBefore.events.some((ev) => ev.sessionId === hostSid),
                true,
                "pre-narrow run outcome should be visible before narrowing",
            );

            // 2. Start a held turn on the host session and register a real Lancet Guard approval + mint challenge.
            const holdMsgRes = await signedPeerRequest(nodeA.app, nodeB.base, linkId, {
                method: "POST",
                path: `/peer/v1/sessions/${hostSid}/messages`,
                body: {
                    operationKey: formatPeerOperationKey(Date.now(), "pre-narrow-guard-msg"),
                    text: "HOLD_FOR_GUARD_CHECK",
                },
            });

            assert.equal(holdMsgRes.status, 200);
            await guardTurnReady;

            const capturedGuard = nodeB.app.capturePeerGuard(hostCid);

            assert.ok(capturedGuard, "expected captured peerGuard during active host turn");

            const approvalPromise = nodeB.app.approvals.requestPeerGuard(
                {
                    id: "appr-pre-narrow-1",
                    conversationId: hostCid,
                    tool: "bash",
                    subject: "echo safe-check",
                    reason: "Synthetic guard prompt before narrow",
                    taskId: 1 as unknown as TaskId,
                    callId: "call-pre-narrow-1",
                    createdAt: Date.now(),
                    requestedBy: prePrincipal.id,
                },
                capturedGuard,
                context,
            );

            const approvalsBefore = await signedPeerRequest<{ approvals: PeerApprovalItem[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "GET",
                    path: "/peer/v1/approvals",
                    query: `sessionId=${hostSid}`,
                },
            );

            assert.equal(approvalsBefore.status, 200);
            assert.equal(approvalsBefore.data.approvals.length, 1);
            const mintedApproval = approvalsBefore.data.approvals[0]!;

            assert.equal(mintedApproval.displayable, true);

            // 3. Honest narrowing transition on B: normal -> sandboxOnly!
            const narrowResult = await nodeB.app.narrowIncomingPeerLinkDetailed(linkId, {
                scopes: [...beforeLink.ceiling.scopes],
                reach: "own",
                folders: [],
                models: [...beforeLink.ceiling.models],
                maxSpendUsd: beforeLink.ceiling.maxSpendUsd,
                maxRunningSessions: beforeLink.ceiling.maxRunningSessions,
                maxStartsPerHour: beforeLink.ceiling.maxStartsPerHour,
                maxMessagesPerHour: beforeLink.ceiling.maxMessagesPerHour,
                allowAgents: beforeLink.ceiling.allowAgents,
                allowWorktree: false,
                sandboxOnly: true,
            });

            assert.equal(narrowResult.cleanupComplete, true);
            assert.equal(narrowResult.link.ceiling.sandboxOnly, true);
            assert.deepEqual(narrowResult.link.ceiling.folders, []);
            assert.equal(narrowResult.link.ceiling.allowWorktree, undefined);
            assert.deepEqual(narrowResult.link.folderBindings ?? {}, {});
            assert.equal(narrowResult.link.worktreeRepoRoots, undefined);

            const linksJsonText = readFileSync(
                join(dir, "b-data", PEER_STORAGE_DIR, PEER_LINKS_FILE),
                "utf8",
            );

            assert.equal(
                linksJsonText.includes(hostRepo),
                false,
                "narrowed links.json must not retain stale host folder path",
            );

            // 4. Verify pre-narrowing host session is excluded from list/approvals/outcomes/events and denied on all mutations/reads!
            const listAfter = await signedPeerRequest<{ sessions: PeerSessionSummary[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: "/peer/v1/sessions" },
            );

            assert.equal(listAfter.status, 200);
            assert.equal(
                listAfter.data.sessions.some((s) => s.id === hostSid),
                false,
                "pre-narrowing host session must be excluded from list after narrowing",
            );

            const agentListAfter = await signedPeerRequest<{ sessions: PeerSessionSummary[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: "/peer/v1/sessions", role: "agent" },
            );

            assert.equal(agentListAfter.status, 200);
            assert.equal(
                agentListAfter.data.sessions.some((s) => s.id === hostSid),
                false,
            );

            const entriesAfter = await signedPeerRequest<{ code: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: `/peer/v1/sessions/${hostSid}/entries` },
            );

            assert.equal(entriesAfter.status, 403);
            assert.equal(entriesAfter.data.code, "WORKSPACE_FORBIDDEN");

            const msgAfter = await signedPeerRequest<{ code: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "POST",
                    path: `/peer/v1/sessions/${hostSid}/messages`,
                    body: {
                        operationKey: formatPeerOperationKey(Date.now(), "post-narrow-host-msg"),
                        text: "should be denied",
                    },
                },
            );

            assert.equal(msgAfter.status, 403);
            assert.equal(msgAfter.data.code, "WORKSPACE_FORBIDDEN");

            const stopAfter = await signedPeerRequest<{ code: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "POST",
                    path: `/peer/v1/sessions/${hostSid}/stop`,
                    body: {
                        operationKey: formatPeerOperationKey(Date.now(), "post-narrow-host-stop"),
                    },
                },
            );

            assert.equal(stopAfter.status, 403);
            assert.equal(stopAfter.data.code, "WORKSPACE_FORBIDDEN");

            const archAfter = await signedPeerRequest<{ code: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "POST",
                    path: `/peer/v1/sessions/${hostSid}/archive`,
                    body: {
                        operationKey: formatPeerOperationKey(Date.now(), "post-narrow-host-arch"),
                        archived: true,
                    },
                },
            );

            assert.equal(archAfter.status, 403);
            assert.equal(archAfter.data.code, "WORKSPACE_FORBIDDEN");

            // Approvals: unfiltered list omits pre-narrowing host session; filtered list denies 403; deciding minted challenge fails!
            const approvalsAfter = await signedPeerRequest<{ approvals: PeerApprovalItem[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: "/peer/v1/approvals" },
            );

            assert.equal(approvalsAfter.status, 200);
            assert.equal(approvalsAfter.data.approvals.length, 0);

            const filteredApprovalsAfter = await signedPeerRequest<{ code: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "GET",
                    path: "/peer/v1/approvals",
                    query: `sessionId=${hostSid}`,
                },
            );

            assert.equal(filteredApprovalsAfter.status, 403);
            assert.equal(filteredApprovalsAfter.data.code, "WORKSPACE_FORBIDDEN");

            if (mintedApproval.displayable) {
                const decideAfter = await signedPeerRequest<{ code: string }>(
                    nodeA.app,
                    nodeB.base,
                    linkId,
                    {
                        method: "POST",
                        path: `/peer/v1/approvals/${mintedApproval.challenge}`,
                        body: {
                            challenge: mintedApproval.challenge,
                            sessionId: hostSid,
                            decision: "allow",
                            payloadHash: mintedApproval.payloadHash,
                        },
                    },
                );

                assert.ok(decideAfter.status === 403 || decideAfter.status === 409);
                assert.ok(
                    decideAfter.data.code === "APPROVAL_STALE" ||
                        decideAfter.data.code === "GENERATION_MISMATCH" ||
                        decideAfter.data.code === "WORKSPACE_FORBIDDEN",
                );
            }

            // Approval is still pending locally on B (not resolved by peer!) — B's owner resolves it cleanly.
            assert.equal(nodeB.app.approvals.all().length, 1);
            const pendingLocal = nodeB.app.approvals.all()[0]!;

            nodeB.app.approvals.answer(pendingLocal.id, { allow: false, by: "Owner" });
            const resolvedDecision = await approvalPromise;

            assert.equal(resolvedDecision.allow, false);

            // Release the held turn and wait for idle.
            guardTurnHold.release();
            await until(() => !nodeB.app.isBusy(hostCid), "held turn settles", 8_000);
            await nodeB.app.peerRunOutcomes()!.flushPendingWrites();

            // Run outcomes & P1 event feed must NOT leak the pre-narrowing host session after narrowing!
            const postPrincipal = createPeerPrincipal(narrowResult.link);
            const outcomesAfter = await nodeB.app.peerRunOutcomes()!.readAgentEvents(postPrincipal);

            assert.equal(
                outcomesAfter.events.some((ev) => ev.sessionId === hostSid),
                false,
                "run outcomes must exclude pre-narrowing host session after narrowing",
            );
            assert.equal(
                (outcomesAfter.sessionSpend ?? []).some((pt) => pt.sessionId === hostSid),
                false,
                "sessionSpend must exclude pre-narrowing host session after narrowing",
            );

            const feedAfter = nodeB.app.peerEvents()!.read(postPrincipal);

            assert.equal(
                feedAfter.events.some((ev) => ev.sessionId === hostSid),
                false,
                "P1 event feed must exclude pre-narrowing host session after narrowing",
            );

            // 5. (d) B owner's independent local work stays completely unaffected on BOTH the pre-narrowing session and a new local session!
            await say(nodeB.app, hostCid, "LOCAL_OWNER_PING on pre-narrowing session");

            const localCid = await newSession(nodeB.app, join(dir, "b-cwd"));

            await say(nodeB.app, localCid, "LOCAL_OWNER_PING on separate local session");

            const hostTexts = await modelTexts(nodeB.app, hostCid);
            const localTexts = await modelTexts(nodeB.app, localCid);

            assert.ok(
                hostTexts.some((t) => t.includes("owner-local-pong")),
                "B owner must be able to keep working on the pre-narrowing session",
            );
            assert.ok(
                localTexts.some((t) => t.includes("owner-local-pong")),
                "B owner must be able to keep working on other local sessions",
            );
        } finally {
            await releaseBag(bag);
        }
    });

    test("(c) narrowing prunes queued peer messages and cancels pending pre-narrowing host receipts across drain, replay, and restart", async () => {
        const bag = makeBag();

        try {
            const dir = mkdtempSync(join(root, "peer-sbox-queue-restart-"));

            bag.tempDirs.push(dir);

            const hostDir = join(dir, "host-work");

            mkdirSync(hostDir, { recursive: true });

            const bDataDir = join(dir, "b-data");
            const bCwd = join(dir, "b-cwd");
            const holdLatch = makeLatch();

            bag.latches.push(holdLatch);

            let holdReached: (() => void) | undefined;
            const holdReady = new Promise<void>((resolve) => {
                holdReached = resolve;
            });
            const seenUserTexts: string[] = [];

            const nodeA = await openNode(bag, {
                dataDir: join(dir, "a-data"),
                cwd: join(dir, "a-cwd"),
                displayName: "Home A",
            });
            const nodeB = await openNode(bag, {
                dataDir: bDataDir,
                cwd: bCwd,
                displayName: "Peer B",
                script: async (call) => {
                    seenUserTexts.push(call.lastUserText);

                    if (call.lastUserText.includes("HOLD_BEFORE_NARROW")) {
                        holdReached?.();
                        await waitLatchOrAbort(holdLatch, call.signal);

                        return fauxAssistantMessage([fauxText("hold-complete")]);
                    }

                    return fauxAssistantMessage([fauxText("unexpected-or-ok")]);
                },
            });

            attachFakeGondolin(nodeB.app, bag, bDataDir);
            await nodeB.app.refreshPeerSandboxAvailability();

            const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                preset: "orchestrate",
                folders: ["work"],
                folderBindings: { work: hostDir },
            });

            // 1. Start a held pre-narrowing ordinary host session so a follow-up queues in PeerQueueDoc.
            const startOpKey = formatPeerOperationKey(Date.now(), "queue-hold-start-001");
            const startedRes = await signedPeerRequest<{
                sessionId: number;
                submissionId: string;
            }>(nodeA.app, nodeB.base, linkId, {
                method: "POST",
                path: "/peer/v1/sessions",
                body: {
                    operationKey: startOpKey,
                    folder: "work",
                    model: ALLOWED_MODEL,
                    message: "HOLD_BEFORE_NARROW",
                },
            });

            assert.equal(startedRes.status, 201);
            const hostSid = startedRes.data.sessionId;
            const hostCid = hostSid as unknown as ConversationId;

            await holdReady;

            const queuedMsgRes = await signedPeerRequest<{ submissionId: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "POST",
                    path: `/peer/v1/sessions/${hostSid}/messages`,
                    body: {
                        operationKey: formatPeerOperationKey(Date.now(), "queued-host-msg-001"),
                        text: "QUEUED_MUST_NEVER_RUN_AFTER_NARROW",
                    },
                },
            );

            assert.equal(queuedMsgRes.status, 200);
            const queuedSubId = Number(queuedMsgRes.data.submissionId) as unknown as SubmissionId;

            const queueBefore = await nodeB.app.harness.snapshot(PeerQueueDoc, hostCid, context);

            assert.equal(
                queueBefore?.items.length,
                1,
                "expected 1 queued peer message before narrow",
            );

            // 2. Create a pending pre-narrowing host start receipt (crash between Commit 1 and Commit 2).
            const pendingStartKey = formatPeerOperationKey(Date.now(), "pending-host-start-01");
            const crashingDelivery = new PeerMutationDelivery(nodeB.app, {
                beforeStartInitialInput: () => {
                    throw new Error("simulated crash before commit 2");
                },
            });
            const serviceB = nodeB.app.peerService()!;
            const linkBefore = serviceB.getIncomingLink(linkId)!;

            await assert.rejects(
                () =>
                    crashingDelivery.startSession(
                        {
                            callerPeerId: linkBefore.peerId,
                            linkId,
                            role: "person",
                            service: serviceB,
                            expectedServiceGeneration: serviceB.generation,
                            expectedPolicyGeneration: serviceB.policyGeneration,
                        },
                        {
                            op: "start",
                            operationKey: pendingStartKey,
                            payload: {
                                folder: "work",
                                model: ALLOWED_MODEL,
                                message: "PENDING_START_MUST_NEVER_RUN_AFTER_NARROW",
                                worktree: false,
                            },
                        },
                    ),
                /simulated crash before commit 2/,
            );

            const pendingBefore = await nodeB.app.peerMutations.admission.listPendingReceipts();
            const pendingHostStart = pendingBefore.find((p) => p.op === "start");

            assert.ok(pendingHostStart, "expected pending start receipt before narrow");
            const pendingStartCid = pendingHostStart.pending.sessionId as unknown as ConversationId;

            // 3. Narrow link normal -> sandboxOnly on B!
            const narrowed = await nodeB.app.narrowIncomingPeerLinkDetailed(linkId, {
                scopes: [...linkBefore.ceiling.scopes],
                reach: "own",
                folders: [],
                models: [...linkBefore.ceiling.models],
                maxSpendUsd: linkBefore.ceiling.maxSpendUsd,
                maxRunningSessions: linkBefore.ceiling.maxRunningSessions,
                maxStartsPerHour: linkBefore.ceiling.maxStartsPerHour,
                maxMessagesPerHour: linkBefore.ceiling.maxMessagesPerHour,
                allowAgents: linkBefore.ceiling.allowAgents,
                allowWorktree: false,
                sandboxOnly: true,
            });

            assert.equal(narrowed.cleanupComplete, true);

            // Queued peer message MUST be pruned immediately and settled unanswered (aborted).
            const queueAfter = await nodeB.app.harness.snapshot(PeerQueueDoc, hostCid, context);

            assert.equal(
                queueAfter?.items.length ?? 0,
                0,
                "queued peer item must be pruned on narrow",
            );
            const settledQueued = await nodeB.app.harness.commit(
                (tx) => tx.submission(queuedSubId),
                context,
            );

            assert.equal(settledQueued?.status, "unanswered");

            // Pending pre-narrowing host start MUST be retired (cancelled) with PeerStartInputDoc cleared.
            const pendingAfter = await nodeB.app.peerMutations.admission.listPendingReceipts();

            assert.equal(pendingAfter.length, 0, "pending host start must be retired on narrow");
            const startInputAfter = await nodeB.app.harness.snapshot(
                PeerStartInputDoc,
                pendingStartCid,
                context,
            );

            assert.equal(startInputAfter?.pending, undefined);

            const admissionSnap = await nodeB.app.harness.snapshot(PeerAdmissionDoc, context);
            const cancelledReceipt = Object.values(
                admissionSnap?.links[linkId]?.receipts ?? {},
            ).find(
                (r) => r.targetSessionId === Number(pendingStartCid) || r.status === "cancelled",
            );

            assert.equal(cancelledReceipt?.status, "cancelled");

            // Release the held turn and verify the pruned queued message NEVER runs!
            holdLatch.release();
            await until(() => !nodeB.app.isBusy(hostCid), "held turn completes", 8_000);
            await new Promise((resolve) => setTimeout(resolve, 150));

            assert.equal(
                seenUserTexts.some((t) => t.includes("QUEUED_MUST_NEVER_RUN_AFTER_NARROW")),
                false,
                "pruned queued peer message must never trigger a host turn",
            );
            assert.equal(
                seenUserTexts.some((t) => t.includes("PENDING_START_MUST_NEVER_RUN_AFTER_NARROW")),
                false,
                "cancelled pending start must never trigger a host turn",
            );

            // Replaying either the completed or cancelled pre-narrowing host start receipt fails closed!
            const liveServiceAfter = nodeB.app.peerService()!;
            const replayCaller = {
                callerPeerId: linkBefore.peerId,
                linkId,
                role: "person" as const,
                service: liveServiceAfter,
                expectedServiceGeneration: liveServiceAfter.generation,
                expectedPolicyGeneration: liveServiceAfter.policyGeneration,
            };

            await assert.rejects(
                () =>
                    nodeB.app.peerMutations.startSession(replayCaller, {
                        op: "start",
                        operationKey: startOpKey,
                        payload: {
                            folder: "work",
                            model: ALLOWED_MODEL,
                            message: "HOLD_BEFORE_NARROW",
                            worktree: false,
                        },
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "WORKSPACE_FORBIDDEN",
            );

            await assert.rejects(
                () =>
                    nodeB.app.peerMutations.startSession(replayCaller, {
                        op: "start",
                        operationKey: pendingStartKey,
                        payload: {
                            folder: "work",
                            model: ALLOWED_MODEL,
                            message: "PENDING_START_MUST_NEVER_RUN_AFTER_NARROW",
                            worktree: false,
                        },
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "OPERATION_CANCELLED",
            );

            // 4. Restart B from the same dataDir and run recoverPendingMutations(): zero host turns revived!
            const bIdx = bag.apps.indexOf(nodeB.app);

            if (bIdx !== -1) {
                bag.apps.splice(bIdx, 1);
            }

            const srvIdx = bag.servers.indexOf(nodeB.server);

            if (srvIdx !== -1) {
                bag.servers.splice(srvIdx, 1);
            }

            nodeB.server.closeAllConnections?.();
            await new Promise<void>((resolve) => nodeB.server.close(() => resolve()));
            await nodeB.app.close();

            const restartedSeen: string[] = [];
            const nodeB2 = await openNode(bag, {
                dataDir: bDataDir,
                cwd: bCwd,
                displayName: "Peer B",
                script: async (call) => {
                    restartedSeen.push(call.lastUserText);

                    return fauxAssistantMessage([fauxText("restarted-reply")]);
                },
            });

            attachFakeGondolin(nodeB2.app, bag, bDataDir);
            await nodeB2.app.refreshPeerSandboxAvailability();

            const reloadedLink = nodeB2.app.peerService()!.getIncomingLink(linkId)!;

            assert.equal(reloadedLink.ceiling.sandboxOnly, true);
            assert.deepEqual(reloadedLink.folderBindings ?? {}, {});
            assert.equal(reloadedLink.worktreeRepoRoots, undefined);

            const recReport = await nodeB2.app.peerMutations.recoverPendingMutations(linkId);

            assert.equal(recReport.starts.completed, 0);
            assert.equal(recReport.stops.completed, 0);
            await new Promise((resolve) => setTimeout(resolve, 150));

            assert.deepEqual(
                restartedSeen,
                [],
                "restart recovery must never revive pruned queued items or cancelled pre-narrowing host starts",
            );
        } finally {
            await releaseBag(bag);
        }
    });

    test("(e) post-narrowing signed owner-origin peer sandbox start/message/read/stop runs inside fake Gondolin VM and fails closed when sandbox is destroyed", async () => {
        const bag = makeBag();

        try {
            const dir = mkdtempSync(join(root, "peer-sbox-post-narrow-vm-"));

            bag.tempDirs.push(dir);

            const hostDir = join(dir, "host-folder");

            mkdirSync(hostDir, { recursive: true });

            const stopHoldLatch = makeLatch();

            bag.latches.push(stopHoldLatch);

            let stopTurnReached: (() => void) | undefined;
            const stopTurnReady = new Promise<void>((resolve) => {
                stopTurnReached = resolve;
            });
            let toolCallSent = false;
            let sandboxTurns = 0;

            const nodeA = await openNode(bag, {
                dataDir: join(dir, "a-data"),
                cwd: join(dir, "a-cwd"),
                displayName: "Home A",
            });
            const nodeB = await openNode(bag, {
                dataDir: join(dir, "b-data"),
                cwd: join(dir, "b-cwd"),
                displayName: "Peer B",
                script: async (call) => {
                    sandboxTurns += 1;

                    if (call.lastUserText.includes("RUN_SANDBOX_TOOL") && !toolCallSent) {
                        toolCallSent = true;

                        return fauxAssistantMessage(
                            [fauxToolCall("bash", { command: "echo post-narrow-vm-check" })],
                            { stopReason: "toolUse" },
                        );
                    }

                    if (call.lastUserText.includes("HOLD_SANDBOX_FOR_STOP")) {
                        stopTurnReached?.();
                        await waitLatchOrAbort(stopHoldLatch, call.signal);

                        return fauxAssistantMessage([fauxText("stopped-turn")]);
                    }

                    return fauxAssistantMessage([fauxText("sandbox-turn-ok")]);
                },
            });

            const gondolin = attachFakeGondolin(nodeB.app, bag, join(dir, "b-data"));

            await nodeB.app.refreshPeerSandboxAvailability();

            // Start as a normal link, then narrow to sandboxOnly.
            const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                preset: "orchestrate",
                folders: ["host"],
                folderBindings: { host: hostDir },
            });
            const before = nodeB.app.peerService()!.getIncomingLink(linkId)!;

            await nodeB.app.narrowIncomingPeerLinkDetailed(linkId, {
                scopes: [...before.ceiling.scopes],
                reach: "own",
                folders: [],
                models: [...before.ceiling.models],
                maxSpendUsd: before.ceiling.maxSpendUsd,
                maxRunningSessions: before.ceiling.maxRunningSessions,
                maxStartsPerHour: before.ceiling.maxStartsPerHour,
                maxMessagesPerHour: before.ceiling.maxMessagesPerHour,
                allowAgents: before.ceiling.allowAgents,
                allowWorktree: false,
                sandboxOnly: true,
            });

            // Signed owner-origin POST /peer/v1/sessions with sandbox: true succeeds on the narrowed link!
            const startBody = Buffer.from(
                JSON.stringify({
                    operationKey: formatPeerOperationKey(Date.now(), "post-narrow-sbox-start"),
                    sandbox: true,
                    model: ALLOWED_MODEL,
                    message: "RUN_SANDBOX_TOOL",
                    title: "Post-narrow Sandbox Session",
                }),
                "utf8",
            );
            const signedStart = nodeA.app.peerService()!.signOutgoingRequest({
                linkId,
                role: "person",
                method: "POST",
                path: "/peer/v1/sessions",
                rawBody: startBody,
            });
            const startRes = await fetch(`${nodeB.base}/peer/v1/sessions`, {
                method: "POST",
                headers: {
                    ...(signedStart.signed.headers as Record<string, string>),
                    "content-type": "application/json",
                },
                body: startBody,
            });

            assert.equal(startRes.status, 201);
            const startJson = (await startRes.json()) as {
                sessionId: number;
                submissionId: string;
                sandboxed?: boolean;
            };

            assert.equal(startJson.sandboxed, true);
            assert.equal(
                JSON.stringify(startJson).includes("gondolin://"),
                false,
                "wire response must never expose internal sandbox URI",
            );

            const sandboxSid = startJson.sessionId;
            const sandboxCid = sandboxSid as unknown as ConversationId;

            await until(
                () => sandboxTurns >= 2 && !nodeB.app.isBusy(sandboxCid),
                "post-narrow sandbox turn idle",
                8_000,
            );

            // Verify execution happened strictly inside the offline FakeVm (zero host mounts, zero host fallback).
            assert.equal(gondolin.driver.startedSpecs.length, 1);
            const vmSpec = gondolin.driver.startedSpecs[0]!;

            assert.equal(vmSpec.network.mode, "off");
            assert.deepEqual(vmSpec.network.allowedHosts, []);

            const vm = gondolin.driver.vms.get(vmSpec.sandboxId)!;

            assert.ok(
                vm.executedCommands.some((cmd) => cmd.includes("post-narrow-vm-check")),
                `expected tool execution inside fake VM, got: ${JSON.stringify(vm.executedCommands)}`,
            );

            const sessionsSnap = await nodeB.app.harness.snapshot(SessionsDoc, context);
            const sboxMeta = sessionsSnap?.items[String(sandboxSid)];

            assert.equal(sboxMeta?.cwd, `gondolin://${vmSpec.sandboxId}/workspace`);
            assert.equal(sboxMeta?.peerSandbox?.sandboxId, vmSpec.sandboxId);

            // List, read, message, and stop all work cleanly on the verified bound sandbox session!
            const listed = await signedPeerRequest<{ sessions: PeerSessionSummary[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: "/peer/v1/sessions" },
            );

            assert.equal(listed.status, 200);
            assert.deepEqual(
                listed.data.sessions.map((s) => s.id),
                [sandboxSid],
            );

            const entries = await signedPeerRequest<{ entries: unknown[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: `/peer/v1/sessions/${sandboxSid}/entries` },
            );

            assert.equal(entries.status, 200);
            assert.ok(entries.data.entries.length > 0);

            const msgRes = await signedPeerRequest(nodeA.app, nodeB.base, linkId, {
                method: "POST",
                path: `/peer/v1/sessions/${sandboxSid}/messages`,
                body: {
                    operationKey: formatPeerOperationKey(Date.now(), "post-narrow-sbox-msg"),
                    text: "HOLD_SANDBOX_FOR_STOP",
                },
            });

            assert.equal(msgRes.status, 200);
            await stopTurnReady;

            const stoppedRes = await signedPeerRequest<{ stopped: boolean }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "POST",
                    path: `/peer/v1/sessions/${sandboxSid}/stop`,
                    body: {
                        operationKey: formatPeerOperationKey(Date.now(), "post-narrow-sbox-stop"),
                    },
                },
            );

            assert.equal(stoppedRes.status, 200);
            assert.equal(stoppedRes.data.stopped, true);
            await until(() => !nodeB.app.isBusy(sandboxCid), "stopped sandbox turn idle", 8_000);

            // Destroy the Gondolin sandbox binding -> subsequent list excludes it, read/message fail closed with 403 WORKSPACE_FORBIDDEN and zero host fallback!
            await gondolin.adapter.release({
                sandboxId: vmSpec.sandboxId,
                linkId,
                operationKey: sboxMeta!.peerSandbox!.operationKey,
                reason: "test_destroyed_binding",
            });

            const listedAfterDestroy = await signedPeerRequest<{ sessions: PeerSessionSummary[] }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: "/peer/v1/sessions" },
            );

            assert.equal(listedAfterDestroy.status, 200);
            assert.equal(listedAfterDestroy.data.sessions.length, 0);

            const entriesAfterDestroy = await signedPeerRequest<{ code: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                { method: "GET", path: `/peer/v1/sessions/${sandboxSid}/entries` },
            );

            assert.equal(entriesAfterDestroy.status, 403);
            assert.equal(entriesAfterDestroy.data.code, "WORKSPACE_FORBIDDEN");

            const msgAfterDestroy = await signedPeerRequest<{ code: string }>(
                nodeA.app,
                nodeB.base,
                linkId,
                {
                    method: "POST",
                    path: `/peer/v1/sessions/${sandboxSid}/messages`,
                    body: {
                        operationKey: formatPeerOperationKey(Date.now(), "post-destroy-sbox-msg"),
                        text: "must fail closed after sandbox destruction",
                    },
                },
            );

            assert.equal(msgAfterDestroy.status, 403);
            assert.equal(msgAfterDestroy.data.code, "WORKSPACE_FORBIDDEN");

            // Zero new VMs started and zero host fallback occurred.
            assert.equal(gondolin.driver.startedSpecs.length, 1);
        } finally {
            await releaseBag(bag);
        }
    });
});
