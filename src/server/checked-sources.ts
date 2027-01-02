/**
 * What a drop-in's load may import, and the digest that holds its saves (Opus round 5 of beta 5: the checked set is the
 * set of files that a load really imports):
 * - the module's own code files (`<module>.*` and all of `<module>/`), read now, by real path, links followed. JSON, late
 *   and logs are not walked: JSON counts when a load imports it. A dangling link is left out.
 * - the approved version's trace: each file that its load imported (in the folder or outside it), with the digest then.
 *
 * The import hook (`extension-document-imports.ts`) checks each file that a load imports against these, records the
 * trace, and refuses new code from outside the module. Runs no module code.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_FILE_BYTES, MAX_FILES } from "./extension-web.ts";
import { MAX_TOTAL_BYTES } from "./module-edits.ts";
import { pathKey } from "./path-key.ts";

export { pathKey };

/** Code files: what the folder walk reads, with the browser part's assets. JSON and late count only when imported. */
export const CODE_FILE =
    /\.(?:[cm]?[jt]s|[jt]sx|css|html?|svg|png|jpe?g|gif|webp|ico|woff2?|wasm)$/i;

/** 1 file of a trace: its real path, and the digest of its bytes. */
/**
 * 1 file of a trace: its real path, and the digest of its bytes. `data`: an own JSON file that the check read and no
 * load imported yet; a late import of these bytes loads, but it is no part of the digest (Opus round 7).
 */
export type Traced = { readonly real: string; readonly digest: string; readonly data?: true };

const MAX_FOLDERS = 1000;

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * The module's own code files in the drop-in folder `directory`: the digest by path key of the real path, and each
 * path (key) bound to the key of its real path (a link that points elsewhere later is refused). Throws, in words, when
 * there is too much code to read.
 */
export function checkedSources(
    directory: string,
    module: string,
): { digests: Map<string, string>; late: Map<string, string>; paths: Map<string, string> } {
    const found = new Map<string, string>();
    const late = new Map<string, string>();
    let lateBytes = 0;
    const paths = new Map<string, string>();
    const seen = new Set<string>();
    let bytes = 0;
    let folders = 0;

    const take = (path: string) => {
        let real: string;

        try {
            real = realpathSync.native(path);
        } catch {
            // A dangling link: not code that can load. An import of it fails by itself.
            return;
        }

        const key = pathKey(real);
        const before = paths.get(pathKey(path));

        // 2 names that differ only in case are 1 file where case folds, and 2 where it does not: refused.
        if (before !== undefined && before !== key) {
            throw new Error(`${path} differs only in case from another file of ${module}`);
        }

        paths.set(pathKey(path), key);

        if (found.has(key)) {
            return;
        }

        const content = readFileSync(real);

        bytes += content.length;

        if (found.size >= MAX_FILES || bytes > MAX_TOTAL_BYTES) {
            throw new Error(`${module} has too much code to check before its import`);
        }

        found.set(key, sha(content));
        texts.push(content.toString("latin1"));
    };

    /** The text of the files read, to find the shared helpers that they name. */
    const texts: string[] = [];

    const walk = (path: string) => {
        let real: string;

        try {
            real = realpathSync.native(path);
        } catch {
            return;
        }

        // A link back into a folder that was read already.
        if (seen.has(real)) {
            return;
        }

        seen.add(real);

        if (++folders > MAX_FOLDERS) {
            throw new Error(`${module} has too many folders to check before its import`);
        }

        for (const entry of readdirSync(path)) {
            if (entry.startsWith(".") || entry === "node_modules") {
                continue;
            }

            visit(join(path, entry), entry);
        }
    };

    const visit = (path: string, name: string) => {
        let stats;

        try {
            stats = statSync(path);
        } catch {
            return;
        }

        if (stats.isDirectory()) {
            walk(path);
        } else if (stats.isFile() && (CODE_FILE.test(name) || pathKey(name) === "pocket.json")) {
            take(path);
        } else if (stats.isFile() && /\.json$/i.test(name)) {
            // JSON that a load may import late: checked then, but no part of the digest (a module's own data).
            lateFile(path, stats.size);
        }
    };

    const lateFile = (path: string, size: number) => {
        if (
            size > MAX_FILE_BYTES ||
            late.size >= MAX_FILES ||
            (lateBytes += size) > MAX_TOTAL_BYTES
        ) {
            return;
        }

        try {
            const real = realpathSync.native(path);

            late.set(pathKey(real), sha(readFileSync(real)));
            paths.set(pathKey(path), pathKey(real));
        } catch {
            // Gone: an import of it fails by itself.
        }
    };

    const helpers: string[] = [];

    for (const entry of readdirSync(directory)) {
        if (
            pathKey(entry) === pathKey(module) ||
            pathKey(entry).startsWith(pathKey(`${module}.`))
        ) {
            visit(join(directory, entry), entry);
        } else if (entry.startsWith("_") && CODE_FILE.test(entry) && entry !== "_pocket.d.ts") {
            helpers.push(entry);
        }
    }

    // A shared helper that its code names counts as its own code, also for a late import (Opus round 6). Another
    // module's helper does not. One that it reaches by a computed name is checked when its load imports it.
    const named = (helper: string) => {
        const stem = helper.replace(/\.[^.]*$/, "");

        return texts.some(
            (text) =>
                text.includes(helper) ||
                ['"', "'", "`"].some((quote) => text.includes(`/${stem}${quote}`)),
        );
    };

    // Also a helper that a named helper names.
    for (let next = helpers.findIndex(named); next >= 0; next = helpers.findIndex(named)) {
        take(join(directory, helpers.splice(next, 1)[0]!));
    }

    return { digests: found, late, paths };
}

/** The digest of each file of a trace as it is on disk now: a file that is gone has none. */
export function traceNow(trace: Readonly<Record<string, Traced>>): Map<string, string> {
    const now = new Map<string, string>();

    for (const [key, { real, data }] of Object.entries(trace)) {
        if (data) {
            continue;
        }

        try {
            now.set(key, sha(readFileSync(real)));
        } catch {
            now.set(key, "gone");
        }
    }

    return now;
}

/** The digest of each file of a trace, as it loaded. */
export function traceDigests(trace: Readonly<Record<string, Traced>>): Map<string, string> {
    return new Map(
        Object.entries(trace).flatMap(([key, { digest, data }]) => (data ? [] : [[key, digest]])),
    );
}

/** The 1 digest of what a check read (`checkedSources` and `traceNow`), in the order of its keys. */
export function sourcesDigest(sources: ReadonlyMap<string, string>): string {
    return sha(Buffer.from(JSON.stringify([...sources].sort(([a], [b]) => (a < b ? -1 : 1)))));
}
