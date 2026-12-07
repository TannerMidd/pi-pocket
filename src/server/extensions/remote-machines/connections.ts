/**
 * SSH connections to remote machines over `@earendil-works/pi-env`.
 *
 * This is the only module under `src/` that imports `@earendil-works/pi-env`; callers use
 * `ExecutionEnv`, `MachineConnections`, and the re-exported error classes.
 */
import { randomBytes } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
    acceptHostKey,
    Connection,
    deployDaemon,
    detectPlatform,
    forgetHostKey,
    HostKeyChangedError,
    HostKeyUnknownError,
    isConnectionLost,
    packagedDaemon,
    RemoteError,
    RemoteExecutionEnv,
    type RemotePlatform,
    scanHostKey,
    sshArguments,
    SshError,
    type SshTarget,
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

/** A managed machine entry stored in `MachineConnections`. */
export interface ManagedMachineEntry extends ManagedMachine {
    readonly mode?: "managed";
}

/** An opt-in "My SSH config" machine entry stored in `MachineConnections`. */
export interface UserConfigMachineEntry {
    readonly mode: "user-config";
    readonly id: string;
    /** Host alias in the included user SSH config; defaults to `id`. */
    readonly alias?: string;
}

export type MachineEntry = ManagedMachineEntry | UserConfigMachineEntry;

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
}

function writeAtomicPrivateFile(filePath: string, content: string): void {
    const dir = dirname(filePath);

    mkdirSync(dir, { recursive: true, mode: 0o700 });

    if (process.platform !== "win32") {
        chmodSync(dir, 0o700);
    }

    const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;

    writeFileSync(tmpPath, content, { mode: 0o600, flag: "wx" });

    try {
        renameSync(tmpPath, filePath);
    } catch (error) {
        rmSync(tmpPath, { force: true });

        throw error;
    }
}

function hasAcceptedKey(knownHostsFile: string, alias: string): boolean {
    if (!existsSync(knownHostsFile)) {
        return false;
    }

    const lines = readFileSync(knownHostsFile, "utf8").split(/\r?\n/);

    for (const raw of lines) {
        const line = raw.trim();

        if (line === "" || line.startsWith("#")) {
            continue;
        }

        const parts = line.split(/\s+/);

        if (parts[0] === alias && parts.length >= 3) {
            return true;
        }
    }

    return false;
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

interface ConnectionSlot {
    connection: Connection;
    remote?: RemotePlatform;
    lastHostKeyError?: HostKeyUnknownError | HostKeyChangedError;
}

/**
 * Manages the configured set of remote machines: writes the generated `-F` config files
 * atomically (0600 in a 0700 folder), enforces rule 7 path restrictions and jump host-key
 * preconditions, diagnoses per-hop host-key errors, and owns one lazy `Connection` per machine.
 */
export class MachineConnections {
    readonly configFile: string;
    readonly userModeConfigFile: string;
    readonly knownHostsFile: string;
    readonly #entries = new Map<string, MachineEntry>();
    readonly #managed: ManagedMachine[] = [];
    readonly #slots = new Map<string, ConnectionSlot>();
    readonly #ssh?: string;
    readonly #onLog?: (machineId: string, text: string) => void;

    constructor(options: MachineConnectionsOptions) {
        this.configFile = options.configFile;
        this.userModeConfigFile = options.userModeConfigFile ?? `${options.configFile}.user`;
        this.knownHostsFile = options.knownHostsFile;
        this.#ssh = options.ssh;
        this.#onLog = options.onLog;

        let hasUserConfigMachine = false;

        for (const entry of options.machines) {
            if (!MACHINE_ID.test(entry.id)) {
                throw new Error(`Invalid id: ${JSON.stringify(entry.id)}`);
            }

            if (this.#entries.has(entry.id)) {
                throw new Error(`Duplicate machine id: ${JSON.stringify(entry.id)}`);
            }

            if (entry.mode === "user-config") {
                if (entry.alias !== undefined) {
                    validateAlias(entry.alias);
                }

                hasUserConfigMachine = true;
                this.#entries.set(entry.id, entry);
            } else {
                const validated = validateMachine(entry);

                this.#managed.push(validated);
                this.#entries.set(entry.id, validated);
            }
        }

        writeAtomicPrivateFile(
            this.configFile,
            renderManagedConfig(this.#managed, { knownHostsFile: this.knownHostsFile }),
        );

        if (hasUserConfigMachine && jumpAllowed(this.userModeConfigFile)) {
            writeAtomicPrivateFile(
                this.userModeConfigFile,
                renderUserConfig({ userConfigFile: options.userConfigFile ?? "~/.ssh/config" }),
            );
        }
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

    /** The last typed host-key error seen when starting the lazy connection for `id`. */
    lastHostKeyError(id: string): HostKeyUnknownError | HostKeyChangedError | undefined {
        return this.#slots.get(id)?.lastHostKeyError;
    }

    /** Return a lazy `ExecutionEnv` for `id` rooted at `remotePath`; refuses unsafe jump paths immediately. */
    env(id: string, remotePath: string): ExecutionEnv {
        this.target(id);
        const slot = this.#getOrCreateSlot(id);

        return new RemoteExecutionEnv({
            connection: slot.connection,
            id: `pocket-remote:${id}`,
            cwd: remotePath,
        });
    }

    /** Scan the host key for `id`; refuses if any jump hop lacks an accepted key, and diagnoses failing hops. */
    async scanHostKey(id: string): Promise<{ lines: string[]; fingerprints: string[] }> {
        const target = this.target(id);

        this.#assertJumpKeysAccepted(id);

        try {
            return await scanHostKey(target);
        } catch (error) {
            return await this.#diagnoseJumpFailure(id, error);
        }
    }

    /** Accept scanned host-key lines for `id` into `knownHostsFile`. */
    async acceptHostKey(id: string, lines: readonly string[]): Promise<void> {
        const target = this.target(id);

        await acceptHostKey(target, lines);
    }

    /** Forget every trusted host key for `id` in `knownHostsFile`. */
    async forgetHostKey(id: string): Promise<void> {
        const target = this.target(id);

        await forgetHostKey(target);
    }

    /** Detect the remote platform for `id`; checks jump keys first and diagnoses failing hops. */
    async detectPlatform(id: string): Promise<RemotePlatform> {
        const target = this.target(id);

        this.#assertJumpKeysAccepted(id);

        try {
            return await detectPlatform(target);
        } catch (error) {
            return await this.#diagnoseJumpFailure(id, error);
        }
    }

    /** Close one machine's connection, or every open connection when `id` is omitted. */
    close(id?: string): void {
        if (id !== undefined) {
            const slot = this.#slots.get(id);

            if (slot !== undefined) {
                slot.connection.close();
                this.#slots.delete(id);
            }

            return;
        }

        for (const slot of this.#slots.values()) {
            slot.connection.close();
        }

        this.#slots.clear();
    }

    #requireEntry(id: string): MachineEntry {
        const entry = this.#entries.get(id);

        if (entry === undefined) {
            throw new Error(`Unknown machine id: ${JSON.stringify(id)}`);
        }

        return entry;
    }

    #assertJumpKeysAccepted(id: string): void {
        const jumps = this.routeOf(id).slice(0, -1);

        for (const hopId of jumps) {
            if (!hasAcceptedKey(this.knownHostsFile, hostKeyAlias(hopId))) {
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
                command: async () => {
                    const target = this.target(id);

                    try {
                        this.#assertJumpKeysAccepted(id);
                    } catch (error) {
                        if (
                            error instanceof HostKeyUnknownError ||
                            error instanceof HostKeyChangedError
                        ) {
                            slot.lastHostKeyError = error;
                        }

                        throw error;
                    }

                    try {
                        if (slot.remote === undefined) {
                            const detected = await detectPlatform(target);

                            for (const warning of detected.warnings) {
                                this.#onLog?.(id, `${warning}\n`);
                            }

                            slot.remote = detected;
                        }

                        const file = await deployDaemon(
                            target,
                            slot.remote,
                            packagedDaemon(slot.remote),
                        );

                        slot.lastHostKeyError = undefined;

                        return [
                            target.ssh ?? "ssh",
                            ...sshArguments(target),
                            launchDaemonCommand(slot.remote, file),
                        ];
                    } catch (error) {
                        try {
                            return await this.#diagnoseJumpFailure(id, error);
                        } catch (diagnosed) {
                            if (
                                diagnosed instanceof HostKeyUnknownError ||
                                diagnosed instanceof HostKeyChangedError
                            ) {
                                slot.lastHostKeyError = diagnosed;
                            }

                            throw diagnosed;
                        }
                    }
                },
                ...(this.#onLog === undefined ? {} : { onLog: (text) => this.#onLog?.(id, text) }),
            }),
        };

        this.#slots.set(id, slot);

        return slot;
    }
}
