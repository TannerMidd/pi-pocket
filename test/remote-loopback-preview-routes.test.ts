import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { HttpError } from "../src/server/errors.ts";
import { mayUse } from "../src/server/extension-web.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
} from "../src/server/extensions/remote-machines/connections.ts";
import {
    type LoopbackPreviewFailure,
    type LoopbackPreviewResult,
    type LoopbackPreviewRunner,
    type LoopbackPreviewRunOptions,
    type LoopbackPreviewSuccess,
    registerLoopbackPreviewRoute,
    validateLoopbackPreviewBody,
} from "../src/server/extensions/remote-machines/loopback-preview-route.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesRuntime,
} from "../src/server/extensions/remote-machines/runtime.ts";
import type { ExtensionWeb, WebHandler } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";

let dummyPubKeyLine = "";

function makeDeferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

function makeAbortError(message = "Aborted"): Error {
    const error = new Error(message);

    error.name = "AbortError";

    return error;
}

function createFakeSshScript(name: string, versionOutput: string): string {
    const dir = join(root, `ssh-ver-${name}`);
    const scriptPath = join(dir, "ssh-stub");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        scriptPath,
        `#!${process.execPath}
process.stderr.write(${JSON.stringify(`${versionOutput}\n`)});
process.exit(0);
`,
        { mode: 0o755 },
    );
    chmodSync(scriptPath, 0o755);

    return scriptPath;
}

function sampleSuccess(
    machineId = "devbox",
    port = 3000,
    body = "hello from loopback",
): LoopbackPreviewSuccess {
    return {
        ok: true,
        machineId,
        port,
        request: `GET http://127.0.0.1:${port}/`,
        status: 200,
        statusText: "OK",
        contentType: "text/plain; charset=utf-8",
        bytes: Buffer.byteLength(body, "utf8"),
        byteLimit: 65_536,
        body,
    };
}

function createDirectHarness(overrides?: {
    readonly sshState?: "ok" | "old" | "unsupported" | "missing";
    readonly sshAdvice?: string | null;
    readonly machine?: {
        readonly id: string;
        readonly name: string;
        readonly mode: "managed";
        readonly host: string;
        readonly enabled: boolean;
        readonly addedAt: number;
        readonly platform?: {
            readonly platform: "linux" | "darwin" | "win32" | "android";
            readonly arch: "x64" | "arm64";
            readonly home: string;
        };
    } | null;
    readonly unavailable?: string | undefined;
    readonly trustToken?: string | undefined;
    readonly stamp?: string | undefined;
    readonly useStamp?: boolean;
    readonly isLiveOwner?: (user: {
        readonly id: string;
        readonly role: string;
        readonly sessions?: unknown;
    }) => boolean;
    readonly previewImpl?: (options: LoopbackPreviewRunOptions) => Promise<LoopbackPreviewResult>;
}) {
    const routes = new Map<string, { handle: WebHandler; access: string | undefined }>();
    const sentEvents: { event: string; data?: unknown }[] = [];
    const web = {
        route(
            method: string,
            path: string,
            handle: WebHandler,
            options?: { readonly access?: string },
        ) {
            routes.set(`${method} ${path}`, { handle, access: options?.access });
        },
        send(event: string, data?: unknown) {
            sentEvents.push({ event, data });
        },
        error(status: number, message: string) {
            return Object.assign(new Error(message), { status });
        },
    } as unknown as ExtensionWeb;

    let ownerAuthGen = 1;
    let trustToken: string | undefined =
        overrides !== undefined && "trustToken" in overrides ? overrides.trustToken : "trust-v1";
    let stamp: string | undefined =
        overrides !== undefined && "stamp" in overrides ? overrides.stamp : "stamp-v1";
    let unavailable = overrides?.unavailable;
    const ownerAuthListeners = new Set<() => void>();
    const invalidateListeners = new Set<
        (machineId?: string, serverId?: string, reason?: string) => void
    >();

    const defaultMachine = {
        id: "devbox",
        name: "Dev Box",
        mode: "managed" as const,
        host: "127.0.0.1",
        enabled: true,
        addedAt: 1_700_000_000_000,
        platform: {
            platform: "linux" as const,
            arch: "x64" as const,
            home: "/home/dev",
        },
    };
    const machine =
        overrides !== undefined && "machine" in overrides
            ? overrides.machine === null
                ? undefined
                : overrides.machine
            : defaultMachine;

    const previewCalls: LoopbackPreviewRunOptions[] = [];
    const previewManager: LoopbackPreviewRunner = {
        preview: async (options) => {
            previewCalls.push(options);

            if (overrides?.previewImpl !== undefined) {
                return await overrides.previewImpl(options);
            }

            return sampleSuccess(options.machineId, options.port);
        },
        terminateMachine: () => {},
        terminateAll: () => {},
        activeCount: () => 0,
    };

    const runtime = {
        sshVersion: async () => ({
            state: overrides?.sshState ?? "ok",
            version: overrides?.sshState === "missing" ? null : "OpenSSH_9.6p1",
            advice:
                overrides !== undefined && "sshAdvice" in overrides
                    ? (overrides.sshAdvice ?? null)
                    : null,
        }),
        ownerAuthGeneration: () => ownerAuthGen,
        isLiveUnscopedOwner: (user: {
            readonly id: string;
            readonly role: string;
            readonly sessions?: unknown;
        }) => {
            if (overrides?.isLiveOwner !== undefined) {
                return overrides.isLiveOwner(user);
            }

            return user.role === "owner" && user.sessions === undefined;
        },
        onOwnerAuthChanged: (listener: () => void) => {
            ownerAuthListeners.add(listener);

            return () => {
                ownerAuthListeners.delete(listener);
            };
        },
        onMcpInvalidate: (
            listener: (machineId?: string, serverId?: string, reason?: string) => void,
        ) => {
            invalidateListeners.add(listener);

            return () => {
                invalidateListeners.delete(listener);
            };
        },
        registry: {
            get: async (id: string) =>
                machine !== undefined && id === machine.id ? machine : undefined,
        },
        provider: {
            unavailable: () => unavailable,
        },
        testTrustToken: (id: string) =>
            machine !== undefined && id === machine.id ? trustToken : undefined,
        cleanText: (text: string) => text.replaceAll("\x1b", ""),
    } as unknown as RemoteMachinesRuntime;

    const dispose = registerLoopbackPreviewRoute(
        web,
        runtime,
        previewManager,
        overrides?.useStamp === false ? undefined : { machineStamp: () => stamp },
    );
    const route = routes.get("POST machines/:id/loopback-preview");

    assert.ok(route !== undefined, "expected POST machines/:id/loopback-preview route");
    assert.equal(route.access, "owner");

    const invoke = (req?: {
        readonly id?: string;
        readonly body?: unknown;
        readonly user?: unknown;
        readonly signal?: AbortSignal;
    }) =>
        Promise.resolve(
            route.handle({
                method: "POST",
                params: { id: req?.id ?? "devbox" },
                query: new URLSearchParams(),
                body:
                    req !== undefined && "body" in req
                        ? req.body
                        : {
                              port: 3000,
                              confirmed: true,
                              request: "GET http://127.0.0.1:3000/",
                          },
                user:
                    req !== undefined && "user" in req
                        ? req.user
                        : { id: "owner-1", name: "Owner", role: "owner" },
                signal: req?.signal ?? new AbortController().signal,
                sessions: () => [],
            } as unknown as Parameters<WebHandler>[0]),
        );

    return {
        invoke,
        dispose,
        previewCalls,
        sentEvents,
        rotateOwnerAuth: () => {
            ownerAuthGen += 1;

            for (const listener of [...ownerAuthListeners]) {
                listener();
            }
        },
        invalidateMachine: (machineId?: string, reason?: string) => {
            for (const listener of [...invalidateListeners]) {
                listener(machineId, undefined, reason);
            }
        },
        setTrustToken: (next: string | undefined) => {
            trustToken = next;
        },
        setStamp: (next: string | undefined) => {
            stamp = next;
        },
        setUnavailable: (next: string | undefined) => {
            unavailable = next;
        },
    };
}

interface HttpSeam {
    readonly app: Awaited<ReturnType<typeof openApp>>;
    readonly dir: string;
    readonly remoteDir: string;
    readonly runtime: RemoteMachinesRuntime;
    readonly ownerToken: string;
    readonly guestToken: string;
    readonly viewerToken: string;
    readonly scopedToken: string;
    readonly previewCalls: LoopbackPreviewRunOptions[];
    setPreviewImpl(
        impl: (options: LoopbackPreviewRunOptions) => Promise<LoopbackPreviewResult>,
    ): void;
    acceptHostKey(machineId: string): void;
    forgetHostKey(machineId: string): void;
    call(
        path: string,
        options?: {
            readonly method?: string;
            readonly body?: unknown;
            readonly token?: string | null;
            readonly includeHeader?: boolean;
            readonly signal?: AbortSignal;
        },
    ): Promise<{ readonly status: number; readonly text: string; readonly data: unknown }>;
    close(): Promise<void>;
}

async function openLoopbackHttpSeam(
    name: string,
    options?: { readonly ssh?: string },
): Promise<HttpSeam> {
    const dir = join(root, `lp-seam-${name}`);
    const seamApp = await openApp(scriptedModel(), dir);
    const seamKey = `__lpRouteSeam_${name.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    const scope = globalThis as Record<string, unknown>;
    const previewCalls: LoopbackPreviewRunOptions[] = [];
    let previewImpl: (
        options: LoopbackPreviewRunOptions,
    ) => Promise<LoopbackPreviewResult> = async (runOpts) =>
        sampleSuccess(runOpts.machineId, runOpts.port);

    const runner: LoopbackPreviewRunner = {
        preview: async (runOpts) => {
            previewCalls.push(runOpts);

            return await previewImpl(runOpts);
        },
        terminateMachine: () => {},
        terminateAll: () => {},
        activeCount: () => 0,
    };

    const sshPath = options?.ssh ?? createFakeSshScript(`ok-${name}`, "OpenSSH_9.6p1, OpenSSL 3.0");
    let capturedRuntime: RemoteMachinesRuntime | undefined;

    scope[seamKey] = {
        ssh: sshPath,
        runner,
        setRuntime: (rt: RemoteMachinesRuntime) => {
            capturedRuntime = rt;
        },
    };

    const runtimeUrl = pathToFileURL(
        join(process.cwd(), "src/server/extensions/remote-machines/runtime.ts"),
    ).href;
    const routeUrl = pathToFileURL(
        join(process.cwd(), "src/server/extensions/remote-machines/loopback-preview-route.ts"),
    ).href;
    const dropInDir = join(dir, "extensions");

    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(
        join(dropInDir, "lp-seam.ts"),
        `/** Seam loader for loopback preview route tests. */
import { createRemoteMachinesRuntime } from ${JSON.stringify(runtimeUrl)};
import { registerLoopbackPreviewRoute } from ${JSON.stringify(routeUrl)};
export const pocketApi = 2;
export default function (host, web) {
    const cfg = globalThis[${JSON.stringify(seamKey)}];
    const runtime = createRemoteMachinesRuntime(host, { ssh: cfg.ssh, client: false });
    cfg.setRuntime(runtime);
    const disposeRoute = registerLoopbackPreviewRoute(web, runtime, cfg.runner);
    web.onDispose(() => {
        disposeRoute();
        runtime.close(false);
    });
}
`,
    );

    await seamApp.setExtensionEnabled(owner(seamApp), "lp-seam.ts", true);
    assert.ok(capturedRuntime !== undefined, "expected seam extension to create runtime");

    const runtime = capturedRuntime;
    const sessionId = await newSession(seamApp);
    const guestAdded = seamApp.config.addUser("GuestUser", "guest");
    const viewerAdded = seamApp.config.addUser("ViewerUser", "viewer");
    const scopedAdded = seamApp.config.addUser("ScopedUser", "guest", [String(sessionId)]);

    const server: Server = createServer(
        createHandler({ app: seamApp, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const remoteDir = join(dir, "x.pocket-remote");

    const acceptHostKey = (machineId: string): void => {
        const knownHostsFile = join(remoteDir, "known_hosts");
        const alias = hostKeyAlias(machineId);

        mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
        writeFileSync(knownHostsFile, `${alias} ${dummyPubKeyLine}\n`, { mode: 0o600 });
        chmodSync(knownHostsFile, 0o600);
        runtime.invalidateKnownHosts();
        runtime.sync();
    };

    const forgetHostKey = (machineId: string): void => {
        const knownHostsFile = join(remoteDir, "known_hosts");

        if (existsSync(knownHostsFile)) {
            rmSync(knownHostsFile, { force: true });
        }

        runtime.invalidateKnownHosts();
        runtime.terminateMcp(machineId, undefined, "Host key forgotten.");
        runtime.sync();
    };

    const call: HttpSeam["call"] = async (path, reqOpts = {}) => {
        const method = reqOpts.method ?? (reqOpts.body === undefined ? "GET" : "POST");
        const headers: Record<string, string> = {};

        if (reqOpts.token !== null) {
            headers.authorization = `Bearer ${reqOpts.token ?? seamApp.config.ownerToken}`;
        }

        if (reqOpts.includeHeader !== false) {
            headers["x-pocket"] = "1";
        }

        if (reqOpts.body !== undefined) {
            headers["content-type"] = "application/json";
        }

        const response = await fetch(`${base}/api/x/lp-seam/${path}`, {
            method,
            headers,
            ...(reqOpts.body === undefined ? {} : { body: JSON.stringify(reqOpts.body) }),
            ...(reqOpts.signal === undefined ? {} : { signal: reqOpts.signal }),
        });
        const text = await response.text();
        let data: unknown = text;

        try {
            data = JSON.parse(text);
        } catch {
            // Non-JSON response body.
        }

        return { status: response.status, text, data };
    };

    return {
        app: seamApp,
        dir,
        remoteDir,
        runtime,
        ownerToken: seamApp.config.ownerToken,
        guestToken: guestAdded.token,
        viewerToken: viewerAdded.token,
        scopedToken: scopedAdded.token,
        previewCalls,
        setPreviewImpl: (impl) => {
            previewImpl = impl;
        },
        acceptHostKey,
        forgetHostKey,
        call,
        close: async () => {
            server.closeAllConnections();
            server.close();
            await seamApp.close();
            delete scope[seamKey];
        },
    };
}

before(() => {
    const keyDir = join(root, "lp-dummy-host-key");
    const keyFile = join(keyDir, "id_ed25519");

    mkdirSync(keyDir, { recursive: true });

    const res = spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyFile, "-q"], {
        encoding: "utf8",
    });

    if (res.status === 0 && existsSync(`${keyFile}.pub`)) {
        const parts = readFileSync(`${keyFile}.pub`, "utf8").trim().split(/\s+/);

        dummyPubKeyLine = `${parts[0]!} ${parts[1]!}`;
    } else {
        dummyPubKeyLine = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForLoopbackPreviewTest";
    }
});

after(() => {
    cleanUp();
});

// ---------------------------------------------------------------------------
// 1. validateLoopbackPreviewBody unit tests
// ---------------------------------------------------------------------------

test(
    "unit: validateLoopbackPreviewBody accepts valid confirmed payloads across port range",
    { timeout: 30_000 },
    () => {
        for (const port of [1, 80, 3000, 8080, 65535]) {
            const expectedRequest = `GET http://127.0.0.1:${port}/`;
            const parsed = validateLoopbackPreviewBody({
                port,
                confirmed: true,
                request: expectedRequest,
            });

            assert.deepEqual(parsed, { port, request: expectedRequest });
        }
    },
);

test(
    "unit: validateLoopbackPreviewBody rejects non-objects, bad ports, missing/false confirmation, wrong request, and extra keys with 400",
    { timeout: 30_000 },
    () => {
        const assertBadBody = (body: unknown, label: string) => {
            assert.throws(
                () => validateLoopbackPreviewBody(body),
                (error: unknown) => {
                    assert.ok(
                        error instanceof HttpError,
                        `${label}: expected HttpError, got ${String(error)}`,
                    );
                    assert.equal(error.status, 400, `${label}: expected status 400`);

                    return true;
                },
            );
        };

        // Non-plain-object shapes
        for (const bad of [null, undefined, [], "hello", 123, true, new Date()]) {
            assertBadBody(bad, `non-object ${String(bad)}`);
        }

        // Invalid ports
        for (const port of [
            0,
            -1,
            65536,
            3.5,
            "8080",
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            null,
            undefined,
            true,
        ]) {
            assertBadBody(
                {
                    port,
                    confirmed: true,
                    request: `GET http://127.0.0.1:${String(port)}/`,
                },
                `invalid port ${String(port)}`,
            );
        }

        // Missing or non-true confirmed
        assertBadBody({ port: 3000, request: "GET http://127.0.0.1:3000/" }, "missing confirmed");

        for (const confirmed of [false, "true", 1, null, undefined]) {
            assertBadBody(
                { port: 3000, confirmed, request: "GET http://127.0.0.1:3000/" },
                `confirmed=${String(confirmed)}`,
            );
        }

        // Wrong request string
        for (const request of [
            undefined,
            null,
            123,
            "",
            "GET http://127.0.0.1:3001/",
            "GET http://127.0.0.1:3000/admin",
            "GET http://127.0.0.1:3000/?a=1",
            "GET http://127.0.0.1:3000",
            "GET http://localhost:3000/",
            "GET https://127.0.0.1:3000/",
            "POST http://127.0.0.1:3000/",
            "GET http://127.0.0.1:3000/ ",
            " GET http://127.0.0.1:3000/",
        ]) {
            assertBadBody(
                { port: 3000, confirmed: true, request },
                `wrong request ${JSON.stringify(request)}`,
            );
        }

        // Extra keys must all be rejected
        const extraKeys = [
            "url",
            "path",
            "method",
            "headers",
            "host",
            "proxy",
            "cookies",
            "followRedirects",
            "body",
            "credentials",
            "timeout",
            "unknown",
        ];

        for (const key of extraKeys) {
            assertBadBody(
                {
                    port: 3000,
                    confirmed: true,
                    request: "GET http://127.0.0.1:3000/",
                    [key]: "injected",
                },
                `extra key ${key}`,
            );
        }

        // Raw JSON __proto__ extra key
        const withProto = JSON.parse(
            '{"port":3000,"confirmed":true,"request":"GET http://127.0.0.1:3000/","__proto__":{"admin":true}}',
        ) as unknown;

        assertBadBody(withProto, "JSON __proto__ key");
    },
);

// ---------------------------------------------------------------------------
// 2. Direct handler tests (defense-in-depth, error mapping, races, pinning)
// ---------------------------------------------------------------------------

test(
    "unit: direct handler happy path returns exact DTO and passes pinned machine details",
    { timeout: 30_000 },
    async () => {
        const expected = sampleSuccess("devbox", 8080, "<h1>Loopback OK</h1>");
        const harness = createDirectHarness({
            previewImpl: async (options) => {
                options.assertAuthorized();

                return expected;
            },
        });

        try {
            const result = await harness.invoke({
                id: "devbox",
                body: {
                    port: 8080,
                    confirmed: true,
                    request: "GET http://127.0.0.1:8080/",
                },
            });

            assert.deepEqual(result, expected);
            assert.equal(harness.previewCalls.length, 1);

            const call = harness.previewCalls[0]!;

            assert.equal(call.machineId, "devbox");
            assert.equal(call.port, 8080);
            assert.equal(call.cwd, "/home/dev");
            assert.equal(call.platform, "linux");
            assert.ok(call.signal !== undefined);
            assert.equal(call.signal.aborted, false);
        } finally {
            harness.dispose();
        }
    },
);

test(
    "unit: direct handler falls back to cwd '/' when machine platform is not detected yet and forwards failure DTOs",
    { timeout: 30_000 },
    async () => {
        const failureDto: LoopbackPreviewFailure = {
            ok: false,
            kind: "redirect",
            machineId: "devbox",
            port: 3000,
            request: "GET http://127.0.0.1:3000/",
            reason: "Redirects are not followed.",
            status: 302,
            statusText: "Found",
        };
        const harness = createDirectHarness({
            machine: {
                id: "devbox",
                name: "Dev Box",
                mode: "managed",
                host: "127.0.0.1",
                enabled: true,
                addedAt: 1_700_000_000_000,
            },
            previewImpl: async () => failureDto,
        });

        try {
            const result = await harness.invoke();

            assert.deepEqual(result, failureDto);
            assert.equal(harness.previewCalls.length, 1);
            assert.equal(harness.previewCalls[0]!.cwd, "/");
            assert.equal("platform" in harness.previewCalls[0]!, false);
        } finally {
            harness.dispose();
        }
    },
);

test(
    "unit: direct handler defense-in-depth refuses scoped owner, guest, viewer, and revoked host.roleOf with 0 preview calls",
    { timeout: 30_000 },
    async () => {
        const harness = createDirectHarness();

        try {
            for (const badUser of [
                { id: "owner-1", name: "Scoped Owner", role: "owner", sessions: [1] },
                { id: "guest-1", name: "Guest", role: "guest" },
                { id: "viewer-1", name: "Viewer", role: "viewer" },
                { id: "invitee-1", name: "Invitee", role: "guest", sessions: [1] },
            ]) {
                await assert.rejects(
                    () => harness.invoke({ user: badUser }),
                    (error: unknown) => {
                        assert.equal((error as { status?: number }).status, 403);

                        return true;
                    },
                );
            }

            assert.equal(harness.previewCalls.length, 0);
        } finally {
            harness.dispose();
        }

        // Revoked host.roleOf verified against real createRemoteMachinesRuntime.isLiveUnscopedOwner
        let liveRole: "owner" | "guest" | undefined = "owner";
        const realRuntimeDir = join(root, "direct-revoked-role");
        const realRuntime = createRemoteMachinesRuntime(
            {
                dataDir: realRuntimeDir,
                roleOf: (personId) => (personId === "owner-1" ? liveRole : undefined),
            },
            {
                ssh: createFakeSshScript("revoked-role", "OpenSSH_9.6p1, OpenSSL 3.0"),
                client: false,
            },
        );
        const routes = new Map<string, WebHandler>();
        const web = {
            route(method: string, path: string, handle: WebHandler) {
                routes.set(`${method} ${path}`, handle);
            },
            send() {},
            error(status: number, message: string) {
                return Object.assign(new Error(message), { status });
            },
        } as unknown as ExtensionWeb;
        let previewCalls = 0;
        const dispose = registerLoopbackPreviewRoute(web, realRuntime, {
            preview: async (opts) => {
                previewCalls += 1;

                return sampleSuccess(opts.machineId, opts.port);
            },
            terminateMachine: () => {},
            terminateAll: () => {},
            activeCount: () => 0,
        });
        const handler = routes.get("POST machines/:id/loopback-preview")!;

        try {
            liveRole = "guest";

            await assert.rejects(
                () =>
                    Promise.resolve(
                        handler({
                            method: "POST",
                            params: { id: "devbox" },
                            query: new URLSearchParams(),
                            body: {
                                port: 3000,
                                confirmed: true,
                                request: "GET http://127.0.0.1:3000/",
                            },
                            user: { id: "owner-1", name: "Owner", role: "owner" },
                            signal: new AbortController().signal,
                            sessions: () => [],
                        } as unknown as Parameters<WebHandler>[0]),
                    ),
                (error: unknown) => {
                    assert.equal((error as { status?: number }).status, 401);

                    return true;
                },
            );

            liveRole = undefined;

            await assert.rejects(
                () =>
                    Promise.resolve(
                        handler({
                            method: "POST",
                            params: { id: "devbox" },
                            query: new URLSearchParams(),
                            body: {
                                port: 3000,
                                confirmed: true,
                                request: "GET http://127.0.0.1:3000/",
                            },
                            user: { id: "owner-1", name: "Owner", role: "owner" },
                            signal: new AbortController().signal,
                            sessions: () => [],
                        } as unknown as Parameters<WebHandler>[0]),
                    ),
                (error: unknown) => {
                    assert.equal((error as { status?: number }).status, 401);

                    return true;
                },
            );

            assert.equal(previewCalls, 0);
        } finally {
            dispose();
            realRuntime.close(false);
        }
    },
);

test(
    "unit: direct handler refuses invalid id, unsupported/missing ssh, unknown machine, unavailable machine, and unpinned trust/stamp with 0 preview calls",
    { timeout: 30_000 },
    async () => {
        // Invalid machine id -> 400
        {
            const harness = createDirectHarness();

            try {
                for (const badId of ["", "../etc", "BAD_ID", "has space"]) {
                    await assert.rejects(
                        () => harness.invoke({ id: badId }),
                        (error: unknown) => (error as { status?: number }).status === 400,
                    );
                }

                assert.equal(harness.previewCalls.length, 0);
            } finally {
                harness.dispose();
            }
        }

        // Unsupported and missing OpenSSH -> 400
        for (const sshState of ["unsupported", "missing"] as const) {
            const harness = createDirectHarness({
                sshState,
                sshAdvice: `SSH is ${sshState}`,
            });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) =>
                        (error as { status?: number }).status === 400 &&
                        (error as Error).message === `SSH is ${sshState}`,
                );
                assert.equal(harness.previewCalls.length, 0);
            } finally {
                harness.dispose();
            }
        }

        // Unknown machine -> 404
        {
            const harness = createDirectHarness({ machine: null });

            try {
                await assert.rejects(
                    () => harness.invoke({ id: "missing-box" }),
                    (error: unknown) => (error as { status?: number }).status === 404,
                );
                assert.equal(harness.previewCalls.length, 0);
            } finally {
                harness.dispose();
            }
        }

        // Unavailable machine -> 409
        {
            const harness = createDirectHarness({
                unavailable: "The host key of remote machine is not trusted yet.",
            });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) => (error as { status?: number }).status === 409,
                );
                assert.equal(harness.previewCalls.length, 0);
            } finally {
                harness.dispose();
            }
        }

        // Missing trust token -> 409
        {
            const harness = createDirectHarness({ trustToken: undefined });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) => (error as { status?: number }).status === 409,
                );
                assert.equal(harness.previewCalls.length, 0);
            } finally {
                harness.dispose();
            }
        }

        // Missing machine stamp -> 409
        {
            const harness = createDirectHarness({ stamp: undefined });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) => (error as { status?: number }).status === 409,
                );
                assert.equal(harness.previewCalls.length, 0);
            } finally {
                harness.dispose();
            }
        }
    },
);

test(
    "unit: direct handler maps HostKeyChangedError, HostKeyUnknownError, HttpError, and unexpected errors",
    { timeout: 30_000 },
    async () => {
        // HostKeyChangedError -> web.send("changed") + 409
        {
            const harness = createDirectHarness({
                previewImpl: async () => {
                    throw new HostKeyChangedError("devbox");
                },
            });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) => (error as { status?: number }).status === 409,
                );
                assert.deepEqual(harness.sentEvents, [{ event: "changed", data: undefined }]);
            } finally {
                harness.dispose();
            }
        }

        // HostKeyUnknownError -> 409 without web.send("changed")
        {
            const harness = createDirectHarness({
                previewImpl: async () => {
                    throw new HostKeyUnknownError("devbox");
                },
            });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) => (error as { status?: number }).status === 409,
                );
                assert.deepEqual(harness.sentEvents, []);
            } finally {
                harness.dispose();
            }
        }

        // HttpError -> preserves status
        {
            const harness = createDirectHarness({
                previewImpl: async () => {
                    throw new HttpError(429, "Too many previews");
                },
            });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) =>
                        (error as { status?: number }).status === 429 &&
                        (error as Error).message === "Too many previews",
                );
            } finally {
                harness.dispose();
            }
        }

        // Unexpected error -> 500 with cleaned message
        {
            const harness = createDirectHarness({
                previewImpl: async () => {
                    throw new Error("boom \x1braw");
                },
            });

            try {
                await assert.rejects(
                    () => harness.invoke(),
                    (error: unknown) =>
                        (error as { status?: number }).status === 500 &&
                        (error as Error).message === "boom raw",
                );
            } finally {
                harness.dispose();
            }
        }
    },
);

test(
    "unit: direct handler aborts in-flight preview and blocks delivery on owner auth rotation, machine invalidation, trust/stamp drift, and client disconnect",
    { timeout: 30_000 },
    async () => {
        const scenarios = [
            "owner-auth-reject",
            "owner-auth-resolve-ignored-abort",
            "invalidate-machine-reject",
            "invalidate-all-resolve-ignored-abort",
            "trust-token-changed",
            "stamp-changed",
            "client-disconnect",
        ] as const;

        for (const scenario of scenarios) {
            const started = makeDeferred<void>();
            const release = makeDeferred<void>();
            let observedSignal: AbortSignal | undefined;
            let signalAborted = false;

            const harness = createDirectHarness({
                previewImpl: async (options) => {
                    observedSignal = options.signal;
                    options.signal?.addEventListener("abort", () => {
                        signalAborted = true;
                    });
                    started.resolve();
                    await release.promise;

                    if (
                        scenario === "owner-auth-reject" ||
                        scenario === "invalidate-machine-reject" ||
                        scenario === "client-disconnect"
                    ) {
                        throw makeAbortError("preview aborted");
                    }

                    return sampleSuccess(options.machineId, options.port, "MUST_NOT_DELIVER");
                },
            });
            const reqAbort = new AbortController();

            try {
                const pending = harness.invoke({ signal: reqAbort.signal });

                await started.promise;

                if (
                    scenario === "owner-auth-reject" ||
                    scenario === "owner-auth-resolve-ignored-abort"
                ) {
                    harness.rotateOwnerAuth();
                    assert.equal(signalAborted, true, `${scenario}: preview signal must abort`);
                    assert.equal(observedSignal?.aborted, true);
                } else if (scenario === "invalidate-machine-reject") {
                    // Unrelated machine invalidation must NOT abort.
                    harness.invalidateMachine("other-box");
                    assert.equal(signalAborted, false);
                    harness.invalidateMachine("devbox");
                    assert.equal(signalAborted, true);
                } else if (scenario === "invalidate-all-resolve-ignored-abort") {
                    harness.invalidateMachine(undefined);
                    assert.equal(signalAborted, true);
                } else if (scenario === "trust-token-changed") {
                    harness.setTrustToken("trust-v2");
                } else if (scenario === "stamp-changed") {
                    harness.setStamp("stamp-v2");
                } else if (scenario === "client-disconnect") {
                    reqAbort.abort(makeAbortError("client gone"));
                    assert.equal(signalAborted, true);
                }

                release.resolve();

                await assert.rejects(
                    () => pending,
                    (error: unknown) => {
                        if (
                            scenario === "owner-auth-reject" ||
                            scenario === "owner-auth-resolve-ignored-abort"
                        ) {
                            assert.equal((error as { status?: number }).status, 401);
                        } else if (scenario === "client-disconnect") {
                            assert.equal((error as Error).name, "AbortError");
                        } else {
                            assert.equal((error as { status?: number }).status, 409);
                        }

                        return true;
                    },
                );
            } finally {
                release.resolve();
                harness.dispose();
            }
        }
    },
);

// ---------------------------------------------------------------------------
// 3. Real HTTP ExtensionWebs / mayUse / createHandler admission & runtime tests
// ---------------------------------------------------------------------------

test(
    "unit: mayUse restricts owner access strictly to live unscoped owner",
    { timeout: 30_000 },
    () => {
        assert.equal(mayUse({ role: "owner" }, "owner"), true);
        assert.equal(mayUse({ role: "guest" }, "owner"), false);
        assert.equal(mayUse({ role: "viewer" }, "owner"), false);
        assert.equal(mayUse({ role: "owner", sessions: ["1"] }, "owner"), false);
        assert.equal(mayUse({ role: "guest", sessions: ["1"] }, "owner"), false);
        assert.equal(mayUse({ role: "viewer", sessions: ["1"] }, "owner"), false);
    },
);

test(
    "integration: real HTTP admission enforces owner-only access, rejects guests/viewers/scoped/unauth/bad-body/unready states, and leaves zero audit or machineLog leakage",
    { timeout: 30_000 },
    async () => {
        const seam = await openLoopbackHttpSeam("admission");
        const sentinel = "LOOPBACK_PREVIEW_PAYLOAD_SENTINEL_777";

        try {
            await seam.runtime.registry.add({
                id: "box",
                name: "Dev Box",
                mode: "managed",
                host: "127.0.0.1",
            });
            await seam.runtime.registry.setPlatform("box", {
                platform: "linux",
                arch: "x64",
                home: "/home/tester",
            });
            seam.runtime.sync();

            const validBody = {
                port: 3000,
                confirmed: true,
                request: "GET http://127.0.0.1:3000/",
            };

            // 1. Before host key is accepted: owner gets 409 with 0 preview calls.
            const untrusted = await seam.call("machines/box/loopback-preview", {
                method: "POST",
                body: validBody,
            });

            assert.equal(untrusted.status, 409);
            assert.equal(seam.previewCalls.length, 0);

            // Accept host key for `box`.
            seam.acceptHostKey("box");

            // 2. Guest, viewer, and session-scoped invitee get identical 404s with 0 preview calls.
            for (const token of [seam.guestToken, seam.viewerToken, seam.scopedToken]) {
                const baseline = await seam.call("no-such-route", {
                    method: "POST",
                    body: {},
                    token,
                });
                const denied = await seam.call("machines/box/loopback-preview", {
                    method: "POST",
                    body: validBody,
                    token,
                });

                assert.equal(baseline.status, 404);
                assert.equal(denied.status, 404);
                assert.deepEqual(denied.data, baseline.data);
            }

            assert.equal(seam.previewCalls.length, 0);

            // 3. Unauthenticated caller (missing or invalid token) -> 401 with 0 preview calls.
            const noAuth = await seam.call("machines/box/loopback-preview", {
                method: "POST",
                body: validBody,
                token: null,
            });
            const bogusAuth = await seam.call("machines/box/loopback-preview", {
                method: "POST",
                body: validBody,
                token: "not-a-valid-token",
            });

            assert.equal(noAuth.status, 401);
            assert.equal(bogusAuth.status, 401);
            assert.equal(seam.previewCalls.length, 0);

            // 4. Missing X-Pocket header -> 403 with 0 preview calls.
            const missingHeader = await seam.call("machines/box/loopback-preview", {
                method: "POST",
                body: validBody,
                includeHeader: false,
            });

            assert.equal(missingHeader.status, 403);
            assert.equal(seam.previewCalls.length, 0);

            // 5. Unknown machine -> 404 with 0 preview calls.
            const unknownMachine = await seam.call("machines/ghost/loopback-preview", {
                method: "POST",
                body: validBody,
            });

            assert.equal(unknownMachine.status, 404);
            assert.equal(seam.previewCalls.length, 0);

            // 6. Extra body keys -> 400 with 0 preview calls.
            for (const key of [
                "url",
                "path",
                "method",
                "headers",
                "proxy",
                "cookies",
                "followRedirects",
            ]) {
                const extraRes = await seam.call("machines/box/loopback-preview", {
                    method: "POST",
                    body: { ...validBody, [key]: "bad" },
                });

                assert.equal(extraRes.status, 400, `extra key ${key} must return 400`);
            }

            assert.equal(seam.previewCalls.length, 0);

            // 7. Disabled machine -> 409 with 0 preview calls.
            await seam.runtime.registry.setEnabled("box", false);
            seam.runtime.sync();

            const disabledRes = await seam.call("machines/box/loopback-preview", {
                method: "POST",
                body: validBody,
            });

            assert.equal(disabledRes.status, 409);
            assert.equal(seam.previewCalls.length, 0);

            await seam.runtime.registry.setEnabled("box", true);
            seam.runtime.sync();

            // 8. Changed host key reported by preview runner -> 409.
            seam.setPreviewImpl(async () => {
                throw new HostKeyChangedError("box");
            });

            const changedRes = await seam.call("machines/box/loopback-preview", {
                method: "POST",
                body: validBody,
            });

            assert.equal(changedRes.status, 409);

            // 9. Live unscoped owner happy path -> 200 with exact LoopbackPreviewSuccess DTO,
            //    and ZERO entries written to audit.jsonl or machineLog!
            const expectedSuccess = sampleSuccess("box", 3000, sentinel);

            seam.setPreviewImpl(async (opts) => {
                opts.assertAuthorized();

                return expectedSuccess;
            });

            const auditFile = join(seam.remoteDir, "audit.jsonl");
            const auditBefore = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : null;
            const logBefore = seam.runtime.machineLog("box");

            const okRes = await seam.call("machines/box/loopback-preview", {
                method: "POST",
                body: validBody,
            });

            assert.equal(okRes.status, 200);
            assert.deepEqual(okRes.data, expectedSuccess);

            // Verify zero audit entries and zero machineLog lines containing preview payload.
            const auditAfter = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : null;

            assert.equal(auditAfter, auditBefore, "loopback preview must not write to audit.jsonl");
            assert.equal(auditAfter?.includes(sentinel) ?? false, false);

            const logAfter = seam.runtime.machineLog("box");

            assert.deepEqual(logAfter, logBefore, "loopback preview must not write to machineLog");
            assert.equal(logAfter.join("\n").includes(sentinel), false);
        } finally {
            await seam.close();
        }
    },
);

test(
    "integration: POST machines/:id/loopback-preview refuses unsupported and missing local OpenSSH with 400 and 0 preview calls",
    { timeout: 30_000 },
    async () => {
        const cases = [
            {
                name: "unsupported-ssh",
                ssh: createFakeSshScript("old-79", "OpenSSH_7.9p1, OpenSSL 1.1.1"),
            },
            {
                name: "missing-ssh",
                ssh: join(root, "does-not-exist-ssh-binary"),
            },
        ];

        for (const item of cases) {
            const seam = await openLoopbackHttpSeam(item.name, { ssh: item.ssh });

            try {
                await seam.runtime.registry.add({
                    id: "box",
                    name: "Dev Box",
                    mode: "managed",
                    host: "127.0.0.1",
                });
                seam.acceptHostKey("box");

                const res = await seam.call("machines/box/loopback-preview", {
                    method: "POST",
                    body: {
                        port: 3000,
                        confirmed: true,
                        request: "GET http://127.0.0.1:3000/",
                    },
                });

                assert.equal(res.status, 400, `${item.name}: expected 400, got ${res.status}`);
                assert.equal(seam.previewCalls.length, 0);
            } finally {
                await seam.close();
            }
        }
    },
);

test(
    "integration: real HTTP mid-flight owner token rotation, machine disable/edit/forget/remove, and client disconnect abort preview and never deliver result",
    { timeout: 30_000 },
    async () => {
        interface MidFlightCase {
            readonly name: string;
            readonly expectedStatus: 401 | 409;
            readonly mutate: (seam: HttpSeam) => Promise<void>;
        }

        const cases: readonly MidFlightCase[] = [
            {
                name: "owner-auth-rotated",
                expectedStatus: 401,
                mutate: async (seam) => {
                    seam.app.config.rotateOwnerToken();
                },
            },
            {
                name: "machine-disabled",
                expectedStatus: 409,
                mutate: async (seam) => {
                    await seam.runtime.registry.setEnabled("box", false);
                    seam.runtime.sync();
                },
            },
            {
                name: "machine-edited",
                expectedStatus: 409,
                mutate: async (seam) => {
                    await seam.runtime.registry.update("box", { host: "127.0.0.2" });
                    seam.runtime.sync();
                },
            },
            {
                name: "host-key-forgotten",
                expectedStatus: 409,
                mutate: async (seam) => {
                    seam.forgetHostKey("box");
                },
            },
            {
                name: "machine-removed",
                expectedStatus: 409,
                mutate: async (seam) => {
                    await seam.runtime.registry.remove("box");
                    seam.runtime.sync();
                },
            },
        ];

        const secretBody = "NEVER_DELIVER_AFTER_REVOCATION_SENTINEL";

        for (const scenario of cases) {
            const seam = await openLoopbackHttpSeam(`race-${scenario.name}`);
            const started = makeDeferred<void>();
            const release = makeDeferred<void>();
            let aborted = false;

            try {
                await seam.runtime.registry.add({
                    id: "box",
                    name: "Dev Box",
                    mode: "managed",
                    host: "127.0.0.1",
                });
                seam.acceptHostKey("box");

                seam.setPreviewImpl(async (opts) => {
                    opts.signal?.addEventListener("abort", () => {
                        aborted = true;
                    });
                    started.resolve();
                    await release.promise;

                    return sampleSuccess(opts.machineId, opts.port, secretBody);
                });

                const pending = seam.call("machines/box/loopback-preview", {
                    method: "POST",
                    body: {
                        port: 3000,
                        confirmed: true,
                        request: "GET http://127.0.0.1:3000/",
                    },
                });

                await started.promise;
                await scenario.mutate(seam);
                await until(() => aborted, `${scenario.name}: preview abort signal`, 5_000);
                release.resolve();

                const res = await pending;

                assert.equal(
                    res.status,
                    scenario.expectedStatus,
                    `${scenario.name}: expected HTTP ${scenario.expectedStatus}, got ${res.status} (${res.text})`,
                );
                assert.equal(
                    res.text.includes(secretBody),
                    false,
                    `${scenario.name}: response must never deliver preview payload`,
                );
            } finally {
                release.resolve();
                await seam.close();
            }
        }

        // Mid-flight client disconnect -> aborts in-flight preview signal cleanly.
        {
            const seam = await openLoopbackHttpSeam("race-client-disconnect");
            const started = makeDeferred<void>();
            const release = makeDeferred<void>();
            let aborted = false;

            try {
                await seam.runtime.registry.add({
                    id: "box",
                    name: "Dev Box",
                    mode: "managed",
                    host: "127.0.0.1",
                });
                seam.acceptHostKey("box");

                seam.setPreviewImpl(async (opts) => {
                    opts.signal?.addEventListener("abort", () => {
                        aborted = true;
                        release.resolve();
                    });
                    started.resolve();
                    await release.promise;

                    throw makeAbortError("client disconnected");
                });

                const clientAbort = new AbortController();
                const pending = seam.call("machines/box/loopback-preview", {
                    method: "POST",
                    body: {
                        port: 3000,
                        confirmed: true,
                        request: "GET http://127.0.0.1:3000/",
                    },
                    signal: clientAbort.signal,
                });

                await started.promise;
                clientAbort.abort();

                await assert.rejects(() => pending);
                await until(() => aborted, "client disconnect aborts preview signal", 5_000);
            } finally {
                release.resolve();
                await seam.close();
            }
        }
    },
);
