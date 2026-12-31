/** Indexed queries and migrations through the owning and a separate consuming drop-in. */
import { cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { RecordIndexes } from "../src/server/record-index.ts";
import { history } from "../src/server/record-schema.ts";
import type { ManagedAccess } from "../src/server/record-stores.ts";
import type { RecordQueryResult } from "../types/pocket.d.ts";

after(cleanUp);

async function setup(t: TestContext, dir: string, source?: string) {
    const data = join(root, dir);
    const folder = join(data, "extensions");
    const path = join(folder, "work.ts");

    mkdirSync(folder, { recursive: true });

    if (source) {
        writeFileSync(path, source);
    } else {
        for (const file of [
            "project-data.ts",
            "project-data.js",
            "project-dashboard.ts",
            "project-dashboard.js",
            "project-forecast.ts",
        ]) {
            copyFileSync(new URL(`../docs/examples/${file}`, import.meta.url), join(folder, file));
        }
    }

    const start = async () => {
        const app = await openApp(scriptedModel(), data);
        const listen = { host: "127.0.0.1", port: 0 };
        const server = createServer(createHandler({ app, listen, restart: () => {} }));

        await new Promise<void>((done) => server.listen(listen, done));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        return { app, server, base };
    };

    let running = await start();

    const stop = async () => {
        running.server.closeAllConnections();
        running.server.close();
        await running.app.close();
    };

    t.after(stop);
    const enabled = (on: boolean, name = "work") =>
        running.app.setExtensionEnabled(owner(running.app), `${name}.ts`, on);
    const guest = running.app.config.addUser("Lee", "guest");

    const api = async <T = RecordQueryResult>(
        route: string,
        body?: object,
        token = running.app.config.ownerToken,
        status = 200,
    ) => {
        const response = await fetch(`${running.base}/api/${route}`, {
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
        const text = await response.text();

        assert.equal(response.status, status, `${route}: ${text.slice(0, 400)}`);

        return JSON.parse(text) as T;
    };

    if (source) {
        await enabled(true);
    }

    return {
        ...running,
        guest,
        api,
        enabled,
        async change(next: string) {
            writeFileSync(path, next);
            await running.app.loader.reload("work.ts");
        },
        async restart(next: string) {
            await stop();
            writeFileSync(path, next);
            running = await start();
        },
    };
}

const work = `export const pocketApi = 2;
export default (_, web) => {
    const options = { grants: true, scope: "app" };
    const projects = web.records("projects", { ...options, versions:[{ version:1, fields:{ label:"string" } }] });
    const tasks = web.records("tasks", { ...options, versions:[{
        version:1, large:true, fields:{ project:{ref:"projects"}, done:"boolean", cost:"number", tag:{type:"string",optional:true} },
        indexes:{ byCost:["done", "cost"] },
    }] });
    web.route("POST", "import", async r => {
        const a = await projects.read(r), b = await tasks.read(r);
        const saved = await web.saveRecords(r, {
            projects: { revision: a.revision, changes:[{ add:{label:"Work"}, as:"p" }, { add:{label:"Secret"}, as:"q" }] },
            tasks: { revision: b.revision, changes:Array.from({ length: 4096 }, (_, cost) => ({
                add:{ project: cost % 4 === 2 ? "@q" : "@p", done: !!(cost % 2), cost, ...(cost % 8 ? {} : {tag:"ready"}) },
            })) },
        });
        return { total:saved.tasks.rows.length };
    });
    web.route("POST", "batch", async r => { await web.saveRecords(r, r.body); return {}; });
    web.route("POST", "query", r => tasks.query(r, r.body), {access:"view"});
    web.route("GET", "detach", async r => {
        const page = await tasks.query(r,{join:{via:"project"},limit:1});
        page.rows[0].linked.fields.label = "Bad";
        page.rows[0].fields.cost = -1;
        return tasks.query(r,{id:page.rows[0].id,join:{via:"project"}});
    });
};`;

test("compound seek and revision-bound pages, join, aggregate and revoke across 4,096 records", async (t) => {
    const { api, guest } = await setup(t, "indexed", work);
    const ask = (query: object, token?: string, status?: number) =>
        api("x/work/query", query, token, status);
    const costs = (page: RecordQueryResult) => page.rows.map((row) => row.fields.cost);
    const page = {
        where: { done: false, cost: { gte: 1400, lt: 2400 } },
        orderBy: ["cost"],
        direction: "desc",
        limit: 4,
        join: { via: "project" },
    };

    assert.deepEqual(await api("x/work/import", {}), { total: 4096 });
    const first = await ask(page);
    const second = await ask({ ...page, after: first.next });

    assert.deepEqual(costs(first), [2398, 2396, 2394, 2392]);
    assert.deepEqual(costs(second), [2390, 2388, 2386, 2384]);
    // A constant sort key still promises id order, not the next index column.
    const tied = await ask({ where: { done: false }, orderBy: ["done"], limit: 8 });
    const ids = tied.rows.map(({ id }) => id);

    assert.deepEqual(ids, ids.toSorted());

    for (const { plan } of [first, second]) {
        assert.equal(plan.index, "byCost");
        assert.equal(plan.examined, 5);
        assert.equal(plan.sorted, 0);
        assert.ok(plan.probes <= 31);
    }

    const id = first.rows[1]!.id;
    const project = first.rows[1]!.linked!.id;
    const one = await ask({ id });

    assert.deepEqual(one.plan, { index: "$id", examined: 1, probes: 1, sorted: 0 });
    assert.deepEqual(costs(one), [2396]);
    const detached = (await api("x/work/detach")).rows[0]!;

    assert.notEqual(detached.fields.cost, -1);
    assert.notEqual(detached.linked!.fields.label, "Bad");
    await ask({ ...page, limit: 5, after: first.next }, undefined, 409);

    for (const bad of [
        { where: { done: 1 } },
        { orderBy: ["missing"] },
        { join: { via: "tag" } },
        { aggregate: { total: { op: "avg", field: "tag" } } },
        { limit: 1001 },
    ]) {
        await ask(bad, undefined, 400);
    }

    const query = {
        ...page,
        groupBy: "project",
        join: { via: "project", where: { label: { in: ["Work"] } } },
        aggregate: Object.fromEntries(
            ["min", "max", "sum", "avg"].map((op) => [op, { op, field: "cost" }]),
        ),
    };
    const groups = await ask(query);

    assert.equal(groups.groups!.length, 1);
    assert.equal(groups.count, 250);
    assert.equal(groups.groups![0]!.linked!.fields.label, "Work");
    assert.deepEqual(groups.groups![0]!.aggregate, {
        min: 1400,
        max: 2396,
        sum: 474500,
        avg: 1898,
    });
    assert.equal(
        (await ask({ ...page, where: { ...page.where, tag: { exists: true } }, count: true }))
            .count,
        125,
    );
    const empty = await ask(query, guest.token);

    assert.equal(empty.count, 0);
    assert.equal(empty.plan.examined, 0);
    assert.deepEqual(empty.aggregate, { min: null, max: null, sum: 0, avg: null });
    const share = (row: string, revision: string, access: string | null) => ({
        revision,
        changes: [{ grant: row, user: guest.user.id, access }],
    });
    const grant = share(id, one.revision, "read");

    // A filtered route never exposes owner grants, and a broken link aborts both edits.
    await api("x/work/batch", { tasks: grant }, undefined, 409);
    assert.deepEqual(await ask(query, guest.token), empty);
    await api("x/work/batch", {
        tasks: grant,
        projects: share(project, first.linkedRevision!, "read"),
    });
    await ask({ ...page, after: first.next }, undefined, 409);
    const visible = await ask(query, guest.token);

    assert.equal(visible.count, 1);
    assert.equal(visible.aggregate!.sum, 2396);
    assert.doesNotMatch(JSON.stringify(visible), /Secret|grants/);
    assert.deepEqual((await ask({ id: first.rows[0]!.id }, guest.token)).rows, []);
    const current = await ask(page);

    await api("x/work/batch", {
        projects: share(project, current.linkedRevision!, null),
        tasks: share(id, current.revision, null),
    });
    assert.deepEqual(await ask(query, guest.token), empty);
});

test("index cache reuses one authorized projection, checks tools on hits and never crosses a scope", async () => {
    const reader = history("work", [
        { version: 1, fields: { done: "boolean" }, indexes: { open: ["done"] } },
    ]);
    const indexes = new RecordIndexes();
    const binding = { reader, load: "a" };
    let reads = 0;
    let auth = 0;
    let actor = "a";
    let source = 1;
    let declaring = true;
    const access = () =>
        ({
            source,
            audience: { actor, owner: false, declaring },
            authorize: async () => {
                auth++;
            },
        }) as unknown as ManagedAccess;
    const open = () =>
        indexes.open("m", binding, access, async () => ({ rows: [], revision: String(++reads) }));
    const first = await open();
    const next = await open();

    assert.equal(auth, 1);
    assert.equal(first.index.ordered("open", ["done"]), next.index.ordered("open", ["done"]));
    source++;
    await open();
    actor = "b";
    assert.throws(next.recheck, /cannot use/);
    await open();
    binding.load = "b";
    await open();
    indexes.invalidate("m");
    await open();
    declaring = false;
    await open();
    assert.equal(reads, 6);
    assert.throws(
        () =>
            history("bad", [
                { version: 1, fields: { done: "boolean" }, indexes: { key: ["absent"] } },
            ]),
        /index/,
    );
});

test("row writes drop only the changed provider, collection and physical scope; sharing resets the provider", async () => {
    const indexes = new RecordIndexes();
    let reads = 0;

    const open = async (
        module: string,
        collection: string,
        source: number,
        app = false,
        actor = "a",
    ) => {
        const reader = history(
            collection,
            [{ version: 1, fields: { label: "string" } }],
            undefined,
            app ? { scope: "app" } : {},
        );
        const access = () =>
            ({ source, audience: { actor, owner: false } }) as unknown as ManagedAccess;

        return (
            await indexes.open(module, { reader, load: "same" }, access, async () => ({
                rows: [],
                revision: String(++reads),
            }))
        ).index;
    };

    const views = () =>
        Promise.all([
            open("a", "tasks", 1),
            open("a", "tasks", 1, false, "b"),
            open("a", "tasks", 2),
            open("a", "other", 1),
            open("b", "tasks", 1),
            open("a", "shared", 1, true),
            open("a", "shared", 2, true),
        ]);
    const first = await views();

    indexes.invalidate("a", { module: "a", collection: "tasks", source: 1 as never });
    const next = await views();

    assert.deepEqual(
        next.map((entry, i) => first[i] === entry),
        [false, false, true, true, true, true, true],
    );
    indexes.invalidate("a", { module: "a", collection: "shared" });
    const app = await views();

    assert.deepEqual(
        app.map((entry, i) => next[i] === entry),
        [true, true, true, true, true, false, false],
    );
    indexes.invalidate("a", { module: "a", collection: "tasks", sharing: true });
    assert.deepEqual(
        (await views()).map((entry, i) => app[i] === entry),
        [false, false, false, false, true, false, false],
    );
});

function budget(version: number) {
    return `export const pocketApi = 2;
    export default (_, web) => {
        const versions = [
            { version:1, fields:{ label:"string", dollars:"string" }, indexes:{ byName:["label"] } },
            { version:2, fields:{ label:"string", cents:"number" }, rewrite:true, earlier:"refuse", indexes:{ byCost:["cents","label"] } },
            { version:3, fields:{ label:"string", cents:"number" }, migrate:{}, earlier:"project", indexes:{ byCents:["cents"] } },
        ].slice(0, ${version});
        const list = web.records("budgets", { versions, scope:"app", grants:true });
        web.route("GET","read",r => list.query(r,{orderBy:${version === 1 ? '["label"]' : version === 2 ? '["cents","label"]' : '["cents"]'}}));
        web.route("GET","prior",list.prior);
        web.route("GET","denied",list.prior, { access:"view" });
        web.route("POST","save",r=>list.save(r,r.body.revision,r.body.changes));
        web.route("POST","convert",async r=>{
            const { rows, revision, version } = await list.prior(r);
            if (version !== 1) throw web.error(409,"Unsupported source version");
            const rewrite = rows.map(({id,fields})=>({id,fields:{
                label:fields.label.toUpperCase(), cents: Math.round(100 * Math.max(0, Number(fields.dollars)))
            }}));
            if (r.body.omit) rewrite.pop();
            await web.saveRecords(r,{ budgets:{ revision:r.body.stale ?? revision,changes:[{rewrite}] } });
            return { converted: rewrite.length };
        });
    };`;
}

test("owner-computed rewrite is atomic, keeps grants, rebuilds changed indexes and recovers the prior version", async (t) => {
    const { api, change, restart, enabled, guest } = await setup(t, "rewrite", budget(1));
    const read = () => api("x/work/read");
    const old = await api("x/work/save", {
        revision: (await read()).revision,
        changes: [
            { add: { label: "Pear", dollars: "12.31" } },
            { add: { label: "Apple", dollars: "-14.99" } },
        ],
    });
    const id = old.rows[0]!.id;

    await api("x/work/save", {
        revision: old.revision,
        changes: [{ grant: id, user: guest.user.id, access: "read" }],
    });
    const before = await read();

    await change(budget(2));
    await api("x/work/read", undefined, undefined, 409);
    await api("x/work/denied", undefined, undefined, 403);
    await api("x/work/denied", undefined, guest.token, 403);
    const prior = await api("x/work/prior");

    await api("x/work/convert", { omit: true }, undefined, 409);
    await api("x/work/convert", { stale: before.revision }, undefined, 409);
    assert.deepEqual(await api("x/work/prior"), prior);
    assert.deepEqual(await api("x/work/convert", {}), { converted: 2 });
    const converted = await read();

    assert.equal(converted.plan.index, "byCost");
    assert.deepEqual(
        converted.rows.map(({ fields }) => fields),
        [
            { label: "APPLE", cents: 0 },
            { label: "PEAR", cents: 1231 },
        ],
    );
    assert.deepEqual(converted.rows[1]!.grants, { [guest.user.id]: "read" });
    await restart(budget(3));
    const indexed = await read();

    assert.equal(indexed.plan.index, "byCents");
    assert.deepEqual(indexed.rows, converted.rows);
    await enabled(false);
    const recovery = "extension-records/work/recovery";
    const preview = await api(recovery, {});

    await api(recovery, { confirm: preview.revision });
    await restart(budget(1));
    await enabled(true);
    const recovered = await read();

    assert.deepEqual(recovered.rows, before.rows);
    assert.equal(recovered.plan.index, "byName");
});

test(
    "a live dashboard follows membership, grants, another provider and safe provider removal",
    {
        skip: findBrowser() ? false : "no Chromium-based browser",
    },
    async (t) => {
        const { app, base, api, enabled, guest } = await setup(t, "dashboard");
        const tabs = new Browsers({
            dataDir: join(root, "dashboard-tabs"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await tabs.closeAll({ final: true });
        });
        await enabled(true, "project-data");
        await enabled(true, "project-dashboard");
        const work = "x/project-data/work";

        const tab = async (id: number, token: string) => {
            const page = await tabs.open(id, { viewport: VIEWPORTS.mobile });

            await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
            await waitForModules(page, "project-dashboard");
            const see = async (expression: string) =>
                until(
                    async () => (await page.evaluate(`Boolean(${expression})`)) === "true",
                    expression,
                ).catch(async (error) => {
                    t.diagnostic(await page.evaluate("document.body.innerText.slice(-800)"));
                    t.diagnostic(JSON.stringify(page.logs().slice(-5)));

                    throw error;
                });
            const shows = (words: string) =>
                see(`document.body.innerText.includes(${JSON.stringify(words)})`);

            await page.evaluate(
                `(await import('/extension-ui.js')).openPage('project-dashboard','workload')`,
            );

            return { page, see, shows };
        };

        const a = await tab(1, app.config.ownerToken);
        const b = await tab(2, guest.token);

        await a.shows("No open work");
        await b.shows("No open work");
        const editor = await tab(3, app.config.ownerToken);

        await waitForModules(editor.page, "project-data");
        await editor.page.evaluate(
            `(await import('/extension-ui.js')).openPage('project-data','work')`,
        );
        await editor.see(`document.querySelector('.ext-page form button:enabled')`);
        await editor.page.evaluate(`
            const form = document.querySelector('.ext-page form');
            form.elements.project.value = 'Orchard';
            form.elements.title.value = 'Pick pears';
            form.elements.hours.value = '3';
            form.requestSubmit();
        `);
        await editor.shows("Orchard · Pick pears");
        await a.shows("Orchard · 1 open · 3 h");
        const first = await api(work);
        const id = first.rows[0]!.id;

        const share = async (collection: string, row: string, access: string | null) => {
            const path = `extension-records/project-data/${collection}/rows/${row}/share`;

            await api(path, { revision: (await api(path)).revision, user: guest.user.id, access });
        };

        await share("projects", first.rows[0]!.linked!.id, "read");
        await share("tasks", id, "read");
        await b.shows("Orchard · 1 open · 3 h");
        await share("tasks", id, null);
        await b.shows("No open work");
        await editor.see(
            `document.querySelector('.ext-page strong')?.textContent.includes('Pick pears')`,
        );
        await editor.page.evaluate(
            `[...document.querySelectorAll('.ext-page button')].find(button => button.textContent.trim() === 'Finish').click()`,
        );
        await editor.shows("Done");
        await a.shows("No open work");
        await enabled(true, "project-forecast");
        const alternate = "x/project-forecast/shifts";
        const shift = async (minutes: number) =>
            api(alternate, { revision: (await api(alternate)).revision, job: "Standby", minutes });

        await shift(90);
        await enabled(false, "project-data");
        await a.shows("Standby · 1 open · 1.5 h");
        await shift(30);
        await a.shows("Standby · 2 open · 2 h");
        await b.shows("No open work");
        await enabled(false, "project-forecast");
        await a.shows("No workload provider");
        await b.shows("No workload provider");
        await enabled(true, "project-data");
        await a.shows("No open work");
        assert.deepEqual((await api(work)).rows[0]!.fields.done, true);
        await enabled(false, "project-dashboard");
        await a.see("!document.body.innerText.includes('No open work')");
        assert.deepEqual(
            a.page.logs().filter((line) => line.level === "error"),
            [],
        );
    },
);
