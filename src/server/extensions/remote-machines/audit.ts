/**
 * Append-only owner audit log (`x.pocket-remote/audit.jsonl`) for remote machines (final §10,
 * security rule 30).
 *
 * Writes one JSON object per line with `O_APPEND` (mode 0600 in a 0700 folder), rotates at 5 MB
 * keeping one previous generation (`audit.jsonl.1`), redacts hidden values and strips control /
 * escape sequences before capping lengths, and reads newest-first from the tail in blocks.
 */
import { constants as fsConstants } from "node:fs";
import { chmod, open, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { PocketHost } from "../../host.ts";
import { ensurePrivateDir, SerialQueue } from "./store.ts";
import { cleanRemoteText } from "./text.ts";

/** Default rotation threshold for `audit.jsonl` (5 MiB). */
export const MAX_AUDIT_FILE_BYTES = 5 * 1024 * 1024;
/** Default number of records returned by `AuditLog.read()`. */
export const DEFAULT_AUDIT_LIMIT = 200;
/** Hard upper bound on records returned by `AuditLog.read()`. */
export const MAX_AUDIT_LIMIT = 1_000;
/** Maximum length of `subject` (and `folder`) in an audit record. */
export const MAX_AUDIT_SUBJECT_CHARS = 500;
/** Maximum length of `error` and `detail` in an audit record. */
export const MAX_AUDIT_DETAIL_CHARS = 300;
/** Maximum length of `by.name` in an audit record. */
const MAX_ACTOR_NAME_CHARS = 100;
/** Tail read chunk size (64 KiB) so reading the latest records never loads a 5 MB file. */
const TAIL_BLOCK_BYTES = 64 * 1024;
/** Grace window before an exec matching an in-flight bash tool flushes as its own `exec` record. */
const PENDING_EXEC_FALLBACK_MS = 250;

export interface AuditActor {
    readonly id: string;
    readonly name: string;
}

export type AuditKind =
    | "add"
    | "edit"
    | "enable"
    | "disable"
    | "key-accept"
    | "key-forget"
    | "key-changed-seen"
    | "daemon-deploy"
    | "connect"
    | "disconnect"
    | "test"
    | "remove"
    | "session-start"
    | "tool"
    | "tool-blocked"
    | "exec";

export interface AuditRecord {
    readonly at: string;
    readonly kind: AuditKind;
    readonly machine: string;
    readonly by?: AuditActor;
    readonly conversation?: number;
    readonly folder?: string;
    readonly subject?: string;
    readonly exitCode?: number;
    readonly error?: string;
    readonly detail?: string;
}

export interface AuditRecordInput {
    readonly kind: AuditKind;
    readonly machine: string;
    readonly by?: AuditActor;
    readonly conversation?: number;
    readonly folder?: string;
    readonly subject?: string;
    readonly exitCode?: number;
    readonly error?: string;
    readonly detail?: string;
}

export interface AuditReadOptions {
    readonly machine?: string;
    readonly limit?: number;
}

export interface AuditLogOptions {
    /** Directory holding `audit.jsonl` (typically `<dataDir>/x.pocket-remote`). */
    readonly folder: string;
    /** Optional redactor matching `PocketHost["redactHidden"]`. */
    readonly redactHidden?: PocketHost["redactHidden"];
    /** Rotation threshold in bytes (defaults to 5 MiB; lowered in tests). */
    readonly maxFileBytes?: number;
    /** Optional clock override. */
    readonly now?: () => number;
    /** Called at most once when appending fails (wired to `host.notice`). */
    readonly onWriteError?: (message: string) => void;
}

function isAuditRecord(value: unknown): value is AuditRecord {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }

    const record = value as Record<string, unknown>;

    return (
        typeof record.at === "string" &&
        typeof record.kind === "string" &&
        typeof record.machine === "string"
    );
}

function clampLimit(limit: number | undefined): number {
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
        return DEFAULT_AUDIT_LIMIT;
    }

    return Math.min(Math.floor(limit), MAX_AUDIT_LIMIT);
}

function splitLines(buffer: Buffer): Buffer[] {
    const lines: Buffer[] = [];
    let start = 0;

    for (let i = 0; i < buffer.length; i += 1) {
        if (buffer[i] === 0x0a) {
            lines.push(buffer.subarray(start, i));
            start = i + 1;
        }
    }

    if (start < buffer.length) {
        lines.push(buffer.subarray(start));
    }

    return lines;
}

/**
 * Append-only JSONL audit log for remote machines with size-based rotation (one old generation),
 * process-wide serialized appends, redaction/sanitizing, and tail-block reading.
 *
 * Creates nothing on disk until the first `record()` call (rule 32).
 */
export class AuditLog {
    readonly folder: string;
    readonly file: string;
    readonly rotatedFile: string;
    readonly #redactHidden?: PocketHost["redactHidden"];
    readonly #maxFileBytes: number;
    readonly #now: () => number;
    readonly #onWriteError?: (message: string) => void;
    readonly #queue: SerialQueue;
    #reportedWriteError = false;

    constructor(options: AuditLogOptions) {
        this.folder = options.folder;
        this.file = join(options.folder, "audit.jsonl");
        this.rotatedFile = join(options.folder, "audit.jsonl.1");
        this.#redactHidden = options.redactHidden;
        this.#maxFileBytes = options.maxFileBytes ?? MAX_AUDIT_FILE_BYTES;
        this.#now = options.now ?? (() => Date.now());
        this.#onWriteError = options.onWriteError;
        this.#queue = new SerialQueue(this.file);
    }

    /** Format and clean an input record without touching the filesystem. */
    format(input: AuditRecordInput): AuditRecord {
        const conversation = input.conversation;
        const redact = (text: string): string =>
            this.#redactHidden === undefined
                ? text
                : this.#redactHidden(text, (conversation ?? 0) as unknown as ConversationId);

        const cleanField = (value: string | undefined, maxChars: number): string | undefined => {
            if (value === undefined) {
                return undefined;
            }

            const cleaned = cleanRemoteText(value, redact, maxChars);

            return cleaned === "" ? undefined : cleaned;
        };

        const by =
            input.by === undefined
                ? undefined
                : {
                      id: cleanRemoteText(input.by.id, undefined, MAX_ACTOR_NAME_CHARS),
                      name:
                          cleanRemoteText(input.by.name, redact, MAX_ACTOR_NAME_CHARS) ||
                          input.by.id,
                  };
        const folder = cleanField(input.folder, MAX_AUDIT_SUBJECT_CHARS);
        const subject = cleanField(input.subject, MAX_AUDIT_SUBJECT_CHARS);
        const error = cleanField(input.error, MAX_AUDIT_DETAIL_CHARS);
        const detail = cleanField(input.detail, MAX_AUDIT_DETAIL_CHARS);

        return {
            at: new Date(this.#now()).toISOString(),
            kind: input.kind,
            machine: input.machine,
            ...(by === undefined ? {} : { by }),
            ...(conversation === undefined ? {} : { conversation }),
            ...(folder === undefined ? {} : { folder }),
            ...(subject === undefined ? {} : { subject }),
            ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
            ...(error === undefined ? {} : { error }),
            ...(detail === undefined ? {} : { detail }),
        };
    }

    /**
     * Append one audit record. Never rejects: a write failure is reported once via `onWriteError`
     * so auditing never breaks the action it records.
     */
    record(input: AuditRecordInput): Promise<void> {
        const entry = this.format(input);
        const line = `${JSON.stringify(entry)}\n`;

        return this.#queue
            .enqueue(async () => {
                await this.#appendLine(line);
            })
            .catch((error: unknown) => {
                if (!this.#reportedWriteError) {
                    this.#reportedWriteError = true;
                    const reason = error instanceof Error ? error.message : String(error);

                    this.#onWriteError?.(
                        `Remote machines audit log could not be written (${reason}); actions continue without audit entries.`,
                    );
                }
            });
    }

    /** Wait for all queued appends to finish. */
    async drain(): Promise<void> {
        await this.#queue.drain();
    }

    /**
     * Read the newest records from the tail of `audit.jsonl`, newest first, without loading the
     * whole file. Tolerates missing files and a truncated/corrupt last line.
     */
    async read(options?: AuditReadOptions): Promise<AuditRecord[]> {
        await this.#queue.drain();

        const limit = clampLimit(options?.limit);
        const machine =
            options?.machine !== undefined && options.machine !== "" ? options.machine : undefined;

        let handle;

        try {
            handle = await open(this.file, "r");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return [];
            }

            throw error;
        }

        try {
            const info = await handle.stat();

            if (!info.isFile() || info.size === 0) {
                return [];
            }

            const results: AuditRecord[] = [];
            let pos = info.size;
            let carry: Buffer = Buffer.alloc(0);

            while (pos > 0 && results.length < limit) {
                const chunkSize = Math.min(TAIL_BLOCK_BYTES, pos);
                const start = pos - chunkSize;
                const chunk = Buffer.allocUnsafe(chunkSize);
                let totalRead = 0;

                while (totalRead < chunkSize) {
                    const { bytesRead } = await handle.read(
                        chunk,
                        totalRead,
                        chunkSize - totalRead,
                        start + totalRead,
                    );

                    if (bytesRead === 0) {
                        break;
                    }

                    totalRead += bytesRead;
                }

                pos = start;

                const slice = totalRead === chunkSize ? chunk : chunk.subarray(0, totalRead);
                const combined = carry.length === 0 ? slice : Buffer.concat([slice, carry]);
                let processBuf: Buffer;

                if (pos > 0) {
                    const firstNewline = combined.indexOf(0x0a);

                    if (firstNewline === -1) {
                        // A single line spans more than this block; carry it to the next read.
                        carry = combined;
                        continue;
                    }

                    carry = Buffer.from(combined.subarray(0, firstNewline));
                    processBuf = combined.subarray(firstNewline + 1);
                } else {
                    carry = Buffer.alloc(0);
                    processBuf = combined;
                }

                const lines = splitLines(processBuf);

                for (let i = lines.length - 1; i >= 0 && results.length < limit; i -= 1) {
                    const text = lines[i]!.toString("utf8").trim();

                    if (text === "") {
                        continue;
                    }

                    try {
                        const parsed = JSON.parse(text) as unknown;

                        if (!isAuditRecord(parsed)) {
                            continue;
                        }

                        if (machine !== undefined && parsed.machine !== machine) {
                            continue;
                        }

                        results.push(parsed);
                    } catch {
                        // Tolerate a broken last line or any damaged line.
                    }
                }
            }

            return results;
        } finally {
            await handle.close();
        }
    }

    async #appendLine(line: string): Promise<void> {
        await ensurePrivateDir(this.folder);

        const lineBytes = Buffer.byteLength(line, "utf8");

        await this.#rotateIfNeeded(lineBytes);

        const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND;
        const handle = await open(this.file, flags, 0o600);

        try {
            if (process.platform !== "win32") {
                await handle.chmod(0o600);
            }

            await handle.writeFile(line, "utf8");
        } finally {
            await handle.close();
        }
    }

    async #rotateIfNeeded(incomingBytes: number): Promise<void> {
        let info;

        try {
            info = await stat(this.file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return;
            }

            throw error;
        }

        if (info.size > 0 && info.size + incomingBytes >= this.#maxFileBytes) {
            try {
                await rename(this.file, this.rotatedFile);
            } catch (error) {
                // On Windows, rename over an existing file can fail; remove the old generation first.
                const code = (error as NodeJS.ErrnoException).code;

                if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
                    await unlink(this.rotatedFile).catch(() => {});
                    await rename(this.file, this.rotatedFile);
                } else {
                    throw error;
                }
            }

            if (process.platform !== "win32") {
                await chmod(this.rotatedFile, 0o600).catch(() => {});
            }
        }
    }
}

interface PendingExecEntry {
    readonly input: AuditRecordInput;
    readonly timer: NodeJS.Timeout;
}

/**
 * Coordinates `ToolTask` (`beforeTool`/`afterTool`) hooks with the `ExecutionEnv.exec` wrapper so:
 * - A `bash` tool call emits one `kind: "tool"` record (with `by` and `conversation`), not two.
 * - Any other `exec` (`!` commands, goal checks) emits one `kind: "exec"` record immediately.
 * - Fail-safe: if a matched `bash` tool's `afterTool` never cancels the pending exec within the
 *   grace window (e.g. a concurrent identical `!` command or a restart-limit skip), the fallback
 *   writes the `exec` record rather than ever losing an audit entry.
 */
export class ToolExecTracker {
    readonly #audit: AuditLog;
    readonly #fallbackMs: number;
    readonly #activeTokens = new Map<string, string>();
    readonly #activeCounts = new Map<string, number>();
    readonly #pendingByKey = new Map<string, PendingExecEntry[]>();

    constructor(audit: AuditLog, fallbackMs = PENDING_EXEC_FALLBACK_MS) {
        this.#audit = audit;
        this.#fallbackMs = fallbackMs;
    }

    static key(machine: string, folder: string, command: string): string {
        return `${machine}\0${folder}\0${command}`;
    }

    /** Mark a `bash` tool call as in-flight before `execute()` runs. */
    beginBashTool(token: string, machine: string, folder: string, command: string): void {
        if (this.#activeTokens.has(token)) {
            return;
        }

        const key = ToolExecTracker.key(machine, folder, command);

        this.#activeTokens.set(token, key);
        this.#activeCounts.set(key, (this.#activeCounts.get(key) ?? 0) + 1);
    }

    /** True when at least one tracked `bash` tool execution is currently in-flight on `machine`. */
    hasActive(machine: string): boolean {
        const prefix = `${machine}\0`;

        for (const [key, count] of this.#activeCounts) {
            if (count > 0 && key.startsWith(prefix)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Mark a `bash` tool call as finished in `afterTool`.
     * Pass `consumeExec = true` when the tool actually executed (not when blocked before execution).
     */
    endBashTool(token: string, consumeExec: boolean): void {
        const key = this.#activeTokens.get(token);

        if (key === undefined) {
            return;
        }

        this.#activeTokens.delete(token);

        const nextCount = (this.#activeCounts.get(key) ?? 1) - 1;

        if (nextCount <= 0) {
            this.#activeCounts.delete(key);
        } else {
            this.#activeCounts.set(key, nextCount);
        }

        if (!consumeExec) {
            return;
        }

        const queue = this.#pendingByKey.get(key);

        if (queue === undefined || queue.length === 0) {
            return;
        }

        const claimed = queue.shift()!;

        clearTimeout(claimed.timer);

        if (queue.length === 0) {
            this.#pendingByKey.delete(key);
        }
    }

    /** Record the completion of one `ExecutionEnv.exec()` call on a remote machine. */
    completeExec(details: {
        readonly machine: string;
        readonly folder: string;
        readonly command: string;
        readonly exitCode?: number;
        readonly error?: string;
    }): void {
        const input: AuditRecordInput = {
            kind: "exec",
            machine: details.machine,
            folder: details.folder,
            subject: details.command,
            ...(details.exitCode === undefined ? {} : { exitCode: details.exitCode }),
            ...(details.error === undefined ? {} : { error: details.error }),
        };
        const key = ToolExecTracker.key(details.machine, details.folder, details.command);

        if ((this.#activeCounts.get(key) ?? 0) === 0) {
            void this.#audit.record(input);

            return;
        }

        const queue = this.#pendingByKey.get(key) ?? [];
        const entry: PendingExecEntry = {
            input,
            timer: setTimeout(() => {
                const list = this.#pendingByKey.get(key);

                if (list !== undefined) {
                    const idx = list.indexOf(entry);

                    if (idx >= 0) {
                        list.splice(idx, 1);
                    }

                    if (list.length === 0) {
                        this.#pendingByKey.delete(key);
                    }
                }

                void this.#audit.record(input);
            }, this.#fallbackMs),
        };

        entry.timer.unref();
        queue.push(entry);
        this.#pendingByKey.set(key, queue);
    }

    /**
     * Cancel pending timers on dispose/shutdown. When `flushFallbacks` is true, immediately writes
     * any unclaimed pending `exec` entries so nothing is lost on live reload.
     */
    close(flushFallbacks: boolean): void {
        for (const queue of this.#pendingByKey.values()) {
            for (const entry of queue) {
                clearTimeout(entry.timer);

                if (flushFallbacks) {
                    void this.#audit.record(entry.input);
                }
            }
        }

        this.#pendingByKey.clear();
        this.#activeTokens.clear();
        this.#activeCounts.clear();
    }
}

/**
 * Wrap a remote `ExecutionEnv` so every `exec()` call (`!` commands, goal checks, etc.) is
 * reported to `tracker` without intercepting reads (`readTextFile`, `listDir`, `openDirReader`).
 */
export function wrapAuditEnv(
    base: ExecutionEnv,
    machine: string,
    tracker: ToolExecTracker,
): ExecutionEnv {
    const exec: ExecutionEnv["exec"] = async (command, options, context) => {
        const folder = options?.cwd ?? base.cwd;
        const commandText = typeof command === "string" ? command : command.join(" ");

        try {
            const result = await base.exec(command, options, context);

            if (result.ok) {
                tracker.completeExec({
                    machine,
                    folder,
                    command: commandText,
                    exitCode: result.value.exitCode,
                });
            } else {
                tracker.completeExec({
                    machine,
                    folder,
                    command: commandText,
                    error: result.error.message,
                });
            }

            return result;
        } catch (error) {
            tracker.completeExec({
                machine,
                folder,
                command: commandText,
                error: error instanceof Error ? error.message : String(error),
            });

            throw error;
        }
    };

    return new Proxy(base, {
        get(target, property) {
            if (property === "exec") {
                return exec;
            }

            const value = Reflect.get(target, property, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
        set(target, property, value) {
            return Reflect.set(target, property, value, target);
        },
    });
}
