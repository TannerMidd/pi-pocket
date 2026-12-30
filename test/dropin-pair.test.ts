// A drop-in's 2 parts go live together: the browser files that tabs get belong to the server's part that runs, in
// whatever order the watches report a save, and also when the new server's part does not load. Gates in the modules and
// the loader's own question (`runsLatest`) set the order, not the speed of the machine.
import { cleanUp, root, until } from "./helpers.ts";
import { noDirectoryWatch } from "./directory-watch.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { createRegistry } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import type { User } from "../src/server/config.ts";
import { HttpError } from "../src/server/errors.ts";
import { ExtensionWebs } from "../src/server/extension-web.ts";
import type { PocketHost } from "../src/server/host.ts";
import { extensionFile } from "../src/server/http/extension-routes.ts";
import { ExtensionLoader } from "../src/server/reload.ts";

after(cleanUp);

const skip = noDirectoryWatch;
const owner = { role: "owner" } as User;
const gates: Record<string, Promise<void>> = {};

(globalThis as unknown as { pairGates: typeof gates }).pairGates = gates;

/** A gate the test opens by hand. */
function gate(name: string): () => void {
    let open!: () => void;

    gates[name] = new Promise<void>((resolve) => (open = resolve));

    return open;
}

/** The server's part, version `v`: `setup` runs before it names its browser module. */
const server = (v: number, setup = "", access = "owner") => `
export default async (_host, web) => {
    ${setup}
    web.client("board", { access: "${access}" });
    web.route("GET", "v", () => ({ v: ${v} }));
};
`;

const BROKEN = `throw new Error("not today");`;

let folders = 0;

async function setUp(maxKeptBytes?: number) {
    const directory = join(root, `pair-${++folders}`);
    const builtIn = join(directory, "built-in");
    const dropIn = join(directory, "drop-ins");
    const notices: string[] = [];
    const count = { told: 0, asked: 0 };

    mkdirSync(builtIn, { recursive: true });
    mkdirSync(join(dropIn, "board"), { recursive: true });

    const webs = new ExtensionWebs({
        changed: () => count.told++,
        ...(maxKeptBytes === undefined ? {} : { maxKeptBytes }),
    });

    const loader = new ExtensionLoader(
        createRegistry(),
        {} as PocketHost,
        { builtIn, dropIn },
        () => true,
        { webs, notify: (_level, message) => notices.push(message) },
    );
    const runsLatest = webs.runsLatest;

    // An edit of the browser module was seen, and what the loader said of it.
    webs.runsLatest = (file) => {
        const latest = runsLatest(file);

        count.asked++;

        return latest;
    };

    const http = createServer((request, response) => {
        try {
            const parts = request.url!.split("/").slice(2);

            extensionFile({ webs } as PocketApp, request, response, parts, {
                role: request.headers["x-role"] ?? "owner",
            } as User);
        } catch (error) {
            response.statusCode = error instanceof HttpError ? error.status : 500;
            response.end();
        }
    });

    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const get = (path: string, role = "owner") =>
        fetch(base + path, { headers: { "x-role": role } });
    const url = (module = "board") =>
        webs.clients(owner).find((each) => each.module === module)!.url;

    const write = {
        server: (text: string) => writeFileSync(join(dropIn, "board.ts"), text),
        /** Both files of the browser module, as version `v`. */
        browser: (v: number) => {
            writeFileSync(join(dropIn, "board", "part.js"), `export const part = ${v};\n`);
            writeFileSync(join(dropIn, "board", "index.js"), `export const v = ${v};\n`);
        },
    };

    /** What a tab that opens now gets: each part's version. */
    const cold = async () => {
        const entry = await get(url());
        const part = await get(url().replace("index.js", "part.js"));
        const found = webs.match("board", "GET", ["v"], owner);

        assert.equal(entry.status, 200);
        assert.equal(part.status, 200);
        assert.ok(found && "route" in found);

        return [
            Number(/\d+/.exec(await entry.text())![0]),
            Number(/\d+/.exec(await part.text())![0]),
            (found.route.handle({} as never) as { v: number }).v,
        ];
    };

    write.browser(1);
    write.server(server(1));
    writeFileSync(join(dropIn, "other.js"), "export {};\n");
    writeFileSync(
        join(dropIn, "other.ts"),
        `export default (_host, web) => { web.client("other.js"); };\n`,
    );
    await loader.loadAll();
    loader.watch();

    // Let the watches start (FSEvents), as the other loader tests do.
    await new Promise((resolve) => setTimeout(resolve, 500));

    /** Wait until the loader was asked about an edit of the browser module that came after `since`. */
    const asked = (since: number) => until(() => count.asked > since, "the browser edit is seen");

    return {
        dropIn,
        loader,
        webs,
        notices,
        count,
        get,
        url,
        write,
        cold,
        asked,
        async close() {
            http.closeAllConnections();
            http.close();
            await loader.close();
        },
    };
}

test(
    "both parts saved together go live together, though the browser's edit is seen first",
    { skip },
    async () => {
        const t = await setUp();

        try {
            const open = gate("together");
            const first = t.url();
            const { asked, told } = t.count;

            t.write.browser(2);
            t.write.server(server(2, "await globalThis.pairGates.together;"));
            await t.asked(asked);

            assert.deepEqual(await t.cold(), [1, 1, 1], "a tab that opens now gets the old pair");
            assert.equal(t.url(), first);
            assert.equal(t.count.told, told, "no tab hears of half a version");

            open();
            await until(() => t.url() !== first, "the new pair");
            assert.deepEqual(await t.cold(), [2, 2, 2]);
            assert.equal(t.count.told, told + 1, "in 1 step");
        } finally {
            await t.close();
        }
    },
);

test(
    "a server's part that fails keeps the old pair, also for new tabs, until one loads",
    { skip },
    async () => {
        const t = await setUp();

        try {
            const first = t.url();
            const other = t.url("other");
            let { asked } = t.count;

            t.write.browser(3);
            t.write.server(server(3, BROKEN));
            await until(
                () => t.notices.some((each) => /^Kept the previous board/.test(each)),
                "it",
            );
            await t.asked(asked);
            assert.deepEqual(await t.cold(), [1, 1, 1]);

            // Another save of the browser module alone still belongs to the version that failed.
            asked = t.count.asked;
            t.write.browser(4);
            await t.asked(asked);
            assert.deepEqual(await t.cold(), [1, 1, 1]);
            assert.equal(t.url(), first);

            t.write.server(server(4));
            await until(() => t.url() !== first, "the repaired pair");
            assert.deepEqual(await t.cold(), [4, 4, 4]);
            assert.equal(t.url("other"), other, "no other module loads again");
        } finally {
            await t.close();
        }
    },
);

test(
    "each part alone goes live alone, and a server's part gives the browser a new address",
    { skip },
    async () => {
        const t = await setUp();

        try {
            let before = t.url();

            t.write.browser(2);
            await until(() => t.url() !== before, "the browser's part alone");
            assert.deepEqual(await t.cold(), [2, 2, 1]);
            assert.ok(!t.notices.some((each) => /^Reloaded/.test(each)), "no load of the server");

            // Saved a moment later: the page asked the old routes by now, so it must start again.
            before = t.url();
            t.write.server(server(2));
            await until(() => t.url() !== before, "a new address");
            assert.deepEqual(await t.cold(), [2, 2, 2]);
            assert.equal((await t.get(before)).status, 404, "an old address mixes no versions");
        } finally {
            await t.close();
        }
    },
);

test("other bytes with an earlier version's size and time get an address of their own", async () => {
    const t = await setUp();
    const files = ["index.js", "part.js"].map((name) => join(t.dropIn, "board", name));
    const seen = new Set<string>();

    /** Version `v` with the time `at`, applied with no wait for a watch. */
    const publish = (v: number, at: number) => {
        t.write.browser(v);
        files.forEach((path) => utimesSync(path, at, at));
        assert.equal(t.loader.reapply("board.ts"), "edited");
        assert.ok(!seen.has(t.url()), "no address comes back");
        seen.add(t.url());

        return t.url().split("/")[3]!;
    };

    try {
        const first = t.url().split("/")[3]!;

        seen.add(t.url());
        assert.match(first, /^1-[0-9a-f]{12}$/);

        const a = publish(2, 1000);

        assert.match(a, /^1-[0-9a-f]{12}$/, "a first use keeps the plain form");
        publish(3, 2000);
        assert.equal(publish(4, 1000), `${a}-1`);

        // The same bytes with a new time are no new version, and take no number.
        files.forEach((path) => utimesSync(path, 3000, 3000));
        assert.equal(t.loader.reapply("board.ts"), "same");
        assert.equal(t.url().split("/")[3], `${a}-1`);

        // Past the versions it remembers, each one gets a number, and none is forgotten.
        const later = Array.from({ length: 64 }, (_, at) => publish(5 + (at % 5), 4000 + at));

        assert.match(later.at(-1)!, /^1-[0-9a-f]{12}-\d+$/);
        assert.match(publish(3, 2000), /^1-[0-9a-f]{12}-\d+$/);

        // The next load of the server's part starts over, at the number of that load.
        await t.loader.reload("board.ts");
        assert.match(t.url().split("/")[3]!, /^2-[0-9a-f]{12}$/);
    } finally {
        await t.close();
    }
});

test("a look at the sources says when they differ or cannot be told, and changes nothing", async () => {
    const t = await setUp();
    const file = "board.ts";
    const page = join(t.dropIn, "board", "index.js");
    const helper = join(t.dropIn, "_help.ts");
    const state = async () => (await t.loader.probe(file)).state;

    try {
        // No watch from here: only what the look itself does counts.
        t.loader.stopWatching();
        t.webs.stopWatching();
        writeFileSync(helper, "export const v = 1;");
        t.write.server(`import { v } from "./_help.ts";\n${server(1).replace("v: 1", "v")}`);
        await t.loader.reload(file);

        const url = t.url();
        const count = { ...t.count };
        const files = [page, helper, join(t.dropIn, file)];

        assert.deepEqual(await t.loader.probe(file), { state: "current", url });

        for (const path of files) {
            const was = readFileSync(path);
            const { atimeMs, mtimeMs } = statSync(path);

            // Other bytes of the same size and time are found too.
            writeFileSync(path, String(was).replace("e", "E"));
            utimesSync(path, atimeMs / 1000, mtimeMs / 1000);
            assert.equal(await state(), "stale", path);
            writeFileSync(path, was);
            assert.equal(await state(), "current", path);
        }

        writeFileSync(join(t.dropIn, "board", "more.js"), "export {};");
        assert.equal(await state(), "stale", "a new file");
        rmSync(join(t.dropIn, "board", "more.js"));

        if (process.getuid?.() !== 0 && process.platform !== "win32") {
            chmodSync(page, 0);
            assert.equal(await state(), "unknown", "a file that cannot be read");
            chmodSync(page, 0o600);
        }

        t.loader.pause(true);
        assert.equal(await state(), "unknown", "loads are paused");
        t.loader.pause(false);
        assert.deepEqual(await t.loader.probe(file), { state: "current", url });
        assert.deepEqual(t.count, count, "nothing was asked, told, or loaded");

        // A browser module that is only counted in part.
        for (let at = 0; at <= 500; at++) {
            mkdirSync(join(t.dropIn, "board", `f${at}`));
        }

        assert.equal(await state(), "unknown", "past the limit");
        await t.loader.reload(file);
        assert.equal(await state(), "unknown", "also for a version that began so");

        t.write.server(BROKEN);
        await assert.rejects(t.loader.reload(file));
        assert.equal(await state(), "unknown", "the last load failed");
        assert.equal((await t.loader.probe("none.ts")).state, "unknown");
    } finally {
        await t.close();
    }
});

test("a look at a large drop-in lets others work, ends when asked, and misses no change meanwhile", async () => {
    const t = await setUp();
    const file = "board.ts";
    const large = (at: number) => join(t.dropIn, "board", `a${at}.js`);

    try {
        t.loader.stopWatching();
        t.webs.stopWatching();

        for (let at = 0; at < 6; at++) {
            writeFileSync(large(at), Buffer.alloc(6 * 1024 * 1024, "a"));
        }

        await t.loader.reload(file);

        const url = t.url();
        let turns = 0;

        const changing = (change: () => void) => {
            let first = true;

            return t.loader.probe(file, () => {
                if (first) {
                    change();
                }

                first = false;

                return true;
            });
        };

        assert.deepEqual(await t.loader.probe(file, () => ++turns > 0), { state: "current", url });
        assert.ok(turns > 1, "others had a turn");

        turns = 0;
        assert.equal((await t.loader.probe(file, () => ++turns < 1)).state, "unknown");
        assert.equal(turns, 1, "nothing more is read");

        // A file that was compared already, with its size and time put back.
        const { atimeMs, mtimeMs } = statSync(large(0));

        assert.equal(
            (
                await changing(() => {
                    writeFileSync(large(0), Buffer.alloc(6 * 1024 * 1024, "b"));
                    utimesSync(large(0), atimeMs / 1000, mtimeMs / 1000);
                })
            ).state,
            "stale",
        );
        writeFileSync(large(0), Buffer.alloc(6 * 1024 * 1024, "a"));
        assert.equal((await t.loader.probe(file)).state, "current");
        assert.equal(
            (await changing(() => t.write.server(`${server(1)}// newer`))).state,
            "stale",
            "the server's part, compared first",
        );
        t.write.server(server(1));
        assert.equal((await changing(() => t.loader.pause(true))).state, "unknown");
        t.loader.pause(false);

        const loading = await changing(() => void t.loader.reload(file));

        assert.notEqual(loading.state, "current", "a load began");
    } finally {
        await t.close();
    }
});

test("a helper of the server's part holds the browser's part back too", { skip }, async () => {
    const t = await setUp();
    const helper = join(t.dropIn, "_count.ts");
    const importing = `import { v } from "./_count.ts";\n${server(1).replace("v: 1", "v")}`;

    try {
        let before = t.url();

        writeFileSync(helper, "export const v = 1;");
        t.write.server(importing);
        await until(() => t.url() !== before, "the version with a helper");

        const { asked } = t.count;

        before = t.url();
        t.write.browser(2);
        writeFileSync(helper, "export const v = ;");
        await until(() => t.notices.some((each) => /^Kept the previous board/.test(each)), "it");
        await t.asked(asked);
        assert.deepEqual(await t.cold(), [1, 1, 1]);

        writeFileSync(helper, "export const v = 2;");
        await until(() => t.url() !== before, "the repaired helper");
        assert.deepEqual(await t.cold(), [2, 2, 2]);
    } finally {
        await t.close();
    }
});

test("a load that finishes after a newer save installs nothing", { skip }, async () => {
    const t = await setUp();

    try {
        const open = gate("late");
        const first = t.url();

        t.write.server(
            server(2, "globalThis.pairStarted = true; await globalThis.pairGates.late;"),
        );
        await until(
            () => (globalThis as { pairStarted?: boolean }).pairStarted === true,
            "the slow load",
        );

        // It would read version 3 of the browser's part, and version 3 of the server's part never loads.
        t.write.browser(3);
        t.write.server(server(3, BROKEN));
        open();
        await until(() => t.notices.some((each) => /^Kept the previous board/.test(each)), "it");
        assert.equal(t.url(), first);
        assert.deepEqual(await t.cold(), [1, 1, 1]);
    } finally {
        await t.close();
    }
});

test(
    "an edit of the browser's part while the server's part loads goes live after it",
    { skip },
    async () => {
        const t = await setUp();

        try {
            const open = gate("after");

            // The gate is after the browser's files were read.
            t.write.server(
                server(2).replace(
                    "web.route",
                    "globalThis.pairRead = true; await globalThis.pairGates.after;\n    web.route",
                ),
            );

            const { asked } = t.count;

            await until(
                () => (globalThis as { pairRead?: boolean }).pairRead === true,
                "the slow load",
            );
            t.write.browser(2);
            await t.asked(asked);
            assert.deepEqual(await t.cold(), [1, 1, 1]);
            open();
            await until(
                () => /v = 2/.test(String(t.webs.file("board", ["index.js"], owner)?.bytes)),
                "the edit that waited",
            );
            assert.deepEqual(await t.cold(), [2, 2, 2]);
        } finally {
            await t.close();
        }
    },
);

test(
    "past the memory limit a file is served from disk, but only as its version had it",
    { skip },
    async () => {
        const t = await setUp(30);

        try {
            const served = t.webs.file("board", ["part.js"], owner);
            const first = t.url();

            assert.ok(served?.sha256);
            assert.equal(served.bytes, undefined);
            assert.deepEqual(await t.cold(), [1, 1, 1]);

            const { asked } = t.count;

            t.write.browser(2);
            t.write.server(server(2, BROKEN));
            await t.asked(asked);
            assert.equal((await t.get(first.replace("index.js", "part.js"))).status, 404);

            t.write.server(server(2));
            await until(() => t.url() !== first, "the new pair");
            assert.deepEqual(await t.cold(), [2, 2, 2]);
        } finally {
            await t.close();
        }
    },
);

test("kept files reach only who may load them, and nothing through a link", { skip }, async () => {
    const t = await setUp();

    try {
        const first = t.url();
        const board = join(t.dropIn, "board");

        assert.equal((await t.get(first, "guest")).status, 404);
        assert.equal((await t.get(first.replace("index.js", "none.js"))).status, 404);
        assert.equal((await t.get(first.replace(/board\/[^/]+/, "board/"))).status, 404);

        // New on disk, with an edit that waits: it is not of the version that runs.
        const { asked } = t.count;

        t.write.server(server(2, BROKEN));
        writeFileSync(join(board, "new.js"), "export {};\n");
        await t.asked(asked);
        assert.equal((await t.get(first.replace("index.js", "new.js"))).status, 404);

        t.write.server(server(2));
        await until(() => t.url() !== first, "the new version");
        assert.equal((await t.get(t.url().replace("index.js", "new.js"))).status, 200);

        const second = t.url();

        renameSync(board, `${board}-moved`);
        symlinkSync(`${board}-moved`, board);
        assert.ok(existsSync(join(board, "index.js")));
        await until(() => t.url() !== second, "the link is seen");
        assert.equal((await t.get(t.url())).status, 404);
        assert.equal((await t.get(second)).status, 404);
    } finally {
        await t.close();
    }
});

/** Save a file again as it is, as some editors do: a new file in its place. */
function saveAgain(path: string): void {
    writeFileSync(`${path}.new`, readFileSync(path));
    renameSync(`${path}.new`, path);
}

/** Longer than each wait of the watches: what they would do is done. */
const watched = () => new Promise((resolve) => setTimeout(resolve, 900));

const loads = (t: { notices: string[] }) =>
    t.notices.filter((each) => /^Reloaded/.test(each)).length;

test(
    "applied again with the same bytes, what runs stays, and its watches go on",
    { skip },
    async () => {
        const t = await setUp();
        const helper = join(t.dropIn, "_count.ts");
        const sources = [
            helper,
            join(t.dropIn, "board.ts"),
            join(t.dropIn, "board", "index.js"),
            join(t.dropIn, "board", "part.js"),
        ];

        try {
            let before = t.url();

            writeFileSync(helper, "export const v = 1;");
            t.write.server(`import { v } from "./_count.ts";\n${server(1).replace("v: 1", "v")}`);
            await until(() => t.url() !== before, "the version with a helper");
            await watched();

            before = t.url();

            const { told } = t.count;
            const loaded = loads(t);

            assert.equal(t.loader.reapply("board.ts"), "same");

            for (const path of sources) {
                utimesSync(path, new Date(), new Date());
            }

            assert.equal(t.loader.reapply("board.ts"), "same", "touched");
            await watched();
            assert.equal(t.url(), before, "no late event loads it");

            sources.forEach(saveAgain);
            assert.equal(t.loader.reapply("board.ts"), "same", "saved again");
            await watched();
            assert.equal(t.url(), before);
            assert.equal(loads(t), loaded);
            assert.equal(t.count.told, told, "no tab loads anything");

            // The watches still see each part.
            t.write.browser(2);
            await until(() => t.url() !== before, "the browser's part");
            before = t.url();
            writeFileSync(helper, "export const v = 2;");
            await until(() => t.url() !== before, "the helper");
            assert.deepEqual(await t.cold(), [2, 2, 2]);
            assert.equal(loads(t), loaded + 1);

            // Only asked for by name does the same code load again.
            before = t.url();
            await t.loader.reload("board.ts");
            assert.notEqual(t.url(), before);
        } finally {
            await t.close();
        }
    },
);

test("applied again with other bytes, the part that changed goes live", { skip }, async () => {
    const t = await setUp();
    const index = join(t.dropIn, "board", "index.js");
    const entry = join(t.dropIn, "board.ts");

    try {
        let before = t.url();
        const loaded = loads(t);

        t.write.browser(2);
        assert.equal(t.loader.reapply("board.ts"), "edited");
        assert.notEqual(t.url(), before);
        assert.deepEqual(await t.cold(), [2, 2, 1], "the server's part did not load");
        before = t.url();
        await watched();
        assert.equal(t.url(), before, "the event of that edit has nothing more to do");
        assert.equal(loads(t), loaded);

        // Other bytes, with the size and the time as they were: only a load gives them an address of their own.
        for (const path of [index, entry]) {
            const time = new Date(Math.floor(Date.now() / 1000) * 1000);

            utimesSync(path, time, time);
            await watched();
            assert.equal(t.loader.reapply("board.ts"), "same");

            const { mtimeMs } = statSync(path);

            writeFileSync(path, readFileSync(path, "utf8").replace(/(v = |v: )\d/, "$13"));
            utimesSync(path, time, time);
            assert.equal(statSync(path).mtimeMs, mtimeMs);
            assert.equal(t.loader.reapply("board.ts"), undefined, path);
            await t.loader.reload("board.ts");
        }

        assert.deepEqual(await t.cold(), [3, 2, 3]);

        t.write.server(server(4));
        assert.equal(t.loader.reapply("board.ts"), undefined, "an edit of the server's part");
    } finally {
        await t.close();
    }
});

test("applied again after a failure or while a load is under way, it loads", { skip }, async () => {
    const t = await setUp();

    try {
        const first = t.url();

        t.write.server(server(2, BROKEN));
        await until(() => t.notices.some((each) => /^Kept the previous board/.test(each)), "it");
        t.write.server(server(1));
        assert.equal(
            t.loader.reapply("board.ts"),
            undefined,
            "the bytes that run, after a failure",
        );
        await t.loader.reload("board.ts");
        assert.notEqual(t.url(), first);
        assert.equal(t.loader.reapply("board.ts"), "same");

        t.loader.browserSays("board.ts", { url: t.url(), problem: "setup", error: "TypeError" });
        assert.equal(t.loader.reapply("board.ts"), undefined, "no page of it works in a tab");

        const open = gate("busy");

        t.write.server(server(2, "await globalThis.pairGates.busy;"));

        const loading = t.loader.reload("board.ts");

        t.write.server(server(1));
        assert.equal(t.loader.reapply("board.ts"), undefined, "a load is under way");
        open();
        await loading;
    } finally {
        await t.close();
    }
});

test(
    "an edit taken back before it loads leaves the watches of the version that runs",
    { skip },
    async () => {
        const t = await setUp();
        const helper = join(t.dropIn, "board", "count.ts");
        const importing = `import { v } from "./board/count.ts";\n${server(1).replace("v: 1", "v")}`;

        try {
            let before = t.url();

            writeFileSync(helper, "export const v = 1;");
            t.write.server(importing);
            await until(() => t.url() !== before, "the version with a helper");
            await watched();
            before = t.url();

            // A version with no helper, overtaken: the latest attempt then watches none.
            const open = gate("back");

            t.write.server(server(2, "await globalThis.pairGates.back;"));

            const loading = t.loader.reload("board.ts");

            await new Promise((resolve) => setTimeout(resolve, 50));
            t.write.server(importing);
            open();
            await loading;
            assert.equal(t.loader.reapply("board.ts"), "same");
            await watched();
            assert.equal(t.url(), before);

            writeFileSync(helper, "export const v = 2;");
            await until(() => t.url() !== before, "the helper is still watched");
            assert.deepEqual(await t.cold(), [1, 1, 2]);
        } finally {
            await t.close();
        }
    },
);
