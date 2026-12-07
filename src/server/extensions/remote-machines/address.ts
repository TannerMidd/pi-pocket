/**
 * Pure canonical SSH workspace address parser, formatter, and display-path helper (security rule 9).
 *
 * Canonical form: `ssh://<machine-id>/<absolute path>`.
 * - POSIX paths keep their leading `/` (`ssh://dev/srv/app` → `/srv/app`, `ssh://dev//` → `/`).
 * - Windows drive paths use `/` in the URI (`ssh://win/C:/repo` → `C:/repo`) and backslashes in
 *   `displayPath` (`C:\repo`).
 * - Paths are kept verbatim with no percent decoding.
 */
import { HttpError } from "../../errors.ts";
import { MACHINE_ID } from "./ssh-config.ts";

/** Exact lowercase URI prefix for SSH workspace addresses. */
export const SSH_SCHEME_PREFIX = "ssh://";

/** Maximum length in UTF-16 code units of a remote path in an SSH workspace address. */
export const MAX_REMOTE_PATH_LENGTH = 4096;

/** ASCII control characters and Unicode line/paragraph separators refused in addresses. */
const CONTROL_CHARS = /[\p{Cc}\u2028\u2029]/u;

/** Windows absolute drive path with `/` or `\` separator (e.g. `C:/repo` or `C:\repo`). */
const WINDOWS_DRIVE_URI_PATH = /^[A-Za-z]:\//;
const WINDOWS_DRIVE_RAW_PATH = /^[A-Za-z]:[\\/]/;

/** Parsed SSH workspace address. */
export interface RemoteAddress {
    readonly id: string;
    readonly path: string;
}

/** Validation failure for SSH workspace addresses, carrying HTTP status 400. */
export class RemoteAddressError extends HttpError {
    override readonly status: 400 = 400;

    constructor(message: string) {
        super(400, message);
        this.name = "RemoteAddressError";
    }
}

/**
 * Parse a canonical `ssh://<machine-id>/<absolute path>` address verbatim (no percent decoding).
 *
 * Throws `RemoteAddressError` (`status = 400`) for wrong scheme/case, invalid machine id,
 * missing/empty path, control characters, or paths longer than 4096 characters.
 */
export function parseAddress(cwd: string): RemoteAddress {
    if (typeof cwd !== "string") {
        throw new RemoteAddressError("SSH workspace address must be text.");
    }

    if (!cwd.startsWith(SSH_SCHEME_PREFIX)) {
        throw new RemoteAddressError('SSH workspace address must start with "ssh://".');
    }

    if (CONTROL_CHARS.test(cwd)) {
        throw new RemoteAddressError(
            "SSH workspace address must not contain control characters or line breaks.",
        );
    }

    const afterPrefix = cwd.slice(SSH_SCHEME_PREFIX.length);
    const slash = afterPrefix.indexOf("/");

    if (slash === -1) {
        throw new RemoteAddressError(
            "SSH workspace address must include a remote folder path (ssh://<machine-id>/<path>).",
        );
    }

    const id = afterPrefix.slice(0, slash);

    if (!MACHINE_ID.test(id)) {
        throw new RemoteAddressError(
            `Invalid remote machine id in SSH address: ${JSON.stringify(id)}.`,
        );
    }

    const afterSlash = afterPrefix.slice(slash + 1);

    if (afterSlash.length === 0) {
        throw new RemoteAddressError("SSH workspace address must include a non-empty remote path.");
    }

    let path: string;

    if (WINDOWS_DRIVE_URI_PATH.test(afterSlash)) {
        path = afterSlash;
    } else if (afterSlash.startsWith("/")) {
        path = afterSlash;
    } else {
        path = `/${afterSlash}`;
    }

    if (path.length > MAX_REMOTE_PATH_LENGTH) {
        throw new RemoteAddressError(
            `Remote path must be at most ${MAX_REMOTE_PATH_LENGTH} characters.`,
        );
    }

    return { id, path };
}

/**
 * Format a machine id and remote absolute path into its canonical `ssh://<id>/<path>` address.
 *
 * - `/srv/app` → `ssh://dev/srv/app`
 * - `/` → `ssh://dev//`
 * - `C:\repo` or `C:/repo` → `ssh://win/C:/repo`
 */
export function formatAddress(id: string, remotePath: string): string {
    if (typeof id !== "string" || !MACHINE_ID.test(id)) {
        throw new RemoteAddressError(`Invalid remote machine id: ${JSON.stringify(id)}.`);
    }

    if (typeof remotePath !== "string" || remotePath.length === 0) {
        throw new RemoteAddressError("Remote path must be a non-empty absolute path.");
    }

    if (CONTROL_CHARS.test(remotePath)) {
        throw new RemoteAddressError(
            "Remote path must not contain control characters or line breaks.",
        );
    }

    if (remotePath.length > MAX_REMOTE_PATH_LENGTH) {
        throw new RemoteAddressError(
            `Remote path must be at most ${MAX_REMOTE_PATH_LENGTH} characters.`,
        );
    }

    if (WINDOWS_DRIVE_RAW_PATH.test(remotePath)) {
        const normalized = remotePath.replaceAll("\\", "/");

        return `${SSH_SCHEME_PREFIX}${id}/${normalized}`;
    }

    if (remotePath.startsWith("/")) {
        if (remotePath === "/") {
            return `${SSH_SCHEME_PREFIX}${id}//`;
        }

        return `${SSH_SCHEME_PREFIX}${id}${remotePath}`;
    }

    throw new RemoteAddressError(`Remote path must be absolute: ${JSON.stringify(remotePath)}.`);
}

/**
 * Format a remote path for human display and remote-namespace checks (`describe(cwd).displayPath`):
 * POSIX paths are returned unchanged; Windows paths use backslashes (`C:\repo`).
 */
export function displayPath(path: string, platform?: string): string {
    if (platform === "win32" || platform === "windows") {
        return path.replaceAll("/", "\\");
    }

    return path;
}
