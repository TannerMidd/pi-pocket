/**
 * Unit tests for `PeerGondolinSandboxAdapter` (`src/server/extensions/gondolin/peer-sandbox.ts`).
 *
 * Fixture disclosure: All tests in this file run exclusively against an in-memory/tempdir fake
 * `SandboxDriver` (`FakeDriver` / `FakeVm`). No real micro-VMs, KVM/QEMU hypervisors, network
 * connections, or external software installations are created or invoked.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
    SandboxManager,
    type SandboxSettings,
    sandboxUri,
} from "../src/server/extensions/gondolin/manager.ts";
import {
    PEER_SANDBOX_LEDGER_FILE,
    PeerGondolinSandboxAdapter,
    type PeerSandboxProvisioner,
} from "../src/server/extensions/gondolin/peer-sandbox.ts";

const LINK_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LINK_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const POSIX = process.platform !== "win32";

const tempDirs: string[] = [];
const managers: SandboxManager[] = [];

afterEach(async () => {
    while (managers.length > 0) {
        const manager = managers.pop()!;

        await manager.closeAll().catch(() => undefined);
    }

    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;

        rmSync(dir, { recursive: true, force: true });
    }
});

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));

    tempDirs.push(dir);

    return dir;
}

class FakeVm implements GuestVm {
    readonly id: string;
    readonly rootDir: string;
    readonly fs: GuestFs;
    closed = false;

    constructor(id: string) {
        this.id = id;
        this.rootDir = makeTempDir(`fake-peer-vm-${id}-`);
        mkdirSync(join(this.rootDir, "workspace"), { recursive: true });
        mkdirSync(join(this.rootDir, "tmp"), { recursive: true });

        const map = (guestPath: string): string => {
            const norm = posix.normalize(guestPath.startsWith("/") ? guestPath : `/${guestPath}`);
            const rel = norm.replace(/^\/+/, "");

            return join(this.rootDir, rel);
        };

        this.fs = {
            readFile: async (p) => new Uint8Array(readFileSync(map(p))),
            writeFile: async (p, data) => {
                const target = map(p);

                mkdirSync(join(target, ".."), { recursive: true });
                writeFileSync(target, data);
            },
            stat: async (p) => {
                const s = lstatSync(map(p));

                return {
                    kind: s.isSymbolicLink()
                        ? "symlink"
                        : s.isDirectory()
                          ? "directory"
                          : s.isFile()
                            ? "file"
                            : "other",
                    size: s.size,
                    mtimeMs: s.mtimeMs,
                };
            },
            list: async (p) => readdirSync(map(p)),
            mkdir: async (p, recursive) => {
                mkdirSync(map(p), { recursive });
            },
            remove: async (p, opts) => {
                rmSync(map(p), { recursive: opts.recursive, force: opts.force });
            },
            rename: async (from, to) => {
                renameSync(map(from), map(to));
            },
        };
    }

    hostPid(): number | null {
        return null;
    }

    onExit(): void {
        // no-op for fake VM
    }

    exec(): GuestProcess {
        const chunks: GuestChunk[] = [];

        return {
            output: async function* () {
                for (const chunk of chunks) {
                    yield chunk;
                }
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

class FakeDriver implements SandboxDriver {
    isInstalled = true;
    checkResult: HostCheck = {
        ok: true,
        backend: "krun",
        lines: [{ name: "Fake", ok: true, detail: "Ready" }],
        images: [{ name: "alpine-base:latest", git: true }],
    };
    checkError: Error | undefined;
    checkDelayMs = 0;
    starts = 0;
    lastSpec: VmSpec | undefined;

    installed(): boolean {
        return this.isInstalled;
    }

    async check(): Promise<HostCheck> {
        if (this.checkDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.checkDelayMs));
        }

        if (this.checkError !== undefined) {
            throw this.checkError;
        }

        return this.checkResult;
    }

    async setup(progress: (line: string) => void): Promise<void> {
        progress("Fake setup complete.");
    }

    async start(spec: VmSpec, _signal?: AbortSignal, onRunner?: (vm: GuestVm) => void) {
        this.starts++;
        this.lastSpec = spec;
        const vm = new FakeVm(`${spec.sandboxId}-${this.starts}`);

        onRunner?.(vm);

        return vm;
    }
}

function defaultSettings(overrides: Partial<SandboxSettings> = {}): SandboxSettings {
    return {
        backend: "auto",
        image: "alpine-base:latest",
        networkMode: "open",
        allowedHosts: ["github.com", "registry.npmjs.org"],
        memoryMb: 1024,
        cpus: 2,
        diskMb: 4096,
        idleMinutes: 30,
        ...overrides,
    };
}

function createHarness(
    options: {
        dir?: string;
        dataDir?: string;
        driver?: FakeDriver;
        settings?: () => SandboxSettings;
        now?: () => number;
    } = {},
) {
    const dataDir = options.dataDir ?? makeTempDir("pocket-peer-sb-data-");
    const dir = options.dir ?? join(dataDir, "gondolin");
    const driver = options.driver ?? new FakeDriver();
    const settings = options.settings ?? (() => defaultSettings());
    const manager = new SandboxManager({
        dir,
        dataDir,
        driver,
        settings,
    });

    managers.push(manager);
    const adapter = new PeerGondolinSandboxAdapter({
        manager,
        dir,
        settings,
        ...(options.now === undefined ? {} : { now: options.now }),
    });

    return { dataDir, dir, driver, manager, adapter };
}

test("checkAvailability reports verified backend and fails closed on unavailable, error, or disposed", async () => {
    const { driver, manager, adapter } = createHarness();
    const provisioner: PeerSandboxProvisioner = adapter;

    // Driver available -> available: true with backend.
    assert.deepEqual(await provisioner.checkAvailability(), {
        available: true,
        backend: "krun",
    });

    // Driver not installed -> fail closed.
    driver.isInstalled = false;
    const notInstalled = await provisioner.checkAvailability();

    assert.equal(notInstalled.available, false);
    assert.match(notInstalled.reason, /not installed/i);
    await assert.rejects(
        provisioner.provision({ linkId: LINK_A, operationKey: "op-not-installed" }),
        /not installed/i,
    );
    assert.equal(manager.listRecords().length, 0);

    // Driver reports host check failure -> fail closed, no sandbox created.
    driver.isInstalled = true;
    driver.checkResult = {
        ok: false,
        lines: [{ name: "VM backend", ok: false, detail: "/dev/kvm missing" }],
        images: [],
    };
    const unavailable = await provisioner.checkAvailability();

    assert.equal(unavailable.available, false);
    assert.match(unavailable.reason, /\/dev\/kvm missing/);
    await assert.rejects(
        provisioner.provision({ linkId: LINK_A, operationKey: "op-unavail" }),
        /\/dev\/kvm missing/,
    );
    assert.equal(manager.listRecords().length, 0);

    // Driver throws -> fail closed.
    driver.checkError = new Error("hypervisor probe boom");
    const errored = await provisioner.checkAvailability();

    assert.equal(errored.available, false);
    assert.match(errored.reason, /hypervisor probe boom/);

    // Restore healthy driver, then dispose adapter -> fail closed.
    driver.checkError = undefined;
    driver.checkResult = {
        ok: true,
        backend: "qemu",
        lines: [{ name: "QEMU", ok: true, detail: "Ready" }],
        images: [{ name: "alpine-base:latest" }],
    };
    assert.deepEqual(await provisioner.checkAvailability(), {
        available: true,
        backend: "qemu",
    });

    provisioner.dispose();
    const afterDispose = await provisioner.checkAvailability();

    assert.equal(afterDispose.available, false);
    assert.match(afterDispose.reason, /disposed/i);
    await assert.rejects(
        provisioner.provision({ linkId: LINK_A, operationKey: "op-disposed" }),
        /disposed/i,
    );

    // Separate adapter whose SandboxManager is shut down -> fail closed.
    const second = createHarness();

    await second.manager.closeAll();
    const afterManagerClose = await second.adapter.checkAvailability();

    assert.equal(afterManagerClose.available, false);
    assert.match(afterManagerClose.reason, /shut down/i);
    await assert.rejects(
        second.adapter.provision({ linkId: LINK_A, operationKey: "op-closed-mgr" }),
        /shut down/i,
    );
});

test("provision enforces empty air-gapped defaults, persists 0600 ledger, and hides peer records from owner list", async () => {
    const { dir, driver, manager, adapter } = createHarness({
        // Owner defaults are deliberately loose ("open" + allowlist) to verify peer sandboxes override them.
        settings: () =>
            defaultSettings({
                networkMode: "open",
                allowedHosts: ["github.com"],
            }),
        now: () => 1_700_000_000_000,
    });

    const lease = await adapter.provision({
        linkId: LINK_A,
        operationKey: "Op_Task:1234567890",
    });

    assert.equal(lease.reused, false);
    assert.equal(lease.linkId, LINK_A);
    assert.equal(lease.operationKey, "Op_Task:1234567890");
    assert.equal(lease.networkMode, "off");
    assert.equal(lease.cwd, sandboxUri(lease.sandboxId));
    assert.match(lease.cwd, /^gondolin:\/\/sb-[0-9a-f]{12}\/workspace$/);

    // SandboxManager record must be empty, networkMode "off", allowedHosts [], peerManaged true.
    const record = manager.get(lease.sandboxId);

    assert.ok(record !== undefined);
    assert.deepEqual(record.source, { kind: "empty" });
    assert.equal(record.networkMode, "off");
    assert.deepEqual(record.allowedHosts, []);
    assert.equal(record.peerManaged, true);
    assert.equal(record.callKey, `peer:${LINK_A}:Op_Task:1234567890`);
    assert.match(record.name, /^peer-aaaaaaaa-op-task$/);

    // Owner list excludes peer-managed sandboxes; includePeer sees it.
    assert.equal(manager.list().length, 0);
    assert.equal(manager.list({ includePeer: true }).length, 1);

    // Booting the VM via manager.env passes network.mode === "off" and empty allowedHosts to driver.
    const env = manager.env(lease.cwd);
    const writeRes = await env.writeFile("note.txt", "isolated", BACKGROUND_CONTEXT);

    assert.equal(writeRes.ok, true);
    assert.equal(driver.starts, 1);
    assert.deepEqual(driver.lastSpec?.network, { mode: "off", allowedHosts: [] });

    // Ledger exists with 0600 permissions on POSIX and exact binding fields.
    const ledgerFile = join(dir, PEER_SANDBOX_LEDGER_FILE);

    assert.equal(existsSync(ledgerFile), true);

    if (POSIX) {
        assert.equal(statSync(ledgerFile).mode & 0o777, 0o600);
    }

    const persisted = JSON.parse(readFileSync(ledgerFile, "utf8")) as {
        version: number;
        bindings: { sandboxId: string; state: string; networkMode: string; createdAt: number }[];
    };

    assert.equal(persisted.version, 1);
    assert.equal(persisted.bindings.length, 1);
    assert.equal(persisted.bindings[0]?.sandboxId, lease.sandboxId);
    assert.equal(persisted.bindings[0]?.state, "provisioning");
    assert.equal(persisted.bindings[0]?.networkMode, "off");
    assert.equal(persisted.bindings[0]?.createdAt, 1_700_000_000_000);
});

test("provision is idempotent by (linkId, operationKey), coalesces concurrent retries, and refuses cross-link key reuse", async () => {
    const { driver, manager, adapter } = createHarness();

    driver.checkDelayMs = 20;

    // Concurrent calls with same (linkId, operationKey) produce exactly one sandbox.
    const [first, second] = await Promise.all([
        adapter.provision({ linkId: LINK_A, operationKey: "op-retry-1" }),
        adapter.provision({ linkId: LINK_A, operationKey: "op-retry-1" }),
    ]);

    assert.equal(first.sandboxId, second.sandboxId);
    assert.equal(first.cwd, second.cwd);
    assert.equal(first.reused, false);
    assert.equal(second.reused, true);
    assert.equal(manager.listRecords().length, 1);

    // Sequential retry also reuses exact sandbox without creating a duplicate.
    const third = await adapter.provision({ linkId: LINK_A, operationKey: "op-retry-1" });

    assert.equal(third.sandboxId, first.sandboxId);
    assert.equal(third.reused, true);
    assert.equal(manager.listRecords().length, 1);

    // Different link attempting to reuse the same operationKey is refused.
    await assert.rejects(
        adapter.provision({ linkId: LINK_B, operationKey: "op-retry-1" }),
        /different peer link/i,
    );
    assert.equal(manager.listRecords().length, 1);

    // Validation rejects malformed linkId / operationKey / sessionId.
    await assert.rejects(
        adapter.provision({ linkId: "not-hex", operationKey: "op-1" }),
        /Invalid peer linkId/i,
    );
    await assert.rejects(
        adapter.provision({ linkId: LINK_A, operationKey: "../escape" }),
        /Invalid peer operationKey/i,
    );
    await assert.rejects(
        adapter.provision({ linkId: LINK_A, operationKey: "op-bad-session", sessionId: 0 }),
        /Invalid sessionId/i,
    );
});

test("bindSession binds once, is idempotent for same sessionId, and refuses mismatches", async () => {
    const { adapter } = createHarness();
    const lease = await adapter.provision({ linkId: LINK_A, operationKey: "op-bind" });

    const bound = adapter.bindSession({
        sandboxId: lease.sandboxId,
        linkId: LINK_A,
        operationKey: "op-bind",
        sessionId: 42,
    });

    assert.equal(bound.state, "bound");
    assert.equal(bound.sessionId, 42);

    // Idempotent repeat bind with same sessionId succeeds.
    const repeat = adapter.bindSession({
        sandboxId: lease.sandboxId,
        linkId: LINK_A,
        operationKey: "op-bind",
        sessionId: 42,
    });

    assert.equal(repeat.sessionId, 42);
    assert.equal(repeat.state, "bound");

    // Refuses rebinding to a different sessionId.
    assert.throws(
        () =>
            adapter.bindSession({
                sandboxId: lease.sandboxId,
                linkId: LINK_A,
                operationKey: "op-bind",
                sessionId: 99,
            }),
        /already bound to session 42/i,
    );

    // Refuses wrong operationKey, wrong linkId, and unknown sandboxId.
    assert.throws(
        () =>
            adapter.bindSession({
                sandboxId: lease.sandboxId,
                linkId: LINK_A,
                operationKey: "op-wrong",
                sessionId: 42,
            }),
        /operationKey mismatch/i,
    );
    assert.throws(
        () =>
            adapter.bindSession({
                sandboxId: lease.sandboxId,
                linkId: LINK_B,
                operationKey: "op-bind",
                sessionId: 42,
            }),
        /does not belong to link/i,
    );
    assert.throws(
        () =>
            adapter.bindSession({
                sandboxId: "sb-000000000000",
                linkId: LINK_A,
                operationKey: "op-bind",
                sessionId: 42,
            }),
        /Unknown peer sandbox/i,
    );

    // verifyBinding validates exact sessionId and operationKey.
    assert.ok(
        adapter.verifyBinding({
            cwd: lease.cwd,
            linkId: LINK_A,
            operationKey: "op-bind",
            sessionId: 42,
        }) !== null,
    );
    assert.equal(
        adapter.verifyBinding({
            cwd: lease.cwd,
            linkId: LINK_A,
            operationKey: "op-bind",
            sessionId: 43,
        }),
        null,
    );
    assert.equal(
        adapter.verifyBinding({
            cwd: lease.cwd,
            linkId: LINK_A,
            operationKey: "op-other",
            sessionId: 42,
        }),
        null,
    );
});

test("strict cross-link and owner sandbox isolation across verifyBinding, bindSession, release, and cleanupLink", async () => {
    const { manager, adapter } = createHarness();

    // Owner creates a regular sandbox in the same SandboxManager.
    const ownerSandbox = manager.create({
        name: "owner-work",
        source: { kind: "empty" },
        networkMode: "off",
    });
    const ownerCwd = sandboxUri(ownerSandbox.id);

    // Link A and Link B each provision a peer sandbox.
    const leaseA = await adapter.provision({ linkId: LINK_A, operationKey: "op-a-1" });
    const leaseB = await adapter.provision({ linkId: LINK_B, operationKey: "op-b-1" });

    assert.equal(manager.list().length, 1);
    assert.equal(manager.list()[0]?.id, ownerSandbox.id);

    // Owner sandbox fails verifyBinding for every link and cannot be bound or released by peer adapter.
    assert.equal(adapter.verifyBinding({ sandboxId: ownerSandbox.id, linkId: LINK_A }), null);
    assert.equal(adapter.verifyBinding({ cwd: ownerCwd, linkId: LINK_A }), null);
    assert.equal(adapter.verifyBinding({ cwd: ownerCwd, linkId: LINK_B }), null);
    assert.throws(
        () =>
            adapter.bindSession({
                sandboxId: ownerSandbox.id,
                linkId: LINK_A,
                operationKey: "op-a-1",
                sessionId: 10,
            }),
        /Unknown peer sandbox/i,
    );
    await assert.rejects(
        adapter.release({
            sandboxId: ownerSandbox.id,
            linkId: LINK_A,
            reason: "attempted owner delete",
        }),
        /not a peer-managed sandbox/i,
    );
    assert.ok(manager.get(ownerSandbox.id) !== undefined);

    // Non-gondolin URIs / host paths / non-canonical URIs fail verifyBinding.
    assert.equal(adapter.verifyBinding({ cwd: "ssh://host/repo", linkId: LINK_A }), null);
    assert.equal(adapter.verifyBinding({ cwd: "/tmp/host-workspace", linkId: LINK_A }), null);
    assert.equal(
        adapter.verifyBinding({ cwd: `gondolin://${leaseA.sandboxId}`, linkId: LINK_A }),
        null,
    );
    assert.equal(
        adapter.verifyBinding({ cwd: "gondolin://sb-ffffffffffff/workspace", linkId: LINK_A }),
        null,
    );

    // Link A's sandbox fails verifyBinding, bindSession, and release under Link B.
    assert.equal(adapter.verifyBinding({ sandboxId: leaseA.sandboxId, linkId: LINK_B }), null);
    assert.equal(adapter.verifyBinding({ cwd: leaseA.cwd, linkId: LINK_B }), null);
    assert.throws(
        () =>
            adapter.bindSession({
                sandboxId: leaseA.sandboxId,
                linkId: LINK_B,
                operationKey: "op-a-1",
                sessionId: 77,
            }),
        /does not belong to link/i,
    );
    await assert.rejects(
        adapter.release({
            sandboxId: leaseA.sandboxId,
            linkId: LINK_B,
            reason: "cross-link delete",
        }),
        /does not belong to link/i,
    );
    assert.ok(manager.get(leaseA.sandboxId) !== undefined);
    assert.ok(adapter.verifyBinding({ cwd: leaseA.cwd, linkId: LINK_A }) !== null);

    // Release Link A's sandbox under Link A succeeds, and repeat release is idempotent.
    const released = await adapter.release({
        sandboxId: leaseA.sandboxId,
        linkId: LINK_A,
        operationKey: "op-a-1",
        reason: "session closed",
    });

    assert.deepEqual(released, { cleaned: true });
    assert.equal(manager.get(leaseA.sandboxId), undefined);
    assert.equal(adapter.verifyBinding({ sandboxId: leaseA.sandboxId, linkId: LINK_A }), null);

    const repeatRelease = await adapter.release({
        sandboxId: leaseA.sandboxId,
        linkId: LINK_A,
        reason: "repeat close",
    });

    assert.deepEqual(repeatRelease, { cleaned: false });

    // Owner sandbox and Link B's sandbox remain completely untouched.
    assert.ok(manager.get(ownerSandbox.id) !== undefined);
    assert.ok(manager.get(leaseB.sandboxId) !== undefined);
});

test("provision rolls back newly created sandbox cleanly when ledger persistence fails", async () => {
    const { dir, manager, adapter } = createHarness();
    const ledgerFile = join(dir, PEER_SANDBOX_LEDGER_FILE);
    const outsideTarget = join(makeTempDir("pocket-symlink-target-"), "outside.json");

    writeFileSync(outsideTarget, "{}");
    // Place a symlink at the ledger path so atomic write fails closed before rename.
    symlinkSync(outsideTarget, ledgerFile);

    await assert.rejects(
        adapter.provision({ linkId: LINK_A, operationKey: "op-rollback" }),
        /regular file/i,
    );

    // Zero leaked sandboxes in SandboxManager or on disk.
    assert.equal(manager.listRecords().length, 0);
    assert.equal(adapter.listForLink(LINK_A).length, 0);
    const sandboxesDir = join(dir, "sandboxes");

    if (existsSync(sandboxesDir)) {
        assert.deepEqual(readdirSync(sandboxesDir), []);
    }
});

test("ledger loader fails closed on symlinked, insecure-mode, or corrupt ledger files", () => {
    const base = createHarness();
    const ledgerFile = join(base.dir, PEER_SANDBOX_LEDGER_FILE);

    // Corrupt JSON -> fails closed.
    writeFileSync(ledgerFile, "{not valid json", { mode: 0o600 });
    assert.throws(
        () =>
            new PeerGondolinSandboxAdapter({
                manager: base.manager,
                dir: base.dir,
                settings: () => defaultSettings(),
            }),
        /invalid JSON/i,
    );

    // Insecure permissions (0644 on POSIX) -> fails closed.
    if (POSIX) {
        writeFileSync(ledgerFile, JSON.stringify({ version: 1, bindings: [] }), { mode: 0o600 });
        chmodSync(ledgerFile, 0o644);
        assert.throws(
            () =>
                new PeerGondolinSandboxAdapter({
                    manager: base.manager,
                    dir: base.dir,
                    settings: () => defaultSettings(),
                }),
            /insecure file permissions/i,
        );
    }

    // Symlinked ledger -> fails closed.
    rmSync(ledgerFile, { force: true });
    const target = join(makeTempDir("pocket-ledger-sym-"), "real.json");

    writeFileSync(target, JSON.stringify({ version: 1, bindings: [] }), { mode: 0o600 });
    symlinkSync(target, ledgerFile);
    assert.throws(
        () =>
            new PeerGondolinSandboxAdapter({
                manager: base.manager,
                dir: base.dir,
                settings: () => defaultSettings(),
            }),
        /cannot be opened safely/i,
    );
});

test("cleanupLink revokes all sandboxes for target link while preserving other links and owner sandboxes", async () => {
    const { manager, adapter } = createHarness();
    const ownerSandbox = manager.create({ name: "owner-keep", source: { kind: "empty" } });
    const leaseA1 = await adapter.provision({ linkId: LINK_A, operationKey: "op-a-1" });
    const leaseA2 = await adapter.provision({
        linkId: LINK_A,
        operationKey: "op-a-2",
        sessionId: 101,
    });
    const leaseB1 = await adapter.provision({
        linkId: LINK_B,
        operationKey: "op-b-1",
        sessionId: 202,
    });

    // Simulate a pre-ledger crash orphan belonging to LINK_A.
    const orphanA = manager.create({
        name: "peer-aaaaaaaa-orphan",
        source: { kind: "empty" },
        networkMode: "off",
        allowedHosts: [],
        callKey: `peer:${LINK_A}:op-a-orphan`,
        peerManaged: true,
    });

    const result = await adapter.cleanupLink(LINK_A, "link revoked");

    assert.deepEqual(result, { cleaned: 3, failed: 0 });
    assert.equal(adapter.listForLink(LINK_A).length, 0);
    assert.equal(manager.get(leaseA1.sandboxId), undefined);
    assert.equal(manager.get(leaseA2.sandboxId), undefined);
    assert.equal(manager.get(orphanA.id), undefined);

    // Link B and owner remain intact.
    assert.equal(adapter.listForLink(LINK_B).length, 1);
    assert.ok(manager.get(leaseB1.sandboxId) !== undefined);
    assert.ok(manager.get(ownerSandbox.id) !== undefined);
});

test("reconcileOrphans reloads persisted ledger across restarts and cleans stale/orphan sandboxes while retaining live bound and owner sandboxes", async () => {
    const dataDir = makeTempDir("pocket-peer-restart-data-");
    const dir = join(dataDir, "gondolin");
    const first = createHarness({ dataDir, dir });

    // Owner sandbox (must survive reconciliation).
    const ownerSandbox = first.manager.create({
        name: "owner-survives",
        source: { kind: "empty" },
    });

    // Live bound sandbox (must survive reconciliation).
    const liveLease = await first.adapter.provision({
        linkId: LINK_A,
        operationKey: "op-live",
        sessionId: 501,
    });

    // Dead bound sandbox (session 502 no longer exists -> must be cleaned).
    const deadLease = await first.adapter.provision({
        linkId: LINK_A,
        operationKey: "op-dead",
        sessionId: 502,
    });

    // Unbound provisioning sandbox (crash before bindSession -> must be cleaned).
    const provisioningLease = await first.adapter.provision({
        linkId: LINK_B,
        operationKey: "op-provisioning",
    });

    // Sandbox left in "cleaning" state in persisted ledger (crash mid-release -> must be cleaned).
    const cleaningLease = await first.adapter.provision({
        linkId: LINK_B,
        operationKey: "op-cleaning",
        sessionId: 503,
    });

    // Pre-ledger crash orphan in SandboxManager with callKey "peer:..." (not in ledger -> must be cleaned).
    const orphanRecord = first.manager.create({
        name: "peer-bbbbbbbb-crash",
        source: { kind: "empty" },
        networkMode: "off",
        allowedHosts: [],
        callKey: `peer:${LINK_B}:op-pre-ledger-crash`,
        peerManaged: true,
    });

    await first.manager.closeAll();

    // Mutate the cleaningLease entry in persisted ledger to state: "cleaning" to simulate crash mid-release.
    const ledgerFile = join(dir, PEER_SANDBOX_LEDGER_FILE);
    const ledgerData = JSON.parse(readFileSync(ledgerFile, "utf8")) as {
        version: number;
        bindings: { sandboxId: string; state: string }[];
    };

    for (const entry of ledgerData.bindings) {
        if (entry.sandboxId === cleaningLease.sandboxId) {
            entry.state = "cleaning";
        }
    }

    writeFileSync(ledgerFile, `${JSON.stringify(ledgerData, null, 2)}\n`, { mode: 0o600 });

    // Simulate server restart with brand-new SandboxManager + PeerGondolinSandboxAdapter.
    const restarted = createHarness({ dataDir, dir });
    const liveSessionIds = new Set<number>([501]);

    const summary = await restarted.adapter.reconcileOrphans(
        (binding) => binding.sessionId !== undefined && liveSessionIds.has(binding.sessionId),
    );

    assert.deepEqual(summary, { cleaned: 4, retained: 1, failed: 0 });

    // Live bound sandbox and owner sandbox survive.
    assert.ok(restarted.manager.get(ownerSandbox.id) !== undefined);
    assert.ok(restarted.manager.get(liveLease.sandboxId) !== undefined);
    assert.ok(
        restarted.adapter.verifyBinding({
            cwd: liveLease.cwd,
            linkId: LINK_A,
            operationKey: "op-live",
            sessionId: 501,
        }) !== null,
    );

    // Dead, provisioning, cleaning, and pre-ledger orphan sandboxes are all removed.
    assert.equal(restarted.manager.get(deadLease.sandboxId), undefined);
    assert.equal(restarted.manager.get(provisioningLease.sandboxId), undefined);
    assert.equal(restarted.manager.get(cleaningLease.sandboxId), undefined);
    assert.equal(restarted.manager.get(orphanRecord.id), undefined);
    assert.equal(restarted.adapter.listForLink(LINK_A).length, 1);
    assert.equal(restarted.adapter.listForLink(LINK_B).length, 0);
});
