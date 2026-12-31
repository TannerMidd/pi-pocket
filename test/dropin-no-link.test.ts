// A drop-in folder where the system refuses links, as some enterprise policies do: Pi Pocket makes it without them, and
// an editor still finds Pi Pocket's packages and their types there.
import { cleanUp, root } from "./helpers.ts";
import assert from "node:assert/strict";
import fs, { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { modulesWith } from "../src/server/config.ts";
import { writeDropInConfig } from "../src/server/dropin-config.ts";
import { linkTypes, prepareDropInFolder } from "../src/server/reload.ts";

after(cleanUp);

const app = fileURLToPath(new URL("..", import.meta.url));
const dropIn = join(root, "extensions");
const publicTypes = join(app, "types", "pocket.d.ts");
const copiedTypes = join(dropIn, "_pocket.d.ts");
const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
};
const packageModules = Object.fromEntries(
    Object.keys(manifest.dependencies).map((name) => [name, modulesWith(name, app)]),
);

test("a link the system refuses leaves the drop-in folder without it, and says why once", () => {
    const refused = Object.assign(new Error("EPERM: operation not permitted, symlink"), {
        code: "EPERM",
    });

    mock.method(fs, "symlinkSync", () => {
        throw refused;
    });
    syncBuiltinESMExports();

    try {
        assert.equal(
            prepareDropInFolder(dropIn, join(app, "node_modules"), packageModules),
            refused,
        );
        linkTypes(dropIn, publicTypes);
    } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
    }

    assert.ok(!existsSync(join(dropIn, "node_modules")));
    const copy = readFileSync(copiedTypes, "utf8");

    assert.match(copy, /^\/\/ A copy of Pi Pocket/);
    assert.equal(copy.slice(copy.indexOf("\n") + 1), readFileSync(publicTypes, "utf8"));
});

test("with no link, TypeScript finds Pi Pocket's packages and types from the drop-in folder", () => {
    writeDropInConfig(dropIn, packageModules);

    // Check each import as a drop-in uses it. Across copies TypeScript cannot equate the
    // conditional RecordFields<T> types in Web.records, even for identical declarations.
    const probes = ["./_pocket.d.ts", "pi-pocket"].map((source, index) => {
        const probe = join(dropIn, `probe${index}.ts`);

        fs.writeFileSync(
            probe,
            `import type { Host, Web } from "${source}";
import { quoted } from "pi-pocket/api/fence";
export function probe(host: Host, web: Web) {
    web.provide({ label: quoted(host.pocketVersion) });
    // @ts-expect-error Host must not silently become untyped.
    host.noSuchMember();
    // @ts-expect-error Web must not silently become untyped.
    web.noSuchMember();
}
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { McpClient } from "@earendil-works/pi-mcp";
import { useState } from "preact/hooks";
import { readFileSync } from "node:fs";

const count: number = useState(1)[0];
// Node runs drop-ins as ES modules: TypeScript must read them so.
const here: string = await Promise.resolve(import.meta.url);

export type Probe = [Host, ExecutionEnv, typeof McpClient, typeof readFileSync, typeof count, typeof here];
`,
        );

        return probe;
    });

    const config = ts.getParsedCommandLineOfConfigFile(
        join(dropIn, "tsconfig.json"),
        // The types copy is a declaration file: checked too, as a name that does not resolve there reads as `any`.
        { skipLibCheck: false },
        { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
    );

    assert.ok(config !== undefined);
    assert.deepEqual(config.errors, []);
    assert.equal(config.options.strict, true);

    const program = ts.createProgram(probes, config.options);

    for (const file of [...probes, copiedTypes, publicTypes]) {
        const source = program.getSourceFile(file);

        assert.ok(source, file);

        const problems = ts
            .getPreEmitDiagnostics(program, source)
            .filter((each) => each.file?.fileName === source.fileName)
            .map((each) => ts.flattenDiagnosticMessageText(each.messageText, "\n"));

        assert.deepEqual(problems, [], file);
    }

    // The owner's own file stays as it is.
    fs.writeFileSync(join(dropIn, "tsconfig.json"), "{}\n");
    writeDropInConfig(dropIn, packageModules);
    assert.equal(readFileSync(join(dropIn, "tsconfig.json"), "utf8"), "{}\n");
});
