// Import first: a private home, data folder, scripted provider and browser profile.
import { cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { DropInStatus } from "../src/server/dropin-status.ts";
import { createHandler } from "../src/server/http.ts";
import { clickNavigation } from "./navigation-click.ts";

after(cleanUp);

const cli = join(import.meta.dirname, "../docs/extensions/checkpoint.mjs");
const entry = "tally.ts";
const client = "tally/index.js";
const helper = "tally/lib/offset.ts";
const intended = (path: string, text: string) =>
    `${path}=${createHash("sha256").update(text).digest("hex")}`;

function run(args: string[], code = 0, node: string[] = []) {
    const result = spawnSync(process.execPath, [...node, cli, ...args], {
        encoding: "utf8",
        timeout: 10_000,
    });

    assert.equal(result.status, code, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
    const reply = JSON.parse(result.stdout);

    assert.equal(reply.ok, code === 0);

    return reply;
}

function fixture(server = "throw Error('must not run')", web = "old") {
    const data = mkdtempSync(join(root, "source-"));
    const base = join(data, "extensions");
    const path = (file: string) => join(base, file);
    const history = path(".before/tally");
    const slot = (n: number) => join(history, String(n));
    const read = (file: string) => readFileSync(path(file), "utf8");

    const write = (file: string, text: string) => {
        mkdirSync(dirname(path(file)), { recursive: true });
        writeFileSync(path(file), text);
    };

    const args = (action: string, ...flags: string[]) => [
        action,
        "--root",
        data,
        "--kind",
        "extension",
        "--name",
        "tally",
        ...flags,
    ];
    const call = (action: string, ...flags: string[]) => run(args(action, ...flags));
    const refuse = (action: string, ...flags: string[]) => run(args(action, ...flags), 2);
    const seal = (n: number, ...expected: string[]) =>
        call("seal", "--slot", String(n), ...expected.flatMap((hash) => ["--expect", hash]));

    const change = (text: string) => {
        const { slot } = call("begin");
        const hash = intended(entry, text);

        write(entry, text);
        seal(slot, hash);

        return slot;
    };

    write(entry, server);
    write(client, web);

    return { data, base, history, slot, path, read, write, args, call, refuse, seal, change };
}

test("only an explicit independent web drop-in, no defaults, activation, force or shared paths", () => {
    const { data, args, history, write, refuse } = fixture();

    run(["begin", "--kind", "extension", "--name", "tally"], 1);
    run(["begin", "--root", data, "--kind", "theme", "--name", "tally"], 1);
    run(args("restore", "--force"), 1);
    run(args("begin", "--extra", "_helper.ts"), 1);
    run(args("activate"), 1);
    run(args("begin", "--root", data), 1);

    for (const name of ["../data", "_shared", "node_modules", "tally.ts", "", "foo/bar"]) {
        run(["begin", "--root", data, "--kind", "extension", "--name", name], 1);
    }

    run(["begin", "--root", data, "--kind", "extension", "--name", "guard"], 2);
    write("tally.gallery.json", "managed");
    assert.equal(refuse("begin").reason, "gallery_changed");
    assert.equal(existsSync(history), false);
});

test("seal requires the planned bytes of every change, never adopts external work", () => {
    const { call, refuse, read, path, write } = fixture();
    const planned = intended(client, "planned");
    const reject = (...specs: string[]) =>
        refuse("seal", "--slot", "1", ...specs.flatMap((s) => ["--expect", s]));

    call("begin");
    write(client, "planned");
    reject();
    reject(planned, planned);
    reject(planned, "tally/missing.js=-");

    for (const path of [
        "tally//index.js",
        "../other.ts",
        "tally/../other.ts",
        "tally/./index.js",
        "tally\\index.js",
        "/tally.ts",
        "other.ts",
        "tally.more.js",
        "tally/.key.ts",
        "tally/node_modules/a.js",
        "tally.gallery.json",
        "_shared.ts",
        "tally.mjs",
        "tally/cache.json",
    ]) {
        assert.equal(reject(planned, intended(path, "test")).reason, "invalid_expectation");
    }

    write(client, "other editor");
    assert.deepEqual(reject(planned).conflicts, [client]);
    assert.equal(read(client), "other editor");
    write(client, "planned");
    write(helper, "manual");
    assert.deepEqual(reject(planned).conflicts, [helper]);
    unlinkSync(path(helper));
    write(entry, "manual");
    assert.deepEqual(reject(planned).conflicts, [entry]);
    assert.equal(call("status").state, "open");
    assert.equal(refuse("restore").reason, "unsealed_slot");
    assert.equal(refuse("begin").reason, "unsealed_slot");
    assert.equal(read(entry), "manual");
    write("tally.gallery.json", "managed");
    assert.equal(reject(planned).reason, "gallery_changed");
});

test("restore checks first, stages helpers before entry, removes only additions and keeps legacy copies", () => {
    const { call, refuse, read, write, path, slot, seal } = fixture("old entry");
    const added = "tally/new.js";
    const unrelated = [
        "_shared.ts",
        "other.ts",
        "tally.test.ts",
        "tally.json",
        "tally.more.js",
        ".status.json",
        ".edits/tally/draft/tally.ts",
        ".before/tally/1/tally.ts",
    ];

    for (const file of unrelated) {
        write(file, "keep");
    }

    write(helper, "old helper");
    assert.equal(call("begin").slot, 2);
    assert.deepEqual(readdirSync(join(slot(2), "files", "tally")).sort(), ["index.js", "lib"]);
    const expected = [
        intended(client, "B"),
        intended(entry, "B"),
        intended(added, "B"),
        `${helper}=-`,
    ];

    rmSync(path("tally/lib"), { recursive: true });
    write(added, "B");
    write(client, "B");
    write(entry, "B");
    seal(2, ...expected);
    const checked = call("restore", "--check");

    assert.deepEqual(checked.order, [client, helper, entry, added]);
    assert.equal(read(client), "B");
    assert.equal(read(entry), "B");
    assert.equal(existsSync(path(helper)), false);
    assert.deepEqual(readdirSync(slot(2)).sort(), ["files", "manifest.json"]);
    assert.deepEqual(call("restore", "--slot", "2").applied, checked.order);
    assert.equal(read(client), "old");
    assert.equal(read(entry), "old entry");
    assert.equal(read(helper), "old helper");
    assert.equal(existsSync(path(added)), false);
    assert.equal(call("status").state, "restored");
    assert.equal(refuse("restore", "--slot", "2").reason, "already_restored");
    refuse("restore");

    for (const file of unrelated) {
        assert.equal(read(file), "keep");
    }
});

test("the public CLI starter's exact sibling layout, including moves to and from a folder", () => {
    const starter = (ext: string) =>
        readFileSync(
            join(import.meta.dirname, `../docs/examples/plugin-starter/last-title.${ext}`),
            "utf8",
        ).replaceAll("last-title", "tally");
    const sibling = "tally.js";
    const server = starter("ts");
    const folderServer = server.replace('web.client("tally.js"', 'web.client("tally"');
    const { call, refuse, read, write, path, seal } = fixture(server);

    rmSync(path("tally"), { recursive: true });
    write(sibling, starter("js"));
    const next = starter("js").replace("Latest:", "Newest:");

    call("begin");
    write(sibling, next);
    seal(1, intended(sibling, next));
    call("restore");
    assert.equal(read(sibling), starter("js"));
    call("begin");
    write(client, next);
    assert.equal(
        refuse("seal", "--slot", "2", "--expect", intended(client, next)).reason,
        "dual_web_entry",
    );
    unlinkSync(path(sibling));
    refuse("seal", "--slot", "2", "--expect", intended(client, next));
    write(entry, folderServer);
    seal(2, `${sibling}=-`, intended(client, next), intended(entry, folderServer));
    call("restore");
    assert.equal(read(entry), server);
    assert.equal(read(sibling), starter("js"));
    assert.equal(existsSync(path(client)), false);

    const folder = fixture(folderServer);

    folder.call("begin");
    folder.write(sibling, next);
    folder.write(entry, server);
    unlinkSync(folder.path(client));
    folder.seal(1, `${client}=-`, intended(sibling, next), intended(entry, server));
    folder.call("restore");
    assert.equal(folder.read(client), "old");
    assert.equal(folder.read(entry), folderServer);
    assert.equal(existsSync(folder.path(sibling)), false);
});

test("unsupported files or ambiguous entries are never silently omitted", () => {
    for (const file of [
        "tally/items.json",
        "tally/.env",
        "tally/records.sqlite",
        "tally/node_modules/pkg.js",
        "tally.js",
    ]) {
        const { write, read, history, refuse } = fixture();

        write(file, "keep");
        const error = refuse("begin");

        assert.ok(error.conflicts.some((name: string) => file.startsWith(name)));
        assert.equal(existsSync(history), false);
        assert.equal(read(file), "keep");
    }
});

test("a no-op does not undo an earlier wish", () => {
    const { call, seal, change, refuse, read } = fixture();

    change("B");
    call("begin");
    assert.equal(seal(2, intended(entry, "B")).state, "noop");
    refuse("restore");
    assert.equal(read(entry), "B");
});

test("only a continuous chain can undo more than one wish, including a new branch", () => {
    const { call, change, read, write, refuse } = fixture("zero");

    change("one");
    change("two");
    change("three");
    assert.equal(refuse("restore", "--slot", "1").reason, "stale_slot");
    assert.equal(read(entry), "three");
    assert.equal(call("restore").slot, 3);
    assert.equal(read(entry), "two");
    assert.equal(call("restore").slot, 2);
    assert.equal(change("branch"), 4);
    assert.equal(call("restore").slot, 4);
    assert.equal(call("restore").slot, 1);
    assert.equal(read(entry), "zero");
    change("five");
    write(entry, "manual");
    change("six");
    call("restore");
    assert.equal(refuse("restore").reason, "source_drift");
    assert.equal(read(entry), "manual");
});

test("unknown, open, locked, malformed and incomplete checkpoints cannot change source", () => {
    const { call, change, read, write, refuse, path, history, slot } = fixture();

    change("keep");
    refuse("restore", "--slot", "2");
    mkdirSync(join(history, ".lock"));
    assert.equal(refuse("restore").reason, "locked");
    rmSync(join(history, ".lock"), { recursive: true });
    mkdirSync(join(history, "unknown"));
    assert.equal(refuse("restore").reason, "unknown_slot");
    rmSync(join(history, "unknown"), { recursive: true });
    mkdirSync(slot(2));
    refuse("restore", "--slot", "1");
    rmSync(slot(2), { recursive: true });
    const manifest = ".before/tally/1/manifest.json";
    const original = read(manifest);

    for (const broken of [
        "{",
        "{}\n",
        original.replace('"sealed"', '"restored"'),
        original.replace(client, "../other.ts"),
    ]) {
        write(manifest, broken);
        assert.equal(refuse("restore").reason, "corrupt_checkpoint");
    }

    write(manifest, original);
    const backup = ".before/tally/1/files/tally/index.js";

    write(backup, "bad");
    refuse("restore", "--check");
    unlinkSync(path(backup));
    refuse("restore");
    write(backup, "old");
    call("begin");
    assert.equal(refuse("restore", "--slot", "1").reason, "unsealed_slot");
    assert.equal(read(entry), "keep");
});

test("drift of the gallery marker, originals, additions or deletions stops the entire restore", () => {
    const { call, refuse, seal, read, write, path } = fixture();
    const added = "tally/added.css";
    const planned = [intended(entry, "B"), intended(added, "B"), `${helper}=-`];

    write(helper, "before");
    call("begin");
    unlinkSync(path(helper));
    write(added, "B");
    write(entry, "B");
    seal(1, ...planned);

    for (const file of ["tally.gallery.json", "tally/new.ts", helper]) {
        write(file, "new");
        refuse("restore", "--check");
        refuse("restore");
        assert.equal(read(entry), "B");
        assert.equal(read(file), "new");
        unlinkSync(path(file));
    }

    renameSync(path(added), path("outside"));
    refuse("restore");
    write(added, "B"); // New file, identical text. Do not remove it.
    assert.deepEqual(refuse("restore").conflicts, [added]);
    assert.equal(read(added), "B");
    write(client, "manual");
    assert.ok(refuse("restore").conflicts.includes(client));
    assert.equal(read(entry), "B");
    assert.equal(read(client), "manual");
});

test(
    "no links in source, parents, history or backups",
    { skip: process.platform === "win32" },
    () => {
        const { path, read, write, refuse, call, change, data, history, slot } = fixture();
        const other = path("other.ts");

        write("other.ts", "keep");
        symlinkSync(other, path("tally.js"));
        refuse("begin");
        unlinkSync(path("tally.js"));
        symlinkSync(other, path("tally/link.ts"));
        refuse("begin");
        unlinkSync(path("tally/link.ts"));
        linkSync(other, path("tally/link.ts"));
        refuse("begin");
        unlinkSync(path("tally/link.ts"));
        symlinkSync(data, path(".before"));
        refuse("begin");
        unlinkSync(path(".before"));
        change("keep too");
        symlinkSync(data, join(history, "2"));
        refuse("restore");
        unlinkSync(join(history, "2"));
        renameSync(path("tally"), path("aside"));
        symlinkSync(path("aside"), path("tally"));
        refuse("restore");
        unlinkSync(path("tally"));
        renameSync(path("aside"), path("tally"));
        call("restore", "--check");
        const backup = join(slot(1), "files", entry);

        unlinkSync(backup);
        symlinkSync(other, backup);
        refuse("restore");
        assert.equal(read("other.ts"), "keep");
        assert.equal(read(entry), "keep too");
    },
);

test("a failed entry swap reports the exact partial restore and keeps recovery files", () => {
    const { args, call, read, write, history, slot, path, seal } = fixture("previous");

    call("begin");
    const planned = [intended(client, "B"), intended(entry, "B")];

    write(client, "B");
    write(entry, "B");
    seal(1, ...planned);
    // The OS-backed files are real. Allow writes to the staging and client folders but not the entry.
    const reply = run(args("restore"), 1, [
        "--permission",
        "--allow-fs-read=*",
        `--allow-fs-write=${history}`,
        `--allow-fs-write=${path("tally")}`,
    ]);

    assert.equal(reply.reason, "partial_restore");
    assert.deepEqual(reply.applied, [client]);
    assert.deepEqual(reply.remaining, [entry]);
    assert.equal(read(client), "old");
    assert.equal(read(entry), "B");
    assert.equal(readFileSync(join(slot(1), "files", entry), "utf8"), "previous");
    assert.equal(readdirSync(join(slot(1), ".stage")).length, 1);
    assert.equal(JSON.parse(readFileSync(join(slot(1), "manifest.json"), "utf8")).state, "sealed");
});

// Real drop-in, only the public module APIs. A fresh import must use the same stored document.
const serverSource = (increment: number) => `/** Tally: count completed items. */
import { defineDoc } from "@earendil-works/pi-durable";
const Count = defineDoc({ kind: "x.tally.items", version: 1, scope: "session",
    initial: () => ({ value: 0 }), checkpointWhen: () => false });
export const pocketApi = 2;
export default function (_host, web) {
    web.client("tally", { access: "owner" });
    web.route("GET", "items", async req => (await req.snapshot(Count, req.context)) ?? { value: 0 });
    web.route("POST", "items", req => req.commit(async tx => {
        const count = await tx.doc(Count);
        count.value += ${increment};
        return { value: count.value };
    }));
}`;
const clientSource = (label: string) => `export const pocketApi = 2;
export default function (pocket) {
    const { html, useEffect, useState } = pocket;
    function Tally() {
        const [items, setItems] = useState(null);
        useEffect(() => { pocket.api("items").then(setItems); }, []);
        const add = () => pocket.api("items", {}).then(setItems);
        return html\`<button id="tally-add" onClick=\${add}>${label}: \${items?.value ?? "…"}</button>\`;
    }
    pocket.page({ id: "count", title: "Tally", component: Tally });
    pocket.rail({ id: "count", title: "Tally", icon: "pulse", page: "count" });
}`;

test(
    "Chromium: live client and server change, Undo keeps new data, stale recovery preserves newer work",
    { skip: findBrowser() ? false : "no Chromium" },
    async (t) => {
        const { data, call, refuse, read, write, seal, path } = fixture(
            serverSource(1),
            clientSource("Single"),
        );
        const app = await openApp(scriptedModel(), data);
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "tally-browser-")),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });

        const start = Date.now();

        await app.setExtensionEnabled(owner(app), entry, true);
        app.loader.watch();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        const fresh = async (since: number) => {
            await until(() => {
                if (!existsSync(path(".status.json"))) {
                    return false;
                }

                const status: DropInStatus = JSON.parse(read(".status.json")).extensions[entry];

                return (
                    status?.state === "loaded" &&
                    !!status.triedAt &&
                    Date.parse(status.triedAt) >= since &&
                    status.browser?.state === "loaded" &&
                    Date.parse(status.browser.reportedAt) >= since
                );
            }, "fresh server and browser load reports");
        };

        const shows = async (label: string) => {
            if (!(await page.waitFor({ text: label }))) {
                assert.fail(
                    `Expected ${label}: ${await page.evaluate("return document.body.innerText")}`,
                );
            }
        };

        const click = async (selector: string) => {
            assert.ok(await page.waitFor({ selector }), selector);
            await clickNavigation(page, { selector });
        };

        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await fresh(start);
        await click('.desktop-rail [data-nav="tools"]');
        await click('.nav-menu .rail-ext[title="Tally"]');
        await shows("Single: 0");
        await click("#tally-add");
        await shows("Single: 1");

        const { slot } = call("begin");
        const next = clientSource("Batch");
        const serverNext = serverSource(10);
        const plan = [intended(client, next), intended(entry, serverNext)];
        const edited = Date.now();

        assert.equal(read(client), clientSource("Single"));
        write(client, next);
        assert.equal(read(entry), serverSource(1));
        write(entry, serverNext);
        seal(slot, ...plan);
        await fresh(edited);
        await shows("Batch: 1");
        await click("#tally-add");
        await shows("Batch: 11");
        call("restore", "--slot", String(slot), "--check");
        const restored = Date.now();

        call("restore", "--slot", String(slot));
        await fresh(restored);
        await shows("Single: 11");
        await click("#tally-add");
        await shows("Single: 12");

        const later = call("begin");
        const planLater = intended(client, clientSource("Later"));

        assert.equal(read(client), clientSource("Single"));
        write(client, clientSource("Later"));
        seal(later.slot, planLater);
        await shows("Later: 12");
        const newer = Date.now();

        // An independent edit arrived after the seal. Neither half may go back now.
        write(client, clientSource("Manual"));
        write(entry, serverSource(3));
        await fresh(newer);
        assert.equal(refuse("restore", "--slot", String(slot)).reason, "stale_slot");
        assert.equal(refuse("restore", "--slot", String(later.slot)).reason, "source_drift");
        assert.equal(read(entry), serverSource(3));
        assert.equal(read(client), clientSource("Manual"));
        await shows("Manual: 12");
        await click("#tally-add");
        await shows("Manual: 15");
    },
);
