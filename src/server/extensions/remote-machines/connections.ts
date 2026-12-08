/**
 * SSH connections to remote machines over `@earendil-works/pi-env`.
 *
 * This is the only module under `src/` that imports `@earendil-works/pi-env`; callers use
 * `ExecutionEnv`, `MachineConnections`, and the re-exported error classes.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { HttpError } from "../../errors.ts";
import {
    acceptHostKey,
    Connection,
    deployDaemon,
    detectPlatform,
    HostKeyChangedError,
    HostKeyUnknownError,
    isConnectionLost,
    nodePlatform,
    openProcess as piEnvOpenProcess,
    openTerminal as piEnvOpenTerminal,
    packagedDaemon,
    RemoteError,
    RemoteExecutionEnv,
    type RemoteInfo,
    type RemotePlatform,
    type RequestOptions,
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
    PRE_AUTH_SCAN_OPTIONS,
    renderManagedConfig,
    renderUserConfig,
    routeOf as computeRouteOf,
    SAFE_CONFIG_PATH,
    validateAlias,
    validateMachine,
} from "./ssh-config.ts";
import { runProcess, SSH_KEY_BASE64_PATTERN, SSH_KEY_TYPE_PATTERN } from "./ssh-tools.ts";
import { SerialQueue, writePrivateFile, writePrivateFileSync } from "./store.ts";
import {
    hasHostKeyErrorMarker,
    MAX_TAILSCALE_STDERR_SCAN_BYTES,
    parseTailscaleCheckStderr,
    scrubTailscaleCheckUrls,
    TAILSCALE_CHECK_SAFE_MESSAGE,
    type TailscaleCheckInfo,
    TailscaleCheckRequiredError,
} from "./tailscale-check.ts";

export {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    isConnectionLost,
    MACHINE_ID,
    RemoteError,
    sshArguments,
    SshError,
    TailscaleCheckRequiredError,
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

/** Narrow stdio process-open options over an existing SSH `pi-env` daemon (no shell, no host env). */
export interface RemoteProcessOpenOptions {
    readonly cwd: string;
    readonly argv: readonly string[];
    /** Optional fixed remote environment overrides (e.g. clearing proxy vars); never pass host env. */
    readonly env?: Readonly<Record<string, string>>;
    /** Optional required remote OS platform checked via `pi-env` hello before spawning (e.g. `"linux"`). */
    readonly requirePlatform?: "linux" | "darwin" | "win32" | "android";
    readonly onStdout: (bytes: Uint8Array) => void;
    readonly onStderr?: (bytes: Uint8Array) => void;
    readonly signal?: AbortSignal;
}

/** Handle to one remote stdio process started through `pi-env` `openProcess`. */
export interface RemoteProcessHandle {
    readonly pid: number;
    readonly exited: Promise<number>;
    write(data: Uint8Array | string): void;
    closeStdin(): void;
    close(): void;
}

/** Narrow PTY-open options over an existing SSH `pi-env` daemon (no caller-chosen program/env). */
export interface RemoteTerminalOpenOptions {
    readonly cwd: string;
    readonly cols: number;
    readonly rows: number;
    /** Optional fixed remote environment overrides (e.g. `TERM: "dumb"`); never pass host env. */
    readonly env?: Readonly<Record<string, string>>;
    /** Optional internal/test fixed argv override; never exposed on HTTP routes. */
    readonly argv?: readonly string[];
    readonly onData: (bytes: Uint8Array) => void;
    readonly signal?: AbortSignal;
}

/** Handle to one remote PTY started through `pi-env` `openTerminal`. */
export interface RemoteTerminalHandle {
    readonly pid: number;
    readonly exited: Promise<number>;
    write(data: Uint8Array | string): void;
    resize(cols: number, rows: number): void;
    close(): void;
}

/** Optional dependency overrides used by local unit tests (production uses `@earendil-works/pi-env`). */
export interface MachineConnectionsDeps {
    readonly detectPlatform: (target: SshTarget) => Promise<RemotePlatform>;
    readonly deployDaemon: (
        target: SshTarget,
        remote: RemotePlatform,
        binary?: string,
    ) => Promise<string>;
    readonly acceptHostKey: (target: SshTarget, lines: readonly string[]) => Promise<void>;
    readonly scanHostKey: (
        target: SshTarget,
        signal?: AbortSignal,
    ) => Promise<{ lines: string[]; fingerprints: string[] }>;
    readonly createTransport?: (options: {
        readonly program: string;
        readonly args: readonly string[];
        readonly token: string;
        readonly events: TransportEvents;
    }) => Transport;
    readonly openProcess?: (
        id: string,
        options: RemoteProcessOpenOptions,
    ) => Promise<RemoteProcessHandle>;
    readonly openTerminal?: (
        id: string,
        options: RemoteTerminalOpenOptions,
    ) => Promise<RemoteTerminalHandle>;
}

export interface MachineConnectionsOptions {
    readonly machines: readonly MachineEntry[];
    /** Machine ids currently turned off; refused before spawning any subprocess (R3). */
    readonly disabledIds?: ReadonlySet<string>;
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
    /** Optional mocked SSH helper overrides (for deterministic local unit tests). */
    readonly deps?: Partial<MachineConnectionsDeps>;
    readonly onLog?: (machineId: string, text: string) => void;
    readonly onConnect?: (machineId: string) => void;
    readonly onDisconnect?: (machineId: string, reason: DisconnectReason) => void;
    readonly onDaemonDeploy?: (machineId: string, remotePath: string) => void;
    readonly onKeyChangedSeen?: (machineId: string, message: string) => void;
}

/** Upper bound on `detectPlatform` inside a lazy connection start so dead hosts fail within 20 s (rule 27). */
const DETECT_START_TIMEOUT_MS = 18_000;
/** Upper bound on a pre-authentication host-key scan subprocess. */
const SSH_SCAN_TIMEOUT_MS = 60_000;
/** Upper bound on `ssh-keygen -lf` fingerprinting of a scanned `known_hosts` file. */
const SSH_KEYGEN_TIMEOUT_MS = 5_000;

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

/**
 * Build OpenSSH arguments for a strictly pre-authentication host-key scan of `target` (rule 3).
 *
 * Keeps the same `-F` config file and verified intermediate `ProxyJump` route as normal
 * connections while adding `-N` and `PRE_AUTH_SCAN_OPTIONS` before `--` (and omitting any remote
 * command) so the destination probe never offers owner credentials, never signs with keys, and
 * never starts a remote command before the owner approves the fingerprint.
 */
export function scanHostKeyArguments(target: SshTarget, scannedKnownHostsFile: string): string[] {
    const { identityFile: _omitted, ...scanTarget } = target;
    const base = sshArguments(scanTarget, false, scannedKnownHostsFile);
    const separatorIndex = base.indexOf("--");

    if (separatorIndex === -1) {
        throw new Error("Unexpected sshArguments format: missing `--` separator.");
    }

    const preAuthFlags = ["-N", ...PRE_AUTH_SCAN_OPTIONS.flatMap((setting) => ["-o", setting])];

    return [...base.slice(0, separatorIndex), ...preAuthFlags, ...base.slice(separatorIndex)];
}

/**
 * Capture the destination host key into a private temporary `known_hosts` file using strictly
 * pre-authentication OpenSSH options (`scanHostKeyArguments`), without offering owner credentials
 * or invoking a remote command on the destination.
 */
async function runPreAuthScan(
    target: SshTarget,
    signal?: AbortSignal,
): Promise<{ lines: string[]; fingerprints: string[] }> {
    signal?.throwIfAborted();

    const directory = await mkdtemp(join(tmpdir(), "pocket-hostkey-"));

    try {
        if (process.platform !== "win32") {
            await chmod(directory, 0o700);
        }

        const scanned = join(directory, "known_hosts");
        const args = scanHostKeyArguments(target, scanned);
        const scanResult = await runProcess(target.ssh ?? "ssh", args, {
            timeoutMs: SSH_SCAN_TIMEOUT_MS,
            maxOutput: 64 * 1024,
            ...(signal === undefined ? {} : { signal }),
        });

        if (scanResult.spawnError !== undefined) {
            throw new SshError(scanResult.spawnError.message, null, "");
        }

        if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(scanResult.stderr)) {
            throw new HostKeyChangedError(
                `The host key of ${target.host} changed; remove the old key to continue`,
            );
        }

        const lines = existsSync(scanned)
            ? (await readFile(scanned, "utf8")).split(/\r?\n/).filter((line) => line.trim() !== "")
            : [];

        if (lines.length === 0) {
            if (/Host key verification failed|No .* host key is known/.test(scanResult.stderr)) {
                throw new HostKeyUnknownError(`The host key of ${target.host} is not trusted yet`);
            }

            if (scanResult.code === null) {
                throw new SshError(
                    `ssh ${target.host} did not finish within ${SSH_SCAN_TIMEOUT_MS / 1000} s: ${scanResult.stderr.trim()}`,
                    null,
                    scanResult.stderr,
                );
            }

            throw new Error(`No host key received from ${target.host}`);
        }

        const keygenResult = await runProcess("ssh-keygen", ["-E", "sha256", "-lf", scanned], {
            maxOutput: 64 * 1024,
            timeoutMs: SSH_KEYGEN_TIMEOUT_MS,
            ...(signal === undefined ? {} : { signal }),
        });

        if (keygenResult.spawnError !== undefined) {
            throw keygenResult.spawnError;
        }

        if (keygenResult.code !== 0) {
            throw new Error("Could not verify the scanned SSH host key fingerprints.");
        }

        const fingerprints = keygenResult.stdout
            .split(/\r?\n/)
            .filter((line) => line.trim() !== "");

        return { lines, fingerprints };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

function detectPlatformBoundedWith(
    detect: (target: SshTarget) => Promise<RemotePlatform>,
    target: SshTarget,
    timeoutMs: number,
): Promise<RemotePlatform> {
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

        detect(target).then(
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
    pendingTailscaleCheck?: TailscaleCheckInfo;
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

interface ParsedKnownHostEntry {
    readonly kind: "plain" | "ca";
    readonly type: string;
    readonly key: string;
}

/** Parse all plain and `@cert-authority` entries in `knownHostsText` that match `alias`. */
function parseKnownHostsForAlias(knownHostsText: string, alias: string): ParsedKnownHostEntry[] {
    const matches: ParsedKnownHostEntry[] = [];

    for (const rawLine of knownHostsText.split(/\r?\n/)) {
        const line = rawLine.trim();

        if (line === "" || line.startsWith("#")) {
            continue;
        }

        const parts = line.split(/\s+/);

        if (parts[0] === "@cert-authority") {
            const patterns = (parts[1] ?? "").split(",");
            const type = parts[2] ?? "";
            const key = parts[3] ?? "";

            if (patterns.includes(alias) && type !== "" && key !== "") {
                matches.push({ kind: "ca", type, key });
            }

            continue;
        }

        if (parts[0]?.startsWith("@")) {
            continue;
        }

        const patterns = (parts[0] ?? "").split(",");
        const type = parts[1] ?? "";
        const key = parts[2] ?? "";

        if (patterns.includes(alias) && type !== "" && key !== "") {
            matches.push({ kind: "plain", type, key });
        }
    }

    return matches;
}

/** Parse scanned host-key lines (`<host/alias> <type> <base64> [comment]`) into `(type, key)` pairs. */
function parseScannedKeyLines(
    lines: readonly string[],
): { readonly type: string; readonly key: string }[] {
    const parsed: { readonly type: string; readonly key: string }[] = [];

    for (const rawLine of lines) {
        const line = rawLine.trim();

        if (line === "" || line.startsWith("#")) {
            continue;
        }

        const parts = line.split(/\s+/);

        if (parts.length < 3 || parts[0]!.startsWith("@")) {
            continue;
        }

        const type = parts[1]!;
        const key = parts[2]!;

        if (type !== "" && key !== "") {
            parsed.push({ type, key });
        }
    }

    return parsed;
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
    readonly #deps: MachineConnectionsDeps;
    #entries = new Map<string, MachineEntry>();
    #managed: ManagedMachine[] = [];
    #disabledIds = new Set<string>();
    #globalEpoch = 0;
    readonly #entryRevision = new Map<string, number>();
    readonly #trustRevision = new Map<string, number>();
    readonly #slots = new Map<string, ConnectionSlot>();
    readonly #activeProcesses = new Map<string, Set<RemoteProcessHandle>>();
    readonly #activeTerminals = new Map<string, Set<RemoteTerminalHandle>>();
    /**
     * Changed-key latches keyed ONLY by the affected machine id whose pin in `known_hosts`
     * changed. Dependent destinations inherit the block dynamically through `#changedHostKeyErrorForRoute`.
     * Cleared only by `forgetHostKey(affectedId)`, config change/removal of `affectedId`, or full `close()`.
     */
    readonly #changedHostKeys = new Map<string, HostKeyChangedError>();
    /** Transient untrusted-key errors per machine (cleared on fresh key acceptance or successful connect). */
    readonly #unknownHostKeys = new Map<string, HostKeyUnknownError>();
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
        this.#deps = {
            detectPlatform: options.deps?.detectPlatform ?? detectPlatform,
            deployDaemon: options.deps?.deployDaemon ?? deployDaemon,
            acceptHostKey: options.deps?.acceptHostKey ?? acceptHostKey,
            scanHostKey: options.deps?.scanHostKey ?? runPreAuthScan,
            ...(options.deps?.createTransport === undefined
                ? {}
                : { createTransport: options.deps.createTransport }),
            ...(options.deps?.openProcess === undefined
                ? {}
                : { openProcess: options.deps.openProcess }),
            ...(options.deps?.openTerminal === undefined
                ? {}
                : { openTerminal: options.deps.openTerminal }),
        };
        this.#ssh = options.ssh;
        this.#onLog = options.onLog;
        this.#onConnect = options.onConnect;
        this.#onDisconnect = options.onDisconnect;
        this.#onDaemonDeploy = options.onDaemonDeploy;
        this.#onKeyChangedSeen = options.onKeyChangedSeen;

        const { entries, managed, hasUserConfigMachine } = this.#validateEntries(options.machines);

        this.#entries = entries;
        this.#managed = managed;
        this.#disabledIds = new Set(options.disabledIds ?? []);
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

        for (const newId of entries.keys()) {
            if (!this.#entries.has(newId)) {
                this.#entryRevision.set(newId, (this.#entryRevision.get(newId) ?? 0) + 1);
            }
        }

        for (const id of configChanged) {
            this.#entryRevision.set(id, (this.#entryRevision.get(id) ?? 0) + 1);
            this.#changedHostKeys.delete(id);
            this.#unknownHostKeys.delete(id);
            this.#reportedKeyChanged.delete(id);
            this.#deployedDaemons.delete(id);
            this.#verifiedPlatforms.delete(id);
        }

        // Clear stale unknown-key errors on machines whose old route passed through a changed hop,
        // without clearing any dependent's own changed-key latch.
        if (configChanged.size > 0) {
            for (const machineId of this.#unknownHostKeys.keys()) {
                if (this.#entries.has(machineId)) {
                    try {
                        if (this.routeOf(machineId).some((hop) => configChanged.has(hop))) {
                            this.#unknownHostKeys.delete(machineId);
                        }
                    } catch {
                        this.#unknownHostKeys.delete(machineId);
                    }
                }
            }
        }

        this.#entries = entries;
        this.#managed = managed;
        this.#disabledIds = new Set(disabledIds ?? []);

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

    /**
     * Whether every scanned key line in `scannedLines` is already present as an accepted plain
     * host key for `id` (returns `false` if no plain key is accepted or `id` uses a CA).
     */
    keyLinesMatchTrusted(id: string, scannedLines: readonly string[]): boolean {
        this.#requireEntry(id);

        if (!existsSync(this.knownHostsFile)) {
            return false;
        }

        const alias = hostKeyAlias(id);
        const existing = parseKnownHostsForAlias(readFileSync(this.knownHostsFile, "utf8"), alias);

        if (existing.length === 0 || existing.some((entry) => entry.kind === "ca")) {
            return false;
        }

        const plainSet = new Set(existing.map((entry) => `${entry.type} ${entry.key}`));
        const incoming = parseScannedKeyLines(scannedLines);

        return (
            incoming.length > 0 &&
            incoming.every((entry) => plainSet.has(`${entry.type} ${entry.key}`))
        );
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

    /** The last typed host-key error seen for `id` (`HostKeyChangedError` on `id` or any hop takes precedence). */
    lastHostKeyError(id: string): HostKeyUnknownError | HostKeyChangedError | undefined {
        const changed = this.#changedHostKeyErrorForRoute(id);

        if (changed !== undefined) {
            return changed;
        }

        return this.#unknownHostKeys.get(id);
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

    /**
     * Start one direct-argv stdio program on remote machine `id` over `@earendil-works/pi-env`'s
     * `openProcess`, failing closed when the machine is disabled/untrusted/changed or the remote
     * daemon lacks the `process` feature. Never injects host `commandEnv` or falls back to local
     * process spawning.
     */
    async openProcess(id: string, options: RemoteProcessOpenOptions): Promise<RemoteProcessHandle> {
        options.signal?.throwIfAborted();
        const { snapshot } = this.#assertConnectAllowed(id);

        if (options.argv.length === 0) {
            throw new RemoteError({
                code: "invalid_argument",
                message: "Remote process argv must not be empty.",
            });
        }

        let proc: RemoteProcessHandle;

        if (this.#deps.openProcess !== undefined) {
            const opened = this.#deps.openProcess(id, options);

            if (options.signal === undefined) {
                proc = await opened;
            } else {
                try {
                    proc = await raceSignal(opened, options.signal);
                } catch (error) {
                    void opened
                        .then((lateProc) => {
                            lateProc.exited.catch(() => {});
                            lateProc.close();
                        })
                        .catch(() => {});

                    throw error;
                }
            }
        } else {
            const guarded = this.#guardedConnection(id);
            const info = await guarded.info(options.signal);

            options.signal?.throwIfAborted();

            const pinnedSlot = this.#slots.get(id);

            if (pinnedSlot === undefined || this.#isObsoleteOrDisabled(id, snapshot)) {
                this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });

                throw new RemoteError({
                    code: "spawn_error",
                    message: `Connection for remote machine "${id}" was closed or reconfigured.`,
                    lost: true,
                });
            }

            if (options.requirePlatform !== undefined) {
                const detected = nodePlatform(info);

                if (detected.platform !== options.requirePlatform) {
                    throw new RemoteError({
                        code: "not_supported",
                        message: `Remote machine platform "${detected.platform}" does not meet required "${options.requirePlatform}" prerequisite.`,
                    });
                }
            }

            if (!Array.isArray(info.features) || !info.features.includes("process")) {
                throw new RemoteError({
                    code: "not_supported",
                    message:
                        "The remote pi-env daemon does not support stdio process pipes; update the remote daemon.",
                });
            }

            const opened = piEnvOpenProcess(pinnedSlot.connection, {
                cwd: options.cwd,
                argv: [...options.argv],
                ...(options.env === undefined ? {} : { env: { ...options.env } }),
                onStdout: options.onStdout,
                ...(options.onStderr === undefined ? {} : { onStderr: options.onStderr }),
            });

            if (options.signal === undefined) {
                proc = await opened;
            } else {
                const signal = options.signal;

                try {
                    proc = await raceSignal(opened, signal);
                } catch (error) {
                    void opened
                        .then((lateProc) => {
                            lateProc.exited.catch(() => {});
                            lateProc.close();
                        })
                        .catch(() => {});

                    throw error;
                }
            }

            if (this.#slots.get(id) !== pinnedSlot) {
                proc.exited.catch(() => {});
                proc.close();

                throw new RemoteError({
                    code: "spawn_error",
                    message: `Connection for remote machine "${id}" was closed or reconfigured.`,
                    lost: true,
                });
            }
        }

        if (options.signal?.aborted || this.#isObsoleteOrDisabled(id, snapshot)) {
            proc.exited.catch(() => {});
            proc.close();
            options.signal?.throwIfAborted();
            this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });

            throw new RemoteError({
                code: "spawn_error",
                message: `Connection for remote machine "${id}" was closed or reconfigured.`,
                lost: true,
            });
        }

        let tracked = this.#activeProcesses.get(id);

        if (tracked === undefined) {
            tracked = new Set();
            this.#activeProcesses.set(id, tracked);
        }

        tracked.add(proc);
        void proc.exited
            .catch(() => {})
            .finally(() => {
                const set = this.#activeProcesses.get(id);

                set?.delete(proc);

                if (set !== undefined && set.size === 0) {
                    this.#activeProcesses.delete(id);
                }
            });

        return proc;
    }

    /**
     * Start one short-lived PTY on remote machine `id` over `@earendil-works/pi-env`'s
     * `openTerminal`, failing closed when the machine is disabled/untrusted/changed, non-POSIX, or
     * the remote daemon does not negotiate PTY support. Never injects host `commandEnv` or falls
     * back to local spawning.
     */
    async openTerminal(
        id: string,
        options: RemoteTerminalOpenOptions,
    ): Promise<RemoteTerminalHandle> {
        options.signal?.throwIfAborted();
        const { snapshot } = this.#assertConnectAllowed(id);

        let term: RemoteTerminalHandle;

        if (this.#deps.openTerminal !== undefined) {
            const opened = this.#deps.openTerminal(id, options);

            if (options.signal === undefined) {
                term = await opened;
            } else {
                try {
                    term = await raceSignal(opened, options.signal);
                } catch (error) {
                    void opened
                        .then((lateTerm) => {
                            lateTerm.exited.catch(() => {});
                            lateTerm.close();
                        })
                        .catch(() => {});

                    throw error;
                }
            }
        } else {
            const guarded = this.#guardedConnection(id);
            const info = await guarded.info(options.signal);

            options.signal?.throwIfAborted();

            const pinnedSlot = this.#slots.get(id);

            if (pinnedSlot === undefined || this.#isObsoleteOrDisabled(id, snapshot)) {
                this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });

                throw new RemoteError({
                    code: "spawn_error",
                    message: `Connection for remote machine "${id}" was closed or reconfigured.`,
                    lost: true,
                });
            }

            const detected = nodePlatform(info);

            if (
                detected.platform !== "linux" &&
                detected.platform !== "darwin" &&
                detected.platform !== "android"
            ) {
                throw new RemoteError({
                    code: "not_supported",
                    message:
                        "Human terminal is only available on supported POSIX remote machines (Linux, macOS, Android/Termux).",
                });
            }

            // `pi-env` protocol 1 ships `pty` as a core POSIX operation; older/custom daemons with
            // protocol < 1 or explicit PTY refusal fail closed with `not_supported`.
            if (typeof info.protocol !== "number" || info.protocol < 1) {
                throw new RemoteError({
                    code: "not_supported",
                    message:
                        "The remote pi-env daemon does not support PTY terminals; update the remote daemon.",
                });
            }

            const opened = piEnvOpenTerminal(pinnedSlot.connection, {
                cwd: options.cwd,
                cols: options.cols,
                rows: options.rows,
                ...(options.argv === undefined ? {} : { argv: [...options.argv] }),
                ...(options.env === undefined ? {} : { env: { ...options.env } }),
                onData: options.onData,
            });

            if (options.signal === undefined) {
                term = await opened;
            } else {
                const signal = options.signal;

                try {
                    term = await raceSignal(opened, signal);
                } catch (error) {
                    void opened
                        .then((lateTerm) => {
                            lateTerm.exited.catch(() => {});
                            lateTerm.close();
                        })
                        .catch(() => {});

                    throw error;
                }
            }

            if (this.#slots.get(id) !== pinnedSlot) {
                term.exited.catch(() => {});
                term.close();

                throw new RemoteError({
                    code: "spawn_error",
                    message: `Connection for remote machine "${id}" was closed or reconfigured.`,
                    lost: true,
                });
            }
        }

        if (options.signal?.aborted || this.#isObsoleteOrDisabled(id, snapshot)) {
            term.exited.catch(() => {});
            term.close();
            options.signal?.throwIfAborted();
            this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });

            throw new RemoteError({
                code: "spawn_error",
                message: `Connection for remote machine "${id}" was closed or reconfigured.`,
                lost: true,
            });
        }

        let tracked = this.#activeTerminals.get(id);

        if (tracked === undefined) {
            tracked = new Set();
            this.#activeTerminals.set(id, tracked);
        }

        tracked.add(term);
        void term.exited
            .catch(() => {})
            .finally(() => {
                const set = this.#activeTerminals.get(id);

                set?.delete(term);

                if (set !== undefined && set.size === 0) {
                    this.#activeTerminals.delete(id);
                }
            });

        return term;
    }

    #closeTrackedProcesses(id?: string): void {
        const closeMap = (map: Map<string, Set<{ close(): void }>>): void => {
            if (id !== undefined) {
                const tracked = map.get(id);

                if (tracked !== undefined) {
                    for (const handle of [...tracked]) {
                        try {
                            handle.close();
                        } catch {
                            // Ignore close races during teardown.
                        }
                    }

                    map.delete(id);
                }

                return;
            }

            for (const tracked of map.values()) {
                for (const handle of [...tracked]) {
                    try {
                        handle.close();
                    } catch {
                        // Ignore close races during teardown.
                    }
                }
            }

            map.clear();
        };

        closeMap(this.#activeProcesses);
        closeMap(this.#activeTerminals);
    }

    /**
     * Scan the host key for `id` strictly before authentication (rule 3).
     *
     * Refuses disabled/removed machines or hops, unaccepted jump hops, and changed jump hops.
     * An owner's explicit scan of a destination whose own key changed is still allowed so the
     * owner can inspect the new fingerprint (its changed-key latch stays until `forgetHostKey`).
     */
    async scanHostKey(
        id: string,
        signal?: AbortSignal,
    ): Promise<{ lines: string[]; fingerprints: string[] }> {
        signal?.throwIfAborted();
        const { target, snapshot } = this.#assertScanAllowed(id);

        try {
            return await raceSignal(this.#deps.scanHostKey(target, signal), signal);
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }

            if (this.#isObsoleteOrDisabled(id, snapshot)) {
                this.#assertEnabled(id);

                throw error;
            }

            return await this.#diagnoseJumpFailure(id, error, {
                forScan: true,
                snapshot,
                ...(signal === undefined ? {} : { signal }),
            });
        }
    }

    /**
     * Accept scanned host-key lines for `id` into `knownHostsFile` (R2 / rule 4).
     *
     * Refuses with 409 when `id` already has an accepted key or CA line unless every scanned key
     * is already trusted. Re-verifies inside the serialized `known_hosts` queue that `id` still
     * exists and its route snapshot has not changed. Never clears changed-key latches (only
     * `forgetHostKey` of the affected pin clears changed-key state).
     */
    async acceptHostKey(id: string, lines: readonly string[]): Promise<void> {
        const expectedSnapshot = this.#routeSnapshot(id);
        const alias = hostKeyAlias(id);
        let wrote = false;

        await this.#knownHostsQueue.enqueue(async () => {
            this.#requireEntry(id);

            if (this.#tryRouteSnapshot(id) !== expectedSnapshot) {
                throw new HttpError(409, "The machine changed since the scan; scan again.");
            }

            const target = this.target(id);

            if (existsSync(this.knownHostsFile)) {
                const text = await readFile(this.knownHostsFile, "utf8");
                const existing = parseKnownHostsForAlias(text, alias);

                if (existing.length > 0) {
                    const hasCa = existing.some((entry) => entry.kind === "ca");
                    const plainSet = new Set(
                        existing
                            .filter((entry) => entry.kind === "plain")
                            .map((entry) => `${entry.type} ${entry.key}`),
                    );
                    const incoming = parseScannedKeyLines(lines);

                    if (
                        hasCa ||
                        incoming.length === 0 ||
                        !incoming.every((entry) => plainSet.has(`${entry.type} ${entry.key}`))
                    ) {
                        throw new HttpError(
                            409,
                            "This machine already has an accepted key; forget it first.",
                        );
                    }

                    // Identical pin: no-op. Preserve changed-key latches on `id` and dependents.
                    return;
                }
            }

            await this.#deps.acceptHostKey(target, lines);
            wrote = true;
        });

        this.#knownHosts.refresh();

        if (wrote) {
            this.#clearUnknownHostKeyErrorsForHop(id);
        }
    }

    /**
     * Trust an SSH certificate authority public key for `id` by writing one
     * `@cert-authority pocket-<id> <type> <base64>` line into `knownHostsFile` atomically (0600).
     * Refuses with 409 if `id` already has a different accepted key or CA line (R2 / rule 4).
     * Re-verifies inside the serialized `known_hosts` queue that `id` still exists and has not
     * changed, and never clears changed-key latches.
     */
    async acceptCertAuthority(id: string, type: string, key: string): Promise<void> {
        const expectedSnapshot = this.#routeSnapshot(id);

        if (!SSH_KEY_TYPE_PATTERN.test(type) || !SSH_KEY_BASE64_PATTERN.test(key)) {
            throw new Error("Invalid SSH certificate authority public key.");
        }

        const alias = hostKeyAlias(id);
        const caLine = `@cert-authority ${alias} ${type} ${key}`;
        let wrote = false;

        await this.#knownHostsQueue.enqueue(async () => {
            this.#requireEntry(id);

            if (this.#tryRouteSnapshot(id) !== expectedSnapshot) {
                throw new HttpError(409, "The machine changed since the scan; scan again.");
            }

            const rawText = existsSync(this.knownHostsFile)
                ? await readFile(this.knownHostsFile, "utf8")
                : "";
            const existingForAlias = parseKnownHostsForAlias(rawText, alias);

            if (existingForAlias.length > 0) {
                const allSameCa = existingForAlias.every(
                    (entry) => entry.kind === "ca" && entry.type === type && entry.key === key,
                );

                if (allSameCa) {
                    // Identical CA pin: no-op. Preserve changed-key latches on `id` and dependents.
                    return;
                }

                throw new HttpError(
                    409,
                    "This machine already has an accepted key; forget it first.",
                );
            }

            const existing = rawText.split(/\r?\n/).filter((line) => line !== "");
            const next = [...existing, caLine];

            await writePrivateFile(this.knownHostsFile, `${next.join("\n")}\n`);
            wrote = true;
        });

        this.#knownHosts.refresh();

        if (wrote) {
            this.#clearUnknownHostKeyErrorsForHop(id);
        }
    }

    /**
     * Forget every trusted host key and `@cert-authority` entry for `id` in `knownHostsFile`,
     * clearing only `id`'s own changed-key latch (preserving any dependent destination's own
     * changed-key latch) and clearing transient unknown-key errors on its routes.
     */
    async forgetHostKey(id: string): Promise<void> {
        this.#requireEntry(id);
        const alias = hostKeyAlias(id);

        await this.#knownHostsQueue.enqueue(async () => {
            this.#trustRevision.set(id, (this.#trustRevision.get(id) ?? 0) + 1);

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
        this.#changedHostKeys.delete(id);
        this.#reportedKeyChanged.delete(id);
        this.#clearUnknownHostKeyErrorsForHop(id);
    }

    /**
     * Full end-to-end test for `id`: detect platform, deploy/verify the daemon, and confirm the
     * daemon answers `hello` (`info`), honoring `signal`, Rule 4, and mid-flight route/slot guards.
     *
     * Note: route/state checks run before each upstream `@earendil-works/pi-env` helper call and
     * after each `await`; an individual upstream helper call already in progress is not intercepted
     * inside `pi-env` itself.
     */
    async testConnection(id: string, signal?: AbortSignal): Promise<RemotePlatform> {
        signal?.throwIfAborted();
        const { target, snapshot } = this.#assertConnectAllowed(id);

        let detected: RemotePlatform;

        try {
            detected = await raceSignal(this.#deps.detectPlatform(target), signal);
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }

            if (this.#isObsoleteOrDisabled(id, snapshot)) {
                this.#assertEnabled(id);

                throw error;
            }

            const handled = this.#handleSshFailure(id, snapshot, error);

            if (handled instanceof TailscaleCheckRequiredError) {
                const changed = this.#changedHostKeyErrorForRoute(id);

                if (changed !== undefined) {
                    throw changed;
                }

                throw handled;
            }

            return await this.#diagnoseJumpFailure(id, handled, {
                snapshot,
                ...(signal === undefined ? {} : { signal }),
            });
        }

        signal?.throwIfAborted();
        this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });

        try {
            const deployedPath = await raceSignal(
                this.#deps.deployDaemon(target, detected, packagedDaemon(detected)),
                signal,
            );

            if (this.#tryRouteSnapshot(id) === snapshot) {
                this.#recordDaemonDeploy(id, deployedPath);
            }
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }

            if (this.#isObsoleteOrDisabled(id, snapshot)) {
                this.#assertEnabled(id);

                throw error;
            }

            const handled = this.#handleSshFailure(id, snapshot, error);

            if (handled instanceof TailscaleCheckRequiredError) {
                const changed = this.#changedHostKeyErrorForRoute(id);

                if (changed !== undefined) {
                    throw changed;
                }

                throw handled;
            }

            return await this.#diagnoseJumpFailure(id, handled, {
                snapshot,
                ...(signal === undefined ? {} : { signal }),
            });
        }

        signal?.throwIfAborted();
        this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });

        const slot = this.#getOrCreateSlot(id);

        slot.remote = detected;
        slot.pendingTailscaleCheck = undefined;

        let info: RemoteInfo;

        try {
            info = await slot.connection.info(signal);
        } catch (error) {
            const pendingCheck = slot.pendingTailscaleCheck;

            slot.pendingTailscaleCheck = undefined;

            if (signal?.aborted) {
                throw error;
            }

            const changed = this.#changedHostKeyErrorForRoute(id);

            if (changed !== undefined) {
                throw changed;
            }

            if (error instanceof HostKeyChangedError || error instanceof HostKeyUnknownError) {
                throw error;
            }

            if (pendingCheck !== undefined && !this.#isObsoleteOrDisabled(id, snapshot)) {
                throw new TailscaleCheckRequiredError(pendingCheck);
            }

            throw error;
        }

        slot.pendingTailscaleCheck = undefined;

        signal?.throwIfAborted();

        if (this.#slots.get(id) !== slot || this.#isObsoleteOrDisabled(id, snapshot)) {
            if (this.#slots.get(id) !== slot) {
                slot.connection.close();
            }

            this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });

            throw new Error(`Connection for remote machine "${id}" was closed or reconfigured.`);
        }

        this.#assertConnectAllowed(id, { expectedSnapshot: snapshot });
        this.#verifyHelloPlatform(id, slot, info);
        this.#markConnected(id, slot);
        this.#unknownHostKeys.delete(id);

        return detected;
    }

    /**
     * Detect the remote platform for `id`; enforces enabled state, changed-key latches, and jump
     * key trust before spawning SSH, and diagnoses failing hops.
     */
    async detectPlatform(id: string): Promise<RemotePlatform> {
        const { target, snapshot } = this.#assertConnectAllowed(id);

        try {
            const remote = await this.#deps.detectPlatform(target);

            if (this.#tryRouteSnapshot(id) === snapshot) {
                this.#unknownHostKeys.delete(id);
            }

            return remote;
        } catch (error) {
            if (this.#isObsoleteOrDisabled(id, snapshot)) {
                this.#assertEnabled(id);

                throw error;
            }

            const handled = this.#handleSshFailure(id, snapshot, error);

            if (handled instanceof TailscaleCheckRequiredError) {
                const changed = this.#changedHostKeyErrorForRoute(id);

                if (changed !== undefined) {
                    throw changed;
                }

                throw handled;
            }

            return await this.#diagnoseJumpFailure(id, handled, { snapshot });
        }
    }

    /** Close one machine's connection, or every open connection when `id` is omitted. */
    close(id?: string, reason: DisconnectReason = "closed by the app"): void {
        if (id !== undefined) {
            this.#entryRevision.set(id, (this.#entryRevision.get(id) ?? 0) + 1);
            this.#closeTrackedProcesses(id);
            const slot = this.#slots.get(id);

            if (slot !== undefined) {
                slot.pendingTailscaleCheck = undefined;

                if (slot.activeTransport !== undefined) {
                    slot.activeTransport.closeReason = reason;
                }

                slot.connection.close();
                this.#slots.delete(id);
            }

            return;
        }

        this.#globalEpoch += 1;
        this.#closeTrackedProcesses();

        for (const slot of this.#slots.values()) {
            slot.pendingTailscaleCheck = undefined;

            if (slot.activeTransport !== undefined) {
                slot.activeTransport.closeReason = reason;
            }

            slot.connection.close();
        }

        this.#slots.clear();
        this.#changedHostKeys.clear();
        this.#unknownHostKeys.clear();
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

    /** Refuse any process launch when `id` or a hop on its route was removed or turned off (R3 / rule 29). */
    #assertEnabled(id: string): void {
        if (!this.#entries.has(id)) {
            throw new Error(`Remote machine "${id}" was removed or is not configured.`);
        }

        if (this.#disabledIds.has(id)) {
            throw new Error(`Remote machine "${id}" is turned off.`);
        }

        for (const hopId of this.routeOf(id).slice(0, -1)) {
            if (!this.#entries.has(hopId)) {
                throw new Error(`Jump host "${hopId}" for remote machine "${id}" was removed.`);
            }

            if (this.#disabledIds.has(hopId)) {
                throw new Error(`Jump host "${hopId}" for remote machine "${id}" is turned off.`);
            }
        }
    }

    /**
     * Snapshot of every route-defining setting, config revision, and trust revision along
     * `routeOf(id)` (including the `user-config` alias). Any edit, hop change, removal, forget,
     * or full close changes this snapshot so in-flight operations detect obsolescence.
     */
    #routeSnapshot(id: string): string {
        const route = this.routeOf(id);
        const hops = route.map((hopId) => {
            const entry = this.#requireEntry(hopId);
            const rev = this.#entryRevision.get(hopId) ?? 0;
            const trustRev = this.#trustRevision.get(hopId) ?? 0;

            if (entry.mode === "user-config") {
                return {
                    id: hopId,
                    rev,
                    trustRev,
                    mode: "user-config" as const,
                    alias: entry.alias ?? entry.id,
                };
            }

            return {
                id: hopId,
                rev,
                trustRev,
                mode: "managed" as const,
                host: entry.host,
                port: entry.port ?? null,
                user: entry.user ?? null,
                identityFile: entry.identityFile ?? null,
                proxyJump: entry.proxyJump ?? null,
            };
        });

        return JSON.stringify({ epoch: this.#globalEpoch, hops });
    }

    #tryRouteSnapshot(id: string): string | undefined {
        if (!this.#entries.has(id)) {
            return undefined;
        }

        try {
            return this.#routeSnapshot(id);
        } catch {
            return undefined;
        }
    }

    #isObsoleteOrDisabled(id: string, expectedSnapshot: string): boolean {
        if (!this.#entries.has(id) || this.#disabledIds.has(id)) {
            return true;
        }

        try {
            for (const hopId of this.routeOf(id)) {
                if (!this.#entries.has(hopId) || this.#disabledIds.has(hopId)) {
                    return true;
                }
            }
        } catch {
            return true;
        }

        return this.#tryRouteSnapshot(id) !== expectedSnapshot;
    }

    #changedHostKeyErrorForRoute(id: string): HostKeyChangedError | undefined {
        const direct = this.#changedHostKeys.get(id);

        if (direct !== undefined) {
            return direct;
        }

        if (!this.#entries.has(id)) {
            return undefined;
        }

        for (const hopId of this.routeOf(id)) {
            const hopError = this.#changedHostKeys.get(hopId);

            if (hopError !== undefined) {
                return hopError;
            }
        }

        return undefined;
    }

    #changedHostKeyErrorForJumps(id: string): HostKeyChangedError | undefined {
        if (!this.#entries.has(id)) {
            return undefined;
        }

        for (const hopId of this.routeOf(id).slice(0, -1)) {
            const hopError = this.#changedHostKeys.get(hopId);

            if (hopError !== undefined) {
                return hopError;
            }
        }

        return undefined;
    }

    /**
     * Gate run before every non-scan upstream SSH helper call (`detectPlatform`,
     * `detectPlatformBounded`, `deployDaemon`, transport `spawn`) and after every `await`.
     *
     * Note: an individual upstream `@earendil-works/pi-env` helper call already in progress is not
     * intercepted mid-call inside `pi-env` itself; it is treated as one already-started operation.
     */
    #assertConnectAllowed(
        id: string,
        options?: { readonly expectedSnapshot?: string; readonly recordUnknown?: boolean },
    ): { readonly target: SshTarget; readonly snapshot: string } {
        this.#assertEnabled(id);

        const changed = this.#changedHostKeyErrorForRoute(id);

        if (changed !== undefined) {
            throw changed;
        }

        const target = this.target(id);

        try {
            this.#assertJumpKeysAccepted(id);
        } catch (error) {
            if (options?.recordUnknown === true && error instanceof HostKeyUnknownError) {
                this.#unknownHostKeys.set(id, error);
            }

            throw error;
        }

        const snapshot = this.#routeSnapshot(id);

        if (options?.expectedSnapshot !== undefined && snapshot !== options.expectedSnapshot) {
            throw new Error(`Remote machine "${id}" configuration changed while connecting.`);
        }

        return { target, snapshot };
    }

    #assertScanAllowed(id: string): { readonly target: SshTarget; readonly snapshot: string } {
        this.#assertEnabled(id);

        const changedJump = this.#changedHostKeyErrorForJumps(id);

        if (changedJump !== undefined) {
            throw changedJump;
        }

        const target = this.target(id);

        this.#assertJumpKeysAccepted(id);

        return { target, snapshot: this.#routeSnapshot(id) };
    }

    #recordChangedHostKey(affectedId: string, error: HostKeyChangedError): void {
        if (!this.#changedHostKeys.has(affectedId)) {
            this.#changedHostKeys.set(affectedId, error);
        }

        if (!this.#reportedKeyChanged.has(affectedId)) {
            this.#reportedKeyChanged.add(affectedId);
            this.#onKeyChangedSeen?.(affectedId, error.message);
        }

        this.close(affectedId, "closed by the app");

        for (const slotId of [...this.#slots.keys()]) {
            if (slotId === affectedId) {
                continue;
            }

            try {
                if (this.routeOf(slotId).includes(affectedId)) {
                    this.close(slotId, "closed by the app");
                }
            } catch {
                // Ignore any machine whose route cannot be computed.
            }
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

    #clearUnknownHostKeyErrorsForHop(hopId: string): void {
        this.#unknownHostKeys.delete(hopId);

        for (const machineId of this.#entries.keys()) {
            try {
                if (this.routeOf(machineId).includes(hopId)) {
                    this.#unknownHostKeys.delete(machineId);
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

    #handleSshFailure(id: string, snapshot: string, error: unknown): unknown {
        if (error instanceof HostKeyChangedError || error instanceof HostKeyUnknownError) {
            return error;
        }

        if (!(error instanceof SshError)) {
            return error;
        }

        const routeCurrent = this.#tryRouteSnapshot(id) === snapshot;

        if (hasHostKeyErrorMarker(error.stderr) || hasHostKeyErrorMarker(error.message)) {
            const scrubbedStderr = scrubTailscaleCheckUrls(error.stderr);
            const scrubbedMessage = scrubTailscaleCheckUrls(error.message);

            if (scrubbedStderr !== "" && routeCurrent) {
                this.#onLog?.(id, scrubbedStderr);
            }

            if (scrubbedStderr !== error.stderr || scrubbedMessage !== error.message) {
                return new SshError(scrubbedMessage, error.exitCode, scrubbedStderr);
            }

            return error;
        }

        const check = parseTailscaleCheckStderr(error.stderr);

        if (check !== null) {
            // Never log raw Tailscale check stderr or credential-like auth URLs.
            return new TailscaleCheckRequiredError(check);
        }

        const scrubbedStderr = scrubTailscaleCheckUrls(error.stderr);
        const scrubbedMessage = scrubTailscaleCheckUrls(error.message);

        if (scrubbedStderr !== "" && routeCurrent) {
            this.#onLog?.(id, scrubbedStderr);
        }

        if (scrubbedStderr !== error.stderr || scrubbedMessage !== error.message) {
            return new SshError(scrubbedMessage, error.exitCode, scrubbedStderr);
        }

        return error;
    }

    async #diagnoseJumpFailure(
        id: string,
        error: unknown,
        options: {
            readonly forScan?: boolean;
            readonly snapshot: string;
            readonly signal?: AbortSignal;
        },
    ): Promise<never> {
        if (this.#isObsoleteOrDisabled(id, options.snapshot)) {
            throw error;
        }

        const jumps = this.routeOf(id).slice(0, -1);
        const maybeHostKey =
            error instanceof HostKeyChangedError ||
            error instanceof HostKeyUnknownError ||
            (error instanceof Error && /No host key received/i.test(error.message));

        if (jumps.length > 0 && maybeHostKey) {
            for (const hopId of jumps) {
                options.signal?.throwIfAborted();

                if (this.#isObsoleteOrDisabled(id, options.snapshot)) {
                    this.#assertEnabled(id);

                    throw error;
                }

                // Respect existing changed-key latches on this hop (or any outer hop) before probing.
                const latchedHop = this.#changedHostKeyErrorForRoute(hopId);

                if (latchedHop !== undefined) {
                    throw latchedHop;
                }

                if (!this.#knownHosts.has(hostKeyAlias(hopId))) {
                    const hopUnknown = new HostKeyUnknownError(
                        `The host key of jump host ${hopId} is not trusted yet (while connecting to ${id})`,
                    );

                    if (options.forScan !== true) {
                        this.#unknownHostKeys.set(id, hopUnknown);
                    }

                    throw hopUnknown;
                }

                this.#assertJumpKeysAccepted(hopId);

                const hopSnapshot = this.#routeSnapshot(hopId);
                const hopTarget = this.target(hopId);

                try {
                    await raceSignal(this.#deps.detectPlatform(hopTarget), options.signal);
                } catch (hopError) {
                    if (options.signal?.aborted) {
                        throw hopError;
                    }

                    // If the hop changed, was forgotten, or was removed in flight, do not pollute newer state.
                    if (this.#tryRouteSnapshot(hopId) !== hopSnapshot) {
                        throw error;
                    }

                    const hopTrusted = this.#knownHosts.has(hostKeyAlias(hopId));

                    if (
                        hopTrusted &&
                        (hopError instanceof HostKeyChangedError ||
                            hopError instanceof HostKeyUnknownError)
                    ) {
                        const changedHop = new HostKeyChangedError(
                            `The host key of jump host ${hopId} changed (while connecting to ${id}); forget the old key to continue`,
                        );

                        this.#recordChangedHostKey(hopId, changedHop);

                        throw changedHop;
                    }

                    if (hopError instanceof HostKeyUnknownError) {
                        const hopUnknown = new HostKeyUnknownError(
                            `The host key of jump host ${hopId} is not trusted yet (while connecting to ${id})`,
                        );

                        if (
                            options.forScan !== true &&
                            this.#tryRouteSnapshot(id) === options.snapshot
                        ) {
                            this.#unknownHostKeys.set(id, hopUnknown);
                        }

                        throw hopUnknown;
                    }
                }
            }
        }

        if (options.forScan !== true && this.#tryRouteSnapshot(id) === options.snapshot) {
            const idTrusted = this.#knownHosts.has(hostKeyAlias(id));

            if (error instanceof HostKeyChangedError) {
                if (idTrusted) {
                    this.#recordChangedHostKey(id, error);
                }

                throw error;
            }

            // R2 / rule 4: if `id` already has a trusted key or CA line in our known_hosts and ssh
            // still failed with HostKeyUnknownError (for example, a different host-key type was
            // offered), classify and latch it as HostKeyChangedError so no new process starts.
            if (error instanceof HostKeyUnknownError) {
                if (idTrusted) {
                    const changed = new HostKeyChangedError(
                        `The host key of remote machine "${id}" changed (a different key type was offered); forget the old key to continue`,
                    );

                    this.#recordChangedHostKey(id, changed);

                    throw changed;
                }

                this.#unknownHostKeys.set(id, error);

                throw error;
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
                    const assertSlotActive = (): void => {
                        if (this.#slots.get(id) !== slot) {
                            throw new Error(
                                `Connection for remote machine "${id}" was closed or reconfigured.`,
                            );
                        }
                    };

                    // R3 / rule 29 + rule 4: verify route is allowed and slot is still current before starting SSH.
                    this.#assertEnabled(id);
                    assertSlotActive();

                    const { target, snapshot } = this.#assertConnectAllowed(id, {
                        recordUnknown: true,
                    });

                    let file: string;

                    try {
                        if (slot.remote === undefined) {
                            const entry = this.#requireEntry(id);

                            if (entry.platform !== undefined) {
                                slot.remote = toRemotePlatform(entry.platform);
                            } else {
                                const detected = await detectPlatformBoundedWith(
                                    this.#deps.detectPlatform,
                                    target,
                                    DETECT_START_TIMEOUT_MS,
                                );

                                // Re-check slot and route after preceding await before mutating slot or deploying.
                                this.#assertEnabled(id);
                                assertSlotActive();
                                this.#assertConnectAllowed(id, {
                                    expectedSnapshot: snapshot,
                                    recordUnknown: true,
                                });

                                for (const warning of detected.warnings) {
                                    this.#onLog?.(id, `${warning}\n`);
                                }

                                slot.remote = detected;
                            }
                        }

                        // Re-check slot and route immediately before deployDaemon.
                        this.#assertEnabled(id);
                        assertSlotActive();
                        this.#assertConnectAllowed(id, {
                            expectedSnapshot: snapshot,
                            recordUnknown: true,
                        });

                        file = await this.#deps.deployDaemon(
                            target,
                            slot.remote,
                            packagedDaemon(slot.remote),
                        );

                        // Re-check slot and route after deployDaemon before recording state or spawning transport.
                        this.#assertEnabled(id);
                        assertSlotActive();
                        this.#assertConnectAllowed(id, {
                            expectedSnapshot: snapshot,
                            recordUnknown: true,
                        });

                        this.#recordDaemonDeploy(id, file);
                        this.#unknownHostKeys.delete(id);
                    } catch (error) {
                        if (
                            this.#slots.get(id) !== slot ||
                            this.#isObsoleteOrDisabled(id, snapshot)
                        ) {
                            throw error;
                        }

                        const handled = this.#handleSshFailure(id, snapshot, error);

                        if (handled instanceof TailscaleCheckRequiredError) {
                            const changed = this.#changedHostKeyErrorForRoute(id);

                            if (changed !== undefined) {
                                throw changed;
                            }

                            throw handled;
                        }

                        return await this.#diagnoseJumpFailure(id, handled, { snapshot });
                    }

                    // Final guard immediately before spawning the transport subprocess.
                    this.#assertEnabled(id);
                    assertSlotActive();
                    this.#assertConnectAllowed(id, {
                        expectedSnapshot: snapshot,
                        recordUnknown: true,
                    });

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

                    if (this.#deps.createTransport !== undefined) {
                        const custom = this.#deps.createTransport({
                            program,
                            args,
                            token,
                            events,
                        });

                        return {
                            write: (data: Uint8Array) => {
                                custom.write(data);
                            },
                            close: () => {
                                const wasReady = lifecycle.ready;

                                lifecycle.ended = true;
                                custom.close();

                                if (wasReady) {
                                    this.#emitDisconnect(
                                        id,
                                        lifecycle,
                                        lifecycle.closeReason ?? "lost",
                                    );
                                }
                            },
                        };
                    }

                    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
                    let preReadyStderr = "";
                    let preReadyStderrBytes = 0;
                    let preReadyFlushed = false;
                    let postReadyLineCarry = "";

                    const flushPreReadyStderr = (): void => {
                        if (preReadyFlushed) {
                            return;
                        }

                        preReadyFlushed = true;

                        if (preReadyStderr !== "") {
                            events.log(scrubTailscaleCheckUrls(preReadyStderr));
                            preReadyStderr = "";
                        }
                    };

                    const flushPostReadyCarry = (): void => {
                        if (postReadyLineCarry !== "") {
                            events.log(scrubTailscaleCheckUrls(postReadyLineCarry));
                            postReadyLineCarry = "";
                        }
                    };

                    const frameGuard = new FrameJsonGuard({
                        token,
                        onData: (chunk) => {
                            flushPreReadyStderr();
                            events.data(chunk);
                        },
                        onRefuse: (reason) => {
                            if (lifecycle.ended) {
                                return;
                            }

                            const wasReady = lifecycle.ready;

                            lifecycle.ended = true;
                            flushPreReadyStderr();
                            flushPostReadyCarry();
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
                        flushPreReadyStderr();
                        flushPostReadyCarry();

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
                    child.stderr.setEncoding("utf8").on("data", (text: string) => {
                        if (!lifecycle.ready && !preReadyFlushed) {
                            if (preReadyStderrBytes < MAX_TAILSCALE_STDERR_SCAN_BYTES) {
                                const chunkBytes = Buffer.byteLength(text, "utf8");

                                if (
                                    preReadyStderrBytes + chunkBytes <=
                                    MAX_TAILSCALE_STDERR_SCAN_BYTES
                                ) {
                                    preReadyStderr += text;
                                    preReadyStderrBytes += chunkBytes;
                                } else {
                                    const remaining =
                                        MAX_TAILSCALE_STDERR_SCAN_BYTES - preReadyStderrBytes;

                                    preReadyStderr += Buffer.from(text, "utf8")
                                        .subarray(0, remaining)
                                        .toString("utf8");
                                    preReadyStderrBytes = MAX_TAILSCALE_STDERR_SCAN_BYTES;
                                }
                            }

                            return;
                        }

                        const combined = `${postReadyLineCarry}${text}`;
                        const lastNewline = combined.lastIndexOf("\n");

                        if (lastNewline >= 0) {
                            const complete = combined.slice(0, lastNewline + 1);

                            postReadyLineCarry = combined.slice(lastNewline + 1);
                            events.log(scrubTailscaleCheckUrls(complete));
                        } else if (combined.length >= 4_096) {
                            postReadyLineCarry = "";
                            events.log(scrubTailscaleCheckUrls(combined));
                        } else {
                            postReadyLineCarry = combined;
                        }
                    });
                    child.on("exit", () => {
                        if (lifecycle.ready && !lifecycle.ended) {
                            lifecycle.ended = true;
                            flushPostReadyCarry();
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
                            flushPostReadyCarry();
                            events.end("pi-env connection lost");
                            this.#emitDisconnect(id, lifecycle, "lost");
                        } else {
                            if (hasHostKeyErrorMarker(preReadyStderr)) {
                                const changed = /REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(
                                    preReadyStderr,
                                );

                                flushPreReadyStderr();

                                if (changed && this.#knownHosts.has(hostKeyAlias(id))) {
                                    const changedError = new HostKeyChangedError(
                                        `The host key of ${target.host} changed; remove the old key to continue`,
                                    );

                                    this.#recordChangedHostKey(id, changedError);
                                    events.end(changedError.message);

                                    return;
                                }

                                events.end(`pi-env exited with code ${code} before it was ready`);

                                return;
                            }

                            const check = parseTailscaleCheckStderr(preReadyStderr);

                            if (check !== null) {
                                preReadyFlushed = true;
                                preReadyStderr = "";
                                slot.pendingTailscaleCheck = check;
                                events.end(TAILSCALE_CHECK_SAFE_MESSAGE);

                                return;
                            }

                            flushPreReadyStderr();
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
                ...(this.#onLog === undefined
                    ? {}
                    : { onLog: (text) => this.#onLog?.(id, scrubTailscaleCheckUrls(text)) }),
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
            this.#assertEnabled(id);

            const changed = this.#changedHostKeyErrorForRoute(id);

            if (changed !== undefined) {
                throw new RemoteError({ code: "spawn_error", message: changed.message });
            }

            const snapshot = this.#routeSnapshot(id);
            const slot = this.#getOrCreateSlot(id);
            let info: RemoteInfo;

            try {
                info = await slot.connection.info(signal);
            } catch (error) {
                // Latching a changed pin also closes the slot. Its generic close error can arrive first.
                const pinError = this.#changedHostKeyErrorForRoute(id);

                if (pinError !== undefined) {
                    throw new RemoteError({ code: "spawn_error", message: pinError.message });
                }

                throw error;
            }

            if (this.#slots.get(id) !== slot || this.#isObsoleteOrDisabled(id, snapshot)) {
                if (this.#slots.get(id) !== slot) {
                    slot.connection.close();
                }

                this.#assertEnabled(id);

                throw new RemoteError({
                    code: "spawn_error",
                    message: `Connection for remote machine "${id}" was closed or reconfigured.`,
                    lost: true,
                });
            }

            const changedAfter = this.#changedHostKeyErrorForRoute(id);

            if (changedAfter !== undefined) {
                this.close(id, "closed by the app");

                throw new RemoteError({ code: "spawn_error", message: changedAfter.message });
            }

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
                this.#assertEnabled(id);

                const changed = this.#changedHostKeyErrorForRoute(id);

                if (changed !== undefined) {
                    throw new RemoteError({ code: "spawn_error", message: changed.message });
                }

                if (options?.session !== undefined) {
                    const slot = this.#slots.get(id);

                    if (slot === undefined) {
                        throw new RemoteError({
                            code: "spawn_error",
                            message: `Connection for remote machine "${id}" is closed.`,
                            lost: true,
                        });
                    }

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
