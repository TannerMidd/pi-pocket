/**
 * Narrow, trusted internal capability adapter between `pocket-gondolin` and peer core on server B.
 * Provisions strictly private, empty, air-gapped (`networkMode: "off"`) micro-VM sandboxes bound
 * to exact `(linkId, operationKey, sessionId)` leases without elevating a peer principal to B owner
 * or falling back to host workspaces.
 */
import { randomBytes } from "node:crypto";
import {
    closeSync,
    constants as fsConstants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    renameSync,
    rmSync,
    writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { openNoFollowSync } from "../../no-follow.ts";
import { DEFAULT_IMAGE } from "./driver.ts";
import type { HostCheck } from "./guest.ts";
import {
    parseSandboxUri,
    type SandboxManager,
    type SandboxRecord,
    type SandboxSettings,
    sandboxUri,
} from "./manager.ts";

export const PEER_SANDBOX_LEDGER_FILE = "peer-sandboxes.json";
export const PEER_CALL_KEY_PREFIX = "peer:";

const LEDGER_VERSION = 1;
const MAX_LEDGER_BYTES = 1 * 1024 * 1024;
const POSIX = process.platform !== "win32";

const LINK_ID_PATTERN = /^[0-9a-f]{32}$/;
const OPERATION_KEY_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
const SANDBOX_ID_PATTERN = /^[a-z0-9][a-z0-9-]{3,47}$/;

export type PeerSandboxBindingState = "provisioning" | "bound" | "cleaning";

export type PeerSandboxAvailability =
    | {
          available: true;
          backend: "krun" | "qemu";
      }
    | {
          available: false;
          reason: string;
      };

export interface PeerSandboxProvisionInput {
    linkId: string;
    operationKey: string;
    sessionId?: number;
}

export interface PeerSandboxLease {
    sandboxId: string;
    cwd: string;
    linkId: string;
    operationKey: string;
    networkMode: "off";
    reused: boolean;
}

export interface PeerSandboxBindingRecord {
    sandboxId: string;
    cwd: string;
    linkId: string;
    operationKey: string;
    sessionId?: number;
    networkMode: "off";
    createdAt: number;
    state: PeerSandboxBindingState;
}

export interface PeerSandboxBindSessionInput {
    sandboxId: string;
    linkId: string;
    operationKey: string;
    sessionId: number;
}

export interface PeerSandboxVerifyBindingInput {
    sandboxId?: string;
    cwd?: string;
    linkId: string;
    operationKey?: string;
    sessionId?: number;
}

export interface PeerSandboxReleaseInput {
    sandboxId: string;
    linkId: string;
    operationKey?: string;
    reason: string;
}

export interface PeerSandboxReleaseResult {
    cleaned: boolean;
}

export interface PeerSandboxCleanupLinkResult {
    cleaned: number;
    failed: number;
}

export interface PeerSandboxReconcileResult {
    cleaned: number;
    retained: number;
    failed: number;
}

export interface PeerSandboxProvisioner {
    checkAvailability(): Promise<PeerSandboxAvailability>;
    provision(input: PeerSandboxProvisionInput): Promise<PeerSandboxLease>;
    bindSession(input: PeerSandboxBindSessionInput): PeerSandboxBindingRecord;
    verifyBinding(input: PeerSandboxVerifyBindingInput): PeerSandboxBindingRecord | null;
    release(input: PeerSandboxReleaseInput): Promise<PeerSandboxReleaseResult>;
    cleanupLink(linkId: string, reason: string): Promise<PeerSandboxCleanupLinkResult>;
    reconcileOrphans(
        liveSessions: (binding: PeerSandboxBindingRecord) => boolean,
    ): Promise<PeerSandboxReconcileResult>;
    listForLink(linkId: string): readonly PeerSandboxBindingRecord[];
    dispose(): void;
}

export interface PeerGondolinSandboxAdapterOptions {
    manager: SandboxManager;
    dir: string;
    settings: () => SandboxSettings;
    now?: () => number;
}

interface PersistedLedger {
    version: number;
    bindings: PeerSandboxBindingRecord[];
}

export function isValidPeerLinkId(value: string): boolean {
    return typeof value === "string" && LINK_ID_PATTERN.test(value);
}

export function isValidPeerOperationKey(value: string): boolean {
    return typeof value === "string" && OPERATION_KEY_PATTERN.test(value);
}

export function isValidPeerSandboxId(value: string): boolean {
    return typeof value === "string" && SANDBOX_ID_PATTERN.test(value);
}

function isValidSessionId(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function errnoCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException | undefined)?.code;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function assertValidLinkId(linkId: string): void {
    if (!isValidPeerLinkId(linkId)) {
        throw new Error("Invalid peer linkId: expected 32 lowercase hex characters.");
    }
}

function assertValidOperationKey(operationKey: string): void {
    if (!isValidPeerOperationKey(operationKey)) {
        throw new Error(
            "Invalid peer operationKey: expected 1..128 characters matching [a-zA-Z0-9._:-].",
        );
    }
}

function assertValidSandboxId(sandboxId: string): void {
    if (!isValidPeerSandboxId(sandboxId)) {
        throw new Error(`Invalid peer sandboxId "${String(sandboxId)}".`);
    }
}

function assertValidSessionId(sessionId: number): void {
    if (!isValidSessionId(sessionId)) {
        throw new Error("Invalid sessionId: expected a positive safe integer.");
    }
}

function assertValidReason(reason: string): void {
    if (typeof reason !== "string" || reason.trim() === "") {
        throw new Error("Release/cleanup reason must be a non-empty string.");
    }
}

function peerCallKey(linkId: string, operationKey: string): string {
    return `${PEER_CALL_KEY_PREFIX}${linkId}:${operationKey}`;
}

function peerSandboxName(linkId: string, operationKey: string): string {
    const sanitized = operationKey
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 8)
        .replace(/-+$/g, "");
    const suffix = sanitized === "" ? "op" : sanitized;

    return `peer-${linkId.slice(0, 8)}-${suffix}`;
}

function isPeerManagedRecord(record: SandboxRecord): boolean {
    return (
        record.peerManaged === true ||
        (typeof record.callKey === "string" && record.callKey.startsWith(PEER_CALL_KEY_PREFIX))
    );
}

function isValidAirGappedPeerRecord(
    record: SandboxRecord,
    linkId: string,
    operationKey: string,
): boolean {
    return (
        record.peerManaged === true &&
        record.networkMode === "off" &&
        record.source.kind === "empty" &&
        record.callKey === peerCallKey(linkId, operationKey)
    );
}

function cloneBinding(binding: PeerSandboxBindingRecord): PeerSandboxBindingRecord {
    return {
        sandboxId: binding.sandboxId,
        cwd: binding.cwd,
        linkId: binding.linkId,
        operationKey: binding.operationKey,
        ...(binding.sessionId === undefined ? {} : { sessionId: binding.sessionId }),
        networkMode: "off",
        createdAt: binding.createdAt,
        state: binding.state,
    };
}

function readBoundedFd(fd: number, maxBytes: number): Buffer {
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(4096, maxBytes + 1));
    let total = 0;

    for (;;) {
        const bytesRead = readSync(fd, scratch, 0, scratch.length, null);

        if (bytesRead === 0) {
            break;
        }

        total += bytesRead;

        if (total > maxBytes) {
            throw new Error("Peer sandbox ledger exceeds maximum allowed size.");
        }

        chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }

    return Buffer.concat(chunks, total);
}

function fsyncDirBestEffort(dir: string): void {
    if (!POSIX) {
        return;
    }

    const dirFd = openNoFollowSync(dir, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));

    try {
        fsyncSync(dirFd);
    } catch (error) {
        const code = errnoCode(error);

        if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "ENOSYS") {
            throw error;
        }
    } finally {
        closeSync(dirFd);
    }
}

function writeExclusivePrivateFd(filePath: string, payload: Buffer): void {
    const flags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(filePath, flags, 0o600);

    try {
        const stat = fstatSync(fd);

        if (!stat.isFile()) {
            throw new Error("Peer sandbox ledger temp path is not a regular file.");
        }

        if (POSIX) {
            fchmodSync(fd, 0o600);
        }

        let offset = 0;

        while (offset < payload.length) {
            offset += writeSync(fd, payload, offset, payload.length - offset);
        }

        fsyncSync(fd);
    } catch (error) {
        try {
            closeSync(fd);
        } catch {
            // Ignore close failure while unwinding.
        }

        rmSync(filePath, { force: true });

        throw error;
    }

    closeSync(fd);
}

function parseBindingRecord(raw: unknown): PeerSandboxBindingRecord {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("Peer sandbox ledger contains a malformed binding entry.");
    }

    const item = raw as Record<string, unknown>;
    const sandboxId = item.sandboxId;
    const cwd = item.cwd;
    const linkId = item.linkId;
    const operationKey = item.operationKey;
    const sessionId = item.sessionId;
    const networkMode = item.networkMode;
    const createdAt = item.createdAt;
    const state = item.state;

    if (typeof sandboxId !== "string" || !isValidPeerSandboxId(sandboxId)) {
        throw new Error("Peer sandbox ledger entry has an invalid sandboxId.");
    }

    if (typeof cwd !== "string" || cwd !== sandboxUri(sandboxId)) {
        throw new Error(`Peer sandbox ledger entry "${sandboxId}" has an invalid cwd.`);
    }

    if (typeof linkId !== "string" || !isValidPeerLinkId(linkId)) {
        throw new Error(`Peer sandbox ledger entry "${sandboxId}" has an invalid linkId.`);
    }

    if (typeof operationKey !== "string" || !isValidPeerOperationKey(operationKey)) {
        throw new Error(`Peer sandbox ledger entry "${sandboxId}" has an invalid operationKey.`);
    }

    if (sessionId !== undefined && !isValidSessionId(sessionId)) {
        throw new Error(`Peer sandbox ledger entry "${sandboxId}" has an invalid sessionId.`);
    }

    if (networkMode !== "off") {
        throw new Error(`Peer sandbox ledger entry "${sandboxId}" must have networkMode "off".`);
    }

    if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || createdAt < 0) {
        throw new Error(`Peer sandbox ledger entry "${sandboxId}" has an invalid createdAt.`);
    }

    if (state !== "provisioning" && state !== "bound" && state !== "cleaning") {
        throw new Error(`Peer sandbox ledger entry "${sandboxId}" has an invalid state.`);
    }

    return {
        sandboxId,
        cwd,
        linkId,
        operationKey,
        ...(sessionId === undefined ? {} : { sessionId }),
        networkMode: "off",
        createdAt,
        state,
    };
}

export class PeerGondolinSandboxAdapter implements PeerSandboxProvisioner {
    readonly #manager: SandboxManager;
    readonly #dir: string;
    readonly #getSettings: () => SandboxSettings;
    readonly #now: () => number;
    readonly #bindings = new Map<string, PeerSandboxBindingRecord>();
    readonly #inFlight = new Map<string, Promise<void>>();
    #disposed = false;

    constructor(options: PeerGondolinSandboxAdapterOptions) {
        this.#manager = options.manager;
        this.#dir = options.dir;
        this.#getSettings = options.settings;
        this.#now = options.now ?? (() => Date.now());
        this.#loadLedger();
    }

    get ledgerPath(): string {
        return join(this.#dir, PEER_SANDBOX_LEDGER_FILE);
    }

    #verifyDir(createIfMissing: boolean): boolean {
        try {
            const stat = lstatSync(this.#dir);

            if (stat.isSymbolicLink() || !stat.isDirectory()) {
                throw new Error("Gondolin storage directory must be a real directory.");
            }

            return true;
        } catch (error) {
            if (errnoCode(error) !== "ENOENT") {
                throw error;
            }

            if (!createIfMissing) {
                return false;
            }

            mkdirSync(this.#dir, { recursive: true });
            const stat = lstatSync(this.#dir);

            if (stat.isSymbolicLink() || !stat.isDirectory()) {
                throw new Error("Gondolin storage directory must be a real directory.");
            }

            return true;
        }
    }

    #loadLedger(): void {
        if (!this.#verifyDir(false)) {
            return;
        }

        const filePath = this.ledgerPath;
        let fd: number;

        try {
            fd = openNoFollowSync(filePath);
        } catch (error) {
            if (errnoCode(error) === "ENOENT") {
                return;
            }

            throw new Error(`Peer sandbox ledger cannot be opened safely: ${errorMessage(error)}`);
        }

        let rawText: string;

        try {
            const stat = fstatSync(fd);

            if (!stat.isFile()) {
                throw new Error("Peer sandbox ledger must be a regular file.");
            }

            if (POSIX && ((stat.mode & 0o077) !== 0 || (stat.mode & 0o400) === 0)) {
                throw new Error("Peer sandbox ledger has insecure file permissions.");
            }

            if (stat.size > MAX_LEDGER_BYTES) {
                throw new Error("Peer sandbox ledger exceeds maximum allowed size.");
            }

            rawText = readBoundedFd(fd, MAX_LEDGER_BYTES).toString("utf8");
        } finally {
            closeSync(fd);
        }

        let parsed: unknown;

        try {
            parsed = JSON.parse(rawText);
        } catch (error) {
            throw new Error(`Peer sandbox ledger contains invalid JSON: ${errorMessage(error)}`);
        }

        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Peer sandbox ledger root must be an object.");
        }

        const doc = parsed as Record<string, unknown>;

        if (doc.version !== LEDGER_VERSION || !Array.isArray(doc.bindings)) {
            throw new Error("Peer sandbox ledger has an unsupported schema or version.");
        }

        const seenSandboxIds = new Set<string>();
        const seenOperationKeys = new Set<string>();

        for (const rawBinding of doc.bindings) {
            const binding = parseBindingRecord(rawBinding);

            if (seenSandboxIds.has(binding.sandboxId)) {
                throw new Error(
                    `Peer sandbox ledger contains duplicate sandboxId "${binding.sandboxId}".`,
                );
            }

            if (seenOperationKeys.has(binding.operationKey)) {
                throw new Error(
                    `Peer sandbox ledger contains duplicate operationKey "${binding.operationKey}".`,
                );
            }

            seenSandboxIds.add(binding.sandboxId);
            seenOperationKeys.add(binding.operationKey);
            this.#bindings.set(binding.sandboxId, binding);
        }
    }

    #saveLedger(): void {
        this.#verifyDir(true);
        const filePath = this.ledgerPath;

        try {
            const stat = lstatSync(filePath);

            if (stat.isSymbolicLink() || !stat.isFile()) {
                throw new Error("Peer sandbox ledger path must be a regular file.");
            }

            if (POSIX && (stat.mode & 0o077) !== 0) {
                throw new Error("Peer sandbox ledger has insecure file permissions.");
            }
        } catch (error) {
            if (errnoCode(error) !== "ENOENT") {
                throw error;
            }
        }

        const ledger: PersistedLedger = {
            version: LEDGER_VERSION,
            bindings: [...this.#bindings.values()].map(cloneBinding),
        };
        const payload = Buffer.from(`${JSON.stringify(ledger, null, 2)}\n`, "utf8");
        const tmpPath = join(
            dirname(filePath),
            `.${PEER_SANDBOX_LEDGER_FILE}.${randomBytes(8).toString("hex")}.tmp`,
        );

        try {
            writeExclusivePrivateFd(tmpPath, payload);
            renameSync(tmpPath, filePath);
            fsyncDirBestEffort(this.#dir);
        } catch (error) {
            rmSync(tmpPath, { force: true });

            throw new Error(`Could not persist peer sandbox ledger: ${errorMessage(error)}`);
        }
    }

    #findByOperationKey(operationKey: string): PeerSandboxBindingRecord | undefined {
        for (const binding of this.#bindings.values()) {
            if (binding.operationKey === operationKey) {
                return binding;
            }
        }

        return undefined;
    }

    async #withOperationLock<T>(operationKey: string, run: () => Promise<T>): Promise<T> {
        const previous = this.#inFlight.get(operationKey);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        this.#inFlight.set(operationKey, gate);

        if (previous !== undefined) {
            await previous.catch(() => undefined);
        }

        try {
            return await run();
        } finally {
            release();

            if (this.#inFlight.get(operationKey) === gate) {
                this.#inFlight.delete(operationKey);
            }
        }
    }

    async checkAvailability(): Promise<PeerSandboxAvailability> {
        if (this.#disposed) {
            return {
                available: false,
                reason: "Gondolin peer sandbox adapter is disposed.",
            };
        }

        if (this.#manager.disposed) {
            return {
                available: false,
                reason: "Gondolin sandbox manager is shut down.",
            };
        }

        let settings: SandboxSettings;

        try {
            settings = this.#getSettings();
        } catch (error) {
            return {
                available: false,
                reason: `Could not read Gondolin settings: ${errorMessage(error)}`,
            };
        }

        let installed = false;

        try {
            installed = this.#manager.driver.installed();
        } catch (error) {
            return {
                available: false,
                reason: `Gondolin installation check failed: ${errorMessage(error)}`,
            };
        }

        if (!installed) {
            return {
                available: false,
                reason: "Gondolin is not installed on this machine.",
            };
        }

        let check: HostCheck & { available?: boolean };

        try {
            check = await this.#manager.driver.check({
                backend: settings.backend,
                image: settings.image || DEFAULT_IMAGE,
            });
        } catch (error) {
            return {
                available: false,
                reason: `Gondolin availability check failed: ${errorMessage(error)}`,
            };
        }

        if (this.#disposed || this.#manager.disposed) {
            return {
                available: false,
                reason: "Gondolin peer sandbox adapter is disposed.",
            };
        }

        if (
            check === null ||
            typeof check !== "object" ||
            check.ok !== true ||
            check.available === false
        ) {
            const failed = Array.isArray(check?.lines)
                ? check.lines
                      .filter((line) => !line.ok && line.optional !== true)
                      .map((line) => `${line.name}: ${line.detail}`)
                : [];

            return {
                available: false,
                reason:
                    failed.length > 0
                        ? `Gondolin sandbox unavailable: ${failed.join("; ")}`
                        : "Gondolin sandbox host checks reported unavailable.",
            };
        }

        if (check.backend !== "krun" && check.backend !== "qemu") {
            return {
                available: false,
                reason: "Gondolin sandbox host check did not report a usable VM backend.",
            };
        }

        return {
            available: true,
            backend: check.backend,
        };
    }

    async provision(input: PeerSandboxProvisionInput): Promise<PeerSandboxLease> {
        assertValidLinkId(input.linkId);
        assertValidOperationKey(input.operationKey);

        if (input.sessionId !== undefined) {
            assertValidSessionId(input.sessionId);
        }

        return this.#withOperationLock(input.operationKey, async () => {
            const availability = await this.checkAvailability();

            if (!availability.available) {
                throw new Error(availability.reason);
            }

            const existing = this.#findByOperationKey(input.operationKey);

            if (existing !== undefined) {
                if (existing.linkId !== input.linkId) {
                    throw new Error(
                        `Operation "${input.operationKey}" is already bound to a different peer link.`,
                    );
                }

                if (existing.state === "cleaning") {
                    throw new Error(
                        `Sandbox "${existing.sandboxId}" for operation "${input.operationKey}" is being cleaned up.`,
                    );
                }

                const existingRecord = this.#manager.get(existing.sandboxId);

                if (
                    existingRecord !== undefined &&
                    isValidAirGappedPeerRecord(existingRecord, input.linkId, input.operationKey)
                ) {
                    if (input.sessionId !== undefined) {
                        if (
                            existing.sessionId !== undefined &&
                            existing.sessionId !== input.sessionId
                        ) {
                            throw new Error(
                                `Sandbox "${existing.sandboxId}" is already bound to session ${existing.sessionId}.`,
                            );
                        }

                        if (existing.sessionId === undefined || existing.state !== "bound") {
                            const prevSessionId = existing.sessionId;
                            const prevState = existing.state;

                            existing.sessionId = input.sessionId;
                            existing.state = "bound";

                            try {
                                this.#saveLedger();
                            } catch (error) {
                                if (prevSessionId === undefined) {
                                    delete existing.sessionId;
                                } else {
                                    existing.sessionId = prevSessionId;
                                }

                                existing.state = prevState;

                                throw error;
                            }
                        }
                    }

                    return {
                        sandboxId: existing.sandboxId,
                        cwd: existing.cwd,
                        linkId: existing.linkId,
                        operationKey: existing.operationKey,
                        networkMode: "off",
                        reused: true,
                    };
                }

                if (existing.state === "bound") {
                    throw new Error(
                        `Bound peer sandbox "${existing.sandboxId}" is missing or invalid in SandboxManager.`,
                    );
                }

                // Stale unattached provisioning record whose underlying sandbox disappeared.
                this.#bindings.delete(existing.sandboxId);
                this.#saveLedger();
            }

            const callKey = peerCallKey(input.linkId, input.operationKey);
            const orphanByCallKey = this.#manager.findByCallKey(callKey);

            if (orphanByCallKey !== undefined) {
                if (!isPeerManagedRecord(orphanByCallKey)) {
                    throw new Error(
                        `Refusing to bind non-peer sandbox "${orphanByCallKey.id}" to peer operation "${input.operationKey}".`,
                    );
                }

                await this.#manager.remove(orphanByCallKey.id);
            }

            if (this.#disposed || this.#manager.disposed) {
                throw new Error("Gondolin peer sandbox adapter is disposed.");
            }

            const record = this.#manager.create({
                name: peerSandboxName(input.linkId, input.operationKey),
                source: { kind: "empty" },
                networkMode: "off",
                allowedHosts: [],
                callKey,
                peerManaged: true,
            });
            const binding: PeerSandboxBindingRecord = {
                sandboxId: record.id,
                cwd: sandboxUri(record.id),
                linkId: input.linkId,
                operationKey: input.operationKey,
                ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
                networkMode: "off",
                createdAt: this.#now(),
                state: input.sessionId === undefined ? "provisioning" : "bound",
            };

            this.#bindings.set(record.id, binding);

            try {
                this.#saveLedger();
            } catch (error) {
                this.#bindings.delete(record.id);
                await this.#manager.remove(record.id).catch(() => undefined);

                throw error;
            }

            return {
                sandboxId: binding.sandboxId,
                cwd: binding.cwd,
                linkId: binding.linkId,
                operationKey: binding.operationKey,
                networkMode: "off",
                reused: false,
            };
        });
    }

    bindSession(input: PeerSandboxBindSessionInput): PeerSandboxBindingRecord {
        if (this.#disposed || this.#manager.disposed) {
            throw new Error("Gondolin peer sandbox adapter is disposed.");
        }

        assertValidSandboxId(input.sandboxId);
        assertValidLinkId(input.linkId);
        assertValidOperationKey(input.operationKey);
        assertValidSessionId(input.sessionId);

        const binding = this.#bindings.get(input.sandboxId);

        if (binding === undefined) {
            throw new Error(`Unknown peer sandbox "${input.sandboxId}".`);
        }

        if (binding.state === "cleaning") {
            throw new Error(`Peer sandbox "${input.sandboxId}" is being cleaned up.`);
        }

        if (binding.linkId !== input.linkId) {
            throw new Error(
                `Peer sandbox "${input.sandboxId}" does not belong to link "${input.linkId}".`,
            );
        }

        if (binding.operationKey !== input.operationKey) {
            throw new Error(`Peer sandbox "${input.sandboxId}" operationKey mismatch.`);
        }

        const record = this.#manager.get(input.sandboxId);

        if (
            record === undefined ||
            !isValidAirGappedPeerRecord(record, binding.linkId, binding.operationKey)
        ) {
            throw new Error(
                `Peer sandbox "${input.sandboxId}" is missing or invalid in SandboxManager.`,
            );
        }

        if (binding.sessionId !== undefined && binding.sessionId !== input.sessionId) {
            throw new Error(
                `Peer sandbox "${input.sandboxId}" is already bound to session ${binding.sessionId}.`,
            );
        }

        if (binding.sessionId === input.sessionId && binding.state === "bound") {
            return cloneBinding(binding);
        }

        const prevSessionId = binding.sessionId;
        const prevState = binding.state;

        binding.sessionId = input.sessionId;
        binding.state = "bound";

        try {
            this.#saveLedger();
        } catch (error) {
            if (prevSessionId === undefined) {
                delete binding.sessionId;
            } else {
                binding.sessionId = prevSessionId;
            }

            binding.state = prevState;

            throw error;
        }

        return cloneBinding(binding);
    }

    verifyBinding(input: PeerSandboxVerifyBindingInput): PeerSandboxBindingRecord | null {
        if (this.#disposed || this.#manager.disposed) {
            return null;
        }

        if (!isValidPeerLinkId(input.linkId)) {
            return null;
        }

        if (input.operationKey !== undefined && !isValidPeerOperationKey(input.operationKey)) {
            return null;
        }

        if (input.sessionId !== undefined && !isValidSessionId(input.sessionId)) {
            return null;
        }

        let parsedFromCwd: string | undefined;

        if (input.cwd !== undefined) {
            const parsed = parseSandboxUri(input.cwd);

            if (parsed === undefined || input.cwd !== sandboxUri(parsed)) {
                return null;
            }

            parsedFromCwd = parsed;
        }

        if (
            input.sandboxId !== undefined &&
            parsedFromCwd !== undefined &&
            input.sandboxId !== parsedFromCwd
        ) {
            return null;
        }

        const sandboxId = input.sandboxId ?? parsedFromCwd;

        if (sandboxId === undefined || !isValidPeerSandboxId(sandboxId)) {
            return null;
        }

        const binding = this.#bindings.get(sandboxId);

        if (binding === undefined || binding.state === "cleaning") {
            return null;
        }

        if (binding.linkId !== input.linkId) {
            return null;
        }

        if (binding.networkMode !== "off" || binding.cwd !== sandboxUri(sandboxId)) {
            return null;
        }

        if (input.cwd !== undefined && input.cwd !== binding.cwd) {
            return null;
        }

        if (input.operationKey !== undefined && binding.operationKey !== input.operationKey) {
            return null;
        }

        if (input.sessionId !== undefined && binding.sessionId !== input.sessionId) {
            return null;
        }

        const record = this.#manager.get(sandboxId);

        if (
            record === undefined ||
            !isValidAirGappedPeerRecord(record, binding.linkId, binding.operationKey)
        ) {
            return null;
        }

        return cloneBinding(binding);
    }

    async release(input: PeerSandboxReleaseInput): Promise<PeerSandboxReleaseResult> {
        assertValidSandboxId(input.sandboxId);
        assertValidLinkId(input.linkId);
        assertValidReason(input.reason);

        if (input.operationKey !== undefined) {
            assertValidOperationKey(input.operationKey);
        }

        const binding = this.#bindings.get(input.sandboxId);

        if (binding === undefined) {
            const record = this.#manager.get(input.sandboxId);

            if (record !== undefined) {
                throw new Error(
                    `Sandbox "${input.sandboxId}" is not a peer-managed sandbox bound to link "${input.linkId}".`,
                );
            }

            return { cleaned: false };
        }

        if (binding.linkId !== input.linkId) {
            throw new Error(
                `Peer sandbox "${input.sandboxId}" does not belong to link "${input.linkId}".`,
            );
        }

        if (input.operationKey !== undefined && binding.operationKey !== input.operationKey) {
            throw new Error(`Peer sandbox "${input.sandboxId}" operationKey mismatch.`);
        }

        const existingRecord = this.#manager.get(input.sandboxId);

        if (existingRecord !== undefined && !isPeerManagedRecord(existingRecord)) {
            throw new Error(
                `Refusing to remove non-peer sandbox "${input.sandboxId}" via peer release.`,
            );
        }

        if (binding.state !== "cleaning") {
            binding.state = "cleaning";
            this.#saveLedger();
        }

        await this.#manager.remove(input.sandboxId);
        this.#bindings.delete(input.sandboxId);
        this.#saveLedger();

        return { cleaned: true };
    }

    async cleanupLink(linkId: string, reason: string): Promise<PeerSandboxCleanupLinkResult> {
        assertValidLinkId(linkId);
        assertValidReason(reason);

        let cleaned = 0;
        let failed = 0;

        const targets = [...this.#bindings.values()].filter((binding) => binding.linkId === linkId);

        for (const binding of targets) {
            try {
                const res = await this.release({
                    sandboxId: binding.sandboxId,
                    linkId,
                    operationKey: binding.operationKey,
                    reason,
                });

                if (res.cleaned) {
                    cleaned++;
                }
            } catch {
                failed++;
            }
        }

        const linkCallPrefix = `${PEER_CALL_KEY_PREFIX}${linkId}:`;

        for (const record of this.#manager.listRecords()) {
            if (
                !this.#bindings.has(record.id) &&
                isPeerManagedRecord(record) &&
                typeof record.callKey === "string" &&
                record.callKey.startsWith(linkCallPrefix)
            ) {
                try {
                    await this.#manager.remove(record.id);
                    cleaned++;
                } catch {
                    failed++;
                }
            }
        }

        return { cleaned, failed };
    }

    async reconcileOrphans(
        liveSessions: (binding: PeerSandboxBindingRecord) => boolean,
    ): Promise<PeerSandboxReconcileResult> {
        let cleaned = 0;
        let retained = 0;
        let failed = 0;

        for (const binding of [...this.#bindings.values()]) {
            const record = this.#manager.get(binding.sandboxId);
            const hasValidRecord =
                record !== undefined &&
                isValidAirGappedPeerRecord(record, binding.linkId, binding.operationKey);

            if (binding.state === "bound" && binding.sessionId !== undefined && hasValidRecord) {
                let isLive = false;

                try {
                    isLive = liveSessions(cloneBinding(binding)) === true;
                } catch {
                    failed++;
                    continue;
                }

                if (isLive) {
                    retained++;
                    continue;
                }
            }

            try {
                if (binding.state !== "cleaning") {
                    binding.state = "cleaning";
                    this.#saveLedger();
                }

                if (record !== undefined) {
                    if (!isPeerManagedRecord(record)) {
                        throw new Error(
                            `Refusing to remove non-peer sandbox "${binding.sandboxId}" during reconciliation.`,
                        );
                    }

                    await this.#manager.remove(binding.sandboxId);
                }

                this.#bindings.delete(binding.sandboxId);
                this.#saveLedger();
                cleaned++;
            } catch {
                failed++;
            }
        }

        for (const record of this.#manager.listRecords()) {
            if (!this.#bindings.has(record.id) && isPeerManagedRecord(record)) {
                try {
                    await this.#manager.remove(record.id);
                    cleaned++;
                } catch {
                    failed++;
                }
            }
        }

        return { cleaned, retained, failed };
    }

    listForLink(linkId: string): readonly PeerSandboxBindingRecord[] {
        if (!isValidPeerLinkId(linkId)) {
            return [];
        }

        return [...this.#bindings.values()]
            .filter((binding) => binding.linkId === linkId)
            .map(cloneBinding);
    }

    dispose(): void {
        this.#disposed = true;
    }
}
