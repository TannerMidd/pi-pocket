import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

/** The app's browser files, and the server's files with the built-in extensions'. */
function sourceFiles(): string[] {
    const web = readdirSync(join(root, "web"), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".js"))
        .map((name) => join(root, "web", name));
    const server = readdirSync(join(root, "src/server"), { recursive: true, encoding: "utf8" })
        .filter((name) => /\.(js|ts)$/.test(name))
        .map((name) => join(root, "src/server", name));

    return [...web, ...server];
}

test("text a person reads names Lancet Guard as the product writes it", () => {
    const found: string[] = [];

    for (const file of sourceFiles()) {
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
