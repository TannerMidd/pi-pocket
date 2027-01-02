// The one-time adoption of what beta 4 ran (Astra round 5 of beta 5): its candidates are written once, before any load
// of the first beta 5 start, and a retry after a crash before the marker adopts only those, with the same bytes.
import { cleanUp, oldProfile, openApp, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ConfigStore } from "../src/server/config.ts";

const data = join(root, "adoption-crash");
let app: Awaited<ReturnType<typeof openApp>> | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

test("a crash before the adoption's marker adopts nothing new on the retry", async () => {
    await oldProfile(data);

    const config = new ConfigStore(data);
    const folder = join(data, "extensions");
    const save = (name: string, code: string) => writeFileSync(join(folder, `${name}.ts`), code);

    assert.equal(config.approvalsAdopted(), false);
    mkdirSync(folder, { recursive: true });
    save(
        "ready",
        'export default (_h: any, web: any) => { web.route("GET", "label", () => 1); };\n',
    );
    save("broken", 'export default () => { throw new Error("old setup failed"); };\n');

    for (const name of ["ready", "broken"]) {
        config.setExtensionEnabled(`${name}.ts`, true);
    }

    const child = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "fixtures", "adoption-crash-child.ts"), data],
        { env: { ...process.env, NODE_TEST_CONTEXT: undefined }, timeout: 20000, encoding: "utf8" },
    );

    assert.equal(child.status, 72, child.stderr);

    const before = new ConfigStore(data);

    assert.equal(before.approvalsAdopted(), false);
    assert.ok(before.approvedReach("ready.ts"), "the module that loaded was adopted");
    assert.equal(before.approvedReach("broken.ts"), undefined, "the one that failed was not");

    // Both change before the retry: a route for viewers. Neither is adopted: they wait for a card.
    const next =
        'export default (_h: any, web: any) => { web.route("GET", "label", () => 2, { access: "view" }); };\n';

    save("ready", next);
    save("broken", next);
    app = await openApp(scriptedModel(), data);
    assert.equal(app.config.approvalsAdopted(), true);

    const label = (name: string) =>
        app!.webs.live(`${name}.ts`)?.routes[0]?.handle({} as never) as unknown;

    assert.notEqual(label("ready"), 2);
    assert.notEqual(label("broken"), 2);
    assert.equal(app.config.approvedReach("broken.ts"), undefined);
});
