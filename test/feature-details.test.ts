// The texts of the built-in features: each module has its line in the extension library and its details for the
// first-run walkthrough, so a new built-in cannot ship without them.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
// @ts-expect-error: browser module without declarations.
import * as details from "../web/feature-details.js";
// @ts-expect-error: browser module without declarations.
import * as library from "../web/sheets/extension-library-model.js";

type Details = { does: string; helps: string; note?: string; needs?: string[] };
type Module = { file: string; source: string; title: string; summary: string; enabled: boolean };

const featureDetails = details.featureDetails as Map<string, Details>;
const { groupOf, groupOrder, iconOf, libraryRows } = library as {
    groupOf(module: Module): string;
    groupOrder: string[];
    iconOf(module: Module): string;
    libraryRows(modules: Module[]): { line: string }[];
};

/** The modules without details: they are always on, so nobody chooses them (`REQUIRED` in `reload.ts`). */
const REQUIRED = ["prompt.ts", "claude-code.ts"];
/** A summary no catalog line has: a row that shows it has no line of its own. */
const NO_LINE = "No line in the catalog.";

const files = readdirSync(new URL("../src/server/extensions/", import.meta.url)).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("_"),
);
const choices = files.filter((file) => !REQUIRED.includes(file));

const moduleOf = (file: string): Module => ({
    file,
    source: "built-in",
    title: file,
    summary: NO_LINE,
    enabled: false,
});

/** The names in `web/ui.js`'s icon table, read from its source: the module itself needs a browser. */
function iconNames(): string[] {
    const source = readFileSync(new URL("../web/ui.js", import.meta.url), "utf8");
    const table = /^const ICONS = (\{[\s\S]*?^\});/m.exec(source)?.[1];

    assert.ok(table, "web/ui.js has its ICONS table");

    return Object.keys(runInNewContext(`(${table})`) as Record<string, string>);
}

test("each built-in module has a group, a line, and an icon that exists", () => {
    const icons = iconNames();

    for (const file of choices) {
        const module = moduleOf(file);
        const group = groupOf(module);
        const line = libraryRows([module])[0]?.line ?? "";

        assert.ok(groupOrder.includes(group), `${file}: the group ${group} exists`);
        assert.notEqual(group, "Other features", `${file} has a group in the catalog`);
        assert.ok(line !== "" && line !== NO_LINE, `${file} has a line in the catalog`);
        assert.ok(icons.includes(iconOf(module)), `${file}: the icon ${iconOf(module)} exists`);
    }
});

test("each built-in module that people choose has its details, and nothing else has", () => {
    assert.deepEqual([...featureDetails.keys()].sort(), [...choices].sort());

    for (const [file, { does, helps, note, ...rest }] of featureDetails) {
        for (const [name, text, most] of [
            ["does", does, 2],
            ["helps", helps, 1],
            ["note", note, 2],
        ] as const) {
            if (name === "note" && text === undefined) {
                continue;
            }

            assert.ok(text !== undefined && text.trim() !== "", `${file}: ${name} has words`);
            assert.match(text, /[.?”]$/, `${file}: ${name} ends as a sentence`);

            const sentences = text.split(/[.?]”?\s+(?=[A-Z])/).length;

            assert.ok(sentences <= most, `${file}: ${name} has ${most} sentences at most`);
        }

        assert.deepEqual(
            Object.keys(rest).filter((key) => key !== "needs"),
            [],
            `${file} has only the fields the walkthrough reads`,
        );
    }
});

test("what a feature needs is a built-in module, without a cycle", () => {
    const visit = (file: string, path: string[]) => {
        assert.ok(!path.includes(file), `a cycle: ${[...path, file].join(" → ")}`);

        for (const need of featureDetails.get(file)?.needs ?? []) {
            assert.ok(choices.includes(need), `${file} needs ${need}, which is a built-in module`);
            visit(need, [...path, file]);
        }
    };

    for (const file of featureDetails.keys()) {
        visit(file, []);
    }
});
