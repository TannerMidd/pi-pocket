// Makes the beta 4 data-folder fixture (`data/`) on a throwaway 1.0.0-beta.4 server. Run it only by hand, with the
// code of the beta 4 release, never in a test:
//
//     node test/fixtures/beta4-folder/make.ts <beta 4 checkout> <folder with wickshade-studio/ and data-lab/>
//
// The beta 4 checkout is a git worktree at 11f2a9df with a `node_modules` link. The script turns on both showcases
// and the `book-club` example, drives their routes as the owner, and adds people, a group, grants on places, knots and
// record rows, and a staged change with its Undo. Then it closes the server and copies the data folder. The showcase
// code is not copied: `fixture.json` keeps the SHA-256 of each showcase file, and the tests copy the same files in.
// `reads.json` keeps what each person read. Run `npm run format` afterwards (Prettier lays out the 2 JSON files).
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeSecrets } from "./fake-secrets.ts";

const [checkout, showcases] = process.argv.slice(2);

if (!checkout || !showcases) {
    throw new Error("Give the beta 4 checkout and the folder of the 2 showcases.");
}

const here = import.meta.dirname;
const out = join(here, "data");
/**
 * Data Lab's engine is a machine build with the Polars addon. The fixture uses this stand-in drop-in instead: it offers
 * `cap:sql-engine` with no native code, so Data Lab's routes can write their records and store rows.
 */
const STAND_IN = `/** A stand-in for Data Lab's machine-built engine in the beta 4 fixture: it offers \`cap:sql-engine\` with no Polars. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export default (host: { dataDir: string }, web: any) => {
    const home = resolve(host.dataDir, "data-lab");

    web.provide(
        {
            status: () => ({ ready: true, engine: "stand-in" }),
            writeRows: ({ rows, to }: { rows: unknown[]; to: string }) => {
                const path = resolve(home, to);

                mkdirSync(dirname(path), { recursive: true });
                writeFileSync(path, JSON.stringify(rows));

                return { rows: rows.length };
            },
            describe: async () => ({ rows: 3, columns: [{ name: "at", type: "Datetime" }] }),
            query: async () => ({ columns: [], rows: [], ms: 0 }),
            explain: () => ({ plan: "" }),
        },
        { capability: "sql-engine" },
    );
};
`;
/** The reads that the fixture keeps: [person, path after `/api/`]. */
const READS = (board: string): [string, string][] => [
    ...["owner", "Sam", "Ana", "Gus"].map((who): [string, string] => [
        who,
        "knots?includeArchived=true&limit=100",
    ]),
    ["owner", "knots/sharing"],
    ["owner", "x/book-club/manage"],
    ["Sam", "x/book-club/books"],
    ["Gus", "x/book-club/books"],
    ["owner", "x/data-lab/state"],
    ["Sam", "x/data-lab/state"],
    ["owner", "x/data-lab/records/usage"],
    ["owner", "x/data-lab/store"],
    ["owner", `x/data-lab/boards/${board}`],
    ["Ana", `x/data-lab/boards/${board}`],
    ["owner", "x/wickshade-studio/scenes"],
    ["Gus", "x/wickshade-studio/scenes"],
];
const FLAGS = ["recordsV2", "ownedStores", "agentFacets", "depBuilder", "universalKnots"];
/** What the copy leaves out: locks, caches that the app makes again, and the showcase code. */
const SKIP = /^(?:harness\.lock.*|agent-facets|worktrees|background|uploads)$/;

process.env.PI_POCKET_SHOWCASES = showcases;

const { installShowcases, SHOWCASES, showcaseHashes } = await import("../showcases.ts");
const kit = await import(join(checkout, "test/fixtures/depth-kit.ts"));
const helpers = await import(join(checkout, "test/helpers.ts"));
const switches = await import(join(checkout, "src/server/extension-switches.ts"));
const world = await kit.openWorld(FLAGS);
const app = world.app;
const me = helpers.owner(app);

async function ok<T = Record<string, unknown>>(
    path: string,
    options?: { method?: string; body?: unknown; who?: string },
): Promise<T> {
    const reply = await world.call(path, options);

    if (reply.status >= 300) {
        throw new Error(`${path}: ${reply.status} ${reply.text}`);
    }

    return reply.body as T;
}

try {
    installShowcases(world.folder);
    writeFileSync(join(world.folder, "sql-engine-stand-in.ts"), STAND_IN);

    for (const file of ["book-club.ts", "book-club.js"]) {
        cpSync(join(checkout, "docs/examples/plugin-sharing", file), join(world.folder, file));
    }

    const sam = world.person("Sam", "guest");
    const ana = world.person("Ana", "viewer");
    const gus = world.person("Gus", "guest");
    const keys: Record<string, string> = {
        "sql-engine-stand-in.ts": "sql-engine-stand-in#3e6d8c1f7a02",
        "wickshade-studio.ts": "wickshade-studio#5b4f1d2e9a10",
        "wickshade-studio-shell.ts": "wickshade-studio#5b4f1d2e9a10",
        "data-lab.ts": "data-lab#0c7e3a9b4d21",
        "book-club.ts": "book-club#7a1f0e5c2b38",
    };

    // 1 app of 2 drop-ins (1 key), and 2 apps of 1.
    for (const [file, key] of Object.entries(keys)) {
        await app.setExtensionEnabled(
            me,
            file,
            true,
            "customization",
            switches.activation(app, file, key),
        );

        if (world.error(file)) {
            throw new Error(`${file}: ${world.error(file)}`);
        }
    }

    const session = await helpers.newSession(app);

    await helpers.say(app, session, "hello from beta 4");

    // Data Lab: the board knot, its place, the dataset knots, the source records and the starter store rows.
    const lab = await ok<{ place: string; board: string }>("x/data-lab/sync", { body: {} });
    const at = Date.UTC(2026, 0, 1);

    await ok("x/data-lab/import/usage", {
        body: {
            calls: [1, 2, 3].map((n) => ({
                id: `call_${n}`,
                at: at + n * 60_000,
                session,
                title: "hello",
                model: n === 3 ? "model-b" : "model-a",
                provider: "faux",
                input: 100 * n,
                output: 10 * n,
                cost: 0.001 * n,
                ms: 900,
            })),
        },
    });

    // Wickshade Studio: its records, a scene knot, and 1 job in its store.
    await ok("x/wickshade-studio/sync", { body: {} });

    const scene = await ok<{ id: string }>("x/wickshade-studio/scenes", {
        body: { name: "Teal drop", kind: "still" },
    });

    // Book club: records with row grants.
    let books = await ok<{ revision: string; rows: { id: string }[] }>("x/book-club/manage");

    books = await ok("x/book-club/add", { body: { revision: books.revision, title: "Dune" } });
    books = await ok("x/book-club/add", { body: { revision: books.revision, title: "Emma" } });
    await ok("x/book-club/share", {
        body: { revision: books.revision, row: books.rows[0]!.id, user: sam, access: "read" },
    });

    // Sharing: a group with 1 member, grants on the Data Lab place, and grants on knots.
    type Sharing = { revision: string; groups: { id: string; name: string }[] };
    let sharing = await ok<Sharing>("knots/sharing");

    sharing = await ok<Sharing>("knots/sharing", {
        body: { revision: sharing.revision, change: { create: "group", name: "Analysts" } },
    });

    const group = sharing.groups.find((each) => each.name === "Analysts")!.id;

    await ok("knots/sharing", {
        body: { revision: sharing.revision, change: { member: group, user: gus, include: true } },
    });
    await ok(`knots/places/${lab.place}/grants`, { body: { user: sam, access: "participate" } });
    await ok(`knots/places/${lab.place}/grants`, { body: { group, access: "read" } });
    await ok(`knots/${lab.board}/grants`, { method: "PUT", body: { userId: ana, role: "viewer" } });
    await ok(`knots/${scene.id}/grants`, {
        method: "PUT",
        body: { groupId: group, role: "participant" },
    });

    // A staged change of book club, live, with its Undo kept.
    const v2 = readFileSync(join(world.folder, "book-club.ts"), "utf8").replace(
        "/** A reading list.",
        "/** A reading list, version 2.",
    );

    await world.applyStaged("book-club.ts", { "book-club.ts": v2 });

    if (world.error("book-club.ts")) {
        throw new Error(`book-club.ts v2: ${world.error("book-club.ts")}`);
    }

    const knots = await ok<{ items: { id: string; type: string }[] }>(
        "knots?includeArchived=true&limit=100",
    );
    // What each person reads on beta 4. The beta 5 test reads the same paths and compares.
    const reads: Record<string, unknown> = {};

    for (const [who, path] of READS(lab.board)) {
        const reply = await world.call(path, { who });

        reads[`${who} ${path}`] = { status: reply.status, body: reply.body };
    }

    await world.close();

    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });

    for (const entry of readdirSync(world.data)) {
        if (!SKIP.test(entry)) {
            cpSync(join(world.data, entry), join(out, entry), { recursive: true });
        }
    }

    for (const entries of Object.values(SHOWCASES)) {
        for (const entry of entries) {
            rmSync(join(out, "extensions", entry), { recursive: true, force: true });
        }
    }

    // Links into the beta 4 checkout, which the app makes again at each start.
    for (const link of readdirSync(join(out, "extensions"), { withFileTypes: true })) {
        if (link.isSymbolicLink()) {
            rmSync(join(out, "extensions", link.name));
        }
    }

    // Fake tokens and no VAPID keys: the repository holds nothing that looks like a secret.
    const tokens = fakeSecrets(out, Object.fromEntries(world.tokens));

    writeFileSync(join(here, "reads.json"), JSON.stringify(reads, null, 4) + "\n");
    writeFileSync(
        join(here, "fixture.json"),
        JSON.stringify(
            {
                madeWith: "1.0.0-beta.4 (11f2a9df)",
                flags: FLAGS,
                people: { sam, ana, gus },
                // Fake sign-in tokens (`fake-secrets.ts`): they open only this fixture.
                tokens,
                group,
                session,
                dataLab: lab,
                scene: scene.id,
                books: books.rows.map((row) => row.id),
                activations: keys,
                knots: knots.items
                    .map(({ id, type }) => ({ id, type }))
                    .sort((a, b) => (a.id < b.id ? -1 : 1)),
                showcases: showcaseHashes(),
            },
            null,
            4,
        ) + "\n",
    );
    console.log(`Wrote ${out}`);
} catch (error) {
    await world.close().catch(() => {});

    throw error;
} finally {
    helpers.cleanUp();
}
