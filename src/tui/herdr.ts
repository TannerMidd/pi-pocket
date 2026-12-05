/**
 * Herdr agent lifecycle reporter for pocket-tui: detects Herdr pane environment variables, validates resume argv
 * against Herdr's contract, maps the shared `ProgramStatusSnapshot` to Herdr's semantic states, coalesces rapid
 * updates to at most one child process in flight with a bounded timeout, strips secrets from the child environment,
 * and sends `release-agent` on intentional quit (never on `SIGHUP` or `SIGTERM`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { POCKET_TOKEN_ENV, RESUME_TOKEN_ENV } from "./env.ts";
import { oneLine } from "./rex.ts";
import type { ProgramStatusSnapshot } from "./status-tracker.ts";

export const HERDR_SOURCE = "pocket-tui";
export const HERDR_AGENT = "pocket-tui";
export const HERDR_ENV_VAR = "HERDR_ENV";
export const HERDR_PANE_ID_ENV = "HERDR_PANE_ID";
export const HERDR_BIN_PATH_ENV = "HERDR_BIN_PATH";
export const HERDR_SOCKET_PATH_ENV = "HERDR_SOCKET_PATH";
export const POCKET_TUI_HERDR_ENV = "POCKET_TUI_HERDR";

export const DEFAULT_HERDR_REPORT_TIMEOUT_MS = 2_000;
export const DEFAULT_HERDR_RELEASE_TIMEOUT_MS = 500;
export const HERDR_MAX_RESUME_ARGS = 64;
export const HERDR_MAX_RESUME_BYTES = 8 * 1024;

const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_MESSAGE_BYTES = 256;
const KILL_ESCALATION_MS = 150;

export type HerdrAgentState = "idle" | "working" | "blocked";

export interface HerdrConfig {
    paneId: string;
    binPath: string;
    socketPath?: string;
}

export interface HerdrStatePayload {
    state: HerdrAgentState;
    message?: string;
    sessionId?: number;
    resumeArgv?: readonly string[];
}

export interface MappedHerdrState {
    state: HerdrAgentState;
    message?: string;
}

/**
 * Detect whether Herdr reporting should be active for `env`:
 * - `POCKET_TUI_HERDR=0` disables it (no other switch)
 * - requires `HERDR_ENV=1`, non-empty `HERDR_PANE_ID`, and non-empty absolute `HERDR_BIN_PATH`
 */
export function detectHerdrConfig(env: NodeJS.ProcessEnv = process.env): HerdrConfig | undefined {
    if (env[POCKET_TUI_HERDR_ENV] === "0") {
        return undefined;
    }

    if (env[HERDR_ENV_VAR] !== "1") {
        return undefined;
    }

    const paneId = env[HERDR_PANE_ID_ENV];
    const binPath = env[HERDR_BIN_PATH_ENV];

    if (
        paneId === undefined ||
        paneId.trim() === "" ||
        binPath === undefined ||
        binPath.trim() === "" ||
        !isAbsolute(binPath)
    ) {
        return undefined;
    }

    const socketPath = env[HERDR_SOCKET_PATH_ENV];

    return {
        paneId,
        binPath,
        ...(socketPath !== undefined && socketPath !== "" ? { socketPath } : {}),
    };
}

/** Minimal allowlist of runtime and Herdr socket variables passed to the `herdr` subprocess. */
const SAFE_HERDR_CHILD_ENV_KEYS = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "XDG_RUNTIME_DIR",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    HERDR_ENV_VAR,
    HERDR_PANE_ID_ENV,
    HERDR_BIN_PATH_ENV,
    HERDR_SOCKET_PATH_ENV,
]);

/**
 * Build a minimal environment for spawning `HERDR_BIN_PATH`: keeps Herdr's socket/pane variables and basic runtime
 * paths while excluding `PI_POCKET_*`, `OSC7577_*`, `XDG_CONFIG_HOME`, and arbitrary shell secrets.
 */
export function herdrChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = {};

    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
            continue;
        }

        if (
            key === POCKET_TOKEN_ENV ||
            key === RESUME_TOKEN_ENV ||
            key.startsWith("PI_POCKET_") ||
            key.startsWith("OSC7577_")
        ) {
            continue;
        }

        if (SAFE_HERDR_CHILD_ENV_KEYS.has(key) || key.startsWith("LC_")) {
            clean[key] = value;
        }
    }

    return clean;
}

/**
 * Strictly increasing sequence number generator based on wall-clock milliseconds: never repeats or moves backward
 * when two reports occur in the same millisecond or the clock steps back.
 */
export class MonotonicSeq {
    readonly #now: () => number;
    #last = 0;

    constructor(now: () => number = () => Date.now()) {
        this.#now = now;
    }

    next(): number {
        const raw = Math.floor(this.#now());
        const candidate = Number.isFinite(raw) && raw > 0 ? raw : 0;
        const seq = candidate > this.#last ? candidate : this.#last + 1;

        this.#last = seq;

        return seq;
    }
}

/**
 * Validate a resume argv against Herdr's contract:
 * - 1 to 64 arguments, at most 8 KiB of UTF-8 in total
 * - first word is a plain command name on PATH (not a path, not empty, not starting with `-`)
 * - no argument contains an apostrophe (`'`), a control character, or a lone surrogate
 */
export function isValidHerdrResumeArgv(argv: readonly string[] | undefined): boolean {
    if (argv === undefined || argv.length === 0 || argv.length > HERDR_MAX_RESUME_ARGS) {
        return false;
    }

    const program = argv[0]!;

    if (
        program === "" ||
        program === "." ||
        program === ".." ||
        program.startsWith("-") ||
        /[\s/\\]/.test(program)
    ) {
        return false;
    }

    let totalBytes = 0;

    for (const arg of argv) {
        if (!arg.isWellFormed() || CONTROL_CHAR.test(arg) || arg.includes("'")) {
            return false;
        }

        totalBytes += Buffer.byteLength(arg, "utf8");

        if (totalBytes > HERDR_MAX_RESUME_BYTES) {
            return false;
        }
    }

    return true;
}

function formatHerdrWaitingMessage(
    count: number,
    kind: ProgramStatusSnapshot["waitingKind"],
): string {
    if (count <= 1) {
        return kind === "question" ? "Question waiting" : "Approval waiting";
    }

    if (kind === "question") {
        return `${count} questions waiting`;
    }

    if (kind === "approval") {
        return `${count} approvals waiting`;
    }

    return `${count} waiting`;
}

/** Map the shared `ProgramStatusSnapshot` (also used by Rex) to Herdr's semantic agent state and optional message. */
export function mapProgramStatusToHerdr(snapshot: ProgramStatusSnapshot): MappedHerdrState {
    if (snapshot.signIn || snapshot.disconnected) {
        return { state: "idle" };
    }

    switch (snapshot.report.state) {
        case "working":
            return { state: "working" };

        case "blocked":
            return {
                state: "blocked",
                message: formatHerdrWaitingMessage(snapshot.waitingCount, snapshot.waitingKind),
            };

        case "idle":
        case "done":
        case "error":
        case "clear":
            return { state: "idle" };
    }
}

/** Build the argv passed to `HERDR_BIN_PATH` for `pane report-agent`. */
export function buildHerdrReportArgv(
    paneId: string,
    payload: HerdrStatePayload,
    seq: number,
): string[] {
    const args = [
        "pane",
        "report-agent",
        paneId,
        "--source",
        HERDR_SOURCE,
        "--agent",
        HERDR_AGENT,
        "--state",
        payload.state,
    ];

    if (payload.message !== undefined && payload.message !== "") {
        args.push("--message", payload.message);
    }

    args.push("--seq", String(seq));

    if (payload.sessionId !== undefined) {
        args.push("--agent-session-id", String(payload.sessionId));
    }

    if (isValidHerdrResumeArgv(payload.resumeArgv)) {
        args.push("--", ...payload.resumeArgv!);
    }

    return args;
}

/** Build the argv passed to `HERDR_BIN_PATH` for `pane release-agent`. */
export function buildHerdrReleaseArgv(paneId: string, seq: number): string[] {
    return [
        "pane",
        "release-agent",
        paneId,
        "--source",
        HERDR_SOURCE,
        "--agent",
        HERDR_AGENT,
        "--seq",
        String(seq),
    ];
}

function normalizePayload(payload: HerdrStatePayload): HerdrStatePayload {
    const cleanMessage =
        payload.message === undefined ? undefined : oneLine(payload.message, MAX_MESSAGE_BYTES);
    const validResume = isValidHerdrResumeArgv(payload.resumeArgv)
        ? [...payload.resumeArgv!]
        : undefined;

    return {
        state: payload.state,
        ...(cleanMessage !== undefined && cleanMessage !== "" ? { message: cleanMessage } : {}),
        ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
        ...(validResume === undefined ? {} : { resumeArgv: validResume }),
    };
}

function payloadKey(payload: HerdrStatePayload): string {
    return JSON.stringify([
        payload.state,
        payload.message ?? "",
        payload.sessionId ?? null,
        payload.resumeArgv ?? null,
    ]);
}

function killQuietly(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
        child.kill(signal);
    } catch {
        // Process already exited.
    }
}

export interface HerdrReporterOptions {
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    reportTimeoutMs?: number;
    releaseTimeoutMs?: number;
    spawn?: typeof spawn;
}

interface InFlightReport {
    child: ChildProcess;
    timeoutTimer: ReturnType<typeof setTimeout>;
    killTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Background Herdr reporter:
 * - inactive outside Herdr (or when `POCKET_TUI_HERDR=0`): spawns nothing
 * - deduplicates unchanged payloads and coalesces bursts to at most one child in flight
 * - kills hanging reports after `reportTimeoutMs` (~2 s) and ignores all failures silently
 * - sends `release-agent` with a bounded wait (~500 ms) only when `release()` is explicitly called on intentional quit
 */
export class HerdrReporter {
    readonly #config: HerdrConfig | undefined;
    readonly #childEnv: NodeJS.ProcessEnv;
    readonly #seq: MonotonicSeq;
    readonly #reportTimeoutMs: number;
    readonly #releaseTimeoutMs: number;
    readonly #spawn: typeof spawn;
    #inFlight: InFlightReport | undefined;
    #pending: HerdrStatePayload | undefined;
    #lastQueuedKey: string | undefined;
    #lastPayload: HerdrStatePayload | undefined;
    #stopped = false;
    #released = false;

    constructor(options: HerdrReporterOptions = {}) {
        const env = options.env ?? process.env;

        this.#config = detectHerdrConfig(env);
        this.#childEnv = this.#config === undefined ? {} : herdrChildEnv(env);
        this.#seq = new MonotonicSeq(options.now);
        this.#reportTimeoutMs = options.reportTimeoutMs ?? DEFAULT_HERDR_REPORT_TIMEOUT_MS;
        this.#releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_HERDR_RELEASE_TIMEOUT_MS;
        this.#spawn = options.spawn ?? spawn;
    }

    get enabled(): boolean {
        return this.#config !== undefined;
    }

    /** Report `payload` if active and changed; coalesces to the latest state while a report is already in flight. */
    report(payload: HerdrStatePayload): void {
        if (this.#config === undefined || this.#stopped || this.#released) {
            return;
        }

        const normalized = normalizePayload(payload);
        const key = payloadKey(normalized);

        if (key === this.#lastQueuedKey) {
            return;
        }

        this.#lastQueuedKey = key;
        this.#lastPayload = normalized;

        if (this.#inFlight !== undefined) {
            this.#pending = normalized;

            return;
        }

        this.#launchReport(normalized);
    }

    /** Re-send the latest state after returning from a suspended terminal (`SIGCONT`). */
    resumed(): void {
        if (
            this.#config === undefined ||
            this.#stopped ||
            this.#released ||
            this.#lastPayload === undefined
        ) {
            return;
        }

        this.#lastQueuedKey = undefined;
        this.report(this.#lastPayload);
    }

    /**
     * Halt future state reports, drop any pending update, and terminate any in-flight `report-agent` process without
     * releasing the pane. Safe to call on `SIGHUP`/`SIGTERM`, test teardown, or right before `release()`.
     */
    cancelPending(): void {
        this.#stopped = true;
        this.#pending = undefined;
        const active = this.#inFlight;

        if (active === undefined) {
            return;
        }

        this.#inFlight = undefined;
        clearTimeout(active.timeoutTimer);

        if (active.killTimer !== undefined) {
            clearTimeout(active.killTimer);
        }

        killQuietly(active.child, "SIGTERM");
        const forceKill = setTimeout(
            () => killQuietly(active.child, "SIGKILL"),
            KILL_ESCALATION_MS,
        );

        forceKill.unref?.();
        active.child.once("close", () => clearTimeout(forceKill));
    }

    /**
     * Send `pane release-agent` on intentional quit and wait up to `releaseTimeoutMs` (~500 ms) before resolving.
     * Never rejects and never runs more than once.
     */
    release(): Promise<void> {
        if (this.#config === undefined || this.#released) {
            return Promise.resolve();
        }

        this.#released = true;
        this.cancelPending();

        const args = buildHerdrReleaseArgv(this.#config.paneId, this.#seq.next());

        return new Promise((resolve) => {
            let child: ChildProcess;

            try {
                child = this.#spawn(this.#config!.binPath, args, {
                    stdio: "ignore",
                    env: this.#childEnv,
                });
            } catch {
                resolve();

                return;
            }

            let settled = false;

            const finish = () => {
                if (settled) {
                    return;
                }

                settled = true;
                clearTimeout(timer);
                resolve();
            };

            const timer = setTimeout(() => {
                killQuietly(child, "SIGTERM");
                const forceKill = setTimeout(
                    () => killQuietly(child, "SIGKILL"),
                    KILL_ESCALATION_MS,
                );

                forceKill.unref?.();
                child.once("close", () => clearTimeout(forceKill));
                finish();
            }, this.#releaseTimeoutMs);

            timer.unref?.();
            child.once("error", finish);
            child.once("close", finish);
        });
    }

    #launchReport(payload: HerdrStatePayload): void {
        const config = this.#config;

        if (config === undefined || this.#stopped || this.#released) {
            return;
        }

        const args = buildHerdrReportArgv(config.paneId, payload, this.#seq.next());
        let child: ChildProcess;

        try {
            child = this.#spawn(config.binPath, args, {
                stdio: "ignore",
                env: this.#childEnv,
            });
        } catch {
            this.#drainNext();

            return;
        }

        child.unref?.();

        let settled = false;

        const finish = () => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(entry.timeoutTimer);

            if (entry.killTimer !== undefined) {
                clearTimeout(entry.killTimer);
            }

            if (this.#inFlight === entry) {
                this.#inFlight = undefined;
            }

            this.#drainNext();
        };

        const timeoutTimer = setTimeout(() => {
            killQuietly(child, "SIGTERM");
            entry.killTimer = setTimeout(() => {
                killQuietly(child, "SIGKILL");
                finish();
            }, KILL_ESCALATION_MS);
            entry.killTimer.unref?.();
        }, this.#reportTimeoutMs);

        timeoutTimer.unref?.();

        const entry: InFlightReport = {
            child,
            timeoutTimer,
            killTimer: undefined,
        };

        this.#inFlight = entry;
        child.once("error", finish);
        child.once("close", finish);
    }

    #drainNext(): void {
        if (this.#stopped || this.#released || this.#inFlight !== undefined) {
            return;
        }

        const next = this.#pending;

        if (next === undefined) {
            return;
        }

        this.#pending = undefined;
        this.#launchReport(next);
    }
}
