import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

/** The app's own browser files and the built-in extensions' browser files. */
function browserFiles(): string[] {
    const web = readdirSync(join(root, "web"), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".js"))
        .map((name) => join(root, "web", name));
    const extensions = readdirSync(join(root, "src/server/extensions"), {
        recursive: true,
        encoding: "utf8",
    })
        .filter((name) => name.endsWith(".js"))
        .map((name) => join(root, "src/server/extensions", name));

    return [...web, ...extensions];
}

test("text a person reads names Lancet Guard as the product writes it", () => {
    const found: string[] = [];

    for (const file of browserFiles()) {
        readFileSync(file, "utf8")
            .split("\n")
            .forEach((line, index) => {
                // Comments are for readers of the code, not of the app.
                if (/^\s*(\/\/|\*|\/\*\*)/.test(line)) {
                    return;
                }

                if (/LANCET Guard/.test(line)) {
                    found.push(`${file.slice(root.length + 1)}:${index + 1}`);
                }
            });
    }

    assert.deepEqual(found, []);
});
