// Shared pure factories and test utilities for non-UI Peer backend tests.
// Side-effect-free on import: registers no tests, mutates no env vars, holds no module-level state.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
    createServer as createHttpServer,
    request as httpRequest,
    type Server as HttpServer,
} from "node:http";
import type { Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, SubmissionId } from "@earendil-works/pi-durable";
import type { OpenOptions, PocketApp } from "../src/server/app.ts";
import type { User } from "../src/server/config.ts";
import { isUserEntryKind } from "../src/server/entry-format.ts";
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
import type { PeerIngressLimits } from "../src/server/http/peer-routes.ts";
import {
    ceilingFromPreset,
    createNodePeerTransport,
    createPairRequest,
    encodePeerReportAck,
    formatPeerOperationKey,
    generateEphemeralPeerIdentity,
    parsePairingString,
    parsePeerReportPayload,
    parseUntrustedDescriptor,
    PEER_REQUEST_HEADER,
    PEER_STORAGE_DIR,
    PeerMutationDelivery,
    type PeerLifecycleEvent,
    type PeerMutationCaller,
    type PeerMutationDeliveryOptions,
    type OutgoingLinkView,
    type PeerCeiling,
    type PeerIdentity,
    type PeerPreset,
    PeerProtocolError,
    PeerReportSender,
    PeerService,
    type PeerServiceTimer,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
    pinPeerDescriptor,
    type PresetCeilingOverrides,
    type StoredIncomingLink,
} from "../src/server/peers/index.ts";
import { PEER_REPORTS_CONFIG_FILE } from "../src/server/peers/limits.ts";
import type {
    PeerReportAckDisposition,
    PeerReportStatusPayload,
    PeerReportWirePayload,
} from "../src/server/peers/reports-codec.ts";
import type {
    PeerReportDeliveryEvent,
    PeerReportSourceAdapter,
    PeerReportSourceEvent,
} from "../src/server/peers/reports-sender.ts";

// ---------------------------------------------------------------------------
// Internal pure helpers (no import of ./helpers.ts at module load time)
// ---------------------------------------------------------------------------

function extractLastText(ctx: { messages: readonly { role: string; content: unknown }[] }): {
    role: string;
    text: string;
} {
    const last = ctx.messages.findLast((message) => message.role !== "system")!;
    const content =
        typeof last.content === "string"
            ? [{ type: "text", text: last.content }]
            : (last.content as { type: string; text?: string }[]);
    const raw = content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("");
    const unwrapped =
        last.role === "user"
            ? (/<helper-task>\n([\s\S]*?)\n<\/helper-task>\s*$/.exec(raw)?.[1] ?? raw)
            : raw;

    return {
        role: last.role,
        text: unwrapped.replace(/^(\[from: [^\]\n]{1,60}\] )?\[ref: m\d+\] /, "$1"),
    };
}

const defaultEchoRoute: FauxResponseStep = (ctx) =>
    fauxAssistantMessage([fauxText(`echo: ${extractLastText(ctx as never).text}`)]);

function createScriptedModel(route: FauxResponseStep = defaultEchoRoute) {
    const faux = fauxProvider({
        tokensPerSecond: 2000,
        models: [
            { id: "faux-1" },
            { id: "faux-2" },
            { id: "faux-vision", input: ["text", "image"] },
            { id: "faux-native" },
        ],
    });

    Object.assign(faux.getModel("faux-native")!, {
        compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    });
    faux.setResponses(Array.from({ length: 1000 }, () => route));

    return faux;
}

export type ScriptedModel = ReturnType<typeof createScriptedModel>;

async function pollUntil(
    check: () => Promise<boolean> | boolean,
    what: string,
    timeoutMs = 10_000,
): Promise<void> {
    const started = Date.now();

    while (!(await check())) {
        if (Date.now() - started > timeoutMs) {
            throw new Error(`Timed out waiting for ${what}`);
        }

        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

// ---------------------------------------------------------------------------
// Temp directories
// ---------------------------------------------------------------------------

/** Create a unique temp directory under `baseDir` (default `os.tmpdir()`) and optionally record it in `tracker`. */
export function makeTempDir(
    prefix: string,
    tracker?: string[],
    baseDir: string = tmpdir(),
): string {
    const dir = mkdtempSync(join(baseDir, prefix));

    tracker?.push(dir);

    return dir;
}

// ---------------------------------------------------------------------------
// Clocks, Latches & Deferreds
// ---------------------------------------------------------------------------

export interface FakeClock {
    now(): number;
    advance(ms: number): void;
    set(ms: number): void;
}

/** Deterministic monotonic/settable fake clock. */
export function fakeClock(startMs = 1_700_000_000_000): FakeClock {
    let current = startMs;

    return {
        now: () => current,
        advance(ms: number) {
            current += ms;
        },
        set(ms: number) {
            current = ms;
        },
    };
}

export interface FakeClockWithTimers {
    now(): number;
    advance(ms: number): void;
    readonly timers: PeerServiceTimer;
    readonly serviceTimers: PeerServiceTimer;
    readonly senderTimers: PeerServiceTimer;
    pendingTimerCount(): number;
    pendingSenderTimerCount(): number;
}

/** Deterministic fake clock with an ordered virtual timer queue supporting default, service, and sender timer namespaces. */
export function createFakeClockWithTimers(
    initialMs = Date.UTC(2026, 7, 1, 12, 0, 0),
): FakeClockWithTimers {
    let current = initialMs;
    let nextId = 1;
    const scheduled = new Map<
        number,
        {
            readonly owner: "default" | "service" | "sender";
            readonly dueAt: number;
            readonly fn: () => void;
        }
    >();

    const fireDue = (): void => {
        for (;;) {
            let earliestId: number | undefined;
            let earliestDue = Number.POSITIVE_INFINITY;

            for (const [id, entry] of scheduled) {
                if (entry.dueAt <= current && entry.dueAt < earliestDue) {
                    earliestDue = entry.dueAt;
                    earliestId = id;
                }
            }

            if (earliestId === undefined) {
                break;
            }

            const entry = scheduled.get(earliestId)!;

            scheduled.delete(earliestId);
            entry.fn();
        }
    };

    const makeTimers = (owner: "default" | "service" | "sender"): PeerServiceTimer => ({
        setTimeout(fn: () => void, ms: number) {
            const id = nextId++;

            scheduled.set(id, { owner, dueAt: current + Math.max(0, ms), fn });

            return id;
        },
        clearTimeout(handle: unknown) {
            if (typeof handle === "number") {
                scheduled.delete(handle);
            }
        },
    });

    return {
        now: () => current,
        advance(ms: number) {
            assert.ok(ms >= 0, "fake clock advance must be non-negative");

            const target = current + ms;

            for (;;) {
                let nextDue = Number.POSITIVE_INFINITY;

                for (const entry of scheduled.values()) {
                    if (entry.dueAt < nextDue) {
                        nextDue = entry.dueAt;
                    }
                }

                if (nextDue <= target) {
                    current = Math.max(current, nextDue);
                    fireDue();
                } else {
                    current = target;
                    break;
                }
            }
        },
        timers: makeTimers("default"),
        serviceTimers: makeTimers("service"),
        senderTimers: makeTimers("sender"),
        pendingTimerCount: () => scheduled.size,
        pendingSenderTimerCount() {
            let count = 0;

            for (const entry of scheduled.values()) {
                if (entry.owner === "sender") {
                    count += 1;
                }
            }

            return count;
        },
    };
}

export interface Latch {
    readonly promise: Promise<void>;
    release(): void;
    readonly released: boolean;
}

/** Single-shot idempotent promise latch. */
export function createLatch(): Latch {
    let released = false;
    let resolveFn: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
        resolveFn = resolve;
    });

    return {
        promise,
        release() {
            if (!released) {
                released = true;
                resolveFn?.();
            }
        },
        get released() {
            return released;
        },
    };
}

/** Wait for `latch` to release or `signal` to abort, resolving to `"released"` or `"aborted"`. */
export function waitLatchOrAbort(
    latch: Latch,
    signal?: AbortSignal,
): Promise<"released" | "aborted"> {
    if (latch.released) {
        return Promise.resolve("released");
    }

    if (signal?.aborted) {
        return Promise.resolve("aborted");
    }

    return new Promise((resolve) => {
        let done = false;

        const finish = (outcome: "released" | "aborted") => {
            if (done) {
                return;
            }

            done = true;
            signal?.removeEventListener("abort", onAbort);
            resolve(outcome);
        };

        const onAbort = () => finish("aborted");

        signal?.addEventListener("abort", onAbort, { once: true });
        void latch.promise.then(() => finish("released"));
    });
}

/** Wait for `latch` to release, rejecting with `new Error("aborted")` if `signal` aborts first. */
export function waitLatchOrAbortReject(latch: Latch, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(new Error("aborted"));
    }

    return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error("aborted"));

        signal?.addEventListener("abort", onAbort, { once: true });
        void latch.promise.then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        });
    });
}

export interface Deferred<T = void> {
    readonly promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

/** Idempotent deferred promise. */
export function createDeferred<T = void>(): Deferred<T> {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (error: unknown) => void;
    let settled = false;
    const promise = new Promise<T>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
    });

    return {
        promise,
        resolve(value: T) {
            if (!settled) {
                settled = true;
                resolveFn(value);
            }
        },
        reject(error: unknown) {
            if (!settled) {
                settled = true;
                rejectFn(error);
            }
        },
    };
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------

/** Call a Pocket HTTP API route with Bearer auth, optional CSRF header, and safe JSON parsing. */
export async function apiCall<T = unknown>(
    base: string,
    token: string | undefined,
    path: string,
    options: { method?: string; body?: unknown; csrf?: boolean; signal?: AbortSignal } = {},
): Promise<{
    status: number;
    headers: Headers;
    data: T;
    text: string;
}> {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = {};

    if (token !== undefined) {
        headers.authorization = `Bearer ${token}`;
    }

    if (options.csrf !== false && method !== "GET") {
        headers["x-pocket"] = "1";
    }

    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        signal: options.signal,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    let data: unknown = text;

    try {
        data = JSON.parse(text);
    } catch {
        // non-JSON
    }

    return { status: res.status, headers: res.headers, data: data as T, text };
}

export interface ApiJsonResult<T> {
    readonly status: number;
    readonly rawText: string;
    readonly data: T;
    readonly body: T;
    readonly json: T;
}

/**
 * Call a JSON API route with Bearer auth. Supports both `(base, token, path, options?)` and
 * `(base, token, path, method, body?, options?)` calling conventions.
 */
export async function apiJson<T = Record<string, unknown>>(
    base: string,
    token: string,
    path: string,
    options?: { readonly method?: string; readonly body?: unknown; readonly omitCsrf?: boolean },
): Promise<ApiJsonResult<T>>;
export async function apiJson<T = Record<string, unknown>>(
    base: string,
    token: string,
    path: string,
    method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
    body?: unknown,
    options?: { readonly includeXPocket?: boolean },
): Promise<ApiJsonResult<T>>;

export async function apiJson<T = Record<string, unknown>>(
    base: string,
    token: string,
    path: string,
    methodOrOptions?:
        string | { readonly method?: string; readonly body?: unknown; readonly omitCsrf?: boolean },
    bodyArg?: unknown,
    extraOptions?: { readonly includeXPocket?: boolean },
): Promise<ApiJsonResult<T>> {
    let method: string;
    let body: unknown;
    let includeCsrf: boolean;
    let sendEmptyPostBody = false;

    if (typeof methodOrOptions === "string") {
        method = methodOrOptions;
        body = bodyArg;
        includeCsrf = method !== "GET" && extraOptions?.includeXPocket !== false;
        sendEmptyPostBody = method === "POST";
    } else {
        const opts = methodOrOptions ?? {};

        method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
        body = opts.body;
        includeCsrf = method !== "GET" && opts.omitCsrf !== true;
    }

    const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
    };

    if (includeCsrf) {
        headers["x-pocket"] = "1";
    }

    const hasBody = body !== undefined || sendEmptyPostBody;

    if (hasBody) {
        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const rawText = await res.text();
    let parsed: T;

    if (rawText === "") {
        parsed = {} as T;
    } else {
        try {
            parsed = JSON.parse(rawText) as T;
        } catch {
            parsed = {} as T;
        }
    }

    return { status: res.status, rawText, data: parsed, body: parsed, json: parsed };
}

/** Call a JSON API route using `(base, token, method, path, body?)` argument order. */
export async function apiJsonWithMethod<T = Record<string, unknown>>(
    base: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<ApiJsonResult<T>> {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const rawText = await res.text();
    let parsed: T;

    if (rawText === "") {
        parsed = {} as T;
    } else {
        try {
            parsed = JSON.parse(rawText) as T;
        } catch {
            parsed = { raw: rawText } as T;
        }
    }

    return { status: res.status, rawText, data: parsed, body: parsed, json: parsed };
}

/**
 * Send a JSON POST split into two chunks so tests can hold the request mid-body, rotate credentials
 * or mutate state, and then either `finishBody()` or `abortRequest()`.
 */
export function sendSplitJsonPost(
    base: string,
    token: string,
    path: string,
    firstChunk: string,
    secondChunk: string,
): {
    readonly finishBody: () => void;
    readonly abortRequest: () => void;
    readonly response: Promise<{
        readonly status: number;
        readonly rawText: string;
        readonly data: Record<string, unknown>;
    }>;
} {
    const url = new URL(path, base);
    const bodyBytes = Buffer.byteLength(firstChunk) + Buffer.byteLength(secondChunk);
    let finished = false;
    let settled = false;
    const result = createDeferred<{
        readonly status: number;
        readonly rawText: string;
        readonly data: Record<string, unknown>;
    }>();

    const req = httpRequest(
        {
            hostname: url.hostname,
            port: Number(url.port),
            path: `${url.pathname}${url.search}`,
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
                "content-length": String(bodyBytes),
            },
        },
        (res) => {
            const chunks: Buffer[] = [];

            res.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
            });
            res.on("end", () => {
                if (settled) {
                    return;
                }

                settled = true;

                const rawText = Buffer.concat(chunks).toString("utf8");
                const data = rawText === "" ? {} : (JSON.parse(rawText) as Record<string, unknown>);

                result.resolve({ status: res.statusCode ?? 0, rawText, data });
            });
        },
    );

    req.on("error", (error) => {
        if (!settled) {
            settled = true;
            result.reject(error);
        }
    });

    req.flushHeaders();
    req.write(firstChunk);

    return {
        finishBody() {
            if (!finished) {
                finished = true;
                req.end(secondChunk);
            }
        },
        abortRequest() {
            if (!finished) {
                finished = true;
                req.destroy();
            }
        },
        response: result.promise,
    };
}

/** Issue a raw Node `http.request` to `127.0.0.1:<port>` without URL normalization or default headers. */
export function rawHttp(
    port: number,
    options: {
        method: string;
        rawPath: string;
        headers?: Record<string, string>;
        body?: Buffer | string;
        chunks?: Buffer[];
    },
): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
}> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                host: "127.0.0.1",
                port,
                method: options.method,
                path: options.rawPath,
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];

                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    }),
                );
            },
        );

        req.on("error", reject);

        if (options.chunks !== undefined) {
            for (const chunk of options.chunks) {
                req.write(chunk);
            }

            req.end();
        } else if (options.body !== undefined) {
            req.end(options.body);
        } else {
            req.end();
        }
    });
}

/** Close an HTTP/HTTPS server, optionally removing it from a per-file `openServers` tracking set. */
export async function closeServer(
    server: HttpServer | HttpsServer,
    openServers?: Set<HttpServer | HttpsServer> | Set<HttpServer>,
): Promise<void> {
    if (openServers !== undefined) {
        if (!openServers.has(server as never)) {
            return;
        }

        openServers.delete(server as never);
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Start a loopback HTTP server serving `app`'s Pocket handler on an ephemeral port. */
export async function startHttpServer(
    app: PocketApp,
    options: {
        readonly peerIngress?: Partial<PeerIngressLimits>;
        readonly openServers?: Set<HttpServer>;
    } = {},
): Promise<{
    readonly server: HttpServer;
    readonly port: number;
    readonly base: string;
    readonly baseUrl: string;
    close(): Promise<void>;
}> {
    const { createHandler } = await import("../src/server/http.ts");
    const server = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
            ...(options.peerIngress === undefined ? {} : { peerIngress: options.peerIngress }),
        }),
    );

    options.openServers?.add(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    return {
        server,
        port,
        base,
        baseUrl: base,
        close: async () => {
            options.openServers?.delete(server);
            server.closeAllConnections?.();
            await new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
            );
        },
    };
}

// ---------------------------------------------------------------------------
// Resource Bag & Peer App / Node Harnesses
// ---------------------------------------------------------------------------

export interface PeerResourceBag {
    latches: Latch[];
    servers: HttpServer[];
    apps: PocketApp[];
    providers: { readonly app: PocketApp; readonly providerId: string }[];
    managers: SandboxManager[];
    tempDirs: string[];
    cleanups: (() => void)[];
}

/** Create a per-test resource bag for deterministic teardown via `releaseBag`. */
export function makeBag(): PeerResourceBag {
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

/** Release all resources tracked in `bag` in safe reverse-dependency order. */
export async function releaseBag(
    bag: PeerResourceBag,
    options: { readonly appsBeforeServers?: boolean } = {},
): Promise<void> {
    for (const latch of bag.latches.splice(0)) {
        try {
            latch.release();
        } catch {
            // best effort
        }
    }

    const closeServers = async () => {
        for (const srv of bag.servers.splice(0).reverse()) {
            srv.closeAllConnections?.();
            await new Promise<void>((resolve) => {
                try {
                    srv.close(() => resolve());
                } catch {
                    resolve();
                }
            });
        }
    };

    const closeApps = async () => {
        for (const app of bag.apps.splice(0).reverse()) {
            try {
                await app.close();
            } catch {
                // already closed
            }
        }
    };

    if (options.appsBeforeServers) {
        await closeApps();
        await closeServers();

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

        for (const fn of bag.cleanups.splice(0).reverse()) {
            try {
                fn();
            } catch {
                // best effort
            }
        }
    } else {
        for (const fn of bag.cleanups.splice(0).reverse()) {
            try {
                fn();
            } catch {
                // best effort
            }
        }

        await closeServers();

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

        await closeApps();
    }

    for (const dir of bag.tempDirs.splice(0).reverse()) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // best effort
        }
    }
}

/** Open a `PocketApp` registered in `bag` with an isolated model provider cleanup hook. */
export async function openDisposableApp(
    bag: PeerResourceBag,
    dataDir: string,
    provider: ScriptedModel["provider"],
    extra: Partial<OpenOptions> = {},
): Promise<PocketApp> {
    const [{ PocketApp: AppClass }, { home, work }] = await Promise.all([
        import("../src/server/app.ts"),
        import("./helpers.ts"),
    ]);
    const app = await AppClass.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(provider),
        home,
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

/** Start a loopback HTTP server for `app` and register it in `bag`. */
export async function startDisposableServer(
    bag: PeerResourceBag,
    app: PocketApp,
    options: { readonly peerIngress?: Partial<PeerIngressLimits> } = {},
): Promise<{ server: HttpServer; base: string }> {
    const { createHandler } = await import("../src/server/http.ts");
    const server = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
            ...(options.peerIngress === undefined ? {} : { peerIngress: options.peerIngress }),
        }),
    );

    bag.servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return { server, base: `http://127.0.0.1:${port}` };
}

/** Open a Peer node (`PocketApp` + loopback HTTP server) tracked in `bag`. */
export async function openNode(
    bag: PeerResourceBag,
    options: {
        readonly dataDir: string;
        readonly cwd: string;
        readonly displayName: string;
        readonly model?: ScriptedModel;
        readonly script?: FauxResponseStep;
        readonly defaultReply?: string;
        readonly peerFolderBindings?: Record<string, string>;
        readonly enableAgentTeams?: boolean;
        readonly enablePip?: boolean;
        readonly beforeOpen?: () => void;
        readonly maxPerAddress?: number;
    },
): Promise<{ app: PocketApp; server: HttpServer; base: string; providerId: string }> {
    const [{ PocketApp: AppClass }, { createHandler }, { home }] = await Promise.all([
        import("../src/server/app.ts"),
        import("../src/server/http.ts"),
        import("./helpers.ts"),
    ]);

    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.cwd, { recursive: true });
    options.beforeOpen?.();

    const model =
        options.model ??
        createScriptedModel(
            options.script ??
                (() => fauxAssistantMessage([fauxText(options.defaultReply ?? "ok")])),
        );
    const app = await AppClass.open({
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

    if (options.enableAgentTeams) {
        await app.setExtensionEnabled(ownerOf(app), "agent-teams.ts", true);
    }

    if (options.enablePip) {
        await app.setExtensionEnabled(ownerOf(app), "pip.ts", true);
    }

    const server = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
            peerIngress: { maxPerAddress: options.maxPerAddress ?? 200 },
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    bag.servers.push(server);

    const port = (server.address() as { port: number }).port;

    return { app, server, base: `http://127.0.0.1:${port}`, providerId: model.provider.id };
}

export interface DisposableDelegationNode {
    readonly app: PocketApp;
    readonly server: HttpServer;
    readonly origin: string;
    readonly dataDir: string;
    readonly workDir: string;
    readonly ownerToken: string;
    close(): Promise<void>;
}

/** Open a self-contained delegation node (used by `remote-delegation-{fidelity,intersection}`). */
export async function openDelegationNode(
    label: string,
    model: ScriptedModel,
    options: {
        readonly tempDirs?: string[];
        readonly peerTransport?: PeerTransport;
        readonly pollWaitMs?: number;
        readonly reportSenderOptions?: OpenOptions["peerReportSenderOptions"];
    } = {},
): Promise<DisposableDelegationNode> {
    const [{ PocketApp: AppClass }, { createHandler }, { home, root }] = await Promise.all([
        import("../src/server/app.ts"),
        import("../src/server/http.ts"),
        import("./helpers.ts"),
    ]);
    const dataDir = makeTempDir(`${label}-data-`, options.tempDirs, root);
    const workDir = makeTempDir(`${label}-work-`, options.tempDirs, root);
    const app = await AppClass.open({
        dataDir,
        defaultCwd: workDir,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        ...(options.peerTransport === undefined ? {} : { peerTransport: options.peerTransport }),
        peerWorkerFollowOptions: {
            pollWaitMs: options.pollWaitMs ?? 250,
            backoffBaseMs: 50,
            backoffMaxMs: 200,
            holdMs: 50,
        },
        ...(options.reportSenderOptions === undefined
            ? {}
            : { peerReportSenderOptions: options.reportSenderOptions }),
    });
    const me = ownerOf(app);

    await app.setExtensionEnabled(me, "agent-teams.ts", true);
    await app.setExtensionEnabled(me, "tool-search.ts", false);
    app.enablePeers();
    app.setDefaultModel(me, { provider: "faux", modelId: "faux-1" });

    const server = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    assert.ok(address && typeof address === "object");

    return {
        app,
        server,
        origin: `http://127.0.0.1:${String(address.port)}`,
        dataDir,
        workDir,
        ownerToken: app.config.ownerToken,
        async close() {
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close();
        },
    };
}

/** Pair two running Pocket HTTP nodes (`appA` -> `appB`) via the management HTTP endpoints. */
export async function pairApps(
    fixture: { appA: PocketApp; baseA: string; appB: PocketApp; baseB: string },
    preset: PeerPreset = "drive",
    options: {
        readonly overrides?: PresetCeilingOverrides;
        readonly folderBindings?: Record<string, string>;
        readonly defaultModel?: string;
        readonly agentsEnabled?: boolean;
        readonly toggleAgentsAfterProbe?: boolean;
        readonly confirm?: boolean;
        readonly probe?: boolean;
    } = {},
): Promise<{ readonly linkId: string; readonly peerId: string; readonly link: OutgoingLinkView }> {
    const { work } = await import("./helpers.ts");
    const defaultModel = options.defaultModel ?? "faux/faux-1";
    const includeWorkspace = preset !== "watch" || options.folderBindings !== undefined;
    const offerRes = await apiCall(
        fixture.baseB,
        fixture.appB.config.ownerToken,
        "/api/peers/offers",
        {
            body: {
                endpoint: fixture.baseB,
                preset,
                overrides: {
                    ...(includeWorkspace
                        ? {
                              folders: options.overrides?.folders ?? ["Workspace"],
                              models: options.overrides?.models ?? [defaultModel],
                          }
                        : {}),
                    ...options.overrides,
                },
                ...(includeWorkspace
                    ? { folderBindings: options.folderBindings ?? { Workspace: work } }
                    : {}),
                allowLoopbackHttp: true,
            },
        },
    );

    assert.equal(offerRes.status, 201, `pairing offer failed: ${JSON.stringify(offerRes.data)}`);
    const { pairingString } = offerRes.data as { pairingString: string };
    const pairBody: Record<string, unknown> = { pairingString };

    if (options.agentsEnabled !== undefined && options.toggleAgentsAfterProbe !== true) {
        pairBody.agentsEnabled = options.agentsEnabled;
    }

    const pairRes = await apiCall(
        fixture.baseA,
        fixture.appA.config.ownerToken,
        "/api/peers/outgoing/pair",
        { body: pairBody },
    );

    assert.equal(pairRes.status, 201, `redeem failed: ${JSON.stringify(pairRes.data)}`);
    const { link } = pairRes.data as { link: OutgoingLinkView };

    if (options.confirm !== false) {
        const confirmRes = await apiCall(
            fixture.baseB,
            fixture.appB.config.ownerToken,
            `/api/peers/pending/${link.linkId}/confirm`,
            { body: { fingerprint: fixture.appA.peerService()!.publicIdentity().fingerprint } },
        );

        assert.equal(confirmRes.status, 200, `confirm failed: ${JSON.stringify(confirmRes.data)}`);
    }

    if (options.probe !== false && options.confirm !== false) {
        const probeRes = await apiCall(
            fixture.baseA,
            fixture.appA.config.ownerToken,
            `/api/peers/outgoing/${link.linkId}/probe`,
            { body: {} },
        );

        assert.equal(probeRes.status, 200, `probe failed: ${JSON.stringify(probeRes.data)}`);
        assert.equal((probeRes.data as { outcome: string }).outcome, "verified");
    }

    if (options.agentsEnabled !== undefined && options.toggleAgentsAfterProbe === true) {
        const toggleRes = await apiCall(
            fixture.baseA,
            fixture.appA.config.ownerToken,
            `/api/peers/outgoing/${link.linkId}/agents`,
            { body: { enabled: options.agentsEnabled } },
        );

        assert.equal(
            toggleRes.status,
            200,
            `agents toggle failed: ${JSON.stringify(toggleRes.data)}`,
        );
    }

    return {
        linkId: link.linkId,
        peerId: link.peerId,
        link: fixture.appA.peerService()!.outgoingLinkView(link.linkId)!,
    };
}

/**
 * Pair two running `PocketApp` nodes directly via `peerService()` / `peerClient()`,
 * confirming on B, enabling outgoing agents when `ceiling.allowAgents` is true, and probing.
 */
export async function pairTwoApps(
    appA: PocketApp,
    appB: PocketApp,
    baseB: string,
    options: {
        readonly preset?: PeerPreset;
        readonly folders?: string[];
        readonly folderBindings?: Record<string, string>;
        readonly defaultModel?: string;
        readonly allowWorktree?: boolean;
        readonly allowApprove?: boolean;
        readonly allowAgents?: boolean;
        readonly sandboxOnly?: boolean;
    } = {},
): Promise<{ readonly linkId: string }> {
    appA.enablePeers();
    appB.enablePeers();

    const serviceA = appA.peerService()!;
    const serviceB = appB.peerService()!;
    const ceiling = ceilingFromPreset(options.preset ?? "orchestrate", {
        folders: options.folders ?? [],
        models: [options.defaultModel ?? "faux/faux-1"],
        ...(options.allowWorktree === undefined ? {} : { allowWorktree: options.allowWorktree }),
        ...(options.allowApprove === undefined ? {} : { allowApprove: options.allowApprove }),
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

// ---------------------------------------------------------------------------
// Direct Peer Mutation Fixture (for peer-mutations, peer-steer, peer-transfer-dest ONLY)
// ---------------------------------------------------------------------------

export interface PairedIncomingPeer {
    readonly identity: PeerIdentity;
    readonly link: StoredIncomingLink;
    caller(overrides?: Partial<PeerMutationCaller>): PeerMutationCaller;
}

/** Pair a synthetic incoming peer directly against `getApp().peerService()` without HTTP transport. */
export function pairIncomingPeer(
    getApp: () => PocketApp,
    clock: { now(): number },
    ceiling: PeerCeiling,
    peerName = "Laptop A",
    providedIdentity?: PeerIdentity,
): PairedIncomingPeer {
    const app = getApp();
    const service = app.peerService();

    assert.ok(service !== undefined, "Peers must be enabled");

    const clientIdentity = providedIdentity ?? generateEphemeralPeerIdentity();
    const offer = service.createPairingOffer({
        endpoint: "http://127.0.0.1:41234",
        ceiling,
    });
    const parsed = parsePairingString(offer.pairingString);
    const descriptor = parseUntrustedDescriptor(service.descriptor());
    const pinned = pinPeerDescriptor(descriptor, parsed.fingerprint, clock);
    const { rawBody, exchange } = createPairRequest({
        identityA: clientIdentity,
        callerName: peerName,
        parsedPairing: parsed,
        pinnedDescriptorB: pinned,
        clock,
    });
    const redeemed = service.redeemPairingOffer(rawBody);

    exchange.verifyResponse(redeemed.rawResponse, { clock });

    const confirmed = service.confirmPendingPairing(
        redeemed.pendingConfirmation.linkId,
        clientIdentity.fingerprint,
    );

    parsed.dispose();
    exchange.dispose();

    return {
        identity: clientIdentity,
        link: confirmed,
        caller(overrides: Partial<PeerMutationCaller> = {}): PeerMutationCaller {
            const currentService = overrides.service ?? getApp().peerService();

            assert.ok(currentService !== undefined, "Active PeerService required");

            return {
                callerPeerId: clientIdentity.id,
                linkId: confirmed.linkId,
                role: "person",
                service: currentService,
                expectedServiceGeneration:
                    overrides.expectedServiceGeneration ?? currentService.generation,
                expectedPolicyGeneration:
                    overrides.expectedPolicyGeneration ?? currentService.policyGeneration,
                ...overrides,
            };
        },
    };
}

export interface PeerMutationFixture {
    readonly dataDir: string;
    readonly folderA: string;
    readonly folderB: string;
    readonly clock: FakeClock;
    app: PocketApp;
    delivery: PeerMutationDelivery;
    pairIncoming(
        ceiling: PeerCeiling,
        peerName?: string,
        providedIdentity?: PeerIdentity,
    ): PairedIncomingPeer;
    reopen(options?: {
        bindings?: Record<string, string>;
        route?: FauxResponseStep;
        costOf?: (request: unknown) => number;
        onStream?:
            ((request: unknown, signal: AbortSignal | undefined) => Promise<void> | void) | null;
        deliveryOptions?: PeerMutationDeliveryOptions;
    }): Promise<void>;
    close(): Promise<void>;
}

/**
 * Create an isolated B-side mutation/steer fixture with paired incoming peer helper and restartable `reopen()`.
 * Intended ONLY for the matching mutation/steer tests (`peer-mutations`, `peer-steer`).
 */
export async function createPeerMutationFixture(
    name: string,
    options: {
        readonly prefix?: string;
        readonly startMs?: number;
        readonly route?: FauxResponseStep;
        readonly costOf?: (request: unknown) => number;
        readonly onStream?: (
            request: unknown,
            signal: AbortSignal | undefined,
        ) => Promise<void> | void;
        readonly bindings?: Record<string, string>;
        readonly createFolderB?: boolean;
        readonly seedNoteFile?: boolean;
        readonly deliveryOptions?: PeerMutationDeliveryOptions;
        readonly openApps?: Set<PocketApp>;
    } = {},
): Promise<PeerMutationFixture> {
    const [{ PocketApp: AppClass }, { home, root }] = await Promise.all([
        import("../src/server/app.ts"),
        import("./helpers.ts"),
    ]);
    const baseDir = mkdtempSync(join(root, `${options.prefix ?? "peer-mut"}-${name}-`));
    const dataDir = join(baseDir, "data");
    const folderA = join(baseDir, "folder-a");
    const folderB = join(baseDir, "folder-b");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(folderA, { recursive: true });

    if (options.createFolderB !== false) {
        mkdirSync(folderB, { recursive: true });
    }

    if (options.seedNoteFile) {
        writeFileSync(join(folderA, "note.txt"), "safe local fixture content\n", "utf8");
    }

    const clock = fakeClock(options.startMs ?? 1_760_000_000_000);
    let activeRoute = options.route;
    let activeCostOf = options.costOf;
    let activeOnStream = options.onStream;
    let activeBindings: Record<string, string> =
        options.bindings ??
        (options.createFolderB !== false
            ? { "Project A": folderA, "Project B": folderB }
            : { "Project A": folderA });

    const openInstance = async (): Promise<PocketApp> => {
        const model = createScriptedModel(activeRoute);
        const provider = wrapProviderWithCost(model, activeCostOf, activeOnStream);
        const opened = await AppClass.open({
            dataDir,
            defaultCwd: folderA,
            supervised: false,
            log: () => {},
            now: () => clock.now(),
            home,
            peerFolderBindings: activeBindings,
            configureModels: (models) => models.registerNativeProvider(provider as never),
        });

        options.openApps?.add(opened);

        return opened;
    };

    let app = await openInstance();

    app.enablePeers();

    let delivery =
        options.deliveryOptions === undefined
            ? app.peerMutations
            : new PeerMutationDelivery(app, { clock, ...options.deliveryOptions });

    return {
        dataDir,
        folderA,
        folderB,
        clock,
        get app() {
            return app;
        },
        set app(next: PocketApp) {
            app = next;
        },
        get delivery() {
            return delivery;
        },
        set delivery(next: PeerMutationDelivery) {
            delivery = next;
        },
        pairIncoming(
            ceiling: PeerCeiling,
            peerName = "Laptop A",
            providedIdentity?: PeerIdentity,
        ): PairedIncomingPeer {
            return pairIncomingPeer(() => app, clock, ceiling, peerName, providedIdentity);
        },
        async reopen(reopenOpts = {}): Promise<void> {
            if (reopenOpts.bindings !== undefined) {
                activeBindings = reopenOpts.bindings;
            }

            if (reopenOpts.route !== undefined) {
                activeRoute = reopenOpts.route;
            }

            if (reopenOpts.costOf !== undefined) {
                activeCostOf = reopenOpts.costOf;
            }

            if (reopenOpts.onStream !== undefined) {
                activeOnStream = reopenOpts.onStream === null ? undefined : reopenOpts.onStream;
            }

            const prev = app;

            options.openApps?.delete(prev);
            await prev.close();
            app = await openInstance();
            delivery =
                reopenOpts.deliveryOptions === undefined
                    ? app.peerMutations
                    : new PeerMutationDelivery(app, { clock, ...reopenOpts.deliveryOptions });
        },
        async close(): Promise<void> {
            options.openApps?.delete(app);
            await app.close();
        },
    };
}

// ---------------------------------------------------------------------------
// Fake Gondolin Sandbox (for peer-sandbox-only & peer-sandbox-narrowing-fence)
// ---------------------------------------------------------------------------

/** In-memory/tempdir fake GuestVm used by non-UI sandbox-only peer tests. */
export class FakeVm implements GuestVm {
    readonly id: string;
    readonly rootDir: string;
    readonly fs: GuestFs;
    readonly executedCommands: string[] = [];
    closed = false;
    readonly #execOutputPrefix: string;

    constructor(
        id: string,
        bag: PeerResourceBag,
        options: { readonly vmDirPrefix?: string; readonly execOutputPrefix?: string } = {},
    ) {
        this.id = id;
        this.#execOutputPrefix = options.execOutputPrefix ?? "fake-gondolin-vm";
        this.rootDir = mkdtempSync(
            join(tmpdir(), `${options.vmDirPrefix ?? "fake-peer-vm"}-${id}-`),
        );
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

        const out = `${this.#execOutputPrefix}:${this.id}\n`;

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

/** Fake SandboxDriver backed by `FakeVm` instances. */
export class FakeGondolinDriver implements SandboxDriver {
    installedFlag = true;
    availableFlag = true;
    unavailableReason: string;
    readonly startedSpecs: VmSpec[] = [];
    readonly vms = new Map<string, FakeVm>();
    readonly #bag: PeerResourceBag;
    readonly #vmOptions: { readonly vmDirPrefix?: string; readonly execOutputPrefix?: string };

    constructor(
        bag: PeerResourceBag,
        options: {
            readonly unavailableReason?: string;
            readonly vmDirPrefix?: string;
            readonly execOutputPrefix?: string;
        } = {},
    ) {
        this.#bag = bag;
        this.unavailableReason =
            options.unavailableReason ?? "Simulated Gondolin backend unavailable.";
        this.#vmOptions = options;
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

        const vm = new FakeVm(spec.sandboxId, this.#bag, this.#vmOptions);

        this.vms.set(spec.sandboxId, vm);

        return vm;
    }
}

/** Register a `FakeGondolinDriver`-backed `SandboxManager` and `PeerGondolinSandboxAdapter` on `app`. */
export function attachFakeGondolin(
    app: PocketApp,
    bag: PeerResourceBag,
    dataDir: string,
    options: {
        readonly allowedHosts?: string[];
        readonly unavailableReason?: string;
        readonly vmDirPrefix?: string;
        readonly execOutputPrefix?: string;
    } = {},
): {
    driver: FakeGondolinDriver;
    manager: SandboxManager;
    adapter: PeerGondolinSandboxAdapter;
    unregister: () => void;
} {
    const dir = join(dataDir, "gondolin");
    const driver = new FakeGondolinDriver(bag, options);
    const allowedHosts = options.allowedHosts ?? ["github.com"];
    const readSettings = (): SandboxSettings => ({
        backend: "auto",
        image: "alpine-base:latest",
        networkMode: "allowlist",
        allowedHosts,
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

// ---------------------------------------------------------------------------
// Spy Transport, Owner-Auth Peer Server & Cost-Wrapped Providers
// ---------------------------------------------------------------------------

export interface CapturedTransportCall {
    readonly operation: string;
    readonly origin: string;
    readonly method: string;
    readonly path: string;
    readonly role?: string;
    readonly rawBodyText: string;
    readonly status?: number;
    readonly errorCode?: string;
}

export interface SpyTransportHandle {
    readonly transport: PeerTransport;
    readonly calls: CapturedTransportCall[];
    setIntercept(
        fn:
            | ((
                  req: PeerTransportRequest,
                  next: (req: PeerTransportRequest) => Promise<PeerTransportResponse>,
              ) => Promise<PeerTransportResponse>)
            | undefined,
    ): void;
    reset(): void;
}

/** Create a recording/interceptable `PeerTransport` wrapping `inner` (defaults to `createNodePeerTransport()`). */
export function createSpyTransport(
    inner: PeerTransport = createNodePeerTransport(),
    initialIntercept?: (
        req: PeerTransportRequest,
        next: (req: PeerTransportRequest) => Promise<PeerTransportResponse>,
    ) => Promise<PeerTransportResponse>,
): SpyTransportHandle {
    const calls: CapturedTransportCall[] = [];
    let intercept = initialIntercept;

    const transport: PeerTransport = {
        async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
            const rawBodyText = Buffer.from(req.rawBody).toString("utf8");
            const role =
                typeof req.headers["x-peer-as"] === "string" ? req.headers["x-peer-as"] : undefined;

            try {
                const response =
                    intercept !== undefined
                        ? await intercept(req, (forwarded) => inner.send(forwarded))
                        : await inner.send(req);

                calls.push({
                    operation: req.operation,
                    origin: req.endpoint.origin,
                    method: req.method,
                    path: req.path,
                    ...(role === undefined ? {} : { role }),
                    rawBodyText,
                    status: response.status,
                });

                return response;
            } catch (error) {
                calls.push({
                    operation: req.operation,
                    origin: req.endpoint.origin,
                    method: req.method,
                    path: req.path,
                    ...(role === undefined ? {} : { role }),
                    rawBodyText,
                    errorCode: error instanceof PeerProtocolError ? error.code : "ERROR",
                });

                throw error;
            }
        },
    };

    return {
        transport,
        calls,
        setIntercept(fn) {
            intercept = fn;
        },
        reset() {
            calls.length = 0;
        },
    };
}

export interface DisposableOwnerAuthServer {
    readonly dir: string;
    readonly cwd: string;
    readonly base: string;
    readonly spy: SpyTransportHandle;
    readonly app: PocketApp;
    readonly server: HttpServer;
    readonly activeOwnerListeners: () => number;
    close(): Promise<void>;
}

/** Start a disposable Peer HTTP server instrumented with `onOwnerChange` listener counting and a `SpyTransportHandle`. */
export async function startOwnerAuthPeerServer(
    prefix: string,
    label: string,
    options: {
        readonly replyText?: string;
        readonly reportSenderOptions?: OpenOptions["peerReportSenderOptions"];
        readonly tempDirs?: string[];
        readonly activeServers?: {
            add?(node: DisposableOwnerAuthServer): void;
            delete?(node: DisposableOwnerAuthServer): void;
            push?(node: DisposableOwnerAuthServer): void;
        };
    } = {},
): Promise<DisposableOwnerAuthServer> {
    const [{ PocketApp: AppClass }, { createHandler }, { home, root }] = await Promise.all([
        import("../src/server/app.ts"),
        import("../src/server/http.ts"),
        import("./helpers.ts"),
    ]);
    const dir = makeTempDir(`${prefix}-${label}-`, options.tempDirs, root);
    const cwd = join(dir, "workspace");

    mkdirSync(cwd, { recursive: true });

    const model = createScriptedModel(() =>
        fauxAssistantMessage([fauxText(options.replyText ?? "ok")]),
    );
    const spy = createSpyTransport();
    const app = await AppClass.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerTransport: spy.transport,
        ...(options.reportSenderOptions === undefined
            ? {}
            : { peerReportSenderOptions: options.reportSenderOptions }),
    });
    const origOnOwnerChange = app.config.onOwnerChange.bind(app.config);
    let listenerCount = 0;

    app.config.onOwnerChange = (listener) => {
        listenerCount += 1;

        const unsub = origOnOwnerChange(listener);
        let removed = false;

        return () => {
            if (!removed) {
                removed = true;
                listenerCount -= 1;
            }

            unsub();
        };
    };

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createHttpServer((req, res) => {
        handler(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;
    let closed = false;
    const node: DisposableOwnerAuthServer = {
        dir,
        cwd,
        base: `http://127.0.0.1:${port}`,
        spy,
        app,
        server,
        activeOwnerListeners: () => listenerCount,
        async close() {
            if (closed) {
                return;
            }

            closed = true;
            options.activeServers?.delete?.(node);
            node.spy.setIntercept(undefined);
            node.server.closeAllConnections?.();
            await new Promise<void>((resolve) => node.server.close(() => resolve()));

            try {
                await node.app.close();
            } catch {
                // already closed
            }
        },
    };

    options.activeServers?.add?.(node);
    options.activeServers?.push?.(node);

    return node;
}

/** Assert that none of `credentials` appears anywhere in `rawText`. */
export function assertNoCredentialLeak(rawText: string, credentials: readonly string[]): void {
    for (const secret of credentials) {
        assert.ok(secret.length > 0);
        assert.equal(
            rawText.includes(secret),
            false,
            "response must never expose owner credentials",
        );
    }
}

/**
 * Wrap a scripted faux model's provider so each response records synthetic USD cost from `costOf(request)`
 * and optionally runs an async `onStream(request, signal)` gate before streaming.
 */
export function wrapProviderWithCost(
    model: ScriptedModel,
    costOf: ((request: unknown) => number) | undefined,
    onStream?: (request: unknown, signal: AbortSignal | undefined) => Promise<void> | void,
): ScriptedModel["provider"] {
    if (costOf === undefined && onStream === undefined) {
        return model.provider;
    }

    const wrapStream = (orig: (...args: unknown[]) => unknown) => {
        return (...args: unknown[]) => {
            const req = args[1];
            const streamOpts = args[2] as { signal?: AbortSignal } | undefined;
            const signal = streamOpts?.signal;
            const gate =
                onStream === undefined ? undefined : Promise.resolve(onStream(req, signal));
            let rawPromise:
                | Promise<
                      AsyncIterable<Record<string, unknown>> & {
                          result: () => Promise<Record<string, unknown>>;
                      }
                  >
                | undefined;

            const getRaw = () => {
                if (rawPromise === undefined) {
                    rawPromise = (async () => {
                        if (gate !== undefined) {
                            await gate;
                        }

                        if (signal?.aborted) {
                            throw signal.reason ?? new Error("Stream aborted");
                        }

                        return orig(...args) as AsyncIterable<Record<string, unknown>> & {
                            result: () => Promise<Record<string, unknown>>;
                        };
                    })();
                }

                return rawPromise;
            };

            const applyUsage = (msg: Record<string, unknown> | undefined) => {
                if (costOf === undefined || msg === undefined || typeof msg !== "object") {
                    return msg;
                }

                const cost = costOf(req);
                const existing = (msg.usage as Record<string, unknown> | undefined) ?? {};

                return {
                    ...msg,
                    usage: {
                        input: typeof existing.input === "number" ? existing.input : 100,
                        output: typeof existing.output === "number" ? existing.output : 50,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens:
                            typeof existing.totalTokens === "number" ? existing.totalTokens : 150,
                        cost: {
                            input: cost,
                            output: 0,
                            cacheRead: 0,
                            cacheWrite: 0,
                            total: cost,
                        },
                    },
                };
            };

            return {
                async *[Symbol.asyncIterator]() {
                    const raw = await getRaw();

                    for await (const event of raw) {
                        if (event.type === "done" && event.message !== undefined) {
                            yield {
                                ...event,
                                message: applyUsage(event.message as Record<string, unknown>),
                            };
                        } else {
                            yield event;
                        }
                    }
                },
                async result() {
                    const raw = await getRaw();

                    return applyUsage(await raw.result())!;
                },
            };
        };
    };

    return {
        ...model.provider,
        stream: wrapStream(model.provider.stream as unknown as (...args: unknown[]) => unknown),
        streamSimple: wrapStream(
            model.provider.streamSimple as unknown as (...args: unknown[]) => unknown,
        ),
    } as unknown as ScriptedModel["provider"];
}

/** Extract the latest user message text from a faux transcript context. */
export function lastUserMessageText(
    ctx: { messages?: readonly { role: string; content: unknown }[] } | undefined,
): string {
    if (ctx?.messages === undefined) {
        return "";
    }

    for (let i = ctx.messages.length - 1; i >= 0; i -= 1) {
        const m = ctx.messages[i]!;

        if (m.role !== "user") {
            continue;
        }

        if (typeof m.content === "string") {
            return m.content;
        }

        if (Array.isArray(m.content)) {
            return (m.content as { type?: string; text?: string }[])
                .flatMap((part) =>
                    part.type === "text" && typeof part.text === "string" ? [part.text] : [],
                )
                .join("\n");
        }
    }

    return "";
}

/**
 * Wrap a scripted faux model's provider with USD cost determined from the latest user message text,
 * bypassing usage injection when `costOf(text) <= 0`.
 */
export function wrapProviderWithTextCost(
    model: ScriptedModel,
    costOf?: (lastUserText: string) => number,
): ScriptedModel["provider"] {
    if (costOf === undefined) {
        return model.provider;
    }

    const wrapStream = (
        orig: (...args: unknown[]) => {
            [Symbol.asyncIterator](): AsyncIterator<{ type?: string; message?: unknown }>;
            result(): Promise<Record<string, unknown>>;
        },
    ) => {
        return (...args: unknown[]) => {
            const raw = orig(...args);
            const ctx = args[1] as
                { messages?: readonly { role: string; content: unknown }[] } | undefined;
            const cost = costOf(lastUserMessageText(ctx));

            if (cost <= 0) {
                return raw;
            }

            const applyUsage = (msg: Record<string, unknown> | undefined) => {
                if (msg === undefined) {
                    return msg;
                }

                const existing = (msg.usage as Record<string, unknown> | undefined) ?? {};

                return {
                    ...msg,
                    usage: {
                        input: typeof existing.input === "number" ? existing.input : 100,
                        output: typeof existing.output === "number" ? existing.output : 50,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens:
                            typeof existing.totalTokens === "number" ? existing.totalTokens : 150,
                        cost: {
                            input: cost,
                            output: 0,
                            cacheRead: 0,
                            cacheWrite: 0,
                            total: cost,
                        },
                    },
                };
            };

            return {
                async *[Symbol.asyncIterator]() {
                    for await (const event of raw) {
                        if (event.type === "done" && event.message !== undefined) {
                            yield {
                                ...event,
                                message: applyUsage(event.message as Record<string, unknown>),
                            };
                        } else {
                            yield event;
                        }
                    }
                },
                async result() {
                    return applyUsage(await raw.result())!;
                },
            };
        };
    };

    return {
        ...model.provider,
        stream: wrapStream(model.provider.stream as unknown as (...args: unknown[]) => never),
        streamSimple: wrapStream(
            model.provider.streamSimple as unknown as (...args: unknown[]) => never,
        ),
    } as unknown as ScriptedModel["provider"];
}

// ---------------------------------------------------------------------------
// Peer Error, Submission, Op-Key, User & Message Helpers
// ---------------------------------------------------------------------------

/** Assert that `promise` rejects with a `PeerProtocolError` matching `expectedCode` and `expectedStatus`. */
export async function assertPeerError(
    promise: Promise<unknown>,
    expectedCode: string,
    expectedStatus: number,
): Promise<PeerProtocolError> {
    let caught: unknown;

    try {
        await promise;
    } catch (error) {
        caught = error;
    }

    assert.ok(
        caught instanceof PeerProtocolError,
        `Expected PeerProtocolError(${expectedCode}/${expectedStatus}), got: ${String(caught)}`,
    );
    assert.equal(caught.code, expectedCode);
    assert.equal(caught.status, expectedStatus);

    return caught;
}

/** Wait for a Pi Durable submission handle on `app` to settle and return its outcome. */
export async function waitSubmission(
    app: PocketApp,
    submissionId: SubmissionId | string | undefined,
): Promise<{ status: string; reason?: string }> {
    assert.ok(submissionId !== undefined, "submissionId must be defined");

    const id = (typeof submissionId === "string"
        ? Number(submissionId)
        : submissionId) as unknown as SubmissionId;
    const sub = await app.harness.submission(id, BACKGROUND_CONTEXT);

    assert.ok(sub !== undefined, `submission ${String(submissionId)} must exist`);

    return (await sub.wait(BACKGROUND_CONTEXT)) as { status: string; reason?: string };
}

/** Generate a valid `PeerOperationKey` (defaults to current wall time + random hex suffix). */
export function makeOpKey(
    issuedAtMs = Date.now(),
    suffix = randomBytes(8).toString("hex"),
): string {
    return formatPeerOperationKey(issuedAtMs, suffix);
}

/** Return the owner `User` of `app`, asserting one exists. */
export function ownerOf(app: PocketApp): User {
    const ownerUser = app.config.users.find((u) => u.role === "owner");

    assert.ok(ownerUser !== undefined);

    return ownerUser;
}

/** Extract concatenated text content from a transcript message object. */
export function extractMessageText(message: Record<string, unknown> | undefined): string {
    if (message === undefined) {
        return "";
    }

    if (typeof message.content === "string") {
        return message.content;
    }

    if (!Array.isArray(message.content)) {
        return "";
    }

    return (message.content as { type?: string; text?: string }[])
        .flatMap((part) =>
            part.type === "text" && typeof part.text === "string" ? [part.text] : [],
        )
        .join("");
}

/** Return all user and `pocket.note` entry texts from conversation `cid`. */
export async function allUserEntryTexts(app: PocketApp, cid: ConversationId): Promise<string[]> {
    const conv = await app.conversation(cid);
    const page = await conv.entries({}, 200, undefined, BACKGROUND_CONTEXT);
    const out: string[] = [];

    for (const entry of page.items) {
        if (!isUserEntryKind(entry.kind) && entry.kind !== "pocket.note") {
            continue;
        }

        const msg = entry.model?.[0] as { content?: unknown } | undefined;

        if (typeof msg?.content === "string") {
            out.push(msg.content);
        } else if (Array.isArray(msg?.content)) {
            out.push(
                (msg.content as { type?: string; text?: string }[])
                    .flatMap((p) =>
                        p.type === "text" && typeof p.text === "string" ? [p.text] : [],
                    )
                    .join("\n"),
            );
        }
    }

    return out;
}

/** Create a session attributed to `user`, seed it with one completed turn, and wait for idle. */
export async function createAttributedSession(
    app: PocketApp,
    user: User,
    title: string,
    options: {
        readonly seedText?: string;
        readonly requestId?: string;
        readonly cwd?: string;
    } = {},
): Promise<ConversationId> {
    const cwd = options.cwd ?? (await import("./helpers.ts")).work;
    const { id } = await app.commands.createSession(
        user,
        { cwd, title },
        { model: { provider: "faux", modelId: "faux-1" } },
    );
    const { submissionId } = await app.commands.submit(id, user, {
        text: options.seedText ?? "hello",
        requestId: options.requestId ?? `attr-init-${crypto.randomUUID()}`,
    });

    await (await app.harness.submission(submissionId, BACKGROUND_CONTEXT))!.wait(
        BACKGROUND_CONTEXT,
    );
    await pollUntil(() => !app.isBusy(id), `session ${String(id)} idle`);

    return id;
}

// ---------------------------------------------------------------------------
// Scripted Tool-Driver Models — TWO DISTINCT CONTRACTS (Family A vs Family B)
// ---------------------------------------------------------------------------

export interface ToolCallScript {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
}

export interface QueuedToolDriverResult {
    readonly toolName: string;
    readonly text: string;
    readonly isError: boolean;
}

export interface QueuedToolDriverModel {
    readonly model: ScriptedModel;
    queueTool(call: ToolCallScript): void;
    lastResult(): QueuedToolDriverResult | undefined;
    allResults(): readonly QueuedToolDriverResult[];
    seenUserTexts(): readonly string[];
}

/**
 * Family A tool-driver model (used by `peer-agent-orchestrate`, `peer-agent-read`):
 * single queued `pendingCall`, records every `toolResult` sequentially in `allResults()`
 * and records every `user` message in `seenUserTexts()`.
 */
export function makeQueuedToolDriverModel(
    options: { readonly idleText?: string } = {},
): QueuedToolDriverModel {
    let pendingCall: ToolCallScript | undefined;
    const toolResults: QueuedToolDriverResult[] = [];
    const seenUserTexts: string[] = [];
    const idleText = options.idleText ?? "ok";

    const model = createScriptedModel((ctx) => {
        const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
        const last = messages.at(-1);

        if (last?.role === "user") {
            const content = last.content;
            const text =
                typeof content === "string"
                    ? content
                    : Array.isArray(content)
                      ? (content as { type?: string; text?: string }[])
                            .flatMap((p) =>
                                p.type === "text" && typeof p.text === "string" ? [p.text] : [],
                            )
                            .join("\n")
                      : "";

            seenUserTexts.push(text);
        }

        if (last?.role === "toolResult") {
            const content = Array.isArray(last.content)
                ? (last.content as { type?: string; text?: string }[])
                : [];
            const text = content
                .flatMap((part) =>
                    part.type === "text" && typeof part.text === "string" ? [part.text] : [],
                )
                .join("");

            toolResults.push({
                toolName: typeof last.toolName === "string" ? last.toolName : "",
                text,
                isError: last.isError === true,
            });

            return fauxAssistantMessage([fauxText("done")]);
        }

        if (pendingCall !== undefined) {
            const call = pendingCall;

            pendingCall = undefined;

            return fauxAssistantMessage(
                [fauxToolCall(call.name, call.arguments as { [key: string]: JsonValue })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText(idleText)]);
    });

    return {
        model,
        queueTool(call: ToolCallScript) {
            pendingCall = call;
        },
        lastResult() {
            return toolResults.at(-1);
        },
        allResults() {
            return toolResults;
        },
        seenUserTexts() {
            return seenUserTexts;
        },
    };
}

/** Submit a single tool turn against a Family A `QueuedToolDriverModel` and return its result. */
export async function invokeToolTurn(
    app: PocketApp,
    driver: QueuedToolDriverModel,
    user: User,
    conversationId: ConversationId,
    call: ToolCallScript,
): Promise<{ text: string; isError: boolean }> {
    await pollUntil(
        () => !app.isBusy(conversationId),
        `conversation ${String(conversationId)} idle before tool`,
    );
    const beforeCount = driver.allResults().length;
    const tag = crypto.randomUUID().slice(0, 8);

    driver.queueTool(call);
    const { submissionId } = await app.commands.submit(conversationId, user, {
        text: `invoke ${call.name} #${tag}`,
        requestId: `tool-turn-${tag}`,
    });

    await (await app.harness.submission(submissionId, BACKGROUND_CONTEXT))!.wait(
        BACKGROUND_CONTEXT,
    );
    await pollUntil(
        () => !app.isBusy(conversationId),
        `conversation ${String(conversationId)} idle`,
    );

    assert.equal(
        driver.allResults().length,
        beforeCount + 1,
        `expected tool ${call.name} to produce one tool result`,
    );

    const latest = driver.lastResult()!;

    return { text: latest.text, isError: latest.isError };
}

export interface TaggedToolDriverResult {
    readonly toolName: string;
    readonly text: string;
    readonly isError: boolean;
    readonly details?: unknown;
}

export interface TaggedToolDriverModel {
    readonly model: ScriptedModel;
    readonly seenPrompts: string[];
    queueTool(tag: string, call: ToolCallScript): string;
    resultFor(toolCallId: string): TaggedToolDriverResult | undefined;
    invoke(
        app: PocketApp,
        sessionId: ConversationId,
        user: User,
        call: ToolCallScript,
        promptPrefix?: string,
    ): Promise<TaggedToolDriverResult>;
    invokeExact(
        app: PocketApp,
        sessionId: ConversationId,
        user: User,
        call: ToolCallScript,
        exactText: string,
    ): Promise<TaggedToolDriverResult>;
}

/**
 * Family B tool-driver model (used by `peer-agent-sessions`, `remote-delegation-fidelity`,
 * `remote-delegation-intersection`): correlates queued tool calls by prompt tag and toolCallId
 * across concurrent turns and background steered messages.
 */
export function makeTaggedToolDriverModel(
    options: {
        readonly doneText?: string;
        readonly idleText?: string;
        readonly checkPendingBeforeToolResult?: boolean;
        readonly transformArgs?: (
            args: Record<string, unknown>,
            promptText: string,
        ) => Record<string, unknown>;
    } = {},
): TaggedToolDriverModel {
    const pendingByTag = new Map<string, { call: ToolCallScript; toolCallId: string }>();
    const resultsByCallId = new Map<string, TaggedToolDriverResult>();
    const seenPrompts: string[] = [];
    let callSeq = 0;
    const doneText = options.doneText ?? "tool-done";
    const idleText = options.idleText ?? "idle-reply";

    const model = createScriptedModel((ctx) => {
        const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
        const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
        const tail = messages.slice(lastAssistantIdx + 1);
        let sawToolResult = false;

        for (const msg of tail) {
            if (msg.role === "toolResult") {
                sawToolResult = true;
                const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";

                if (toolCallId !== "") {
                    resultsByCallId.set(toolCallId, {
                        toolName: typeof msg.toolName === "string" ? msg.toolName : "",
                        text: extractMessageText(msg),
                        isError: msg.isError === true,
                        details: msg.details,
                    });
                }
            }
        }

        if (sawToolResult && options.checkPendingBeforeToolResult !== true) {
            return fauxAssistantMessage([fauxText(doneText)]);
        }

        const promptText = tail
            .filter((m) => m.role === "user")
            .map((m) => extractMessageText(m))
            .join("\n");

        if (promptText !== "") {
            seenPrompts.push(promptText);

            for (const [tag, entry] of pendingByTag.entries()) {
                if (promptText.includes(tag)) {
                    pendingByTag.delete(tag);
                    const finalArgs =
                        options.transformArgs !== undefined
                            ? options.transformArgs(entry.call.arguments, promptText)
                            : entry.call.arguments;

                    return fauxAssistantMessage(
                        [
                            fauxToolCall(
                                entry.call.name,
                                finalArgs as { [key: string]: JsonValue },
                                {
                                    id: entry.toolCallId,
                                },
                            ),
                        ],
                        { stopReason: "toolUse" },
                    );
                }
            }
        }

        if (sawToolResult) {
            return fauxAssistantMessage([fauxText(doneText)]);
        }

        return fauxAssistantMessage([fauxText(idleText)]);
    });

    const invoke = async (
        app: PocketApp,
        sessionId: ConversationId,
        user: User,
        call: ToolCallScript,
        promptPrefix = "Execute",
    ): Promise<TaggedToolDriverResult> => {
        callSeq += 1;
        const tag = `[[CALL-${String(callSeq)}]]`;
        const toolCallId = `tc-${String(callSeq)}`;

        pendingByTag.set(tag, { call, toolCallId });
        const { submissionId } = await app.commands.submit(sessionId, user, {
            text: `${promptPrefix} ${tag}`,
            requestId: `req-call-${String(callSeq)}`,
        });

        await (await app.harness.submission(submissionId, BACKGROUND_CONTEXT))!.wait(
            BACKGROUND_CONTEXT,
        );
        await pollUntil(() => resultsByCallId.has(toolCallId), `tool result ${toolCallId}`, 10_000);

        return resultsByCallId.get(toolCallId)!;
    };

    const invokeExact = async (
        app: PocketApp,
        sessionId: ConversationId,
        user: User,
        call: ToolCallScript,
        exactText: string,
    ): Promise<TaggedToolDriverResult> => {
        callSeq += 1;
        const toolCallId = `tc-exact-${String(callSeq)}`;

        pendingByTag.set(exactText, { call, toolCallId });
        const { submissionId } = await app.commands.submit(sessionId, user, {
            text: exactText,
            requestId: `req-exact-${String(callSeq)}`,
        });

        await (await app.harness.submission(submissionId, BACKGROUND_CONTEXT))!.wait(
            BACKGROUND_CONTEXT,
        );
        await pollUntil(() => resultsByCallId.has(toolCallId), `tool result ${toolCallId}`, 10_000);

        return resultsByCallId.get(toolCallId)!;
    };

    return {
        model,
        seenPrompts,
        queueTool(tag: string, call: ToolCallScript): string {
            const toolCallId = `tc:${tag}`;

            pendingByTag.set(tag, { call, toolCallId });

            return toolCallId;
        },
        resultFor(toolCallId: string) {
            return resultsByCallId.get(toolCallId);
        },
        invoke,
        invokeExact,
    };
}

/** Submit a single tool turn against a Family B `TaggedToolDriverModel` and return its result. */
export async function invokeTaggedToolTurn(
    app: PocketApp,
    driver: TaggedToolDriverModel,
    user: User,
    conversationId: ConversationId,
    call: ToolCallScript,
): Promise<{ text: string; isError: boolean }> {
    await pollUntil(
        () => !app.isBusy(conversationId),
        `conversation ${String(conversationId)} idle before tool`,
    );
    const tag = crypto.randomUUID().slice(0, 8);
    const promptTag = `invoke ${call.name} #${tag}`;
    const toolCallId = driver.queueTool(promptTag, call);
    const { submissionId } = await app.commands.submit(conversationId, user, {
        text: promptTag,
        requestId: `tagged-tool-${tag}`,
    });

    await (await app.harness.submission(submissionId, BACKGROUND_CONTEXT))!.wait(
        BACKGROUND_CONTEXT,
    );
    await pollUntil(
        () => driver.resultFor(toolCallId) !== undefined && !app.isBusy(conversationId),
        `conversation ${String(conversationId)} idle with result for ${promptTag}`,
    );

    const latest = driver.resultFor(toolCallId);

    assert.ok(latest !== undefined, `expected tool ${call.name} to produce one tool result`);

    return { text: latest.text, isError: latest.isError };
}

// ---------------------------------------------------------------------------
// Shared PeerReportSender Test Harness
// ---------------------------------------------------------------------------

export interface FakeSourceController {
    readonly adapter: PeerReportSourceAdapter;
    emit(event: PeerReportSourceEvent): void;
    setEligible(sessionId: number, linkId: string, eligible: boolean): void;
    setActiveRuns(linkId: string, count: number): void;
    listenerCount(): number;
}

/** Create a controllable fake `PeerReportSourceAdapter` for `PeerReportSender` unit tests. */
export function createFakeSource(
    options: { readonly defaultActiveRuns?: number } = {},
): FakeSourceController {
    const listeners = new Set<(event: PeerReportSourceEvent) => void>();
    const ineligible = new Set<string>();
    const activeRuns = new Map<string, number>();
    const defaultActiveRuns = options.defaultActiveRuns ?? 0;

    return {
        adapter: {
            observe(listener) {
                listeners.add(listener);

                return () => {
                    listeners.delete(listener);
                };
            },
            isSessionEligibleForLink(sessionId, linkId) {
                return !ineligible.has(`${linkId}:${sessionId}`);
            },
            countActiveEligibleRuns(linkId) {
                return activeRuns.get(linkId) ?? defaultActiveRuns;
            },
        },
        emit(event) {
            for (const listener of [...listeners]) {
                listener(event);
            }
        },
        setEligible(sessionId, linkId, eligible) {
            const key = `${linkId}:${sessionId}`;

            if (eligible) {
                ineligible.delete(key);
            } else {
                ineligible.add(key);
            }
        },
        setActiveRuns(linkId, count) {
            activeRuns.set(linkId, count);
        },
        listenerCount: () => listeners.size,
    };
}

export interface RecordedReportWireCall {
    readonly request: PeerTransportRequest;
    readonly payload: PeerReportWirePayload;
    readonly nonce: string;
}

export interface AcceptedReportRecord {
    readonly endpoint: string;
    readonly payload: PeerReportStatusPayload;
    readonly nonce: string;
}

export interface StoredReportConfigSnapshot {
    readonly version: number;
    readonly localPeerId: string;
    readonly send: Readonly<
        Record<
            string,
            {
                readonly enabled: boolean;
                readonly endpoint: string;
                readonly epoch: string;
                readonly nextSeq: number;
            }
        >
    >;
}

export type ReportTransportHandler = (
    request: PeerTransportRequest,
    payload: PeerReportWirePayload,
    defaultReply: () => PeerTransportResponse,
) => Promise<PeerTransportResponse> | PeerTransportResponse;

export interface PeerReportHarness {
    readonly clock: FakeClockWithTimers;
    readonly dirA: string;
    readonly dirB: string;
    readonly peerDirB: string;
    readonly configPath: string;
    readonly serviceA: PeerService;
    readonly serviceB: PeerService;
    readonly linkId: string;
    readonly source: FakeSourceController;
    readonly wireCalls: RecordedReportWireCall[];
    readonly acceptedByA: AcceptedReportRecord[];
    readonly delivered: PeerReportDeliveryEvent[];
    setTransportHandler(fn: ReportTransportHandler | undefined): void;
    createSender(
        overrides?: Partial<ConstructorParameters<typeof PeerReportSender>[0]>,
    ): PeerReportSender;
    readStoredConfig(): StoredReportConfigSnapshot;
    dispose(): void;
}

/**
 * Create a paired in-memory `PeerService` (Home A <-> Worker B) harness for `PeerReportSender`
 * unit suites, with signed ack verification on A, controllable fake source/transport, and
 * deterministic virtual timers.
 */
export function createPeerReportHarness(
    options: {
        readonly tempDirPrefix?: string;
        readonly tempDirs?: string[];
        readonly ceiling?: PeerCeiling;
        readonly displayNameB?: string;
        readonly defaultActiveRuns?: number;
        readonly initialMs?: number;
        readonly senderDefaults?: Partial<ConstructorParameters<typeof PeerReportSender>[0]>;
    } = {},
): PeerReportHarness {
    const clock = createFakeClockWithTimers(options.initialMs);
    const prefix = options.tempDirPrefix ?? "pocket-reports-";
    const dirA = makeTempDir(`${prefix}a-`, options.tempDirs);
    const dirB = makeTempDir(`${prefix}b-`, options.tempDirs);
    const lifecycleListeners = new Set<(event: PeerLifecycleEvent) => void>();

    const serviceA = new PeerService({
        dataDir: dirA,
        displayName: "Home A",
        clock,
        timers: clock.serviceTimers,
    });
    const serviceB = new PeerService({
        dataDir: dirB,
        displayName: options.displayNameB ?? "Worker B",
        clock,
        timers: clock.serviceTimers,
        onLifecycleEvent(event: PeerLifecycleEvent) {
            for (const listener of [...lifecycleListeners]) {
                listener(event);
            }
        },
    });

    serviceA.enable();
    serviceB.enable();

    const ceiling = options.ceiling ?? ceilingFromPreset("orchestrate");
    const offer = serviceB.createPairingOffer({
        endpoint: "https://worker-b.tailnet.ts.net",
        ceiling,
    });
    const parsedPairing = parsePairingString(offer.pairingString);
    const pinnedB = pinPeerDescriptor(
        parseUntrustedDescriptor(serviceB.descriptor()),
        parsedPairing.fingerprint,
        clock,
    );
    const { rawBody: pairReqBytes, exchange } = serviceA.beginOutgoingPairing({
        parsedPairing,
        pinnedDescriptorB: pinnedB,
    });
    const redeemed = serviceB.redeemPairingOffer(pairReqBytes);
    const verifiedOnA = exchange.verifyResponse(redeemed.rawResponse, { clock });

    serviceA.saveOutgoingLink(verifiedOnA);

    const incomingOnB = serviceB.confirmPendingPairing(
        redeemed.pendingConfirmation.linkId,
        redeemed.pendingConfirmation.callerFingerprint,
    );
    const linkId = incomingOnB.linkId;
    const source = createFakeSource({ defaultActiveRuns: options.defaultActiveRuns });
    const wireCalls: RecordedReportWireCall[] = [];
    const acceptedByA: AcceptedReportRecord[] = [];
    const delivered: PeerReportDeliveryEvent[] = [];
    const seenReportIds = new Set<string>();

    const defaultAcceptOnA = (request: PeerTransportRequest): PeerTransportResponse => {
        const verified = serviceA.verifyOutgoingReportRequest({
            method: request.method,
            path: request.path,
            headers: request.headers,
            rawBody: request.rawBody,
        });
        const payload = parsePeerReportPayload(request.rawBody, {
            linkId: verified.link.linkId,
            senderPeerId: verified.link.peerId,
            receiverPeerId: serviceA.publicIdentity().id,
        });
        let disposition: PeerReportAckDisposition;

        if (payload.kind === "verify") {
            disposition = "verified";
        } else if (seenReportIds.has(payload.reportId)) {
            disposition = "duplicate";
        } else {
            seenReportIds.add(payload.reportId);
            acceptedByA.push({
                endpoint: request.endpoint.url,
                payload,
                nonce: verified.verified.nonce,
            });
            disposition = "accepted";
        }

        const ackBody = encodePeerReportAck({
            version: 1,
            ok: true,
            kind: payload.kind,
            linkId: payload.linkId,
            ...(payload.kind === "status" ? { reportId: payload.reportId } : {}),
            disposition,
            receivedAt: clock.now(),
        });
        const signed = serviceA.signOutgoingReportResponse({
            callerPeerId: verified.verified.callerPeerId,
            linkId: verified.verified.linkId,
            requestNonce: verified.verified.nonce,
            status: 200,
            rawBody: ackBody,
        });

        return {
            status: 200,
            headers: signed.headers,
            rawBody: ackBody,
        };
    };

    let customHandler: ReportTransportHandler | undefined;

    const transport: PeerTransport = {
        async send(request: PeerTransportRequest): Promise<PeerTransportResponse> {
            const payload = parsePeerReportPayload(request.rawBody);
            const rawNonce = request.headers[PEER_REQUEST_HEADER.nonce];
            const nonce = typeof rawNonce === "string" ? rawNonce : "";

            wireCalls.push({ request, payload, nonce });

            if (customHandler !== undefined) {
                return await customHandler(request, payload, () => defaultAcceptOnA(request));
            }

            return defaultAcceptOnA(request);
        },
    };

    const senders = new Set<PeerReportSender>();
    const peerDirB = join(dirB, PEER_STORAGE_DIR);
    const configPath = join(peerDirB, PEER_REPORTS_CONFIG_FILE);

    return {
        clock,
        dirA,
        dirB,
        peerDirB,
        configPath,
        serviceA,
        serviceB,
        linkId,
        source,
        wireCalls,
        acceptedByA,
        delivered,
        setTransportHandler(fn) {
            customHandler = fn;
        },
        createSender(overrides = {}) {
            const sender = new PeerReportSender({
                dataDir: dirB,
                service: serviceB,
                transport,
                source: source.adapter,
                clock,
                timers: clock.senderTimers,
                onDeliveryEvent(event) {
                    delivered.push(event);
                },
                ...options.senderDefaults,
                ...overrides,
            });
            const listener = (event: PeerLifecycleEvent) => sender.handleLifecycleEvent(event);

            lifecycleListeners.add(listener);
            senders.add(sender);

            const originalDispose = sender.dispose.bind(sender);

            sender.dispose = () => {
                lifecycleListeners.delete(listener);
                senders.delete(sender);
                originalDispose();
            };

            return sender;
        },
        readStoredConfig() {
            return JSON.parse(readFileSync(configPath, "utf8")) as StoredReportConfigSnapshot;
        },
        dispose() {
            for (const sender of [...senders]) {
                sender.dispose();
            }

            serviceA.dispose();
            serviceB.dispose();
        },
    };
}
