/** Two publishers, one typed reader. No registry, live install or package scripts. */
import { cleanUp, newSession, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { createHandler } from "../src/server/http.ts";
import { applyNpm, npmDetails, prepareNpm } from "../src/server/npm-extensions.ts";
import { npmCommand } from "../src/server/npm-install.ts";
import { compatible, contract, receipt } from "../src/server/npm-package.ts";

const repo = join(import.meta.dirname, "..");
const example = (path: string) => readFileSync(join(repo, "docs/extensions/npm", path), "utf8");
const original = "@orchard/table";
const alternate = "@market/sql";
const chart = "@terrace/chart";
const service = "cap:fruit-table";
const offer = { capability: "fruit-table", version: "1.0.0" };
const need = { version: "^1", contract: { ...offer, version: "^1" } };

after(cleanUp);

/** Adapt the public named example once. Both runs use the same chart, type import and guest checks. */
function projects(dir: string) {
    const folder = (name: string) => join(root, dir, name);
    const reader = folder("chart");
    const table = folder("table");
    const sql = folder("sql");
    const write = (path: string, manifest: object) =>
        writeFileSync(join(path, "package.json"), JSON.stringify(manifest));
    const readerPackage = JSON.parse(example("chart/package.json"));

    mkdirSync(reader, { recursive: true });
    readerPackage.piPocket.requires[original] = need;
    write(reader, readerPackage);
    writeFileSync(
        join(reader, "fruit-chart.ts"),
        example("chart/fruit-chart.ts").replace('"fruit-table"', '"cap:fruit-table"'),
    );
    writeFileSync(join(reader, "plugin.test.mjs"), example("chart/plugin.test.mjs"));

    function provider(path: string, name: string, module: string, version: string) {
        const pkg = JSON.parse(example("table/package.json"));
        const code = example("table/fruit-table.ts")
            .replace(original, name)
            .replace("} satisfies Table);", '} satisfies Table, { capability: "fruit-table" });');

        mkdirSync(path);
        pkg.piPocket = { module, api: 2, contract: offer };
        write(path, { ...pkg, name, version, files: [`${module}.ts`, "contract.d.ts"] });
        writeFileSync(join(path, `${module}.ts`), code);
        writeFileSync(join(path, "contract.d.ts"), example("table/contract.d.ts"));
    }

    provider(table, original, "fruit-table", "1.0.0");
    provider(sql, alternate, "orchard-sql", "7.0.0");

    return { reader, table, sql };
}

test("capability and module names are distinct, exact, versioned receipt declarations", () => {
    const entry = {
        name: original,
        module: "fruit-table",
        version: "1.1.0",
        api: 2,
        integrity: `sha512-${"a".repeat(86)}==`,
        files: { "fruit-table.ts": "a".repeat(64) },
        contract: offer,
    };
    const read = (fields: object) => receipt(Buffer.from(JSON.stringify({ ...entry, ...fields })));
    const peer = read({});

    assert.deepEqual(peer.contract, offer);
    assert.ok(compatible(original, need, peer));
    assert.ok(!compatible(original, need, { ...peer, version: "7.0.0" }));
    assert.ok(
        !compatible(original, need, {
            ...peer,
            contract: { name: "fruit-table", version: "1.0.0" },
        }),
    );
    assert.ok(!compatible(original, need, { ...peer, contract: { ...offer, version: "2.0.0" } }));
    assert.ok(!compatible(original, "^1", { ...peer, name: alternate }));
    assert.throws(() => read({ requires: { [alternate]: need } }), /requires/);
    assert.throws(
        () => contract({ name: "fruit-table", version: "1.0.0" }, "orchard-sql"),
        /must match/,
    );

    for (const invalid of [
        { ...offer, name: "fruit-table" },
        { ...offer, version: "^1" },
        { ...offer, other: true },
        ...["", "X", "cap:fruit-table", "_", "1table", "a".repeat(65), 1].map((capability) => ({
            ...offer,
            capability,
        })),
    ]) {
        assert.throws(() => read({ contract: invalid }), /contract/);
    }

    assert.throws(
        () =>
            read({
                requires: { [alternate]: { ...need, contract: { ...offer, version: "invalid" } } },
            }),
        /contract/,
    );
});

test("plugin test pairs the unchanged chart with either publisher and checks the selected type export", () => {
    const { reader, table, sql } = projects("cli");

    const run = (status: number, mode: string, ...peers: string[]) => {
        const result = spawnSync(
            process.execPath,
            [join(repo, "bin/pi-pocket.js"), "plugin", mode, reader, ...peers],
            {
                cwd: root,
                encoding: "utf8",
                env: {
                    ...process.env,
                    PATH: join(repo, "node_modules/.bin") + delimiter + process.env.PATH,
                    HOME: join(root, "home"),
                    USERPROFILE: join(root, "home"),
                },
                timeout: 90000,
            },
        );
        const output = result.stdout + result.stderr;

        assert.ifError(result.error);
        assert.equal(result.status, status, output);

        return output;
    };

    assert.match(run(0, "test", table), /current: plugin.test.mjs passed/);
    assert.match(run(0, "test", sql), /current: plugin.test.mjs passed/);
    assert.match(run(1, "check", table, sql), /ambiguous provider for cap:fruit-table/i);

    // The alternate still implements its own declared types. Only the unchanged reader should fail.
    for (const file of ["contract.d.ts", "orchard-sql.ts"]) {
        const path = join(sql, file);

        writeFileSync(path, readFileSync(path, "utf8").replace("counts(", "totals("));
    }

    assert.match(run(1, "check", sql), /fruit-chart.ts.*TS2339.*counts/);
});

test("live swaps follow the selected module; npm checks require one current declaration and pin it", async (t) => {
    const { reader, table, sql } = projects("install");
    const app = await openApp(scriptedModel());
    const user = owner(app);
    const server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/`;
    const id = await newSession(app);

    const call = async (path: string, fruit?: string, status = 200) => {
        const response = await fetch(`${url}${path}/${id}`, {
            method: fruit ? "POST" : "GET",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: fruit && JSON.stringify({ fruit }),
        });

        assert.equal(response.status, status);

        return response.json();
    };

    const registry = new Map<string, Buffer>();

    const publish = (folder: string, version?: string) => {
        const manifest = join(folder, "package.json");
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));

        if (version) {
            pkg.version = version;
            writeFileSync(manifest, JSON.stringify(pkg));
        }

        const { name } = pkg;
        const { file, shell } = npmCommand();
        const pack = spawnSync(
            shell ? `"${file}"` : file,
            ["pack", "--offline", "--ignore-scripts", "--silent"],
            { cwd: folder, shell, encoding: "utf8" },
        );

        assert.equal(pack.status, 0, pack.stderr);
        const bytes = readFileSync(join(folder, pack.stdout.trim()));
        const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        const base = "https://registry.npmjs.org";
        const tarball = `${base}/${name}/-/${name.split("/").at(-1)}-${pkg.version}.tgz`;

        registry.set(
            `${base}/${name.replace("/", "%2f")}/latest`,
            Buffer.from(
                JSON.stringify({ name, version: pkg.version, dist: { integrity, tarball } }),
            ),
        );
        registry.set(tarball, bytes);
    };

    app.gallery.fetch = async (url) => {
        const bytes = registry.get(url);

        assert.ok(bytes, url);

        return new Response(new Uint8Array(bytes));
    };

    const apply = async (name: string, action = "install") => {
        const plan = await prepareNpm(app, action, name);

        await applyNpm(app, user, plan, plan.preview.digest);
    };

    const update = () => prepareNpm(app, "update", chart);
    const file = (name: string) => join(app.dataDir, "extensions", name);
    const dependents = (name: string) => npmDetails(app).get(name)?.dependents;
    const bars = () => call("fruit-chart/chart");

    publish(reader);
    await assert.rejects(prepareNpm(app, "install", chart), /cap:fruit-table/);
    publish(table);
    await apply(original);
    await apply(chart);
    const revision = app.loader.runningVersion("fruit-chart.ts");

    await call("fruit-table/rows", "plum");
    assert.deepEqual(await bars(), { bars: ["plum ▇"] });
    publish(reader, "1.1.0");
    const old = await update();

    publish(sql);
    await apply(alternate);
    assert.equal(app.webs.provider(service), "fruit-table");
    assert.deepEqual(dependents("fruit-table.ts"), [chart]);
    assert.equal(dependents("orchard-sql.ts"), undefined);
    await assert.rejects(update(), /ambiguous provider/);
    await app.setExtensionEnabled(user, "fruit-table.ts", false);
    assert.throws(old.still, /requirements changed/);
    assert.equal(app.webs.provider(service), "orchard-sql");
    assert.deepEqual(await bars(), { bars: [] }, "no records transfer by capability");
    await call("orchard-sql/rows", "pear");
    assert.deepEqual(await bars(), { bars: ["pear ▇"] });
    assert.equal(app.loader.runningVersion("fruit-chart.ts"), revision);
    assert.deepEqual(dependents("orchard-sql.ts"), [chart]);
    assert.equal(dependents("fruit-table.ts"), undefined);
    assert.match(npmDetails(app).get("fruit-chart.ts")!.npm!, /cap:fruit-table/);
    assert.match(
        (await prepareNpm(app, "remove", alternate)).preview.summary,
        /needs cap:fruit-table/,
    );
    const plan = await update();

    assert.match(
        plan.preview.summary,
        /@market\/sql@7.0.0 · cap:fruit-table contract 1.0.0.*orchard-sql.ts/,
    );
    const source = join(sql, "orchard-sql.ts");

    writeFileSync(
        source,
        readFileSync(source, "utf8").replace('capability: "fruit-table"', 'capability: "another"'),
    );
    publish(sql, "7.1.0");
    await assert.rejects(apply(alternate, "update"), /must provide.*cap:fruit-table/);
    assert.deepEqual(await bars(), { bars: ["pear ▇"] });
    await app.setExtensionEnabled(user, "orchard-sql.ts", false);
    await call("fruit-chart/chart", undefined, 409);
    assert.throws(plan.still, /cap:fruit-table/);

    // The runtime alias alone is not a contract or npm provenance.
    const local = "local-tree.ts";
    const declare = (value: object) =>
        writeFileSync(file("local-tree.contract.json"), JSON.stringify(value));

    writeFileSync(
        file(local),
        'export default (_, web) => { web.provide({}, { capability: "fruit-table" }); };',
    );
    declare({ name: "local-tree", version: "1.0.0" });
    await app.setExtensionEnabled(user, local, true);
    await assert.rejects(update(), /declares local-tree, not cap:fruit-table/);
    declare({ ...offer, version: "2.0.0" });
    await app.reloadExtension(local);
    await assert.rejects(update(), /does not satisfy/);
    declare(offer);
    await assert.rejects(update(), /Reload local-tree.ts/);
    await app.reloadExtension(local);
    const localPlan = await update();

    assert.match(localPlan.preview.summary, /local cap:fruit-table contract 1.0.0, not npm/);
    assert.deepEqual(dependents(local), [chart]);
    declare({ ...offer, version: "1.0.1" });
    assert.throws(localPlan.still, /Reload local-tree.ts/);
    await app.setExtensionEnabled(user, local, false);
    await app.setExtensionEnabled(user, "fruit-table.ts", true);
    assert.deepEqual(await bars(), { bars: ["plum ▇"] });
});
