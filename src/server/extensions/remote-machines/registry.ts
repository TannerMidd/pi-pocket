/**
 * Persistent registry of SSH remote machines stored in `<dataDir>/x.pocket-remote/machines.json`.
 *
 * Enforces security rules 7, 10, 19, and 21: validates every field on write and again on read
 * (omitting invalid stored entries and recording them in `problems`), never touches the network,
 * never reads an identity file, and stores files 0600 inside a 0700 folder via atomic rename.
 */
import { join } from "node:path";
import { HttpError } from "../../errors.ts";
import { MAX_REMOTE_PATH_LENGTH } from "./address.ts";
import { jumpAllowed, MACHINE_ID, routeOf, validateAlias, validateMachine } from "./ssh-config.ts";
import { checkDisplayName, readPrivateJsonSync, SerialQueue, writePrivateFile } from "./store.ts";

/** Maximum number of stored remote machines. */
export const MAX_MACHINES = 50;

/** Maximum number of owner-configured machine-local MCP servers per remote machine. */
export const MAX_MCP_SERVERS_PER_MACHINE = 16;

/** Maximum number of owner-allowlisted detached named jobs per remote machine. */
export const MAX_DETACHED_JOBS_PER_MACHINE = 8;

/** Pattern every remote MCP server identifier must match within a machine. */
export const MCP_SERVER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Pattern every allowlisted detached job identifier must match within a machine. */
export const DETACHED_JOB_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Strict allow-list pattern for an existing Linux systemd user service unit name:
 * non-template `.service` only (no `@`, no `/`, no `\`, no `..`, no flags, no globs, no spaces).
 */
export const DETACHED_JOB_UNIT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.service$/;

/** Maximum length of a remote MCP executable path or program name. */
export const MAX_MCP_COMMAND_CHARS = 512;

/** Maximum number of explicit argv arguments per remote MCP server. */
export const MAX_MCP_ARGS = 32;

/** Maximum length of a single argv argument for a remote MCP server. */
export const MAX_MCP_ARG_CHARS = 1_024;

/** Maximum combined character length of command + args for a remote MCP server. */
export const MAX_MCP_TOTAL_ARGV_CHARS = 8_192;

/** Clear owner warning presented wherever remote MCP servers are listed or configured. */
export const REMOTE_MCP_OWNER_WARNING =
    "Each configured remote MCP server runs as code under your remote SSH account when Pi calls it. Only add executables and arguments you trust on that machine.";

/** Control characters and Unicode line/paragraph separators refused in stored platform strings. */
const CONTROL_CHARS = /[\p{Cc}\u2028\u2029]/u;

/** Control characters, bidi controls, and Unicode line/paragraph separators refused in MCP argv. */
const UNSAFE_MCP_CHARS = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

/** Strict allow-list of keys accepted for a machine-local remote MCP server entry. */
const ALLOWED_MCP_SERVER_KEYS: ReadonlySet<string> = new Set([
    "id",
    "name",
    "command",
    "args",
    "enabled",
]);

/** Strict allow-list of keys accepted for an owner-allowlisted detached named job entry. */
const ALLOWED_DETACHED_JOB_KEYS: ReadonlySet<string> = new Set(["id", "name", "manager", "unit"]);

/** Supported remote user-level job manager kinds. */
export type DetachedJobManagerKind = "systemd-user";

/** Stored owner-allowlisted detached named job entry. */
export interface StoredDetachedJob {
    readonly id: string;
    readonly name: string;
    readonly manager: DetachedJobManagerKind;
    readonly unit: string;
}

export interface AddDetachedJobInput {
    readonly id: unknown;
    readonly name?: unknown;
    readonly manager?: unknown;
    readonly unit: unknown;
}

/** Stored owner-curated machine-local MCP stdio server entry. */
export interface StoredMcpServer {
    readonly id: string;
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly enabled: boolean;
}

export interface AddMcpServerInput {
    readonly id: unknown;
    readonly name?: unknown;
    readonly command: unknown;
    readonly args?: unknown;
    readonly enabled?: unknown;
}

export interface UpdateMcpServerPatch {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly command?: unknown;
    readonly args?: unknown;
    readonly enabled?: unknown;
}

export type MachineMode = "managed" | "user-config";

/** Node-style OS platform names stored for `WorkspaceProvider.describe` (`win32`, not `windows`). */
export type StoredPlatformName = "linux" | "darwin" | "win32" | "android";

export interface StoredMachinePlatform {
    readonly platform: StoredPlatformName;
    readonly arch: "x64" | "arm64";
    readonly home: string;
    readonly shell?: "cmd" | "powershell";
}

/** Platform input accepted by `setPlatform` (`windows` is normalized to Node's `win32`). */
export interface SetPlatformInput {
    readonly platform: StoredPlatformName | "windows";
    readonly arch: "x64" | "arm64";
    readonly home: string;
    readonly shell?: "cmd" | "powershell";
}

/** Stored machine entry in `x.pocket-remote/machines.json`. */
export interface StoredMachine {
    readonly id: string;
    readonly name: string;
    readonly mode: MachineMode;
    readonly host: string;
    readonly user?: string;
    readonly port?: number;
    readonly identityFile?: string;
    readonly proxyJump?: string;
    readonly enabled: boolean;
    readonly addedAt: number;
    readonly platform?: StoredMachinePlatform;
    readonly testedAt?: number;
    readonly mcpServers?: readonly StoredMcpServer[];
    readonly detachedJobs?: readonly StoredDetachedJob[];
}

export interface AddMachineInput {
    readonly id: unknown;
    readonly name: unknown;
    readonly mode?: unknown;
    readonly host: unknown;
    readonly user?: unknown;
    readonly port?: unknown;
    readonly identityFile?: unknown;
    readonly proxyJump?: unknown;
    readonly enabled?: unknown;
}

export interface UpdateMachinePatch {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly mode?: unknown;
    readonly host?: unknown;
    readonly user?: unknown;
    readonly port?: unknown;
    readonly identityFile?: unknown;
    readonly proxyJump?: unknown;
    readonly enabled?: unknown;
}

export interface MachineRegistryOptions {
    readonly folder: string;
    readonly configFile?: string;
    readonly userModeConfigFile?: string;
    readonly now?: () => number;
}

export interface RegistrySnapshot {
    readonly machines: StoredMachine[];
    readonly problems: string[];
    readonly damaged: boolean;
}

interface StoredFile {
    readonly version: 1;
    readonly machines: StoredMachine[];
}

/** Typed failure for machine registry operations, carrying the HTTP status for routes. */
export class MachineRegistryError extends HttpError {
    override readonly status: 400 | 404 | 409;

    constructor(status: 400 | 404 | 409, message: string) {
        super(status, message);
        this.name = "MachineRegistryError";
        this.status = status;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asMode(value: unknown): MachineMode {
    if (value === undefined) {
        return "managed";
    }

    if (value === "managed" || value === "user-config") {
        return value;
    }

    throw new MachineRegistryError(400, 'Mode must be "managed" or "user-config".');
}

function asName(value: unknown): string {
    try {
        return checkDisplayName(value);
    } catch (error) {
        throw new MachineRegistryError(400, error instanceof Error ? error.message : String(error));
    }
}

function asOptionalString(value: unknown, field: string): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "string") {
        throw new MachineRegistryError(400, `${field} must be text.`);
    }

    return value;
}

function asOptionalPort(value: unknown): number | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
        throw new MachineRegistryError(400, "Port must be an integer between 1 and 65535.");
    }

    return value;
}

function normalizePlatform(value: unknown, allowWindowsAlias: boolean): StoredMachinePlatform {
    if (!isRecord(value)) {
        throw new MachineRegistryError(400, "Platform must be an object.");
    }

    let platform: StoredPlatformName;

    if (
        value.platform === "linux" ||
        value.platform === "darwin" ||
        value.platform === "win32" ||
        value.platform === "android"
    ) {
        platform = value.platform;
    } else if (allowWindowsAlias && value.platform === "windows") {
        platform = "win32";
    } else {
        throw new MachineRegistryError(
            400,
            'Platform must be "linux", "darwin", "win32", or "android".',
        );
    }

    if (value.arch !== "x64" && value.arch !== "arm64") {
        throw new MachineRegistryError(400, 'Architecture must be "x64" or "arm64".');
    }

    if (
        typeof value.home !== "string" ||
        value.home.length === 0 ||
        value.home.length > MAX_REMOTE_PATH_LENGTH ||
        CONTROL_CHARS.test(value.home)
    ) {
        throw new MachineRegistryError(
            400,
            "Platform home folder must be a single-line path without control characters.",
        );
    }

    let shell: "cmd" | "powershell" | undefined;

    if (value.shell !== undefined) {
        if (value.shell !== "cmd" && value.shell !== "powershell") {
            throw new MachineRegistryError(400, 'Platform shell must be "cmd" or "powershell".');
        }

        shell = value.shell;
    }

    return {
        platform,
        arch: value.arch,
        home: value.home,
        ...(shell === undefined ? {} : { shell }),
    };
}

function assertAllowedMcpKeys(record: Record<string, unknown>): void {
    for (const key of Object.keys(record)) {
        if (!ALLOWED_MCP_SERVER_KEYS.has(key)) {
            throw new MachineRegistryError(
                400,
                `Unsupported remote MCP server field "${key}". Only id, name, command, args, and enabled are allowed.`,
            );
        }
    }
}

function validateMcpCommand(value: unknown): string {
    if (typeof value !== "string") {
        throw new MachineRegistryError(400, "MCP server command must be text.");
    }

    if (value.length === 0 || value.length > MAX_MCP_COMMAND_CHARS) {
        throw new MachineRegistryError(
            400,
            `MCP server command must be 1 to ${MAX_MCP_COMMAND_CHARS} characters.`,
        );
    }

    if (UNSAFE_MCP_CHARS.test(value)) {
        throw new MachineRegistryError(
            400,
            "MCP server command cannot contain control or invisible formatting characters.",
        );
    }

    if (/\s/.test(value)) {
        throw new MachineRegistryError(
            400,
            "MCP server command must be a single executable path or program name without spaces; pass arguments separately in args.",
        );
    }

    if (value.startsWith("-")) {
        throw new MachineRegistryError(400, 'MCP server command cannot start with "-".');
    }

    return value;
}

function validateMcpArgs(value: unknown, commandLength: number): readonly string[] {
    if (value === undefined) {
        return [];
    }

    if (!Array.isArray(value)) {
        throw new MachineRegistryError(400, "MCP server args must be an array of strings.");
    }

    if (value.length > MAX_MCP_ARGS) {
        throw new MachineRegistryError(
            400,
            `MCP server args can contain at most ${MAX_MCP_ARGS} items.`,
        );
    }

    let totalChars = commandLength;
    const args: string[] = [];

    for (let i = 0; i < value.length; i += 1) {
        const arg = value[i];

        if (typeof arg !== "string") {
            throw new MachineRegistryError(400, `MCP server arg #${i + 1} must be text.`);
        }

        if (arg.length > MAX_MCP_ARG_CHARS) {
            throw new MachineRegistryError(
                400,
                `MCP server arg #${i + 1} exceeds ${MAX_MCP_ARG_CHARS} characters.`,
            );
        }

        if (UNSAFE_MCP_CHARS.test(arg)) {
            throw new MachineRegistryError(
                400,
                `MCP server arg #${i + 1} cannot contain control, newline, or invisible formatting characters.`,
            );
        }

        totalChars += arg.length;

        if (totalChars > MAX_MCP_TOTAL_ARGV_CHARS) {
            throw new MachineRegistryError(
                400,
                `MCP server command and args together exceed ${MAX_MCP_TOTAL_ARGV_CHARS} characters.`,
            );
        }

        args.push(arg);
    }

    return args;
}

/** Validate one owner-curated machine-local MCP stdio server configuration. */
export function validateMcpServer(raw: unknown): StoredMcpServer {
    if (!isRecord(raw)) {
        throw new MachineRegistryError(400, "MCP server entry must be an object.");
    }

    assertAllowedMcpKeys(raw);

    if (typeof raw.id !== "string" || !MCP_SERVER_ID.test(raw.id)) {
        throw new MachineRegistryError(
            400,
            "MCP server id must be 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit.",
        );
    }

    const name = raw.name === undefined ? raw.id : asName(raw.name);
    const command = validateMcpCommand(raw.command);
    const args = validateMcpArgs(raw.args, command.length);

    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        throw new MachineRegistryError(400, "MCP server enabled must be true or false.");
    }

    return {
        id: raw.id,
        name,
        command,
        args,
        enabled: raw.enabled ?? true,
    };
}

/** Validate one existing non-template Linux systemd user service unit name (`*.service`). */
export function validateDetachedJobUnit(raw: unknown): string {
    if (typeof raw !== "string") {
        throw new MachineRegistryError(400, "Job unit must be text.");
    }

    if (raw.includes("@") || raw.includes("..") || !DETACHED_JOB_UNIT.test(raw)) {
        throw new MachineRegistryError(
            400,
            "Job unit must name an existing non-template .service unit (letters, digits, dots, underscores, hyphens; no @ templates, paths, spaces, or flags).",
        );
    }

    return raw;
}

/** Validate one owner-allowlisted detached named job configuration. */
export function validateDetachedJob(
    raw: unknown,
    options?: { readonly requireManager?: boolean },
): StoredDetachedJob {
    if (!isRecord(raw)) {
        throw new MachineRegistryError(400, "Detached job entry must be an object.");
    }

    const proto = Object.getPrototypeOf(raw);

    if (proto !== Object.prototype && proto !== null) {
        throw new MachineRegistryError(400, "Detached job entry must be a plain object.");
    }

    for (const key of Reflect.ownKeys(raw)) {
        if (typeof key !== "string" || !ALLOWED_DETACHED_JOB_KEYS.has(key)) {
            throw new MachineRegistryError(
                400,
                `Unsupported detached job field ${JSON.stringify(String(key))}. Only id, name, manager, and unit are allowed.`,
            );
        }
    }

    if (typeof raw.id !== "string" || !DETACHED_JOB_ID.test(raw.id)) {
        throw new MachineRegistryError(
            400,
            "Job id must be 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit.",
        );
    }

    const name = raw.name === undefined ? raw.id : asName(raw.name);
    let manager: DetachedJobManagerKind;

    if (raw.manager === undefined && options?.requireManager !== true) {
        manager = "systemd-user";
    } else if (raw.manager === "systemd-user") {
        manager = "systemd-user";
    } else {
        throw new MachineRegistryError(400, 'Job manager must be "systemd-user".');
    }

    const unit = validateDetachedJobUnit(raw.unit);

    return {
        id: raw.id,
        name,
        manager,
        unit,
    };
}

function buildValidatedMachine(fields: {
    id: unknown;
    name: unknown;
    mode: MachineMode;
    host: unknown;
    user?: unknown;
    port?: unknown;
    identityFile?: unknown;
    proxyJump?: unknown;
    enabled: boolean;
    addedAt: number;
    platform?: StoredMachinePlatform;
    testedAt?: number;
    mcpServers?: readonly StoredMcpServer[];
    detachedJobs?: readonly StoredDetachedJob[];
}): StoredMachine {
    if (typeof fields.id !== "string" || !MACHINE_ID.test(fields.id)) {
        throw new MachineRegistryError(
            400,
            "Machine id must be 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit.",
        );
    }

    const name = asName(fields.name);

    if (typeof fields.host !== "string") {
        throw new MachineRegistryError(400, "Host must be text.");
    }

    if (fields.mode === "user-config") {
        if (
            fields.user !== undefined ||
            fields.port !== undefined ||
            fields.identityFile !== undefined ||
            fields.proxyJump !== undefined
        ) {
            throw new MachineRegistryError(
                400,
                'Fields user, port, identityFile, and proxyJump are not allowed in "user-config" mode.',
            );
        }

        let alias: string;

        try {
            alias = validateAlias(fields.host);
        } catch (error) {
            throw new MachineRegistryError(
                400,
                error instanceof Error ? error.message : String(error),
            );
        }

        return {
            id: fields.id,
            name,
            mode: "user-config",
            host: alias,
            enabled: fields.enabled,
            addedAt: fields.addedAt,
            ...(fields.platform === undefined ? {} : { platform: fields.platform }),
            ...(fields.testedAt === undefined ? {} : { testedAt: fields.testedAt }),
            ...(fields.mcpServers === undefined || fields.mcpServers.length === 0
                ? {}
                : { mcpServers: fields.mcpServers }),
            ...(fields.detachedJobs === undefined || fields.detachedJobs.length === 0
                ? {}
                : { detachedJobs: fields.detachedJobs }),
        };
    }

    const user = asOptionalString(fields.user, "user");
    const port = asOptionalPort(fields.port);
    const identityFile = asOptionalString(fields.identityFile, "identityFile");
    const proxyJump = asOptionalString(fields.proxyJump, "proxyJump");

    let validated;

    try {
        validated = validateMachine({
            id: fields.id,
            host: fields.host,
            ...(user === undefined ? {} : { user }),
            ...(port === undefined ? {} : { port }),
            ...(identityFile === undefined ? {} : { identityFile }),
            ...(proxyJump === undefined ? {} : { proxyJump }),
        });
    } catch (error) {
        throw new MachineRegistryError(400, error instanceof Error ? error.message : String(error));
    }

    return {
        id: validated.id,
        name,
        mode: "managed",
        host: validated.host,
        ...(validated.user === undefined ? {} : { user: validated.user }),
        ...(validated.port === undefined ? {} : { port: validated.port }),
        ...(validated.identityFile === undefined ? {} : { identityFile: validated.identityFile }),
        ...(validated.proxyJump === undefined ? {} : { proxyJump: validated.proxyJump }),
        enabled: fields.enabled,
        addedAt: fields.addedAt,
        ...(fields.platform === undefined ? {} : { platform: fields.platform }),
        ...(fields.testedAt === undefined ? {} : { testedAt: fields.testedAt }),
        ...(fields.mcpServers === undefined || fields.mcpServers.length === 0
            ? {}
            : { mcpServers: fields.mcpServers }),
        ...(fields.detachedJobs === undefined || fields.detachedJobs.length === 0
            ? {}
            : { detachedJobs: fields.detachedJobs }),
    };
}

/**
 * Reason why `ProxyJump` or "My SSH config" mode is refused when the generated `-F` config path
 * contains characters outside `SAFE_CONFIG_PATH` (security rule 7).
 */
export function jumpPathRefusalReason(kind: "proxyJump" | "user-config"): string {
    const feature = kind === "proxyJump" ? "ProxyJump" : '"My SSH config" mode';

    return `${feature} is unavailable because Pi Pocket's data folder path contains spaces or characters that OpenSSH cannot safely quote for jump hops. Move the data folder to a path using only letters, digits, dots, underscores, hyphens, and slashes.`;
}

/** Process-wide change listeners keyed by `machines.json` path (shared across reloaded modules). */
function registryFileListeners(): Map<string, Set<() => void>> {
    const key = Symbol.for("pocket-remote.registry.changes");
    const scope = globalThis as Record<symbol, unknown>;

    return (scope[key] ??= new Map<string, Set<() => void>>()) as Map<string, Set<() => void>>;
}

/** Subscribe to any `MachineRegistry` save targeting `file` anywhere in this process. */
export function onRegistryFileChange(file: string, listener: () => void): () => void {
    const all = registryFileListeners();
    let set = all.get(file);

    if (set === undefined) {
        set = new Set();
        all.set(file, set);
    }

    set.add(listener);

    return () => {
        set.delete(listener);

        if (set.size === 0) {
            all.delete(file);
        }
    };
}

/**
 * Registry of stored remote machines in `<folder>/machines.json`.
 *
 * Writes are serialized and atomic (0600 temp file in a 0700 folder renamed into place). A damaged
 * file reads as empty, records a problem, and is preserved once as `machines.json.damaged` before
 * the next save replaces it.
 */
export class MachineRegistry {
    readonly folder: string;
    readonly file: string;
    readonly damagedFile: string;
    readonly configFile: string;
    readonly userModeConfigFile: string;
    readonly #now: () => number;
    readonly #queue: SerialQueue;
    readonly #listeners = new Set<() => void>();
    #lastProblems: string[] = [];

    constructor(folderOrOptions: string | MachineRegistryOptions) {
        const options =
            typeof folderOrOptions === "string" ? { folder: folderOrOptions } : folderOrOptions;

        this.folder = options.folder;
        this.file = join(this.folder, "machines.json");
        this.damagedFile = join(this.folder, "machines.json.damaged");
        this.configFile = options.configFile ?? join(this.folder, "ssh_config");
        this.userModeConfigFile =
            options.userModeConfigFile ?? join(this.folder, "ssh_config.user");
        this.#now = options.now ?? (() => Date.now());
        this.#queue = new SerialQueue(this.file);
    }

    /** Subscribe to changes saved through this registry instance. Returns an unsubscribe function. */
    onChange(listener: () => void): () => void {
        this.#listeners.add(listener);

        return () => {
            this.#listeners.delete(listener);
        };
    }

    /** Problems reported by the most recent read of `machines.json`. */
    problems(): readonly string[] {
        return [...this.#lastProblems];
    }

    /** Synchronously read and validate `machines.json` without creating any files. */
    readSync(): RegistrySnapshot {
        const snapshot = this.#read();

        this.#lastProblems = [...snapshot.problems];

        return snapshot;
    }

    /** List all valid stored machines, waiting for any in-flight write to finish first. */
    async list(): Promise<StoredMachine[]> {
        await this.#queue.drain();

        return this.readSync().machines;
    }

    /** Look up one stored machine by id. */
    async get(id: string): Promise<StoredMachine | undefined> {
        await this.#queue.drain();

        return this.getSync(id);
    }

    /** Synchronous lookup of one stored machine by id. */
    getSync(id: string): StoredMachine | undefined {
        if (!MACHINE_ID.test(id)) {
            return undefined;
        }

        return this.readSync().machines.find((machine) => machine.id === id);
    }

    /** Validate and store a new machine. */
    add(input: AddMachineInput): Promise<StoredMachine> {
        return this.#queue.enqueue(async () => {
            if (!isRecord(input)) {
                throw new MachineRegistryError(400, "Machine input must be an object.");
            }

            if ("guestSteer" in input || "allowGuests" in input || "guestsCanSteer" in input) {
                throw new MachineRegistryError(
                    400,
                    "Guest steering is not supported on SSH machines; only the owner can steer remote machines.",
                );
            }

            if ("mcpServers" in input) {
                throw new MachineRegistryError(
                    400,
                    "Configure remote MCP servers separately through the machine's MCP settings.",
                );
            }

            if ("detachedJobs" in input) {
                throw new MachineRegistryError(
                    400,
                    "Configure detached jobs separately through the machine's Jobs settings.",
                );
            }

            const mode = asMode(input.mode);

            if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
                throw new MachineRegistryError(400, "enabled must be true or false.");
            }

            const machine = buildValidatedMachine({
                id: input.id,
                name: input.name,
                mode,
                host: input.host,
                ...(input.user === null ? {} : { user: input.user }),
                ...(input.port === null ? {} : { port: input.port }),
                ...(input.identityFile === null ? {} : { identityFile: input.identityFile }),
                ...(input.proxyJump === null ? {} : { proxyJump: input.proxyJump }),
                enabled: input.enabled ?? true,
                addedAt: this.#now(),
            });

            this.#assertJumpAllowed(machine);

            const { machines, damaged } = this.#read();

            if (machines.some((existing) => existing.id === machine.id)) {
                throw new MachineRegistryError(409, `Machine "${machine.id}" already exists.`);
            }

            if (machines.length >= MAX_MACHINES) {
                throw new MachineRegistryError(
                    409,
                    `You can store ${MAX_MACHINES} remote machines at most. Remove one first.`,
                );
            }

            const next = [...machines, machine];

            this.#assertJumpGraph(next, machine);
            await this.#save(next, damaged);

            return machine;
        });
    }

    /** Validate and apply a partial update to an existing machine. */
    update(id: string, patch: UpdateMachinePatch): Promise<StoredMachine> {
        return this.#queue.enqueue(async () => {
            this.#assertId(id);

            if (!isRecord(patch)) {
                throw new MachineRegistryError(400, "Update patch must be an object.");
            }

            if ("guestSteer" in patch || "allowGuests" in patch || "guestsCanSteer" in patch) {
                throw new MachineRegistryError(
                    400,
                    "Guest steering is not supported on SSH machines; only the owner can steer remote machines.",
                );
            }

            if ("mcpServers" in patch) {
                throw new MachineRegistryError(
                    400,
                    "Configure remote MCP servers separately through the machine's MCP settings.",
                );
            }

            if ("detachedJobs" in patch) {
                throw new MachineRegistryError(
                    400,
                    "Configure detached jobs separately through the machine's Jobs settings.",
                );
            }

            if (patch.id !== undefined && patch.id !== id) {
                throw new MachineRegistryError(400, "Machine id cannot be changed.");
            }

            const { machines, damaged } = this.#read();
            const index = machines.findIndex((existing) => existing.id === id);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${id}" not found.`);
            }

            const existing = machines[index]!;
            const nextMode = patch.mode === undefined ? existing.mode : asMode(patch.mode);

            if (existing.mode === "managed" && nextMode === "user-config") {
                const dependent = machines.find(
                    (other) => other.id !== id && other.proxyJump === id,
                );

                if (dependent !== undefined) {
                    throw new MachineRegistryError(
                        409,
                        `Cannot switch "${id}" to "user-config" mode because "${dependent.id}" jumps through it.`,
                    );
                }
            }

            if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
                throw new MachineRegistryError(400, "enabled must be true or false.");
            }

            const resolveOptional = <T>(
                hasKey: boolean,
                patched: unknown,
                current: T | undefined,
            ): unknown => {
                if (!hasKey || patched === undefined) {
                    return current;
                }

                if (patched === null) {
                    return undefined;
                }

                return patched;
            };

            const nextUser =
                nextMode === "user-config"
                    ? resolveOptional("user" in patch, patch.user, undefined)
                    : resolveOptional("user" in patch, patch.user, existing.user);
            const nextPort =
                nextMode === "user-config"
                    ? resolveOptional("port" in patch, patch.port, undefined)
                    : resolveOptional("port" in patch, patch.port, existing.port);
            const nextIdentityFile =
                nextMode === "user-config"
                    ? resolveOptional("identityFile" in patch, patch.identityFile, undefined)
                    : resolveOptional(
                          "identityFile" in patch,
                          patch.identityFile,
                          existing.identityFile,
                      );
            const nextProxyJump =
                nextMode === "user-config"
                    ? resolveOptional("proxyJump" in patch, patch.proxyJump, undefined)
                    : resolveOptional("proxyJump" in patch, patch.proxyJump, existing.proxyJump);

            const updated = buildValidatedMachine({
                id,
                name: patch.name === undefined ? existing.name : patch.name,
                mode: nextMode,
                host: patch.host === undefined ? existing.host : patch.host,
                user: nextUser,
                port: nextPort,
                identityFile: nextIdentityFile,
                proxyJump: nextProxyJump,
                enabled: patch.enabled === undefined ? existing.enabled : patch.enabled,
                addedAt: existing.addedAt,
                ...(existing.platform === undefined ? {} : { platform: existing.platform }),
                ...(existing.testedAt === undefined ? {} : { testedAt: existing.testedAt }),
                ...(existing.mcpServers === undefined || existing.mcpServers.length === 0
                    ? {}
                    : { mcpServers: existing.mcpServers }),
                ...(existing.detachedJobs === undefined || existing.detachedJobs.length === 0
                    ? {}
                    : { detachedJobs: existing.detachedJobs }),
            });

            this.#assertJumpAllowed(updated);

            const next = [...machines];

            next[index] = updated;
            this.#assertJumpGraph(next, updated);
            await this.#save(next, damaged);

            return updated;
        });
    }

    /** Remove a stored machine unless another machine jumps through it. */
    remove(id: string): Promise<void> {
        return this.#queue.enqueue(async () => {
            this.#assertId(id);

            const { machines, damaged } = this.#read();
            const existing = machines.find((machine) => machine.id === id);

            if (existing === undefined) {
                throw new MachineRegistryError(404, `Machine "${id}" not found.`);
            }

            const dependent = machines.find((other) => other.id !== id && other.proxyJump === id);

            if (dependent !== undefined) {
                throw new MachineRegistryError(
                    409,
                    `Cannot remove "${id}" because "${dependent.id}" jumps through it.`,
                );
            }

            const next = machines.filter((machine) => machine.id !== id);

            await this.#save(next, damaged);
        });
    }

    /** Store the remote platform detected for a machine and record `testedAt`. */
    setPlatform(id: string, platform: SetPlatformInput): Promise<StoredMachine> {
        return this.#queue.enqueue(async () => {
            this.#assertId(id);
            const normalized = normalizePlatform(platform, true);
            const { machines, damaged } = this.#read();
            const index = machines.findIndex((machine) => machine.id === id);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${id}" not found.`);
            }

            const updated: StoredMachine = {
                ...machines[index]!,
                platform: normalized,
                testedAt: this.#now(),
            };
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);

            return updated;
        });
    }

    /** Clear a machine's stored `platform` and `testedAt` (e.g. after changing host, port, proxyJump, or mode). */
    clearPlatform(id: string): Promise<StoredMachine> {
        return this.#queue.enqueue(async () => {
            this.#assertId(id);

            const { machines, damaged } = this.#read();
            const index = machines.findIndex((machine) => machine.id === id);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${id}" not found.`);
            }

            const { platform: _platform, testedAt: _testedAt, ...rest } = machines[index]!;
            const updated: StoredMachine = rest;
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);

            return updated;
        });
    }

    /** Turn a stored machine on or off. */
    setEnabled(id: string, on: boolean): Promise<StoredMachine> {
        return this.#queue.enqueue(async () => {
            this.#assertId(id);

            if (typeof on !== "boolean") {
                throw new MachineRegistryError(400, "enabled must be true or false.");
            }

            const { machines, damaged } = this.#read();
            const index = machines.findIndex((machine) => machine.id === id);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${id}" not found.`);
            }

            const updated: StoredMachine = {
                ...machines[index]!,
                enabled: on,
            };
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);

            return updated;
        });
    }

    /** List owner-configured machine-local MCP servers for `machineId`. */
    async listMcpServers(machineId: string): Promise<StoredMcpServer[]> {
        await this.#queue.drain();
        this.#assertId(machineId);

        const machine = this.getSync(machineId);

        if (machine === undefined) {
            throw new MachineRegistryError(404, `Machine "${machineId}" not found.`);
        }

        return [...(machine.mcpServers ?? [])];
    }

    /** Add one owner-curated machine-local MCP stdio server to `machineId`. */
    addMcpServer(machineId: string, input: AddMcpServerInput): Promise<StoredMcpServer> {
        return this.#queue.enqueue(async () => {
            this.#assertId(machineId);

            const server = validateMcpServer(input);
            const { machines, damaged } = this.#read();
            const index = machines.findIndex((existing) => existing.id === machineId);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${machineId}" not found.`);
            }

            const existing = machines[index]!;
            const current = existing.mcpServers ?? [];

            if (current.some((entry) => entry.id === server.id)) {
                throw new MachineRegistryError(
                    409,
                    `MCP server "${server.id}" already exists on machine "${machineId}".`,
                );
            }

            if (current.length >= MAX_MCP_SERVERS_PER_MACHINE) {
                throw new MachineRegistryError(
                    409,
                    `A machine can store ${MAX_MCP_SERVERS_PER_MACHINE} remote MCP servers at most. Remove one first.`,
                );
            }

            const updated: StoredMachine = {
                ...existing,
                mcpServers: [...current, server],
            };
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);

            return server;
        });
    }

    /** Update one owner-curated machine-local MCP stdio server on `machineId`. */
    updateMcpServer(
        machineId: string,
        serverId: string,
        patch: UpdateMcpServerPatch,
    ): Promise<StoredMcpServer> {
        return this.#queue.enqueue(async () => {
            this.#assertId(machineId);
            this.#assertMcpServerId(serverId);

            if (!isRecord(patch)) {
                throw new MachineRegistryError(400, "MCP server update patch must be an object.");
            }

            assertAllowedMcpKeys(patch);

            if (patch.id !== undefined && patch.id !== serverId) {
                throw new MachineRegistryError(400, "MCP server id cannot be changed.");
            }

            const { machines, damaged } = this.#read();
            const index = machines.findIndex((existing) => existing.id === machineId);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${machineId}" not found.`);
            }

            const existing = machines[index]!;
            const current = existing.mcpServers ?? [];
            const serverIndex = current.findIndex((entry) => entry.id === serverId);

            if (serverIndex === -1) {
                throw new MachineRegistryError(
                    404,
                    `MCP server "${serverId}" not found on machine "${machineId}".`,
                );
            }

            const prev = current[serverIndex]!;
            const validated = validateMcpServer({
                id: serverId,
                name: patch.name === undefined ? prev.name : patch.name,
                command: patch.command === undefined ? prev.command : patch.command,
                args: patch.args === undefined ? [...prev.args] : patch.args,
                enabled: patch.enabled === undefined ? prev.enabled : patch.enabled,
            });
            const nextServers = [...current];

            nextServers[serverIndex] = validated;
            const updated: StoredMachine = {
                ...existing,
                mcpServers: nextServers,
            };
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);

            return validated;
        });
    }

    /** Remove one machine-local MCP stdio server from `machineId`. */
    removeMcpServer(machineId: string, serverId: string): Promise<void> {
        return this.#queue.enqueue(async () => {
            this.#assertId(machineId);
            this.#assertMcpServerId(serverId);

            const { machines, damaged } = this.#read();
            const index = machines.findIndex((existing) => existing.id === machineId);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${machineId}" not found.`);
            }

            const existing = machines[index]!;
            const current = existing.mcpServers ?? [];

            if (!current.some((entry) => entry.id === serverId)) {
                throw new MachineRegistryError(
                    404,
                    `MCP server "${serverId}" not found on machine "${machineId}".`,
                );
            }

            const remaining = current.filter((entry) => entry.id !== serverId);
            const { mcpServers: _oldMcp, ...rest } = existing;
            const updated: StoredMachine =
                remaining.length === 0 ? rest : { ...rest, mcpServers: remaining };
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);
        });
    }

    /** List owner-allowlisted detached named jobs for `machineId`. */
    async listDetachedJobs(machineId: string): Promise<StoredDetachedJob[]> {
        await this.#queue.drain();
        this.#assertId(machineId);

        const machine = this.getSync(machineId);

        if (machine === undefined) {
            throw new MachineRegistryError(404, `Machine "${machineId}" not found.`);
        }

        return [...(machine.detachedJobs ?? [])];
    }

    /** Add one owner-allowlisted detached named job to `machineId`. */
    addDetachedJob(machineId: string, input: AddDetachedJobInput): Promise<StoredDetachedJob> {
        return this.#queue.enqueue(async () => {
            this.#assertId(machineId);

            const job = validateDetachedJob(input);
            const { machines, damaged } = this.#read();
            const index = machines.findIndex((existing) => existing.id === machineId);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${machineId}" not found.`);
            }

            const existing = machines[index]!;
            const current = existing.detachedJobs ?? [];

            if (current.some((entry) => entry.id === job.id)) {
                throw new MachineRegistryError(
                    409,
                    `Detached job "${job.id}" already exists on machine "${machineId}".`,
                );
            }

            if (current.some((entry) => entry.unit === job.unit)) {
                throw new MachineRegistryError(
                    409,
                    `Unit "${job.unit}" is already allowlisted on machine "${machineId}".`,
                );
            }

            if (current.length >= MAX_DETACHED_JOBS_PER_MACHINE) {
                throw new MachineRegistryError(
                    409,
                    `A machine can store ${MAX_DETACHED_JOBS_PER_MACHINE} detached jobs at most. Remove one first.`,
                );
            }

            const updated: StoredMachine = {
                ...existing,
                detachedJobs: [...current, job],
            };
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);

            return job;
        });
    }

    /** Remove one local detached job entry from `machineId` (never stops or restarts the remote job). */
    removeDetachedJob(machineId: string, jobId: string): Promise<void> {
        return this.#queue.enqueue(async () => {
            this.#assertId(machineId);
            this.#assertDetachedJobId(jobId);

            const { machines, damaged } = this.#read();
            const index = machines.findIndex((existing) => existing.id === machineId);

            if (index === -1) {
                throw new MachineRegistryError(404, `Machine "${machineId}" not found.`);
            }

            const existing = machines[index]!;
            const current = existing.detachedJobs ?? [];

            if (!current.some((entry) => entry.id === jobId)) {
                throw new MachineRegistryError(
                    404,
                    `Detached job "${jobId}" not found on machine "${machineId}".`,
                );
            }

            const remaining = current.filter((entry) => entry.id !== jobId);
            const { detachedJobs: _oldJobs, ...rest } = existing;
            const updated: StoredMachine =
                remaining.length === 0 ? rest : { ...rest, detachedJobs: remaining };
            const next = [...machines];

            next[index] = updated;
            await this.#save(next, damaged);
        });
    }

    #assertId(id: string): void {
        if (typeof id !== "string" || !MACHINE_ID.test(id)) {
            throw new MachineRegistryError(400, `Invalid machine id: ${JSON.stringify(id)}.`);
        }
    }

    #assertMcpServerId(id: string): void {
        if (typeof id !== "string" || !MCP_SERVER_ID.test(id)) {
            throw new MachineRegistryError(400, `Invalid MCP server id: ${JSON.stringify(id)}.`);
        }
    }

    #assertDetachedJobId(id: string): void {
        if (typeof id !== "string" || !DETACHED_JOB_ID.test(id)) {
            throw new MachineRegistryError(400, `Invalid detached job id: ${JSON.stringify(id)}.`);
        }
    }

    #assertJumpAllowed(machine: StoredMachine): void {
        if (machine.mode === "user-config" && !jumpAllowed(this.userModeConfigFile)) {
            throw new MachineRegistryError(400, jumpPathRefusalReason("user-config"));
        }

        if (
            machine.mode === "managed" &&
            machine.proxyJump !== undefined &&
            !jumpAllowed(this.configFile)
        ) {
            throw new MachineRegistryError(400, jumpPathRefusalReason("proxyJump"));
        }
    }

    #assertJumpGraph(machines: readonly StoredMachine[], machine: StoredMachine): void {
        if (machine.mode !== "managed" || machine.proxyJump === undefined) {
            return;
        }

        if (machine.proxyJump === machine.id) {
            throw new MachineRegistryError(
                400,
                `Machine "${machine.id}" cannot jump through itself.`,
            );
        }

        const target = machines.find((candidate) => candidate.id === machine.proxyJump);

        if (target === undefined) {
            throw new MachineRegistryError(
                400,
                `ProxyJump target "${machine.proxyJump}" does not exist.`,
            );
        }

        if (target.mode !== "managed") {
            throw new MachineRegistryError(
                400,
                `ProxyJump target "${machine.proxyJump}" must be a managed machine.`,
            );
        }

        const managed = machines.filter((entry) => entry.mode === "managed");

        try {
            routeOf(managed, machine.id);
        } catch (error) {
            throw new MachineRegistryError(
                400,
                error instanceof Error ? error.message : String(error),
            );
        }
    }

    #read(): RegistrySnapshot {
        const result = readPrivateJsonSync(this.file);

        if (result.kind === "missing") {
            return { machines: [], problems: [], damaged: false };
        }

        if (result.kind === "damaged") {
            return {
                machines: [],
                problems: ["machines.json is damaged and could not be read."],
                damaged: true,
            };
        }

        const parsed = result.data;

        if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.machines)) {
            return {
                machines: [],
                problems: ["machines.json has an invalid top-level format."],
                damaged: true,
            };
        }

        const problems: string[] = [];
        const candidates: StoredMachine[] = [];
        const seenIds = new Set<string>();

        for (let i = 0; i < parsed.machines.length; i += 1) {
            const raw = parsed.machines[i];

            if (!isRecord(raw)) {
                problems.push(`Entry #${i + 1}: not an object.`);
                continue;
            }

            if (candidates.length >= MAX_MACHINES) {
                problems.push(`Entry #${i + 1}: exceeds maximum of ${MAX_MACHINES} machines.`);
                continue;
            }

            const label = typeof raw.id === "string" ? JSON.stringify(raw.id) : `#${i + 1}`;

            if (typeof raw.id === "string" && seenIds.has(raw.id)) {
                problems.push(`Machine ${label}: duplicate id.`);
                continue;
            }

            if (raw.mode !== "managed" && raw.mode !== "user-config") {
                problems.push(`Machine ${label}: invalid mode.`);
                continue;
            }

            if (typeof raw.enabled !== "boolean") {
                problems.push(`Machine ${label}: enabled must be a boolean.`);
                continue;
            }

            if (typeof raw.addedAt !== "number" || !Number.isFinite(raw.addedAt)) {
                problems.push(`Machine ${label}: addedAt must be a finite number.`);
                continue;
            }

            if (
                raw.testedAt !== undefined &&
                (typeof raw.testedAt !== "number" || !Number.isFinite(raw.testedAt))
            ) {
                problems.push(`Machine ${label}: testedAt must be a finite number.`);
                continue;
            }

            let platform: StoredMachinePlatform | undefined;

            if (raw.platform !== undefined) {
                try {
                    platform = normalizePlatform(raw.platform, false);
                } catch (error) {
                    problems.push(
                        `Machine ${label}: ${error instanceof Error ? error.message : String(error)}`,
                    );
                    continue;
                }
            }

            let mcpServers: StoredMcpServer[] | undefined;

            if (raw.mcpServers !== undefined) {
                if (!Array.isArray(raw.mcpServers)) {
                    problems.push(`Machine ${label}: mcpServers must be an array.`);
                } else {
                    const validServers: StoredMcpServer[] = [];
                    const seenServerIds = new Set<string>();

                    for (let j = 0; j < raw.mcpServers.length; j += 1) {
                        if (validServers.length >= MAX_MCP_SERVERS_PER_MACHINE) {
                            problems.push(
                                `Machine ${label}: exceeds maximum of ${MAX_MCP_SERVERS_PER_MACHINE} MCP servers.`,
                            );
                            break;
                        }

                        try {
                            const validatedServer = validateMcpServer(raw.mcpServers[j]);

                            if (seenServerIds.has(validatedServer.id)) {
                                problems.push(
                                    `Machine ${label}: duplicate MCP server id ${JSON.stringify(validatedServer.id)}.`,
                                );
                                continue;
                            }

                            seenServerIds.add(validatedServer.id);
                            validServers.push(validatedServer);
                        } catch (error) {
                            problems.push(
                                `Machine ${label}: MCP server #${j + 1}: ${error instanceof Error ? error.message : String(error)}`,
                            );
                        }
                    }

                    if (validServers.length > 0) {
                        mcpServers = validServers;
                    }
                }
            }

            let detachedJobs: StoredDetachedJob[] | undefined;

            if (raw.detachedJobs !== undefined) {
                if (!Array.isArray(raw.detachedJobs)) {
                    problems.push(`Machine ${label}: detachedJobs must be an array.`);
                } else {
                    const validJobs: StoredDetachedJob[] = [];
                    const seenJobIds = new Set<string>();
                    const seenJobUnits = new Set<string>();

                    for (let j = 0; j < raw.detachedJobs.length; j += 1) {
                        if (validJobs.length >= MAX_DETACHED_JOBS_PER_MACHINE) {
                            problems.push(
                                `Machine ${label}: exceeds maximum of ${MAX_DETACHED_JOBS_PER_MACHINE} detached jobs.`,
                            );
                            break;
                        }

                        try {
                            const validatedJob = validateDetachedJob(raw.detachedJobs[j], {
                                requireManager: true,
                            });

                            if (seenJobIds.has(validatedJob.id)) {
                                problems.push(
                                    `Machine ${label}: duplicate detached job id ${JSON.stringify(validatedJob.id)}.`,
                                );
                                continue;
                            }

                            if (seenJobUnits.has(validatedJob.unit)) {
                                problems.push(
                                    `Machine ${label}: duplicate detached job unit ${JSON.stringify(validatedJob.unit)}.`,
                                );
                                continue;
                            }

                            seenJobIds.add(validatedJob.id);
                            seenJobUnits.add(validatedJob.unit);
                            validJobs.push(validatedJob);
                        } catch (error) {
                            problems.push(
                                `Machine ${label}: detached job #${j + 1}: ${error instanceof Error ? error.message : String(error)}`,
                            );
                        }
                    }

                    if (validJobs.length > 0) {
                        detachedJobs = validJobs;
                    }
                }
            }

            try {
                const validated = buildValidatedMachine({
                    id: raw.id,
                    name: raw.name,
                    mode: raw.mode,
                    host: raw.host,
                    user: raw.user,
                    port: raw.port,
                    identityFile: raw.identityFile,
                    proxyJump: raw.proxyJump,
                    enabled: raw.enabled,
                    addedAt: raw.addedAt,
                    ...(platform === undefined ? {} : { platform }),
                    ...(raw.testedAt === undefined ? {} : { testedAt: raw.testedAt }),
                    ...(mcpServers === undefined ? {} : { mcpServers }),
                    ...(detachedJobs === undefined ? {} : { detachedJobs }),
                });

                seenIds.add(validated.id);
                candidates.push(validated);
            } catch (error) {
                problems.push(
                    `Machine ${label}: ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }

        // Resolve ProxyJump graph to a fixed point so surviving managed machines never reference a
        // dropped, missing, user-config, self, or cyclic jump host.
        let surviving = candidates;

        while (true) {
            const managed = surviving.filter((entry) => entry.mode === "managed");
            const managedIds = new Set(managed.map((entry) => entry.id));
            const next: StoredMachine[] = [];
            let dropped = false;

            for (const machine of surviving) {
                if (machine.mode === "managed" && machine.proxyJump !== undefined) {
                    if (!managedIds.has(machine.proxyJump)) {
                        problems.push(
                            `Machine ${JSON.stringify(machine.id)}: proxyJump ${JSON.stringify(machine.proxyJump)} does not name a stored managed machine.`,
                        );
                        dropped = true;
                        continue;
                    }

                    try {
                        routeOf(managed, machine.id);
                    } catch (error) {
                        problems.push(
                            `Machine ${JSON.stringify(machine.id)}: ${error instanceof Error ? error.message : String(error)}`,
                        );
                        dropped = true;
                        continue;
                    }
                }

                next.push(machine);
            }

            surviving = next;

            if (!dropped) {
                break;
            }
        }

        return { machines: surviving, problems, damaged: false };
    }

    async #save(machines: StoredMachine[], preserveDamaged: boolean): Promise<void> {
        const payload: StoredFile = { version: 1, machines };

        await writePrivateFile(this.file, `${JSON.stringify(payload, null, 4)}\n`, {
            preserveDamaged,
            damagedFile: this.damagedFile,
        });
        this.#lastProblems = [];

        for (const listener of this.#listeners) {
            listener();
        }

        const fileListeners = registryFileListeners().get(this.file);

        if (fileListeners !== undefined) {
            for (const listener of [...fileListeners]) {
                listener();
            }
        }
    }
}
