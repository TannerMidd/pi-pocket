/**
 * Owner-only HTTP route (`POST machines/:id/loopback-preview`) for explicit, single-shot remote
 * loopback port previews (`GET http://127.0.0.1:<port>/`).
 *
 * Enforces strict body allowlisting, live unscoped owner authority, OpenSSH support, machine and
 * host-key trust pinning, and mid-flight abort/invalidation handling without writing preview
 * content to audit logs, machine logs, session activity, transcripts, or model context.
 */
import { HttpError } from "../../errors.ts";
import { exposedError } from "../../extension-web.ts";
import type { ExtensionWeb } from "../../host.ts";
import { formatAddress } from "./address.ts";
import { HostKeyChangedError, HostKeyUnknownError } from "./connections.ts";
import type { RemoteMachinesRuntime } from "./runtime.ts";
import { MACHINE_ID } from "./ssh-config.ts";

const ALLOWED_BODY_KEYS: ReadonlySet<string> = new Set(["port", "confirmed", "request"]);
const LIVE_OWNER_REQUIRED_ERROR = "Only the live unscoped owner may preview remote loopback ports.";
const OWNER_AUTH_CHANGED_ERROR = "Owner authorization changed. Sign in again and retry.";
const UNSUPPORTED_SSH_ERROR =
    "OpenSSH 8.7 or newer is required because Pi Pocket's generated ssh_config uses KnownHostsCommand and ForkAfterAuthentication.";
const PREVIEW_NOT_READY_ERROR =
    "The machine is not ready or its host-key trust changed. Review the machine and try again.";
const PREVIEW_STATE_CHANGED_ERROR =
    "The machine or its host-key trust changed during the loopback preview. Review the machine and try again.";

export type LoopbackPreviewFailureKind =
    | "unavailable"
    | "redirect"
    | "oversized"
    | "compressed"
    | "active"
    | "non-text"
    | "unsupported"
    | "malformed"
    | "timeout"
    | "network";

export interface LoopbackPreviewSuccess {
    readonly ok: true;
    readonly machineId: string;
    readonly port: number;
    readonly request: string;
    readonly status: number;
    readonly statusText: string;
    readonly contentType: string | null;
    readonly bytes: number;
    readonly byteLimit: number;
    readonly body: string;
}

export interface LoopbackPreviewFailure {
    readonly ok: false;
    readonly kind: LoopbackPreviewFailureKind;
    readonly machineId: string;
    readonly port: number;
    readonly request: string;
    readonly reason: string;
    readonly status?: number;
    readonly statusText?: string;
    readonly contentType?: string;
    readonly byteLimit?: number;
}

export type LoopbackPreviewResult = LoopbackPreviewSuccess | LoopbackPreviewFailure;

export interface LoopbackPreviewRunOptions {
    readonly machineId: string;
    readonly port: number;
    readonly cwd: string;
    readonly platform?: string;
    readonly signal?: AbortSignal;
    readonly assertAuthorized: () => void;
}

export interface LoopbackPreviewRunner {
    preview(options: LoopbackPreviewRunOptions): Promise<LoopbackPreviewResult>;
    terminateMachine(machineId: string, reason?: string): void;
    terminateAll(reason?: string): void;
    activeCount(): number;
}

/**
 * Strictly validate the `POST machines/:id/loopback-preview` request body.
 *
 * Accepts only a plain JSON object with exact keys `port`, `confirmed` (`true`), and `request`
 * (`GET http://127.0.0.1:<port>/`). Any extra key or invalid field throws `HttpError(400, ...)`.
 */
export function validateLoopbackPreviewBody(body: unknown): {
    readonly port: number;
    readonly request: string;
} {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, "Loopback preview request body must be a JSON object.");
    }

    const proto = Object.getPrototypeOf(body);

    if (proto !== Object.prototype && proto !== null) {
        throw new HttpError(400, "Loopback preview request body must be a plain JSON object.");
    }

    const record = body as Record<string, unknown>;

    for (const key of Reflect.ownKeys(record)) {
        if (typeof key !== "string" || !ALLOWED_BODY_KEYS.has(key)) {
            throw new HttpError(
                400,
                "Unexpected loopback preview parameter. Only port, confirmed, and request are allowed.",
            );
        }
    }

    const port = record.port;

    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HttpError(400, "Port must be an integer between 1 and 65535.");
    }

    if (record.confirmed !== true) {
        throw new HttpError(
            400,
            "Explicit owner confirmation is required before previewing a remote loopback port.",
        );
    }

    const expectedRequest = `GET http://127.0.0.1:${port}/`;

    if (typeof record.request !== "string" || record.request !== expectedRequest) {
        throw new HttpError(400, `Preview request must be "${expectedRequest}".`);
    }

    return { port, request: expectedRequest };
}

/**
 * Register the owner-only `POST machines/:id/loopback-preview` route on `web`.
 */
export function registerLoopbackPreviewRoute(
    web: ExtensionWeb,
    runtime: RemoteMachinesRuntime,
    previewManager: LoopbackPreviewRunner,
    deps?: { readonly machineStamp?: (id: string) => string | undefined },
): () => void {
    const activeControllers = new Set<AbortController>();
    let disposed = false;

    web.route(
        "POST",
        "machines/:id/loopback-preview",
        async (request) => {
            const startedOwnerAuthGen = runtime.ownerAuthGeneration();
            let ownerAuthAborted = false;
            let machineInvalidated = false;

            const assertLiveOwner = (): void => {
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
            };

            assertLiveOwner();

            const id = request.params.id ?? "";

            if (!MACHINE_ID.test(id)) {
                throw web.error(400, "Invalid machine id.");
            }

            let port: number;

            try {
                ({ port } = validateLoopbackPreviewBody(request.body));
            } catch (error) {
                if (error instanceof HttpError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }

            const ssh = await runtime.sshVersion();

            if (ssh.state === "unsupported" || ssh.state === "missing") {
                throw web.error(400, ssh.advice ?? UNSUPPORTED_SSH_ERROR);
            }

            assertLiveOwner();

            const machine = await runtime.registry.get(id);

            if (machine === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            assertLiveOwner();

            const unavailable = runtime.provider.unavailable?.(formatAddress(id, "/"));

            if (unavailable !== undefined) {
                throw web.error(409, runtime.cleanText(unavailable));
            }

            const pinnedTrustToken = runtime.testTrustToken(id);
            const pinnedStamp = deps?.machineStamp?.(id);

            if (
                pinnedTrustToken === undefined ||
                (deps?.machineStamp !== undefined && pinnedStamp === undefined)
            ) {
                throw web.error(409, PREVIEW_NOT_READY_ERROR);
            }

            const assertAuthorizedAndPinned = (): void => {
                assertLiveOwner();

                if (
                    disposed ||
                    machineInvalidated ||
                    runtime.testTrustToken(id) !== pinnedTrustToken
                ) {
                    throw web.error(409, PREVIEW_STATE_CHANGED_ERROR);
                }

                if (deps?.machineStamp !== undefined && deps.machineStamp(id) !== pinnedStamp) {
                    throw web.error(409, PREVIEW_STATE_CHANGED_ERROR);
                }
            };

            const previewAbort = new AbortController();

            activeControllers.add(previewAbort);

            const onRequestAbort = (): void => {
                previewAbort.abort(request.signal.reason);
            };

            if (request.signal.aborted) {
                previewAbort.abort(request.signal.reason);
            } else {
                request.signal.addEventListener("abort", onRequestAbort, { once: true });
            }

            const unsubscribeOwnerAuth = runtime.onOwnerAuthChanged(() => {
                ownerAuthAborted = true;
                previewAbort.abort(web.error(401, OWNER_AUTH_CHANGED_ERROR));
            });

            const unsubscribeInvalidate = runtime.onMcpInvalidate((changedMachineId) => {
                if (changedMachineId === undefined || changedMachineId === id) {
                    machineInvalidated = true;
                    previewAbort.abort(web.error(409, PREVIEW_STATE_CHANGED_ERROR));
                }
            });

            let result: LoopbackPreviewResult;

            try {
                assertAuthorizedAndPinned();
                result = await previewManager.preview({
                    machineId: id,
                    port,
                    cwd: machine.platform?.home ?? "/",
                    ...(machine.platform?.platform === undefined
                        ? {}
                        : { platform: machine.platform.platform }),
                    signal: previewAbort.signal,
                    assertAuthorized: assertAuthorizedAndPinned,
                });
            } catch (error) {
                if (request.signal.aborted) {
                    throw error;
                }

                assertLiveOwner();

                if (error instanceof HttpError) {
                    throw web.error(error.status, runtime.cleanText(error.message));
                }

                if (error instanceof HostKeyChangedError) {
                    web.send("changed");

                    throw web.error(409, runtime.cleanText(error.message));
                }

                if (error instanceof HostKeyUnknownError) {
                    throw web.error(409, runtime.cleanText(error.message));
                }

                assertAuthorizedAndPinned();

                const exposed = exposedError(error);

                if (exposed !== undefined) {
                    throw web.error(exposed.status, runtime.cleanText(exposed.message));
                }

                const message = error instanceof Error ? error.message : String(error);
                const cleaned = runtime.cleanText(message);

                throw web.error(500, cleaned === "" ? "Remote loopback preview failed." : cleaned);
            } finally {
                activeControllers.delete(previewAbort);
                request.signal.removeEventListener("abort", onRequestAbort);
                unsubscribeOwnerAuth();
                unsubscribeInvalidate();
            }

            assertAuthorizedAndPinned();

            return result;
        },
        { access: "owner" },
    );

    return () => {
        disposed = true;

        for (const controller of activeControllers) {
            controller.abort(web.error(409, PREVIEW_STATE_CHANGED_ERROR));
        }

        activeControllers.clear();
    };
}
