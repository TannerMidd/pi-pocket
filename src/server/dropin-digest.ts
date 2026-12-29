/**
 * What the owner turns on, as one digest: a drop-in's code as it is on disk. It is taken when the card shows, and again
 * at the tap, so that other code cannot take its place in between (`customizations.ts`).
 *
 * It covers `<name>.ts`; the files beside it with its name (`<name>.js`, `<name>.css`); the code and web files in
 * `<name>/`; and the shared helpers (`_*.ts`). As the browser module's version does (`extension-web.ts`), it leaves out
 * hidden files, `node_modules`, links, and other files, such as a log the module writes. A drop-in that names code
 * outside of it (a relative or absolute import, a `web.client`) is refused, a link too. Only the types that Pi Pocket
 * links there (`_pocket.d.ts`) may be named, by an `import type`, which runs nothing. What it cannot know: a package the
 * code imports, an import that the code hides or puts together while it runs, and what it reads or fetches then.
 */
import { createHash } from "node:crypto";
import { closeSync, type Dirent, fstatSync, lstatSync, readdirSync, readSync } from "node:fs";
import { extname, join, posix } from "node:path";
import { HttpError } from "./errors.ts";
import { MAX_FILES, MAX_FOLDERS, WEB_FILE_TYPES } from "./extension-web.ts";
import { openNoFollowSync } from "./no-follow.ts";

const CODE = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const CHUNK = 64 * 1024;
/** The end of a chunk that is read again with the next one, so that an import on the edge is seen whole. */
const OVERLAP = 1024;
/** `import … from "x"`, `import("x")`, `require("x")`, and `new URL("x", …)`. */
const SPECIFIER =
    /\b(?:from|import|require|new\s+URL)\s*\(?\s*(["'`])((?:\.{0,2}\/|file:)[^"'`\n]*)\1/g;
/** What stands before the specifier of an import that Node leaves out. */
const TYPES_ONLY = /\b(?:import|export)\s+type\b[^;"'`]*$/;
/** Pi Pocket's own types, a link or a copy that it makes in the drop-in folder (`linkTypes` in `reload.ts`). */
const TYPES = "_pocket.d.ts";
const CLIENT = /\.client\(\s*(["'`])([^"'`\n]+)\1/g;

const refuse = (message: string) => new HttpError(409, message);

/** The digest of the drop-in `file` (`desk.ts`) in `directory`. Throws, in words for Pi, for one it cannot cover. */
export function dropInDigest(directory: string, file: string): string {
    const name = file.slice(0, -".ts".length);
    const files: string[] = [];
    let folders = 0;

    const entries = (path: string): Dirent[] =>
        readdirSync(join(directory, path), { withFileTypes: true }).sort((a, b) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );

    const walk = (folder: string) => {
        if (++folders > MAX_FOLDERS) {
            throw refuse(`${name}/ has more than ${MAX_FOLDERS} folders`);
        }

        for (const entry of entries(folder)) {
            const path = `${folder}/${entry.name}`;

            if (entry.name.startsWith(".") || entry.name === "node_modules") {
                continue;
            }

            if (entry.isDirectory()) {
                walk(path);
            } else if (entry.isFile() && counts(entry.name)) {
                files.push(path);
            }
        }
    };

    for (const entry of entries("")) {
        const own = entry.name === file || entry.name === name;

        if (own && entry.isSymbolicLink()) {
            throw refuse(`${entry.name} is a link: put the file or folder itself in the folder`);
        }

        if (entry.name === name && entry.isDirectory()) {
            walk(name);
        } else if (
            entry.isFile() &&
            counts(entry.name) &&
            (entry.name.startsWith(`${name}.`) || entry.name.startsWith("_"))
        ) {
            files.push(entry.name);
        }
    }

    if (!files.includes(file)) {
        throw refuse(`There is no file ${file}`);
    }

    if (files.length > MAX_FILES) {
        throw refuse(`${name} has more than ${MAX_FILES} files`);
    }

    const covered = new Set(files);
    const hash = createHash("sha256");

    for (const path of files) {
        hash.update(`${JSON.stringify(path)}\0`);

        for (const text of chunks(join(directory, ...path.split("/")), (bytes) =>
            hash.update(bytes),
        )) {
            if (CODE.has(extname(path).toLowerCase())) {
                checkNames(path, text, covered, name);
            }
        }

        hash.update("\0");
    }

    return hash.digest("hex");
}

/** Code that Node or a browser can load, and what a browser module serves. */
function counts(name: string): boolean {
    const type = extname(name).toLowerCase();

    return (CODE.has(type) || WEB_FILE_TYPES[type] !== undefined) && name !== TYPES;
}

/** Read a file piece by piece: every byte goes to `take` once, and its text comes back with the pieces overlapping. */
function* chunks(path: string, take: (bytes: Uint8Array) => void): Generator<string> {
    const fd = openNoFollowSync(path);

    try {
        // What the file was at the start: one that grows while it is read ends here, and differs at the next look.
        let left = fstatSync(fd).size;
        const buffer = Buffer.alloc(CHUNK);
        let tail = "";

        while (left > 0) {
            const read = readSync(fd, buffer, 0, Math.min(CHUNK, left), null);

            if (read === 0) {
                break;
            }

            left -= read;
            take(buffer.subarray(0, read));
            const text = tail + buffer.toString("latin1", 0, read);

            yield text;
            tail = text.slice(-OVERLAP);
        }
    } finally {
        closeSync(fd);
    }
}

/** Refuse code outside of the digest that a file names. */
function checkNames(path: string, text: string, covered: ReadonlySet<string>, name: string): void {
    const outside = (what: string) =>
        refuse(
            `${path} uses ${what.slice(0, 200)}, which is not one of its own files: keep its code in ${name}.ts and ${name}/`,
        );

    // Read as Latin-1, so that a chunk ends anywhere: a name is UTF-8 on disk.
    const named = (each = "") => Buffer.from(each, "latin1").toString("utf8");

    for (const match of text.matchAll(SPECIFIER)) {
        const specifier = named(match[2]);
        const plain = specifier.replace(/[?#].*$/, "");

        if (!plain.startsWith(".")) {
            throw outside(specifier);
        }

        const target = posix.join(posix.dirname(path), plain);

        if (target === TYPES && TYPES_ONLY.test(text.slice(0, match.index))) {
            continue;
        }

        if (!covered.has(target)) {
            throw outside(specifier);
        }
    }

    for (const match of text.matchAll(CLIENT)) {
        const client = named(match[2]);

        if (client !== name && !covered.has(client)) {
            throw outside(client);
        }
    }
}

/** Whether a drop-in came from the gallery: it is another person's code, which the owner reads before it is on. */
export function fromGallery(directory: string, file: string): boolean {
    try {
        lstatSync(join(directory, file.replace(/\.ts$/, ".gallery.json")));

        return true;
    } catch {
        return false;
    }
}
