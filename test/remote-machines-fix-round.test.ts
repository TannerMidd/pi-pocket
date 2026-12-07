import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { HttpError } from "../src/server/errors.ts";
import type { ExtensionWeb, WebSession } from "../src/server/host.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    MachineConnections,
    type MachineConnectionsDeps,
    type RemotePlatform,
    scanHostKeyArguments,
} from "../src/server/extensions/remote-machines/connections.ts";
import { registerMachineRoutes } from "../src/server/extensions/remote-machines/routes.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import { PRE_AUTH_SCAN_OPTIONS } from "../src/server/extensions/remote-machines/ssh-config.ts";
import { runProcess } from "../src/server/extensions/remote-machines/ssh-tools.ts";
import { sshClientSkipReason } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempRoot = mkdtempSync(join(tmpdir(), "pi-pocket-rm-fix-round-"));
const sshSkip = sshClientSkipReason();

after(() => {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

/** Generate a valid OpenSSH `ssh-ed25519` public key base64 body in memory (zero disk keys). */
function makeDummyEd25519PubBase64(): string {
    const { publicKey } = generateKeyPairSync("ed25519");
    const jwk = publicKey.export({ format: "jwk" }) as { x: string };
    const rawPub = Buffer.from(jwk.x, "base64url");
    const typeBuf = Buffer.from("ssh-ed25519", "utf8");
    const lenType = Buffer.alloc(4);
    const lenKey = Buffer.alloc(4);

    lenType.writeUInt32BE(typeBuf.length, 0);
    lenKey.writeUInt32BE(rawPub.length, 0);

    return Buffer.concat([lenType, typeBuf, lenKey, rawPub]).toString("base64");
}

const KEY_A = makeDummyEd25519PubBase64();
const KEY_B = makeDummyEd25519PubBase64();
const KEY_HOP_A = makeDummyEd25519PubBase64();
const KEY_HOP_B = makeDummyEd25519PubBase64();
const CA_KEY_A = makeDummyEd25519PubBase64();
const CA_KEY_B = makeDummyEd25519PubBase64();

const FAKE_PLATFORM: RemotePlatform = {
    platform: "linux",
    arch: "x64",
    home: "/home/dev",
    warnings: [],
};

function makeTestDir(name: string): string {
    const dir = join(tempRoot, name);

    mkdirSync(dir, { recursive: true });

    return dir;
}

function runSshG(args: readonly string[]): Map<string, string[]> {
    const result = spawnSync("ssh", args, { encoding: "utf8" });

    assert.strictEqual(
        result.status,
        0,
        `ssh ${args.join(" ")} failed (exit ${result.status}): ${result.stderr}`,
    );

    const parsed = new Map<string, string[]>();

    for (const line of result.stdout.split(/\r?\n/)) {
        if (line.trim() === "") {
            continue;
        }

        const split = line.indexOf(" ");
        const key = (split === -1 ? line : line.slice(0, split)).toLowerCase();
        const value = split === -1 ? "" : line.slice(split + 1);
        const existing = parsed.get(key) ?? [];

        existing.push(value);
        parsed.set(key, existing);
    }

    return parsed;
}

test("SSH inspection enforces a combined output limit", async () => {
    await assert.rejects(
        runProcess(
            process.execPath,
            ["-e", "process.stdout.write('12');process.stderr.write('34')"],
            {
                timeoutMs: 5_000,
                maxOutput: 3,
            },
        ),
        /output exceeds the size limit/,
    );
});

test("a scan without a fingerprint for every key produces no review token", async () => {
    const harness = createRouteHarness("partial-fingerprints", {
        connectionDeps: {
            scanHostKey: async () => ({
                lines: [`pocket-box ssh-ed25519 ${KEY_A}`, `pocket-box ssh-ed25519 ${KEY_B}`],
                fingerprints: ["256 SHA256:dummy pocket-box (ED25519)"],
            }),
        },
    });

    try {
        const add = await harness.call("POST", "machines", {
            id: "box",
            name: "Box",
            host: "localhost",
            user: "dev",
        });

        assert.equal(add.status, 200);

        const scan = await harness.call("POST", "machines/box/scan");

        assert.equal(scan.status, 400);
        assert.equal("token" in (scan.data as object), false);
    } finally {
        harness.close();
    }
});

function switchWord(value: string): string {
    return value === "true" ? "yes" : value === "false" ? "no" : value;
}

interface RouteHarness {
    readonly dir: string;
    readonly runtime: ReturnType<typeof createRemoteMachinesRuntime>;
    call(
        method: string,
        path: string,
        body?: Record<string, unknown>,
    ): Promise<{ readonly status: number; readonly data: unknown }>;
    close(): void;
}

function createRouteHarness(
    name: string,
    options?: { readonly connectionDeps?: Partial<MachineConnectionsDeps> },
): RouteHarness {
    const dir = makeTestDir(name);
    const runtime = createRemoteMachinesRuntime(
        { dataDir: dir },
        {
            ...(options?.connectionDeps === undefined
                ? {}
                : { connectionDeps: options.connectionDeps }),
        },
    );

    type Handler = Parameters<ExtensionWeb["route"]>[2];
    type RouteRequest = Parameters<Handler>[0];
    const routes: {
        readonly method: string;
        readonly parts: string[];
        readonly handler: Handler;
    }[] = [];

    const web = {
        route(method: string, path: string, handler: Handler) {
            routes.push({ method: method.toUpperCase(), parts: path.split("/"), handler });
        },
        send() {},
        error(status: number, message: string) {
            return new HttpError(status, message);
        },
    } as unknown as ExtensionWeb;

    const dispose = registerMachineRoutes(web, runtime);

    const matchRoute = (method: string, path: string) => {
        const cleanPath = path.split("?")[0]!;
        const actual = cleanPath.split("/");

        for (const route of routes) {
            if (route.method !== method.toUpperCase() || route.parts.length !== actual.length) {
                continue;
            }

            const params: Record<string, string> = {};
            let matched = true;

            for (let i = 0; i < route.parts.length; i += 1) {
                const pattern = route.parts[i]!;
                const segment = actual[i]!;

                if (pattern.startsWith(":")) {
                    params[pattern.slice(1)] = decodeURIComponent(segment);
                } else if (pattern !== segment) {
                    matched = false;
                    break;
                }
            }

            if (matched) {
                return { handler: route.handler, params };
            }
        }

        return undefined;
    };

    return {
        dir,
        runtime,
        async call(method, path, body = {}) {
            const matched = matchRoute(method, path);

            if (matched === undefined) {
                return { status: 404, data: { error: "Not found" } };
            }

            const controller = new AbortController();
            const request = {
                params: matched.params,
                query: new URLSearchParams(path.includes("?") ? path.split("?")[1] : ""),
                body,
                user: { id: "owner-1", name: "Owner", role: "owner" },
                signal: controller.signal,
                sessions: (): WebSession[] => [],
            } as unknown as RouteRequest;

            try {
                const data = await matched.handler(request);

                return { status: 200, data };
            } catch (error) {
                if (error instanceof HttpError) {
                    return { status: error.status, data: { error: error.message } };
                }

                return {
                    status: 500,
                    data: { error: error instanceof Error ? error.message : String(error) },
                };
            }
        },
        close() {
            dispose();
            runtime.close();
        },
    };
}

test("changing the login account clears cached platform, home and shell but preserves host trust", async () => {
    const harness = createRouteHarness("account-switch");

    try {
        const added = await harness.call("POST", "machines", {
            id: "box",
            name: "Box",
            host: "192.0.2.10",
            user: "alice",
        });

        assert.equal(added.status, 200);
        const cached = await harness.runtime.registry.setPlatform("box", {
            platform: "win32",
            arch: "x64",
            home: "C:\\Users\\alice",
            shell: "powershell",
        });
        const connections = harness.runtime.connections();

        assert.ok(connections);
        await connections.acceptHostKey("box", [`${hostKeyAlias("box")} ssh-ed25519 ${KEY_A}`]);
        const trusted = readFileSync(harness.runtime.knownHostsFile, "utf8");
        const renamed = await harness.call("PUT", "machines/box", { name: "Renamed Box" });

        assert.equal(renamed.status, 200);
        assert.deepEqual((await harness.runtime.registry.get("box"))?.platform, cached.platform);

        const switched = await harness.call("PUT", "machines/box", { user: "bob" });

        assert.equal(switched.status, 200);
        assert.equal((switched.data as { platform?: unknown }).platform, undefined);
        const stored = await harness.runtime.registry.get("box");

        assert.equal(stored?.user, "bob");
        assert.equal(stored?.platform, undefined);
        assert.equal(stored?.testedAt, undefined);
        assert.equal(harness.runtime.hasAcceptedKey("box"), true);
        assert.equal(readFileSync(harness.runtime.knownHostsFile, "utf8"), trusted);
    } finally {
        harness.close();
    }
});

test("Item 1: idempotent acceptHostKey preserves changed-key latch, scan still works for destination, only forget clears latch", async () => {
    const dir = makeTestDir("item1-direct");
    const knownHostsFile = join(dir, "known_hosts");
    const lineA = `${hostKeyAlias("box")} ssh-ed25519 ${KEY_A}`;
    const lineB = `${hostKeyAlias("box")} ssh-ed25519 ${KEY_B}`;

    writeFileSync(knownHostsFile, `${lineA}\n`, { mode: 0o600 });

    let detectCalls = 0;
    let deployCalls = 0;
    let scanCalls = 0;
    let transportCalls = 0;
    let failDetectWith: "none" | "changed" | "unknown-other-type" = "unknown-other-type";

    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
        machines: [{ id: "box", host: "192.0.2.10", user: "dev" }],
        deps: {
            detectPlatform: async () => {
                detectCalls += 1;

                if (failDetectWith === "changed") {
                    throw new HostKeyChangedError("host key changed");
                }

                if (failDetectWith === "unknown-other-type") {
                    throw new HostKeyUnknownError("No ED25519 host key is known");
                }

                return FAKE_PLATFORM;
            },
            deployDaemon: async () => {
                deployCalls += 1;

                return "/home/dev/.pi/mobile/tools/pi-env";
            },
            scanHostKey: async () => {
                scanCalls += 1;

                return {
                    lines: [lineB],
                    fingerprints: [`256 SHA256:new ${hostKeyAlias("box")} (ED25519)`],
                };
            },
            createTransport: () => {
                transportCalls += 1;

                throw new Error("transport should not start");
            },
        },
    });

    try {
        // Other-type HostKeyUnknownError when pin exists upgrades and latches HostKeyChangedError.
        await assert.rejects(() => connections.detectPlatform("box"), HostKeyChangedError);
        assert.equal(detectCalls, 1);
        assert.ok(connections.lastHostKeyError("box") instanceof HostKeyChangedError);

        // Idempotent accept with the already-trusted pin must NOT clear the changed-key latch.
        await connections.acceptHostKey("box", [lineA]);
        assert.ok(
            connections.lastHostKeyError("box") instanceof HostKeyChangedError,
            "idempotent acceptHostKey must preserve changed-key latch",
        );

        // Accepting a different pin without forgetting returns 409 and preserves the latch.
        await assert.rejects(
            () => connections.acceptHostKey("box", [lineB]),
            (err: unknown) => err instanceof HttpError && err.status === 409,
        );
        assert.ok(connections.lastHostKeyError("box") instanceof HostKeyChangedError);

        // Regular commands and implicit probes must respect the latch with zero upstream calls.
        await assert.rejects(() => connections.detectPlatform("box"), HostKeyChangedError);
        await assert.rejects(() => connections.testConnection("box"), HostKeyChangedError);
        const execRes = await connections
            .env("box", "/tmp")
            .exec("echo hi", undefined, BACKGROUND_CONTEXT);

        assert.equal(execRes.ok, false);
        assert.equal(detectCalls, 1, "detectPlatform must not run while changed-key is latched");
        assert.equal(deployCalls, 0);
        assert.equal(transportCalls, 0);

        // Explicit owner scan on the changed destination MUST still work and preserve the latch.
        const scanned = await connections.scanHostKey("box");

        assert.equal(scanCalls, 1);
        assert.deepEqual(scanned.lines, [lineB]);
        assert.ok(connections.lastHostKeyError("box") instanceof HostKeyChangedError);

        // Only forget clears the changed-key latch.
        await connections.forgetHostKey("box");
        assert.equal(connections.lastHostKeyError("box"), undefined);
        assert.equal(connections.hasAcceptedKey("box"), false);

        // Fresh accept + detect succeeds afterwards.
        failDetectWith = "none";
        await connections.acceptHostKey("box", [lineB]);
        const remote = await connections.detectPlatform("box");

        assert.equal(remote.home, "/home/dev");
        assert.equal(detectCalls, 2);
    } finally {
        connections.close();
    }
});

test("Item 1: idempotent CA/hop accept and hop forget never clear a dependent destination's own changed latch", async () => {
    const dir = makeTestDir("item1-ca-dep");
    const knownHostsFile = join(dir, "known_hosts");
    const hopCaLine = `@cert-authority ${hostKeyAlias("hop")} ssh-ed25519 ${CA_KEY_A}`;
    const destLine = `${hostKeyAlias("dest")} ssh-ed25519 ${KEY_A}`;

    writeFileSync(knownHostsFile, `${hopCaLine}\n${destLine}\n`, { mode: 0o600 });

    const detectHosts: string[] = [];
    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
        machines: [
            { id: "hop", host: "192.0.2.1", user: "dev" },
            { id: "dest", host: "192.0.2.2", user: "dev", proxyJump: "hop" },
        ],
        deps: {
            detectPlatform: async (target) => {
                detectHosts.push(target.host);

                if (target.host === "dest") {
                    throw new HostKeyChangedError("dest key changed");
                }

                return FAKE_PLATFORM;
            },
        },
    });

    try {
        // Latch dest's OWN key as changed (hop probe succeeds, so attribution is dest).
        await assert.rejects(() => connections.detectPlatform("dest"), HostKeyChangedError);
        assert.deepEqual(detectHosts, ["dest", "hop"]);
        assert.equal(connections.lastHostKeyError("hop"), undefined);
        assert.ok(connections.lastHostKeyError("dest") instanceof HostKeyChangedError);

        // Idempotent acceptCertAuthority on hop must preserve dest's changed latch.
        await connections.acceptCertAuthority("hop", "ssh-ed25519", CA_KEY_A);
        assert.ok(connections.lastHostKeyError("dest") instanceof HostKeyChangedError);

        // Even forgetting + re-accepting hop must NOT clear dest's own changed latch!
        await connections.forgetHostKey("hop");
        assert.ok(connections.lastHostKeyError("dest") instanceof HostKeyChangedError);
        await connections.acceptCertAuthority("hop", "ssh-ed25519", CA_KEY_B);
        assert.ok(connections.lastHostKeyError("dest") instanceof HostKeyChangedError);

        // Subsequent detectPlatform("dest") still refuses with zero new probes.
        await assert.rejects(() => connections.detectPlatform("dest"), HostKeyChangedError);
        assert.deepEqual(detectHosts, ["dest", "hop"]);

        // Now latch hop itself with CA and verify idempotent acceptCertAuthority("hop") preserves hop's latch.
        await connections.forgetHostKey("dest");
        assert.equal(connections.lastHostKeyError("dest"), undefined);

        const hopDirectConnections = new MachineConnections({
            configFile: join(dir, "ssh_config_2"),
            knownHostsFile,
            machines: [{ id: "hop", host: "192.0.2.1", user: "dev" }],
            deps: {
                detectPlatform: async () => {
                    throw new HostKeyChangedError("hop cert key mismatch");
                },
            },
        });

        try {
            await assert.rejects(
                () => hopDirectConnections.detectPlatform("hop"),
                HostKeyChangedError,
            );
            await hopDirectConnections.acceptCertAuthority("hop", "ssh-ed25519", CA_KEY_B);
            assert.ok(
                hopDirectConnections.lastHostKeyError("hop") instanceof HostKeyChangedError,
                "idempotent acceptCertAuthority must preserve direct changed latch",
            );
            await hopDirectConnections.forgetHostKey("hop");
            assert.equal(hopDirectConnections.lastHostKeyError("hop"), undefined);
        } finally {
            hopDirectConnections.close();
        }
    } finally {
        connections.close();
    }
});

test("Item 1: dependent blocked by changed hop blocks scan & commands, recovers after hop is forgotten", async () => {
    const dir = makeTestDir("item1-hop-changed");
    const knownHostsFile = join(dir, "known_hosts");
    const hopLineA = `${hostKeyAlias("hop")} ssh-ed25519 ${KEY_HOP_A}`;
    const hopLineB = `${hostKeyAlias("hop")} ssh-ed25519 ${KEY_HOP_B}`;
    const destLine = `${hostKeyAlias("dest")} ssh-ed25519 ${KEY_A}`;

    writeFileSync(knownHostsFile, `${hopLineA}\n${destLine}\n`, { mode: 0o600 });

    let hopChanged = true;
    let detectCalls = 0;
    let scanCalls = 0;
    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
        machines: [
            { id: "hop", host: "192.0.2.1", user: "dev" },
            { id: "dest", host: "192.0.2.2", user: "dev", proxyJump: "hop" },
        ],
        deps: {
            detectPlatform: async () => {
                detectCalls += 1;

                if (hopChanged) {
                    throw new HostKeyUnknownError("No ED25519 host key is known");
                }

                return FAKE_PLATFORM;
            },
            scanHostKey: async (target) => {
                scanCalls += 1;

                return {
                    lines: [`${target.hostKeyAlias} ssh-ed25519 ${KEY_HOP_B}`],
                    fingerprints: [`256 SHA256:hopb ${target.hostKeyAlias} (ED25519)`],
                };
            },
        },
    });

    try {
        // First failure on dest diagnoses hop and latches hop as changed.
        await assert.rejects(
            () => connections.detectPlatform("dest"),
            (err: unknown) => err instanceof HostKeyChangedError && err.message.includes("hop"),
        );
        assert.equal(detectCalls, 2); // dest + hop diagnosis
        assert.ok(connections.lastHostKeyError("hop") instanceof HostKeyChangedError);
        assert.ok(connections.lastHostKeyError("dest") instanceof HostKeyChangedError);

        // Commands, probes, AND explicit scan of dest through changed hop must refuse with 0 SSH calls.
        await assert.rejects(() => connections.detectPlatform("dest"), HostKeyChangedError);
        await assert.rejects(() => connections.testConnection("dest"), HostKeyChangedError);
        await assert.rejects(() => connections.scanHostKey("dest"), HostKeyChangedError);
        const execRes = await connections
            .env("dest", "/tmp")
            .exec("echo x", undefined, BACKGROUND_CONTEXT);

        assert.equal(execRes.ok, false);
        assert.equal(detectCalls, 2);
        assert.equal(scanCalls, 0);

        // Explicit scan on hop itself STILL works.
        const hopScan = await connections.scanHostKey("hop");

        assert.equal(scanCalls, 1);
        assert.deepEqual(hopScan.lines, [hopLineB]);

        // Idempotent accept of old hop pin must preserve the block on hop and dest.
        await connections.acceptHostKey("hop", [hopLineA]);
        assert.ok(connections.lastHostKeyError("hop") instanceof HostKeyChangedError);
        assert.ok(connections.lastHostKeyError("dest") instanceof HostKeyChangedError);

        // Forget hop clears hop's changed latch; dest is no longer latched as changed.
        await connections.forgetHostKey("hop");
        assert.equal(connections.lastHostKeyError("hop"), undefined);
        assert.equal(connections.lastHostKeyError("dest"), undefined);
        assert.equal(connections.missingAcceptedKeyHop("dest"), "hop");

        // Re-accept hop and connect to dest cleanly.
        hopChanged = false;
        await connections.acceptHostKey("hop", [hopLineB]);
        const remote = await connections.detectPlatform("dest");

        assert.equal(remote.home, "/home/dev");
    } finally {
        connections.close();
    }
});

test("Item 1 & 2: unknown error clears on fresh accept, and hop diagnosis skips already-latched hops", async () => {
    const dir = makeTestDir("item1-unknown-and-diag");
    const knownHostsFile = join(dir, "known_hosts");
    const lineHop1 = `${hostKeyAlias("hop1")} ssh-ed25519 ${KEY_HOP_A}`;
    const lineHop2 = `${hostKeyAlias("hop2")} ssh-ed25519 ${KEY_HOP_B}`;

    writeFileSync(knownHostsFile, `${lineHop1}\n${lineHop2}\n`, { mode: 0o600 });

    const probed: string[] = [];
    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
        machines: [
            { id: "hop1", host: "192.0.2.1", user: "dev" },
            { id: "hop2", host: "192.0.2.2", user: "dev", proxyJump: "hop1" },
            { id: "dest", host: "192.0.2.3", user: "dev", proxyJump: "hop2" },
            { id: "untrusted", host: "192.0.2.4", user: "dev" },
        ],
        deps: {
            detectPlatform: async (target) => {
                probed.push(target.host);

                if (target.host === "untrusted") {
                    throw new HostKeyUnknownError("not trusted");
                }

                if (target.host === "hop1") {
                    throw new HostKeyChangedError("hop1 changed");
                }

                return FAKE_PLATFORM;
            },
        },
    });

    try {
        // Untrusted machine records HostKeyUnknownError, cleared by fresh acceptHostKey.
        await assert.rejects(() => connections.detectPlatform("untrusted"), HostKeyUnknownError);
        assert.ok(connections.lastHostKeyError("untrusted") instanceof HostKeyUnknownError);
        await connections.acceptHostKey("untrusted", [
            `${hostKeyAlias("untrusted")} ssh-ed25519 ${KEY_A}`,
        ]);
        assert.equal(connections.lastHostKeyError("untrusted"), undefined);

        // Latch hop1 directly, then verify dest refuses without probing hop1 or hop2.
        probed.length = 0;
        await assert.rejects(() => connections.detectPlatform("hop1"), HostKeyChangedError);
        assert.deepEqual(probed, ["hop1"]);

        await assert.rejects(() => connections.detectPlatform("dest"), HostKeyChangedError);
        await assert.rejects(() => connections.scanHostKey("dest"), HostKeyChangedError);
        assert.deepEqual(probed, ["hop1"], "no diagnostic or regular probe may hit latched hop1");
    } finally {
        connections.close();
    }
});

test("Item 2: testConnection early-exits before deployDaemon or slot use when disabled, edited, or removed in flight", async () => {
    const dir = makeTestDir("item2-test-conn");
    const knownHostsFile = join(dir, "known_hosts");

    writeFileSync(knownHostsFile, `${hostKeyAlias("box")} ssh-ed25519 ${KEY_A}\n`, { mode: 0o600 });

    const detectGate = makeDeferred<RemotePlatform>();
    const deployGate = makeDeferred<string>();
    let deployCalls = 0;
    let transportCalls = 0;
    let deployEvents = 0;

    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
        machines: [{ id: "box", host: "192.0.2.10", port: 22, user: "dev" }],
        onDaemonDeploy: () => {
            deployEvents += 1;
        },
        deps: {
            detectPlatform: () => detectGate.promise,
            deployDaemon: () => {
                deployCalls += 1;

                return deployGate.promise;
            },
            createTransport: () => {
                transportCalls += 1;

                throw new Error("must not spawn transport");
            },
        },
    });

    try {
        // Case A: disabled during detectPlatform -> early-exit before deployDaemon.
        const testPromise = connections.testConnection("box");

        connections.reconfigure(
            [{ id: "box", host: "192.0.2.10", port: 22, user: "dev" }],
            new Set(["box"]),
        );
        detectGate.resolve(FAKE_PLATFORM);

        await assert.rejects(() => testPromise, /turned off/i);
        assert.equal(deployCalls, 0, "deployDaemon must not run after machine was disabled");
        assert.equal(transportCalls, 0);
        assert.equal(deployEvents, 0);
    } finally {
        connections.close();
    }

    // Case B: entry edited (port changed) during deployDaemon -> early-exit before slot/transport & no deploy event.
    const deployGateB = makeDeferred<string>();
    let deployCallsB = 0;
    let transportCallsB = 0;
    let deployEventsB = 0;

    const connectionsB = new MachineConnections({
        configFile: join(dir, "ssh_config_b"),
        knownHostsFile,
        machines: [{ id: "box", host: "192.0.2.10", port: 22, user: "dev" }],
        onDaemonDeploy: () => {
            deployEventsB += 1;
        },
        deps: {
            detectPlatform: async () => FAKE_PLATFORM,
            deployDaemon: () => {
                deployCallsB += 1;

                return deployGateB.promise;
            },
            createTransport: () => {
                transportCallsB += 1;

                throw new Error("must not spawn transport for obsolete target");
            },
        },
    });

    try {
        const testPromiseB = connectionsB.testConnection("box");

        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(deployCallsB, 1);

        // Edit port in flight.
        connectionsB.reconfigure([{ id: "box", host: "192.0.2.10", port: 2222, user: "dev" }]);
        deployGateB.resolve("/home/dev/.pi/mobile/tools/pi-env");

        await assert.rejects(() => testPromiseB, /configuration changed/i);
        assert.equal(transportCallsB, 0, "transport must not start after entry changed in flight");
        assert.equal(
            deployEventsB,
            0,
            "stale deploy must not emit onDaemonDeploy onto newer entry",
        );
    } finally {
        connectionsB.close();
    }
});

test("Item 2: lazy transport start checks route and exact slot obsolescence between detect, deploy, and spawn", async () => {
    const dir = makeTestDir("item2-lazy-transport");
    const knownHostsFile = join(dir, "known_hosts");

    writeFileSync(knownHostsFile, `${hostKeyAlias("box")} ssh-ed25519 ${KEY_A}\n`, { mode: 0o600 });

    // Case 1: entry edited during detectPlatformBounded -> must not call deployDaemon or spawn, nor revive closed slot.
    const detectGate = makeDeferred<RemotePlatform>();
    let deployCalls = 0;
    let transportCalls = 0;

    const conn1 = new MachineConnections({
        configFile: join(dir, "ssh_config_1"),
        knownHostsFile,
        machines: [{ id: "box", host: "192.0.2.10", port: 22, user: "dev" }],
        deps: {
            detectPlatform: () => detectGate.promise,
            deployDaemon: async () => {
                deployCalls += 1;

                return "/home/dev/.pi/mobile/tools/pi-env";
            },
            createTransport: () => {
                transportCalls += 1;

                throw new Error("must not spawn");
            },
        },
    });

    try {
        const env = conn1.env("box", "/tmp");
        const execPromise = env.exec("echo hi", undefined, BACKGROUND_CONTEXT);

        await new Promise((resolve) => setImmediate(resolve));
        conn1.reconfigure([{ id: "box", host: "192.0.2.10", port: 2200, user: "dev" }]);
        detectGate.resolve(FAKE_PLATFORM);

        const res = await execPromise;

        assert.equal(res.ok, false);
        assert.equal(deployCalls, 0);
        assert.equal(transportCalls, 0);
        assert.equal(
            conn1.remote("box"),
            undefined,
            "obsolete slot must not populate newer remote state",
        );
    } finally {
        conn1.close();
    }

    // Case 2: slot closed / machine removed during deployDaemon -> must not call createTransport.
    const deployGate = makeDeferred<string>();
    let transportCalls2 = 0;

    const conn2 = new MachineConnections({
        configFile: join(dir, "ssh_config_2"),
        knownHostsFile,
        machines: [{ id: "box", host: "192.0.2.10", port: 22, user: "dev" }],
        deps: {
            detectPlatform: async () => FAKE_PLATFORM,
            deployDaemon: () => deployGate.promise,
            createTransport: () => {
                transportCalls2 += 1;

                throw new Error("must not spawn after close/remove");
            },
        },
    });

    try {
        const env = conn2.env("box", "/tmp");
        const execPromise = env.exec("echo hi", undefined, BACKGROUND_CONTEXT);

        await new Promise((resolve) => setImmediate(resolve));
        conn2.reconfigure([]);
        deployGate.resolve("/home/dev/.pi/mobile/tools/pi-env");

        const res = await execPromise;

        assert.equal(res.ok, false);
        assert.equal(transportCalls2, 0);
    } finally {
        conn2.close();
    }
});

test("Item 2: hop diagnosis re-checks disabled/forgotten state between probes and never re-latches a forgotten hop", async () => {
    const dir = makeTestDir("item2-diag-midflight");
    const knownHostsFile = join(dir, "known_hosts");

    writeFileSync(
        knownHostsFile,
        `${hostKeyAlias("hop1")} ssh-ed25519 ${KEY_HOP_A}\n${hostKeyAlias("hop2")} ssh-ed25519 ${KEY_HOP_B}\n${hostKeyAlias("dest")} ssh-ed25519 ${KEY_A}\n`,
        { mode: 0o600 },
    );

    const hop1Probe = makeDeferred<RemotePlatform>();
    const probed: string[] = [];

    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
        machines: [
            { id: "hop1", host: "192.0.2.1", user: "dev" },
            { id: "hop2", host: "192.0.2.2", user: "dev", proxyJump: "hop1" },
            { id: "dest", host: "192.0.2.3", user: "dev", proxyJump: "hop2" },
        ],
        deps: {
            detectPlatform: async (target) => {
                probed.push(target.host);

                if (target.host === "dest") {
                    throw new HostKeyChangedError("route host key failure");
                }

                if (target.host === "hop1") {
                    return hop1Probe.promise;
                }

                return FAKE_PLATFORM;
            },
        },
    });

    try {
        const detectPromise = connections.detectPlatform("dest");

        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(probed, ["dest", "hop1"]);

        // Disable hop2 while hop1 probe is in flight -> diagnosis must stop before probing hop2.
        connections.reconfigure(
            [
                { id: "hop1", host: "192.0.2.1", user: "dev" },
                { id: "hop2", host: "192.0.2.2", user: "dev", proxyJump: "hop1" },
                { id: "dest", host: "192.0.2.3", user: "dev", proxyJump: "hop2" },
            ],
            new Set(["hop2"]),
        );
        hop1Probe.resolve(FAKE_PLATFORM);

        await assert.rejects(() => detectPromise, /turned off/i);
        assert.deepEqual(
            probed,
            ["dest", "hop1"],
            "hop2 must not be probed after being turned off",
        );
    } finally {
        connections.close();
    }

    // Forget hop1 while hop1 diagnostic probe is in flight -> rejecting probe must NOT re-latch hop1.
    const hop1ForgetProbe = makeDeferred<RemotePlatform>();
    const conn2 = new MachineConnections({
        configFile: join(dir, "ssh_config_2"),
        knownHostsFile,
        machines: [
            { id: "hop1", host: "192.0.2.1", user: "dev" },
            { id: "dest", host: "192.0.2.3", user: "dev", proxyJump: "hop1" },
        ],
        deps: {
            detectPlatform: async (target) => {
                if (target.host === "dest") {
                    throw new HostKeyChangedError("route failure");
                }

                return hop1ForgetProbe.promise;
            },
        },
    });

    try {
        const p = conn2.detectPlatform("dest");

        await new Promise((resolve) => setImmediate(resolve));
        await conn2.forgetHostKey("hop1");
        hop1ForgetProbe.reject(new HostKeyChangedError("stale changed error"));

        await assert.rejects(() => p);
        assert.equal(
            conn2.lastHostKeyError("hop1"),
            undefined,
            "stale in-flight probe must not re-latch a hop that was already forgotten",
        );
    } finally {
        conn2.close();
    }
});

test("Item 3 (R4): serialized trust-commit vs edit/hop-edit/user-config-alias/forget/remove with deterministic local ordering", async () => {
    const scanGate = makeDeferred<{ lines: string[]; fingerprints: string[] }>();
    let useGate = false;

    const harness = createRouteHarness("item3-r4-routes", {
        connectionDeps: {
            scanHostKey: async (target) => {
                if (useGate) {
                    return scanGate.promise;
                }

                return {
                    lines: [`${target.hostKeyAlias} ssh-ed25519 ${KEY_A}`],
                    fingerprints: [`256 SHA256:dummy ${target.hostKeyAlias} (ED25519)`],
                };
            },
        },
    });

    try {
        // 1. Scan does NOT hold trust lock: PUT succeeds while scan is still awaiting, and stale token returns 409.
        assert.equal(
            (
                await harness.call("POST", "machines", {
                    id: "box",
                    name: "Box",
                    host: "192.0.2.10",
                    port: 22,
                    user: "dev",
                })
            ).status,
            200,
        );

        useGate = true;
        const inFlightScan = harness.call("POST", "machines/box/scan");

        await new Promise((resolve) => setImmediate(resolve));

        // Edit completes immediately without deadlocking or waiting for scan.
        const editDuringScan = await harness.call("PUT", "machines/box", { port: 2222 });

        assert.equal(editDuringScan.status, 200);

        scanGate.resolve({
            lines: [`${hostKeyAlias("box")} ssh-ed25519 ${KEY_A}`],
            fingerprints: [`256 SHA256:dummy ${hostKeyAlias("box")} (ED25519)`],
        });
        useGate = false;

        const scanRes = await inFlightScan;

        assert.equal(scanRes.status, 200);
        const staleToken = (scanRes.data as { token: string }).token;
        const staleAccept = await harness.call("POST", "machines/box/accept", {
            token: staleToken,
        });

        assert.equal(staleAccept.status, 409);
        assert.equal(existsSync(harness.runtime.knownHostsFile), false);

        // 2. User-config alias change invalidates stamp on both accept and ca/accept.
        assert.equal(
            (
                await harness.call("POST", "machines", {
                    id: "uconf",
                    name: "User Config Box",
                    mode: "user-config",
                    host: "alias-one",
                })
            ).status,
            200,
        );
        const uconfScan = await harness.call("POST", "machines/uconf/scan");

        assert.equal(uconfScan.status, 200);
        const uconfCa = await harness.call("POST", "machines/uconf/ca", {
            line: `ssh-ed25519 ${CA_KEY_A}`,
        });

        assert.equal(uconfCa.status, 200);
        assert.equal(
            (await harness.call("PUT", "machines/uconf", { host: "alias-two" })).status,
            200,
        );
        // Tokens cleared by PUT return 400 (or 409 if minted later); test in-flight mint too.
        const uconfScan2Gate = makeDeferred<{ lines: string[]; fingerprints: string[] }>();

        // Re-verify explicit alias change with an in-flight scan so the token exists on accept.
        const harnessAlias = createRouteHarness("item3-r4-alias", {
            connectionDeps: {
                scanHostKey: () => uconfScan2Gate.promise,
            },
        });

        try {
            assert.equal(
                (
                    await harnessAlias.call("POST", "machines", {
                        id: "uconf",
                        name: "User Config Box",
                        mode: "user-config",
                        host: "alias-one",
                    })
                ).status,
                200,
            );
            const scanP = harnessAlias.call("POST", "machines/uconf/scan");

            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(
                (await harnessAlias.call("PUT", "machines/uconf", { host: "alias-two" })).status,
                200,
            );
            uconfScan2Gate.resolve({
                lines: [`${hostKeyAlias("uconf")} ssh-ed25519 ${KEY_A}`],
                fingerprints: [`256 SHA256:dummy ${hostKeyAlias("uconf")} (ED25519)`],
            });
            const scanOut = await scanP;
            const acceptOut = await harnessAlias.call("POST", "machines/uconf/accept", {
                token: (scanOut.data as { token: string }).token,
            });

            assert.equal(acceptOut.status, 409);
            assert.equal(existsSync(harnessAlias.runtime.knownHostsFile), false);
        } finally {
            harnessAlias.close();
        }

        // 3. Hop edit invalidates dependent destination's scan token.
        assert.equal(
            (
                await harness.call("POST", "machines", {
                    id: "hop",
                    name: "Hop",
                    host: "192.0.2.1",
                    port: 22,
                    user: "dev",
                })
            ).status,
            200,
        );
        const hopScan = await harness.call("POST", "machines/hop/scan");

        assert.equal(
            (
                await harness.call("POST", "machines/hop/accept", {
                    token: (hopScan.data as { token: string }).token,
                })
            ).status,
            200,
        );
        assert.equal(
            (
                await harness.call("POST", "machines", {
                    id: "dest",
                    name: "Dest",
                    host: "192.0.2.2",
                    port: 22,
                    user: "dev",
                    proxyJump: "hop",
                })
            ).status,
            200,
        );
        const destScan = await harness.call("POST", "machines/dest/scan");

        assert.equal(destScan.status, 200);
        // Concurrent ordering: enqueue hop edit on the trust lock ahead of dest accept.
        const orderGate = makeDeferred<void>();
        const lockHolder = harness.runtime.withTrustLock(() => orderGate.promise);
        const hopEditP = harness.call("PUT", "machines/hop", { port: 2201 });

        await new Promise((resolve) => setImmediate(resolve));

        const destAcceptP = harness.call("POST", "machines/dest/accept", {
            token: (destScan.data as { token: string }).token,
        });

        orderGate.resolve();
        await lockHolder;
        const [hopEditRes, destAcceptRes] = await Promise.all([hopEditP, destAcceptP]);

        assert.equal(hopEditRes.status, 200);
        assert.equal(destAcceptRes.status, 409);
        assert.equal(harness.runtime.hasAcceptedKey("dest"), false);

        // Also check serialized forget ahead of ca/accept -> 409 and no CA written.
        const boxCaReview = await harness.call("POST", "machines/box/ca", {
            line: `ssh-ed25519 ${CA_KEY_A}`,
        });

        assert.equal(boxCaReview.status, 200);
        const gateForget = makeDeferred<void>();
        const holdForget = harness.runtime.withTrustLock(() => gateForget.promise);
        const forgetFirstP = harness.call("POST", "machines/box/forget");

        await new Promise((resolve) => setImmediate(resolve));

        const caAcceptSecondP = harness.call("POST", "machines/box/ca/accept", {
            token: (boxCaReview.data as { token: string }).token,
        });

        gateForget.resolve();
        await holdForget;
        const [forgetRes, caAcceptRes] = await Promise.all([forgetFirstP, caAcceptSecondP]);

        assert.equal(forgetRes.status, 200);
        assert.equal(caAcceptRes.status, 409);
        assert.equal(harness.runtime.hasCertAuthority("box"), false);

        // 4. Benign concurrent ordering of accept + DELETE leaves zero orphaned keys in BOTH orders.
        const boxScan1 = await harness.call("POST", "machines/box/scan");

        assert.equal(boxScan1.status, 200);
        const gateOrderA = makeDeferred<void>();
        const holdA = harness.runtime.withTrustLock(() => gateOrderA.promise);
        const deleteFirstP = harness.call("DELETE", "machines/box");

        await new Promise((resolve) => setImmediate(resolve));

        const acceptSecondP = harness.call("POST", "machines/box/accept", {
            token: (boxScan1.data as { token: string }).token,
        });

        gateOrderA.resolve();
        await holdA;
        const [delResA, accResA] = await Promise.all([deleteFirstP, acceptSecondP]);

        assert.equal(delResA.status, 200);
        assert.equal(accResA.status, 404);
        assert.equal(harness.runtime.hasAcceptedKey("box"), false);

        // Opposite order: accept runs first, DELETE runs second -> DELETE forgets cleanly, zero orphan.
        assert.equal(
            (
                await harness.call("POST", "machines", {
                    id: "box2",
                    name: "Box 2",
                    host: "192.0.2.11",
                    port: 22,
                    user: "dev",
                })
            ).status,
            200,
        );
        const boxScan2 = await harness.call("POST", "machines/box2/scan");
        const gateOrderB = makeDeferred<void>();
        const holdB = harness.runtime.withTrustLock(() => gateOrderB.promise);
        const acceptFirstP = harness.call("POST", "machines/box2/accept", {
            token: (boxScan2.data as { token: string }).token,
        });

        await new Promise((resolve) => setImmediate(resolve));

        const deleteSecondP = harness.call("DELETE", "machines/box2");

        gateOrderB.resolve();
        await holdB;
        const [accResB, delResB] = await Promise.all([acceptFirstP, deleteSecondP]);

        assert.equal(accResB.status, 200);
        assert.equal(delResB.status, 200);
        assert.equal(harness.runtime.hasAcceptedKey("box2"), false);
        assert.equal(
            readFileSync(harness.runtime.knownHostsFile, "utf8").includes(hostKeyAlias("box2")),
            false,
            "known_hosts must not retain an orphaned pin after serialized accept -> DELETE",
        );
    } finally {
        harness.close();
    }
});

test("Item 3 (R4): direct MachineConnections acceptHostKey / acceptCertAuthority never mutates trust store after entry removal", async () => {
    const dir = makeTestDir("item3-direct-removed");
    const knownHostsFile = join(dir, "known_hosts");
    const firstAcceptGate = makeDeferred<void>();
    let victimAcceptCalls = 0;

    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
        machines: [
            { id: "other", host: "192.0.2.1", user: "dev" },
            { id: "victim", host: "192.0.2.2", user: "dev" },
        ],
        deps: {
            acceptHostKey: async (target) => {
                if (target.host === "other") {
                    await firstAcceptGate.promise;

                    return;
                }

                victimAcceptCalls += 1;
            },
        },
    });

    try {
        // Hold #knownHostsQueue with `other`, queue `victim` accept & CA accept, then remove `victim`.
        const otherPromise = connections.acceptHostKey("other", [
            `${hostKeyAlias("other")} ssh-ed25519 ${KEY_A}`,
        ]);
        const victimAcceptP = connections.acceptHostKey("victim", [
            `${hostKeyAlias("victim")} ssh-ed25519 ${KEY_B}`,
        ]);
        const victimCaP = connections.acceptCertAuthority("victim", "ssh-ed25519", CA_KEY_A);

        connections.reconfigure([{ id: "other", host: "192.0.2.1", user: "dev" }]);
        firstAcceptGate.resolve();

        await otherPromise;
        await assert.rejects(() => victimAcceptP, /Unknown machine id/);
        await assert.rejects(() => victimCaP, /Unknown machine id/);
        assert.equal(victimAcceptCalls, 0);
        assert.equal(existsSync(knownHostsFile), false);
    } finally {
        connections.close();
    }
});

test(
    "Rule 3 (mid-run update): pre-authentication scan arguments disable all destination auth and commands while preserving verified jump hops",
    { skip: sshSkip },
    async () => {
        const dir = makeTestDir("preauth-scan");
        const knownHostsFile = join(dir, "known_hosts");
        const scannedFile = join(dir, "scanned_known_hosts");
        const configFile = join(dir, "ssh_config");
        const userModeConfigFile = join(dir, "ssh_config.user");
        const hostileUserCfg = join(dir, "hostile_user_ssh_config");

        writeFileSync(
            hostileUserCfg,
            [
                "Host myalias",
                "    HostName 192.0.2.55",
                "    User eve",
                "    PubkeyAuthentication yes",
                "    PasswordAuthentication yes",
                "    KbdInteractiveAuthentication yes",
                "    GSSAPIAuthentication yes",
                "    HostbasedAuthentication yes",
                "    IdentityAgent /tmp/fake-agent.sock",
                "    IdentityFile /tmp/fake-user-key",
                "    CertificateFile /tmp/fake-user-cert.pub",
                "    RemoteCommand id",
                "    SessionType default",
                "    StrictHostKeyChecking no",
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        const connections = new MachineConnections({
            configFile,
            userModeConfigFile,
            userConfigFile: hostileUserCfg,
            knownHostsFile,
            machines: [
                {
                    id: "hop",
                    host: "192.0.2.1",
                    user: "alice",
                    identityFile: "/tmp/fake-hop-key",
                },
                {
                    id: "dest",
                    host: "192.0.2.2",
                    user: "bob",
                    identityFile: "/tmp/fake-dest-key",
                    proxyJump: "hop",
                },
                {
                    mode: "user-config",
                    id: "uconf",
                    alias: "myalias",
                },
            ],
        });

        try {
            const destArgs = scanHostKeyArguments(connections.target("dest"), scannedFile);
            const sep = destArgs.indexOf("--");

            assert.ok(sep > 0);
            assert.deepEqual(destArgs.slice(sep), ["--", "dest"], "no remote command after host");
            assert.ok(destArgs.includes("-N"));
            assert.equal(destArgs.includes("exit 0"), false);

            for (const setting of PRE_AUTH_SCAN_OPTIONS) {
                assert.ok(destArgs.includes(setting), `missing scan option ${setting}`);
            }

            // Local `ssh -G` for managed destination behind a jump hop.
            const destResolved = runSshG([...destArgs.slice(0, sep), "-G", ...destArgs.slice(sep)]);

            assert.equal(switchWord(destResolved.get("pubkeyauthentication")?.[0] ?? ""), "no");
            assert.equal(switchWord(destResolved.get("passwordauthentication")?.[0] ?? ""), "no");
            assert.equal(
                switchWord(destResolved.get("kbdinteractiveauthentication")?.[0] ?? ""),
                "no",
            );
            assert.equal(switchWord(destResolved.get("hostbasedauthentication")?.[0] ?? ""), "no");
            assert.equal(destResolved.get("identityagent")?.[0], "none");
            assert.equal(switchWord(destResolved.get("identitiesonly")?.[0] ?? ""), "yes");
            assert.equal(destResolved.get("numberofpasswordprompts")?.[0], "0");
            assert.equal(destResolved.get("sessiontype")?.[0], "none");
            assert.equal(destResolved.get("remotecommand"), undefined);
            assert.equal(destResolved.get("stricthostkeychecking")?.[0], "accept-new");
            assert.equal(destResolved.get("userknownhostsfile")?.[0], scannedFile);
            assert.equal(destResolved.get("hostkeyalias")?.[0], hostKeyAlias("dest"));
            assert.equal(destResolved.get("proxyjump")?.[0], "hop");

            // Verified intermediate jump hop reads `-F configFile` and authenticates normally.
            const hopResolved = runSshG(["-F", configFile, "-G", "--", "hop"]);

            assert.equal(switchWord(hopResolved.get("pubkeyauthentication")?.[0] ?? ""), "yes");
            assert.ok(
                (hopResolved.get("identityfile") ?? []).includes("/tmp/fake-hop-key"),
                "intermediate managed hop keeps its configured IdentityFile",
            );
            assert.equal(switchWord(hopResolved.get("stricthostkeychecking")?.[0] ?? ""), "yes");
            assert.equal(hopResolved.get("userknownhostsfile")?.[0], knownHostsFile);
            assert.equal(hopResolved.get("hostkeyalias")?.[0], hostKeyAlias("hop"));

            // Local `ssh -G` for `user-config` destination with hostile `Include`d file.
            const uconfArgs = scanHostKeyArguments(connections.target("uconf"), scannedFile);
            const uconfSep = uconfArgs.indexOf("--");
            const uconfResolved = runSshG([
                ...uconfArgs.slice(0, uconfSep),
                "-G",
                ...uconfArgs.slice(uconfSep),
            ]);

            assert.equal(switchWord(uconfResolved.get("pubkeyauthentication")?.[0] ?? ""), "no");
            assert.equal(switchWord(uconfResolved.get("passwordauthentication")?.[0] ?? ""), "no");
            assert.equal(
                switchWord(uconfResolved.get("kbdinteractiveauthentication")?.[0] ?? ""),
                "no",
            );
            assert.equal(switchWord(uconfResolved.get("hostbasedauthentication")?.[0] ?? ""), "no");
            assert.equal(uconfResolved.get("identityagent")?.[0], "none");
            assert.equal(uconfResolved.get("sessiontype")?.[0], "none");
            assert.equal(uconfResolved.get("remotecommand"), undefined);
            assert.equal(uconfResolved.get("stricthostkeychecking")?.[0], "accept-new");
            assert.equal(uconfResolved.get("userknownhostsfile")?.[0], scannedFile);
            assert.equal(uconfResolved.get("hostkeyalias")?.[0], hostKeyAlias("uconf"));
        } finally {
            connections.close();
        }
    },
);

test("Rule 3 (mid-run update): production runPreAuthScan records host key on pre-auth Permission denied without remote command", async () => {
    const dir = makeTestDir("preauth-mock-ssh");
    const mockSsh = join(dir, "mock-ssh.sh");
    const argsCapture = join(dir, "args.txt");

    writeFileSync(
        mockSsh,
        `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(argsCapture)}
kh=""
for arg in "$@"; do
    case "$arg" in
        UserKnownHostsFile=*)
            kh=$(printf '%s' "\${arg#UserKnownHostsFile=}" | tr -d '"')
            ;;
    esac
done
if [ -n "$kh" ]; then
    printf '%s ssh-ed25519 %s\\n' ${JSON.stringify(hostKeyAlias("box"))} ${JSON.stringify(KEY_A)} > "$kh"
fi
echo "Permission denied (publickey)." >&2
exit 255
`,
        { mode: 0o700 },
    );
    chmodSync(mockSsh, 0o700);

    const connections = new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile: join(dir, "known_hosts"),
        ssh: mockSsh,
        machines: [{ id: "box", host: "192.0.2.10", user: "dev" }],
    });

    try {
        const scanned = await connections.scanHostKey("box");

        assert.deepEqual(scanned.lines, [`${hostKeyAlias("box")} ssh-ed25519 ${KEY_A}`]);
        assert.ok(
            scanned.fingerprints.some((line) => line.includes("SHA256:")),
            "ssh-keygen -lf should compute SHA256 fingerprint",
        );

        const capturedArgs = readFileSync(argsCapture, "utf8").split("\n").filter(Boolean);

        assert.equal(capturedArgs.at(-2), "--");
        assert.equal(capturedArgs.at(-1), "box");
        assert.ok(capturedArgs.includes("-N"));
        assert.ok(capturedArgs.includes("PubkeyAuthentication=no"));
        assert.ok(capturedArgs.includes("IdentityAgent=none"));
        assert.ok(capturedArgs.includes("SessionType=none"));
        assert.equal(capturedArgs.includes("exit 0"), false);
    } finally {
        connections.close();
    }
});
