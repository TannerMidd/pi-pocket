// `pi-pocket backup --verify` (Track A2, design §2.2 step 1): with the server stopped, it copies the data folder, opens
// the copy read-only, and checks it against the folder. A copy that differs by 1 byte fails the check.
import { cleanUp, context, owner, root } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { KNOT_STORE } from "../src/server/api/data.ts";
import { backupDataFolder, inspectData, verifyCopy } from "../src/server/backup.ts";
import { TIER_PINS_FILE } from "../src/server/data-web.ts";
import { KnotCatalogDoc } from "../src/server/docs.ts";
import { newKnotId } from "../src/server/knot-catalog.ts";
import { migrationHooks } from "../src/server/knot-migration.ts";

after(cleanUp);

const run = promisify(execFile);

test("a verified backup opens, matches its counts and hashes, and a changed byte fails it", async () => {
    migrationHooks.paused = true;

    const world = await openWorld(["universalKnots"]);
    const id = newKnotId();

    try {
        await world.app.harness.commit(async (tx) => {
            (await tx.doc(KnotCatalogDoc)).items[id] = {
                id,
                type: "acme.note",
                schemaVersion: 1,
                name: "Kept",
                ownerId: owner(world.app).id,
                createdAt: 1,
                updatedAt: 1,
                revision: 1,
                summary: {},
                storageRef: { mode: "envelope" },
                grants: { someone: "viewer" },
                groupGrants: {},
            };
        }, context);

        // A running server holds the folder: the backup refuses it.
        await assert.rejects(
            backupDataFolder({ data: world.data, to: join(root, "refused"), verify: true }),
            /already running/,
        );
    } finally {
        await world.close();
        migrationHooks.paused = false;
    }

    // The data engine's tier pins (`data-tiers.json`, Track A1) are stored data: the copy keeps and checks them.
    const pins = `${JSON.stringify({ version: 1, modules: { notes: { notes: "store" } } })}\n`;

    writeFileSync(join(world.data, TIER_PINS_FILE), pins);

    // The command line, as the owner runs it.
    const to = join(root, "backup-1");
    const cli = await run(
        process.execPath,
        [join(import.meta.dirname, "..", "bin", "pi-pocket.js"), "backup", "--verify", "--to", to],
        { env: { ...process.env, PI_POCKET_DIR: world.data } },
    );

    assert.match(cli.stdout, /Backup checked: .* \(1 knots, 0 links, 1 grants/);

    const marker = JSON.parse(readFileSync(join(world.data, KNOT_STORE.backupMarker), "utf8"));
    const copied = inspectData(to);

    assert.equal(marker.version, 1);
    assert.equal(marker.path, to);
    assert.deepEqual(
        { knots: marker.knots, links: marker.links, grants: marker.grants },
        { knots: 1, links: 0, grants: 1 },
    );
    assert.deepEqual(marker.documents, copied.documents);
    assert.ok(Object.keys(marker.documents).length > 3);
    await verifyCopy(world.data, to);

    assert.equal(readFileSync(join(to, TIER_PINS_FILE), "utf8"), pins);

    // 1 changed byte in the copy fails the check: in the config, and in the tier pins.
    for (const name of ["config.json", TIER_PINS_FILE]) {
        const file = join(to, name);
        const bytes = readFileSync(file);

        bytes[bytes.length - 2]! ^= 1;
        writeFileSync(file, bytes);
        await assert.rejects(verifyCopy(world.data, to), new RegExp(`${name} is not the same`));
        bytes[bytes.length - 2]! ^= 1;
        writeFileSync(file, bytes);
    }

    await verifyCopy(world.data, to);

    // An existing folder is never written over.
    await assert.rejects(
        backupDataFolder({ data: world.data, to, verify: true }),
        /does not exist yet/,
    );
    assert.ok(existsSync(to));
});
