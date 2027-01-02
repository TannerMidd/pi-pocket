/**
 * The files that a drop-in's load may import, as the check before it read them (Astra and Opus round 4): each own file
 * and each root helper (`_*`) that is code or JSON, by its real path, with the SHA-256 of its bytes. Links are followed:
 * the real path and the target's bytes count. Other files (logs, data, caches) are no code: they are left out, and do not
 * count toward the limits. The import hook (`extension-document-imports.ts`) refuses any file of the folder, or of this
 * set, whose bytes are not these. Runs no module code.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_FILES } from "./extension-web.ts";
import { MAX_TOTAL_BYTES } from "./module-edits.ts";

/** Files that a load can import: code, and JSON. */
export const LOADABLE = /\.(?:[cm]?[jt]s|json)$/i;

const MAX_FOLDERS = 1000;

/** The checked set of `module` in the drop-in folder `directory`. Throws, in words, when it cannot be read whole. */
export function checkedSources(directory: string, module: string): Map<string, string> {
    const found = new Map<string, string>();
    const seen = new Set<string>();
    let bytes = 0;
    let folders = 0;

    const take = (path: string) => {
        const real = realpathSync.native(path);

        if (found.has(real)) {
            return;
        }

        const content = readFileSync(real);

        bytes += content.length;

        if (found.size >= MAX_FILES || bytes > MAX_TOTAL_BYTES) {
            throw new Error(`${module} has too much code to check before its import`);
        }

        found.set(real, createHash("sha256").update(content).digest("hex"));
    };

    const walk = (path: string) => {
        const real = realpathSync.native(path);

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
        const stats = statSync(path);

        if (stats.isDirectory()) {
            walk(path);
        } else if (stats.isFile() && LOADABLE.test(name) && !/\.(?:d|test)\.ts$/.test(name)) {
            take(path);
        }
    };

    for (const entry of readdirSync(directory)) {
        const path = join(directory, entry);
        const own = entry === module || entry.startsWith(`${module}.`);
        const helper = entry.startsWith("_");

        if (!own && !helper) {
            continue;
        }

        // A root helper: code only, and one that cannot be read is left out, so an import of it fails.
        if (!own) {
            if (LOADABLE.test(entry) && !/\.(?:d|test)\.ts$/.test(entry)) {
                try {
                    take(path);
                } catch (error) {
                    if (/too much code/.test(String(error))) {
                        throw error;
                    }
                }
            }

            continue;
        }

        const stats = statSync(path);

        if (stats.isDirectory()) {
            if (entry === module) {
                walk(path);
            }
        } else if (stats.isFile() && LOADABLE.test(entry) && !/\.(?:d|test)\.ts$/.test(entry)) {
            take(path);
        }
    }

    return found;
}
