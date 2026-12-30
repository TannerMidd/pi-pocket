// Several files of a drop-in go live as one: until then each tab, also one that opens meanwhile, gets the version before,
// whatever the order in which the files are written. Gates set the order, not the speed of the machine.
import { cleanUp, root, until } from "./helpers.ts";
import { noDirectoryWatch } from "./directory-watch.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { createRegistry } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import type { User } from "../src/server/config.ts";
import { HttpError } from "../src/server/errors.ts";
import { ExtensionWebs } from "../src/server/extension-web.ts";
import type { PocketHost } from "../src/server/host.ts";
import { extensionFile } from "../src/server/http/extension-routes.ts";
import { ExtensionLoader, type StagedClient } from "../src/server/reload.ts";
import {
    beginStage,
    checkLive,
    checkStage,
    putLive,
    readStage,
} from "../src/server/staged-dropins.ts";

after(cleanUp);

const owner = { role: "owner" } as User;

const still = () => {};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The whole drop-in as version `v`: the server's part, its helper, and 2 browser files. */
const version = (v: number): Record<string, string> => ({
    "board.ts": `import { v } from "./board/${v === 1 ? "old" : "new"}.ts";
export default (_host: object, web: any) => {
    web.client("board");
    web.route("GET", "v", () => ({ v }));
    web.onDispose(() => ((globalThis as any).gone ??= []).push(${v}));
};
`,
    [`board/${v === 1 ? "old" : "new"}.ts`]: `export const v: number = ${v};\n`,
    "board/index.js": `import { part } from "./part.js";\nexport const v = ${v};\nexport default () => part;\n`,
    "board/part.js": `export const part = ${v};\n`,
});

let folders = 0;

async function setUp(first = version(1), file = "board.ts") {
    const directory = join(root, `staged-${++folders}`);
    const builtIn = join(directory, "built-in");
    const notices: string[] = [];
    let told = 0;
    let on = true;

    mkdirSync(builtIn, { recursive: true });
    mkdirSync(join(directory, "drop-ins"), { recursive: true });

    const dropIn = realpathSync.native(join(directory, "drop-ins"));

    const write = (files: Record<string, string>, folder = dropIn) => {
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(dirname(join(folder, path)), { recursive: true });
            writeFileSync(join(folder, path), text);
        }
    };

    write(first);

    const start = () => {
        const webs = new ExtensionWebs({ changed: () => told++ });
        const loader = new ExtensionLoader(
            createRegistry(),
            {} as PocketHost,
            { builtIn, dropIn },
            () => on,
            { webs, notify: (_level, message) => notices.push(message) },
        );

        return { webs, loader };
    };

    const { webs, loader } = start();

    const http = createServer((request, response) => {
        try {
            extensionFile(
                { webs } as PocketApp,
                request,
                response,
                request.url!.split("/").slice(2),
                {
                    role: request.headers["x-role"] ?? "owner",
                    ...(request.headers["x-invited"] ? { sessions: ["1"] } : {}),
                } as User,
            );
        } catch (error) {
            response.statusCode = error instanceof HttpError ? error.status : 500;
            response.end();
        }
    });

    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const get = (path: string, headers: Record<string, string> = {}) =>
        fetch(base + path, { headers });
    const url = () => webs.clients(owner)[0]!.url;
    const number = async (path: string) =>
        Number(/= (\d+)/.exec(await (await get(path)).text())?.[1]);

    /** What a tab that opens now gets: each part's version. */
    const cold = async () => {
        const found = webs.match("board", "GET", ["v"], owner);

        assert.ok(found && "route" in found);

        return [
            await number(url()),
            await number(url().replace("index.js", "part.js")),
            (found.route.handle({} as never) as { v: number }).v,
        ];
    };

    /** Each file of the drop-in on disk. */
    const disk = () =>
        Object.fromEntries(
            (readdirSync(dropIn, { recursive: true }) as string[])
                .filter((path) => /^board[./]/.test(path) && /\.\w+$/.test(path))
                .sort()
                .map((path) => [path, readFileSync(join(dropIn, path), "utf8")]),
        );

    await loader.loadAll();
    loader.watch();
    // Let the watches start (FSEvents), as the other loader tests do.
    await pause(500);

    const stage = join(dropIn, ".staged", "board");

    return {
        dropIn,
        stage,
        loader,
        webs,
        notices,
        start,
        write,
        get,
        url,
        number,
        cold,
        disk,
        told: () => told,
        turn: (to: boolean) => (on = to),
        apply: (options: Partial<Parameters<ExtensionLoader["applyStaged"]>[1]> = {}) =>
            loader.applyStaged(file, { still, attempt: async () => {}, ...options }),
        /** The staged folder has version `v`, written in this order. */
        prepare(v: number, order: (paths: string[]) => string[] = (paths) => paths) {
            beginStage(dropIn, file);

            const files = version(v);

            for (const path of order(Object.keys(files))) {
                write({ [path]: files[path]! }, join(stage, "files"));
            }

            rmSync(join(stage, "files", "board/old.ts"), { force: true });
        },
        async close() {
            http.closeAllConnections();
            http.close();
            await loader.close();
        },
    };
}

test(
    "files written 1 by 1, in each order, reach no tab until both parts go live in 1 step",
    { skip: noDirectoryWatch },
    async () => {
        for (const order of [(paths: string[]) => paths, (paths: string[]) => paths.reverse()]) {
            const t = await setUp();

            try {
                const first = t.url();
                const before = t.disk();
                const told = t.told();
                let tried: StagedClient | undefined;

                beginStage(t.dropIn, "board.ts");

                for (const path of order(Object.keys(version(2)))) {
                    t.write({ [path]: version(2)[path]! }, join(t.stage, "files"));
                    // Longer than the watches and the loader wait after a save.
                    await pause(500);
                    assert.deepEqual(await t.cold(), [1, 1, 1], `after ${path}`);
                }

                rmSync(join(t.stage, "files", "board/old.ts"));

                const changes = await t.apply({
                    attempt: async (client) => {
                        tried = client;
                        assert.equal(client.replaces, first);
                        assert.deepEqual(await t.cold(), [1, 1, 1], "a tab that opens now");
                        assert.deepEqual(t.disk(), before);
                        assert.equal(t.url(), first, "no list names it");
                        assert.equal(await t.number(client.url), 2);

                        const answer = await t.get(client.url);

                        assert.equal(answer.headers.get("cache-control"), "private, no-store");
                        assert.equal((await t.get(client.url, { "x-role": "guest" })).status, 404);
                        assert.equal((await t.get(client.url, { "x-invited": "1" })).status, 404);
                    },
                });

                assert.deepEqual(changes, [
                    "board.ts",
                    "board/index.js",
                    "board/new.ts",
                    "board/old.ts",
                    "board/part.js",
                ]);
                assert.deepEqual(await t.cold(), [2, 2, 2]);
                assert.deepEqual(t.disk(), version(2));
                assert.equal(t.url(), tried!.url, "the tab imports it once");
                assert.match(t.url(), /^\/x\/board\/2-s[0-9a-f]{16}\/index\.js$/);
                assert.equal(t.told(), told + 1, "in 1 step");
                assert.equal((await t.get(first)).status, 404);
                assert.ok(!existsSync(join(t.stage, "files")), "nothing is left to apply");

                // The watches see the files change, and find what runs.
                await pause(700);
                assert.equal(t.url(), tried!.url);
                assert.equal(t.told(), told + 1);
                assert.deepEqual(await t.loader.probe("board.ts"), {
                    state: "current",
                    url: tried!.url,
                });
                assert.equal(t.loader.reapply("board.ts"), "same");

                // A save in place works as before: the browser's part alone, a helper, and the server's part.
                t.write({ "board/part.js": "export const part = 3;\n" });
                await until(() => t.url() !== tried!.url, "the save of a browser file");
                assert.deepEqual(await t.cold(), [2, 3, 2]);
                t.write({ "board/new.ts": "export const v = 4;\n" });
                await until(() => t.url().startsWith("/x/board/3-"), "the save of a helper");
                assert.deepEqual(await t.cold(), [2, 3, 4]);
            } finally {
                await t.close();
            }
        }
    },
);

test(
    "what cannot go live whole is refused, and nothing of the version that runs changes",
    { skip: noDirectoryWatch },
    async () => {
        const t = await setUp({ ...version(1), "board/notes.md": "mine\n" });

        try {
            const first = t.url();
            const before = t.disk();
            const status = JSON.stringify(t.loader.list());
            const bad: [RegExp, Record<string, string>][] = [
                [/Expected|Unexpected|syntax/i, { "board.ts": "export default (" }],
                [
                    /not today/,
                    { "board/new.ts": 'export const v = 1; throw new Error("not today");' },
                ],
                [/registered twice/, { "board.ts": doubled }],
                [/has no index\.js/, { "board/index.js": "" }],
                [
                    /gone\.ts, which is not one/,
                    { "board/new.ts": 'export const v = 1; import "./gone.ts";' },
                ],
                [
                    /outside the staged ES helpers/,
                    {
                        "board/new.ts": 'export { default as v } from "./part.cjs";',
                        "board/part.cjs": "module.exports = 2;",
                    },
                ],
                [
                    /CommonJS/,
                    {
                        "board/new.ts": 'export { default as v } from "./common.js";',
                        "board/common.js": "module.exports = 2;",
                    },
                ],
                [
                    /CommonJS/,
                    {
                        "board/new.ts": 'export { v } from "./legacy/value.js";',
                        "board/legacy/package.json": '{"type":"commonjs"}',
                        "board/legacy/value.js": "export const v = 2;",
                    },
                ],
                [/must use/, { "board/new.ts": 'export const v = 1; await import("#alias");' }],
                [
                    /outside the staged ES helpers/,
                    {
                        "board/new.ts":
                            'export const v = 1; await import(["..", "other.ts"].join("/"));',
                    },
                ],
                [/not one of the drop-in's own/, { "board.extra.ts": "export default () => {};" }],
                [/not one of the drop-in's own/, { "board.gallery.json": "{}" }],
                [
                    /_shared\.ts, which is not one/,
                    { "board/new.ts": 'export const v = 1; import "../_shared.ts";' },
                ],
                [/neither code nor a web file/, { "board/readme.txt": "x" }],
                [/not one of the drop-in's own/, { "other.ts": "x" }],
                [/no part of the browser module/, { "board.json": "{}" }],
                [/pocketApi|extension API/, { "board.ts": `export const pocketApi = 99;${plain}` }],
            ];

            for (const [why, files] of bad) {
                t.prepare(2);
                t.write(files, join(t.stage, "files"));

                if (files["board/index.js"] === "") {
                    rmSync(join(t.stage, "files", "board/index.js"));
                }

                await assert.rejects(t.apply(), why);
                assert.equal(t.url(), first);
                assert.deepEqual(t.disk(), before);
                assert.throws(() => beginStage(t.dropIn, "board.ts"), /already has changes/);
                rmSync(t.stage, { recursive: true });
            }

            t.prepare(2);
            let tried = "";

            await assert.rejects(
                t.apply({
                    attempt: async ({ url }) => {
                        tried = url;
                        assert.equal((await t.get(url)).status, 200);

                        throw new Error("the tab says no");
                    },
                }),
                /the tab says no/,
            );
            assert.equal((await t.get(tried)).status, 404, "its address is gone");
            await pause(700);
            assert.deepEqual(await t.cold(), [1, 1, 1]);
            assert.equal(t.url(), first, "nothing loads again");
            assert.equal(JSON.stringify(t.loader.list()), status, "and nothing failed");
            assert.deepEqual(
                t.notices.filter((each) => /board/.test(each)),
                [],
            );
            assert.equal(readFileSync(join(t.dropIn, "board/notes.md"), "utf8"), "mine\n");

            // The same staged files, once the tab takes them: another address.
            await t.apply({ attempt: async ({ url }) => assert.notEqual(url, tried) });
            assert.deepEqual(await t.cold(), [2, 2, 2]);
            assert.equal(readFileSync(join(t.dropIn, "board/notes.md"), "utf8"), "mine\n");
        } finally {
            await t.close();
        }

        // Links are never followed: such a drop-in is edited in place.
        const linked = await setUp();

        try {
            symlinkSync(join(linked.dropIn, "board/part.js"), join(linked.dropIn, "board/also.js"));
            assert.throws(() => beginStage(linked.dropIn, "board.ts"), /is a link.*in place/);
            assert.ok(!existsSync(join(linked.dropIn, ".staged")));
        } finally {
            await linked.close();
        }
    },
);

test(
    "a JS helper used by both parts switches once, and a later ordinary save also switches once",
    { skip: noDirectoryWatch },
    async () => {
        const helper = (part: number) =>
            `export const part = ${part}; export const address = import.meta.url;`;
        const t = await setUp({
            ...version(1),
            "board/old.ts": `import { part, address } from "./part.js?color=blue#chosen";
            const url = new URL(address);
            if (url.hash !== "#chosen" || url.searchParams.get("color") !== "blue" ||
                url.searchParams.get("v") !== new URL(import.meta.url).searchParams.get("v")) throw Error("wrong address");
            export const v: number = part;`,
            "board/part.js": helper(1),
        });

        try {
            const first = t.url();
            const old = route(t.webs);
            const { folder } = beginStage(t.dropIn, "board.ts");
            const changed = { "board/part.js": helper(2) };

            t.write(changed, folder);
            await assert.rejects(
                t.apply({
                    attempt: async ({ url }) => {
                        assert.equal(await t.number(url.replace("index.js", "part.js")), 2);
                        assert.deepEqual(await t.cold(), [1, 1, 1]);

                        throw new Error("failed validation");
                    },
                }),
                /failed validation/,
            );
            assert.equal(t.url(), first);
            assert.equal(t.disk()["board/part.js"], helper(1));
            assert.deepEqual(await t.apply(), ["board/part.js"]);
            assert.deepEqual(old.handle({} as never), { v: 1 });
            assert.deepEqual(await t.cold(), [1, 2, 2]);
            assert.equal(t.loader.reapply("board.ts"), "same");

            const told = t.told();
            const current = t.url();

            t.write({ "board/part.js": helper(3) });
            await until(() => t.url() !== current, "ordinary dual use save");
            assert.deepEqual(await t.cold(), [1, 3, 3]);
            await pause(700);
            assert.equal(t.told(), told + 1, "only one change reached the tabs");
            assert.match(t.url(), /^\/x\/board\/3-/);
        } finally {
            await t.close();
        }
    },
);

test("server-only JS and TS helpers use the staged graph, including across Undo and late imports", async () => {
    const t = await setUp({
        "board.ts": `import { v } from "./board/calc.js";
            export default (_host: object, web: any) => web.route("GET", "v", async ({ wait, late }) => {
                await wait;
                const next = late ? await import("./board/late.js") : await import("./board/calc.js");
                return [v, next.v];
            });`,
        "board/calc.js": `import { n } from "./lib/n.ts";
            import { snippet } from "pi-pocket/api/fence";
            export const v = snippet(String(n));`,
        "board/lib/n.ts": "export const n: number = 1;",
        "board/late.js": "export const v = 42;",
    });

    try {
        const { folder } = beginStage(t.dropIn, "board.ts");
        const before = route(t.webs).handle;
        const change = {
            "board/calc.js": `import { n } from "./lib/n.ts";
                import { snippet } from "pi-pocket/api/fence";
                export const v = snippet(String(n * 10));`,
            "board/lib/n.ts": "export const n: number = 2;",
        };

        t.write(change, folder);
        assert.deepEqual(await before({} as never), ["1", "1"]);
        assert.deepEqual(await t.apply(), Object.keys(change));

        const after = route(t.webs).handle;
        const gate = Promise.withResolvers<void>();
        const held = after({ wait: gate.promise } as never);

        assert.deepEqual(await after({} as never), ["20", "20"]);
        await t.apply({ undo: true });
        gate.resolve();
        assert.deepEqual(await held, ["20", "20"], "an old call uses the same version after Undo");
        assert.deepEqual(await route(t.webs).handle({} as never), ["1", "1"]);
        t.write({ "board/late.js": "export const v = 99;" });
        await assert.rejects(
            async () => after({ late: true } as never),
            /Import local helpers during setup/,
        );
    } finally {
        await t.close();
    }
});

test(
    "an ordinary CommonJS .js helper does not become an ES watch or a staged helper",
    { skip: noDirectoryWatch },
    async () => {
        const t = await setUp({
            "board.ts": `import value from "./_common.js";
                export default (_h, web) => { web.route("GET", "v", () => value); };`,
            "_common.js": "module.exports = { v: 1 };",
        });

        try {
            const old = route(t.webs);
            const answer = old.handle({} as never);
            const { folder } = beginStage(t.dropIn, "board.ts");

            t.write({ "board.ts": t.disk()["board.ts"] + "\n// changed" }, folder);
            await assert.rejects(t.apply(), /CommonJS/);
            t.write({ "_common.js": "module.exports = { v: 22 };" });
            await pause(700);
            assert.equal(route(t.webs).part, old.part);
            await t.loader.reload("board.ts");
            assert.equal(route(t.webs).handle({} as never), answer, "Node still owns its cache");
        } finally {
            await t.close();
        }
    },
);

test("a second entry and its assets never become this module's browser change", async () => {
    const t = await setUp({
        "board.ts": `export default (_host, web) => { web.client("board.client.js"); };`,
        "board.client.js": "export default () => 1;",
        "board.extra.ts": `export default () => {};`,
        "board.extra.js": "export default () => 3;",
    });

    try {
        const { folder, files } = beginStage(t.dropIn, "board.ts");

        assert.deepEqual(files.sort(), ["board.client.js", "board.ts"]);
        t.write({ "board.extra.js": "export default () => 4;" }, folder);
        await assert.rejects(t.apply(), /not one of the drop-in's own/);
        rmSync(join(folder, "board.extra.js"));
        t.write({ "board.client.js": "export default () => 2;" }, folder);
        assert.deepEqual(await t.apply(), ["board.client.js"]);
        assert.equal(t.disk()["board.extra.js"], "export default () => 3;");
        await t.apply({ undo: true });
        assert.equal(t.disk()["board.client.js"], "export default () => 1;");
    } finally {
        await t.close();
    }
});

test("explicit ES module endings in a private folder share the same staged graph", async () => {
    const t = await setUp({
        "board.ts": `import { v } from "./board/outer.mts";
            export default (_host, web) => { web.route("GET", "v", () => v); };`,
        "board/outer.mts": `import { n } from "./inner.mjs"; export const v: number = n;`,
        "board/inner.mjs": "export const n = 1;",
    });

    try {
        const { folder } = beginStage(t.dropIn, "board.ts");
        const first = route(t.webs);

        t.write({ "board/inner.mjs": "export const n = 2;" }, folder);
        await t.apply();
        assert.equal(first.handle({} as never), 1);
        assert.equal(route(t.webs).handle({} as never), 2);
        await t.apply({ undo: true });
        assert.equal(route(t.webs).handle({} as never), 1);
    } finally {
        await t.close();
    }
});

test("only the staged graph is closed to a first late import", async () => {
    const t = await setUp({
        "board.ts": `export default (_host, web) => { web.route("GET", "v", async () => (await import("./board/value.js")).v); };`,
        "board/value.js": "export const v = 1;",
    });

    try {
        const run = route(t.webs).handle;

        assert.equal(await run({} as never), 1, "ordinary saves retain lazy imports");
        const { folder } = beginStage(t.dropIn, "board.ts");

        t.write({ "board/value.js": "export const v = 2;" }, folder);
        await assert.rejects(t.apply(), /not the ones that run/);
        assert.equal(await run({} as never), 1);
    } finally {
        await t.close();
    }
});

test("a running JS helper must match the baseline, not just the file length", async () => {
    const t = await setUp({
        "board.ts": `import { v } from "./board.js"; export default (_host, web) => { web.route("GET", "v", () => v); };`,
        "board.js": "export const v = 1;",
    });

    try {
        // Begin immediately, before the ordinary watch has time to load this save.
        t.write({ "board.js": "export const v = 2;" });
        const { folder } = beginStage(t.dropIn, "board.ts");

        t.write({ "board.js": "export const v = 3;" }, folder);
        await assert.rejects(t.apply(), /not the ones that run/);
        assert.equal(route(t.webs).handle({} as never), 1);
        assert.equal(t.disk()["board.js"], "export const v = 2;");
        await t.loader.reload("board.ts");
        assert.deepEqual(await t.apply(), ["board.js"]);
        assert.equal(route(t.webs).handle({} as never), 3);
    } finally {
        await t.close();
    }
});

const sharedFiles = {
    "board.ts": `import { v } from "./_shared.ts";
        export default (_h: object, web: any) => { web.client("board"); web.route("GET", "v", () => ({ v })); };`,
    "board/index.js": "export default () => {};",
    "peer.ts": `import { v } from "./_shared.ts";
        export default (_h: object, web: any) => { web.route("GET", "v", () => v); };`,
    "_shared.ts": `import { n } from "./_value.js"; export const v: number = n;`,
    "_value.js": "export const n = 1;",
};

test(
    "shared helpers are read only; an explicit local copy changes just one consumer",
    { skip: noDirectoryWatch },
    async () => {
        const t = await setUp(sharedFiles);

        try {
            const value = () => (route(t.webs).handle({} as never) as { v: number }).v;
            const peer = route(t.webs, "peer");
            const shared = join(t.dropIn, "_shared.ts");
            const inode = statSync(shared).ino;
            const begin = () => beginStage(t.dropIn, "board.ts");
            const { folder, files } = begin();

            assert.deepEqual(files.sort(), ["board.ts", "board/index.js"]);
            t.write(
                { "board.ts": sharedFiles["board.ts"].replace("({ v })", "({ v: v + 1 })") },
                folder,
            );
            await t.apply({
                attempt: async ({ url }) => {
                    assert.equal(value(), 1);
                    assert.equal((await t.get(url.replace("index.js", "_value.js"))).status, 404);
                    assert.equal(peer.handle({} as never), 1);
                },
            });
            assert.equal(value(), 2);
            assert.equal(t.loader.reapply("board.ts"), "same");
            assert.equal((await t.get(t.url().replace("index.js", "_value.js"))).status, 404);
            assert.equal(existsSync(join(t.stage, "applied/files/_shared.ts")), false);
            await t.apply({ undo: true });
            assert.equal(value(), 1);

            begin();
            t.write(
                {
                    "board/own.ts": readFileSync(shared, "utf8")
                        .replace('"./_value.js"', '"../_value.js"')
                        .replace("= n;", "= n + 9;"),
                    "board.ts": sharedFiles["board.ts"].replace("./_shared.ts", "./board/own.ts"),
                },
                folder,
            );
            await t.apply();
            assert.equal(value(), 10);
            assert.equal(peer.handle({} as never), 1);
            assert.equal(route(t.webs, "peer").part, peer.part, "the peer did not reload");
            assert.equal(statSync(shared).ino, inode);
            assert.equal(readFileSync(shared, "utf8"), sharedFiles["_shared.ts"]);
            await t.apply({ undo: true });
            assert.equal(value(), 1);
            assert.equal(existsSync(join(t.dropIn, "board/own.ts")), false);
            assert.equal(route(t.webs, "peer").part, peer.part);

            t.write({ "_value.js": "export const n = 7;" });
            await until(
                () => value() === 7 && route(t.webs, "peer").handle({} as never) === 7,
                "ordinary shared watcher",
            );
        } finally {
            await t.close();
        }
    },
);

test("shared input drift refuses a delayed decision, Apply, precommit and Undo without writing it", async () => {
    const t = await setUp(sharedFiles);

    try {
        const { folder } = beginStage(t.dropIn, "board.ts");
        const edit = () => t.write({ "_value.js": "export const n = 9;" });
        const reset = () => t.write({ "_value.js": sharedFiles["_value.js"] });
        const first = t.url();

        t.write({ "board/index.js": "export default () => 2;" }, folder);
        const pinned = readStage(t.dropIn, "board.ts");

        edit();
        assert.throws(() => checkLive(t.dropIn, pinned), /Shared helpers changed/);
        assert.throws(() => checkStage(t.dropIn, pinned), /changed meanwhile/);
        await assert.rejects(t.apply(), /Shared helpers changed/);
        reset();
        await assert.rejects(t.apply({ attempt: async () => edit() }), /Shared helpers changed/);
        assert.equal(t.url(), first);
        assert.equal(t.disk()["board/index.js"], sharedFiles["board/index.js"]);
        reset();
        await t.apply();
        edit();
        await assert.rejects(t.apply({ undo: true }), /Shared helpers changed/);
        assert.equal(readFileSync(join(t.dropIn, "_value.js"), "utf8"), "export const n = 9;");
        assert.equal(t.disk()["board/index.js"], "export default () => 2;");
    } finally {
        await t.close();
    }
});

test("a shared import during validation reads the captured bytes, not a later save", async () => {
    const t = await setUp(sharedFiles);
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const signal = globalThis as typeof globalThis & { sharedInputGate?: () => Promise<void> };

    try {
        const { folder } = beginStage(t.dropIn, "board.ts");

        signal.sharedInputGate = () => {
            ready.resolve();

            return gate.promise;
        };

        t.write(
            {
                "board.ts": `await globalThis.sharedInputGate();
            const { v } = await import("./_shared.ts");
            if (v !== 1) throw Error("read another generation");
            export default (_h, web) => { web.client("board"); };`,
            },
            folder,
        );

        const applying = t.apply();

        await Promise.race([ready.promise, applying]);
        t.write({ "_value.js": "export const n = 2;" });
        gate.resolve();
        await assert.rejects(applying, /Shared helpers changed/);
        assert.equal(t.disk()["board.ts"], sharedFiles["board.ts"]);
    } finally {
        gate.resolve();
        delete signal.sharedInputGate;
        await t.close();
    }
});

test("shared dependencies stay outside the draft, legacy baselines and interrupted writes", async () => {
    const t = await setUp({
        ...sharedFiles,
        "board.extra.ts": server(13).replace('"v"', '"other"'),
    });

    try {
        const { folder, files } = beginStage(t.dropIn, "board.ts");
        const metadata = join(t.stage, "base.json");
        const base = JSON.parse(readFileSync(metadata, "utf8"));

        assert.ok(!files.includes("board.extra.ts"));
        t.write({ "_shared.ts": "export const v = 10;" }, folder);
        assert.throws(() => readStage(t.dropIn, "board.ts"), /not one of the drop-in's own/);
        assert.throws(() => beginStage(t.dropIn, "board.ts"), /not one of the drop-in's own/);
        rmSync(join(folder, "_shared.ts"));
        linkSync(join(t.dropIn, "_shared.ts"), join(folder, "board/copy.ts"));
        assert.throws(() => readStage(t.dropIn, "board.ts"), /link/);
        rmSync(join(folder, "board/copy.ts"));
        t.write({ "board/index.js": "export default () => 2;" }, folder);
        writeFileSync(metadata, JSON.stringify({ schema: 1, files: base.files }));
        await assert.rejects(t.apply(), /not one of its own files/);
        writeFileSync(metadata, JSON.stringify(base));

        const shared = join(t.dropIn, "_value.js");
        const interrupted = putLive(t.dropIn, readStage(t.dropIn, "board.ts"));

        assert.equal(existsSync(join(t.stage, "applying/files/_value.js")), false);

        const journal = join(t.stage, "applying/change.json");
        const saved = readFileSync(journal, "utf8");
        const damaged = JSON.parse(saved);

        damaged.after["_value.js"] = base.sharedDigests["_value.js"];
        writeFileSync(journal, JSON.stringify(damaged));
        assert.throws(interrupted.takeBack, /only the drop-in's own files/);
        assert.equal(readFileSync(shared, "utf8"), sharedFiles["_value.js"]);
        writeFileSync(journal, saved);
        t.write({ "_value.js": "export const n = 3;" });
        interrupted.takeBack();
        assert.equal(readFileSync(shared, "utf8"), "export const n = 3;");
        assert.equal(t.disk()["board/index.js"], sharedFiles["board/index.js"]);
        assert.equal(t.disk()["board.extra.ts"], server(13).replace('"v"', '"other"'));
    } finally {
        await t.close();
    }
});

const plain = `export default (_h: object, web: any) => { web.client("board"); };`;
const doubled = `export default (_h: object, web: any) => { web.client("board"); web.route("GET", "v", () => 1); web.route("GET", "v", () => 2); };`;

test(
    "a save, a switch, or an end of the request while the tab tries it keeps the version before",
    { skip: noDirectoryWatch },
    async () => {
        const t = await setUp();

        try {
            const first = t.url();

            // Saved after the copy was made, and before the apply.
            t.prepare(2);
            t.write({ "board/part.js": "export const part = 7;\n" });
            await until(() => t.url() !== first, "the save");
            await assert.rejects(t.apply(), /changed since: board\/part\.js/);
            assert.deepEqual(await t.cold(), [1, 7, 1], "the newer save stays");
            t.write(version(1));
            await until(async () => (await t.cold())[1] === 1, "the first files again");
            await until(async () => (await t.loader.probe("board.ts")).state === "current", "rest");

            const now = t.url();

            // During the attempt, with no time for a watch to see it.
            await assert.rejects(
                t.apply({ attempt: async () => t.write({ "board/part.js": "// late\n" }) }),
                /changed since: board\/part\.js|on disk are not the ones|changed meanwhile/,
            );
            assert.equal(t.url(), now);
            assert.equal(t.disk()["board/part.js"], "// late\n", "nobody's save is lost");
            assert.equal(t.disk()["board.ts"], version(1)["board.ts"]);
            t.write(version(1));
            await until(async () => (await t.loader.probe("board.ts")).state === "current", "rest");

            // The staged files change, or whoever asked may not any more.
            const before = t.disk();

            await assert.rejects(
                t.apply({
                    attempt: async () =>
                        t.write({ "board/part.js": "// other\n" }, join(t.stage, "files")),
                }),
                /staged files .* changed meanwhile/,
            );
            assert.match(
                readFileSync(join(t.stage, "files/board/part.js"), "utf8"),
                /other/,
                "and stay",
            );

            let asks = true;

            await assert.rejects(
                t.apply({
                    attempt: async () => void (asks = false),
                    still: () => {
                        if (!asks) {
                            throw new Error("not theirs now");
                        }
                    },
                }),
                /not theirs now/,
            );
            assert.deepEqual(t.disk(), before);

            // A newer load of it, and off and on again.
            await assert.rejects(
                t.apply({ attempt: async () => void (await t.loader.reload("board.ts")) }),
                /changed meanwhile/,
            );
            await assert.rejects(
                t.apply({
                    attempt: async () => {
                        t.turn(false);
                        await t.loader.apply("board.ts");
                    },
                }),
                /changed meanwhile/,
            );
            await assert.rejects(t.apply(), /is off/);
            t.turn(true);
            await t.loader.apply("board.ts");
            assert.deepEqual(t.disk(), before);
            assert.deepEqual(await t.cold(), [1, 1, 1]);
        } finally {
            await t.close();
        }
    },
);

test(
    "the last staged change goes back whole, once, and never over newer work",
    { skip: noDirectoryWatch },
    async () => {
        const t = await setUp();

        try {
            await assert.rejects(t.apply({ undo: true }), /no staged change/);
            t.prepare(2);
            chmodSync(join(t.dropIn, "board/index.js"), 0o640);
            await t.apply();

            const second = t.url();

            t.write({ "board/part.js": "export const part = 9;\n" });
            await until(() => t.url() !== second, "newer work");
            await assert.rejects(t.apply({ undo: true }), /changed since: board\/part\.js/);
            assert.deepEqual(await t.cold(), [2, 9, 2]);
            t.write({ "board/part.js": version(2)["board/part.js"]! });
            await until(async () => (await t.loader.probe("board.ts")).state === "current", "rest");
            await t.apply({ undo: true });
            assert.deepEqual(await t.cold(), [1, 1, 1]);
            assert.deepEqual(t.disk(), version(1));
            assert.match(t.url(), /-s[0-9a-f]{16}\//);
            await assert.rejects(t.apply({ undo: true }), /taken back already/);
        } finally {
            await t.close();
        }
    },
);

test("a change cut off by a crash goes back at the next start, but for a file edited since", async () => {
    const t = await setUp();

    try {
        const before = t.disk();

        t.loader.stopWatching();
        t.webs.stopWatching();
        t.prepare(2);
        // The process ends here: the files are in place, and nobody said that it is done.
        putLive(t.dropIn, readStage(t.dropIn, "board.ts"));
        assert.notDeepEqual(t.disk(), before);

        const again = t.start();

        await again.loader.loadAll();
        assert.deepEqual(t.disk(), before);
        assert.match(t.notices.join("\n"), /cut off, so its files from before are back/);
        assert.equal(again.webs.clients(owner)[0]!.url.split("/")[3]!.split("-")[0], "1");
        assert.ok(existsSync(join(t.stage, "files/board/new.ts")), "the staged files stay");
        await again.loader.close();

        putLive(t.dropIn, readStage(t.dropIn, "board.ts"));
        t.write({ "board/part.js": "// mine\n" });

        const third = t.start();

        await third.loader.loadAll();
        assert.deepEqual(t.disk(), { ...before, "board/part.js": "// mine\n" });
        assert.match(t.notices.at(-1)!, /edited since and stay: board\/part\.js/);
        await third.loader.close();
    } finally {
        await t.close();
    }
});

test(
    "a file that cannot be written puts the ones before it back",
    { skip: noDirectoryWatch || process.platform === "win32" || process.getuid?.() === 0 },
    async () => {
        const t = await setUp();
        const folder = join(t.dropIn, "board");

        try {
            const first = t.url();
            const before = t.disk();

            t.prepare(2);
            chmodSync(folder, 0o500);
            await assert.rejects(t.apply(), /EACCES/);
            chmodSync(folder, 0o700);
            assert.deepEqual(t.disk(), before);
            await pause(700);
            assert.equal(t.url(), first, "and nothing loads again");
            assert.deepEqual(await t.cold(), [1, 1, 1]);
        } finally {
            chmodSync(folder, 0o700);
            await t.close();
        }
    },
);

test("a drop-in with only a server's part needs no tab, and a page of an earlier version gets no new route", async () => {
    const t = await setUp({ "board.ts": server(1) });

    try {
        t.loader.stopWatching();
        beginStage(t.dropIn, "board.ts");
        t.write({ "board.ts": server(2) }, join(t.stage, "files"));

        let asked = false;

        await t.apply({ attempt: async () => void (asked = true) });
        assert.equal(asked, false);
        assert.equal(route(t.webs).handle({} as never), 2);
        assert.equal(t.webs.outdated(route(t.webs).part, "1"), false);
    } finally {
        await t.close();
    }

    const both = await setUp();

    try {
        const part = () => route(both.webs).part;

        assert.equal(both.webs.outdated(part(), "0"), false, "not after a plain load");
        both.prepare(2);
        await both.apply();
        assert.equal(both.webs.outdated(part(), "1"), true);
        assert.equal(both.webs.outdated(part(), "2"), false);
        assert.equal(both.webs.outdated(part(), undefined), false, "an older client");

        // A save of the browser part alone: the page from before it goes on with the same routes, as after a plain load.
        const staged = both.url();

        both.write({ "board/part.js": "export const part = 3;\n" });
        await until(() => both.url() !== staged, "the save of the browser part");
        assert.deepEqual(await both.cold(), [2, 3, 2]);
        assert.equal(both.webs.outdated(part(), "2"), false, "the page before that save");
        assert.equal(both.webs.outdated(part(), /\/(\d+)-/.exec(both.url())![1]), false);
        await both.loader.reload("board.ts");
        assert.equal(both.webs.outdated(part(), "2"), false, "a save is as before");
    } finally {
        await both.close();
    }
});

const server = (v: number) =>
    `export default (_h: object, web: any) => { web.route("GET", "v", () => ${v}); };`;

function route(webs: ExtensionWebs, name = "board") {
    const found = webs.match(name, "GET", ["v"], owner);

    assert.ok(found && "route" in found);

    return { part: found.part, handle: found.route.handle as (input: never) => unknown };
}

test("checkpoint.mjs copies, seals, and restores around a staged change", async () => {
    const t = await setUp();
    const data = join(root, "profile");

    try {
        mkdirSync(join(data, "extensions"), { recursive: true });
        t.write(version(1), join(data, "extensions"));

        const directory = realpathSync.native(join(data, "extensions"));
        const run = (action: string, ...more: string[]) =>
            JSON.parse(
                spawnSync(
                    process.execPath,
                    [
                        "docs/extensions/checkpoint.mjs",
                        action,
                        ...more,
                        "--root",
                        dirname(directory),
                        "--kind",
                        "extension",
                        "--name",
                        "board",
                    ],
                    { encoding: "utf8" },
                ).stdout,
            ) as { ok: boolean; reason?: string; state?: string };

        assert.equal(run("begin").ok, true);
        beginStage(directory, "board.ts");
        t.write(
            { "board/part.js": version(2)["board/part.js"]! },
            join(directory, ".staged/board/files"),
        );

        const change = readStage(directory, "board.ts");

        putLive(directory, change).done();
        assert.equal(
            run(
                "seal",
                "--slot",
                "1",
                "--expect",
                `board/part.js=${change.digests["board/part.js"]}`,
            ).state,
            "sealed",
        );
        assert.equal(run("restore", "--slot", "1").state, "restored");
        assert.equal(
            readFileSync(join(directory, "board/part.js"), "utf8"),
            version(1)["board/part.js"],
        );
    } finally {
        await t.close();
    }
});
