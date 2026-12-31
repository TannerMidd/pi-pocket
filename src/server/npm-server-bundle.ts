/** An opt-in to versioning a sibling ESM helper, not proof of ownership. During setup use only the snapshot. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readChecked } from "./http/io.ts";

export function serverBundle(
    directory: string,
    module: string,
    staged?: ReadonlyMap<string, Uint8Array>,
): boolean {
    const name = `${module}.npm.json`;

    try {
        let bytes = staged?.get(name);

        if (!staged) {
            const file = join(directory, name);
            const stat = lstatSync(file, { throwIfNoEntry: false });

            if (stat?.isFile()) {
                bytes = readChecked({ file, dev: stat.dev, ino: stat.ino }, 512 * 1024);
            }
        }

        if (bytes) {
            const entry = JSON.parse(Buffer.from(bytes).toString());

            return entry.server === "bundle" && entry.module === module;
        }
    } catch {
        // An unreadable declaration cannot extend the loader's scope.
    }

    return false;
}
