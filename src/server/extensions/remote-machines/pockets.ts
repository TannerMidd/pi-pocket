/**
 * The owner's list of other Pi Pockets (peers P0): addresses as bookmarks, checked and stored. Nothing here contacts an
 * address.
 */
import { randomBytes } from "node:crypto";
import { constants as fsConstants, lstatSync, readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Maximum number of listed Pi Pocket addresses. */
export const MAX_POCKETS = 50;
/** Maximum character length of a submitted or stored address. */
export const MAX_ADDRESS_LENGTH = 2048;
/** Maximum Unicode code point length of a Pi Pocket name. */
export const MAX_NAME_LENGTH = 60;
/** Shape of a stored Pi Pocket identifier: 12 lowercase hex characters. */
export const POCKET_ID = /^[a-f0-9]{12}$/;

/** Control, line/paragraph separator, and bidirectional control characters (peers rule 43). */
const FORBIDDEN_TEXT = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
/** Dotted-quad IPv4 loopback (`127.0.0.0/8`), matching WHATWG URL's normalized hostname. */
const IPV4_LOOPBACK =
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** Stored entry shape in `x.pocket-remote/pockets.json`. */
export interface StoredPocket {
    id: string;
    name: string;
    url: string;
    addedAt: number;
}

/** Public entry shape returned by the owner-only routes. */
export interface PocketEntry {
    id: string;
    name: string;
    url: string;
    unencrypted: boolean;
}

interface StoredFile {
    version: 1;
    pockets: StoredPocket[];
}

/** Typed failure for pocket list operations, carrying the HTTP status for routes. */
export class PocketListError extends Error {
    readonly status: 400 | 404 | 409;

    constructor(status: 400 | 404 | 409, message: string) {
        super(message);
        this.name = "PocketListError";
        this.status = status;
    }
}

/**
 * The changes under way, by file, for the whole process: a module that loads again makes a new `PocketList` while a
 * request of the old one can still write, and both must take their turn at the one file.
 */
function queues(): Map<string, Promise<void>> {
    const key = Symbol.for("pocket-remote.pockets.writes");
    const scope = globalThis as Record<symbol, unknown>;

    return (scope[key] ??= new Map<string, Promise<void>>()) as Map<string, Promise<void>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate and normalize a Pi Pocket address.
 *
 * Accepts only `https:` or `http:` URLs with a non-empty host, no credentials, no query string,
 * and no fragment, up to 2048 characters. Returns the normalized `URL.href`.
 */
export function parsePocketAddress(text: unknown): string {
    if (typeof text !== "string") {
        throw new PocketListError(400, "Enter an address for the Pi Pocket.");
    }

    const trimmed = text.trim();

    if (trimmed.length === 0) {
        throw new PocketListError(400, "Enter an address for the Pi Pocket.");
    }

    if (trimmed.length > MAX_ADDRESS_LENGTH) {
        throw new PocketListError(400, `Address must be at most ${MAX_ADDRESS_LENGTH} characters.`);
    }

    if (FORBIDDEN_TEXT.test(trimmed)) {
        throw new PocketListError(400, "Address must be on one line without control characters.");
    }

    let parsed: URL;

    try {
        parsed = new URL(trimmed);
    } catch {
        throw new PocketListError(400, "Enter a valid https:// or http:// address.");
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new PocketListError(400, "Address must start with https:// or http://.");
    }

    if (parsed.hostname === "") {
        throw new PocketListError(400, "Address must include a host name.");
    }

    // Refuse userinfo even when empty (e.g. `https://@host/`), which URL strips from username/password.
    const afterScheme = trimmed.slice(parsed.protocol.length + 2);
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";

    if (parsed.username !== "" || parsed.password !== "" || authority.includes("@")) {
        throw new PocketListError(400, "Address must not include a user name or password.");
    }

    if (parsed.search !== "" || parsed.href.includes("?")) {
        throw new PocketListError(400, "Address must not include a query string.");
    }

    if (parsed.hash !== "" || parsed.href.includes("#")) {
        throw new PocketListError(400, "Address must not include a fragment.");
    }

    if (parsed.href.length > MAX_ADDRESS_LENGTH) {
        throw new PocketListError(400, `Address must be at most ${MAX_ADDRESS_LENGTH} characters.`);
    }

    return parsed.href;
}

/**
 * Validate a display name for a listed Pi Pocket.
 *
 * Empty or omitted falls back to the address's host. Rejects control, line-break, and bidi
 * characters (peers rule 43) and names longer than 60 characters.
 */
export function pocketName(value: unknown, address: string): string {
    if (value !== undefined && value !== null && typeof value !== "string") {
        throw new PocketListError(400, "Name must be text.");
    }

    const raw = value ?? "";

    if (FORBIDDEN_TEXT.test(raw)) {
        throw new PocketListError(
            400,
            "Name must be on one line without control or direction characters.",
        );
    }

    const trimmed = raw.trim();

    if (trimmed === "") {
        const host = new URL(address).host;

        return [...host].slice(0, MAX_NAME_LENGTH).join("");
    }

    if ([...trimmed].length > MAX_NAME_LENGTH) {
        throw new PocketListError(400, `Name must be 1 to ${MAX_NAME_LENGTH} characters.`);
    }

    return trimmed;
}

/** True when `address` uses plain `http:` to a non-loopback host. */
export function isUnencrypted(address: string): boolean {
    const parsed = new URL(address);

    if (parsed.protocol !== "http:") {
        return false;
    }

    const host = parsed.hostname.toLowerCase();

    if (host === "localhost" || host === "[::1]" || host === "::1") {
        return false;
    }

    if (IPV4_LOOPBACK.test(host)) {
        return false;
    }

    return true;
}

function toEntry(stored: StoredPocket): PocketEntry {
    return {
        id: stored.id,
        name: stored.name,
        url: stored.url,
        unencrypted: isUnencrypted(stored.url),
    };
}

/**
 * Persistent list of other Pi Pockets in `<dataDir>/x.pocket-remote/pockets.json`.
 *
 * Never contacts any listed address. Writes are serialized and atomic (0600 temp file renamed into
 * a 0700 folder). A damaged file reads as empty and is preserved once as `pockets.json.damaged`
 * before the next save replaces it.
 */
export class PocketList {
    readonly #folder: string;
    readonly #file: string;
    readonly #damagedFile: string;

    constructor(folder: string) {
        this.#folder = folder;
        this.#file = join(folder, "pockets.json");
        this.#damagedFile = join(folder, "pockets.json.damaged");
    }

    /** List all valid stored Pi Pockets. */
    async list(): Promise<PocketEntry[]> {
        await (queues().get(this.#file) ?? Promise.resolve());

        return this.#read().pockets.map(toEntry);
    }

    /** Add a Pi Pocket address and return its public entry. */
    add(input: { name?: unknown; url: unknown }): Promise<PocketEntry> {
        return this.#enqueue(async () => {
            const url = parsePocketAddress(input.url);
            const name = pocketName(input.name, url);
            const { pockets, damaged } = this.#read();

            if (pockets.some((entry) => entry.url === url)) {
                throw new PocketListError(409, "That Pi Pocket is already listed.");
            }

            if (pockets.length >= MAX_POCKETS) {
                throw new PocketListError(
                    409,
                    `You can list ${MAX_POCKETS} Pi Pockets at most. Remove one first.`,
                );
            }

            const existingIds = new Set(pockets.map((entry) => entry.id));
            let id = randomBytes(6).toString("hex");

            while (existingIds.has(id)) {
                id = randomBytes(6).toString("hex");
            }

            const added: StoredPocket = {
                id,
                name,
                url,
                addedAt: Date.now(),
            };

            await this.#save([...pockets, added], damaged);

            return toEntry(added);
        });
    }

    /** Remove a listed Pi Pocket by id. */
    remove(id: string): Promise<void> {
        return this.#enqueue(async () => {
            if (!POCKET_ID.test(id)) {
                throw new PocketListError(400, "Invalid Pi Pocket id.");
            }

            const { pockets, damaged } = this.#read();
            const next = pockets.filter((entry) => entry.id !== id);

            if (next.length === pockets.length) {
                throw new PocketListError(404, "Pi Pocket not found.");
            }

            await this.#save(next, damaged);
        });
    }

    /** One change at a time for each file, also from another list of the same file (the module loaded again). */
    #enqueue<T>(work: () => Promise<T>): Promise<T> {
        const all = queues();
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

    #read(): { pockets: StoredPocket[]; damaged: boolean } {
        let stat;

        try {
            stat = lstatSync(this.#file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return { pockets: [], damaged: false };
            }

            return { pockets: [], damaged: true };
        }

        if (!stat.isFile()) {
            return { pockets: [], damaged: true };
        }

        let parsed: unknown;

        try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(this.#file));

            parsed = JSON.parse(text) as unknown;
        } catch {
            return { pockets: [], damaged: true };
        }

        if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.pockets)) {
            return { pockets: [], damaged: true };
        }

        const pockets: StoredPocket[] = [];
        const seenIds = new Set<string>();
        const seenUrls = new Set<string>();

        for (const item of parsed.pockets) {
            if (pockets.length >= MAX_POCKETS || !isRecord(item)) {
                continue;
            }

            if (typeof item.id !== "string" || !POCKET_ID.test(item.id) || seenIds.has(item.id)) {
                continue;
            }

            if (typeof item.addedAt !== "number" || !Number.isFinite(item.addedAt)) {
                continue;
            }

            try {
                const url = parsePocketAddress(item.url);

                if (seenUrls.has(url)) {
                    continue;
                }

                const name = pocketName(item.name, url);

                seenIds.add(item.id);
                seenUrls.add(url);
                pockets.push({ id: item.id, name, url, addedAt: item.addedAt });
            } catch {
                // Entry failed validation on read: leave it out.
            }
        }

        return { pockets, damaged: false };
    }

    async #save(pockets: StoredPocket[], preserveDamaged: boolean): Promise<void> {
        await mkdir(this.#folder, { recursive: true, mode: 0o700 });

        if (process.platform !== "win32") {
            await chmod(this.#folder, 0o700);
        }

        if (preserveDamaged) {
            try {
                const stat = lstatSync(this.#file);

                if (stat.isFile()) {
                    await copyFile(this.#file, this.#damagedFile, fsConstants.COPYFILE_EXCL);

                    if (process.platform !== "win32") {
                        await chmod(this.#damagedFile, 0o600);
                    }
                }
            } catch {
                // Already preserved once, or the damaged file is no longer a regular file.
            }
        }

        const payload: StoredFile = { version: 1, pockets };
        const temporary = `${this.#file}.${randomBytes(4).toString("hex")}.tmp`;

        try {
            await writeFile(temporary, `${JSON.stringify(payload, null, 4)}\n`, { mode: 0o600 });

            if (process.platform !== "win32") {
                await chmod(temporary, 0o600);
            }

            await rename(temporary, this.#file);
        } catch (error) {
            await unlink(temporary).catch(() => {});

            throw error;
        }
    }
}
