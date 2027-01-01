// `pi-pocket backup --verify` (Track A2, design §2.2 step 1): with the server stopped, it copies the data folder, opens
// the copy read-only, and checks it against the folder. A copy that differs by 1 byte fails the check.
import { cleanUp, context, owner, root } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { KNOT_STORE } from "../src/server/api/data.ts";
import { backupDataFolder, inspectData, verifyCopy } from "../src/server/backup.ts";
import { TIER_PINS_FILE } from "../src/server/data-web.ts";
import { KnotCatalogDoc } from "../src/server/docs.ts";
import { newKnotId } from "../src/server/knot-catalog.ts";

after(cleanUp);

const run = promisify(execFile);

test("a verified backup opens, matches its counts and hashes, and a changed byte fails it", async () => {
    // Made with knots off, as beta 4 left it: no move runs on it.
    const world = await openWorld([]);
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

// Windows has no owner, group, and other modes. Root reads a file with no read permission.
const noModes = process.platform === "win32" && "no POSIX modes";

/** A data folder with an empty database, and modes that let other accounts read. */
function openModesFolder(name: string): string {
    const data = join(root, name);

    mkdirSync(join(data, "extension-stores", "notes"), { recursive: true });

    const db = new DatabaseSync(join(data, "pocket.sqlite"));

    db.exec(
        "CREATE TABLE documents(id INTEGER, record TEXT, retired_at INTEGER);" +
            "CREATE TABLE document_revisions(document_id INTEGER, seq INTEGER, version INTEGER, kind TEXT, content TEXT)",
    );
    db.close();
    writeFileSync(join(data, "extension-stores", "notes", "rows"), "private");
    mkdirSync(join(data, "bin"));
    writeFileSync(join(data, "bin", "cloudflared"), "#!/bin/sh\n");
    chmodSync(join(data, "bin", "cloudflared"), 0o755);

    for (const path of ["pocket.sqlite", join("extension-stores", "notes", "rows")]) {
        chmodSync(join(data, path), 0o644);
    }

    return data;
}

test("only the owner can read a backup: folders 0700, files 0600", { skip: noModes }, async () => {
    const data = openModesFolder("modes");
    const to = join(root, "modes-backup", "copy");

    await backupDataFolder({ data, to, verify: true });

    const modes = Object.fromEntries(
        ["", ...(readdirSync(to, { recursive: true }) as string[]).sort()].map((path) => [
            path,
            (statSync(join(to, path)).mode & 0o777).toString(8),
        ]),
    );

    // A restore moves this folder into place, so these are the modes of the restored data folder. A program that the
    // data folder keeps must still run after it.
    assert.deepEqual(modes, {
        "": "700",
        bin: "700",
        "bin/cloudflared": "700",
        "extension-stores": "700",
        "extension-stores/notes": "700",
        "extension-stores/notes/rows": "600",
        "pocket.sqlite": "600",
    });
});

test(
    "a backup that fails leaves no partial copy",
    { skip: noModes || (process.getuid?.() === 0 && "root reads every file") },
    async () => {
        const data = openModesFolder("failing");
        const to = join(root, "failing-backups", "copy");

        writeFileSync(join(data, "unreadable"), "x");
        chmodSync(join(data, "unreadable"), 0);

        try {
            await assert.rejects(backupDataFolder({ data, to, verify: true }), /EACCES|EPERM/);
        } finally {
            chmodSync(join(data, "unreadable"), 0o600);
        }

        assert.deepEqual(readdirSync(join(root, "failing-backups")), []);
    },
);

test("of the copies that the check refused, only the newest one stays", async () => {
    const data = openModesFolder("refusing");
    const folder = join(root, "refused-backups");
    const backup = (name: string) =>
        backupDataFolder({ data, to: join(folder, name), verify: true });
    const kept = () => readdirSync(folder).sort();

    const sql = (statement: string) => {
        const db = new DatabaseSync(join(data, "pocket.sqlite"));

        db.exec(statement);
        db.close();
    };

    // A document with no base: the check refuses every copy.
    const damage = () => sql("INSERT INTO documents VALUES (1, '{}', NULL)");
    const refused = (name: string) => assert.rejects(backup(name), /has no base/);

    damage();
    await refused("one");
    await refused("two");
    assert.deepEqual(kept(), ["two"]);

    // Another folder at that path is not the refused copy: it stays.
    rmSync(join(folder, "two"), { recursive: true });
    mkdirSync(join(folder, "two"));
    await refused("three");
    assert.deepEqual(kept(), ["three", "two"]);

    // A refused copy whose database was written since is somebody's data: it stays.
    utimesSync(join(folder, "three", "pocket.sqlite"), new Date(), new Date(0));
    await refused("four");
    assert.deepEqual(kept(), ["four", "three", "two"]);

    // A checked backup is never deleted.
    sql("DELETE FROM documents");
    await backup("good");
    damage();
    await refused("five");
    assert.deepEqual(kept(), ["five", "good", "three", "two"]);
});
