// A real beta 4 data folder loads on beta 5 with all its data (design §5 Track F, §6). `test/fixtures/beta4-folder/` was
// made on a throwaway 1.0.0-beta.4 server (`make.ts`) with both showcases, the `book-club` example and a stand-in SQL
// engine: records (with and without row grants), 2 owned stores, knots, people, a group, grants on a place and on
// knots, 1 app of 2 drop-ins, and a staged change with its Undo. `reads.json` holds what each person read on beta 4.
import { cleanUp, root } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import {
    installShowcases,
    showcaseHashes,
    showcaseRoot,
    showcaseSkip,
} from "./fixtures/showcases.ts";
import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import type { DepthFlag } from "../src/server/depth-flags.ts";

after(cleanUp);

const FIXTURE = join(import.meta.dirname, "fixtures/beta4-folder");
const made = JSON.parse(readFileSync(join(FIXTURE, "fixture.json"), "utf8")) as {
    flags: DepthFlag[];
    tokens: Record<string, string>;
    activations: Record<string, string>;
    showcases: Record<string, string>;
};
const reads = JSON.parse(readFileSync(join(FIXTURE, "reads.json"), "utf8")) as Record<
    string,
    { status: number; body: unknown }
>;
const SHOWCASE_FILES = new Set(["data-lab.ts", "wickshade-studio.ts", "wickshade-studio-shell.ts"]);
let copies = 0;

/**
 * An answer without what a read itself can move: `revision` tokens are opaque (a server may compute them another way),
 * and a store's `lastSeq` counts writes, which some reads make (Data Lab notes who visited).
 */
const MOVES = new Set(["revision", "lastSeq"]);
/** With no code for a knot's type, the host keeps the knot, but offers no capability and marks the type absent. */
const NO_TYPE = new Set([...MOVES, "capabilities", "available"]);

function plain(value: unknown, moves = MOVES): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => plain(item, moves));
    }

    if (typeof value === "object" && value !== null) {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([key]) => !moves.has(key))
                .map(([key, item]) => [key, plain(item, moves)]),
        );
    }

    return value;
}

/** A copy of the fixture's data folder, to open and change. */
function copy(): string {
    const data = join(root, `beta4-${++copies}`);

    cpSync(join(FIXTURE, "data"), data, { recursive: true });

    return data;
}

/**
 * The stored shape of a data folder: the schema version of each Durable document kind (its newest revision), and the
 * SQL of each table in each owned store. A change of shape changes a version or a table's SQL.
 */
function shape(data: string): {
    kinds: Record<string, number[]>;
    stores: Record<string, string[]>;
} {
    const kinds: Record<string, Set<number>> = {};
    const durable = new DatabaseSync(join(data, "pocket.sqlite"), { readOnly: true });

    try {
        const rows = durable
            .prepare(
                `SELECT d.kind AS kind, r.version AS version FROM documents d
                 JOIN document_revisions r ON r.document_id = d.id
                 WHERE r.seq = (SELECT MAX(seq) FROM document_revisions WHERE document_id = d.id)`,
            )
            .all() as { kind: string; version: number }[];

        for (const { kind, version } of rows) {
            (kinds[kind] ??= new Set()).add(version);
        }
    } finally {
        durable.close();
    }

    const stores: Record<string, string[]> = {};

    for (const module of readdirSync(join(data, "extension-stores"))) {
        if (module.startsWith(".")) {
            continue;
        }

        const store = new DatabaseSync(join(data, "extension-stores", module, "store.sqlite"), {
            readOnly: true,
        });

        try {
            stores[module] = (
                store
                    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
                    .all() as { sql: string }[]
            ).map((row) => row.sql);
        } finally {
            store.close();
        }
    }

    return {
        kinds: Object.fromEntries(
            Object.entries(kinds).map(([kind, versions]) => [kind, [...versions].sort()]),
        ),
        stores,
    };
}

/**
 * Open a copy of the fixture on this checkout, check each module, each read and the staged Undo, then close it and
 * compare the stored shapes. With `showcases` false, the showcase modules have no code: the host keeps their data,
 * and the test checks only what needs no showcase code.
 */
async function load(showcases: boolean): Promise<void> {
    const data = copy();
    const before = shape(data);

    if (showcases) {
        // The fixture was made with these exact showcase files. If they changed, make the fixture again (`make.ts`).
        assert.deepEqual(
            showcaseHashes(),
            made.showcases,
            `the showcases in ${showcaseRoot} are not the files that the fixture was made with`,
        );
        installShowcases(join(data, "extensions"));
    }

    const world = await openWorld(made.flags, undefined, data);

    try {
        for (const [name, token] of Object.entries(made.tokens)) {
            world.tokens.set(name, token);
        }

        // Each module of the fixture has no approval record yet: it asks once. The owner approves it, and it loads,
        // on, in its app.
        for (const [file, key] of Object.entries(made.activations)) {
            if (!showcases && SHOWCASE_FILES.has(file)) {
                continue;
            }

            assert.ok(world.app.loader.held(file), `${file} asks once`);
            await world.app.loader.apply(file);

            const module = world.app.loader.list().find((each) => each.file === file);

            assert.equal(module?.enabled, true, `${file} is on`);
            assert.equal(module?.error, undefined, `${file} loads`);
            assert.equal(world.app.config.extensionActivations[file]?.transformation, key);
        }

        // Each person reads what they read on beta 4: records, row grants, stores, knots, places, groups, grants.
        for (const [read, was] of Object.entries(reads)) {
            const [who, path] = read.split(" ") as [string, string];

            if (!showcases && /^(?:x\/(?:data-lab|wickshade-studio)\/)/.test(path)) {
                continue;
            }

            const now = await world.call(path, { who });

            const moves = showcases ? MOVES : NO_TYPE;

            assert.deepEqual(
                { status: now.status, body: plain(now.body, moves) },
                { status: was.status, body: plain(was.body, moves) },
                read,
            );
        }

        // The staged change of beta 4 keeps its Undo.
        const live = () => readFileSync(join(world.folder, "book-club.ts"), "utf8");

        assert.match(live(), /version 2/);
        await world.undo("book-club.ts");
        assert.doesNotMatch(live(), /version 2/);
        assert.equal(world.error("book-club.ts"), undefined);
    } finally {
        await world.close();
    }

    // Beta 5 reads and writes this data in the shapes that beta 4 stored: no kind changes its version, no store table
    // its SQL, and no kind goes away.
    const now = shape(data);

    for (const [kind, versions] of Object.entries(before.kinds)) {
        assert.deepEqual(now.kinds[kind], versions, `the stored shape of ${kind}`);
    }

    assert.deepEqual(now.stores, before.stores);
}

test("the beta 4 fixture loads on beta 5 with all its data", { skip: showcaseSkip }, () =>
    load(true),
);

test("without the showcases' code, the rest of the beta 4 fixture loads", () => load(false));
