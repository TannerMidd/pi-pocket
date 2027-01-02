import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error: browser module without declarations.
import * as details from "../web/feature-details.js";
const featureDetails = details.featureDetails as Map<string, { needs?: string[] }>;
/** The modules without details: they are always on, so nobody chooses them (`REQUIRED` in `reload.ts`). */
const REQUIRED = ["prompt.ts", "claude-code.ts"];

const files = readdirSync(new URL("../src/server/extensions/", import.meta.url)).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("_"),
);
const choices = files.filter((file) => !REQUIRED.includes(file));

test("what a feature needs is a built-in module, without a cycle", () => {
    const visit = (file: string, path: string[]) => {
        assert.ok(!path.includes(file), `a cycle: ${[...path, file].join(" → ")}`);

        for (const need of featureDetails.get(file)?.needs ?? []) {
            assert.ok(choices.includes(need), `${file} needs ${need}, which is a built-in module`);
            visit(need, [...path, file]);
        }
    };

    for (const file of choices) {
        visit(file, []);
    }
});
