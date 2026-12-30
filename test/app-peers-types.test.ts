// Check each author separately, without the other side's declarations or implementation.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

test("both readers and each revision of Shelf build as independent drop-ins, and fit", (t) => {
    const root = join(import.meta.dirname, "..");
    const folder = mkdtempSync(join(tmpdir(), "peer-types-"));

    t.after(() => rmSync(folder, { recursive: true, force: true }));
    mkdirSync(join(folder, "node_modules"));
    symlinkSync(root, join(folder, "node_modules/pi-pocket"), "junction");
    symlinkSync(join(root, "node_modules/preact"), join(folder, "node_modules/preact"), "junction");
    writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module" }));

    for (const [name, source] of Object.entries({
        reading: "contrib/app-parts/examples/reading/index.js",
        shelf: "contrib/app-parts/examples/shelf.js",
        recent: "test/app-peers/recent.js",
        shortcuts: "test/app-peers/shortcuts.js",
        "type-errors": "test/app-peers/type-errors.js",
        "numbered-shelf": "contrib/app-parts/examples/numbered-shelf.js",
        numbers: "contrib/app-parts/examples/numbers/index.js",
        versions: "test/app-peers/versions.js",
        "service-reading": "docs/examples/versions/reading.js",
        "service-numbers": "docs/examples/versions/numbers.js",
        "service-shelf": "docs/examples/versions/shelf.js",
        "service-numbered": "docs/examples/versions/numbered.js",
        "service-errors": "test/app-peers/service-errors.js",
    })) {
        const dir = join(folder, name);
        const file = join(dir, "index.js");

        mkdirSync(dir);
        copyFileSync(join(root, source), file);

        if (name === "versions") {
            const examples = join(root, "contrib/app-parts/examples");

            copyFileSync(join(examples, "numbered-shelf.js"), join(dir, "numbered-shelf.js"));
            copyFileSync(join(examples, "reading/index.js"), join(dir, "reading.js"));
            copyFileSync(join(examples, "numbers/index.js"), join(dir, "numbers.js"));
        }

        if (["reading", "type-errors", "numbers", "versions"].includes(name)) {
            copyFileSync(
                join(root, "contrib/app-parts/app-parts.d.ts"),
                join(dir, "app-parts.d.ts"),
            );
            copyFileSync(join(root, "contrib/app-parts/peer.d.ts"), join(dir, "peer.d.ts"));
        }

        const program = ts.createProgram([file], {
            target: ts.ScriptTarget.ES2024,
            module: ts.ModuleKind.NodeNext,
            strict: true,
            allowJs: true,
            checkJs: true,
            noEmit: true,
            types: [],
        });
        const errors = program
            .getSourceFiles()
            .filter((source) => source.fileName.startsWith(dir))
            .flatMap((source) => [
                ...program.getSyntacticDiagnostics(source),
                ...program.getSemanticDiagnostics(source),
            ]);

        assert.equal(
            errors.length,
            0,
            ts.formatDiagnostics(errors, {
                getCanonicalFileName: (path) => path,
                getCurrentDirectory: () => folder,
                getNewLine: () => "\n",
            }),
        );
    }
});
