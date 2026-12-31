// Test the examples as independent authors. Only a declaration and its package metadata go into
// the consumer's node_modules. In particular, the publisher's implementation is never loaded.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import ts from "typescript";

const root = join(import.meta.dirname, "..");
const guide = (file: string) => readFileSync(join(root, "docs/extensions", file), "utf8");

function consumer(t: TestContext, name: string, manifest: string, file: string, code: string) {
    const folder = mkdtempSync(join(tmpdir(), "mesh-types-"));
    const packages = join(folder, "node_modules");
    const publisher = join(packages, name);
    const main = join(folder, file);

    t.after(() => rmSync(folder, { recursive: true, force: true }));
    mkdirSync(publisher, { recursive: true });
    symlinkSync(root, join(packages, "pi-pocket"), "junction");
    writeFileSync(join(publisher, "package.json"), manifest);
    writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(main, code);

    return (contract: string) => {
        writeFileSync(join(publisher, "contract.d.ts"), contract);
        const program = ts.createProgram([main], {
            target: ts.ScriptTarget.ES2024,
            module: ts.ModuleKind.NodeNext,
            allowJs: true,
            allowImportingTsExtensions: true,
            checkJs: true,
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: [],
        });

        return ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), {
            getCanonicalFileName: (path) => path,
            getCurrentDirectory: () => folder,
            getNewLine: () => "\n",
        });
    };
}

test("a type-only point contract gives the guide's browser add-on the publisher's exact props", (t) => {
    const section = guide("points.md").split("## Share a contract")[1]!;
    const contract = /```ts\n([\s\S]*?)```/.exec(section)![1]!;
    const code = /```js\n([\s\S]*?)```/.exec(section)![1]!;
    const manifest = JSON.stringify({
        type: "module",
        exports: { "./contract": { types: "./contract.d.ts" } },
    });
    const check = consumer(t, "@example/tasks", manifest, "number.js", code);

    assert.equal(check(contract), "");
    assert.match(
        check(contract.replace("id: number;", "")),
        /TS2339: Property 'id' does not exist/,
    );
});

test("the npm chart uses only the table package's exported contract and notices a removed method", (t) => {
    const contract = guide("npm/table/contract.d.ts");
    const manifest = guide("npm/table/package.json");
    const code = guide("npm/chart/fruit-chart.ts");
    const check = consumer(t, "@orchard/table", manifest, "fruit-chart.ts", code);

    assert.match(code, /web\.use<Table>\("cap:fruit-table"\)/);
    assert.doesNotMatch(
        ts.transpileModule(code, {
            compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
        }).outputText,
        /@orchard/,
    );
    assert.equal(check(contract), "");
    assert.match(
        check(contract.replace("counts(", "totals(")),
        /TS2339: Property 'counts' does not exist/,
    );
});
