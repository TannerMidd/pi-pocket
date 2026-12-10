/**
 * Bounded, allowlist-only manager for owner-configured Linux systemd user detached jobs
 * (`systemctl --user show|start|stop`) over pinned `MachineConnections.openProcess`.
 */
import { isConnectionLost, RemoteError } from "@earendil-works/pi-env";
import { HttpError } from "../../errors.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    type RemoteProcessHandle,
} from "./connections.ts";
import { validateDetachedJobUnit } from "./registry.ts";
import type { RemoteMachinesRuntime } from "./runtime.ts";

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

export interface DetachedJobsLimits {
    readonly timeoutMs?: number;
    readonly maxStdoutBytes?: number;
    readonly maxStderrBytes?: number;
    readonly maxPerMachine?: number;
    readonly maxTotal?: number;
    readonly now?: () => number;
    readonly managerCommand?: string;
    readonly managerEnv?: Readonly<Record<string, string>>;
}

export type ParseSystemctlShowResult =
    | { readonly ok: true; readonly status: DetachedJobStatusSnapshot }
    | {
          readonly ok: false;
          readonly kind: "alias-rejected" | "not-found" | "unavailable" | "failed";
          readonly reason: string;
      };

export const DEFAULT_DETACHED_JOB_TIMEOUT_MS = 10_000;
export const DEFAULT_DETACHED_JOB_MAX_STDOUT_BYTES = 8_192;
export const DEFAULT_DETACHED_JOB_MAX_STDERR_BYTES = 4_096;
export const DEFAULT_DETACHED_JOB_MAX_PER_MACHINE = 2;
export const DEFAULT_DETACHED_JOB_MAX_TOTAL = 4;

export const DETACHED_JOB_SANITIZED_ENV: Readonly<Record<string, string>> = Object.freeze({
    LC_ALL: "C",
    LANG: "C",
    SYSTEMD_PAGER: "",
    PAGER: "",
    SYSTEMD_COLORS: "0",
});

const SHOW_PROPS = "Id,LoadState,ActiveState,SubState,InvocationID,Result";
const ALLOWED_KEYS = new Set(SHOW_PROPS.split(","));
const ACTIVE_STATES = new Set([
    "active",
    "inactive",
    "activating",
    "deactivating",
    "failed",
    "reloading",
    "maintenance",
    "unknown",
]);
const LOAD_STATES = new Set([
    "loaded",
    "not-found",
    "masked",
    "bad-setting",
    "error",
    "stub",
    "unknown",
]);
const PLATFORM_LABELS: Readonly<Record<string, string>> = {
    darwin: "macOS (darwin)",
    win32: "Windows (win32)",
    android: "Android",
};
const TOKEN_RE = /^[a-z0-9_-]{1,32}$/;
const INVOCATION_RE = /^[0-9a-f]{32}$/i;
const ANSI_RE =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const BUS_UNAVAILABLE_RE =
    /failed to connect to bus|system has not been booted with systemd|no medium found|failed to get d-bus connection/i;
const MISSING_BIN_RE = /not found|no such file or directory|enoent/i;

interface StoredLastKnown {
    readonly machineId: string;
    readonly unit: string;
    readonly trustToken: string;
    readonly snapshot: DetachedJobStatusSnapshot;
}

interface RunContext {
    readonly action: DetachedJobAction;
    readonly options: DetachedJobRunOptions;
    readonly unit: string;
    readonly deadline: number;
    terminated?: string;
    abortStep?: (reason: string) => void;
}

type ExecOutcome =
    | {
          readonly ok: true;
          readonly exitCode: number;
          readonly stdout: string;
          readonly stderr: string;
      }
    | {
          readonly ok: false;
          readonly kind: "unavailable" | "timeout" | "network" | "failed";
          readonly reason: string;
          readonly uncertainIfMutated: boolean;
      };

class StepAbort extends Error {
    readonly kind: "timeout" | "overflow" | "terminated";
    constructor(kind: "timeout" | "overflow" | "terminated", message: string) {
        super(message);
        this.kind = kind;
    }
}

const posInt = (v: number | undefined, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback;

const jobKey = (machineId: string, jobId: string): string => `${machineId}\0${jobId}`;

const execFail = (
    kind: "unavailable" | "timeout" | "network" | "failed",
    reason: string,
    uncertainIfMutated: boolean,
): ExecOutcome => ({ ok: false, kind, reason, uncertainIfMutated });

function abortError(signal?: AbortSignal): Error {
    if (signal?.reason instanceof Error) {
        return signal.reason;
    }

    const err = new Error("The operation was aborted.");

    err.name = "AbortError";

    return err;
}

function rethrowIfFatal(
    error: unknown,
    signal: AbortSignal | undefined,
    internalAbort: boolean,
): void {
    if (
        error instanceof HttpError ||
        error instanceof HostKeyChangedError ||
        error instanceof HostKeyUnknownError
    ) {
        throw error;
    }

    if (signal?.aborted) {
        throw abortError(signal);
    }

    if (!internalAbort && error instanceof Error && error.name === "AbortError") {
        throw error;
    }
}

function classifyExit(
    exitCode: number,
    stderr: string,
): { readonly kind: "unavailable" | "failed"; readonly reason: string } {
    const cleaned = stderr.replace(ANSI_RE, "");

    if (exitCode === 127 || MISSING_BIN_RE.test(cleaned)) {
        return { kind: "unavailable", reason: "systemctl is not available on the remote machine." };
    }

    if (BUS_UNAVAILABLE_RE.test(cleaned)) {
        return {
            kind: "unavailable",
            reason: "The remote Linux user systemd bus (systemctl --user) is not available.",
        };
    }

    return { kind: "failed", reason: "The remote systemd user manager returned an error." };
}

/** Return an honest OS-specific unavailability reason for non-Linux platforms, else `null`. */
export function unsupportedPlatformReason(platform: string | undefined): string | null {
    if (platform === undefined || platform === "linux") {
        return null;
    }

    const label = PLATFORM_LABELS[platform] ?? "this remote platform";

    return `Detached named jobs require Linux systemd user services; ${label} is not supported.`;
}

/** Strictly parse bounded `systemctl --user show` output into an allowlisted status snapshot. */
export function parseSystemctlShowOutput(
    rawText: string,
    expectedUnit: string,
    observedAt: number,
    maxBytes = DEFAULT_DETACHED_JOB_MAX_STDOUT_BYTES,
): ParseSystemctlShowResult {
    if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
        return { ok: false, kind: "failed", reason: "Job manager output exceeded the size limit." };
    }

    if (rawText.includes("\x00")) {
        return { ok: false, kind: "failed", reason: "Job manager returned malformed output." };
    }

    const fields = new Map<string, string>();

    for (const line of rawText.replace(ANSI_RE, "").split(/\r?\n/)) {
        const eq = line.indexOf("=");

        if (eq <= 0 || !ALLOWED_KEYS.has(line.slice(0, eq))) {
            continue;
        }

        const key = line.slice(0, eq);

        if (fields.has(key)) {
            return { ok: false, kind: "failed", reason: "Job manager returned duplicate fields." };
        }

        fields.set(key, line.slice(eq + 1));
    }

    const id = fields.get("Id");

    if (!id) {
        return { ok: false, kind: "failed", reason: "Job manager did not return a unit Id." };
    }

    if (id !== expectedUnit) {
        return {
            ok: false,
            kind: "alias-rejected",
            reason: "Configured unit resolved to a different systemd unit; aliases are rejected.",
        };
    }

    const rawLoad = fields.get("LoadState") ?? "";
    const loadState = (LOAD_STATES.has(rawLoad) ? rawLoad : "unknown") as DetachedJobLoadState;

    if (loadState === "not-found") {
        return {
            ok: false,
            kind: "not-found",
            reason: "Configured systemd user unit was not found.",
        };
    }

    if (loadState !== "loaded") {
        return {
            ok: false,
            kind: "unavailable",
            reason: `Configured systemd user unit is unavailable (load state: ${loadState}).`,
        };
    }

    const rawActive = fields.get("ActiveState") ?? "";
    const rawSub = fields.get("SubState") ?? "";
    const rawResult = fields.get("Result") ?? "";
    const rawInv = fields.get("InvocationID") ?? "";

    return {
        ok: true,
        status: {
            unit: expectedUnit,
            manager: "systemd-user",
            loadState: "loaded",
            activeState: (ACTIVE_STATES.has(rawActive)
                ? rawActive
                : "unknown") as DetachedJobActiveState,
            subState: TOKEN_RE.test(rawSub) ? rawSub : "unknown",
            result: TOKEN_RE.test(rawResult) ? rawResult : "unknown",
            invocationId: INVOCATION_RE.test(rawInv) ? rawInv.toLowerCase() : null,
            observedAt,
        },
    };
}

export class DetachedJobsManager {
    readonly #runtime: Pick<RemoteMachinesRuntime, "connections">;
    readonly #timeoutMs: number;
    readonly #maxStdoutBytes: number;
    readonly #maxStderrBytes: number;
    readonly #maxPerMachine: number;
    readonly #maxTotal: number;
    readonly #now: () => number;
    readonly #cmd: string;
    readonly #env: Readonly<Record<string, string>>;
    readonly #lastKnown = new Map<string, StoredLastKnown>();
    readonly #active = new Set<RunContext>();
    #closed = false;

    constructor(
        runtime: Pick<RemoteMachinesRuntime, "connections">,
        limits: DetachedJobsLimits = {},
    ) {
        this.#runtime = runtime;
        this.#timeoutMs = posInt(limits.timeoutMs, DEFAULT_DETACHED_JOB_TIMEOUT_MS);
        this.#maxStdoutBytes = posInt(limits.maxStdoutBytes, DEFAULT_DETACHED_JOB_MAX_STDOUT_BYTES);
        this.#maxStderrBytes = posInt(limits.maxStderrBytes, DEFAULT_DETACHED_JOB_MAX_STDERR_BYTES);
        this.#maxPerMachine = posInt(limits.maxPerMachine, DEFAULT_DETACHED_JOB_MAX_PER_MACHINE);
        this.#maxTotal = posInt(limits.maxTotal, DEFAULT_DETACHED_JOB_MAX_TOTAL);
        this.#now = limits.now ?? (() => Date.now());
        this.#cmd = limits.managerCommand ?? "systemctl";
        this.#env = Object.freeze({ ...DETACHED_JOB_SANITIZED_ENV, ...limits.managerEnv });
    }

    status(options: DetachedJobRunOptions): Promise<DetachedJobResult> {
        return this.run("status", options);
    }

    start(options: DetachedJobRunOptions): Promise<DetachedJobResult> {
        return this.run("start", options);
    }

    stop(options: DetachedJobRunOptions): Promise<DetachedJobResult> {
        return this.run("stop", options);
    }

    getLastKnown(
        machineId: string,
        jobId: string,
        unit: string,
        trustToken: string,
    ): DetachedJobStatusSnapshot | null {
        const entry = this.#lastKnown.get(jobKey(machineId, jobId));

        return entry !== undefined && entry.unit === unit && entry.trustToken === trustToken
            ? entry.snapshot
            : null;
    }

    activeCount(): number {
        return this.#active.size;
    }

    clearJob(machineId: string, jobId: string, reason = "Detached job was cleared."): void {
        this.#lastKnown.delete(jobKey(machineId, jobId));
        this.#abortMatching(
            (ctx) => ctx.options.machineId === machineId && ctx.options.jobId === jobId,
            reason,
        );
    }

    terminateMachine(machineId: string, reason = "Remote machine state changed."): void {
        for (const [key, entry] of this.#lastKnown) {
            if (entry.machineId === machineId) {
                this.#lastKnown.delete(key);
            }
        }

        this.#abortMatching((ctx) => ctx.options.machineId === machineId, reason);
    }

    terminateActive(reason = "Detached job operations were cancelled."): void {
        this.#lastKnown.clear();
        this.#abortMatching(() => true, reason);
    }

    terminateAll(reason = "Detached jobs manager closed."): void {
        this.#closed = true;
        this.terminateActive(reason);
    }

    async run(
        action: DetachedJobAction,
        options: DetachedJobRunOptions,
    ): Promise<DetachedJobResult> {
        options.assertAuthorized();

        if (this.#closed) {
            throw new HttpError(409, "Detached jobs manager is closed.");
        }

        if (options.signal?.aborted) {
            throw abortError(options.signal);
        }

        let unit: string;

        try {
            unit = validateDetachedJobUnit(options.unit);
        } catch (error) {
            return this.#fail(
                { action, options, unit: options.unit, deadline: 0 },
                "invalid-unit",
                error instanceof Error ? error.message : "Invalid systemd unit name.",
                false,
                null,
            );
        }

        const ctx: RunContext = { action, options, unit, deadline: Date.now() + this.#timeoutMs };
        const platformReason = unsupportedPlatformReason(options.platform);

        if (platformReason !== null) {
            return this.#fail(ctx, "unavailable", platformReason, false);
        }

        if (this.#runtime.connections() === undefined) {
            return this.#fail(
                ctx,
                "unavailable",
                "Remote SSH connections are not available.",
                true,
            );
        }

        this.#assertConcurrency(options.machineId);
        this.#active.add(ctx);

        try {
            const pre = await this.#runShow(ctx, false);

            if (!pre.ok || action === "status") {
                options.assertAuthorized();

                return pre;
            }

            const exec = await this.#exec(ctx, [this.#cmd, "--user", action, "--", unit]);

            if (!exec.ok) {
                options.assertAuthorized();

                return exec.uncertainIfMutated
                    ? this.#fail(
                          ctx,
                          "uncertain",
                          `Transport or timeout interrupted ${action}; job state is unknown and was not retried.`,
                          false,
                      )
                    : this.#fail(ctx, exec.kind, exec.reason, false);
            }

            if (exec.exitCode !== 0) {
                options.assertAuthorized();
                const c = classifyExit(exec.exitCode, exec.stderr);

                return this.#fail(ctx, c.kind, c.reason, false);
            }

            const post = await this.#runShow(ctx, true);

            options.assertAuthorized();

            return post;
        } finally {
            ctx.abortStep = undefined;
            this.#active.delete(ctx);
        }
    }

    #abortMatching(predicate: (ctx: RunContext) => boolean, reason: string): void {
        for (const ctx of this.#active) {
            if (predicate(ctx)) {
                ctx.terminated = reason;
                ctx.abortStep?.(reason);
            }
        }
    }

    #assertConcurrency(machineId: string): void {
        if (this.#active.size >= this.#maxTotal) {
            throw new HttpError(429, "Too many detached job operations are already running.");
        }

        let perMachine = 0;

        for (const ctx of this.#active) {
            if (ctx.options.machineId === machineId) {
                perMachine += 1;
            }
        }

        if (perMachine >= this.#maxPerMachine) {
            throw new HttpError(
                429,
                "Too many detached job operations are running on this machine.",
            );
        }
    }

    #fail(
        ctx: RunContext,
        kind: DetachedJobFailureKind,
        reason: string,
        retrySafe: boolean,
        lastKnown?: DetachedJobStatusSnapshot | null,
    ): DetachedJobFailure {
        const { machineId, jobId, trustToken } = ctx.options;

        return {
            ok: false,
            action: ctx.action,
            kind,
            machineId,
            jobId,
            unit: ctx.unit,
            freshness: "unknown",
            reason,
            lastKnown:
                lastKnown !== undefined
                    ? lastKnown
                    : this.getLastKnown(machineId, jobId, ctx.unit, trustToken),
            retrySafe,
        };
    }

    async #runShow(ctx: RunContext, afterMutation: boolean): Promise<DetachedJobResult> {
        const argv = [
            this.#cmd,
            "--user",
            "show",
            "--no-pager",
            `--property=${SHOW_PROPS}`,
            "--",
            ctx.unit,
        ];
        const exec = await this.#exec(ctx, argv);
        const failUncertain = (): DetachedJobFailure =>
            this.#fail(
                ctx,
                "uncertain",
                `Live status could not be confirmed after ${ctx.action}; job state is unknown and was not retried.`,
                false,
            );

        if (!exec.ok) {
            return afterMutation
                ? failUncertain()
                : this.#fail(
                      ctx,
                      exec.kind,
                      exec.reason,
                      exec.kind === "network" || exec.kind === "timeout",
                  );
        }

        if (exec.exitCode !== 0) {
            if (afterMutation) {
                return failUncertain();
            }

            const c = classifyExit(exec.exitCode, exec.stderr);

            return this.#fail(ctx, c.kind, c.reason, false);
        }

        const parsed = parseSystemctlShowOutput(
            exec.stdout,
            ctx.unit,
            this.#now(),
            this.#maxStdoutBytes,
        );

        if (!parsed.ok) {
            return afterMutation
                ? failUncertain()
                : this.#fail(ctx, parsed.kind, parsed.reason, false);
        }

        const { machineId, jobId, trustToken } = ctx.options;

        this.#lastKnown.set(jobKey(machineId, jobId), {
            machineId,
            unit: ctx.unit,
            trustToken,
            snapshot: parsed.status,
        });

        const note =
            afterMutation && ctx.action === "start" && parsed.status.activeState === "activating"
                ? "Unit is still activating."
                : afterMutation &&
                    ctx.action === "stop" &&
                    parsed.status.activeState === "deactivating"
                  ? "Unit is still deactivating."
                  : undefined;

        return {
            ok: true,
            action: ctx.action,
            machineId,
            jobId,
            unit: ctx.unit,
            freshness: "live",
            status: parsed.status,
            ...(note === undefined ? {} : { note }),
        };
    }

    async #exec(ctx: RunContext, argv: readonly string[]): Promise<ExecOutcome> {
        const { options } = ctx;

        options.assertAuthorized();

        if (options.signal?.aborted) {
            throw abortError(options.signal);
        }

        if (ctx.terminated !== undefined) {
            return execFail("network", ctx.terminated, true);
        }

        const remainingMs = ctx.deadline - Date.now();

        if (remainingMs <= 0) {
            return execFail("timeout", "Timed out waiting for systemd user manager.", true);
        }

        const connections = this.#runtime.connections();

        if (connections === undefined) {
            return execFail("unavailable", "Remote SSH connections are not available.", false);
        }

        const step = new AbortController();
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let outBytes = 0;
        let errBytes = 0;
        let proc: RemoteProcessHandle | undefined;
        let exited = false;

        const abortWith = (reason: unknown): void => {
            if (!step.signal.aborted) {
                step.abort(reason);
            }

            if (proc !== undefined && !exited) {
                proc.close();
            }
        };

        const onClientAbort = (): void => abortWith(abortError(options.signal));

        options.signal?.addEventListener("abort", onClientAbort, { once: true });
        ctx.abortStep = (reason) => abortWith(new StepAbort("terminated", reason));

        const timer = setTimeout(
            () =>
                abortWith(new StepAbort("timeout", "Timed out waiting for systemd user manager.")),
            remainingMs,
        );

        timer.unref?.();

        const push = (chunks: Buffer[], cur: number, limit: number, bytes: Uint8Array): number => {
            if (cur + bytes.byteLength > limit) {
                abortWith(new StepAbort("overflow", "Job manager output exceeded the size limit."));

                return cur;
            }

            chunks.push(Buffer.from(bytes));

            return cur + bytes.byteLength;
        };

        try {
            proc = await connections.openProcess(options.machineId, {
                cwd: options.cwd,
                argv,
                env: this.#env,
                requirePlatform: "linux",
                signal: step.signal,
                onStdout: (b) => {
                    outBytes = push(outChunks, outBytes, this.#maxStdoutBytes, b);
                },
                onStderr: (b) => {
                    errBytes = push(errChunks, errBytes, this.#maxStderrBytes, b);
                },
            });

            proc.closeStdin();
            options.assertAuthorized();

            if (options.signal?.aborted) {
                throw abortError(options.signal);
            }

            if (step.signal.aborted) {
                proc.exited.catch(() => {});

                throw step.signal.reason;
            }

            const exitCode = await new Promise<number>((resolve, reject) => {
                const onAbort = (): void => {
                    proc!.exited.catch(() => {});
                    reject(step.signal.reason);
                };

                step.signal.addEventListener("abort", onAbort, { once: true });
                proc!.exited.then(
                    (code) => {
                        step.signal.removeEventListener("abort", onAbort);
                        resolve(code);
                    },
                    (err) => {
                        step.signal.removeEventListener("abort", onAbort);
                        reject(err);
                    },
                );
            });

            exited = true;
            options.assertAuthorized();

            if (options.signal?.aborted) {
                throw abortError(options.signal);
            }

            return {
                ok: true,
                exitCode,
                stdout: Buffer.concat(outChunks, outBytes).toString("utf8"),
                stderr: Buffer.concat(errChunks, errBytes).toString("utf8"),
            };
        } catch (error) {
            rethrowIfFatal(error, options.signal, step.signal.aborted);

            const reason = step.signal.aborted ? step.signal.reason : error;

            if (reason instanceof StepAbort) {
                return reason.kind === "timeout"
                    ? execFail("timeout", reason.message, true)
                    : reason.kind === "overflow"
                      ? execFail("failed", reason.message, proc !== undefined)
                      : execFail("network", reason.message, true);
            }

            if (isConnectionLost(error)) {
                return execFail("network", "Connection to the remote machine was lost.", true);
            }

            if (error instanceof RemoteError) {
                if (error.code === "not_supported") {
                    const msg = error.message.toLowerCase();

                    return execFail(
                        "unavailable",
                        msg.includes("process")
                            ? "The remote pi-env daemon does not support stdio process pipes; update the remote daemon."
                            : msg.includes("platform")
                              ? "Detached named jobs require Linux systemd user services; the remote machine is not running Linux."
                              : "Detached named jobs are not supported on this remote machine.",
                        false,
                    );
                }

                if (
                    error.code === "spawn_error" ||
                    error.code === "not_found" ||
                    error.code === "ENOENT"
                ) {
                    return execFail(
                        "unavailable",
                        "systemctl is not available on the remote machine.",
                        false,
                    );
                }
            }

            return execFail(
                "failed",
                "The remote systemd user manager request failed.",
                proc !== undefined,
            );
        } finally {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onClientAbort);
            ctx.abortStep = undefined;

            if (proc !== undefined && !exited) {
                proc.exited.catch(() => {});
                proc.close();
            }
        }
    }
}
