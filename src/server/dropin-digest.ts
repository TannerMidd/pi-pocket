/**
 * What the owner turns on, as one digest: a drop-in's code as it is on disk. It is taken when the card shows, and again
 * at the tap, so that other code cannot take its place in between (`customizations.ts`).
 *
 * It covers `<name>.ts`; the files beside it with its name (`<name>.js`, `<name>.css`); the code and web files in
 * `<name>/`; and the shared helpers (`_*.ts`), all of them for a card, only its own for a hold (`heldDigest`). As the
 * browser module's version does (`extension-web.ts`), it leaves out hidden files, `node_modules`, links,
 * and other files, such as a log the module writes. A drop-in that names code outside of it (a relative or absolute
 * import, a `web.client`) is refused, a link too. Type-only server imports of `_pocket.d.ts` and browser JSDoc comments
 * do not load a file.
 * What it cannot know: a package the code imports, an import that the code hides or puts together while it runs, and
 * what it reads or fetches then.
 */
import type { AnyNode } from "acorn";
import { createHash } from "node:crypto";
import { closeSync, type Dirent, fstatSync, lstatSync, readdirSync, readSync } from "node:fs";
import { extname, join, posix } from "node:path";
import { literal, parseCode } from "./dropin-code.ts";
import { HttpError } from "./errors.ts";
import { MAX_FILE_BYTES, MAX_FILES, MAX_FOLDERS, WEB_FILE_TYPES } from "./extension-web.ts";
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
    return digestOf(directory, file, true);
}

/**
 * The digest that decides whether a drop-in's files wait for the owner's card (`holdSave` in `customizations.ts`). Of
 * the shared helpers, it covers only those that the drop-in imports or names, also through another helper (read from
 * the source, no code runs): a new or changed helper of another drop-in must not hold this one. When the source does
 * not show what it imports (a computed import, a file that does not parse or is too large), all of them count. Throws
 * as `dropInDigest` does.
 */
export function heldDigest(directory: string, file: string): string {
    return digestOf(directory, file, false);
}

function digestOf(directory: string, file: string, all: boolean): string {
    const name = file.slice(0, -".ts".length);
    const files: string[] = [];
    const helpers: string[] = [];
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
        } else if (entry.isFile() && counts(entry.name)) {
            if (entry.name.startsWith(`${name}.`)) {
                files.push(entry.name);
            } else if (entry.name.startsWith("_")) {
                helpers.push(entry.name);
            }
        }
    }

    if (!files.includes(file)) {
        throw refuse(`There is no file ${file}`);
    }

    const covered = new Set([...files, ...helpers]);
    const hash = createHash("sha256");
    // Its own files first, then each helper once, in the order that the code before it reaches it.
    const reached = all ? new Set(covered) : new Set(files);

    for (const path of reached) {
        if (reached.size > MAX_FILES) {
            throw refuse(`${name} has more than ${MAX_FILES} files`);
        }

        hash.update(`${JSON.stringify(path)}\0`);

        const left = helpers.filter((helper) => !reached.has(helper));
        const take = (bytes: Uint8Array) => hash.update(bytes);

        for (const helper of hashFile(directory, path, covered, name, take, left)) {
            reached.add(helper);
        }

        hash.update("\0");
    }

    return hash.digest("hex");
}

/** Code that Node or a browser can load, and what a browser module serves. */
export function counts(name: string): boolean {
    const type = extname(name).toLowerCase();

    return (CODE.has(type) || WEB_FILE_TYPES[type] !== undefined) && name !== TYPES;
}

/**
 * Hash exactly what is checked, without reopening a path or reading past its initial size. The result: those of
 * `helpers` that it uses, or all of them when its source does not show that.
 */
function hashFile(
    directory: string,
    path: string,
    covered: ReadonlySet<string>,
    name: string,
    take: (bytes: Uint8Array) => void,
    helpers: readonly string[],
): readonly string[] {
    const fd = openNoFollowSync(join(directory, ...path.split("/")));

    try {
        let left = fstatSync(fd).size;
        const code = CODE.has(extname(path).toLowerCase());
        // Only a whole script can be parsed. Keep the streaming check for unbounded local files
        // above the browser/staging limit, and for server sources, including type-only syntax.
        const script = /\.m?js$/i.test(path) && left <= MAX_FILE_BYTES;
        const look = helpers.length > 0 && (code || NAMES_FILES.test(path));
        const whole = script || (look && left <= MAX_FILE_BYTES);
        const buffer = Buffer.alloc(whole ? left : Math.min(CHUNK, left));
        let offset = 0;
        let tail = "";

        while (left > 0) {
            const read = readSync(fd, buffer, offset, Math.min(CHUNK, left), null);

            if (read === 0) {
                throw refuse(`${path} changed while it was read: try again.`);
            }

            left -= read;
            const bytes = buffer.subarray(offset, offset + read);

            take(bytes);

            if (whole) {
                offset += read;
            }

            if (code && !script) {
                const text = tail + bytes.toString("latin1");

                checkText(path, text, covered, name);
                tail = text.slice(-OVERLAP);
            }
        }

        const parsed = script ? parseCode(path, buffer.toString("utf8"), 409) : undefined;

        if (parsed !== undefined) {
            checkNames(path, buffer, covered, name, parsed);
        }

        return !look ? [] : whole ? used(path, buffer, helpers, code, parsed) : helpers;
    } finally {
        closeSync(fd);
    }
}

/** The shared helpers that a whole file imports or names. All of them when it loads what only a run can tell. */
function used(
    path: string,
    bytes: Buffer,
    helpers: readonly string[],
    code: boolean,
    parsed?: ReturnType<typeof parseCode>,
): readonly string[] {
    const found = new Set<string>();

    if (code) {
        try {
            parsed ??= parseCode(path, bytes.toString("utf8"), 409);
        } catch {
            return helpers;
        }

        for (const ref of parsed.references) {
            const { kind, source } = ref;

            if (!LOADS.has(kind) && !(kind === "client" && ref.web)) {
                continue;
            }

            const specifier = literal(source);

            if (typeof specifier === "string") {
                // `#name` is in a package.json, `%5f` is a `_`, and the others look outside of the folder.
                if (/^(?:#|\/|file:|\..*%)/i.test(specifier)) {
                    return helpers;
                }

                found.add(posix.join(posix.dirname(path), specifier.replace(/[?#][\s\S]*$/, "")));
            } else if (kind === "URL") {
                // `new URL(input)` also parses data.
                if (LOCAL.test(pathPrefix(source))) {
                    return helpers;
                }
            } else if (source?.type !== "NewExpression") {
                // A worker's `new URL("./x", …)` is a reference of its own.
                return helpers;
            }
        }
    }

    // A name that the code gives to another loader (`createRequire`, a worker, a style sheet's `@import`) counts too.
    return helpers.filter(
        (helper) =>
            found.has(helper) ||
            bytes.includes(helper) ||
            ['"', "'", "`"].some((quote) =>
                bytes.includes(`/${helper.slice(0, -extname(helper).length)}${quote}`),
            ),
    );
}

function outside(path: string, name: string, what: string) {
    return refuse(
        `${path} uses ${what.slice(0, 200)}, which is not one of its own files: keep its code in ${name}.ts and ${name}/`,
    );
}

const LOCAL = /^(?:\.{0,2}\/|file:)/i;
/** Web files that can name another file. */
const NAMES_FILES = /\.(?:css|html?|json|svg)$/i;
/** The references of `parseCode` that load another file. */
const LOADS = new Set(["import", "require", "importScripts", "URL", "Worker", "SharedWorker"]);

function pathPrefix(source?: AnyNode) {
    while (source?.type === "BinaryExpression" || source?.type === "LogicalExpression") {
        source = source.left;
    }

    const prefix =
        source?.type === "TemplateLiteral" ? source.quasis[0]?.value.cooked : literal(source);

    return typeof prefix === "string" ? prefix : "";
}

/** Check a staged file or a complete browser script. npm can supply its already parsed script. */
export function checkNames(
    path: string,
    bytes: Buffer,
    covered: ReadonlySet<string>,
    name: string,
    script?: ReturnType<typeof parseCode>,
): void {
    if (!/\.m?js$/i.test(path)) {
        checkText(path, bytes.toString("latin1"), covered, name);

        return;
    }

    const code = script ?? parseCode(path, bytes.toString("utf8"), 409);

    for (const ref of code.references) {
        const { kind, source } = ref;
        const specifier = literal(source);

        if (kind === "client") {
            if (typeof specifier !== "string") {
                // A library's client() method need not name a file. Check literal names on
                // aliases as before, but require a name on an explicit web.client call.
                if (!ref.web && !pathPrefix(source)) {
                    continue;
                }

                throw outside(path, name, "a computed client name");
            }

            if (specifier !== name && !covered.has(specifier)) {
                throw outside(path, name, specifier);
            }
        } else if (kind === "import" || kind === "require" || kind === "URL") {
            if (typeof specifier !== "string") {
                // URL also parses arbitrary data. Keep checking relative template paths and
                // concatenations, but do not treat every new URL(input) as a dependency.
                if (kind !== "URL" || LOCAL.test(pathPrefix(source))) {
                    throw outside(path, name, "a computed path");
                }
            } else if (LOCAL.test(specifier)) {
                const plain = specifier.replace(/[?#][\s\S]*$/, "");

                if (
                    !plain.startsWith(".") ||
                    !covered.has(posix.join(posix.dirname(path), plain))
                ) {
                    throw outside(path, name, specifier);
                }
            }
        }
    }
}

/** Server text and oversized local files: read as Latin-1 so a chunk can end anywhere in a UTF-8 name. */
function checkText(path: string, text: string, covered: ReadonlySet<string>, name: string) {
    const named = (each = "") => Buffer.from(each, "latin1").toString("utf8");

    for (const match of text.matchAll(SPECIFIER)) {
        const specifier = named(match[2]);
        const plain = specifier.replace(/[?#].*$/, "");
        const target = posix.join(posix.dirname(path), plain);

        if (
            plain.startsWith(".") &&
            target === TYPES &&
            /\.[cm]?ts$/i.test(path) &&
            TYPES_ONLY.test(text.slice(0, match.index))
        ) {
            continue;
        }

        if (!plain.startsWith(".") || !covered.has(target)) {
            throw outside(path, name, specifier);
        }
    }

    for (const match of text.matchAll(CLIENT)) {
        const client = named(match[2]);

        if (client !== name && !covered.has(client)) {
            throw outside(path, name, client);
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
