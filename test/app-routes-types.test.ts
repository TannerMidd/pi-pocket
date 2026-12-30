import { stage } from "./app-routes/stage.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

test("Folio and Jump build separately with only the public declarations in common", (t) => {
    const root = join(import.meta.dirname, "..");
    const dir = mkdtempSync(join(tmpdir(), "folio-"));

    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(root, join(dir, "node_modules/pi-pocket"), "junction");
    symlinkSync(join(root, "node_modules/preact"), join(dir, "node_modules/preact"), "junction");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    stage(dir);
    copyFileSync(
        join(import.meta.dirname, "app-routes/type-errors.js"),
        join(dir, "folio-jump/type-errors.js"),
    );

    for (const name of ["folio", "folio-jump"]) {
        const files = [join(dir, `${name}.ts`), join(dir, name, "index.js")];

        if (name === "folio-jump") {
            files.push(join(dir, name, "type-errors.js"));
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
            .filter((file) => file.fileName.startsWith(dir))
            .flatMap((file) => {
                assert.ok(
                    files.includes(file.fileName) || dirname(file.fileName) === join(dir, name),
                    file.fileName,
                );

                return [
                    ...program.getSyntacticDiagnostics(file),
                    ...program.getSemanticDiagnostics(file),
                ];
            });

        assert.equal(
            errors.length,
            0,
            ts.formatDiagnostics(errors, {
                getCanonicalFileName: (path) => path,
                getCurrentDirectory: () => dir,
                getNewLine: () => "\n",
            }),
        );
    }
});
