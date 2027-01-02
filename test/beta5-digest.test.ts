// The digest that holds a save (design §2.4 rule 7): a shared helper (`_*.ts`) that a drop-in does not import never
// holds it. A helper that it imports does (its trace).
import { cleanUp, root } from "./helpers.ts";
import { changeWorld } from "./fixtures/change-kit.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

test("the card's digest covers every shared helper", () => {
    const path = join(root, "wide");

    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "a.ts"), "export default () => [];");
    writeFileSync(join(path, "_far.ts"), "export {};");

    const before = digests.dropInDigest(path, "a.ts");

    writeFileSync(join(path, "_far.ts"), "export const far = 1;");
    assert.notEqual(digests.dropInDigest(path, "a.ts"), before);
});
