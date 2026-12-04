/**
 * pocket-tui's sign-ins: one token for each server, in a file only its owner can read (mode 600), in a folder only its
 * owner can open (mode 700). `login` writes it; each run reads it when `PI_POCKET_TOKEN` is not set.
 *
 * On POSIX, both the destination directory and credentials file are verified for private ownership, private mode bits,
 * and non-symlink status before reading or writing, and writes use an unpredictable temp file created exclusively with
 * mode 0600 and atomically renamed into place. On Windows, POSIX mode bits do not apply; privacy relies on the user's
 * `%USERPROFILE%` / `XDG_CONFIG_HOME` NTFS ACLs.
 */
import { randomBytes } from "node:crypto";
import {
    closeSync,
    constants,
    existsSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The file: `$XDG_CONFIG_HOME/pocket-tui/credentials.json`, else `~/.config/pocket-tui/credentials.json`. */
export function credentialsFile(env: NodeJS.ProcessEnv = process.env): string {
    const config = env.XDG_CONFIG_HOME || join(homedir(), ".config");

    return join(config, "pocket-tui", "credentials.json");
}

/** Non-secret profile file beside `credentials.json` for per-origin settings such as explicit HTTP consent (finding 45). */
export function profileFile(env: NodeJS.ProcessEnv = process.env): string {
    const config = env.XDG_CONFIG_HOME || join(homedir(), ".config");

    return join(config, "pocket-tui", "profile.json");
}

/** The form a server takes as a key: its origin, so `http://host:8899/` and `http://host:8899` are one. */
export function serverKey(url: string): string {
    return new URL(url).origin;
}

type Saved = { servers: Record<string, { token: string; savedAt: number }>; last?: string };
type ProfileData = {
    insecureHttpOrigins?: Record<string, { allowedAt: number }>;
};

/** Verify that `path` is a private, non-symlink directory or regular file owned by the current user (POSIX). */
function verifyPrivatePath(path: string, kind: "dir" | "file"): void {
    const stat = lstatSync(path);
    const label = kind === "dir" ? "directory" : "file";

    if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to use symlinked credentials ${label}: ${path}`);
    }

    if (kind === "dir" ? !stat.isDirectory() : !stat.isFile()) {
        throw new Error(
            kind === "dir"
                ? `Credentials directory path is not a directory: ${path}`
                : `Credentials path is not a regular file: ${path}`,
        );
    }

    if (process.platform === "win32") {
        return;
    }

    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
        throw new Error(`Credentials ${label} ${path} is not owned by the current user.`);
    }

    if ((stat.mode & 0o077) !== 0) {
        throw new Error(
            kind === "dir"
                ? `Credentials directory ${path} is accessible by group or others. Run: chmod 700 ${path}`
                : `${path} can be read by others. Run: chmod 600 ${path}`,
        );
    }
}

const verifyPrivateDir = (dir: string) => verifyPrivatePath(dir, "dir");
const verifyPrivateFile = (file: string) => verifyPrivatePath(file, "file");

function read(file: string): Saved {
    const dir = dirname(file);

    if (!existsSync(file)) {
        return { servers: {} };
    }

    verifyPrivateDir(dir);
    verifyPrivateFile(file);

    const data = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;

    return { servers: data.servers ?? {}, ...(data.last === undefined ? {} : { last: data.last }) };
}

function writePrivateJson(file: string, tempPrefix: string, data: unknown): void {
    const dir = dirname(file);

    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    verifyPrivateDir(dir);

    if (existsSync(file)) {
        verifyPrivateFile(file);
    }

    const temporary = join(
        dir,
        `.${tempPrefix}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const payload = `${JSON.stringify(data, null, 4)}\n`;
    const flags =
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

    let fd: number | undefined;

    try {
        // Exclusive creation with mode 0600 guarantees the file is never written into a pre-existing or shared file.
        fd = openSync(temporary, flags, 0o600);
        writeFileSync(fd, payload, "utf8");
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(temporary, file);
    } catch (error) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // Best-effort close.
            }
        }

        try {
            unlinkSync(temporary);
        } catch {
            // Best-effort temp cleanup.
        }

        throw error;
    }
}

/** The token saved for `url`, if any. */
export function savedToken(url: string, file = credentialsFile()): string | undefined {
    return read(file).servers[serverKey(url)]?.token;
}

/** The server the last `login` was for, if any: a run with no `--url` uses it. */
export function lastServer(file = credentialsFile()): string | undefined {
    return read(file).last;
}

/** Save `token` for `url`, which becomes the server a run uses when none is named. */
export function saveToken(url: string, token: string, file = credentialsFile()): void {
    const dir = dirname(file);

    if (existsSync(dir)) {
        verifyPrivateDir(dir);
    }

    const data = read(file);
    const key = serverKey(url);

    data.servers[key] = { token, savedAt: Date.now() };
    data.last = key;
    writePrivateJson(file, "credentials", data);
}

/** Forget the token for `url`. True when there was one. */
export function forgetToken(url: string, file = credentialsFile()): boolean {
    const data = read(file);
    const key = serverKey(url);

    if (data.servers[key] === undefined) {
        return false;
    }

    delete data.servers[key];

    if (data.last === key) {
        delete data.last;
    }

    writePrivateJson(file, "credentials", data);

    return true;
}

function readProfile(file: string): ProfileData {
    if (!existsSync(file)) {
        return {};
    }

    const dir = dirname(file);

    verifyPrivateDir(dir);
    verifyPrivateFile(file);

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ProfileData>;

        return {
            ...(parsed.insecureHttpOrigins !== undefined &&
            parsed.insecureHttpOrigins !== null &&
            typeof parsed.insecureHttpOrigins === "object" &&
            !Array.isArray(parsed.insecureHttpOrigins)
                ? { insecureHttpOrigins: parsed.insecureHttpOrigins }
                : {}),
        };
    } catch {
        return {};
    }
}

function isValidHttpConsent(record: unknown): boolean {
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
        return false;
    }

    const { allowedAt } = record as { allowedAt?: unknown };

    return typeof allowedAt === "number" && Number.isFinite(allowedAt) && allowedAt > 0;
}

/**
 * Whether explicit `--allow-insecure-http` consent was stored for `url`'s canonical origin in the non-secret
 * profile (findings 45 & 74: requires a valid grant object with positive `allowedAt`; fails closed otherwise).
 */
export function isInsecureHttpAllowedForOrigin(url: string, file = profileFile()): boolean {
    let key: string;

    try {
        const parsed = new URL(url);

        if (parsed.protocol !== "http:") {
            return false;
        }

        key = parsed.origin;
    } catch {
        return false;
    }

    try {
        return isValidHttpConsent(readProfile(file).insecureHttpOrigins?.[key]);
    } catch {
        return false;
    }
}

/** Record explicit `--allow-insecure-http` consent strictly for `url`'s canonical origin in the non-secret profile. */
export function allowInsecureHttpForOrigin(url: string, file = profileFile()): void {
    const parsed = new URL(url);

    if (parsed.protocol !== "http:") {
        return;
    }

    const data = readProfile(file);
    const origins = { ...(data.insecureHttpOrigins ?? {}) };

    origins[parsed.origin] = { allowedAt: Date.now() };
    writePrivateJson(file, "profile", { ...data, insecureHttpOrigins: origins });
}

/** Remove stored insecure-HTTP consent for `url`'s canonical origin (called on logout). */
export function forgetInsecureHttpForOrigin(url: string, file = profileFile()): boolean {
    let key: string;

    try {
        key = serverKey(url);
    } catch {
        return false;
    }

    if (!existsSync(file)) {
        return false;
    }

    const data = readProfile(file);

    if (data.insecureHttpOrigins?.[key] === undefined) {
        return false;
    }

    const origins = { ...data.insecureHttpOrigins };

    delete origins[key];
    writePrivateJson(file, "profile", { ...data, insecureHttpOrigins: origins });

    return true;
}
