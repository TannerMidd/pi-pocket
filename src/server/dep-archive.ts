/**
 * Strict tar reading for machine builds: an npm tarball or a `git archive` of one commit, read as data into memory.
 * Only regular files and folders are kept. A link, a device, a FIFO, or a path that climbs out is refused, and so is an
 * archive past its caps (design §3, "Archive, workdir, & output size caps").
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { HttpError } from "./errors.ts";

const MiB = 1024 * 1024;

/** The caps of one archive. */
export const ARCHIVE_LIMITS = {
    /** A downloaded tarball or git archive, compressed. */
    compressed: 64 * MiB,
    /** Its bytes once expanded. */
    expanded: 256 * MiB,
    /** Regular files in it. */
    files: 4096,
} as const;

const bad = (message: string) => new HttpError(400, message);

/** Files by their path inside the archive (`/` separators, no leading folder). */
export type ArchiveFiles = Map<string, Buffer>;

function octal(field: Buffer, what: string): number {
    const text = field
        .toString("latin1")
        .replace(/[\0 ]+$/, "")
        .trim();

    if (text === "") {
        return 0;
    }

    if (!/^[0-7]+$/.test(text)) {
        throw bad(`${what}: a tar header has a damaged number.`);
    }

    return parseInt(text, 8);
}

const cString = (field: Buffer) => {
    const end = field.indexOf(0);

    return field.toString("utf8", 0, end === -1 ? field.length : end);
};

/** The `key=value` records of a PAX header. */
function paxRecords(body: Buffer, what: string): Map<string, string> {
    const records = new Map<string, string>();
    let at = 0;

    while (at < body.length) {
        const space = body.indexOf(0x20, at);
        const length = space === -1 ? NaN : Number(body.toString("latin1", at, space));

        if (!Number.isSafeInteger(length) || length <= 0 || at + length > body.length) {
            throw bad(`${what}: a PAX header is damaged.`);
        }

        const record = body.toString("utf8", space + 1, at + length - 1);
        const equals = record.indexOf("=");

        if (equals <= 0) {
            throw bad(`${what}: a PAX header is damaged.`);
        }

        records.set(record.slice(0, equals), record.slice(equals + 1));
        at += length;
    }

    return records;
}

/** A path inside the archive, checked part by part. Undefined for the archive's own top folder. */
function cleanPath(raw: string, stripFirst: boolean, what: string): string | undefined {
    const refuse = () => bad(`${what}: the archive has an unsafe path ${JSON.stringify(raw)}.`);

    if (raw.length > 1024 || raw.startsWith("/") || /[\\\0-\x1f\x7f]/.test(raw)) {
        throw refuse();
    }

    const parts = raw.replace(/^\.\//, "").split("/");

    if (parts.at(-1) === "") {
        parts.pop();
    }

    if (stripFirst) {
        parts.shift();
    }

    if (parts.length === 0) {
        return undefined;
    }

    for (const part of parts) {
        if (part === "" || part === "." || part === ".." || part.length > 255) {
            throw refuse();
        }
    }

    return parts.join("/");
}

/**
 * Read a tar archive (gzipped when `gzipped`) into memory. `stripFirst` drops the top folder that npm tarballs have
 * (`package/`). Throws an `HttpError` (400) for anything but regular files and folders, or past `ARCHIVE_LIMITS`.
 */
export async function readArchive(
    bytes: Uint8Array,
    options: { gzipped: boolean; stripFirst: boolean; what: string },
): Promise<ArchiveFiles> {
    const { what } = options;

    if (bytes.length > ARCHIVE_LIMITS.compressed) {
        throw bad(`${what} is larger than ${ARCHIVE_LIMITS.compressed} bytes.`);
    }

    // Tar headers and padding count too: give them a little room over the cap of the files' bytes.
    const maxOutputLength = ARCHIVE_LIMITS.expanded + 16 * MiB;
    const tar: Buffer = options.gzipped
        ? await promisify(gunzip)(bytes, { maxOutputLength }).catch((error: unknown) => {
              throw (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE"
                  ? bad(`${what} expands past ${ARCHIVE_LIMITS.expanded} bytes.`)
                  : bad(`${what} is not a valid gzip file.`);
          })
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const files: ArchiveFiles = new Map();
    const folded = new Map<string, string>();
    const folders = new Set<string>();
    let expanded = 0;
    let nextPath: string | undefined;
    let nextSize: number | undefined;
    let at = 0;

    const claim = (path: string, folder: boolean) => {
        const key = path.toLowerCase();
        const before = folded.get(key);

        if (before !== undefined && (!folder || !folders.has(key))) {
            throw bad(
                `${what}: the archive has ${path} twice, or two paths that differ by case only.`,
            );
        }

        folded.set(key, path);

        if (folder) {
            folders.add(key);
        }

        // A file may not also be a folder of another file.
        const parts = key.split("/");

        for (let depth = 1; depth < parts.length; depth++) {
            const parent = parts.slice(0, depth).join("/");

            if (folded.has(parent) && !folders.has(parent)) {
                throw bad(`${what}: ${path} is inside a file.`);
            }

            folded.set(parent, parent);
            folders.add(parent);
        }
    };

    while (at + 512 <= tar.length) {
        const header = tar.subarray(at, at + 512);

        if (header.every((byte) => byte === 0)) {
            return files;
        }

        const sum = header.reduce((n, byte, i) => n + (i >= 148 && i < 156 ? 32 : byte), 0);

        if (sum !== octal(header.subarray(148, 156), what)) {
            throw bad(`${what}: a tar header fails its checksum.`);
        }

        const magic = header.toString("latin1", 257, 262);

        if (magic !== "ustar") {
            throw bad(`${what}: only ustar archives are read.`);
        }

        const type = String.fromCharCode(header[156] || 48);
        const size = nextSize ?? octal(header.subarray(124, 136), what);
        const body = at + 512;

        if (size > tar.length - body) {
            throw bad(`${what}: the archive ends inside a file.`);
        }

        const data = tar.subarray(body, body + size);

        at = body + Math.ceil(size / 512) * 512;

        if (type === "x" || type === "g") {
            const records = paxRecords(data, what);

            if (records.has("linkpath")) {
                throw bad(`${what}: the archive has a link. Links are not followed.`);
            }

            if (type === "x") {
                nextPath = records.get("path") ?? nextPath;

                const declared = records.get("size");

                nextSize = declared === undefined ? undefined : Number(declared);
            }

            continue;
        }

        if (type === "L") {
            nextPath = cString(data);
            continue;
        }

        const prefix = cString(header.subarray(345, 500));
        const raw = nextPath ?? (prefix ? `${prefix}/` : "") + cString(header.subarray(0, 100));

        nextPath = undefined;
        nextSize = undefined;

        if (type === "1" || type === "2" || type === "K") {
            throw bad(`${what}: ${raw} is a link. Links are not followed.`);
        }

        if (type === "5") {
            const path = cleanPath(raw, options.stripFirst, what);

            if (path !== undefined) {
                claim(path, true);
            }

            continue;
        }

        if (type !== "0" && type !== "7") {
            throw bad(`${what}: ${raw} is not a regular file (tar type ${type}).`);
        }

        const path = cleanPath(raw, options.stripFirst, what);

        if (path === undefined) {
            throw bad(`${what}: the archive has a file with no name.`);
        }

        claim(path, false);
        expanded += size;

        if (files.size >= ARCHIVE_LIMITS.files) {
            throw bad(`${what} has more than ${ARCHIVE_LIMITS.files} files.`);
        }

        if (expanded > ARCHIVE_LIMITS.expanded) {
            throw bad(`${what} expands past ${ARCHIVE_LIMITS.expanded} bytes.`);
        }

        files.set(path, data);
    }

    throw bad(`${what}: the archive has no end.`);
}

/** Write `files` under `root` (a new private folder), never over a file that is there. */
export function writeTree(root: string, files: ReadonlyMap<string, Uint8Array>): void {
    for (const [path, bytes] of files) {
        const target = join(root, ...path.split("/"));

        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });

        const fd = openSync(target, "wx", 0o600);

        try {
            writeSync(fd, bytes);
        } finally {
            closeSync(fd);
        }
    }
}
