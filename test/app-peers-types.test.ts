// Resolve each example from its own drop-in directory. Share one compiler and the public dependencies.
import { stage } from "./app-routes/stage.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

test("external views, peers and addressed pages agree through public declarations", (t) => {
    const root = join(import.meta.dirname, "..");
    const folder = mkdtempSync(join(tmpdir(), "peer-types-"));

    t.after(() => rmSync(folder, { recursive: true, force: true }));
    mkdirSync(join(folder, "node_modules"));
    symlinkSync(root, join(folder, "node_modules/pi-pocket"), "junction");
    symlinkSync(join(root, "node_modules/preact"), join(folder, "node_modules/preact"), "junction");
    writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module" }));

    stage(folder);
    copyFileSync(
        join(import.meta.dirname, "app-routes/type-errors.js"),
        join(folder, "folio-jump/type-errors.js"),
    );
    const files = [
        "folio.ts",
        "folio/index.js",
        "folio-jump.ts",
        "folio-jump/index.js",
        "folio-jump/type-errors.js",
    ].map((file) => join(folder, file));

    for (const [name, source] of Object.entries({
        saved: "test/app-parts/saved.js",
        compact: "test/app-parts/compact.js",
        "part-errors": "test/app-parts/type-errors.js",
        reading: "contrib/app-parts/examples/reading/index.js",
        shelf: "contrib/app-parts/examples/shelf.js",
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

        const view = ["saved", "compact", "part-errors"].includes(name);

        if (view || ["reading", "type-errors", "numbers", "versions"].includes(name)) {
            copyFileSync(
                join(root, "contrib/app-parts/app-parts.d.ts"),
                join(dir, "app-parts.d.ts"),
            );

            if (view) {
                copyFileSync(join(root, "test/app-parts/saved.d.ts"), join(dir, "saved.d.ts"));
            } else {
                copyFileSync(join(root, "contrib/app-parts/peer.d.ts"), join(dir, "peer.d.ts"));
            }
        }

        files.push(file);
    }

    const program = ts.createProgram(files, {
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
        .filter((source) => source.fileName.startsWith(folder))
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
});
