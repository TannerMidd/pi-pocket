/**
 * Pure OpenSSH client configuration generator and field validator for remote machines.
 *
 * This file is the only place in Pi Pocket that writes `ssh` option text. It validates every
 * registry field, enforces safe paths for `ProxyJump` and "My SSH config" mode, and renders the
 * generated `-F` configuration files.
 */
import { isIPv6 } from "node:net";

/** Pattern every remote machine identifier must match. */
export const MACHINE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Pattern that a generated `-F` config file path must match whenever OpenSSH may invoke a jump
 * connection: OpenSSH passes `-F` unquoted through a shell on `ProxyJump` hops.
 */
export const SAFE_CONFIG_PATH = /^[A-Za-z0-9._/-]+$/;

const HOST_NAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,252})$/;
const USER_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const UNSAFE_IDENTITY_CHARS = /["%\x00-\x1f\x7f]/;
const UNSAFE_CONFIG_PATH_CHARS = /["\x00-\x1f\x7f]/;

/** A managed remote machine entry validated before writing SSH configuration. */
export interface ManagedMachine {
    readonly id: string;
    readonly host: string;
    readonly user?: string;
    readonly port?: number;
    readonly identityFile?: string;
    readonly proxyJump?: string;
}

/** Fixed `HostKeyAlias` stored in the app `known_hosts` file for a machine id. */
export function hostKeyAlias(id: string): string {
    if (!MACHINE_ID.test(id)) {
        throw new Error(`Invalid machine id: ${JSON.stringify(id)}`);
    }

    return `pocket-${id}`;
}

/**
 * Whether `configFile` is safe to pass with `-F` when a `ProxyJump` (managed or user-defined)
 * can run. Paths outside `SAFE_CONFIG_PATH` are split or interpreted by the shell OpenSSH uses
 * for jump hops.
 */
export function jumpAllowed(configFile: string): boolean {
    return SAFE_CONFIG_PATH.test(configFile);
}

/**
 * Validate a "My SSH config" host alias according to security rule 10 (host-name pattern only, no
 * bracketed IPv6) so it cannot inject tokens or shell metacharacters into `ProxyCommand` `%h`.
 */
export function validateAlias(alias: string): string {
    if (!HOST_NAME_PATTERN.test(alias)) {
        throw new Error(`Invalid alias: ${JSON.stringify(alias)}`);
    }

    return alias;
}

function isBracketedIpv6(host: string): boolean {
    if (!host.startsWith("[") || !host.endsWith("]")) {
        return false;
    }

    const inner = host.slice(1, -1);

    return /^[0-9A-Fa-f:.]+$/.test(inner) && isIPv6(inner);
}

/**
 * Convert a validated `host` into the value OpenSSH `HostName` accepts.
 *
 * Bracketed IPv6 literals such as `[::1]` are stored bracketed in the registry so they are
 * unambiguous beside hostnames, and stripped of outer brackets (`::1`) for OpenSSH `HostName`,
 * which does not accept brackets.
 */
export function formatHostName(host: string): string {
    if (isBracketedIpv6(host)) {
        return host.slice(1, -1);
    }

    return host;
}

function isAbsoluteIdentityPath(filePath: string): boolean {
    return filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath);
}

function quoteOptionPath(fieldName: string, filePath: string): string {
    if (filePath === "" || UNSAFE_CONFIG_PATH_CHARS.test(filePath)) {
        throw new Error(`Invalid ${fieldName}: ${JSON.stringify(filePath)}`);
    }

    return `"${filePath.replaceAll("%", "%%")}"`;
}

function quoteIncludePath(fieldName: string, filePath: string): string {
    if (filePath === "" || UNSAFE_CONFIG_PATH_CHARS.test(filePath)) {
        throw new Error(`Invalid ${fieldName}: ${JSON.stringify(filePath)}`);
    }

    return `"${filePath}"`;
}

/**
 * Validate every field of a managed machine according to security rule 10 and return a clean
 * copy, or throw an `Error` naming the offending field.
 */
export function validateMachine(machine: ManagedMachine): ManagedMachine {
    if (!MACHINE_ID.test(machine.id)) {
        throw new Error(`Invalid id: ${JSON.stringify(machine.id)}`);
    }

    if (!HOST_NAME_PATTERN.test(machine.host) && !isBracketedIpv6(machine.host)) {
        throw new Error(`Invalid host: ${JSON.stringify(machine.host)}`);
    }

    if (machine.user !== undefined && !USER_NAME_PATTERN.test(machine.user)) {
        throw new Error(`Invalid user: ${JSON.stringify(machine.user)}`);
    }

    if (
        machine.port !== undefined &&
        (!Number.isInteger(machine.port) || machine.port < 1 || machine.port > 65535)
    ) {
        throw new Error(`Invalid port: ${JSON.stringify(machine.port)}`);
    }

    if (
        machine.identityFile !== undefined &&
        (!isAbsoluteIdentityPath(machine.identityFile) ||
            UNSAFE_IDENTITY_CHARS.test(machine.identityFile) ||
            machine.identityFile.endsWith("\\") ||
            machine.identityFile.includes("${"))
    ) {
        throw new Error(`Invalid identityFile: ${JSON.stringify(machine.identityFile)}`);
    }

    if (machine.proxyJump !== undefined && !MACHINE_ID.test(machine.proxyJump)) {
        throw new Error(`Invalid proxyJump: ${JSON.stringify(machine.proxyJump)}`);
    }

    return {
        id: machine.id,
        host: machine.host,
        ...(machine.user === undefined ? {} : { user: machine.user }),
        ...(machine.port === undefined ? {} : { port: machine.port }),
        ...(machine.identityFile === undefined ? {} : { identityFile: machine.identityFile }),
        ...(machine.proxyJump === undefined ? {} : { proxyJump: machine.proxyJump }),
    };
}

/**
 * Return the hop list from the outermost jump host to `id`, throwing if `id` or any `proxyJump`
 * is unknown, self-referential, or cyclic.
 */
export function routeOf(
    machines: readonly Pick<ManagedMachine, "id" | "proxyJump">[],
    id: string,
): string[] {
    const byId = new Map<string, Pick<ManagedMachine, "id" | "proxyJump">>();

    for (const machine of machines) {
        byId.set(machine.id, machine);
    }

    if (!byId.has(id)) {
        throw new Error(`Unknown machine id: ${JSON.stringify(id)}`);
    }

    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | undefined = id;

    while (current !== undefined) {
        if (seen.has(current)) {
            throw new Error(
                `Invalid proxyJump: cycle detected involving ${JSON.stringify(current)}`,
            );
        }

        const entry = byId.get(current);

        if (entry === undefined) {
            throw new Error(`Invalid proxyJump: unknown jump machine ${JSON.stringify(current)}`);
        }

        seen.add(current);
        chain.push(current);

        if (entry.proxyJump === current) {
            throw new Error(
                `Invalid proxyJump: machine ${JSON.stringify(current)} cannot jump through itself`,
            );
        }

        current = entry.proxyJump;
    }

    chain.reverse();

    return chain;
}

const COMMON_HARDENING_OPTIONS: readonly string[] = [
    "BatchMode yes",
    "ClearAllForwardings yes",
    "ForwardAgent no",
    "ForwardX11 no",
    "ControlMaster no",
    "ControlPath none",
    "ControlPersist no",
    "RemoteCommand none",
    "PermitLocalCommand no",
    "SendEnv -*",
    "ConnectTimeout 15",
    "ServerAliveInterval 15",
    "ServerAliveCountMax 3",
    "StrictHostKeyChecking yes",
    "CheckHostIP no",
    "NoHostAuthenticationForLocalhost no",
    "VerifyHostKeyDNS no",
    "UpdateHostKeys no",
    "Tunnel no",
    "GSSAPIDelegateCredentials no",
    "GatewayPorts no",
    "RequestTTY no",
    "KnownHostsCommand none",
    "AddKeysToAgent no",
    "ForkAfterAuthentication no",
    "LogLevel INFO",
];

/**
 * OpenSSH `-o` options applied only to the destination during a host-key scan so the probe stops
 * strictly before authentication (rule 3): no owner public keys, certificates, agent identities,
 * passwords, or GSSAPI credentials are offered or signed, and no remote command is started
 * (`SessionType=none`, paired with `-N` and no command argument). Intermediate `ProxyJump` hops
 * read only the `-F` config file and continue to authenticate normally.
 */
export const PRE_AUTH_SCAN_OPTIONS: readonly string[] = [
    "PubkeyAuthentication=no",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "GSSAPIAuthentication=no",
    "HostbasedAuthentication=no",
    "IdentityAgent=none",
    "IdentitiesOnly=yes",
    "IdentityFile=none",
    "CertificateFile=none",
    "NumberOfPasswordPrompts=0",
    "SessionType=none",
];

/**
 * Render the generated `-F` OpenSSH configuration file for managed machines.
 *
 * Re-validates every machine field and every `proxyJump` chain before emitting text so no field
 * can inject configuration lines or create jump cycles.
 */
export function renderManagedConfig(
    machines: readonly ManagedMachine[],
    options: { readonly knownHostsFile: string },
): string {
    const knownHosts = quoteOptionPath("knownHostsFile", options.knownHostsFile);
    const checked: ManagedMachine[] = [];
    const ids = new Set<string>();

    for (const raw of machines) {
        const machine = validateMachine(raw);

        if (ids.has(machine.id)) {
            throw new Error(`Duplicate machine id: ${JSON.stringify(machine.id)}`);
        }

        ids.add(machine.id);
        checked.push(machine);
    }

    for (const machine of checked) {
        routeOf(checked, machine.id);
    }

    const blocks: string[] = [];

    for (const machine of checked) {
        const lines = [`Host ${machine.id}`, `    HostName ${formatHostName(machine.host)}`];

        if (machine.user !== undefined) {
            lines.push(`    User ${machine.user}`);
        }

        if (machine.port !== undefined) {
            lines.push(`    Port ${machine.port}`);
        }

        if (machine.identityFile !== undefined) {
            lines.push(`    IdentityFile "${machine.identityFile}"`);
            lines.push("    IdentitiesOnly yes");
        }

        if (machine.proxyJump !== undefined) {
            lines.push(`    ProxyJump ${machine.proxyJump}`);
        }

        lines.push(`    HostKeyAlias ${hostKeyAlias(machine.id)}`);
        blocks.push(lines.join("\n"));
    }

    const wildcard = [
        "Host *",
        ...COMMON_HARDENING_OPTIONS.map((line) => `    ${line}`),
        `    UserKnownHostsFile ${knownHosts}`,
        "    GlobalKnownHostsFile none",
        "    HashKnownHosts no",
    ].join("\n");

    blocks.push(wildcard);

    return `${blocks.join("\n\n")}\n`;
}

/**
 * Render the generated `-F` OpenSSH configuration file for opt-in "My SSH config" mode.
 *
 * Places the full hardening block before `Include` so first-match-wins prevents the user's file
 * from weakening transport or host-key hardening, while leaving `UserKnownHostsFile`,
 * `GlobalKnownHostsFile`, and `HashKnownHosts` unset in the file so user-defined jump hops can
 * check against the user's `known_hosts` while the destination is pinned via CLI arguments.
 */
export function renderUserConfig(options: { readonly userConfigFile: string }): string {
    const included = quoteIncludePath("userConfigFile", options.userConfigFile);
    const lines = [
        "Host *",
        ...COMMON_HARDENING_OPTIONS.map((line) => `    ${line}`),
        "",
        `Include ${included}`,
        "",
    ];

    return lines.join("\n");
}
