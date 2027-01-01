// The digest that holds a save (`heldDigest`, design §2.4 rule 7): a shared helper (`_*.ts`) that a drop-in does not
// import never holds it. A helper that it imports, also through another one, does. When the source does not show what it
// imports, every helper counts.
import { cleanUp, root } from "./helpers.ts";
import { changeWorld } from "./fixtures/change-kit.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import * as digests from "../src/server/dropin-digest.ts";

after(cleanUp);

test("after a restart, an unrelated shared helper does not hold an unchanged app; a changed one that it imports does", async () => {
    const data = join(root, "digest-restart");
    let world = await changeWorld(data);

    try {
        writeFileSync(join(world.dropIns, "_mine.ts"), "export const mine = 1;\n");
        await world.change(
            {
                "solo.ts": `import { mine } from "./_mine.ts";\nexport default (_host: unknown, web: any) => {\n    web.route("GET", "v", () => ({ v: mine }));\n};\n`,
                "solo/pocket.json": JSON.stringify({ name: "solo", app: "alone", api: 3 }),
            },
            { app: "alone" },
            "On",
        );

        const { config, loader } = world.app;

        assert.ok(loader.enabled("solo.ts"));
        // The default of an npm, a gallery and a built app.
        config.setPiUpdates(config.extensionActivations["solo.ts"]!.transformation, false);

        writeFileSync(join(world.dropIns, "_other.ts"), "export const other = 1;\n");
        await world.close();
        world = await changeWorld(data);
        assert.equal(world.app.loader.held("solo.ts"), false, "an unrelated helper holds nothing");
        assert.ok(world.app.loader.runningVersion("solo.ts"), "the app runs");

        writeFileSync(join(world.dropIns, "_mine.ts"), "export const mine = 2;\n");
        await world.close();
        world = await changeWorld(data);
        assert.equal(world.app.loader.held("solo.ts"), true, "its own helper waits for the card");
        assert.equal(world.app.loader.runningVersion("solo.ts"), undefined);
    } finally {
        await world.close();
    }
});

/** A folder with the drop-in `a.ts`, and whether a change of each helper changes its digest. */
function folder(name: string, files: Record<string, string>) {
    const path = join(root, name);

    const save = (file: string, text: string) => {
        mkdirSync(dirname(join(path, file)), { recursive: true });
        writeFileSync(join(path, file), text);
    };

    for (const [file, text] of Object.entries(files)) {
        save(file, text);
    }

    const digest = () => digests.heldDigest(path, "a.ts");

    return {
        save,
        digest,
        covers(file: string) {
            const before = digest();

            save(file, `${files[file]}\n/* changed */`);

            const changed = digest() !== before;

            save(file, files[file]!);
            assert.equal(digest(), before);

            return changed;
        },
    };
}

const HELPERS = {
    "_one.ts": `export * from "./_two.ts";`,
    "_two.ts": "export const two = 2;",
    "_part.js": "export const part = 1;",
    "_look.css": "a {}",
    // It names a file outside of `a`, which `a` has nothing to do with.
    "_other.ts": `import "./other.ts";`,
};

test("the held digest covers the helpers that the code imports, and no other", () => {
    const a = folder("held", {
        ...HELPERS,
        "a.ts": `import { two } from "./_one.ts";\nexport default () => two;`,
        "a/index.js": `import "../_part.js";`,
        "a/look.css": `@import "../_look.css";`,
    });

    for (const [file, covered] of [
        ["_one.ts", true],
        ["_two.ts", true],
        ["_part.js", true],
        ["_look.css", true],
        ["_other.ts", false],
    ] as const) {
        assert.equal(a.covers(file), covered, file);
    }

    const before = a.digest();

    a.save("_new.ts", "export {};");
    assert.equal(a.digest(), before, "a new helper of another drop-in");
});

test("an import that the source hides counts, or every helper does", () => {
    const names = { ...HELPERS, "_other.ts": "export {};" };

    for (const [index, source] of [
        // Comments and escapes that a plain text search does not see.
        `import /* the two */ "./_two.ts";`,
        `import(/* now */ "./\\u005ftwo.ts");`,
        // Another name for require, and a file given to another loader.
        `const load = createRequire(import.meta.url); load("./_two");`,
        `new Worker(join(import.meta.dirname, "_two.ts"));`,
        // Only a run can tell.
        `const name = "./_" + "two.ts"; await import(name);`,
        `import { createRequire as make } from "node:module"; require(file);`,
        `enum NotErasable { A }`,
        `/* ${"x".repeat(8 * 1024 * 1024)} */`,
    ].entries()) {
        const a = folder(`hidden-${index}`, { ...names, "a.ts": source });

        assert.equal(a.covers("_two.ts"), true, source.slice(0, 80));
    }
});

test("a helper that is reached and names code outside is refused, and the card's digest still covers every helper", () => {
    const a = folder("refused", {
        ...HELPERS,
        "a.ts": `import "./_other.ts";`,
    });

    assert.throws(a.digest, /not one of its own files/);

    const b = folder("wide", { "a.ts": "export default () => [];", "_far.ts": "export {};" });
    const wide = () => digests.dropInDigest(join(root, "wide"), "a.ts");
    const before = [b.digest(), wide()];

    b.save("_far.ts", "export const far = 1;");
    assert.equal(b.digest(), before[0]);
    assert.notEqual(wide(), before[1]);
});
