/** Remote machines: run isolated sessions on other machines over SSH, and list your other Pi Pockets in the Machines sheet. Experimental, off by default. */
import { lstatSync } from "node:fs";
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
import { HttpError } from "../errors.ts";
import type { ExtensionWeb, PocketHost, WorkspaceProvider } from "../host.ts";
import { displayPath, formatAddress, parseAddress } from "./remote-machines/address.ts";
import {
    hasAcceptedKey,
    HostKeyChangedError,
    hostKeyAlias,
    MachineConnections,
    type MachineEntry,
} from "./remote-machines/connections.ts";
import { POCKET_ID, PocketList, PocketListError } from "./remote-machines/pockets.ts";
import {
    jumpPathRefusalReason,
    MachineRegistry,
    type StoredMachine,
} from "./remote-machines/registry.ts";
import { jumpAllowed, routeOf } from "./remote-machines/ssh-config.ts";

export const pocketApi = 2;

/** Optional test-only seam passed directly when calling the factory from tests. */
export interface RemoteMachinesOptions {
    readonly ssh?: string;
    readonly userConfigFile?: string;
}

/** Runtime handle for the SSH remote-machine registry, connections, and workspace provider. */
export interface RemoteMachinesRuntime {
    readonly registry: MachineRegistry;
    readonly knownHostsFile: string;
    connections(): MachineConnections | undefined;
    readonly provider: WorkspaceProvider;
    sync(): void;
    close(): void;
}

function makeAbortError(): Error {
    const error = new Error("Aborted");

    error.name = "AbortError";

    return error;
}

/**
 * Fail-closed `ExecutionEnv` returned when a machine is missing, disabled, lacks an accepted host
 * key, or is blocked by a changed host key. Starts no subprocesses.
 */
class UnavailableExecutionEnv implements ExecutionEnv {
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
    host: Pick<PocketHost, "dataDir">,
    options?: RemoteMachinesOptions,
): RemoteMachinesRuntime {
    const folder = join(host.dataDir, "x.pocket-remote");
    const configFile = join(folder, "ssh_config");
    const userModeConfigFile = join(folder, "ssh_config.user");
    const knownHostsFile = join(folder, "known_hosts");
    const registry = new MachineRegistry({ folder, configFile, userModeConfigFile });

    let connections: MachineConnections | undefined;
    let machinesById = new Map<string, StoredMachine>();
    let managedList: StoredMachine[] = [];
    let lastFileStamp: string | undefined;
    let closed = false;

    const readFileStamp = (): string => {
        try {
            const stat = lstatSync(registry.file);

            return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
        } catch {
            return "missing";
        }
    };

    const sync = (): void => {
        if (closed) {
            return;
        }

        lastFileStamp = readFileStamp();
        const { machines } = registry.readSync();

        machinesById = new Map(machines.map((machine) => [machine.id, machine]));
        managedList = machines.filter((machine) => machine.mode === "managed");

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
                configFile,
                userModeConfigFile,
                knownHostsFile,
                ...(options?.userConfigFile === undefined
                    ? {}
                    : { userConfigFile: options.userConfigFile }),
                ...(options?.ssh === undefined ? {} : { ssh: options.ssh }),
            });
        } else {
            connections.reconfigure(entries, disabledIds);
        }
    };

    const syncIfChanged = (): void => {
        if (closed) {
            return;
        }

        if (readFileStamp() !== lastFileStamp) {
            sync();
        }
    };

    const routeForMachine = (machine: StoredMachine): string[] => {
        if (machine.mode === "user-config") {
            return [machine.id];
        }

        return routeOf(managedList, machine.id);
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
            if (!hasAcceptedKey(knownHostsFile, hostKeyAlias(hopId))) {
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
                message: hostKeyError.message,
            };
        }

        return undefined;
    };

    const unsubscribeRegistry = registry.onChange(() => {
        sync();
    });

    // Initial read only: creates nothing on disk when no machines exist (rule 32).
    sync();

    const close = (): void => {
        closed = true;
        unsubscribeRegistry();
        connections?.close();
    };

    const provider: WorkspaceProvider = {
        isolated: true,

        async resolveCwd(cwd: string, signal?: AbortSignal): Promise<string> {
            signal?.throwIfAborted();
            const { id, path } = parseAddress(cwd);

            syncIfChanged();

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

            const env = activeConnections.env(id, path);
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
                    throw new HttpError(409, hostKeyErr.message);
                }

                throw new HttpError(
                    400,
                    `Could not resolve remote folder "${path}" on "${id}": ${canonicalResult.error.message}`,
                );
            }

            const realPath = canonicalResult.value;
            const formatted = formatAddress(id, realPath);
            const infoResult = await awaitWithContext(env.fileInfo(realPath, ctx), ctx);

            signal?.throwIfAborted();

            if (!infoResult.ok) {
                if (infoResult.error.code === "aborted") {
                    throw makeAbortError();
                }

                throw new HttpError(
                    400,
                    `Could not inspect remote folder "${realPath}" on "${id}": ${infoResult.error.message}`,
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
                    error instanceof Error ? error.message : String(error),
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

            try {
                return activeConnections.env(parsed.id, parsed.path);
            } catch (error) {
                return new UnavailableExecutionEnv(
                    parsed.id,
                    parsed.path,
                    error instanceof Error ? error.message : String(error),
                );
            }
        },

        unavailable(cwd: string): string | undefined {
            let parsed: { id: string; path: string };

            try {
                parsed = parseAddress(cwd);
            } catch (error) {
                return error instanceof Error ? error.message : String(error);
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

        shutdown(): void {
            close();
        },
    };

    return {
        registry,
        knownHostsFile,
        connections: () => {
            syncIfChanged();

            return connections;
        },
        provider,
        sync,
        close,
    };
}

export default function createRemoteMachines(
    host: PocketHost,
    web?: ExtensionWeb,
    options?: RemoteMachinesOptions,
) {
    if (web === undefined) {
        return;
    }

    const pockets = new PocketList(join(host.dataDir, "x.pocket-remote"));

    if (
        typeof host.registerWorkspaceProvider !== "function" ||
        typeof host.closing !== "function"
    ) {
        host.notice(
            "warning",
            "Remote machines (SSH) needs a newer Pi Pocket server; restart the server to enable ssh:// workspaces.",
        );
    } else {
        const runtime = createRemoteMachinesRuntime(host, options);
        const unregisterProvider = host.registerWorkspaceProvider("ssh", runtime.provider);

        web.onDispose(() => {
            unregisterProvider();

            if (!host.closing()) {
                runtime.close();
            }
        });
    }

    web.client("remote-machines", { access: "owner" });

    web.route(
        "GET",
        "pockets",
        async () => ({
            pockets: await pockets.list(),
        }),
        { access: "owner" },
    );

    web.route(
        "POST",
        "pockets",
        async (request) => {
            try {
                const created = await pockets.add({
                    name: request.body.name,
                    url: request.body.url,
                });

                web.send("changed");

                return created;
            } catch (error) {
                if (error instanceof PocketListError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }
        },
        { access: "owner" },
    );

    web.route(
        "DELETE",
        "pockets/:id",
        async (request) => {
            const id = request.params.id ?? "";

            if (!POCKET_ID.test(id)) {
                throw web.error(400, "Invalid Pi Pocket id.");
            }

            try {
                await pockets.remove(id);
            } catch (error) {
                if (error instanceof PocketListError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }

            web.send("changed");

            return { ok: true };
        },
        { access: "owner" },
    );
}
