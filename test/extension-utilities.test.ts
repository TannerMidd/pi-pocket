import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { openNoFollow } from "pi-pocket/api/paths";
import { isEnvFile, secretKinds } from "pi-pocket/api/secrets";
import { trackClassifier } from "pi-pocket/api/classifier-activity";
import { trackClassifier as coreTracker } from "../src/server/classifier-activity.ts";
import { importProblems } from "../src/server/gallery/share.ts";
import { cleanUp, root } from "./helpers.ts";

after(cleanUp);

test("public paths require a real authorized local folder and a regular file within it", async () => {
    const folder = join(root, "approved");
    const sibling = join(root, "approved-elsewhere");

    mkdirSync(folder, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(folder, "inside"), "contents");
    writeFileSync(join(sibling, "outside"), "not readable here");
    symlinkSync(join(folder, "inside"), join(folder, "link"));
    symlinkSync(sibling, join(folder, "jump"), "dir");
    const handle = await openNoFollow(folder, "inside");

    try {
        assert.equal(await handle.readFile("utf8"), "contents");
    } finally {
        await handle.close();
    }

    for (const path of [
        "link",
        ".",
        "jump/outside",
        "../approved-elsewhere/outside",
        join(sibling, "outside"),
        "ssh://remote/inside",
    ]) {
        await assert.rejects(openNoFollow(folder, path));
    }

    await assert.rejects(openNoFollow("relative", "inside"));
});

test("the shared runtime has one classifier tracker, and secrets helpers give classifications, not values", () => {
    assert.equal(trackClassifier, coreTracker);
    assert.equal(isEnvFile(".env.local"), true);
    assert.equal(isEnvFile(".env.example"), false);
    assert.deepEqual(secretKinds("Bearer " + "a".repeat(32)), ["a bearer token"]);
});

test("a gallery drop-in can import a real public server utility, never a private, missing or browser path", () => {
    const problems = (file: string, spec: string) =>
        importProblems(
            "sample",
            [{ name: file, text: `import { quoted } from "${spec}";` }],
            new Set(),
        );

    assert.deepEqual(problems("sample.ts", "pi-pocket/api/fence"), []);
    // `web.store` tables come from `pi-pocket/store` (web.md).
    assert.deepEqual(problems("sample.ts", "pi-pocket/store"), []);

    for (const spec of [
        "pi-pocket/api/no-such-utility",
        "pi-pocket/src/server/app",
        "pi-pocket/api/../config",
        "pi-pocket/store/../config",
        "pi-pocket",
    ]) {
        assert.equal(problems("sample.ts", spec).length, 1);
    }

    assert.equal(problems("sample/index.js", "pi-pocket/api/fence").length, 1);
});
