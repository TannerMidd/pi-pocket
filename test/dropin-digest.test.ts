import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { dropInDigest } from "../src/server/dropin-digest.ts";
import { beginStage, readFirst, versionOf } from "../src/server/staged-dropins.ts";

const entry = "desk.ts";
const server = `import type { Host, Web } from "./_pocket.d.ts";`;
const setup = `/** @param {import("./_pocket.d.ts").Pocket} pocket */`;
const layer = `    /** @param {import("./_pocket.d.ts").LayerProps<import("./_pocket.d.ts").FindScreen>} props */`;
const browser = `export const pocketApi = 2;
${setup}
export default function setup(pocket) {
${layer}
    function Row({ model }) { return model.activeId; }
}`;

function fixture(t: TestContext, path: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "digest-")));
    const live = join(root, "live");

    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(live);
    const draft = beginStage(live, entry, true).folder;

    function save(text: string) {
        for (const folder of [root, draft]) {
            mkdirSync(dirname(join(folder, path)), { recursive: true });
            writeFileSync(join(folder, entry), server);
            writeFileSync(join(folder, path), text);
        }
    }

    return {
        save,
        digest: () => dropInDigest(root, entry),
        staged: () => versionOf(readFirst(live, entry)),
    };
}

for (const path of ["desk.js", "desk/index.js", "desk/part.mjs"]) {
    test(`${path}: browser JSDoc types are not dependencies but remain in both approvals`, (t) => {
        const { save, digest, staged } = fixture(t, path);
        const text = path.includes("/") ? browser.replaceAll("./_", "../_") : browser;

        save(text);
        const before = digest();
        const version = staged();

        save(text.replace("FindScreen", "ModelScreen"));
        assert.notEqual(digest(), before);
        assert.notEqual(staged(), version);

        const types = path.includes("/") ? "../_pocket.d.ts" : "./_pocket.d.ts";

        save(`${text}\nawait import("${types}");`);
        assert.throws(digest, /not one of its own files/);
        assert.throws(staged, /not one of its own files/);
    });
}

test("a browser type can cross a read edge or the start of the overlap", (t) => {
    const { save, digest } = fixture(t, "desk.js");
    const chunk = 64 * 1024;

    for (const edge of [chunk, chunk - 1024]) {
        for (const at of [
            2,
            layer.indexOf("import") + 4,
            layer.lastIndexOf("import"),
            layer.length - 2,
        ]) {
            const text = `${" ".repeat(edge - at - 1)}\n${layer}\n${" ".repeat(1024)}`;
            const expected = createHash("sha256")
                .update(`"desk.js"\0${text}\0"desk.ts"\0${server}\0`)
                .digest("hex");

            save(text);
            assert.equal(digest(), expected, `edge ${edge}, offset ${at}`);
        }
    }
});

test("comments, strings, and dead fallbacks remain in both approvals but name no files", (t) => {
    const { save, digest, staged } = fixture(t, "desk.js");
    const source = `/* ${"é".repeat(33_000)} import './absent.js'; web.client('absent'); */
const hint = 'import("./_pocket.d.ts").Pocket';
const docs = \`export * from "./missing.js"; new URL("./gone.js", import.meta.url)\`;
const example = /from "file:missing"/;
const configure = api => api.client();
// @param {import("./other.d.ts").Type} pocket
if (!1) { require("./node-adapter.js"); }
export default () => hint;`;

    for (const text of [
        source,
        setup.replace("./_pocket.d.ts", "./other.d.ts"),
        layer.replace("./_pocket.d.ts", "./other.d.ts"),
        setup.replace("./_pocket.d.ts", "./_pocket.d.ts?raw"),
    ]) {
        save(text);
        const expected = createHash("sha256")
            .update(`"desk.js"\0${text}\0"desk.ts"\0${server}\0`)
            .digest("hex");

        assert.equal(digest(), expected);
        const before = staged();

        save(text + " // edit");
        assert.notEqual(digest(), expected);
        assert.notEqual(staged(), before);
    }
});

test("a type annotation does not exempt other specifiers or an executable import", (t) => {
    const { save, digest, staged } = fixture(t, "desk.js");
    const runtime = `import("./_pocket.d.ts")`;

    for (const text of [
        runtime,
        `/** import type */ ${runtime}`,
        `import "./_pocket.d.ts";`,
        `import { value } from "./_pocket.d.ts";`,
        `export { value } from "./_pocket.d.ts";`,
        `require("./_pocket.d.ts")`,
        `new URL("./_pocket.d.ts", import.meta.url)`,
        `const hint = '/** @param {'; ${runtime}.Pocket`,
        `const hint = \`/** @param {\${${runtime}.Pocket} */\``,
        `/** @param {Object} props */ ${runtime}`,
        `${browser}\n${runtime}`,
        `import /* ${"x".repeat(66_000)} */ "./other.js";`,
        `import(/* comment */ "\\x2e/other.js");`,
        `export * from /* comment */ "./other.js";`,
        `module.require('./missing.js');`,
        `System.import('./missing.js');`,
        `web.client(file);`,
        `require(path);`,
        `if (flag) require('./missing.js');`,
        `if (false) import('./missing.js');`,
        `new URL(\`./\${path}\`, import.meta.url)`,
        `new URL('./' + file, import.meta.url)`,
        `web["client"]("other.js");`,
        `const hint = \`x\${import(name)}\``,
        `const hint = \`x\${import('./other.js')}\``,
        `import "./other.js";`,
        `web.client("other.js");`,
        `${" ".repeat(64 * 1024 - 7)}${runtime}`,
    ]) {
        save(text);
        assert.throws(digest, /not one of its own files/, text.trim());
        assert.throws(staged, /not one of its own files/, text.trim());
    }
});
