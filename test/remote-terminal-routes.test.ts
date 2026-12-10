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
    createRemoteMachinesRuntime,
    type RemoteMachinesRuntime,
} from "../src/server/extensions/remote-machines/runtime.ts";
import createRemoteMachines from "../src/server/extensions/remote-machines.ts";
import {
    makeTerminalPinKey,
    registerTerminalRoutes,
    type RemoteTerminalRunner,
    type TerminalCloseResult,
    type TerminalOpenRequest,
    type TerminalOpenResult,
    type TerminalPublicLimits,
    type TerminalReadRequest,
    type TerminalSessionAuth,
    validateTerminalCloseBody,
    validateTerminalInputBody,
    validateTerminalOpenBody,
    validateTerminalReadBody,
    validateTerminalResizeBody,
} from "../src/server/extensions/remote-machines/terminal-route.ts";
import type { ExtensionWeb, WebHandler } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";

const LIMITS: TerminalPublicLimits = {
    maxInputBytes: 4_096,
    maxOutputBytes: 65_536,
    idleTimeoutMs: 300_000,
    minCols: 20,
    maxCols: 200,
    minRows: 5,
    maxRows: 60,
};

type Action = "open" | "read" | "input" | "resize" | "close";

let dummyPubKeyLine = "";

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
        resolve = res;
    });

    return { promise, resolve };
}

function abortErr(msg = "Aborted"): Error {
    const err = new Error(msg);

    err.name = "AbortError";

    return err;
}

function statusOf(error: unknown): number | undefined {
    return (error as { status?: number }).status;
}

function assertBad(fn: () => unknown, status: number, label: string): void {
    assert.throws(fn, (err: unknown) => {
        assert.ok(err instanceof HttpError, `${label}: expected HttpError`);
        assert.equal(err.status, status, `${label}: expected ${status}`);

        return true;
    });
}

function createFakeSsh(name: string, versionOutput: string): string {
    const dir = join(root, `term-ssh-${name}`);
    const file = join(dir, "ssh-stub");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        file,
        `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(`${versionOutput}\n`)});\nprocess.exit(0);\n`,
        { mode: 0o755 },
    );
    chmodSync(file, 0o755);

    return file;
}

function createMockRunner(overrides?: {
    open?: (req: TerminalOpenRequest) => Promise<TerminalOpenResult>;
    read?: (req: TerminalReadRequest) => Promise<{
        readonly ok: true;
        readonly machineId: string;
        readonly sessionId: string;
        readonly output: string;
        readonly nextSeq: number;
        readonly truncated: boolean;
        readonly closed: boolean;
    }>;
}) {
    const calls = {
        open: [] as TerminalOpenRequest[],
        read: [] as TerminalReadRequest[],
        input: [] as TerminalSessionAuth[],
        resize: [] as TerminalSessionAuth[],
        close: [] as TerminalSessionAuth[],
    };
    const activePins = new Map<string, string>();

    const verify = (req: TerminalSessionAuth): void => {
        req.assertAuthorized();

        const expected = activePins.get(`${req.sessionId}:${req.capability}`);

        if (expected === undefined) {
            throw new HttpError(404, "Session not found.");
        }

        if (expected !== req.pinKey) {
            throw new HttpError(409, "Pin mismatch.");
        }
    };

    const runner: RemoteTerminalRunner = {
        open: async (req) => {
            calls.open.push(req);

            if (overrides?.open !== undefined) {
                return await overrides.open(req);
            }

            req.assertAuthorized();
            activePins.set("sess-1:cap-1", req.pinKey);

            return {
                ok: true,
                machineId: req.machineId,
                sessionId: "sess-1",
                capability: "cap-1",
                cwd: req.cwd,
                cols: req.cols,
                rows: req.rows,
                output: "hi",
                nextSeq: 1,
                truncated: false,
                closed: false,
                limits: LIMITS,
            };
        },
        read: async (req) => {
            calls.read.push(req);

            if (overrides?.read !== undefined) {
                return await overrides.read(req);
            }

            verify(req);

            return {
                ok: true,
                machineId: req.machineId,
                sessionId: req.sessionId,
                output: "out",
                nextSeq: req.afterSeq + 1,
                truncated: false,
                closed: false,
            };
        },
        writeInput: async (req) => {
            calls.input.push(req);
            verify(req);

            return {
                ok: true,
                machineId: req.machineId,
                sessionId: req.sessionId,
                acceptedBytes: Buffer.byteLength(req.data, "utf8"),
            };
        },
        resize: async (req) => {
            calls.resize.push(req);
            verify(req);

            return {
                ok: true,
                machineId: req.machineId,
                sessionId: req.sessionId,
                cols: req.cols,
                rows: req.rows,
            };
        },
        close: async (req) => {
            calls.close.push(req);
            verify(req);
            activePins.delete(`${req.sessionId}:${req.capability}`);

            return { ok: true, machineId: req.machineId, sessionId: req.sessionId, closed: true };
        },
        hasActiveMachine: () => activePins.size > 0,
        terminateMachine: () => activePins.clear(),
        terminateActive: () => activePins.clear(),
        terminateAll: () => activePins.clear(),
        activeCount: () => activePins.size,
    };

    return { runner, calls, activePins };
}

function createDirectHarness(opts?: {
    sshState?: "ok" | "unsupported" | "missing";
    sshAdvice?: string;
    machine?: null;
    unavailable?: string;
    busy?: boolean;
    trustToken?: string | undefined;
    stamp?: string | undefined;
    isLiveOwner?: boolean;
    runnerOverrides?: Parameters<typeof createMockRunner>[0];
}) {
    const routes = new Map<string, { handle: WebHandler; access?: string }>();
    const sentEvents: { event: string; data?: unknown }[] = [];
    const web = {
        route(m: string, p: string, handle: WebHandler, o?: { access?: string }) {
            routes.set(`${m} ${p}`, { handle, access: o?.access });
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
        opts !== undefined && "trustToken" in opts ? opts.trustToken : "trust-v1";
    let stamp: string | undefined = opts !== undefined && "stamp" in opts ? opts.stamp : "stamp-v1";
    const ownerListeners = new Set<() => void>();
    const invalidListeners = new Set<(id?: string) => void>();
    const machine =
        opts?.machine === null
            ? undefined
            : {
                  id: "devbox",
                  name: "Dev",
                  mode: "managed" as const,
                  host: "127.0.0.1",
                  enabled: true,
                  addedAt: 1,
                  platform: { platform: "linux" as const, arch: "x64" as const, home: "/home/dev" },
              };
    const { runner, calls } = createMockRunner(opts?.runnerOverrides);
    const runtime = {
        sshVersion: async () => ({
            state: opts?.sshState ?? "ok",
            version: opts?.sshState === "missing" ? null : "OpenSSH_9.6p1",
            advice: opts?.sshAdvice ?? null,
        }),
        ownerAuthGeneration: () => ownerAuthGen,
        isLiveUnscopedOwner: (u: { role: string; sessions?: unknown }) =>
            opts?.isLiveOwner ?? (u.role === "owner" && u.sessions === undefined),
        onOwnerAuthChanged: (fn: () => void) => {
            ownerListeners.add(fn);

            return () => ownerListeners.delete(fn);
        },
        onMcpInvalidate: (fn: (id?: string) => void) => {
            invalidListeners.add(fn);

            return () => invalidListeners.delete(fn);
        },
        registry: { get: async (id: string) => (machine?.id === id ? machine : undefined) },
        provider: { unavailable: () => opts?.unavailable },
        testTrustToken: (id: string) => (machine?.id === id ? trustToken : undefined),
        hasBusySession: () => opts?.busy ?? false,
        cleanText: (t: string) => t.replaceAll("\x1b", ""),
    } as unknown as RemoteMachinesRuntime;

    const dispose = registerTerminalRoutes(web, runtime, runner, { machineStamp: () => stamp });

    for (const action of ["open", "read", "input", "resize", "close"] as const) {
        assert.equal(routes.get(`POST machines/:id/terminal/${action}`)?.access, "owner");
    }

    const invoke = (
        action: Action,
        req?: { id?: string; body?: unknown; user?: unknown; signal?: AbortSignal },
    ) =>
        Promise.resolve(
            routes.get(`POST machines/:id/terminal/${action}`)!.handle({
                method: "POST",
                params: { id: req?.id ?? "devbox" },
                query: new URLSearchParams(),
                body: req?.body,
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
        calls,
        sentEvents,
        rotateOwnerAuth: () => {
            ownerAuthGen += 1;

            for (const fn of [...ownerListeners]) {
                fn();
            }
        },
        invalidateMachine: (id?: string) => {
            for (const fn of [...invalidListeners]) {
                fn(id);
            }
        },
        setTrustToken: (next: string | undefined) => {
            trustToken = next;
        },
        setStamp: (next: string | undefined) => {
            stamp = next;
        },
    };
}

before(() => {
    const keyDir = join(root, "term-host-key");
    const keyFile = join(keyDir, "id_ed25519");

    mkdirSync(keyDir, { recursive: true });

    const res = spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyFile, "-q"], {
        encoding: "utf8",
    });

    if (res.status === 0 && existsSync(`${keyFile}.pub`)) {
        const parts = readFileSync(`${keyFile}.pub`, "utf8").trim().split(/\s+/);

        dummyPubKeyLine = `${parts[0]!} ${parts[1]!}`;
    } else {
        dummyPubKeyLine = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForTerminalRouteTest";
    }
});

after(() => {
    cleanUp();
});

test("unit: strict body allowlisting on all 5 routes", { timeout: 30_000 }, () => {
    assert.deepEqual(validateTerminalOpenBody({ confirmed: true }), { cols: 80, rows: 24 });
    assert.deepEqual(validateTerminalOpenBody({ confirmed: true, cols: 20, rows: 5 }), {
        cols: 20,
        rows: 5,
    });
    assert.deepEqual(validateTerminalOpenBody({ confirmed: true, cols: 200, rows: 60 }), {
        cols: 200,
        rows: 60,
    });

    for (const bad of [
        null,
        [],
        {},
        { confirmed: false },
        { confirmed: "true" },
        { confirmed: true, cols: 19 },
        { confirmed: true, cols: 201 },
        { confirmed: true, rows: 4 },
        { confirmed: true, rows: 61 },
        JSON.parse('{"confirmed":true,"__proto__":{"a":1}}'),
    ]) {
        assertBad(() => validateTerminalOpenBody(bad), 400, "open bad");
    }

    for (const k of [
        "argv",
        "program",
        "command",
        "shell",
        "env",
        "inheritEnv",
        "cwd",
        "host",
        "port",
        "user",
        "args",
    ]) {
        assertBad(() => validateTerminalOpenBody({ confirmed: true, [k]: "x" }), 400, `open ${k}`);
    }

    assert.deepEqual(validateTerminalReadBody({ sessionId: "s1", capability: "c1" }), {
        sessionId: "s1",
        capability: "c1",
        afterSeq: 0,
        waitMs: 0,
    });

    for (const bad of [
        { sessionId: "", capability: "c1" },
        { sessionId: "s".repeat(129), capability: "c1" },
        { sessionId: "s1", capability: "c".repeat(257) },
        { sessionId: "s1", capability: "c1", afterSeq: -1 },
        { sessionId: "s1", capability: "c1", waitMs: 5001 },
        { sessionId: "s1", capability: "c1", extra: 1 },
    ]) {
        assertBad(() => validateTerminalReadBody(bad), 400, "read bad");
    }

    assert.equal(
        validateTerminalInputBody({ sessionId: "s1", capability: "c1", data: " " }).data,
        " ",
    );
    assert.equal(
        validateTerminalInputBody({ sessionId: "s1", capability: "c1", data: "a".repeat(4096) })
            .data.length,
        4096,
    );
    assertBad(
        () => validateTerminalInputBody({ sessionId: "s1", capability: "c1", data: "" }),
        400,
        "input empty",
    );
    assertBad(
        () =>
            validateTerminalInputBody({
                sessionId: "s1",
                capability: "c1",
                data: "a".repeat(4097),
            }),
        413,
        "input > 4096 ascii",
    );
    assertBad(
        () =>
            validateTerminalInputBody({
                sessionId: "s1",
                capability: "c1",
                data: "é".repeat(2049),
            }),
        413,
        "input > 4096 utf8",
    );
    assertBad(
        () => validateTerminalInputBody({ sessionId: "s1", capability: "c1", data: "x", cwd: "/" }),
        400,
        "input extra",
    );

    assert.deepEqual(
        validateTerminalResizeBody({ sessionId: "s1", capability: "c1", cols: 100, rows: 30 }),
        { sessionId: "s1", capability: "c1", cols: 100, rows: 30 },
    );
    assertBad(
        () => validateTerminalResizeBody({ sessionId: "s1", capability: "c1", cols: 19, rows: 24 }),
        400,
        "resize cols",
    );
    assertBad(
        () =>
            validateTerminalResizeBody({
                sessionId: "s1",
                capability: "c1",
                cols: 80,
                rows: 24,
                x: 1,
            }),
        400,
        "resize extra",
    );
    assert.deepEqual(validateTerminalCloseBody({ sessionId: "s1", capability: "c1" }), {
        sessionId: "s1",
        capability: "c1",
    });
    assertBad(
        () => validateTerminalCloseBody({ sessionId: "s1", capability: "c1", force: true }),
        400,
        "close extra",
    );
});

test(
    "unit: authority, SSH/machine admission, M5 busy check, and host-key errors",
    { timeout: 30_000 },
    async () => {
        assert.equal(mayUse({ role: "owner" }, "owner"), true);
        assert.equal(mayUse({ role: "guest" }, "owner"), false);
        assert.equal(mayUse({ role: "viewer" }, "owner"), false);
        assert.equal(mayUse({ role: "owner", sessions: ["1"] }, "owner"), false);

        const bodies: Record<Action, unknown> = {
            open: { confirmed: true },
            read: { sessionId: "s1", capability: "c1" },
            input: { sessionId: "s1", capability: "c1", data: "x" },
            resize: { sessionId: "s1", capability: "c1", cols: 80, rows: 24 },
            close: { sessionId: "s1", capability: "c1" },
        };

        const hAuth = createDirectHarness();

        try {
            for (const user of [
                { id: "o", role: "owner", sessions: [1] },
                { id: "g", role: "guest" },
                { id: "v", role: "viewer" },
            ]) {
                for (const a of ["open", "read", "input", "resize", "close"] as const) {
                    await assert.rejects(
                        () => hAuth.invoke(a, { user, body: bodies[a] }),
                        (e) => statusOf(e) === 403,
                    );
                }
            }
        } finally {
            hAuth.dispose();
        }

        const cases: readonly {
            opts: Parameters<typeof createDirectHarness>[0];
            status: number;
            id?: string;
            event?: string;
        }[] = [
            { opts: { isLiveOwner: false }, status: 401 },
            { opts: { sshState: "unsupported", sshAdvice: "old" }, status: 400 },
            { opts: { sshState: "missing" }, status: 400 },
            { opts: { machine: null }, status: 404, id: "ghost" },
            { opts: { unavailable: "disabled" }, status: 409 },
            { opts: { trustToken: undefined }, status: 409 },
            { opts: { stamp: undefined }, status: 409 },
            { opts: { busy: true }, status: 409 },
            {
                opts: {
                    runnerOverrides: {
                        open: async () => {
                            throw new HostKeyChangedError("devbox");
                        },
                    },
                },
                status: 409,
                event: "changed",
            },
            {
                opts: {
                    runnerOverrides: {
                        open: async () => {
                            throw new HostKeyUnknownError("devbox");
                        },
                    },
                },
                status: 409,
            },
        ];

        for (const c of cases) {
            const h = createDirectHarness(c.opts);

            try {
                await assert.rejects(
                    () =>
                        h.invoke("open", {
                            ...(c.id ? { id: c.id } : {}),
                            body: { confirmed: true },
                        }),
                    (e) => statusOf(e) === c.status,
                );

                if (c.opts?.busy === true) {
                    assert.equal(h.calls.open.length, 0);
                }

                assert.deepEqual(
                    h.sentEvents,
                    c.event === undefined ? [] : [{ event: c.event, data: undefined }],
                );
            } finally {
                h.dispose();
            }
        }
    },
);

test(
    "unit: pinKey binding and mid-flight revocation across open/read/input/resize/close",
    { timeout: 30_000 },
    async () => {
        const h = createDirectHarness();

        try {
            const expectedPin = makeTerminalPinKey("owner-1", 1, "trust-v1", "stamp-v1");
            const opened = (await h.invoke("open", {
                body: { confirmed: true, cols: 100, rows: 30 },
            })) as TerminalOpenResult;

            assert.equal(opened.ok, true);
            assert.equal(h.calls.open[0]!.pinKey, expectedPin);

            const creds = { sessionId: opened.sessionId, capability: opened.capability };

            await h.invoke("read", { body: { ...creds, afterSeq: 1, waitMs: 25 } });
            await h.invoke("input", { body: { ...creds, data: "pwd\r" } });
            await h.invoke("resize", { body: { ...creds, cols: 120, rows: 40 } });
            assert.equal(h.calls.read[0]!.pinKey, expectedPin);
            assert.equal(h.calls.input[0]!.pinKey, expectedPin);
            assert.equal(h.calls.resize[0]!.pinKey, expectedPin);

            // Trust/stamp drift blocks subsequent calls
            h.setTrustToken("trust-v2");
            await assert.rejects(
                () => h.invoke("read", { body: creds }),
                (e: unknown) => statusOf(e) === 409,
            );
            h.setTrustToken("trust-v1");
            h.setStamp("stamp-v2");
            await assert.rejects(
                () => h.invoke("input", { body: { ...creds, data: "x" } }),
                (e: unknown) => statusOf(e) === 409,
            );
            h.setStamp("stamp-v1");

            const closed = (await h.invoke("close", { body: creds })) as TerminalCloseResult;

            assert.equal(closed.closed, true);
            assert.equal(h.calls.close[0]!.pinKey, expectedPin);
        } finally {
            h.dispose();
        }

        // Mid-flight revocation on open & long-poll read
        for (const action of ["open", "read"] as const) {
            for (const kind of [
                "owner-auth",
                "invalidate",
                "trust-drift",
                "stamp-drift",
                "disconnect",
            ] as const) {
                const started = deferred();
                const release = deferred();
                let aborted = false;

                const waitAndReturn = async <T>(signal: AbortSignal | undefined, value: T) => {
                    signal?.addEventListener("abort", () => {
                        aborted = true;
                    });
                    started.resolve();
                    await release.promise;

                    if (kind === "disconnect") {
                        throw abortErr();
                    }

                    return value;
                };

                const mh = createDirectHarness({
                    runnerOverrides: {
                        open: (req) =>
                            waitAndReturn(req.signal, {
                                ok: true as const,
                                machineId: req.machineId,
                                sessionId: "s",
                                capability: "NO_LEAK",
                                cwd: req.cwd,
                                cols: req.cols,
                                rows: req.rows,
                                output: "NO_LEAK",
                                nextSeq: 1,
                                truncated: false,
                                closed: false,
                                limits: LIMITS,
                            }),
                        read: (req) =>
                            waitAndReturn(req.signal, {
                                ok: true as const,
                                machineId: req.machineId,
                                sessionId: req.sessionId,
                                output: "NO_LEAK",
                                nextSeq: 2,
                                truncated: false,
                                closed: false,
                            }),
                    },
                });
                const reqAbort = new AbortController();

                try {
                    const pending = mh.invoke(action, {
                        body:
                            action === "open"
                                ? { confirmed: true }
                                : { sessionId: "s", capability: "c", waitMs: 2000 },
                        signal: reqAbort.signal,
                    });

                    await started.promise;

                    if (kind === "owner-auth") {
                        mh.rotateOwnerAuth();
                        assert.equal(aborted, true);
                    } else if (kind === "invalidate") {
                        mh.invalidateMachine("other");
                        assert.equal(aborted, false);
                        mh.invalidateMachine("devbox");
                        assert.equal(aborted, true);
                    } else if (kind === "trust-drift") {
                        mh.setTrustToken("trust-v2");
                    } else if (kind === "stamp-drift") {
                        mh.setStamp("stamp-v2");
                    } else {
                        reqAbort.abort(abortErr());
                        assert.equal(aborted, true);
                    }

                    release.resolve();
                    await assert.rejects(
                        () => pending,
                        (e: unknown) =>
                            kind === "owner-auth"
                                ? statusOf(e) === 401
                                : kind === "disconnect"
                                  ? (e as Error).name === "AbortError"
                                  : statusOf(e) === 409,
                    );
                } finally {
                    release.resolve();
                    mh.dispose();
                }
            }
        }
    },
);

test(
    "integration: real HTTP owner-only admission, revocation, and zero audit/machineLog leakage",
    { timeout: 30_000 },
    async () => {
        const dir = join(root, "term-http-seam");
        const app = await openApp(scriptedModel(), dir);
        const seamKey = "__termRouteSeam";
        const scope = globalThis as Record<string, unknown>;
        const secretIn = "SECRET_TERM_IN_991";
        const secretOut = "SECRET_TERM_OUT_992";
        const secretCap = "SECRET_TERM_CAP_993";
        const { runner, activePins } = createMockRunner({
            open: async (req) => {
                req.assertAuthorized();
                activePins.set(`sess-http:${secretCap}`, req.pinKey);

                return {
                    ok: true,
                    machineId: req.machineId,
                    sessionId: "sess-http",
                    capability: secretCap,
                    cwd: req.cwd,
                    cols: req.cols,
                    rows: req.rows,
                    output: secretOut,
                    nextSeq: 1,
                    truncated: false,
                    closed: false,
                    limits: LIMITS,
                };
            },
        });
        let runtime!: RemoteMachinesRuntime;

        scope[seamKey] = {
            ssh: createFakeSsh("http-ok", "OpenSSH_9.6p1, OpenSSL 3.0"),
            runner,
            setRuntime: (rt: RemoteMachinesRuntime) => {
                runtime = rt;
            },
        };

        const runtimeUrl = pathToFileURL(
            join(process.cwd(), "src/server/extensions/remote-machines/runtime.ts"),
        ).href;
        const routeUrl = pathToFileURL(
            join(process.cwd(), "src/server/extensions/remote-machines/terminal-route.ts"),
        ).href;
        const dropInDir = join(dir, "extensions");

        mkdirSync(dropInDir, { recursive: true });
        writeFileSync(
            join(dropInDir, "term-seam.ts"),
            `/** Seam loader for terminal route tests. */
import { createRemoteMachinesRuntime } from ${JSON.stringify(runtimeUrl)};
import { registerTerminalRoutes } from ${JSON.stringify(routeUrl)};
export const pocketApi = 2;
export default function (host, web) {
    const cfg = globalThis[${JSON.stringify(seamKey)}];
    const rt = createRemoteMachinesRuntime(host, { ssh: cfg.ssh, client: false });
    cfg.setRuntime(rt);
    const dispose = registerTerminalRoutes(web, rt, cfg.runner);
    web.onDispose(() => { dispose(); rt.close(false); });
}
`,
        );

        await app.setExtensionEnabled(owner(app), "term-seam.ts", true);

        const sessionId = await newSession(app);
        const guest = app.config.addUser("Guest", "guest");
        const viewer = app.config.addUser("Viewer", "viewer");
        const scoped = app.config.addUser("Scoped", "guest", [String(sessionId)]);
        const server: Server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const remoteDir = join(dir, "x.pocket-remote");

        const call = async (
            path: string,
            body: unknown,
            o?: { token?: string | null; header?: boolean },
        ) => {
            const headers: Record<string, string> = { "content-type": "application/json" };

            if (o?.token !== null) {
                headers.authorization = `Bearer ${o?.token ?? app.config.ownerToken}`;
            }

            if (o?.header !== false) {
                headers["x-pocket"] = "1";
            }

            const res = await fetch(`${base}/api/x/term-seam/${path}`, {
                method: "POST",
                headers,
                body: JSON.stringify(body),
            });

            return {
                status: res.status,
                data: JSON.parse(await res.text()) as Record<string, unknown>,
            };
        };

        try {
            await runtime.registry.add({
                id: "box",
                name: "Box",
                mode: "managed",
                host: "127.0.0.1",
            });
            mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
            writeFileSync(
                join(remoteDir, "known_hosts"),
                `${hostKeyAlias("box")} ${dummyPubKeyLine}\n`,
                { mode: 0o600 },
            );
            chmodSync(join(remoteDir, "known_hosts"), 0o600);
            runtime.invalidateKnownHosts();
            runtime.sync();

            for (const token of [guest.token, viewer.token, scoped.token]) {
                assert.equal(
                    (await call("machines/box/terminal/open", { confirmed: true }, { token }))
                        .status,
                    404,
                );
            }

            assert.equal(
                (await call("machines/box/terminal/open", { confirmed: true }, { token: null }))
                    .status,
                401,
            );
            assert.equal(
                (await call("machines/box/terminal/open", { confirmed: true }, { header: false }))
                    .status,
                403,
            );

            const auditFile = join(remoteDir, "audit.jsonl");
            const auditBefore = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : null;
            const logBefore = runtime.machineLog("box");
            const creds = { sessionId: "sess-http", capability: secretCap };

            assert.equal(
                (await call("machines/box/terminal/open", { confirmed: true })).status,
                200,
            );
            assert.equal((await call("machines/box/terminal/read", creds)).status, 200);
            assert.equal(
                (await call("machines/box/terminal/input", { ...creds, data: secretIn })).status,
                200,
            );
            assert.equal(
                (await call("machines/box/terminal/resize", { ...creds, cols: 90, rows: 30 }))
                    .status,
                200,
            );
            assert.equal((await call("machines/box/terminal/close", creds)).status, 200);

            const auditAfter = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : null;
            const logAfter = runtime.machineLog("box");

            assert.equal(auditAfter, auditBefore);
            assert.deepEqual(logAfter, logBefore);

            for (const secret of [secretIn, secretOut, secretCap, "sess-http"]) {
                assert.equal(auditAfter?.includes(secret) ?? false, false);
                assert.equal(logAfter.join("\n").includes(secret), false);
            }

            // Token rotation & trust revocation
            assert.equal(
                (await call("machines/box/terminal/open", { confirmed: true })).status,
                200,
            );

            const oldToken = app.config.ownerToken;

            app.config.rotateOwnerToken();
            assert.equal(
                (await call("machines/box/terminal/read", creds, { token: oldToken })).status,
                401,
            );
            assert.equal((await call("machines/box/terminal/read", creds)).status, 409);

            rmSync(join(remoteDir, "known_hosts"), { force: true });
            runtime.invalidateKnownHosts();
            runtime.sync();
            await until(() => runtime.testTrustToken("box") === undefined, "trust cleared", 3_000);
            assert.equal(
                (await call("machines/box/terminal/open", { confirmed: true })).status,
                409,
            );
        } finally {
            server.closeAllConnections();
            server.close();
            await app.close();
            delete scope[seamKey];
        }
    },
);

test(
    "integration: zero agent terminal tool, M5 conservative writer exclusion, and stale session cleanup",
    { timeout: 30_000 },
    async () => {
        const dir = join(root, "term-m5-exclusion");
        const remoteDir = join(dir, "x.pocket-remote");
        let closedCount = 0;
        let ownerAuthListener: (() => void) | undefined;
        let runStartedListener:
            ((data: { conversationId: number; session: number }) => void) | undefined;
        let runEndedListener:
            ((data: { conversationId: number; session: number }) => void) | undefined;
        const routes = new Map<string, WebHandler>();
        const disposers: (() => unknown)[] = [];
        let registeredProvider:
            | {
                  workspaceWriteCapabilities?: (cwd: string) => unknown;
                  workspaceGeneration?: (cwd: string) => string | undefined;
              }
            | undefined;

        const host = {
            dataDir: dir,
            closing: () => false,
            notice: () => {},
            roleOf: (id: string) => (id === "owner-1" ? "owner" : undefined),
            cwdOf: (cid: number) => (cid === 7 ? "ssh://box/work" : "/tmp"),
            registerWorkspaceProvider: (_scheme: string, provider: typeof registeredProvider) => {
                registeredProvider = provider;

                return () => {};
            },
            onOwnerAuthChanged: (fn: () => void) => {
                ownerAuthListener = fn;

                return () => {
                    ownerAuthListener = undefined;
                };
            },
            on: (event: string, fn: (data: never) => unknown) => {
                if (event === "run.started") {
                    runStartedListener = fn as typeof runStartedListener;
                } else if (event === "run.ended") {
                    runEndedListener = fn as typeof runEndedListener;
                }

                return () => {};
            },
        };
        const web = {
            api: 2,
            module: "remote-machines",
            route(method: string, path: string, handle: WebHandler) {
                routes.set(`${method} ${path}`, handle);
            },
            client() {},
            send() {},
            error(status: number, message: string) {
                return new HttpError(status, message);
            },
            onDispose(fn: () => unknown) {
                disposers.push(fn);
            },
        };

        const ext = createRemoteMachines(
            host as unknown as Parameters<typeof createRemoteMachines>[0],
            web as unknown as ExtensionWeb,
            {
                ssh: createFakeSsh("m5-ok", "OpenSSH_9.6p1, OpenSSL 3.0"),
                client: false,
                connectionDeps: {
                    openTerminal: async () => {
                        const exit = deferred();

                        return {
                            pid: 4242,
                            exited: exit.promise.then(() => 0),
                            write() {},
                            resize() {},
                            close() {
                                closedCount += 1;
                                exit.resolve();
                            },
                        };
                    },
                },
            },
        );

        try {
            const toolNames = (ext?.tools ?? []).map((t) => t.name);

            assert.deepEqual(toolNames, ["remote_mcp"]);
            assert.equal(
                toolNames.some((n) => /term|pty|shell/i.test(n)),
                false,
            );

            const callRoute = async (
                method: string,
                path: string,
                params: Record<string, string>,
                body: Record<string, unknown>,
            ): Promise<unknown> => {
                const handler = routes.get(`${method} ${path}`);

                assert.ok(handler !== undefined, `missing route ${method} ${path}`);

                return await handler({
                    method: method as "POST",
                    params,
                    query: new URLSearchParams(),
                    body,
                    user: { id: "owner-1", name: "Owner", role: "owner" },
                    signal: new AbortController().signal,
                    sessions: () => [],
                    snapshot: async () => undefined,
                    context: {} as never,
                    commit: async <T>(fn: (tx: never) => T | Promise<T>) => fn({} as never),
                    createSession: async () => ({ id: 1 }),
                } as unknown as Parameters<WebHandler>[0]);
            };

            const rt = createRemoteMachinesRuntime(
                { dataDir: dir },
                { ssh: createFakeSsh("m5-seed", "OpenSSH_9.6p1, OpenSSL 3.0") },
            );

            try {
                await rt.registry.add({
                    id: "box",
                    name: "Box",
                    mode: "managed",
                    host: "127.0.0.1",
                });
                await rt.registry.setPlatform("box", {
                    platform: "linux",
                    arch: "x64",
                    home: "/home/dev",
                });
                mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
                writeFileSync(
                    join(remoteDir, "known_hosts"),
                    `${hostKeyAlias("box")} ${dummyPubKeyLine}\n`,
                    { mode: 0o600 },
                );
                chmodSync(join(remoteDir, "known_hosts"), 0o600);
            } finally {
                rt.close(false);
            }

            assert.ok(registeredProvider !== undefined);

            const capsBefore = registeredProvider.workspaceWriteCapabilities?.("ssh://box/work");
            const genBefore = registeredProvider.workspaceGeneration?.("ssh://box/work");

            assert.deepEqual(capsBefore, {
                revertChange: true,
                switchLocalBranch: true,
                uploadFile: true,
            });
            assert.ok(typeof genBefore === "string");

            // Busy session blocks opening a terminal (M5 busy check).
            runStartedListener?.({ conversationId: 7, session: 7 });
            await assert.rejects(
                () =>
                    callRoute(
                        "POST",
                        "machines/:id/terminal/open",
                        { id: "box" },
                        { confirmed: true },
                    ),
                (e: unknown) => statusOf(e) === 409,
            );
            runEndedListener?.({ conversationId: 7, session: 7 });

            // Opening a human terminal conservatively withholds M5 writes and bumps generation.
            const opened = (await callRoute(
                "POST",
                "machines/:id/terminal/open",
                { id: "box" },
                { confirmed: true },
            )) as TerminalOpenResult;

            assert.equal(opened.ok, true);
            assert.equal(
                registeredProvider.workspaceWriteCapabilities?.("ssh://box/work"),
                undefined,
            );
            const genWhileOpen = registeredProvider.workspaceGeneration?.("ssh://box/work");

            assert.notEqual(genWhileOpen, genBefore);

            // Owner auth rotation kills the active PTY and restores M5 write capability.
            ownerAuthListener?.();
            assert.equal(closedCount, 1);
            assert.deepEqual(registeredProvider.workspaceWriteCapabilities?.("ssh://box/work"), {
                revertChange: true,
                switchLocalBranch: true,
                uploadFile: true,
            });
            assert.notEqual(
                registeredProvider.workspaceGeneration?.("ssh://box/work"),
                genWhileOpen,
            );

            // Stale capability from before rotation is refused.
            await assert.rejects(
                () =>
                    callRoute(
                        "POST",
                        "machines/:id/terminal/read",
                        { id: "box" },
                        { sessionId: opened.sessionId, capability: opened.capability },
                    ),
                (e: unknown) => statusOf(e) === 404 || statusOf(e) === 409,
            );

            // Re-open works after transient owner auth change (terminateActive did not close manager).
            const reopened = (await callRoute(
                "POST",
                "machines/:id/terminal/open",
                { id: "box" },
                { confirmed: true },
            )) as TerminalOpenResult;

            assert.equal(reopened.ok, true);
            assert.equal(
                registeredProvider.workspaceWriteCapabilities?.("ssh://box/work"),
                undefined,
            );

            // Disabling the machine immediately cleans up the active PTY.
            await callRoute("POST", "machines/:id/enabled", { id: "box" }, { on: false });
            assert.equal(closedCount, 2);
        } finally {
            for (const dispose of disposers) {
                dispose();
            }
        }
    },
);
