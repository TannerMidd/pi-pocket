/**
 * Shared atomic private file storage, serialized write queue, and display-name checks for the
 * `remote-machines` module (`pockets.ts`, `registry.ts`, `connections.ts`).
 */
import { randomBytes } from "node:crypto";
import {
    chmodSync,
    constants as fsConstants,
    lstatSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { chmod, copyFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Maximum Unicode code point length of a machine or Pi Pocket display name. */
export const MAX_NAME_LENGTH = 60;

/** Control, line/paragraph separator, and bidirectional control characters. */
export const FORBIDDEN_TEXT = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

/**
 * Validate a one-line display name (1 to 60 Unicode code points, no control or direction
 * characters). When `fallback` is supplied and `value` is omitted or blank, returns the fallback
 * truncated to 60 code points.
 */
export function checkDisplayName(value: unknown, fallback?: string): string {
    if (value === undefined || value === null) {
        if (fallback !== undefined && fallback !== "") {
            return [...fallback].slice(0, MAX_NAME_LENGTH).join("");
        }

        throw new Error(`Name must be 1 to ${MAX_NAME_LENGTH} characters.`);
    }

    if (typeof value !== "string") {
        throw new Error("Name must be text.");
    }

    if (FORBIDDEN_TEXT.test(value)) {
        throw new Error("Name must be on one line without control or direction characters.");
    }

    const trimmed = value.trim();

    if (trimmed === "") {
        if (fallback !== undefined && fallback !== "") {
            return [...fallback].slice(0, MAX_NAME_LENGTH).join("");
        }

        throw new Error(`Name must be 1 to ${MAX_NAME_LENGTH} characters.`);
    }

    if ([...trimmed].length > MAX_NAME_LENGTH) {
        throw new Error(`Name must be 1 to ${MAX_NAME_LENGTH} characters.`);
    }

    return trimmed;
}

/** Ensure `dir` exists with mode 0700 (including tightening a pre-existing folder on POSIX). */
export function ensurePrivateDirSync(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    if (process.platform !== "win32") {
        chmodSync(dir, 0o700);
    }
}

/** Async variant of `ensurePrivateDirSync`. */
export async function ensurePrivateDir(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });

    if (process.platform !== "win32") {
        await chmod(dir, 0o700);
    }
}

/**
 * Write `content` atomically to `filePath` (0600 temp file in a 0700 folder, renamed into place).
 */
export function writePrivateFileSync(filePath: string, content: string): void {
    ensurePrivateDirSync(dirname(filePath));

    const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;

    writeFileSync(tmpPath, content, { mode: 0o600, flag: "wx" });

    try {
        if (process.platform !== "win32") {
            chmodSync(tmpPath, 0o600);
        }

        renameSync(tmpPath, filePath);
    } catch (error) {
        rmSync(tmpPath, { force: true });

        throw error;
    }
}

/**
 * Write `content` atomically to `filePath` (0600 temp file in a 0700 folder, renamed into place).
 * When `preserveDamaged` is true, copies an existing regular `filePath` once to `damagedFile`
 * (default `${filePath}.damaged`) with mode 0600 before replacing it.
 */
export async function writePrivateFile(
    filePath: string,
    content: string,
    options?: { readonly preserveDamaged?: boolean; readonly damagedFile?: string },
): Promise<void> {
    await ensurePrivateDir(dirname(filePath));

    if (options?.preserveDamaged === true) {
        const damagedFile = options.damagedFile ?? `${filePath}.damaged`;

        try {
            const stat = lstatSync(filePath);

            if (stat.isFile()) {
                await copyFile(filePath, damagedFile, fsConstants.COPYFILE_EXCL);

                if (process.platform !== "win32") {
                    await chmod(damagedFile, 0o600);
                }
            }
        } catch {
            // Already preserved once, or the damaged file is no longer a regular file.
        }
    }

    const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;

    try {
        await writeFile(tmpPath, content, { mode: 0o600, flag: "wx" });

        if (process.platform !== "win32") {
            await chmod(tmpPath, 0o600);
        }

        await rename(tmpPath, filePath);
    } catch (error) {
        await unlink(tmpPath).catch(() => {});

        throw error;
    }
}

export type ReadPrivateJsonResult =
    | { readonly kind: "missing" }
    | { readonly kind: "damaged" }
    | { readonly kind: "ok"; readonly data: unknown };

/** Read and UTF-8/JSON-parse a regular file without following symlinks. */
export function readPrivateJsonSync(filePath: string): ReadPrivateJsonResult {
    let stat;

    try {
        stat = lstatSync(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return { kind: "missing" };
        }

        return { kind: "damaged" };
    }

    if (!stat.isFile()) {
        return { kind: "damaged" };
    }

    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(filePath));

        return { kind: "ok", data: JSON.parse(text) as unknown };
    } catch {
        return { kind: "damaged" };
    }
}

/**
 * The changes under way, by file, for the whole process: a module that loads again makes new stores while a request
 * of the old ones can still write, and all must take their turn at the one file.
 */
function tails(): Map<string, Promise<void>> {
    const key = Symbol.for("pocket-remote.store.writes");
    const scope = globalThis as Record<symbol, unknown>;

    return (scope[key] ??= new Map<string, Promise<void>>()) as Map<string, Promise<void>>;
}

/**
 * One read-modify-write at a time for a file, also from another queue of the same file (the module loaded again).
 */
export class SerialQueue {
    readonly #file: string;

    constructor(file: string) {
        this.#file = file;
    }

    enqueue<T>(work: () => Promise<T>): Promise<T> {
        const all = tails();
        const next = (all.get(this.#file) ?? Promise.resolve()).then(work);
        const settled = next.then(
            () => {},
            () => {},
        );

        all.set(this.#file, settled);
        void settled.then(() => {
            if (all.get(this.#file) === settled) {
                all.delete(this.#file);
            }
        });

        return next;
    }

    async drain(): Promise<void> {
        await (tails().get(this.#file) ?? Promise.resolve());
    }
}
