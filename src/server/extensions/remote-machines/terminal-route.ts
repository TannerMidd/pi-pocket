/**
 * Owner-only HTTP routes (`POST machines/:id/terminal/{open,read,input,resize,close}`) for the
 * short-lived human SSH terminal panel.
 *
 * Enforces strict body allowlisting, live unscoped owner authority, OpenSSH support, machine and
 * host-key trust pinning, M5 busy protection on open, and mid-flight abort/invalidation handling
 * without writing terminal output, input, capabilities, or session IDs to audit logs, machine logs,
 * session activity, transcripts, or broadcast events.
 */
import { HttpError } from "../../errors.ts";
import { exposedError } from "../../extension-web.ts";
import type { ExtensionWeb, WebHandler } from "../../host.ts";
import { formatAddress } from "./address.ts";
import { HostKeyChangedError, HostKeyUnknownError } from "./connections.ts";
import type { StoredMachine } from "./registry.ts";
import type { RemoteMachinesRuntime } from "./runtime.ts";
import { MACHINE_ID } from "./ssh-config.ts";

const OPEN_BODY_KEYS: ReadonlySet<string> = new Set(["confirmed", "cols", "rows"]);
const READ_BODY_KEYS: ReadonlySet<string> = new Set([
    "sessionId",
    "capability",
    "afterSeq",
    "waitMs",
]);
const INPUT_BODY_KEYS: ReadonlySet<string> = new Set(["sessionId", "capability", "data"]);
const RESIZE_BODY_KEYS: ReadonlySet<string> = new Set(["sessionId", "capability", "cols", "rows"]);
const CLOSE_BODY_KEYS: ReadonlySet<string> = new Set(["sessionId", "capability"]);

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MIN_COLS = 20;
const MAX_COLS = 200;
const MIN_ROWS = 5;
const MAX_ROWS = 60;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_CAPABILITY_LENGTH = 256;
const MAX_READ_WAIT_MS = 5_000;
const MAX_INPUT_BYTES = 4_096;

const LIVE_OWNER_REQUIRED_ERROR = "Only the live unscoped owner may use a remote terminal.";
const OWNER_AUTH_CHANGED_ERROR = "Owner authorization changed. Sign in again and retry.";
const UNSUPPORTED_SSH_ERROR =
    "OpenSSH 8.7 or newer is required because Pi Pocket's generated ssh_config uses KnownHostsCommand and ForkAfterAuthentication.";
const TERMINAL_NOT_READY_ERROR =
    "The machine is not ready or its host-key trust changed. Review the machine and try again.";
const TERMINAL_STATE_CHANGED_ERROR =
    "The machine or its host-key trust changed while using the terminal. Review the machine and try again.";
const MACHINE_BUSY_ERROR =
    "A Pi session or remote command is currently running on this machine. Wait for it or stop it before opening a terminal.";

export interface TerminalPublicLimits {
    readonly maxInputBytes: number;
    readonly maxOutputBytes: number;
    readonly idleTimeoutMs: number;
    readonly minCols: number;
    readonly maxCols: number;
    readonly minRows: number;
    readonly maxRows: number;
}

export interface TerminalOpenRequest {
    readonly machineId: string;
    readonly ownerId: string;
    readonly pinKey: string;
    readonly cwd: string;
    readonly platform?: string;
    readonly cols: number;
    readonly rows: number;
    readonly signal?: AbortSignal;
    readonly assertAuthorized: () => void;
}

export type TerminalOpenResult =
    | {
          readonly ok: true;
          readonly machineId: string;
          readonly sessionId: string;
          readonly capability: string;
          readonly cwd: string;
          readonly cols: number;
          readonly rows: number;
          readonly output: string;
          readonly nextSeq: number;
          readonly truncated: boolean;
          readonly closed: boolean;
          readonly exitCode?: number;
          readonly closeReason?: string;
          readonly limits: TerminalPublicLimits;
      }
    | {
          readonly ok: false;
          readonly kind: "unavailable";
          readonly machineId: string;
          readonly reason: string;
      };

export interface TerminalSessionAuth {
    readonly machineId: string;
    readonly ownerId: string;
    readonly pinKey: string;
    readonly sessionId: string;
    readonly capability: string;
    readonly assertAuthorized: () => void;
}

export interface TerminalReadRequest extends TerminalSessionAuth {
    readonly afterSeq: number;
    readonly waitMs: number;
    readonly signal?: AbortSignal;
}

export interface TerminalReadResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly output: string;
    readonly nextSeq: number;
    readonly truncated: boolean;
    readonly closed: boolean;
    readonly exitCode?: number;
    readonly closeReason?: string;
}

export interface TerminalInputRequest extends TerminalSessionAuth {
    readonly data: string;
}

export interface TerminalInputResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly acceptedBytes: number;
}

export interface TerminalResizeRequest extends TerminalSessionAuth {
    readonly cols: number;
    readonly rows: number;
}

export interface TerminalResizeResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly cols: number;
    readonly rows: number;
}

export interface TerminalCloseResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly closed: true;
}

export interface RemoteTerminalRunner {
    open(request: TerminalOpenRequest): Promise<TerminalOpenResult>;
    read(request: TerminalReadRequest): Promise<TerminalReadResult>;
    writeInput(request: TerminalInputRequest): Promise<TerminalInputResult> | TerminalInputResult;
    resize(request: TerminalResizeRequest): Promise<TerminalResizeResult> | TerminalResizeResult;
    close(request: TerminalSessionAuth): Promise<TerminalCloseResult> | TerminalCloseResult;
    hasActiveMachine(machineId: string): boolean;
    terminateMachine(machineId: string, reason?: string): void;
    terminateActive(reason?: string): void;
    terminateAll(reason?: string): void;
    activeCount(): number;
}

/**
 * Derive a deterministic pin key binding a terminal session to its live owner, owner auth
 * generation, host-key trust token, and optional machine configuration stamp.
 */
export function makeTerminalPinKey(
    ownerId: string,
    ownerAuthGen: number,
    trustToken: string,
    machineStamp?: string,
): string {
    return JSON.stringify([ownerId, ownerAuthGen, trustToken, machineStamp ?? null]);
}

function assertPlainObjectWithAllowedKeys(
    body: unknown,
    allowedKeys: ReadonlySet<string>,
    label: string,
): Record<string, unknown> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, `${label} request body must be a JSON object.`);
    }

    const proto = Object.getPrototypeOf(body);

    if (proto !== Object.prototype && proto !== null) {
        throw new HttpError(400, `${label} request body must be a plain JSON object.`);
    }

    const record = body as Record<string, unknown>;

    for (const key of Reflect.ownKeys(record)) {
        if (typeof key !== "string" || !allowedKeys.has(key)) {
            throw new HttpError(400, `Unexpected ${label.toLowerCase()} parameter.`);
        }
    }

    return record;
}

function parseIntegerInRange(value: unknown, name: string, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new HttpError(400, `${name} must be an integer between ${min} and ${max}.`);
    }

    return value;
}

function parseSessionCredentials(record: Record<string, unknown>): {
    readonly sessionId: string;
    readonly capability: string;
} {
    const sessionId = record.sessionId;

    if (
        typeof sessionId !== "string" ||
        sessionId.trim().length === 0 ||
        sessionId.length > MAX_SESSION_ID_LENGTH
    ) {
        throw new HttpError(
            400,
            `sessionId must be a non-empty string of at most ${MAX_SESSION_ID_LENGTH} characters.`,
        );
    }

    const capability = record.capability;

    if (
        typeof capability !== "string" ||
        capability.trim().length === 0 ||
        capability.length > MAX_CAPABILITY_LENGTH
    ) {
        throw new HttpError(
            400,
            `capability must be a non-empty string of at most ${MAX_CAPABILITY_LENGTH} characters.`,
        );
    }

    return { sessionId, capability };
}

/**
 * Strictly validate the `POST machines/:id/terminal/open` request body.
 */
export function validateTerminalOpenBody(body: unknown): {
    readonly cols: number;
    readonly rows: number;
} {
    const record = assertPlainObjectWithAllowedKeys(body, OPEN_BODY_KEYS, "Terminal open");

    if (record.confirmed !== true) {
        throw new HttpError(
            400,
            "Explicit owner confirmation is required before opening a remote terminal.",
        );
    }

    const cols =
        record.cols === undefined
            ? DEFAULT_COLS
            : parseIntegerInRange(record.cols, "cols", MIN_COLS, MAX_COLS);
    const rows =
        record.rows === undefined
            ? DEFAULT_ROWS
            : parseIntegerInRange(record.rows, "rows", MIN_ROWS, MAX_ROWS);

    return { cols, rows };
}

/**
 * Strictly validate the `POST machines/:id/terminal/read` request body.
 */
export function validateTerminalReadBody(body: unknown): {
    readonly sessionId: string;
    readonly capability: string;
    readonly afterSeq: number;
    readonly waitMs: number;
} {
    const record = assertPlainObjectWithAllowedKeys(body, READ_BODY_KEYS, "Terminal read");
    const { sessionId, capability } = parseSessionCredentials(record);

    let afterSeq = 0;

    if (record.afterSeq !== undefined) {
        if (
            typeof record.afterSeq !== "number" ||
            !Number.isSafeInteger(record.afterSeq) ||
            record.afterSeq < 0
        ) {
            throw new HttpError(400, "afterSeq must be a non-negative integer.");
        }

        afterSeq = record.afterSeq;
    }

    const waitMs =
        record.waitMs === undefined
            ? 0
            : parseIntegerInRange(record.waitMs, "waitMs", 0, MAX_READ_WAIT_MS);

    return { sessionId, capability, afterSeq, waitMs };
}

/**
 * Strictly validate the `POST machines/:id/terminal/input` request body.
 */
export function validateTerminalInputBody(body: unknown): {
    readonly sessionId: string;
    readonly capability: string;
    readonly data: string;
} {
    const record = assertPlainObjectWithAllowedKeys(body, INPUT_BODY_KEYS, "Terminal input");
    const { sessionId, capability } = parseSessionCredentials(record);
    const data = record.data;

    if (typeof data !== "string" || data.length === 0) {
        throw new HttpError(400, "data must be a non-empty string.");
    }

    if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
        throw new HttpError(413, `Terminal input exceeds the ${MAX_INPUT_BYTES}-byte limit.`);
    }

    return { sessionId, capability, data };
}

/**
 * Strictly validate the `POST machines/:id/terminal/resize` request body.
 */
export function validateTerminalResizeBody(body: unknown): {
    readonly sessionId: string;
    readonly capability: string;
    readonly cols: number;
    readonly rows: number;
} {
    const record = assertPlainObjectWithAllowedKeys(body, RESIZE_BODY_KEYS, "Terminal resize");
    const { sessionId, capability } = parseSessionCredentials(record);
    const cols = parseIntegerInRange(record.cols, "cols", MIN_COLS, MAX_COLS);
    const rows = parseIntegerInRange(record.rows, "rows", MIN_ROWS, MAX_ROWS);

    return { sessionId, capability, cols, rows };
}

/**
 * Strictly validate the `POST machines/:id/terminal/close` request body.
 */
export function validateTerminalCloseBody(body: unknown): {
    readonly sessionId: string;
    readonly capability: string;
} {
    const record = assertPlainObjectWithAllowedKeys(body, CLOSE_BODY_KEYS, "Terminal close");

    return parseSessionCredentials(record);
}

interface PinnedRouteContext {
    readonly machineId: string;
    readonly ownerId: string;
    readonly pinKey: string;
    readonly machine: StoredMachine;
    readonly signal: AbortSignal;
    readonly assertAuthorized: () => void;
}

/**
 * Register the owner-only `POST machines/:id/terminal/{open,read,input,resize,close}` routes on
 * `web`.
 */
export function registerTerminalRoutes(
    web: ExtensionWeb,
    runtime: RemoteMachinesRuntime,
    terminalManager: RemoteTerminalRunner,
    deps?: { readonly machineStamp?: (id: string) => string | undefined },
): () => void {
    const activeControllers = new Set<AbortController>();
    let disposed = false;

    const handlePinnedRoute = async <TBody, TResult>(
        request: Parameters<WebHandler>[0],
        options: {
            readonly validate: (body: unknown) => TBody;
            readonly checkSsh?: boolean;
            readonly checkAvailable?: boolean;
            readonly checkBusy?: boolean;
            readonly fallbackError: string;
            readonly run: (ctx: PinnedRouteContext, parsed: TBody) => Promise<TResult>;
        },
    ): Promise<TResult> => {
        const startedOwnerAuthGen = runtime.ownerAuthGeneration();
        let ownerAuthAborted = false;
        let machineInvalidated = false;

        const assertLiveOwner = (): { readonly id: string; readonly role: "owner" } => {
            request.signal.throwIfAborted();

            const user = request.user as
                | {
                      readonly id?: unknown;
                      readonly role?: unknown;
                      readonly sessions?: unknown;
                  }
                | undefined;

            if (
                user === undefined ||
                user === null ||
                typeof user.id !== "string" ||
                user.id === "" ||
                user.role !== "owner" ||
                user.sessions !== undefined
            ) {
                throw web.error(403, LIVE_OWNER_REQUIRED_ERROR);
            }

            if (
                ownerAuthAborted ||
                !runtime.isLiveUnscopedOwner(
                    user as {
                        readonly id: string;
                        readonly role: string;
                        readonly sessions?: unknown;
                    },
                ) ||
                runtime.ownerAuthGeneration() !== startedOwnerAuthGen
            ) {
                throw web.error(401, OWNER_AUTH_CHANGED_ERROR);
            }

            return { id: user.id, role: "owner" };
        };

        const liveOwner = assertLiveOwner();
        const id = request.params.id ?? "";

        if (!MACHINE_ID.test(id)) {
            throw web.error(400, "Invalid machine id.");
        }

        let parsed: TBody;

        try {
            parsed = options.validate(request.body);
        } catch (error) {
            if (error instanceof HttpError) {
                throw web.error(error.status, error.message);
            }

            throw error;
        }

        if (options.checkSsh === true) {
            const ssh = await runtime.sshVersion();

            if (ssh.state === "unsupported" || ssh.state === "missing") {
                throw web.error(400, ssh.advice ?? UNSUPPORTED_SSH_ERROR);
            }

            assertLiveOwner();
        }

        const machine = await runtime.registry.get(id);

        if (machine === undefined) {
            throw web.error(404, `Machine "${id}" not found.`);
        }

        assertLiveOwner();

        if (options.checkAvailable !== false) {
            const unavailable = runtime.provider.unavailable?.(formatAddress(id, "/"));

            if (unavailable !== undefined) {
                throw web.error(409, runtime.cleanText(unavailable));
            }
        }

        const pinnedTrustToken = runtime.testTrustToken(id);
        const pinnedStamp = deps?.machineStamp?.(id);

        if (
            pinnedTrustToken === undefined ||
            (deps?.machineStamp !== undefined && pinnedStamp === undefined)
        ) {
            throw web.error(409, TERMINAL_NOT_READY_ERROR);
        }

        if (options.checkBusy === true && runtime.hasBusySession(id)) {
            throw web.error(409, MACHINE_BUSY_ERROR);
        }

        const pinKey = makeTerminalPinKey(
            liveOwner.id,
            startedOwnerAuthGen,
            pinnedTrustToken,
            pinnedStamp,
        );

        const assertAuthorizedAndPinned = (): void => {
            assertLiveOwner();

            if (disposed || machineInvalidated || runtime.testTrustToken(id) !== pinnedTrustToken) {
                throw web.error(409, TERMINAL_STATE_CHANGED_ERROR);
            }

            if (deps?.machineStamp !== undefined && deps.machineStamp(id) !== pinnedStamp) {
                throw web.error(409, TERMINAL_STATE_CHANGED_ERROR);
            }
        };

        const routeAbort = new AbortController();

        activeControllers.add(routeAbort);

        const onRequestAbort = (): void => {
            routeAbort.abort(request.signal.reason);
        };

        if (request.signal.aborted) {
            routeAbort.abort(request.signal.reason);
        } else {
            request.signal.addEventListener("abort", onRequestAbort, { once: true });
        }

        const unsubscribeOwnerAuth = runtime.onOwnerAuthChanged(() => {
            ownerAuthAborted = true;
            routeAbort.abort(web.error(401, OWNER_AUTH_CHANGED_ERROR));
        });

        const unsubscribeInvalidate = runtime.onMcpInvalidate((changedMachineId) => {
            if (changedMachineId === undefined || changedMachineId === id) {
                machineInvalidated = true;
                routeAbort.abort(web.error(409, TERMINAL_STATE_CHANGED_ERROR));
            }
        });

        let result: TResult;
        let releaseTerminalOpen: (() => void) | undefined;

        try {
            assertAuthorizedAndPinned();

            if (options.checkBusy === true && typeof runtime.tryBeginTerminalOpen === "function") {
                releaseTerminalOpen = runtime.tryBeginTerminalOpen(id);

                if (releaseTerminalOpen === undefined) {
                    throw web.error(409, MACHINE_BUSY_ERROR);
                }
            }

            result = await options.run(
                {
                    machineId: id,
                    ownerId: liveOwner.id,
                    pinKey,
                    machine,
                    signal: routeAbort.signal,
                    assertAuthorized: assertAuthorizedAndPinned,
                },
                parsed,
            );
        } catch (error) {
            if (request.signal.aborted) {
                throw error;
            }

            assertLiveOwner();

            if (error instanceof HostKeyChangedError) {
                web.send("changed");

                throw web.error(409, runtime.cleanText(error.message));
            }

            if (error instanceof HostKeyUnknownError) {
                throw web.error(409, runtime.cleanText(error.message));
            }

            assertAuthorizedAndPinned();

            if (error instanceof HttpError) {
                throw web.error(error.status, runtime.cleanText(error.message));
            }

            const exposed = exposedError(error);

            if (exposed !== undefined) {
                throw web.error(exposed.status, runtime.cleanText(exposed.message));
            }

            const message = error instanceof Error ? error.message : String(error);
            const cleaned = runtime.cleanText(message);

            throw web.error(500, cleaned === "" ? options.fallbackError : cleaned);
        } finally {
            releaseTerminalOpen?.();
            activeControllers.delete(routeAbort);
            request.signal.removeEventListener("abort", onRequestAbort);
            unsubscribeOwnerAuth();
            unsubscribeInvalidate();
        }

        assertAuthorizedAndPinned();

        return result;
    };

    web.route(
        "POST",
        "machines/:id/terminal/open",
        (request) =>
            handlePinnedRoute(request, {
                validate: validateTerminalOpenBody,
                checkSsh: true,
                checkAvailable: true,
                checkBusy: true,
                fallbackError: "Remote terminal open failed.",
                run: (ctx, { cols, rows }) =>
                    terminalManager.open({
                        machineId: ctx.machineId,
                        ownerId: ctx.ownerId,
                        pinKey: ctx.pinKey,
                        cwd: ctx.machine.platform?.home ?? "/",
                        ...(ctx.machine.platform?.platform === undefined
                            ? {}
                            : { platform: ctx.machine.platform.platform }),
                        cols,
                        rows,
                        signal: ctx.signal,
                        assertAuthorized: ctx.assertAuthorized,
                    }),
            }),
        { access: "owner" },
    );

    web.route(
        "POST",
        "machines/:id/terminal/read",
        (request) =>
            handlePinnedRoute(request, {
                validate: validateTerminalReadBody,
                checkAvailable: true,
                fallbackError: "Remote terminal read failed.",
                run: (ctx, { sessionId, capability, afterSeq, waitMs }) =>
                    terminalManager.read({
                        machineId: ctx.machineId,
                        ownerId: ctx.ownerId,
                        pinKey: ctx.pinKey,
                        sessionId,
                        capability,
                        afterSeq,
                        waitMs,
                        signal: ctx.signal,
                        assertAuthorized: ctx.assertAuthorized,
                    }),
            }),
        { access: "owner" },
    );

    web.route(
        "POST",
        "machines/:id/terminal/input",
        (request) =>
            handlePinnedRoute(request, {
                validate: validateTerminalInputBody,
                checkAvailable: true,
                fallbackError: "Remote terminal input failed.",
                run: async (ctx, { sessionId, capability, data }) =>
                    terminalManager.writeInput({
                        machineId: ctx.machineId,
                        ownerId: ctx.ownerId,
                        pinKey: ctx.pinKey,
                        sessionId,
                        capability,
                        data,
                        assertAuthorized: ctx.assertAuthorized,
                    }),
            }),
        { access: "owner" },
    );

    web.route(
        "POST",
        "machines/:id/terminal/resize",
        (request) =>
            handlePinnedRoute(request, {
                validate: validateTerminalResizeBody,
                checkAvailable: true,
                fallbackError: "Remote terminal resize failed.",
                run: async (ctx, { sessionId, capability, cols, rows }) =>
                    terminalManager.resize({
                        machineId: ctx.machineId,
                        ownerId: ctx.ownerId,
                        pinKey: ctx.pinKey,
                        sessionId,
                        capability,
                        cols,
                        rows,
                        assertAuthorized: ctx.assertAuthorized,
                    }),
            }),
        { access: "owner" },
    );

    web.route(
        "POST",
        "machines/:id/terminal/close",
        (request) =>
            handlePinnedRoute(request, {
                validate: validateTerminalCloseBody,
                checkAvailable: false,
                fallbackError: "Remote terminal close failed.",
                run: async (ctx, { sessionId, capability }) =>
                    terminalManager.close({
                        machineId: ctx.machineId,
                        ownerId: ctx.ownerId,
                        pinKey: ctx.pinKey,
                        sessionId,
                        capability,
                        assertAuthorized: ctx.assertAuthorized,
                    }),
            }),
        { access: "owner" },
    );

    return () => {
        disposed = true;

        for (const controller of activeControllers) {
            controller.abort(web.error(409, TERMINAL_STATE_CHANGED_ERROR));
        }

        activeControllers.clear();
    };
}
