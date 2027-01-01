// `off` by app after the host itself replaced a member's file (design §2.4 rule 8): an edit that Pi applied (with "Let
// Pi update this app") or that a card applied keeps the app's record, so 1 card turns the whole app off. A file that a
// hand replaced outside the host is still refused, with the review message: that check protects the owner.
import { cleanUp, root } from "./helpers.ts";
import { changeWorld } from "./fixtures/change-kit.ts";
import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";

after(cleanUp);

const member = (module: string, version = 1) => ({
    [`${module}.ts`]: `export default (_host: unknown, web: any) => {\n    web.route("GET", "v", () => ({ v: ${version} }));\n};\n`,
    [`${module}/pocket.json`]: JSON.stringify({ name: module, app: "pair", api: 3 }),
});

test("after Pi's edit, off by app takes 1 card; a file replaced by hand is still refused", async () => {
    const world = await changeWorld(join(root, "app-off"));
    const on = (file: string) => world.app.loader.enabled(file);

    try {
        await world.change({ ...member("core"), ...member("shell") }, { app: "pair" }, "On");
        assert.equal(world.counts.cards, 1);
        assert.ok(on("core.ts") && on("shell.ts"));

        // Pi edits 1 member: no card, as the owner lets Pi update a local app.
        await world.change(member("shell", 2), { file: "shell.ts" }, "Edit");
        assert.equal(world.counts.cards, 1);

        // Off by app: exactly 1 card, and the tap turns both members off.
        const said = await world.call({ action: "off", app: "pair", summary: "Off" });

        assert.equal(world.counts.cards, 2, said);
        assert.ok(!on("core.ts") && !on("shell.ts"), said);

        // On again, then a hand replaces a member outside the host: refused, with no card.
        await world.call({ action: "apply", app: "pair", summary: "On" });
        assert.equal(world.counts.cards, 3);
        assert.ok(on("shell.ts"));

        const path = join(world.dropIns, "shell.ts");

        writeFileSync(`${path}.new`, member("shell", 3)["shell.ts"]!);
        renameSync(`${path}.new`, path);

        const refused = await world.call({ action: "off", app: "pair", summary: "Off" });

        assert.match(
            refused,
            /shell\.ts was replaced\. Review the current files explicitly instead/,
        );
        assert.equal(world.counts.cards, 3);
        assert.ok(on("core.ts"));
    } finally {
        await world.close();
    }
});
