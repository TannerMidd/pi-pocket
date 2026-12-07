/**
 * Subprocess helpers for OpenSSH inspection (`ssh -V`, `ssh -G` import, and `ssh-keygen -lf`
 * fingerprints).
 *
 * Imports neither `@earendil-works/pi-env` nor writes `ssh` option text. Never reads identity
 * files or modifies `~/.ssh`.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../../errors.ts";
import { validateAlias } from "./ssh-config.ts";
import { cleanRemoteText } from "./text.ts";

export type SshVersionState = "ok" | "old" | "unsupported" | "missing";

export interface SshVersionInfo {
    readonly version: string | null;
    readonly state: SshVersionState;
    readonly advice: string | null;
}

export interface HostKeyFingerprint {
    readonly type: string;
    readonly sha256: string;
}

export interface ImportedSshConfig {
    readonly host?: string;
    readonly user?: string;
    readonly port?: number;
    readonly identityFile?: string;
    readonly proxyJump?: string;
    readonly needsUserConfig: boolean;
}

/** Key type pattern matching `@earendil-works/pi-env` host-key validation. */
export const SSH_KEY_TYPE_PATTERN = /^(ssh-[a-z0-9-]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+)$/;
/** Base64 key body pattern matching `@earendil-works/pi-env` host-key validation. */
export const SSH_KEY_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_PUBLIC_KEY_LINE_CHARS = 16 * 1024;
const CONTROL_CHARS = /[\p{Cc}\u2028\u2029]/u;

export interface ParsedPublicKey {
    readonly type: string;
    readonly key: string;
}

export interface InspectedCertAuthority {
    readonly type: string;
    readonly key: string;
    readonly fingerprint: string;
}

export interface UserKnownHostsLookup {
    readonly lines: readonly string[];
    readonly fingerprints: readonly HostKeyFingerprint[];
}

const SSH_VERSION_TIMEOUT_MS = 5_000;
const SSH_IMPORT_TIMEOUT_MS = 10_000;
const SSH_KEYGEN_TIMEOUT_MS = 5_000;

const OPENSSH_VERSION_PATTERN = /OpenSSH(?:_for_Windows)?_(\d+)\.(\d+)(?:p(\d+))?/i;
const DEFAULT_IDENTITY_FILE =
    /^~\/\.ssh\/id_(rsa|dsa|ecdsa|ecdsa_sk|ed25519|ed25519_sk|xmss|mldsa44_ed25519)$/;

export function runProcess(
    program: string,
    args: readonly string[],
    options: {
        readonly timeoutMs: number;
        readonly maxOutput?: number;
        readonly stdin?: string;
        readonly signal?: AbortSignal;
    },
): Promise<{
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly spawnError?: NodeJS.ErrnoException;
}> {
    return new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
            const abortErr = new Error("Aborted");

            abortErr.name = "AbortError";
            reject(abortErr);

            return;
        }

        const child = spawn(program, args, {
            stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });

        let stdout = "";
        let stderr = "";
        let settled = false;

        const finish = (result: {
            readonly code: number | null;
            readonly stdout: string;
            readonly stderr: string;
            readonly spawnError?: NodeJS.ErrnoException;
        }) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            resolve(result);
        };

        const onAbort = () => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            child.kill("SIGKILL");

            const abortErr = new Error("Aborted");

            abortErr.name = "AbortError";
            reject(abortErr);
        };

        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            finish({
                code: null,
                stdout,
                stderr: `${stderr}\n${program} timed out after ${options.timeoutMs / 1000} s`.trim(),
            });
        }, options.timeoutMs);

        timer.unref();
        options.signal?.addEventListener("abort", onAbort, { once: true });

        let bytes = 0;

        const collect = (chunk: string): boolean => {
            if (settled) {
                return false;
            }

            bytes += Buffer.byteLength(chunk);

            if (options.maxOutput !== undefined && bytes > options.maxOutput) {
                child.kill("SIGKILL");
                settled = true;
                clearTimeout(timer);
                options.signal?.removeEventListener("abort", onAbort);
                reject(new Error("SSH inspection output exceeds the size limit."));

                return false;
            }

            return true;
        };

        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
            if (collect(chunk)) {
                stdout += chunk;
            }
        });
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
            if (collect(chunk)) {
                stderr += chunk;
            }
        });
        child.stdin?.on("error", () => {});

        child.on("error", (error: NodeJS.ErrnoException) => {
            finish({ code: null, stdout, stderr, spawnError: error });
        });
        child.on("close", (code) => {
            finish({ code, stdout, stderr });
        });

        if (options.stdin !== undefined && child.stdin !== null) {
            child.stdin.end(options.stdin, "utf8");
        }
    });
}

/**
 * Classify an `ssh -V` output string (or `null` when `ssh` is missing) into the four states of
 * security rule 8 and final plan §7.
 */
export function parseSshVersion(output: string | null): SshVersionInfo {
    if (output === null) {
        return {
            version: null,
            state: "missing",
            advice: "OpenSSH (ssh) was not found on PATH. Install OpenSSH 9.6 or newer (9.9p2+ or 10.1+ recommended).",
        };
    }

    const firstLine = cleanRemoteText(output.split(/\r?\n/, 1)[0] ?? "");
    const match = OPENSSH_VERSION_PATTERN.exec(output);

    if (match === null) {
        return {
            version: firstLine === "" ? null : firstLine,
            state: "unsupported",
            advice: "OpenSSH 8.7 or newer is required because the generated ssh_config uses KnownHostsCommand and ForkAfterAuthentication. Install OpenSSH 9.6 or newer (9.9p2+ or 10.1+ recommended).",
        };
    }

    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = match[3] === undefined ? 0 : Number(match[3]);
    const version = match[0];

    if (major < 8 || (major === 8 && minor < 7)) {
        return {
            version,
            state: "unsupported",
            advice: "OpenSSH 8.7 or newer is required because the generated ssh_config uses KnownHostsCommand and ForkAfterAuthentication. Upgrade to OpenSSH 9.9p2+ or 10.1+.",
        };
    }

    if (major < 9 || (major === 9 && minor < 6)) {
        return {
            version,
            state: "old",
            advice: "Warning: OpenSSH below 9.6 has known security vulnerabilities. Upgrade to OpenSSH 9.9p2+ or 10.1+.",
        };
    }

    if (major === 9 && (minor < 9 || (minor === 9 && patch < 2))) {
        return {
            version,
            state: "ok",
            advice: "OpenSSH 9.9p2+ or 10.1+ is recommended for recent security fixes.",
        };
    }

    if (major === 9 || (major === 10 && minor < 1)) {
        return {
            version,
            state: "ok",
            advice: "OpenSSH 10.1+ is recommended for recent security fixes.",
        };
    }

    return {
        version,
        state: "ok",
        advice: null,
    };
}

/** Run `ssh -V` once and classify the installed OpenSSH client. */
export async function detectSshVersion(sshProgram = "ssh"): Promise<SshVersionInfo> {
    const result = await runProcess(sshProgram, ["-V"], { timeoutMs: SSH_VERSION_TIMEOUT_MS });

    if (result.spawnError !== undefined) {
        if (result.spawnError.code === "ENOENT") {
            return parseSshVersion(null);
        }

        return parseSshVersion(result.spawnError.message);
    }

    const combined = `${result.stderr}\n${result.stdout}`.trim();

    if (combined === "") {
        return parseSshVersion("");
    }

    return parseSshVersion(combined);
}

function normalizeFingerprintType(
    keyLineType: string | undefined,
    parenType: string | undefined,
): string {
    if (keyLineType !== undefined && keyLineType !== "") {
        return keyLineType;
    }

    switch ((parenType ?? "").toUpperCase()) {
        case "ED25519":
            return "ssh-ed25519";
        case "RSA":
            return "ssh-rsa";
        case "ECDSA":
            return "ecdsa-sha2-nistp256";
        default:
            return (parenType ?? "unknown").toLowerCase();
    }
}

/**
 * Parse `ssh-keygen -lf` lines (optionally paired with the corresponding `known_hosts` lines) into
 * `{ type, sha256 }` pairs.
 */
export function parseFingerprints(
    keygenLines: readonly string[],
    knownHostsLines?: readonly string[],
): HostKeyFingerprint[] {
    const out: HostKeyFingerprint[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < keygenLines.length; i += 1) {
        const line = keygenLines[i]!.trim();

        if (line === "") {
            continue;
        }

        const shaMatch = /\b(SHA256:[A-Za-z0-9+/=_-]+)\b/.exec(line);

        if (shaMatch === null) {
            continue;
        }

        const parenMatch = /\(([A-Za-z0-9._@-]+)\)\s*$/.exec(line);
        const keyParts = knownHostsLines?.[i]?.trim().split(/\s+/);
        const lineType =
            keyParts !== undefined && keyParts[0] === "@cert-authority"
                ? keyParts[2]
                : keyParts?.[1];
        const type = normalizeFingerprintType(lineType, parenMatch?.[1]);
        const sha256 = shaMatch[1]!;
        const dedupKey = `${type}:${sha256}`;

        if (!seen.has(dedupKey)) {
            seen.add(dedupKey);
            out.push({ type, sha256 });
        }
    }

    return out;
}

/**
 * Build the remote verification command the owner can run on the machine to compare host-key
 * fingerprints out of band.
 */
export function fingerprintCheckCommand(fingerprints: readonly HostKeyFingerprint[]): string {
    const commands: string[] = [];
    const seen = new Set<string>();

    for (const fp of fingerprints) {
        let file: string;

        if (fp.type.includes("ed25519")) {
            file = "/etc/ssh/ssh_host_ed25519_key.pub";
        } else if (fp.type.includes("ecdsa")) {
            file = "/etc/ssh/ssh_host_ecdsa_key.pub";
        } else if (fp.type.includes("rsa")) {
            file = "/etc/ssh/ssh_host_rsa_key.pub";
        } else {
            file = "/etc/ssh/ssh_host_*_key.pub";
        }

        if (!seen.has(file)) {
            seen.add(file);
            commands.push(`ssh-keygen -lf ${file}`);
        }
    }

    if (commands.length === 0) {
        return "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub";
    }

    return commands.join(" && ");
}

function globToRegExp(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const regexBody = escaped.replaceAll("*", ".*").replaceAll("?", ".");

    return new RegExp(`^${regexBody}$`);
}

function matchesPatternList(patternList: string, alias: string): boolean {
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

/**
 * Compute SHA-256 fingerprints for every trusted key (plain or `@cert-authority`) matching `alias`
 * in `knownHostsFile`, using `ssh-keygen -lf -`.
 */
export async function fingerprintsForKnownHosts(
    knownHostsFile: string,
    alias: string,
): Promise<HostKeyFingerprint[]> {
    if (!existsSync(knownHostsFile)) {
        return [];
    }

    let text: string;

    try {
        text = readFileSync(knownHostsFile, "utf8");
    } catch {
        return [];
    }

    const originalLines: string[] = [];
    const keygenInput: string[] = [];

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

            if (
                patternList !== undefined &&
                parts.length >= 4 &&
                matchesPatternList(patternList, alias)
            ) {
                originalLines.push(line);
                // Strip the `@cert-authority` marker so ssh-keygen reads `<host> <type> <key>`.
                keygenInput.push(parts.slice(1).join(" "));
            }

            continue;
        }

        if (first.startsWith("@")) {
            continue;
        }

        if (parts.length >= 3 && matchesPatternList(first, alias)) {
            originalLines.push(line);
            keygenInput.push(line);
        }
    }

    if (keygenInput.length === 0) {
        return [];
    }

    const result = await runProcess("ssh-keygen", ["-lf", "-"], {
        timeoutMs: SSH_KEYGEN_TIMEOUT_MS,
        stdin: `${keygenInput.join("\n")}\n`,
    });

    if (result.code !== 0 || result.stdout.trim() === "") {
        return [];
    }

    const outLines = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");

    return parseFingerprints(outLines, originalLines);
}

/**
 * Inspect an alias from the owner's SSH configuration via `ssh -G -- <alias>` (or `-F <configFile>`
 * in tests) and return only the five rule-10 fields plus `needsUserConfig`. Never writes anything.
 */
export async function importSshConfig(
    alias: unknown,
    options?: {
        readonly ssh?: string;
        readonly configFile?: string;
        readonly signal?: AbortSignal;
        readonly redact?: (text: string) => string;
    },
): Promise<ImportedSshConfig> {
    if (typeof alias !== "string") {
        throw new HttpError(400, "Alias must be text.");
    }

    let checkedAlias: string;

    try {
        checkedAlias = validateAlias(alias);
    } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }

    const sshProgram = options?.ssh ?? "ssh";
    const args =
        options?.configFile === undefined
            ? ["-G", "--", checkedAlias]
            : ["-F", options.configFile, "-G", "--", checkedAlias];

    const result = await runProcess(sshProgram, args, {
        timeoutMs: SSH_IMPORT_TIMEOUT_MS,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });

    if (result.spawnError !== undefined) {
        throw new HttpError(
            500,
            cleanRemoteText(`Could not run ssh: ${result.spawnError.message}`, options?.redact),
        );
    }

    if (result.code !== 0) {
        const detail = cleanRemoteText(
            result.stderr || result.stdout || "ssh -G failed",
            options?.redact,
        );

        throw new HttpError(400, detail === "" ? "Could not inspect SSH config alias." : detail);
    }

    let host: string | undefined;
    let user: string | undefined;
    let port: number | undefined;
    let identityFile: string | undefined;
    let proxyJump: string | undefined;
    let needsUserConfig = false;

    for (const rawLine of result.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();

        if (line === "") {
            continue;
        }

        const space = line.indexOf(" ");

        if (space === -1) {
            continue;
        }

        const key = line.slice(0, space).toLowerCase();
        const value = line.slice(space + 1).trim();

        if (value === "") {
            continue;
        }

        if (key === "hostname" && host === undefined) {
            host = isIPv6(value) ? `[${value}]` : value;
        } else if (key === "user" && user === undefined) {
            user = value;
        } else if (key === "port" && port === undefined) {
            const parsed = Number(value);

            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
                port = parsed;
            }
        } else if (key === "identityfile" && identityFile === undefined) {
            if (!DEFAULT_IDENTITY_FILE.test(value)) {
                identityFile = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
            }
        } else if (key === "proxyjump" && proxyJump === undefined) {
            if (value.toLowerCase() !== "none") {
                proxyJump = value;
            }
        } else if (key === "proxycommand") {
            if (value.toLowerCase() !== "none") {
                needsUserConfig = true;
            }
        }
    }

    return {
        ...(host === undefined ? {} : { host }),
        ...(user === undefined ? {} : { user }),
        ...(port === undefined ? {} : { port }),
        ...(identityFile === undefined ? {} : { identityFile }),
        ...(proxyJump === undefined ? {} : { proxyJump }),
        needsUserConfig,
    };
}

/**
 * Validate a pasted SSH public key line (`<type> <base64> [comment]`) using the same key-type and
 * base64 rules as `@earendil-works/pi-env`.
 */
export function parsePublicKeyLine(rawLine: unknown): ParsedPublicKey {
    if (typeof rawLine !== "string") {
        throw new HttpError(400, "CA public key line must be text.");
    }

    const trimmed = rawLine.trim();

    if (
        trimmed === "" ||
        trimmed.length > MAX_PUBLIC_KEY_LINE_CHARS ||
        CONTROL_CHARS.test(trimmed)
    ) {
        throw new HttpError(400, "CA public key must be a single line without control characters.");
    }

    const parts = trimmed.split(/\s+/);
    const type = parts[0];
    const key = parts[1];

    if (
        type === undefined ||
        key === undefined ||
        !SSH_KEY_TYPE_PATTERN.test(type) ||
        !SSH_KEY_BASE64_PATTERN.test(key) ||
        key.length < 16
    ) {
        throw new HttpError(400, "Expected a public key line in '<type> <base64> [comment]' form.");
    }

    return { type, key };
}

/**
 * Validate a pasted CA public key line and compute its SHA-256 fingerprint via `ssh-keygen -lf -`.
 */
export async function inspectCertAuthorityLine(
    rawLine: unknown,
    options?: { readonly signal?: AbortSignal },
): Promise<InspectedCertAuthority> {
    const { type, key } = parsePublicKeyLine(rawLine);
    const result = await runProcess("ssh-keygen", ["-lf", "-"], {
        timeoutMs: SSH_KEYGEN_TIMEOUT_MS,
        stdin: `${type} ${key}\n`,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });

    if (result.spawnError !== undefined) {
        throw new HttpError(500, `Could not run ssh-keygen: ${result.spawnError.message}`);
    }

    if (result.code !== 0 || result.stdout.trim() === "") {
        throw new HttpError(400, "Not a valid SSH public key.");
    }

    const outLines = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
    const fingerprints = parseFingerprints(outLines, [`ca ${type} ${key}`]);
    const first = fingerprints[0];

    if (first === undefined) {
        throw new HttpError(400, "Could not compute SHA-256 fingerprint for this public key.");
    }

    return {
        type,
        key,
        fingerprint: first.sha256,
    };
}

/**
 * Look up plain host keys for `host` (and optional non-22 `port`) in the owner's `known_hosts`
 * file using `ssh-keygen -F <host> -f <file>` (handles hashed host names without connecting).
 * Rewrites matching plain lines for `alias` and skips markers (`@revoked`, `@cert-authority`).
 */
export async function lookupUserKnownHosts(
    host: string,
    port: number | undefined,
    alias: string,
    options?: {
        readonly knownHostsFile?: string;
        readonly signal?: AbortSignal;
    },
): Promise<UserKnownHostsLookup> {
    const file = options?.knownHostsFile ?? join(homedir(), ".ssh", "known_hosts");

    if (!existsSync(file)) {
        throw new HttpError(404, "No matching host keys were found in your known_hosts file.");
    }

    const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const lookupTarget = port !== undefined && port !== 22 ? `[${bareHost}]:${port}` : bareHost;
    const result = await runProcess("ssh-keygen", ["-F", lookupTarget, "-f", file], {
        timeoutMs: SSH_KEYGEN_TIMEOUT_MS,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });

    if (result.spawnError !== undefined) {
        throw new HttpError(500, `Could not run ssh-keygen: ${result.spawnError.message}`);
    }

    const rewritten: string[] = [];
    const seen = new Set<string>();

    if (result.code === 0 && result.stdout.trim() !== "") {
        for (const raw of result.stdout.split(/\r?\n/)) {
            const line = raw.trim();

            if (line === "" || line.startsWith("#") || line.startsWith("@")) {
                continue;
            }

            const parts = line.split(/\s+/);
            const type = parts[1];
            const key = parts[2];

            if (
                type === undefined ||
                key === undefined ||
                !SSH_KEY_TYPE_PATTERN.test(type) ||
                !SSH_KEY_BASE64_PATTERN.test(key)
            ) {
                continue;
            }

            const dedup = `${type}:${key}`;

            if (!seen.has(dedup)) {
                seen.add(dedup);
                rewritten.push(`${alias} ${type} ${key}`);
            }
        }
    }

    if (rewritten.length === 0) {
        throw new HttpError(404, "No matching host keys were found in your known_hosts file.");
    }

    const fpResult = await runProcess("ssh-keygen", ["-lf", "-"], {
        timeoutMs: SSH_KEYGEN_TIMEOUT_MS,
        stdin: `${rewritten.join("\n")}\n`,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });

    if (fpResult.code !== 0 || fpResult.stdout.trim() === "") {
        throw new HttpError(400, "Could not read fingerprints for the matched host keys.");
    }

    const outLines = fpResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
    const fingerprints = parseFingerprints(outLines, rewritten);

    return {
        lines: rewritten,
        fingerprints,
    };
}
