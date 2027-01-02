// The showcases, ported to the beta 5 model (design §7), in their copies (`showcase-ports/`): each port passes its own
// tests with no resolver hook, opens the data that the unchanged showcase wrote (the beta 4 fixture) and reads the same,
// and turns on with the owner's cards counted. The ports are private, as the showcases are: with no ports, it skips.
import { cleanUp, root } from "./helpers.ts";
import { changeWorld } from "./fixtures/change-kit.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import {
    installShowcases,
    portRoot,
    portSkip,
    runOwnTests,
    type Showcase,
    SHOWCASES,
    showcaseSkip,
} from "./fixtures/showcases.ts";
import assert from "node:assert/strict";
import {
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test, { after } from "node:test";
import type { DepthFlag } from "../src/server/depth-flags.ts";

after(cleanUp);

const NAMES = Object.keys(SHOWCASES) as Showcase[];
const FIXTURE = join(import.meta.dirname, "fixtures/beta4-folder");
const slow = { skip: portSkip, timeout: 20 * 60_000 };

/** The module files of a port, by their path in a drop-in folder. */
function portFiles(name: Showcase): Record<string, Buffer> {
    const base = join(portRoot!, name, "extensions");
    const files: Record<string, Buffer> = {};

    for (const entry of SHOWCASES[name]) {
        const from = join(base, entry);
        const paths = statSync(from).isDirectory()
            ? readdirSync(from, { recursive: true, withFileTypes: true })
                  .filter((each) => each.isFile())
                  .map((each) => join(each.parentPath, each.name))
            : [from];

        for (const path of paths) {
            files[relative(base, path).split(sep).join("/")] = readFileSync(path);
        }
    }

    return files;
}

for (const name of NAMES) {
    test(`${name}, ported: its own tests pass with no resolver hook`, slow, async () => {
        const tests = readdirSync(join(portRoot!, name, "test"))
            .filter((file) => file.endsWith(".test.ts"))
            .map((file) => `test/${file}`);
        const run = await runOwnTests(name, tests, true);

        assert.equal(run.code, 0, run.output.slice(-4000));
        assert.equal(run.fail, 0);
        assert.ok(run.pass > 0);
        assert.ok(!existsSync(join(portRoot!, name, "test", "resolve.mjs")), "no resolver hook");
    });
}

test(
    "the ports make no op id of their own, and start no entry that their manifests name",
    { skip: portSkip },
    () => {
        for (const name of NAMES) {
            const code = Object.entries(portFiles(name))
                .filter(([path]) => /\.(ts|js)$/.test(path))
                .map(([, bytes]) => bytes.toString("utf8"))
                .join("\n");

            assert.doesNotMatch(code, /\b(?:withDurable|updateWithStore|removeWithStore)\(/, name);
            assert.doesNotMatch(code, /\bweb\.client\(|\bagentFacet\(/, name);
        }
    },
);

/**
 * The beta 4 fixture with `name` ported and the other showcase unchanged: every module loads, and each person reads what
 * they read on beta 4.
 */
async function opensBeta4Data(name: Showcase): Promise<void> {
    const made = JSON.parse(readFileSync(join(FIXTURE, "fixture.json"), "utf8")) as {
        flags: DepthFlag[];
        tokens: Record<string, string>;
    };
    const reads = JSON.parse(readFileSync(join(FIXTURE, "reads.json"), "utf8")) as Record<
        string,
        { status: number; body: unknown }
    >;
    const data = join(root, `ports-beta4-${name}`);

    cpSync(join(FIXTURE, "data"), data, { recursive: true });
    installShowcases(join(data, "extensions"));

    for (const [path, bytes] of Object.entries(portFiles(name))) {
        mkdirSync(dirname(join(data, "extensions", path)), { recursive: true });
        writeFileSync(join(data, "extensions", path), bytes);
    }

    const world = await openWorld(made.flags, undefined, data);
    const MOVES = new Set(["revision", "lastSeq"]);
    const plain = (value: unknown): unknown =>
        Array.isArray(value)
            ? value.map(plain)
            : typeof value === "object" && value !== null
              ? Object.fromEntries(
                    Object.entries(value)
                        .filter(([key]) => !MOVES.has(key))
                        .map(([key, item]) => [key, plain(item)]),
                )
              : value;

    try {
        for (const [person, token] of Object.entries(made.tokens)) {
            world.tokens.set(person, token);
        }

        // Each module that is on has no approval record yet: it asks once, and the owner approves it.
        for (const module of world.app.loader.list()) {
            if (world.app.loader.held(module.file)) {
                await world.app.loader.apply(module.file);
            }
        }

        for (const file of ["wickshade-studio.ts", "wickshade-studio-shell.ts", "data-lab.ts"]) {
            assert.equal(world.error(file), undefined, `${file} loads on the beta 4 data`);
        }

        for (const [read, was] of Object.entries(reads)) {
            const [who, path] = read.split(" ") as [string, string];
            const now = await world.call(path, { who });

            assert.deepEqual(
                { status: now.status, body: plain(now.body) },
                { status: was.status, body: plain(was.body) },
                read,
            );
        }
    } finally {
        await world.close();
    }
}

const compat = { ...slow, skip: portSkip || showcaseSkip };

test("Wickshade Studio, ported, opens the beta 4 data and reads the same", compat, () =>
    opensBeta4Data("wickshade-studio"),
);

test("Data Lab, ported, opens the beta 4 data and reads the same", compat, () =>
    opensBeta4Data("data-lab"),
);

test("Wickshade Studio, ported, turns on with 1 card", slow, async (t) => {
    const world = await changeWorld(join(root, "ports-wickshade"));

    try {
        const said = await world.change(
            portFiles("wickshade-studio"),
            { app: "wickshade-studio" },
            "Turn on Wickshade Studio",
        );

        t.diagnostic(`owner decisions: ${world.counts.cards} (beta 4: 13)`);
        assert.equal(world.counts.cards, 1, said);
        assert.ok(world.app.loader.enabled("wickshade-studio.ts"));
        assert.ok(world.app.loader.enabled("wickshade-studio-shell.ts"));
    } finally {
        await world.close();
    }
});
