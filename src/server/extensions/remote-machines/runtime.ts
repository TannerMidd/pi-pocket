/**
 * Runtime state and `ssh` `WorkspaceProvider` for remote machines.
 *
 * Owns the `MachineRegistry`, lazy `MachineConnections`, cached `known_hosts` / registry views
 * (F3), hostile remote-path validation (F1 / rule 23), and remote text redaction/sanitizing
 * (F2 / rules 20 & 24).
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
    awaitWithContext,
    BACKGROUND_CONTEXT,
    withAbortSignal,
} from "@earendil-works/chord/context";
import {
    err,
    type ExecutionEnv,
    ExecutionError,
    FileError,
    type Result,
    type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import type { ConversationId } from "@earendil-works/pi-durable";
import { HttpError } from "../../errors.ts";
import { INVISIBLE_CLASS } from "../../fence.ts";
import type { PocketHost, WebSession, WorkspaceProvider } from "../../host.ts";
import {
    EnvWorkspaceAccess,
    type WorkspaceAccess,
    WorkspaceAccessError,
    type WorkspaceWriteCapabilities,
} from "../../workspace-access.ts";
import { displayPath, formatAddress, parseAddress } from "./address.ts";
import { type AuditActor, AuditLog, ToolExecTracker, wrapAuditEnv } from "./audit.ts";
import {
    HostKeyChangedError,
    hostKeyAlias,
    KnownHostsCache,
    MachineConnections,
    type MachineConnectionsDeps,
    type MachineEntry,
} from "./connections.ts";
import {
    jumpPathRefusalReason,
    MachineRegistry,
    onRegistryFileChange,
    type StoredMachine,
    type StoredPlatformName,
} from "./registry.ts";
import type { DetachedJobsLimits } from "./detached-jobs.ts";
import type { LoopbackPreviewLimits } from "./loopback-preview.ts";
import type { RemoteMcpLimits } from "./mcp.ts";
import type { RemoteTerminalLimits } from "./terminal.ts";
import { jumpAllowed, routeOf } from "./ssh-config.ts";
import { detectSshVersion, type SshVersionInfo } from "./ssh-tools.ts";
import { SerialQueue } from "./store.ts";
import { cleanRemoteText, createRedactor, createRedactorSafe } from "./text.ts";

/** Characters refused in remote canonical paths: `INVISIBLE_CLASS` (controls, bidi, zero-width, etc.) and Unicode line/paragraph separators. */
const DISALLOWED_PATH_CHARS = new RegExp(`[${INVISIBLE_CLASS}\\u2028\\u2029<>]`, "u");
/** Run of two or more ASCII spaces refused in remote canonical paths (R1). */
const MULTI_SPACE = /  /;
/** Maximum length of a remote canonical session folder path (matches `describeWorkspace` cap, R1). */
const MAX_REMOTE_SESSION_PATH_LENGTH = 1_024;
/** Windows drive absolute path (`C:/...` or `C:\...`). */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
/** Minimum interval between `lstatSync` checks on `machines.json` on hot paths (F3). */
const REGISTRY_STAMP_INTERVAL_MS = 1_000;
/** Maximum cleaned stderr/diagnostic lines kept in memory per machine for the owner's sheet (rule 20). */
const MAX_MACHINE_LOG_LINES = 20;
/** Maximum unarchived sessions notified with an activity line on one machine event. */
const MAX_ACTIVITY_SESSIONS = 20;

/** Message returned when a remote machine supplies a hostile or malformed canonical path (F1 / rule 23). */
export const INVALID_REMOTE_PATH_MESSAGE = "The machine gave a path that is not valid.";

/** Optional configuration overrides passed directly to the module factory. */
export interface RemoteMachinesOptions {
    readonly ssh?: string;
    readonly userConfigFile?: string;
    /** Path to the owner's OpenSSH `known_hosts` file for the one-shot import helper; defaults to `~/.ssh/known_hosts`. */
    readonly userKnownHostsFile?: string;
    /** Whether to register the browser client bundle (default `true`). */
    readonly client?: boolean;
    /** Extension name registered with Pi Durable (default `"pocket-remote-machines"`). */
    readonly extensionName?: string;
    /** Optional clock override. */
    readonly now?: () => number;
    /** Optional `ExecutionEnv` factory override. */
    readonly envOverride?: (id: string, remotePath: string) => ExecutionEnv;
    /** Optional mocked SSH helper overrides for `MachineConnections` (local unit tests). */
    readonly connectionDeps?: Partial<MachineConnectionsDeps>;
    /** Optional Remote MCP timeout and budget overrides (for deterministic tests). */
    readonly mcpLimits?: RemoteMcpLimits;
    /** Optional loopback preview timeout and budget overrides (for deterministic tests). */
    readonly previewLimits?: LoopbackPreviewLimits;
    /** Optional human terminal timeout, budget, and test-only fixed-argv overrides. */
    readonly terminalLimits?: RemoteTerminalLimits;
    /** Optional detached named jobs timeout, budget, and test-only fake manager overrides. */
    readonly jobsLimits?: DetachedJobsLimits;
}

/** Runtime handle shared by the `ssh` workspace provider, prompt section, hooks, and routes. */
export interface RemoteMachinesRuntime {
    readonly registry: MachineRegistry;
    readonly audit: AuditLog;
    readonly execTracker: ToolExecTracker;
    readonly configFile: string;
    readonly userModeConfigFile: string;
    readonly knownHostsFile: string;
    readonly sshProgram: string | undefined;
    readonly userConfigFile: string | undefined;
    readonly userKnownHostsFile: string | undefined;
    readonly provider: WorkspaceProvider;
    connections(): MachineConnections | undefined;
    /** Return the current cached machines keyed by id after a single file-stamp check. */
    machinesSnapshot(): ReadonlyMap<string, StoredMachine>;
    /**
     * Serialize short local trust-commit and route-defining settings mutations (`accept`,
     * `ca/accept`, `add`, `edit`, `forget`, `remove`) on a dedicated queue distinct from
     * `machines.json` and `known_hosts` queues so callers never deadlock or hold a lock across
     * SSH/scanning work (R4 / rule 3).
     */
    withTrustLock<T>(work: () => Promise<T>): Promise<T>;
    hasAcceptedKey(id: string): boolean;
    hasCertAuthority(id: string): boolean;
    invalidateKnownHosts(): void;
    routeOf(id: string): string[];
    cleanText(text: string): string;
    redact(text: string): string;
    redactSafe?(text: string): number;
    machineLog(id: string): string[];
    rememberUser(actor: AuditActor): void;
    resolveActor(personId: string | undefined): AuditActor | undefined;
    recordSessionStart(
        conversationId: number,
        machine: string,
        folder: string,
        by?: AuditActor,
    ): Promise<void>;
    cwdOf(conversationId: number): string | undefined;
    syncSessions(sessions: readonly WebSession[]): void;
    trackSession(conversationId: number, cwd: string, archived?: boolean, updatedAt?: number): void;
    setSessionArchived(conversationId: number, archived: boolean): void;
    untrackSession(conversationId: number): void;
    postMachineActivity(
        machineId: string,
        text: string,
        options?: { readonly by?: string; readonly sessions?: readonly WebSession[] },
    ): Promise<void>;
    notifyPolicyChanged(machineId: string): Promise<void>;
    /** Synchronous opaque generation string for machine config, trust, and MCP server state. */
    mcpGeneration(machineId: string): string | undefined;
    /** Monotonic owner authorization generation incremented on `host.onOwnerAuthChanged`. */
    ownerAuthGeneration(): number;
    /** Verify positive live unscoped owner identity via `host.roleOf` when available. */
    isLiveUnscopedOwner(user: {
        readonly id: string;
        readonly role: string;
        readonly sessions?: unknown;
    }): boolean;
    /** Subscribe to owner authorization changes while this runtime is open. */
    onOwnerAuthChanged(listener: () => void): () => void;
    /**
     * Synchronous, local-only pin token covering runtime liveness, machine + jump route identity,
     * enabled state, and trusted `known_hosts` keys for every hop on `machineId`'s route.
     * Returns `undefined` when unavailable, disabled, missing/untrusted hop key, or closed.
     */
    testTrustToken(machineId: string): string | undefined;
    /** Subscribe to machine/server MCP invalidation notifications (trust, config, disable, remove, close). */
    onMcpInvalidate(
        listener: (machineId?: string, serverId?: string, reason?: string) => void,
    ): () => void;
    /** Immediately notify listeners to terminate active MCP calls for a machine, server, or all. */
    terminateMcp(machineId?: string, serverId?: string, reason?: string): void;
    /** Record whether a conversation is currently running a Pi turn (for conservative busy checks). */
    setConversationBusy(conversationId: number, busy: boolean): void;
    /** True when any tracked Pi session turn, remote bash execution, or M5 workspace write is currently active on `machineId`. */
    hasBusySession(machineId: string): boolean;
    /**
     * Synchronously reserve terminal open admission on `machineId` when no Pi session, bash tool,
     * or M5 workspace mutation is active. Returns a release callback (invoked after `open()`
     * settles), or `undefined` when `machineId` is busy or closed.
     */
    tryBeginTerminalOpen(machineId: string): (() => void) | undefined;
    /** Register a synchronous check for whether a human terminal is currently open on `machineId`. */
    setTerminalActiveCheck(check: (machineId: string) => boolean): void;
    /** Bump per-machine workspace generation when a human terminal opens or closes so pending M5 writes invalidate. */
    notifyTerminalStateChanged(machineId: string): void;
    sshVersion(): Promise<SshVersionInfo>;
    sync(): void;
    close(flushExecFallbacks?: boolean): void;
}

function makeAbortError(): Error {
    const error = new Error("Aborted");

    error.name = "AbortError";

    return error;
}

/**
 * Validate a canonical path returned by a remote machine before building an `ssh://` URI (F1 /
 * rule 23). Never echoes the rejected value.
 */
export function validateAndFormatRemotePath(
    id: string,
    realPath: unknown,
    storedPlatform?: StoredPlatformName,
): string {
    if (
        typeof realPath !== "string" ||
        realPath.length === 0 ||
        realPath.length > MAX_REMOTE_SESSION_PATH_LENGTH ||
        DISALLOWED_PATH_CHARS.test(realPath) ||
        MULTI_SPACE.test(realPath)
    ) {
        throw new HttpError(400, INVALID_REMOTE_PATH_MESSAGE);
    }

    const isPosix = realPath.startsWith("/");
    const isWindows = WINDOWS_DRIVE_PATH.test(realPath);

    if (!isPosix && !(storedPlatform === "win32" && isWindows)) {
        throw new HttpError(400, INVALID_REMOTE_PATH_MESSAGE);
    }

    // A legitimate canonical path after `realpath` never contains a `..` segment (R6).
    const segments = realPath.split(/[\\/]/);

    if (segments.includes("..")) {
        throw new HttpError(400, INVALID_REMOTE_PATH_MESSAGE);
    }

    let formatted: string;
    let reparsed: { readonly id: string; readonly path: string };

    try {
        formatted = formatAddress(id, realPath);
        reparsed = parseAddress(formatted);
    } catch {
        throw new HttpError(400, INVALID_REMOTE_PATH_MESSAGE);
    }

    const expectedPath = isWindows ? realPath.replaceAll("\\", "/") : realPath;

    if (reparsed.id !== id || reparsed.path !== expectedPath) {
        throw new HttpError(400, INVALID_REMOTE_PATH_MESSAGE);
    }

    return formatted;
}

/**
 * Fail-closed `ExecutionEnv` returned when a machine is missing, disabled, lacks an accepted host
 * key, or is blocked by a changed host key. Starts no subprocesses.
 */
export class UnavailableExecutionEnv implements ExecutionEnv {
    readonly id: string;
    cwd: string;
    readonly #reason: string;

    constructor(id: string, cwd: string, reason: string) {
        this.id = `pocket-remote-unavailable:${id}`;
        this.cwd = cwd;
        this.#reason = reason;
    }

    #fileErr<T>(path?: string): Promise<Result<T, FileError>> {
        return Promise.resolve(err(new FileError("unknown", this.#reason, path)));
    }

    absolutePath(path: string) {
        return this.#fileErr<string>(path);
    }

    joinPath() {
        return this.#fileErr<string>();
    }

    readTextFile(path: string) {
        return this.#fileErr<string>(path);
    }

    openTextLineReader(path: string) {
        return this.#fileErr<never>(path);
    }

    readTextLines(path: string) {
        return this.#fileErr<string[]>(path);
    }

    readBinaryFile(path: string) {
        return this.#fileErr<Uint8Array>(path);
    }

    openBinaryReader(path: string) {
        return this.#fileErr<never>(path);
    }

    writeFile(path: string) {
        return this.#fileErr<void>(path);
    }

    appendFile(path: string) {
        return this.#fileErr<void>(path);
    }

    truncateFile(path: string) {
        return this.#fileErr<void>(path);
    }

    flushFile(path: string) {
        return this.#fileErr<void>(path);
    }

    flushDir(path: string) {
        return this.#fileErr<void>(path);
    }

    renameFile(sourcePath: string) {
        return this.#fileErr<void>(sourcePath);
    }

    fileInfo(path: string) {
        return this.#fileErr<never>(path);
    }

    listDir(path: string) {
        return this.#fileErr<never>(path);
    }

    listFiles(path: string) {
        return this.#fileErr<never>(path);
    }

    openDirReader(path: string) {
        return this.#fileErr<never>(path);
    }

    watch() {
        return this.#fileErr<never>();
    }

    canonicalPath(path: string) {
        return this.#fileErr<string>(path);
    }

    exists(path: string) {
        return this.#fileErr<boolean>(path);
    }

    createDir(path: string) {
        return this.#fileErr<void>(path);
    }

    remove(path: string) {
        return this.#fileErr<void>(path);
    }

    createTempDir() {
        return this.#fileErr<string>();
    }

    createTempFile() {
        return this.#fileErr<string>();
    }

    exec(): Promise<Result<ShellExecResult, ExecutionError>> {
        return Promise.resolve(err(new ExecutionError("spawn_error", this.#reason)));
    }

    async cleanup(): Promise<void> {
        // No subprocesses were started.
    }
}

function toMachineEntry(machine: StoredMachine): MachineEntry {
    if (machine.mode === "user-config") {
        return {
            mode: "user-config",
            id: machine.id,
            alias: machine.host,
            ...(machine.platform === undefined ? {} : { platform: machine.platform }),
        };
    }

    return {
        mode: "managed",
        id: machine.id,
        host: machine.host,
        ...(machine.user === undefined ? {} : { user: machine.user }),
        ...(machine.port === undefined ? {} : { port: machine.port }),
        ...(machine.identityFile === undefined ? {} : { identityFile: machine.identityFile }),
        ...(machine.proxyJump === undefined ? {} : { proxyJump: machine.proxyJump }),
        ...(machine.platform === undefined ? {} : { platform: machine.platform }),
    };
}

/**
 * Build the registry, lazy `MachineConnections`, and `ssh` `WorkspaceProvider` for `host.dataDir`.
 *
 * Creates nothing under `x.pocket-remote/` while zero machines are stored (security rule 32).
 */
export function createRemoteMachinesRuntime(
    host: Pick<PocketHost, "dataDir"> &
        Partial<
            Pick<
                PocketHost,
                | "redactHidden"
                | "redactHiddenSafe"
                | "notice"
                | "roleOf"
                | "cwdOf"
                | "activity"
                | "workspacePolicyChanged"
                | "onOwnerAuthChanged"
            >
        >,
    options?: RemoteMachinesOptions,
): RemoteMachinesRuntime {
    const folder = join(host.dataDir, "x.pocket-remote");
    const configFile = join(folder, "ssh_config");
    const userModeConfigFile = join(folder, "ssh_config.user");
    const knownHostsFile = join(folder, "known_hosts");
    const registry = new MachineRegistry({ folder, configFile, userModeConfigFile });
    const audit = new AuditLog({
        folder,
        ...(host.redactHidden === undefined ? {} : { redactHidden: host.redactHidden }),
        ...(options?.now === undefined ? {} : { now: options.now }),
        onWriteError: (message) => {
            host.notice?.("warning", message);
        },
    });
    const execTracker = new ToolExecTracker(audit);
    const knownHostsCache = new KnownHostsCache(knownHostsFile);
    const trustQueue = new SerialQueue(`${registry.file}#trust-commit`);
    const redact = createRedactor(host);
    const redactSafe = createRedactorSafe(host);
    const cleanText = (text: string): string => cleanRemoteText(text, redact);

    let connections: MachineConnections | undefined;
    let machinesById = new Map<string, StoredMachine>();
    let managedList: StoredMachine[] = [];
    const machineLogs = new Map<string, string[]>();
    const userNames = new Map<string, string>();
    const recordedSessionStarts = new Map<number, Promise<void>>();
    const trackedSessions = new Map<
        number,
        { machineId: string; archived: boolean; updatedAt: number }
    >();
    const busyConversations = new Set<number>();
    const activeWorkspaceWrites = new Map<string, number>();
    const pendingTerminalOpens = new Map<string, number>();
    const terminalGenerations = new Map<string, number>();
    let terminalActiveCheck: (machineId: string) => boolean = () => false;
    let lastFileStamp: string | undefined;
    let lastKnownHostsStamp: string | undefined;
    let lastStampCheckAt = 0;
    let lastMachinesFingerprint: string | undefined;
    let lastMachineBaseFingerprints = new Map<string, string>();
    let lastMachineRouteFingerprints = new Map<string, string>();
    let lastMachineMcpFingerprints = new Map<string, Map<string, string>>();
    const machineGenerations = new Map<string, number>();
    const testMachineGenerations = new Map<string, number>();
    let trustGeneration = 0;
    let ownerAuthGeneration = 0;
    const ownerAuthListeners = new Set<() => void>();
    const mcpInvalidationListeners = new Set<
        (machineId?: string, serverId?: string, reason?: string) => void
    >();
    const runtimeNonce = randomBytes(8).toString("hex");
    let stateGeneration = 0;
    let sshVersionPromise: Promise<SshVersionInfo> | undefined;
    let closed = false;

    const dependentMachinesOf = (hopId: string): string[] => {
        const affected = new Set<string>([hopId]);

        for (const machine of machinesById.values()) {
            try {
                if (routeForMachine(machine).includes(hopId)) {
                    affected.add(machine.id);
                }
            } catch {
                // Ignore broken routes while propagating invalidation.
            }
        }

        return [...affected];
    };

    const bumpMachineGeneration = (machineId: string): void => {
        for (const affectedId of dependentMachinesOf(machineId)) {
            machineGenerations.set(affectedId, (machineGenerations.get(affectedId) ?? 0) + 1);
        }
    };

    const bumpTestMachineGeneration = (machineId: string): void => {
        for (const affectedId of dependentMachinesOf(machineId)) {
            testMachineGenerations.set(
                affectedId,
                (testMachineGenerations.get(affectedId) ?? 0) + 1,
            );
        }
    };

    const onOwnerAuthChanged = (listener: () => void): (() => void) => {
        if (closed) {
            return () => {};
        }

        ownerAuthListeners.add(listener);

        return () => {
            ownerAuthListeners.delete(listener);
        };
    };

    const unsubscribeOwnerAuth =
        typeof host.onOwnerAuthChanged === "function"
            ? host.onOwnerAuthChanged(() => {
                  ownerAuthGeneration += 1;

                  for (const listener of [...ownerAuthListeners]) {
                      try {
                          listener();
                      } catch {
                          // Listeners must never block owner auth notifications.
                      }
                  }
              })
            : () => {};

    const terminateMcp = (machineId?: string, serverId?: string, reason?: string): void => {
        const targets =
            machineId === undefined
                ? [undefined]
                : serverId !== undefined
                  ? [machineId]
                  : dependentMachinesOf(machineId);

        for (const targetId of targets) {
            for (const listener of [...mcpInvalidationListeners]) {
                try {
                    listener(targetId, serverId, reason);
                } catch {
                    // Listeners must never block teardown.
                }
            }
        }
    };

    const onMcpInvalidate = (
        listener: (machineId?: string, serverId?: string, reason?: string) => void,
    ): (() => void) => {
        mcpInvalidationListeners.add(listener);

        return () => {
            mcpInvalidationListeners.delete(listener);
        };
    };

    const rememberUser = (actor: AuditActor): void => {
        if (actor.id !== "" && actor.name !== "") {
            userNames.set(actor.id, actor.name);
        }
    };

    const resolveActor = (personId: string | undefined): AuditActor | undefined => {
        if (personId === undefined || personId === "") {
            return undefined;
        }

        const known = userNames.get(personId);

        if (known !== undefined) {
            return { id: personId, name: known };
        }

        const role = host.roleOf?.(personId);

        return { id: personId, name: role === "owner" ? "Owner" : personId };
    };

    const recordSessionStart = (
        conversationId: number,
        machine: string,
        remoteFolder: string,
        by?: AuditActor,
    ): Promise<void> => {
        const existing = recordedSessionStarts.get(conversationId);

        if (existing !== undefined) {
            return existing;
        }

        if (by !== undefined) {
            rememberUser(by);
        }

        const pending = audit.record({
            kind: "session-start",
            machine,
            conversation: conversationId,
            folder: remoteFolder,
            ...(by === undefined ? {} : { by }),
        });

        if (recordedSessionStarts.size >= 1_000) {
            const oldest = recordedSessionStarts.keys().next().value;

            if (oldest !== undefined) {
                recordedSessionStarts.delete(oldest);
            }
        }

        recordedSessionStarts.set(conversationId, pending);

        return pending;
    };

    const recordMachineLog = (id: string, text: string): void => {
        const incoming: string[] = [];

        for (const rawLine of text.split(/\r?\n/)) {
            const cleaned = cleanText(rawLine);

            if (cleaned !== "") {
                incoming.push(cleaned);
            }
        }

        if (incoming.length === 0) {
            return;
        }

        const existing = machineLogs.get(id) ?? [];
        const combined = [...existing, ...incoming];

        machineLogs.set(
            id,
            combined.length > MAX_MACHINE_LOG_LINES
                ? combined.slice(-MAX_MACHINE_LOG_LINES)
                : combined,
        );
    };

    const machineLog = (id: string): string[] => [...(machineLogs.get(id) ?? [])];

    const trackSession = (
        conversationId: number,
        cwd: string,
        archived?: boolean,
        updatedAt?: number,
    ): void => {
        if (!cwd.startsWith("ssh://")) {
            return;
        }

        let parsed;

        try {
            parsed = parseAddress(cwd);
        } catch {
            return;
        }

        const existing = trackedSessions.get(conversationId);

        trackedSessions.set(conversationId, {
            machineId: parsed.id,
            archived: archived ?? existing?.archived ?? false,
            updatedAt: updatedAt ?? existing?.updatedAt ?? Date.now(),
        });
    };

    const syncSessions = (sessions: readonly WebSession[]): void => {
        trackedSessions.clear();

        for (const session of sessions) {
            trackSession(session.id, session.cwd, session.archived, session.updatedAt);
        }
    };

    const setSessionArchived = (conversationId: number, archived: boolean): void => {
        const existing = trackedSessions.get(conversationId);

        if (existing !== undefined) {
            existing.archived = archived;
        }
    };

    const untrackSession = (conversationId: number): void => {
        trackedSessions.delete(conversationId);
        busyConversations.delete(conversationId);
    };

    const setConversationBusy = (conversationId: number, busy: boolean): void => {
        if (busy) {
            busyConversations.add(conversationId);
        } else {
            busyConversations.delete(conversationId);
        }
    };

    const hasActiveTerminal = (machineId: string): boolean => {
        return (pendingTerminalOpens.get(machineId) ?? 0) > 0 || terminalActiveCheck(machineId);
    };

    const hasBusySession = (machineId: string): boolean => {
        if ((activeWorkspaceWrites.get(machineId) ?? 0) > 0) {
            return true;
        }

        if (execTracker.hasActive(machineId)) {
            return true;
        }

        for (const cid of busyConversations) {
            const cwd = host.cwdOf?.(cid as unknown as Parameters<PocketHost["cwdOf"]>[0]);

            if (cwd !== undefined && cwd.startsWith("ssh://")) {
                try {
                    if (parseAddress(cwd).id === machineId) {
                        return true;
                    }
                } catch {
                    // Ignore malformed addresses.
                }
            } else if (trackedSessions.get(cid)?.machineId === machineId) {
                return true;
            }
        }

        return false;
    };

    const setTerminalActiveCheck = (check: (machineId: string) => boolean): void => {
        terminalActiveCheck = check;
    };

    const notifyTerminalStateChanged = (machineId: string): void => {
        terminalGenerations.set(machineId, (terminalGenerations.get(machineId) ?? 0) + 1);
        bumpMachineGeneration(machineId);
    };

    const acquireWorkspaceWrite = (machineId: string): (() => void) => {
        if (closed) {
            throw new WorkspaceAccessError("unavailable", "Remote workspace is unavailable.");
        }

        syncIfChanged(true);

        if (availabilityProblem(machineId) !== undefined) {
            throw new WorkspaceAccessError("unavailable", "Remote workspace is unavailable.");
        }

        if (hasActiveTerminal(machineId)) {
            throw new WorkspaceAccessError(
                "conflict",
                "A human terminal is currently open on this remote machine. Close it before making remote workspace changes.",
            );
        }

        activeWorkspaceWrites.set(machineId, (activeWorkspaceWrites.get(machineId) ?? 0) + 1);

        let released = false;

        return () => {
            if (released) {
                return;
            }

            released = true;
            const next = (activeWorkspaceWrites.get(machineId) ?? 1) - 1;

            if (next <= 0) {
                activeWorkspaceWrites.delete(machineId);
            } else {
                activeWorkspaceWrites.set(machineId, next);
            }
        };
    };

    const tryBeginTerminalOpen = (machineId: string): (() => void) | undefined => {
        if (closed || hasBusySession(machineId)) {
            return undefined;
        }

        const wasActive = hasActiveTerminal(machineId);

        pendingTerminalOpens.set(machineId, (pendingTerminalOpens.get(machineId) ?? 0) + 1);

        if (!wasActive) {
            notifyTerminalStateChanged(machineId);
        }

        let released = false;

        return () => {
            if (released) {
                return;
            }

            released = true;
            const next = (pendingTerminalOpens.get(machineId) ?? 1) - 1;

            if (next <= 0) {
                pendingTerminalOpens.delete(machineId);
            } else {
                pendingTerminalOpens.set(machineId, next);
            }

            if (!closed && !hasActiveTerminal(machineId)) {
                notifyTerminalStateChanged(machineId);
            }
        };
    };

    const postMachineActivity = async (
        machineId: string,
        text: string,
        activityOptions?: { readonly by?: string; readonly sessions?: readonly WebSession[] },
    ): Promise<void> => {
        if (typeof host.activity !== "function") {
            return;
        }

        if (activityOptions?.sessions !== undefined) {
            syncSessions(activityOptions.sessions);
        }

        const targets: { id: number; updatedAt: number }[] = [];

        for (const [id, entry] of trackedSessions) {
            if (entry.machineId === machineId && !entry.archived) {
                targets.push({ id, updatedAt: entry.updatedAt });
            }
        }

        targets.sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);

        for (const target of targets.slice(0, MAX_ACTIVITY_SESSIONS)) {
            try {
                await host.activity(
                    target.id as unknown as ConversationId,
                    text,
                    activityOptions?.by,
                );
            } catch {
                // Activity lines are best-effort and never block machine actions.
            }
        }
    };

    const readFileStamp = (filePath: string): string => {
        try {
            const stat = lstatSync(filePath);

            return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
        } catch {
            return "missing";
        }
    };

    const sync = (): void => {
        if (closed) {
            return;
        }

        lastFileStamp = readFileStamp(registry.file);
        const nextKnownHostsStamp = readFileStamp(knownHostsFile);

        if (lastKnownHostsStamp !== undefined && nextKnownHostsStamp !== lastKnownHostsStamp) {
            stateGeneration += 1;
            trustGeneration += 1;
            knownHostsCache.refresh();
            connections?.invalidateKnownHosts();
            terminateMcp(undefined, undefined, "Remote machine host key trust changed.");
        }

        lastKnownHostsStamp = nextKnownHostsStamp;
        lastStampCheckAt = Date.now();
        const { machines } = registry.readSync();
        const nextBaseFingerprints = new Map<string, string>();
        const nextRouteFingerprints = new Map<string, string>();
        const nextMcpFingerprints = new Map<string, Map<string, string>>();

        for (const machine of machines) {
            nextBaseFingerprints.set(
                machine.id,
                JSON.stringify([
                    machine.id,
                    machine.mode,
                    machine.enabled,
                    machine.host,
                    machine.user ?? null,
                    machine.port ?? null,
                    machine.identityFile ?? null,
                    machine.proxyJump ?? null,
                    machine.platform?.platform ?? null,
                ]),
            );
            nextRouteFingerprints.set(
                machine.id,
                JSON.stringify([
                    machine.id,
                    machine.mode,
                    machine.enabled,
                    machine.addedAt,
                    machine.host,
                    machine.user ?? null,
                    machine.port ?? null,
                    machine.identityFile ?? null,
                    machine.proxyJump ?? null,
                ]),
            );

            const serverMap = new Map<string, string>();

            for (const server of machine.mcpServers ?? []) {
                serverMap.set(
                    server.id,
                    JSON.stringify([server.id, server.enabled, server.command, server.args]),
                );
            }

            nextMcpFingerprints.set(machine.id, serverMap);
        }

        const nextFingerprint = JSON.stringify([
            [...nextBaseFingerprints.entries()],
            [...nextMcpFingerprints.entries()].map(([id, map]) => [id, [...map.entries()]]),
        ]);
        const baseChangedIds: string[] = [];
        const routeChangedIds = new Set<string>();
        const serverChangedPairs: { machineId: string; serverId: string }[] = [];

        if (lastMachinesFingerprint !== undefined && nextFingerprint !== lastMachinesFingerprint) {
            stateGeneration += 1;

            for (const [id, prevBase] of lastMachineBaseFingerprints) {
                if (nextBaseFingerprints.get(id) !== prevBase) {
                    baseChangedIds.push(id);
                } else {
                    const prevServers = lastMachineMcpFingerprints.get(id) ?? new Map();
                    const nextServers = nextMcpFingerprints.get(id) ?? new Map();

                    for (const [serverId, prevSig] of prevServers) {
                        if (nextServers.get(serverId) !== prevSig) {
                            serverChangedPairs.push({ machineId: id, serverId });
                        }
                    }

                    for (const serverId of nextServers.keys()) {
                        if (!prevServers.has(serverId)) {
                            machineGenerations.set(id, (machineGenerations.get(id) ?? 0) + 1);
                        }
                    }
                }
            }

            for (const id of nextBaseFingerprints.keys()) {
                if (!lastMachineBaseFingerprints.has(id)) {
                    machineGenerations.set(id, (machineGenerations.get(id) ?? 0) + 1);
                }
            }
        }

        if (lastMachinesFingerprint !== undefined) {
            for (const [id, prevRoute] of lastMachineRouteFingerprints) {
                if (nextRouteFingerprints.get(id) !== prevRoute) {
                    routeChangedIds.add(id);
                }
            }

            for (const id of nextRouteFingerprints.keys()) {
                if (!lastMachineRouteFingerprints.has(id)) {
                    routeChangedIds.add(id);
                }
            }
        }

        const preSyncRouteAffected = new Set<string>();

        for (const changedId of routeChangedIds) {
            for (const affectedId of dependentMachinesOf(changedId)) {
                preSyncRouteAffected.add(affectedId);
            }
        }

        lastMachineBaseFingerprints = nextBaseFingerprints;
        lastMachineRouteFingerprints = nextRouteFingerprints;
        lastMachineMcpFingerprints = nextMcpFingerprints;
        lastMachinesFingerprint = nextFingerprint;

        machinesById = new Map(machines.map((machine) => [machine.id, machine]));
        managedList = machines.filter((machine) => machine.mode === "managed");

        for (const changedId of routeChangedIds) {
            for (const affectedId of dependentMachinesOf(changedId)) {
                preSyncRouteAffected.add(affectedId);
            }
        }

        for (const affectedId of preSyncRouteAffected) {
            testMachineGenerations.set(
                affectedId,
                (testMachineGenerations.get(affectedId) ?? 0) + 1,
            );
        }

        for (const changedId of baseChangedIds) {
            bumpMachineGeneration(changedId);
            terminateMcp(
                changedId,
                undefined,
                `Remote machine "${changedId}" configuration changed.`,
            );
        }

        for (const { machineId, serverId } of serverChangedPairs) {
            machineGenerations.set(machineId, (machineGenerations.get(machineId) ?? 0) + 1);
            terminateMcp(
                machineId,
                serverId,
                `Remote MCP server "${serverId}" on "${machineId}" changed.`,
            );
        }

        for (const id of machineLogs.keys()) {
            if (!machinesById.has(id)) {
                machineLogs.delete(id);
            }
        }

        if (machines.length === 0) {
            if (connections !== undefined) {
                connections.reconfigure([], new Set());
            }

            return;
        }

        const entries = machines.map(toMachineEntry);
        const disabledIds = new Set(
            machines.filter((machine) => !machine.enabled).map((machine) => machine.id),
        );

        if (connections === undefined) {
            connections = new MachineConnections({
                machines: entries,
                disabledIds,
                configFile,
                userModeConfigFile,
                knownHostsFile,
                onLog: recordMachineLog,
                onConnect: (machineId) => {
                    void audit.record({ kind: "connect", machine: machineId });
                },
                onDisconnect: (machineId, reason) => {
                    void audit.record({
                        kind: "disconnect",
                        machine: machineId,
                        detail: reason,
                    });
                },
                onDaemonDeploy: (machineId, remotePath) => {
                    void audit.record({
                        kind: "daemon-deploy",
                        machine: machineId,
                        detail: remotePath,
                    });
                },
                onKeyChangedSeen: (machineId, message) => {
                    stateGeneration += 1;
                    bumpMachineGeneration(machineId);
                    bumpTestMachineGeneration(machineId);
                    terminateMcp(
                        machineId,
                        undefined,
                        `Host key of remote machine "${machineId}" changed.`,
                    );
                    void audit.record({
                        kind: "key-changed-seen",
                        machine: machineId,
                        error: message,
                    });

                    const label = machinesById.get(machineId)?.name ?? machineId;

                    void postMachineActivity(
                        machineId,
                        `Host key of ${label} changed: the machine is stopped until the owner checks it`,
                    );
                    void notifyPolicyChanged(machineId);
                },
                ...(options?.userConfigFile === undefined
                    ? {}
                    : { userConfigFile: options.userConfigFile }),
                ...(options?.ssh === undefined ? {} : { ssh: options.ssh }),
                ...(options?.connectionDeps === undefined ? {} : { deps: options.connectionDeps }),
            });
        } else {
            connections.reconfigure(entries, disabledIds);
        }
    };

    const syncIfChanged = (forceStampCheck = false): void => {
        if (closed) {
            return;
        }

        const now = Date.now();

        if (!forceStampCheck && now - lastStampCheckAt < REGISTRY_STAMP_INTERVAL_MS) {
            return;
        }

        lastStampCheckAt = now;

        if (readFileStamp(registry.file) !== lastFileStamp) {
            sync();
        } else {
            const nextKnownHostsStamp = readFileStamp(knownHostsFile);

            if (lastKnownHostsStamp !== undefined && nextKnownHostsStamp !== lastKnownHostsStamp) {
                lastKnownHostsStamp = nextKnownHostsStamp;
                stateGeneration += 1;
                trustGeneration += 1;
                knownHostsCache.refresh();
                connections?.invalidateKnownHosts();
                terminateMcp(undefined, undefined, "Remote machine host key trust changed.");
            }
        }
    };

    const routeForMachine = (machine: StoredMachine): string[] => {
        if (machine.mode === "user-config") {
            return [machine.id];
        }

        return routeOf(managedList, machine.id);
    };

    const routeOfId = (id: string): string[] => {
        syncIfChanged();
        const machine = machinesById.get(id);

        if (machine === undefined) {
            return [];
        }

        return routeForMachine(machine);
    };

    const hasAcceptedKeyForId = (id: string): boolean => {
        return knownHostsCache.has(hostKeyAlias(id));
    };

    const hasCertAuthorityForId = (id: string): boolean => {
        return knownHostsCache.hasCertAuthority(hostKeyAlias(id));
    };

    const invalidateKnownHosts = (): void => {
        stateGeneration += 1;
        trustGeneration += 1;
        lastKnownHostsStamp = readFileStamp(knownHostsFile);
        knownHostsCache.refresh();
        connections?.invalidateKnownHosts();
        terminateMcp(undefined, undefined, "Remote machine host key trust changed.");
    };

    const notifyPolicyChanged = async (machineId: string): Promise<void> => {
        syncIfChanged(true);

        if (typeof host.workspacePolicyChanged === "function") {
            await host.workspacePolicyChanged(`ssh://${machineId}`);
        }
    };

    const knownHostsRouteDigest = (route: readonly string[]): string | undefined => {
        if (route.length === 0 || !existsSync(knownHostsFile)) {
            knownHostsCache.refresh();
            connections?.invalidateKnownHosts();

            return undefined;
        }

        let text: string;

        try {
            text = readFileSync(knownHostsFile, "utf8");
        } catch {
            knownHostsCache.refresh();
            connections?.invalidateKnownHosts();

            return undefined;
        }

        const aliases = new Map<string, string[]>();

        for (const hopId of route) {
            aliases.set(hostKeyAlias(hopId), []);
        }

        for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();

            if (line === "" || line.startsWith("#")) {
                continue;
            }

            const parts = line.split(/\s+/);

            if (parts[0] === "@cert-authority") {
                const patterns = (parts[1] ?? "").split(",");
                const type = parts[2] ?? "";
                const key = parts[3] ?? "";

                if (type === "" || key === "") {
                    continue;
                }

                for (const pattern of patterns) {
                    const bucket = aliases.get(pattern);

                    if (bucket !== undefined) {
                        bucket.push(`ca ${type} ${key}`);
                    }
                }

                continue;
            }

            if (parts[0]?.startsWith("@")) {
                continue;
            }

            const patterns = (parts[0] ?? "").split(",");
            const type = parts[1] ?? "";
            const key = parts[2] ?? "";

            if (type === "" || key === "") {
                continue;
            }

            for (const pattern of patterns) {
                const bucket = aliases.get(pattern);

                if (bucket !== undefined) {
                    bucket.push(`plain ${type} ${key}`);
                }
            }
        }

        const canonical: [string, string[]][] = [];

        for (const hopId of route) {
            const entries = aliases.get(hostKeyAlias(hopId)) ?? [];

            if (entries.length === 0) {
                knownHostsCache.refresh();
                connections?.invalidateKnownHosts();

                return undefined;
            }

            entries.sort();
            canonical.push([hopId, entries]);
        }

        return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
    };

    const testTrustToken = (machineId: string): string | undefined => {
        if (closed) {
            return undefined;
        }

        syncIfChanged(true);

        const machine = machinesById.get(machineId);

        if (machine === undefined || !machine.enabled) {
            return undefined;
        }

        let route: string[];

        try {
            route = routeForMachine(machine);
        } catch {
            return undefined;
        }

        const khDigest = knownHostsRouteDigest(route);

        if (khDigest === undefined) {
            return undefined;
        }

        if (availabilityProblem(machineId) !== undefined) {
            return undefined;
        }

        const activeConnections = connections;

        if (activeConnections === undefined || !activeConnections.hasMachine(machineId)) {
            return undefined;
        }

        if (activeConnections.lastHostKeyError(machineId) instanceof HostKeyChangedError) {
            return undefined;
        }

        if (activeConnections.missingAcceptedKeyHop(machineId) !== undefined) {
            return undefined;
        }

        const hops = route.map((hopId) => ({
            id: hopId,
            rev: testMachineGenerations.get(hopId) ?? 0,
            fp: lastMachineRouteFingerprints.get(hopId) ?? "",
        }));

        return createHash("sha256")
            .update(
                JSON.stringify({
                    runtimeNonce,
                    machineId,
                    trustGeneration,
                    hops,
                    khDigest,
                }),
            )
            .digest("hex");
    };

    const mcpGeneration = (machineId: string): string | undefined => {
        if (closed) {
            return undefined;
        }

        syncIfChanged(true);

        if (availabilityProblem(machineId) !== undefined) {
            return undefined;
        }

        if (!machinesById.has(machineId)) {
            return undefined;
        }

        const rev = machineGenerations.get(machineId) ?? 0;

        return `${runtimeNonce}:${machineId}:${rev}:${trustGeneration}`;
    };

    const availabilityProblem = (
        id: string,
    ): { readonly status: 400 | 409; readonly message: string } | undefined => {
        const machine = machinesById.get(id);

        if (machine === undefined) {
            return {
                status: 400,
                message: `Remote machine "${id}" was removed or is not configured.`,
            };
        }

        if (!machine.enabled) {
            return {
                status: 409,
                message: `Remote machine "${id}" is turned off.`,
            };
        }

        if (machine.mode === "user-config" && !jumpAllowed(userModeConfigFile)) {
            return {
                status: 409,
                message: jumpPathRefusalReason("user-config"),
            };
        }

        if (
            machine.mode === "managed" &&
            machine.proxyJump !== undefined &&
            !jumpAllowed(configFile)
        ) {
            return {
                status: 409,
                message: jumpPathRefusalReason("proxyJump"),
            };
        }

        const route = routeForMachine(machine);

        for (const hopId of route.slice(0, -1)) {
            const hop = machinesById.get(hopId);

            if (hop === undefined) {
                return {
                    status: 409,
                    message: `Jump host "${hopId}" for remote machine "${id}" was removed.`,
                };
            }

            if (!hop.enabled) {
                return {
                    status: 409,
                    message: `Jump host "${hopId}" for remote machine "${id}" is turned off.`,
                };
            }
        }

        for (const hopId of route) {
            if (!knownHostsCache.has(hostKeyAlias(hopId))) {
                if (hopId !== id) {
                    return {
                        status: 409,
                        message: `The host key of jump host "${hopId}" is not trusted yet; accept it in Menu → Machines before connecting to "${id}".`,
                    };
                }

                return {
                    status: 409,
                    message: `The host key of remote machine "${id}" is not trusted yet; scan and accept its fingerprint in Menu → Machines.`,
                };
            }
        }

        const hostKeyError = connections?.lastHostKeyError(id);

        if (hostKeyError instanceof HostKeyChangedError) {
            return {
                status: 409,
                message: cleanText(hostKeyError.message),
            };
        }

        return undefined;
    };

    const unsubscribeRegistry = registry.onChange(() => {
        sync();
    });
    const unsubscribeFile = onRegistryFileChange(registry.file, () => {
        sync();
    });

    // Initial read only: creates nothing on disk when no machines exist (rule 32).
    sync();

    const close = (flushExecFallbacks = false): void => {
        closed = true;
        stateGeneration += 1;
        terminateMcp(undefined, undefined, "Remote machines extension closed.");
        mcpInvalidationListeners.clear();
        unsubscribeOwnerAuth();
        ownerAuthListeners.clear();
        unsubscribeRegistry();
        unsubscribeFile();
        execTracker.close(flushExecFallbacks);
        connections?.close(undefined, "closed by the app");
        activeWorkspaceWrites.clear();
        pendingTerminalOpens.clear();
        machineLogs.clear();
    };

    const provider: WorkspaceProvider = {
        isolated: true,

        async resolveCwd(cwd: string, signal?: AbortSignal): Promise<string> {
            signal?.throwIfAborted();
            const { id, path } = parseAddress(cwd);

            syncIfChanged(true);

            const problem = availabilityProblem(id);

            if (problem !== undefined) {
                throw new HttpError(problem.status, problem.message);
            }

            const activeConnections = connections;

            if (activeConnections === undefined) {
                throw new HttpError(
                    400,
                    `Remote machine "${id}" was removed or is not configured.`,
                );
            }

            const machine = machinesById.get(id);
            const env =
                options?.envOverride !== undefined
                    ? options.envOverride(id, path)
                    : activeConnections.env(id, path);
            const ctx =
                signal === undefined
                    ? BACKGROUND_CONTEXT
                    : withAbortSignal(signal, BACKGROUND_CONTEXT);

            const canonicalResult = await awaitWithContext(env.canonicalPath(path, ctx), ctx);

            signal?.throwIfAborted();

            if (!canonicalResult.ok) {
                if (canonicalResult.error.code === "aborted") {
                    throw makeAbortError();
                }

                const hostKeyErr = activeConnections.lastHostKeyError(id);

                if (hostKeyErr instanceof HostKeyChangedError) {
                    throw new HttpError(409, cleanText(hostKeyErr.message));
                }

                throw new HttpError(
                    400,
                    cleanText(
                        `Could not resolve remote folder "${path}" on "${id}": ${canonicalResult.error.message}`,
                    ),
                );
            }

            const realPath = canonicalResult.value;
            const formatted = validateAndFormatRemotePath(
                id,
                realPath,
                machine?.platform?.platform,
            );
            const infoResult = await awaitWithContext(env.fileInfo(realPath, ctx), ctx);

            signal?.throwIfAborted();

            if (!infoResult.ok) {
                if (infoResult.error.code === "aborted") {
                    throw makeAbortError();
                }

                throw new HttpError(
                    400,
                    cleanText(
                        `Could not inspect remote folder "${realPath}" on "${id}": ${infoResult.error.message}`,
                    ),
                );
            }

            if (infoResult.value.kind !== "directory") {
                throw new HttpError(400, `Remote path "${realPath}" on "${id}" is not a folder.`);
            }

            return formatted;
        },

        env(cwd: string): ExecutionEnv {
            let parsed: { id: string; path: string };

            try {
                parsed = parseAddress(cwd);
            } catch (error) {
                return new UnavailableExecutionEnv(
                    "invalid",
                    cwd,
                    cleanText(error instanceof Error ? error.message : String(error)),
                );
            }

            syncIfChanged();

            const problem = availabilityProblem(parsed.id);

            if (problem !== undefined) {
                return new UnavailableExecutionEnv(parsed.id, parsed.path, problem.message);
            }

            const activeConnections = connections;

            if (activeConnections === undefined) {
                return new UnavailableExecutionEnv(
                    parsed.id,
                    parsed.path,
                    `Remote machine "${parsed.id}" was removed or is not configured.`,
                );
            }

            if (options?.envOverride !== undefined) {
                return options.envOverride(parsed.id, parsed.path);
            }

            try {
                return wrapAuditEnv(
                    activeConnections.env(parsed.id, parsed.path),
                    parsed.id,
                    execTracker,
                );
            } catch (error) {
                return new UnavailableExecutionEnv(
                    parsed.id,
                    parsed.path,
                    cleanText(error instanceof Error ? error.message : String(error)),
                );
            }
        },

        unavailable(cwd: string): string | undefined {
            let parsed: { id: string; path: string };

            try {
                parsed = parseAddress(cwd);
            } catch (error) {
                return cleanText(error instanceof Error ? error.message : String(error));
            }

            syncIfChanged();

            return availabilityProblem(parsed.id)?.message;
        },

        describe(cwd: string): { platform?: string; displayPath: string } | undefined {
            let parsed: { id: string; path: string };

            try {
                parsed = parseAddress(cwd);
            } catch {
                return undefined;
            }

            syncIfChanged();

            const machine = machinesById.get(parsed.id);
            const platform = machine?.platform?.platform;

            return {
                displayPath: displayPath(parsed.path, platform),
                ...(platform === undefined ? {} : { platform }),
            };
        },

        maySteer(_cwd: string, user: { id: string; role: string }): boolean {
            return user.role === "owner";
        },

        workspaceAccess(cwd: string): WorkspaceAccess | undefined {
            if (closed) {
                return undefined;
            }

            let parsed: { id: string; path: string };

            try {
                parsed = parseAddress(cwd);
            } catch {
                return undefined;
            }

            syncIfChanged();

            if (availabilityProblem(parsed.id) !== undefined) {
                return undefined;
            }

            const machine = machinesById.get(parsed.id);

            if (machine === undefined) {
                return undefined;
            }

            const checkAvailable = (): string | undefined => {
                if (closed) {
                    return "Remote machines extension is closed.";
                }

                syncIfChanged(true);

                return availabilityProblem(parsed.id)?.message;
            };

            const generation = (): number => {
                syncIfChanged(true);

                return stateGeneration + (terminalGenerations.get(parsed.id) ?? 0);
            };

            const platform = machine.platform?.platform;

            // Explicitly deny Windows platforms/paths without creating a connection or applying POSIX logic.
            if (
                platform === "win32" ||
                WINDOWS_DRIVE_PATH.test(parsed.path) ||
                parsed.path.includes("\\")
            ) {
                return new EnvWorkspaceAccess({
                    env: new UnavailableExecutionEnv(
                        parsed.id,
                        parsed.path,
                        "Read-only workspace access is not supported on Windows remotes.",
                    ),
                    rootPath: parsed.path,
                    platform: platform ?? "win32",
                    checkAvailable,
                    generation,
                });
            }

            let env: ExecutionEnv;

            if (options?.envOverride !== undefined) {
                env = options.envOverride(parsed.id, parsed.path);
            } else {
                const activeConnections = connections;

                if (activeConnections === undefined) {
                    return undefined;
                }

                try {
                    // Read-only workspace inspection uses the lazy connection directly (reads are not audited per §10).
                    env = activeConnections.env(parsed.id, parsed.path);
                } catch {
                    return undefined;
                }
            }

            return new EnvWorkspaceAccess({
                env,
                rootPath: parsed.path,
                ...(platform === undefined ? {} : { platform }),
                checkAvailable,
                generation,
                allowWrites: {
                    revertChange: true,
                    switchLocalBranch: true,
                    uploadFile: true,
                },
                acquireWriteGate: () => acquireWorkspaceWrite(parsed.id),
                onWriteAudit: (event) => {
                    void audit.record({
                        kind: "exec",
                        machine: parsed.id,
                        folder: parsed.path,
                        subject: `${event.operation}: ${event.subject}`,
                        exitCode: event.ok ? 0 : 1,
                        ...(event.detail === undefined ? {} : { detail: event.detail }),
                    });
                },
            });
        },

        workspaceWriteCapabilities(cwd: string): WorkspaceWriteCapabilities | undefined {
            if (closed) {
                return undefined;
            }

            let parsed: { id: string; path: string };

            try {
                parsed = parseAddress(cwd);
            } catch {
                return undefined;
            }

            syncIfChanged(true);

            if (availabilityProblem(parsed.id) !== undefined) {
                return undefined;
            }

            const machine = machinesById.get(parsed.id);

            if (machine === undefined) {
                return undefined;
            }

            const platform = machine.platform?.platform;

            if (
                (platform !== "linux" && platform !== "darwin" && platform !== "android") ||
                WINDOWS_DRIVE_PATH.test(parsed.path) ||
                parsed.path.includes("\\")
            ) {
                return undefined;
            }

            // Conservatively withhold M5 remote workspace writes while a human terminal is open or
            // opening on this machine so a terminal that `cd`s into a shared folder cannot race M5 mutations.
            if (hasActiveTerminal(parsed.id)) {
                return undefined;
            }

            return {
                revertChange: true,
                switchLocalBranch: true,
                uploadFile: true,
            };
        },

        workspaceGeneration(cwd: string): string | undefined {
            if (closed) {
                return undefined;
            }

            let parsed: { id: string; path: string };

            try {
                parsed = parseAddress(cwd);
            } catch {
                return undefined;
            }

            syncIfChanged(true);

            if (availabilityProblem(parsed.id) !== undefined) {
                return undefined;
            }

            const machine = machinesById.get(parsed.id);

            if (machine === undefined) {
                return undefined;
            }

            const platform = machine.platform?.platform;

            if (
                platform === "win32" ||
                WINDOWS_DRIVE_PATH.test(parsed.path) ||
                parsed.path.includes("\\")
            ) {
                return undefined;
            }

            const termGen = terminalGenerations.get(parsed.id) ?? 0;

            return `${runtimeNonce}:${parsed.id}:${stateGeneration}:${termGen}`;
        },

        shutdown(): void {
            close(false);
        },
    };

    return {
        registry,
        audit,
        execTracker,
        configFile,
        userModeConfigFile,
        knownHostsFile,
        sshProgram: options?.ssh,
        userConfigFile: options?.userConfigFile,
        userKnownHostsFile: options?.userKnownHostsFile,
        provider,
        connections: () => {
            syncIfChanged(true);

            return connections;
        },
        machinesSnapshot: () => {
            syncIfChanged(true);

            return new Map(machinesById);
        },
        withTrustLock: <T>(work: () => Promise<T>): Promise<T> => trustQueue.enqueue(work),
        hasAcceptedKey: hasAcceptedKeyForId,
        hasCertAuthority: hasCertAuthorityForId,
        invalidateKnownHosts,
        routeOf: routeOfId,
        cleanText,
        redact,
        ...(redactSafe === undefined ? {} : { redactSafe }),
        machineLog,
        rememberUser,
        resolveActor,
        recordSessionStart,
        cwdOf: (conversationId: number) =>
            host.cwdOf?.(conversationId as unknown as Parameters<PocketHost["cwdOf"]>[0]),
        syncSessions,
        trackSession,
        setSessionArchived,
        untrackSession,
        postMachineActivity,
        notifyPolicyChanged,
        mcpGeneration,
        ownerAuthGeneration: () => ownerAuthGeneration,
        isLiveUnscopedOwner: (user) => {
            if (
                closed ||
                user.role !== "owner" ||
                user.sessions !== undefined ||
                typeof user.id !== "string" ||
                user.id === ""
            ) {
                return false;
            }

            if (typeof host.roleOf === "function") {
                return host.roleOf(user.id) === "owner";
            }

            return true;
        },
        onOwnerAuthChanged,
        testTrustToken,
        onMcpInvalidate,
        terminateMcp,
        setConversationBusy,
        hasBusySession,
        tryBeginTerminalOpen,
        setTerminalActiveCheck,
        notifyTerminalStateChanged,
        sshVersion: () => {
            if (sshVersionPromise === undefined) {
                sshVersionPromise = detectSshVersion(options?.ssh);
            }

            return sshVersionPromise;
        },
        sync,
        close,
    };
}
