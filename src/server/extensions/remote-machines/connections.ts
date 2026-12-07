/**
 * SSH connections to remote machines over `@earendil-works/pi-env`.
 *
 * This is the only module under `src/` that imports `@earendil-works/pi-env`; callers use
 * `ExecutionEnv`, `MachineConnections`, and the re-exported error classes.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
    acceptHostKey,
    Connection,
    deployDaemon,
    detectPlatform,
    HostKeyChangedError,
    HostKeyUnknownError,
    isConnectionLost,
    nodePlatform,
    packagedDaemon,
    RemoteError,
    RemoteExecutionEnv,
    type RemoteInfo,
    type RemotePlatform,
    type RequestOptions,
    scanHostKey,
    sshArguments,
    SshError,
    type SshTarget,
    type Transport,
    type TransportEvents,
} from "@earendil-works/pi-env";
import {
    hostKeyAlias,
    jumpAllowed,
    MACHINE_ID,
    type ManagedMachine,
    renderManagedConfig,
    renderUserConfig,
    routeOf as computeRouteOf,
    SAFE_CONFIG_PATH,
    validateAlias,
    validateMachine,
} from "./ssh-config.ts";
import { SSH_KEY_BASE64_PATTERN, SSH_KEY_TYPE_PATTERN } from "./ssh-tools.ts";
import { SerialQueue, writePrivateFile, writePrivateFileSync } from "./store.ts";

export {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    isConnectionLost,
    MACHINE_ID,
    RemoteError,
    sshArguments,
    SshError,
    type ManagedMachine,
    type RemotePlatform,
    type SshTarget,
};

/** Stored platform metadata that can pre-seed `slot.remote` to avoid redundant platform probes. */
export interface KnownRemotePlatform {
    readonly platform: "linux" | "darwin" | "win32" | "android" | "windows";
    readonly arch: "x64" | "arm64";
    readonly home: string;
    readonly shell?: "cmd" | "powershell";
}

/** A managed machine entry stored in `MachineConnections`. */
export interface ManagedMachineEntry extends ManagedMachine {
    readonly mode?: "managed";
    readonly platform?: KnownRemotePlatform;
}

/** An opt-in "My SSH config" machine entry stored in `MachineConnections`. */
export interface UserConfigMachineEntry {
    readonly mode: "user-config";
    readonly id: string;
    /** Host alias in the included user SSH config; defaults to `id`. */
    readonly alias?: string;
    readonly platform?: KnownRemotePlatform;
}

export type MachineEntry = ManagedMachineEntry | UserConfigMachineEntry;

export type DisconnectReason = "closed by the app" | "lost" | "removed" | "turned off";

export interface MachineConnectionsOptions {
    readonly machines: readonly MachineEntry[];
    /** Generated `-F` config file for managed machines. */
    readonly configFile: string;
    /** App-owned `known_hosts` file for destination and managed-jump keys. */
    readonly knownHostsFile: string;
    /** Included user SSH config path for `user-config` machines; defaults to `~/.ssh/config`. */
    readonly userConfigFile?: string;
    /** Generated `-F` config file for `user-config` machines; defaults to `${configFile}.user`. */
    readonly userModeConfigFile?: string;
    /** Optional `ssh` executable override (for tests). */
    readonly ssh?: string;
    readonly onLog?: (machineId: string, text: string) => void;
    readonly onConnect?: (machineId: string) => void;
    readonly onDisconnect?: (machineId: string, reason: DisconnectReason) => void;
    readonly onDaemonDeploy?: (machineId: string, remotePath: string) => void;
    readonly onKeyChangedSeen?: (machineId: string, message: string) => void;
}

/** Upper bound on `detectPlatform` inside a lazy connection start so dead hosts fail within 20 s (rule 27). */
const DETECT_START_TIMEOUT_MS = 18_000;

/**
 * Maximum JSON header-announced length accepted in any single `pi-env` frame (1 MiB).
 *
 * The largest legitimate JSON reply is a 1,000-entry `readdir` page (~150–300 KiB; `listFiles`,
 * `pread`, and `exec` carry bulk data in raw payload bytes, not JSON). Capping JSON at 1 MiB gives
 * >3x margin for legitimate `readdir` pages while refusing multi-megabyte JSON bombs before
 * `Connection` buffers or parses them (rule 23).
 */
export const MAX_FRAME_JSON_BYTES = 1024 * 1024;
/** `pi-env` protocol maximum frame size (16 MiB). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * Streaming transport guard for `pi-env` stdout bytes.
 *
 * Follows the sync marker (`PI-ENV <token>\n`) and each 13-byte frame header without copying or
 * buffering payload bytes. When any frame announces a JSON length above `maxJsonBytes`, refuses the
 * frame without forwarding it and signals `onRefuse("frame refused")`.
 */
export class FrameJsonGuard {
    readonly #marker: Buffer;
    readonly #maxJsonBytes: number;
    readonly #onData: (chunk: Uint8Array) => void;
    readonly #onRefuse: (reason: string) => void;
    #synced = false;
    #syncTail: Buffer = Buffer.alloc(0);
    readonly #header = Buffer.alloc(13);
    #headerFilled = 0;
    #remainingBody = 0;
    #refused = false;

    constructor(options: {
        readonly token: string;
        readonly maxJsonBytes?: number;
        readonly onData: (chunk: Uint8Array) => void;
        readonly onRefuse: (reason: string) => void;
    }) {
        this.#marker = Buffer.from(`PI-ENV ${options.token}\n`, "utf8");
        this.#maxJsonBytes = options.maxJsonBytes ?? MAX_FRAME_JSON_BYTES;
        this.#onData = options.onData;
        this.#onRefuse = options.onRefuse;
    }

    push(chunk: Uint8Array): void {
        if (this.#refused || chunk.length === 0) {
            return;
        }

        const buf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        let offset = 0;

        if (!this.#synced) {
            const combined =
                this.#syncTail.length === 0 ? buf : Buffer.concat([this.#syncTail, buf]);
            const idx = combined.indexOf(this.#marker);

            if (idx === -1) {
                const keep = Math.min(this.#marker.length - 1, combined.length);

                this.#syncTail =
                    keep === 0
                        ? Buffer.alloc(0)
                        : Buffer.from(combined.subarray(combined.length - keep));
                this.#onData(buf);

                return;
            }

            const syncEndInChunk = idx + this.#marker.length - this.#syncTail.length;

            this.#synced = true;
            this.#syncTail = Buffer.alloc(0);

            if (syncEndInChunk > 0) {
                this.#onData(buf.subarray(0, syncEndInChunk));
                offset = syncEndInChunk;
            }
        }

        while (offset < buf.length && !this.#refused) {
            if (this.#remainingBody > 0) {
                const take = Math.min(this.#remainingBody, buf.length - offset);

                this.#onData(buf.subarray(offset, offset + take));
                offset += take;
                this.#remainingBody -= take;
                continue;
            }

            const need = 13 - this.#headerFilled;
            const take = Math.min(need, buf.length - offset);

            buf.copy(this.#header, this.#headerFilled, offset, offset + take);
            this.#headerFilled += take;
            offset += take;

            if (this.#headerFilled < 13) {
                return;
            }

            const frameLength = this.#header.readUInt32BE(0);
            const jsonLength = this.#header.readUInt32BE(9);

            if (
                frameLength >= 9 &&
                frameLength <= MAX_FRAME_BYTES &&
                jsonLength > this.#maxJsonBytes
            ) {
                this.#refused = true;
                this.#headerFilled = 0;
                this.#onRefuse("frame refused");

                return;
            }

            const headerCopy = Buffer.from(this.#header);

            this.#headerFilled = 0;

            if (frameLength < 9 || frameLength > MAX_FRAME_BYTES || 9 + jsonLength > frameLength) {
                this.#onData(headerCopy);

                if (offset < buf.length) {
                    this.#onData(buf.subarray(offset));
                }

                return;
            }

            this.#onData(headerCopy);
            this.#remainingBody = frameLength - 9;
        }
    }
}

function globToRegExp(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const regexBody = escaped.replaceAll("*", ".*").replaceAll("?", ".");

    return new RegExp(`^${regexBody}$`);
}

function matchesKnownHostPatternList(patternList: string, alias: string): boolean {
    let matched = false;

    for (const rawPattern of patternList.split(",")) {
        if (rawPattern === "") {
            continue;
        }

        if (rawPattern.startsWith("!")) {
            const negated = rawPattern.slice(1);

            if (negated !== "" && globToRegExp(negated).test(alias)) {
                return false;
            }

            continue;
        }

        if (globToRegExp(rawPattern).test(alias)) {
            matched = true;
        }
    }

    return matched;
}

interface ParsedKnownHosts {
    readonly plainExact: Set<string>;
    readonly patternLists: string[];
    readonly caPatternLists: string[];
}

function parseKnownHostsText(text: string): ParsedKnownHosts {
    const plainExact = new Set<string>();
    const patternLists: string[] = [];
    const caPatternLists: string[] = [];

    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();

        if (line === "" || line.startsWith("#")) {
            continue;
        }

        const parts = line.split(/\s+/);
        const first = parts[0];

        if (first === undefined) {
            continue;
        }

        if (first === "@cert-authority") {
            const patternList = parts[1];

            if (patternList !== undefined && parts.length >= 4) {
                patternLists.push(patternList);
                caPatternLists.push(patternList);
            }

            continue;
        }

        if (first.startsWith("@")) {
            // Skip `@revoked` and any unknown markers.
            continue;
        }

        if (parts.length >= 3) {
            if (
                !first.includes(",") &&
                !first.includes("*") &&
                !first.includes("?") &&
                !first.startsWith("!")
            ) {
                plainExact.add(first);
            } else {
                patternLists.push(first);
            }
        }
    }

    return { plainExact, patternLists, caPatternLists };
}

function fileStamp(filePath: string): string {
    try {
        const stat = lstatSync(filePath);

        return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {
        return "missing";
    }
}

/**
 * In-memory cache of accepted host-key aliases and `@cert-authority` patterns for one `known_hosts`
 * file. Re-reads the file only when its `(mtimeMs, size, ino)` stamp changes or after `invalidate()`.
 */
export class KnownHostsCache {
    readonly #file: string;
    #stamp: string | undefined;
    #parsed: ParsedKnownHosts = { plainExact: new Set(), patternLists: [], caPatternLists: [] };
    #reads = 0;

    constructor(file: string) {
        this.#file = file;
    }

    /** Number of times this cache has read `known_hosts` from disk (for diagnostics/tests). */
    get reads(): number {
        return this.#reads;
    }

    /** Force the next lookup (or an immediate `refresh()`) to re-read from disk. */
    invalidate(): void {
        this.#stamp = undefined;
    }

    /** Re-read `known_hosts` immediately regardless of its previous stamp. */
    refresh(): void {
        this.#stamp = undefined;
        this.#ensureFresh();
    }

    /** Whether `alias` is trusted by a plain line or `@cert-authority` pattern in `known_hosts`. */
    has(alias: string): boolean {
        this.#ensureFresh();

        if (this.#parsed.plainExact.has(alias)) {
            return true;
        }

        for (const patternList of this.#parsed.patternLists) {
            if (matchesKnownHostPatternList(patternList, alias)) {
                return true;
            }
        }

        return false;
    }

    /** Whether `alias` has a trusted `@cert-authority` line in `known_hosts`. */
    hasCertAuthority(alias: string): boolean {
        this.#ensureFresh();

        for (const patternList of this.#parsed.caPatternLists) {
            if (matchesKnownHostPatternList(patternList, alias)) {
                return true;
            }
        }

        return false;
    }

    #ensureFresh(): void {
        const current = fileStamp(this.#file);

        if (current === this.#stamp) {
            return;
        }

        this.#stamp = current;

        if (current === "missing") {
            this.#parsed = { plainExact: new Set(), patternLists: [], caPatternLists: [] };

            return;
        }

        try {
            this.#reads += 1;
            this.#parsed = parseKnownHostsText(readFileSync(this.#file, "utf8"));
        } catch {
            this.#parsed = { plainExact: new Set(), patternLists: [], caPatternLists: [] };
        }
    }
}

/**
 * Whether `knownHostsFile` trusts a host key or `@cert-authority` certificate for `alias`.
 *
 * Ignores comments, blank lines, and `@revoked` entries. Never spawns a subprocess.
 */
export function hasAcceptedKey(knownHostsFile: string, alias: string): boolean {
    if (!existsSync(knownHostsFile)) {
        return false;
    }

    let text: string;

    try {
        text = readFileSync(knownHostsFile, "utf8");
    } catch {
        return false;
    }

    const parsed = parseKnownHostsText(text);

    if (parsed.plainExact.has(alias)) {
        return true;
    }

    for (const patternList of parsed.patternLists) {
        if (matchesKnownHostPatternList(patternList, alias)) {
            return true;
        }
    }

    return false;
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal === undefined) {
        return promise;
    }

    if (signal.aborted) {
        promise.catch(() => {});

        const error = new Error("Aborted");

        error.name = "AbortError";

        return Promise.reject(error);
    }

    return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            const error = new Error("Aborted");

            error.name = "AbortError";
            reject(error);
        };

        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

function toRemotePlatform(known: KnownRemotePlatform): RemotePlatform {
    return {
        platform: known.platform === "win32" ? "windows" : known.platform,
        arch: known.arch,
        home: known.home,
        ...(known.shell === undefined ? {} : { shell: known.shell }),
        warnings: [],
    };
}

function sameConnectionConfig(a: MachineEntry, b: MachineEntry): boolean {
    const modeA = a.mode ?? "managed";
    const modeB = b.mode ?? "managed";

    if (modeA !== modeB) {
        return false;
    }

    if (modeA === "user-config" && modeB === "user-config") {
        const ua = a as UserConfigMachineEntry;
        const ub = b as UserConfigMachineEntry;

        return (ua.alias ?? ua.id) === (ub.alias ?? ub.id);
    }

    const ma = a as ManagedMachineEntry;
    const mb = b as ManagedMachineEntry;

    return (
        ma.host === mb.host &&
        ma.user === mb.user &&
        ma.port === mb.port &&
        ma.identityFile === mb.identityFile &&
        ma.proxyJump === mb.proxyJump
    );
}

function quotePosix(text: string): string {
    return `'${text.replaceAll("'", "'\\''")}'`;
}

function quotePowerShell(text: string): string {
    return `'${text.replaceAll("'", "''")}'`;
}

function launchDaemonCommand(remote: RemotePlatform, file: string): string {
    if (remote.platform === "windows") {
        if (remote.shell === "powershell") {
            return `& ${quotePowerShell(file)}`;
        }

        return file.includes(" ") ? `"${file}"` : file;
    }

    return quotePosix(file);
}

function detectPlatformBounded(target: SshTarget, timeoutMs: number): Promise<RemotePlatform> {
    return new Promise<RemotePlatform>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(
                new SshError(
                    `ssh ${target.host} did not finish connecting within ${timeoutMs / 1000} s`,
                    null,
                    "",
                ),
            );
        }, timeoutMs);

        timer.unref();

        detectPlatform(target).then(
            (remote) => {
                clearTimeout(timer);
                resolve(remote);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

interface TransportLifecycle {
    ready: boolean;
    ended: boolean;
    disconnectedEmitted: boolean;
    closeReason?: DisconnectReason;
}

interface ConnectionSlot {
    connection: Connection;
    remote?: RemotePlatform;
    activeTransport?: TransportLifecycle;
}

/** Normalize a stored or detected platform string to Node's platform spelling (`win32`, `darwin`, ...). */
function normalizeExpectedPlatform(platform: string): string {
    if (platform === "windows") {
        return "win32";
    }

    if (platform === "macos") {
        return "darwin";
    }

    return platform;
}

/**
 * Manages the configured set of remote machines: writes the generated `-F` config files
 * atomically (0600 in a 0700 folder), enforces rule 7 path restrictions and jump host-key
 * preconditions, diagnoses per-hop host-key errors, enforces rule 4 (no retry after a changed
 * host key), and owns one lazy `Connection` per machine.
 */
export class MachineConnections {
    readonly configFile: string;
    readonly userModeConfigFile: string;
    readonly knownHostsFile: string;
    readonly #userConfigFile: string;
    readonly #knownHosts: KnownHostsCache;
    readonly #knownHostsQueue: SerialQueue;
    #entries = new Map<string, MachineEntry>();
    #managed: ManagedMachine[] = [];
    readonly #slots = new Map<string, ConnectionSlot>();
    readonly #hostKeyErrors = new Map<string, HostKeyUnknownError | HostKeyChangedError>();
    readonly #reportedKeyChanged = new Set<string>();
    readonly #deployedDaemons = new Map<string, string>();
    readonly #verifiedPlatforms = new Map<string, string>();
    readonly #ssh?: string;
    readonly #onLog?: (machineId: string, text: string) => void;
    readonly #onConnect?: (machineId: string) => void;
    readonly #onDisconnect?: (machineId: string, reason: DisconnectReason) => void;
    readonly #onDaemonDeploy?: (machineId: string, remotePath: string) => void;
    readonly #onKeyChangedSeen?: (machineId: string, message: string) => void;

    constructor(options: MachineConnectionsOptions) {
        this.configFile = options.configFile;
        this.userModeConfigFile = options.userModeConfigFile ?? `${options.configFile}.user`;
        this.knownHostsFile = options.knownHostsFile;
        this.#userConfigFile = options.userConfigFile ?? "~/.ssh/config";
        this.#knownHosts = new KnownHostsCache(options.knownHostsFile);
        this.#knownHostsQueue = new SerialQueue(options.knownHostsFile);
        this.#ssh = options.ssh;
        this.#onLog = options.onLog;
        this.#onConnect = options.onConnect;
        this.#onDisconnect = options.onDisconnect;
        this.#onDaemonDeploy = options.onDaemonDeploy;
        this.#onKeyChangedSeen = options.onKeyChangedSeen;

        const { entries, managed, hasUserConfigMachine } = this.#validateEntries(options.machines);

        this.#entries = entries;
        this.#managed = managed;
        this.#writeConfigs(hasUserConfigMachine);
    }

    /**
     * Reconfigure the machine list in place: close connections for machines that were removed,
     * disabled, or whose connection config (or any jump hop's config) changed, while keeping
     * unchanged connections alive.
     */
    reconfigure(machines: readonly MachineEntry[], disabledIds?: ReadonlySet<string>): void {
        const { entries, managed, hasUserConfigMachine } = this.#validateEntries(machines);
        const configChanged = new Set<string>();
        const closeReasons = new Map<string, DisconnectReason>();

        for (const [oldId, oldEntry] of this.#entries) {
            const nextEntry = entries.get(oldId);

            if (nextEntry === undefined) {
                configChanged.add(oldId);
                closeReasons.set(oldId, "removed");
                continue;
            }

            if (!sameConnectionConfig(oldEntry, nextEntry)) {
                configChanged.add(oldId);
                closeReasons.set(oldId, "closed by the app");
            }

            if (disabledIds?.has(oldId)) {
                closeReasons.set(oldId, "turned off");
            }
        }

        // Propagate closures to any machine whose old or new jump route contains a closed/changed hop.
        for (const slotId of [...this.#slots.keys()]) {
            let reason = closeReasons.get(slotId);

            if (reason === undefined && this.#entries.has(slotId)) {
                try {
                    const hit = this.routeOf(slotId).find((hop) => closeReasons.has(hop));

                    if (hit !== undefined) {
                        reason = closeReasons.get(hit);
                    }
                } catch {
                    reason = "closed by the app";
                }
            }

            if (reason === undefined && entries.has(slotId)) {
                const nextEntry = entries.get(slotId)!;

                if (nextEntry.mode !== "user-config") {
                    try {
                        const hit = computeRouteOf(managed, slotId).find((hop) =>
                            closeReasons.has(hop),
                        );

                        if (hit !== undefined) {
                            reason = closeReasons.get(hit);
                        }
                    } catch {
                        reason = "closed by the app";
                    }
                }
            }

            if (reason !== undefined) {
                this.close(slotId, reason);
            }
        }

        for (const id of configChanged) {
            this.#hostKeyErrors.delete(id);
            this.#reportedKeyChanged.delete(id);
            this.#deployedDaemons.delete(id);
            this.#verifiedPlatforms.delete(id);
        }

        this.#entries = entries;
        this.#managed = managed;

        if (entries.size > 0 || existsSync(this.configFile)) {
            this.#writeConfigs(hasUserConfigMachine);
        }
    }

    /** Whether `id` is currently configured in this `MachineConnections` instance. */
    hasMachine(id: string): boolean {
        return this.#entries.has(id);
    }

    /** Whether `id` itself has an accepted host key or `@cert-authority` match in `knownHostsFile`. */
    hasAcceptedKey(id: string): boolean {
        this.#requireEntry(id);

        return this.#knownHosts.has(hostKeyAlias(id));
    }

    /** Force the cached `known_hosts` view to re-read from disk immediately. */
    invalidateKnownHosts(): void {
        this.#knownHosts.refresh();
    }

    /**
     * Return the first hop in `routeOf(id)` (outermost jump first, then `id`) lacking an accepted
     * host key in `knownHostsFile`, or `undefined` when every hop is trusted.
     */
    missingAcceptedKeyHop(id: string): string | undefined {
        for (const hopId of this.routeOf(id)) {
            if (!this.#knownHosts.has(hostKeyAlias(hopId))) {
                return hopId;
            }
        }

        return undefined;
    }

    /** Hops from the outermost jump host to `id`. */
    routeOf(id: string): string[] {
        const entry = this.#requireEntry(id);

        if (entry.mode === "user-config") {
            return [entry.id];
        }

        return computeRouteOf(this.#managed, id);
    }

    /** Build the `pi-env` `SshTarget` for `id`, enforcing rule 7 before any process can start. */
    target(id: string): SshTarget {
        const entry = this.#requireEntry(id);

        if (entry.mode === "user-config") {
            if (!jumpAllowed(this.userModeConfigFile)) {
                throw new Error(
                    `Cannot use "My SSH config" mode for machine "${id}": config path ${JSON.stringify(this.userModeConfigFile)} contains characters outside ${SAFE_CONFIG_PATH.source}`,
                );
            }

            return {
                host: entry.alias ?? entry.id,
                hostKeyAlias: hostKeyAlias(entry.id),
                knownHostsFile: this.knownHostsFile,
                configFile: this.userModeConfigFile,
                ...(this.#ssh === undefined ? {} : { ssh: this.#ssh }),
            };
        }

        if (entry.proxyJump !== undefined && !jumpAllowed(this.configFile)) {
            throw new Error(
                `Cannot use ProxyJump for machine "${id}": config path ${JSON.stringify(this.configFile)} contains characters outside ${SAFE_CONFIG_PATH.source}`,
            );
        }

        return {
            host: entry.id,
            hostKeyAlias: hostKeyAlias(entry.id),
            knownHostsFile: this.knownHostsFile,
            configFile: this.configFile,
            ...(this.#ssh === undefined ? {} : { ssh: this.#ssh }),
        };
    }

    /** The detected remote system for `id`, or `undefined` before its connection starts. */
    remote(id: string): RemotePlatform | undefined {
        return this.#slots.get(id)?.remote;
    }

    /** The last typed host-key error seen for `id` (or a `HostKeyChangedError` on any hop in its route). */
    lastHostKeyError(id: string): HostKeyUnknownError | HostKeyChangedError | undefined {
        const direct = this.#hostKeyErrors.get(id);

        if (direct !== undefined) {
            return direct;
        }

        return this.#changedHostKeyErrorForRoute(id);
    }

    /** Return a lazy `ExecutionEnv` for `id` rooted at `remotePath`; refuses unsafe jump paths immediately. */
    env(id: string, remotePath: string): ExecutionEnv {
        this.target(id);
        this.#getOrCreateSlot(id);

        return new RemoteExecutionEnv({
            connection: this.#guardedConnection(id) as unknown as Connection,
            id: `pocket-remote:${id}`,
            cwd: remotePath,
        });
    }

    /** Scan the host key for `id`; refuses if any jump hop lacks an accepted key, and diagnoses failing hops. */
    async scanHostKey(
        id: string,
        signal?: AbortSignal,
    ): Promise<{ lines: string[]; fingerprints: string[] }> {
        signal?.throwIfAborted();
        const target = this.target(id);

        this.#assertJumpKeysAccepted(id);

        try {
            return await raceSignal(scanHostKey(target), signal);
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }

            return await this.#diagnoseJumpFailure(id, error);
        }
    }

    /** Accept scanned host-key lines for `id` into `knownHostsFile` and clear recorded errors on its routes. */
    async acceptHostKey(id: string, lines: readonly string[]): Promise<void> {
        const target = this.target(id);

        await this.#knownHostsQueue.enqueue(async () => {
            await acceptHostKey(target, lines);
        });
        this.#knownHosts.refresh();
        this.#clearHostKeyErrorsForHop(id);
    }

    /**
     * Trust an SSH certificate authority public key for `id` by writing one
     * `@cert-authority pocket-<id> <type> <base64>` line into `knownHostsFile` atomically (0600).
     */
    async acceptCertAuthority(id: string, type: string, key: string): Promise<void> {
        this.#requireEntry(id);

        if (!SSH_KEY_TYPE_PATTERN.test(type) || !SSH_KEY_BASE64_PATTERN.test(key)) {
            throw new Error("Invalid SSH certificate authority public key.");
        }

        const alias = hostKeyAlias(id);
        const caLine = `@cert-authority ${alias} ${type} ${key}`;

        await this.#knownHostsQueue.enqueue(async () => {
            const existing = existsSync(this.knownHostsFile)
                ? (await readFile(this.knownHostsFile, "utf8"))
                      .split(/\r?\n/)
                      .filter((line) => line !== "")
                : [];
            const alreadyPresent = existing.some((line) => {
                const parts = line.trim().split(/\s+/);

                return (
                    parts[0] === "@cert-authority" &&
                    parts[1] === alias &&
                    parts[2] === type &&
                    parts[3] === key
                );
            });

            if (alreadyPresent) {
                return;
            }

            const next = [...existing, caLine];

            await writePrivateFile(this.knownHostsFile, `${next.join("\n")}\n`);
        });

        this.#knownHosts.refresh();
        this.#clearHostKeyErrorsForHop(id);
    }

    /**
     * Forget every trusted host key and `@cert-authority` entry for `id` in `knownHostsFile` and
     * clear recorded errors on its routes.
     */
    async forgetHostKey(id: string): Promise<void> {
        this.#requireEntry(id);
        const alias = hostKeyAlias(id);

        await this.#knownHostsQueue.enqueue(async () => {
            if (!existsSync(this.knownHostsFile)) {
                return;
            }

            const existing = (await readFile(this.knownHostsFile, "utf8"))
                .split(/\r?\n/)
                .filter((line) => line !== "");
            const kept = existing.filter((line) => {
                const parts = line.trim().split(/\s+/);

                if (parts[0] === alias) {
                    return false;
                }

                if (parts[0] === "@cert-authority" && parts[1] === alias) {
                    return false;
                }

                return true;
            });

            await writePrivateFile(
                this.knownHostsFile,
                kept.length === 0 ? "" : `${kept.join("\n")}\n`,
            );
        });

        this.#knownHosts.refresh();
        this.#clearHostKeyErrorsForHop(id);
    }

    /**
     * Full end-to-end test for `id`: detect platform, deploy/verify the daemon, and confirm the
     * daemon answers `hello` (`info`), honoring `signal` and Rule 4.
     */
    async testConnection(id: string, signal?: AbortSignal): Promise<RemotePlatform> {
        signal?.throwIfAborted();

        const changed = this.#changedHostKeyErrorForRoute(id);

        if (changed !== undefined) {
            this.#hostKeyErrors.set(id, changed);

            throw changed;
        }

        const target = this.target(id);

        this.#assertJumpKeysAccepted(id);

        let detected: RemotePlatform;

        try {
            detected = await raceSignal(detectPlatform(target), signal);
        } catch (error) {
            if (error instanceof SshError && error.stderr !== "") {
                this.#onLog?.(id, error.stderr);
            }

            if (signal?.aborted) {
                throw error;
            }

            try {
                return await this.#diagnoseJumpFailure(id, error);
            } catch (diagnosed) {
                if (
                    diagnosed instanceof HostKeyUnknownError ||
                    diagnosed instanceof HostKeyChangedError
                ) {
                    this.#recordHostKeyError(id, diagnosed);

                    if (diagnosed instanceof HostKeyChangedError) {
                        this.close(id, "closed by the app");
                    }
                }

                throw diagnosed;
            }
        }

        signal?.throwIfAborted();

        try {
            const deployedPath = await raceSignal(
                deployDaemon(target, detected, packagedDaemon(detected)),
                signal,
            );

            this.#recordDaemonDeploy(id, deployedPath);
        } catch (error) {
            if (error instanceof SshError && error.stderr !== "") {
                this.#onLog?.(id, error.stderr);
            }

            if (signal?.aborted) {
                throw error;
            }

            try {
                return await this.#diagnoseJumpFailure(id, error);
            } catch (diagnosed) {
                if (
                    diagnosed instanceof HostKeyUnknownError ||
                    diagnosed instanceof HostKeyChangedError
                ) {
                    this.#recordHostKeyError(id, diagnosed);

                    if (diagnosed instanceof HostKeyChangedError) {
                        this.close(id, "closed by the app");
                    }
                }

                throw diagnosed;
            }
        }

        signal?.throwIfAborted();

        const slot = this.#getOrCreateSlot(id);

        slot.remote = detected;
        const info = await slot.connection.info(signal);

        this.#verifyHelloPlatform(id, slot, info);
        this.#markConnected(id, slot);
        this.#hostKeyErrors.delete(id);

        return detected;
    }

    /** Detect the remote platform for `id`; checks jump keys first and diagnoses failing hops. */
    async detectPlatform(id: string): Promise<RemotePlatform> {
        const target = this.target(id);

        this.#assertJumpKeysAccepted(id);

        try {
            const remote = await detectPlatform(target);

            this.#hostKeyErrors.delete(id);

            return remote;
        } catch (error) {
            try {
                return await this.#diagnoseJumpFailure(id, error);
            } catch (diagnosed) {
                if (
                    diagnosed instanceof HostKeyUnknownError ||
                    diagnosed instanceof HostKeyChangedError
                ) {
                    this.#recordHostKeyError(id, diagnosed);
                }

                throw diagnosed;
            }
        }
    }

    /** Close one machine's connection, or every open connection when `id` is omitted. */
    close(id?: string, reason: DisconnectReason = "closed by the app"): void {
        if (id !== undefined) {
            const slot = this.#slots.get(id);

            if (slot !== undefined) {
                if (slot.activeTransport !== undefined) {
                    slot.activeTransport.closeReason = reason;
                }

                slot.connection.close();
                this.#slots.delete(id);
            }

            return;
        }

        for (const slot of this.#slots.values()) {
            if (slot.activeTransport !== undefined) {
                slot.activeTransport.closeReason = reason;
            }

            slot.connection.close();
        }

        this.#slots.clear();
        this.#hostKeyErrors.clear();
        this.#reportedKeyChanged.clear();
        this.#deployedDaemons.clear();
        this.#verifiedPlatforms.clear();
    }

    #validateEntries(machines: readonly MachineEntry[]): {
        entries: Map<string, MachineEntry>;
        managed: ManagedMachine[];
        hasUserConfigMachine: boolean;
    } {
        const entries = new Map<string, MachineEntry>();
        const managed: ManagedMachine[] = [];
        let hasUserConfigMachine = false;

        for (const entry of machines) {
            if (!MACHINE_ID.test(entry.id)) {
                throw new Error(`Invalid id: ${JSON.stringify(entry.id)}`);
            }

            if (entries.has(entry.id)) {
                throw new Error(`Duplicate machine id: ${JSON.stringify(entry.id)}`);
            }

            if (entry.mode === "user-config") {
                if (entry.alias !== undefined) {
                    validateAlias(entry.alias);
                }

                hasUserConfigMachine = true;
                entries.set(entry.id, entry);
            } else {
                const validated = validateMachine(entry);

                managed.push(validated);
                entries.set(entry.id, {
                    ...validated,
                    ...(entry.platform === undefined ? {} : { platform: entry.platform }),
                });
            }
        }

        return { entries, managed, hasUserConfigMachine };
    }

    #writeConfigs(hasUserConfigMachine: boolean): void {
        writePrivateFileSync(
            this.configFile,
            renderManagedConfig(this.#managed, { knownHostsFile: this.knownHostsFile }),
        );

        if (hasUserConfigMachine && jumpAllowed(this.userModeConfigFile)) {
            writePrivateFileSync(
                this.userModeConfigFile,
                renderUserConfig({ userConfigFile: this.#userConfigFile }),
            );
        }
    }

    #requireEntry(id: string): MachineEntry {
        const entry = this.#entries.get(id);

        if (entry === undefined) {
            throw new Error(`Unknown machine id: ${JSON.stringify(id)}`);
        }

        return entry;
    }

    #changedHostKeyErrorForRoute(id: string): HostKeyChangedError | undefined {
        const direct = this.#hostKeyErrors.get(id);

        if (direct instanceof HostKeyChangedError) {
            return direct;
        }

        if (!this.#entries.has(id)) {
            return undefined;
        }

        for (const hopId of this.routeOf(id)) {
            const hopError = this.#hostKeyErrors.get(hopId);

            if (hopError instanceof HostKeyChangedError) {
                return hopError;
            }
        }

        return undefined;
    }

    #recordHostKeyError(id: string, error: HostKeyUnknownError | HostKeyChangedError): void {
        this.#hostKeyErrors.set(id, error);

        if (error instanceof HostKeyChangedError && !this.#reportedKeyChanged.has(id)) {
            this.#reportedKeyChanged.add(id);
            this.#onKeyChangedSeen?.(id, error.message);
        }
    }

    #recordDaemonDeploy(id: string, file: string): void {
        if (this.#deployedDaemons.get(id) !== file) {
            this.#deployedDaemons.set(id, file);
            this.#onDaemonDeploy?.(id, file);
        }
    }

    #markConnected(id: string, slot: ConnectionSlot): void {
        const transport = slot.activeTransport;

        if (transport !== undefined && !transport.ready && !transport.ended) {
            transport.ready = true;
            this.#onConnect?.(id);
        }
    }

    #emitDisconnect(id: string, transport: TransportLifecycle, reason: DisconnectReason): void {
        if (transport.disconnectedEmitted) {
            return;
        }

        transport.disconnectedEmitted = true;
        this.#onDisconnect?.(id, reason);
    }

    #clearHostKeyErrorsForHop(hopId: string): void {
        this.#hostKeyErrors.delete(hopId);
        this.#reportedKeyChanged.delete(hopId);

        for (const machineId of this.#entries.keys()) {
            try {
                if (this.routeOf(machineId).includes(hopId)) {
                    this.#hostKeyErrors.delete(machineId);
                    this.#reportedKeyChanged.delete(machineId);
                }
            } catch {
                // Ignore any machine whose route cannot be computed.
            }
        }
    }

    #assertJumpKeysAccepted(id: string): void {
        const jumps = this.routeOf(id).slice(0, -1);

        for (const hopId of jumps) {
            if (!this.#knownHosts.has(hostKeyAlias(hopId))) {
                throw new HostKeyUnknownError(
                    `The host key of jump host ${hopId} is not trusted yet; accept ${hopId} before connecting to ${id}`,
                );
            }
        }
    }

    async #diagnoseJumpFailure(id: string, error: unknown): Promise<never> {
        const jumps = this.routeOf(id).slice(0, -1);
        const maybeHostKey =
            error instanceof HostKeyChangedError ||
            error instanceof HostKeyUnknownError ||
            (error instanceof Error && /No host key received/i.test(error.message));

        if (jumps.length > 0 && maybeHostKey) {
            for (const hopId of jumps) {
                try {
                    await detectPlatform(this.target(hopId));
                } catch (hopError) {
                    if (hopError instanceof HostKeyChangedError) {
                        this.#recordHostKeyError(hopId, hopError);

                        throw new HostKeyChangedError(
                            `The host key of jump host ${hopId} changed (while connecting to ${id}); remove the old key to continue`,
                        );
                    }

                    if (hopError instanceof HostKeyUnknownError) {
                        throw new HostKeyUnknownError(
                            `The host key of jump host ${hopId} is not trusted yet (while connecting to ${id})`,
                        );
                    }
                }
            }
        }

        throw error;
    }

    #getOrCreateSlot(id: string): ConnectionSlot {
        const existing = this.#slots.get(id);

        if (existing !== undefined) {
            return existing;
        }

        const slot: ConnectionSlot = {
            connection: new Connection({
                transport: async (token: string, events: TransportEvents): Promise<Transport> => {
                    // Rule 4: never spawn another ssh process after a changed host key until the
                    // owner forgets or accepts the key for this machine or the failing hop.
                    const changed = this.#changedHostKeyErrorForRoute(id);

                    if (changed !== undefined) {
                        this.#hostKeyErrors.set(id, changed);

                        throw changed;
                    }

                    const target = this.target(id);

                    try {
                        this.#assertJumpKeysAccepted(id);
                    } catch (error) {
                        if (
                            error instanceof HostKeyUnknownError ||
                            error instanceof HostKeyChangedError
                        ) {
                            this.#recordHostKeyError(id, error);
                        }

                        throw error;
                    }

                    let file: string;

                    try {
                        if (slot.remote === undefined) {
                            const entry = this.#requireEntry(id);

                            if (entry.platform !== undefined) {
                                slot.remote = toRemotePlatform(entry.platform);
                            } else {
                                const detected = await detectPlatformBounded(
                                    target,
                                    DETECT_START_TIMEOUT_MS,
                                );

                                for (const warning of detected.warnings) {
                                    this.#onLog?.(id, `${warning}\n`);
                                }

                                slot.remote = detected;
                            }
                        }

                        file = await deployDaemon(target, slot.remote, packagedDaemon(slot.remote));
                        this.#recordDaemonDeploy(id, file);
                        this.#hostKeyErrors.delete(id);
                    } catch (error) {
                        if (error instanceof SshError && error.stderr !== "") {
                            this.#onLog?.(id, error.stderr);
                        }

                        try {
                            return await this.#diagnoseJumpFailure(id, error);
                        } catch (diagnosed) {
                            if (
                                diagnosed instanceof HostKeyUnknownError ||
                                diagnosed instanceof HostKeyChangedError
                            ) {
                                this.#recordHostKeyError(id, diagnosed);
                            }

                            throw diagnosed;
                        }
                    }

                    const program = target.ssh ?? "ssh";
                    const args = [
                        ...sshArguments(target),
                        launchDaemonCommand(slot.remote, file),
                        "serve",
                        "--token",
                        token,
                    ];
                    const lifecycle: TransportLifecycle = {
                        ready: false,
                        ended: false,
                        disconnectedEmitted: false,
                    };

                    slot.activeTransport = lifecycle;

                    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
                    const frameGuard = new FrameJsonGuard({
                        token,
                        onData: (chunk) => events.data(chunk),
                        onRefuse: (reason) => {
                            if (lifecycle.ended) {
                                return;
                            }

                            const wasReady = lifecycle.ready;

                            lifecycle.ended = true;
                            events.log(`${reason}\n`);
                            child.stdin.end();
                            child.kill();
                            events.end("pi-env connection lost");

                            if (wasReady) {
                                this.#emitDisconnect(id, lifecycle, "lost");
                            }
                        },
                    });

                    child.once("error", (error) => {
                        if (lifecycle.ended) {
                            return;
                        }

                        lifecycle.ended = true;

                        if (lifecycle.ready) {
                            events.end("pi-env connection lost");
                            this.#emitDisconnect(id, lifecycle, "lost");
                        } else {
                            events.end(
                                new RemoteError({
                                    code: "spawn_error",
                                    message: error.message,
                                    lost: true,
                                }),
                            );
                        }
                    });
                    child.stdout.on("data", (chunk: Buffer) => frameGuard.push(chunk));
                    child.stderr.setEncoding("utf8").on("data", (text: string) => events.log(text));
                    child.on("exit", () => {
                        if (lifecycle.ready && !lifecycle.ended) {
                            lifecycle.ended = true;
                            events.end("pi-env connection lost");
                            this.#emitDisconnect(id, lifecycle, "lost");
                        }
                    });
                    child.once("close", (code) => {
                        if (lifecycle.ended) {
                            return;
                        }

                        lifecycle.ended = true;

                        if (lifecycle.ready) {
                            events.end("pi-env connection lost");
                            this.#emitDisconnect(id, lifecycle, "lost");
                        } else {
                            events.end(`pi-env exited with code ${code} before it was ready`);
                        }
                    });
                    child.stdin.on("error", () => {});

                    return {
                        write: (data: Uint8Array) => {
                            child.stdin.write(data);
                        },
                        close: () => {
                            const wasReady = lifecycle.ready;

                            lifecycle.ended = true;
                            child.stdin.end();
                            child.kill();

                            if (wasReady) {
                                this.#emitDisconnect(
                                    id,
                                    lifecycle,
                                    lifecycle.closeReason ?? "lost",
                                );
                            }
                        },
                    };
                },
                ...(this.#onLog === undefined ? {} : { onLog: (text) => this.#onLog?.(id, text) }),
            }),
        };

        this.#slots.set(id, slot);

        return slot;
    }

    /**
     * Enforce that `hello`'s reported platform matches the registry's stored platform, the detected
     * platform, and any platform already accepted on an earlier connection (rule 23). Never lets a
     * daemon silently switch path rules (`win32` vs POSIX).
     */
    #verifyHelloPlatform(id: string, slot: ConnectionSlot, info: RemoteInfo): void {
        const reported = nodePlatform(info).platform;
        const entry = this.#entries.get(id);
        const expectedStored =
            entry?.platform === undefined
                ? undefined
                : normalizeExpectedPlatform(entry.platform.platform);
        const expectedPinned = this.#verifiedPlatforms.get(id);
        const expectedDetected =
            slot.remote === undefined ? undefined : normalizeExpectedPlatform(slot.remote.platform);
        const expected = expectedStored ?? expectedPinned ?? expectedDetected;

        if (expected !== undefined && reported !== expected) {
            if (this.#slots.get(id) === slot) {
                this.close(id);
            } else {
                slot.connection.close();
            }

            throw new RemoteError({
                code: "unknown",
                message: `Remote machine "${id}" reported platform "${reported}", which does not match expected platform "${expected}".`,
            });
        }

        if (expectedDetected !== undefined && reported !== expectedDetected) {
            if (this.#slots.get(id) === slot) {
                this.close(id);
            } else {
                slot.connection.close();
            }

            throw new RemoteError({
                code: "unknown",
                message: `Remote machine "${id}" reported platform "${reported}", which does not match detected platform "${expectedDetected}".`,
            });
        }

        this.#verifiedPlatforms.set(id, reported);
    }

    /**
     * Thin `Connection`-compatible facade that validates `hello`'s reported platform before any
     * session operation runs and reconnects cleanly after a platform-mismatch teardown.
     */
    #guardedConnection(
        id: string,
    ): Pick<Connection, "info" | "session" | "request" | "close" | "kill"> {
        const verifiedSlot = async (
            signal?: AbortSignal,
        ): Promise<{
            slot: ConnectionSlot;
            info: RemoteInfo;
        }> => {
            const slot = this.#getOrCreateSlot(id);
            const info = await slot.connection.info(signal);

            this.#verifyHelloPlatform(id, slot, info);
            this.#markConnected(id, slot);

            return { slot, info };
        };

        return {
            info: async (signal?: AbortSignal) => (await verifiedSlot(signal)).info,
            session: async () => {
                const { slot } = await verifiedSlot();

                return slot.connection.session();
            },
            request: async (
                op: string,
                json: Record<string, unknown>,
                options?: RequestOptions,
            ) => {
                if (options?.session !== undefined) {
                    const slot = this.#getOrCreateSlot(id);

                    return slot.connection.request(op, json, options);
                }

                const { slot } = await verifiedSlot(options?.signal);

                return slot.connection.request(op, json, options);
            },
            close: () => {
                this.close(id);
            },
            kill: (requestId: number, sessionId: number) => {
                this.#slots.get(id)?.connection.kill(requestId, sessionId);
            },
        };
    }
}
