// Check the two plugins outside the source tree. Only the public package and Preact are resolvable
// by name. A view replacement needs the two declarations, not either implementation.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

test("an external app and replacement agree on inner props, point names and page state", (t) => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const folder = mkdtempSync(join(tmpdir(), "app-types-"));

    t.after(() => rmSync(folder, { recursive: true, force: true }));
    mkdirSync(join(folder, "node_modules"));
    symlinkSync(root, join(folder, "node_modules/pi-pocket"), "junction");
    symlinkSync(join(root, "node_modules/preact"), join(folder, "node_modules/preact"), "junction");
    writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module" }));

    const files = ["saved", "compact", "type-errors"].map((name) => {
        const dir = join(folder, name);
        const file = join(dir, "index.js");

        mkdirSync(dir);
        copyFileSync(join(root, `test/app-parts/${name}.js`), file);
        copyFileSync(join(root, "test/app-parts/saved.d.ts"), join(dir, "saved.d.ts"));
        copyFileSync(join(root, "contrib/app-parts/app-parts.d.ts"), join(dir, "app-parts.d.ts"));

        return file;
    });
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
        .filter((file) => file.fileName.startsWith(folder))
        .flatMap((file) => [
            ...program.getSyntacticDiagnostics(file),
            ...program.getSemanticDiagnostics(file),
        ]);

    assert.equal(
        errors.length,
        0,
        ts.formatDiagnostics(errors, {
            getCanonicalFileName: (file) => file,
            getCurrentDirectory: () => folder,
            getNewLine: () => "\n",
        }),
    );
});
