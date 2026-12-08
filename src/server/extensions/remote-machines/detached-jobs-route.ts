/**
 * Owner-only HTTP routes for allowlisted detached named jobs (Linux `systemd --user` services):
 * `GET/POST machines/:id/jobs`, `DELETE machines/:id/jobs/:jobId`, and
 * `POST machines/:id/jobs/:jobId/{status,start,stop}`.
 */
import { HttpError } from "../../errors.ts";
import { exposedError } from "../../extension-web.ts";
import type { ExtensionWeb, WebHandler } from "../../host.ts";
import { formatAddress } from "./address.ts";
import { HostKeyChangedError, HostKeyUnknownError } from "./connections.ts";
import {
    type AddDetachedJobInput,
    DETACHED_JOB_ID,
    MachineRegistryError,
    type StoredDetachedJob,
    type StoredMachine,
    validateDetachedJobUnit,
} from "./registry.ts";
import type { RemoteMachinesRuntime } from "./runtime.ts";
import { MACHINE_ID } from "./ssh-config.ts";

const STATUS_BODY_KEYS: ReadonlySet<string> = new Set(["machineId", "unit"]);
const ACTION_BODY_KEYS: ReadonlySet<string> = new Set(["confirmed", "machineId", "unit", "action"]);
const LIVE_OWNER_ERROR = "Only the live unscoped owner may manage remote detached jobs.";
const AUTH_CHANGED_ERROR = "Owner authorization changed. Sign in again and retry.";
const UNSUPPORTED_SSH_ERROR =
    "OpenSSH 8.7 or newer is required because Pi Pocket's generated ssh_config uses KnownHostsCommand and ForkAfterAuthentication.";
const NOT_READY_ERROR =
    "The machine is not ready or its host-key trust changed. Review the machine and try again.";
const STATE_CHANGED_ERROR =
    "The machine, host-key trust, or job configuration changed. Refresh and try again.";
const PLATFORM_UNAVAILABLE: Readonly<Record<string, string>> = {
    darwin: "Detached named jobs require Linux systemd user services; macOS launchd is not supported.",
    win32: "Detached named jobs require Linux systemd user services; Windows is not supported.",
    android:
        "Detached named jobs require Linux systemd user services; Android/Termux lacks a systemd user manager.",
};

export type DetachedJobActiveState =
    | "active"
    | "inactive"
    | "activating"
    | "deactivating"
    | "failed"
    | "reloading"
    | "maintenance"
    | "unknown";
export type DetachedJobLoadState =
    "loaded" | "not-found" | "masked" | "bad-setting" | "error" | "stub" | "unknown";
export type DetachedJobAction = "status" | "start" | "stop";
export type DetachedJobFailureKind =
    | "unavailable"
    | "not-found"
    | "alias-rejected"
    | "invalid-unit"
    | "failed"
    | "uncertain"
    | "timeout"
    | "network";

export interface DetachedJobStatusSnapshot {
    readonly unit: string;
    readonly manager: "systemd-user";
    readonly loadState: DetachedJobLoadState;
    readonly activeState: DetachedJobActiveState;
    readonly subState: string;
    readonly result: string;
    readonly invocationId: string | null;
    readonly observedAt: number;
}

export interface DetachedJobSuccess {
    readonly ok: true;
    readonly action: DetachedJobAction;
    readonly machineId: string;
    readonly jobId: string;
    readonly unit: string;
    readonly freshness: "live";
    readonly status: DetachedJobStatusSnapshot;
    readonly note?: string;
}

export interface DetachedJobFailure {
    readonly ok: false;
    readonly action: DetachedJobAction;
    readonly kind: DetachedJobFailureKind;
    readonly machineId: string;
    readonly jobId: string;
    readonly unit: string;
    readonly freshness: "unknown";
    readonly reason: string;
    readonly lastKnown: DetachedJobStatusSnapshot | null;
    readonly retrySafe: boolean;
}

export type DetachedJobResult = DetachedJobSuccess | DetachedJobFailure;

export interface DetachedJobRunOptions {
    readonly machineId: string;
    readonly jobId: string;
    readonly unit: string;
    readonly cwd: string;
    readonly platform?: string;
    readonly trustToken: string;
    readonly signal?: AbortSignal;
    readonly assertAuthorized: () => void;
}

export interface DetachedJobsRunner {
    status(options: DetachedJobRunOptions): Promise<DetachedJobResult>;
    start(options: DetachedJobRunOptions): Promise<DetachedJobResult>;
    stop(options: DetachedJobRunOptions): Promise<DetachedJobResult>;
    getLastKnown(
        machineId: string,
        jobId: string,
        unit: string,
        trustToken: string,
    ): DetachedJobStatusSnapshot | null;
    clearJob(machineId: string, jobId: string, reason?: string): void;
    terminateMachine(machineId: string, reason?: string): void;
    terminateActive(reason?: string): void;
    terminateAll(reason?: string): void;
    activeCount(): number;
}

function assertPlainKeys(
    body: unknown,
    allowed: ReadonlySet<string>,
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
        if (typeof key !== "string" || !allowed.has(key)) {
            throw new HttpError(400, `Unexpected ${label.toLowerCase()} parameter.`);
        }
    }

    return record;
}

function validateMachineAndUnit(
    record: Record<string, unknown>,
    expectedMachineId: string,
    expectedUnit: string,
): { readonly machineId: string; readonly unit: string } {
    if (typeof record.machineId !== "string" || !MACHINE_ID.test(record.machineId)) {
        throw new HttpError(400, "machineId must be a valid machine identifier.");
    }

    if (record.machineId !== expectedMachineId) {
        throw new HttpError(400, "machineId does not match the requested machine.");
    }

    const unit = validateDetachedJobUnit(record.unit);

    if (unit !== expectedUnit) {
        throw new HttpError(
            409,
            "Stored job unit no longer matches the request. Refresh the jobs list and try again.",
        );
    }

    return { machineId: expectedMachineId, unit };
}

/** Validate `POST machines/:id/jobs/:jobId/status` (`machineId` and `unit` only). */
export function validateDetachedJobStatusBody(
    body: unknown,
    expectedMachineId: string,
    expectedUnit: string,
): { readonly machineId: string; readonly unit: string } {
    return validateMachineAndUnit(
        assertPlainKeys(body, STATUS_BODY_KEYS, "Job status"),
        expectedMachineId,
        expectedUnit,
    );
}

/** Validate `POST machines/:id/jobs/:jobId/{start,stop}` (`confirmed`, `machineId`, `unit`, `action`). */
export function validateDetachedJobActionBody(
    body: unknown,
    expectedMachineId: string,
    expectedUnit: string,
    expectedAction: "start" | "stop",
): {
    readonly confirmed: true;
    readonly machineId: string;
    readonly unit: string;
    readonly action: "start" | "stop";
} {
    const record = assertPlainKeys(body, ACTION_BODY_KEYS, "Job action");

    if (record.confirmed !== true) {
        throw new HttpError(400, `Explicit owner confirmation is required to ${expectedAction}.`);
    }

    if (record.action !== expectedAction) {
        throw new HttpError(400, `Job action must be "${expectedAction}".`);
    }

    const { machineId, unit } = validateMachineAndUnit(record, expectedMachineId, expectedUnit);

    return { confirmed: true, machineId, unit, action: expectedAction };
}

function actorOf(
    request: Parameters<WebHandler>[0],
): { readonly id: string; readonly name: string } | undefined {
    const user = request.user as { readonly id?: unknown; readonly name?: unknown } | undefined;

    if (
        typeof user?.id === "string" &&
        user.id !== "" &&
        typeof user.name === "string" &&
        user.name !== ""
    ) {
        return { id: user.id, name: user.name };
    }

    return undefined;
}

function matchesJob(machine: StoredMachine | undefined, pinned: StoredDetachedJob): boolean {
    if (machine === undefined || !machine.enabled) {
        return false;
    }

    const current = (machine.detachedJobs ?? []).find((entry) => entry.id === pinned.id);

    return (
        current !== undefined && current.manager === pinned.manager && current.unit === pinned.unit
    );
}

/** Register the 6 owner-only detached named job routes on `web`. */
export function registerDetachedJobsRoutes(
    web: ExtensionWeb,
    runtime: RemoteMachinesRuntime,
    jobsManager: DetachedJobsRunner,
    deps?: { readonly machineStamp?: (id: string) => string | undefined },
): () => void {
    const activeOps = new Set<{ machineId: string; jobId: string; abort: () => void }>();
    let disposed = false;

    const ownerGuard = (request: Parameters<WebHandler>[0]) => {
        const startGen = runtime.ownerAuthGeneration();
        let authAborted = false;

        const assertLiveOwner = (): void => {
            request.signal.throwIfAborted();

            const user = request.user as
                | { readonly id?: unknown; readonly role?: unknown; readonly sessions?: unknown }
                | undefined;

            if (
                user === undefined ||
                user === null ||
                user.role !== "owner" ||
                user.sessions !== undefined
            ) {
                throw web.error(403, LIVE_OWNER_ERROR);
            }

            if (
                authAborted ||
                !runtime.isLiveUnscopedOwner(
                    user as {
                        readonly id: string;
                        readonly role: string;
                        readonly sessions?: unknown;
                    },
                ) ||
                runtime.ownerAuthGeneration() !== startGen
            ) {
                throw web.error(401, AUTH_CHANGED_ERROR);
            }
        };

        return {
            assertLiveOwner,
            markAuthAborted: () => {
                authAborted = true;
            },
        };
    };

    const requireId = (raw: string | undefined, pattern: RegExp, label: string): string => {
        const value = raw ?? "";

        if (!pattern.test(value)) {
            throw web.error(400, `Invalid ${label}.`);
        }

        return value;
    };

    const mapHttpError = (error: unknown): never => {
        if (error instanceof MachineRegistryError || error instanceof HttpError) {
            throw web.error(error.status, runtime.cleanText(error.message));
        }

        throw error;
    };

    const currentMachineSync = (id: string): StoredMachine | undefined | null => {
        if (typeof runtime.registry.getSync === "function") {
            return runtime.registry.getSync(id);
        }

        return typeof runtime.machinesSnapshot === "function"
            ? runtime.machinesSnapshot().get(id)
            : null;
    };

    // 1. GET machines/:id/jobs (local registry + in-memory lastKnown only; zero SSH)
    web.route(
        "GET",
        "machines/:id/jobs",
        async (request) => {
            const { assertLiveOwner } = ownerGuard(request);

            assertLiveOwner();

            const id = requireId(request.params.id, MACHINE_ID, "machine id");
            const machine = await runtime.registry.get(id);

            assertLiveOwner();

            if (machine === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            const platform = machine.platform?.platform;
            const supported = platform === undefined || platform === "linux";
            const unavailableReason = supported
                ? null
                : (PLATFORM_UNAVAILABLE[platform] ??
                  `Detached named jobs require Linux systemd user services; ${platform} is not supported.`);
            const trustToken = runtime.testTrustToken(id);
            const jobs = (machine.detachedJobs ?? []).map((job) => {
                const lastKnown =
                    trustToken === undefined
                        ? null
                        : jobsManager.getLastKnown(id, job.id, job.unit, trustToken);

                return {
                    ...job,
                    freshness: lastKnown === null ? ("unknown" as const) : ("last-known" as const),
                    lastKnown,
                };
            });

            return { machineId: id, supported, unavailableReason, jobs };
        },
        { access: "owner" },
    );

    // 2. POST machines/:id/jobs (local allowlist add only; never touches SSH or remote units)
    web.route(
        "POST",
        "machines/:id/jobs",
        async (request) => {
            const { assertLiveOwner } = ownerGuard(request);

            assertLiveOwner();

            const id = requireId(request.params.id, MACHINE_ID, "machine id");
            const by = actorOf(request);

            if (by !== undefined) {
                runtime.rememberUser(by);
            }

            let job: StoredDetachedJob;

            try {
                job = await runtime.registry.addDetachedJob(
                    id,
                    request.body as unknown as AddDetachedJobInput,
                );
            } catch (error) {
                return mapHttpError(error);
            }

            await runtime.audit.record({
                kind: "edit",
                machine: id,
                ...(by === undefined ? {} : { by }),
                detail: `job add ${job.id}`,
            });
            web.send("changed");

            return { job };
        },
        { access: "owner" },
    );

    // 3. DELETE machines/:id/jobs/:jobId (local removal + cache clear only; never stops remote job)
    web.route(
        "DELETE",
        "machines/:id/jobs/:jobId",
        async (request) => {
            const { assertLiveOwner } = ownerGuard(request);

            assertLiveOwner();

            const id = requireId(request.params.id, MACHINE_ID, "machine id");
            const jobId = requireId(request.params.jobId, DETACHED_JOB_ID, "detached job id");
            const by = actorOf(request);

            if (by !== undefined) {
                runtime.rememberUser(by);
            }

            try {
                await runtime.registry.removeDetachedJob(id, jobId);
            } catch (error) {
                return mapHttpError(error);
            }

            for (const op of [...activeOps]) {
                if (op.machineId === id && op.jobId === jobId) {
                    op.abort();
                }
            }

            jobsManager.clearJob(id, jobId, `Detached job "${jobId}" was removed.`);

            await runtime.audit.record({
                kind: "edit",
                machine: id,
                ...(by === undefined ? {} : { by }),
                detail: `job remove ${jobId}`,
            });
            web.send("changed");

            return { ok: true, remoteUnchanged: true };
        },
        { access: "owner" },
    );

    // 4 & 5. POST machines/:id/jobs/:jobId/{status,start,stop}
    for (const action of ["status", "start", "stop"] as const) {
        web.route(
            "POST",
            `machines/:id/jobs/:jobId/${action}`,
            async (request) => {
                const { assertLiveOwner, markAuthAborted } = ownerGuard(request);
                let stateInvalidated = false;

                assertLiveOwner();

                const id = requireId(request.params.id, MACHINE_ID, "machine id");
                const jobId = requireId(request.params.jobId, DETACHED_JOB_ID, "detached job id");
                const machine = await runtime.registry.get(id);

                assertLiveOwner();

                if (machine === undefined) {
                    throw web.error(404, `Machine "${id}" not found.`);
                }

                const pinnedJob = (machine.detachedJobs ?? []).find((entry) => entry.id === jobId);

                if (pinnedJob === undefined) {
                    throw web.error(404, `Detached job "${jobId}" not found on machine "${id}".`);
                }

                try {
                    if (action === "status") {
                        validateDetachedJobStatusBody(request.body, id, pinnedJob.unit);
                    } else {
                        validateDetachedJobActionBody(request.body, id, pinnedJob.unit, action);
                    }
                } catch (error) {
                    return mapHttpError(error);
                }

                const ssh = await runtime.sshVersion();

                if (ssh.state === "unsupported" || ssh.state === "missing") {
                    throw web.error(400, ssh.advice ?? UNSUPPORTED_SSH_ERROR);
                }

                assertLiveOwner();

                const unavailable = runtime.provider.unavailable?.(formatAddress(id, "/"));

                if (unavailable !== undefined) {
                    throw web.error(409, runtime.cleanText(unavailable));
                }

                const trustToken = runtime.testTrustToken(id);
                const pinnedStamp = deps?.machineStamp?.(id);

                if (
                    !machine.enabled ||
                    trustToken === undefined ||
                    (deps?.machineStamp !== undefined && pinnedStamp === undefined)
                ) {
                    throw web.error(409, NOT_READY_ERROR);
                }

                const assertAuthorizedAndPinned = (): void => {
                    assertLiveOwner();

                    const current = currentMachineSync(id);

                    if (
                        disposed ||
                        stateInvalidated ||
                        runtime.testTrustToken(id) !== trustToken ||
                        (deps?.machineStamp !== undefined &&
                            deps.machineStamp(id) !== pinnedStamp) ||
                        (current !== null && !matchesJob(current, pinnedJob))
                    ) {
                        throw web.error(409, STATE_CHANGED_ERROR);
                    }
                };

                const opAbort = new AbortController();

                const abortStateChanged = (): void => {
                    stateInvalidated = true;
                    opAbort.abort(web.error(409, STATE_CHANGED_ERROR));
                };

                const op = { machineId: id, jobId, abort: abortStateChanged };

                activeOps.add(op);

                const onReqAbort = (): void => {
                    opAbort.abort(request.signal.reason);
                };

                if (request.signal.aborted) {
                    opAbort.abort(request.signal.reason);
                } else {
                    request.signal.addEventListener("abort", onReqAbort, { once: true });
                }

                const unsubAuth = runtime.onOwnerAuthChanged(() => {
                    markAuthAborted();
                    opAbort.abort(web.error(401, AUTH_CHANGED_ERROR));
                });
                const unsubInv = runtime.onMcpInvalidate((changedId) => {
                    if (changedId === undefined || changedId === id) {
                        abortStateChanged();
                    }
                });

                const unsubReg =
                    typeof runtime.registry.onChange === "function"
                        ? runtime.registry.onChange(() => {
                              const current = currentMachineSync(id);

                              if (current !== null && !matchesJob(current, pinnedJob)) {
                                  abortStateChanged();
                              }
                          })
                        : () => {};

                let result: DetachedJobResult;

                try {
                    assertAuthorizedAndPinned();
                    result = await jobsManager[action]({
                        machineId: id,
                        jobId: pinnedJob.id,
                        unit: pinnedJob.unit,
                        cwd: machine.platform?.home ?? "/",
                        ...(machine.platform?.platform === undefined
                            ? {}
                            : { platform: machine.platform.platform }),
                        trustToken,
                        signal: opAbort.signal,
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

                    const cleaned = runtime.cleanText(
                        error instanceof Error ? error.message : String(error),
                    );

                    throw web.error(500, cleaned === "" ? "Detached job request failed." : cleaned);
                } finally {
                    activeOps.delete(op);
                    request.signal.removeEventListener("abort", onReqAbort);
                    unsubAuth();
                    unsubInv();
                    unsubReg();
                }

                assertAuthorizedAndPinned();

                return result;
            },
            { access: "owner" },
        );
    }

    return () => {
        disposed = true;

        for (const op of [...activeOps]) {
            op.abort();
        }

        activeOps.clear();
    };
}
