/**
 * The depth seams in the browser, with the flags `recordsV2` and `universalKnots` on: `pocket.watchQuery` gets a live
 * query's change as a delta, and the knot points are fixed points that a module contributes to.
 */
import { cleanUp, loopback, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { useRecordsV2 } from "../src/server/record-fields.ts";

after(cleanUp);

const WORK = `export const pocketApi = 2;
export default (_, web) => {
    const tasks = web.records("tasks", {
        grants: true,
        scope: "app",
        versions: [{ version: 1, fields: { title: "string", priority: "number" }, indexes: { byPriority: ["priority"] } }],
    });
    web.client("work.js");
    web.route("POST", "add", async (r) => {
        const { revision } = await tasks.read(r);

        return tasks.save(r, revision, [{ add: r.body }]);
    });
};
`;

const WORK_JS = `export const pocketApi = 2;

export default function (pocket) {
    const { html } = pocket;

    pocket.contribute("pocket.knot.card", {
        id: "task-card",
        title: "Task card",
        key: "work.task",
        component: () => html\`<span class="work-task-card">A task card</span>\`,
    });

    function Board() {
        const cards = pocket.usePoint("pocket.knot.card");
        const Card = cards?.all("work.task")[0]?.Component;

        return html\`<div class="work-board">\${Card ? html\`<\${Card} />\` : "no card"}</div>\`;
    }

    pocket.page({ id: "board", title: "Board", component: Board });
    globalThis.workPocket = pocket;
}
`;

test("with recordsV2 and universalKnots on, a live query gets a delta and the knot points draw", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const data = join(root, "data");
    const folder = join(data, "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "work.ts"), WORK);
    writeFileSync(join(folder, "work.js"), WORK_JS);
    process.env.PI_POCKET_DEPTH_RECORDS_V2 = "1";
    process.env.PI_POCKET_DEPTH_UNIVERSAL_KNOTS = "1";
    t.after(() => {
        delete process.env.PI_POCKET_DEPTH_RECORDS_V2;
        delete process.env.PI_POCKET_DEPTH_UNIVERSAL_KNOTS;
        useRecordsV2(false);
    });

    const app = await openApp(scriptedModel(), data);
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const registrations: string[] = [];

    server.on("request", ({ method, url }) => {
        if (method === "POST" && url?.startsWith("/api/extension-records/watch-query")) {
            registrations.push(url);
        }
    });
    const browsers = new Browsers({
        dataDir: join(root, "browser"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    assert.equal(app.depth.flags.recordsV2, true);
    assert.equal(app.depth.flags.universalKnots, true);
    await app.setExtensionEnabled(owner(app), "work.ts", true);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1, { viewport: VIEWPORTS.desktop });
    const see = (condition: string) =>
        until(
            async () => (await page.evaluate(`Boolean(${condition})`)) === "true",
            condition,
        ).catch(async (error) => {
            t.diagnostic(JSON.stringify(page.logs().slice(-8)));
            t.diagnostic(
                await page.evaluate(
                    `JSON.stringify([(await import("/store.js")).store.state.page, document.querySelector(".ext-page")?.innerHTML ?? document.body.innerText.slice(0, 600)])`,
                ),
            );

            throw error;
        });

    const add = async (title: string, priority: number) => {
        const response = await fetch(`${base}/api/x/work/add`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify({ title, priority }),
        });

        assert.equal(response.status, 200, await response.text());
    };

    await add("First", 1);
    await add("Third", 3);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/`);
    await waitForModules(page, "work");
    await see("globalThis.workPocket && typeof globalThis.workPocket.watchQuery === 'function'");

    // The page carries the flags, and hello says the same.
    assert.equal(
        await page.evaluate(
            `JSON.stringify((await import("/store.js")).store.state.server.depth.recordsV2 && (await import("/depth-flags.js")).DEPTH.universalKnots)`,
        ),
        "true",
    );

    // A live query: the first result, then a save as a delta, with no second registration.
    await page.evaluate(`
        globalThis.results = [];
        globalThis.watch = globalThis.workPocket.watchQuery(
            { collection: "tasks", query: { orderBy: ["priority"], limit: 10 } },
            (current, error) =>
                globalThis.results.push(error ? "error: " + error.message : current.rows.map((row) => row.fields.title)),
        );
        return "null";
    `);
    await see(`globalThis.results.at(-1)?.join() === "First,Third"`);
    assert.equal(registrations.length, 1);
    await add("Second", 2);
    await see(`globalThis.results.at(-1)?.join() === "First,Second,Third"`);
    assert.equal(registrations.length, 1, "the change came as a delta, not as a new query");
    assert.equal(await page.evaluate(`Boolean(/^q/.test(globalThis.watch.watchId))`), "true");
    await page.evaluate(`globalThis.watch.stop(); return "null";`);
    await add("Fourth", 4);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
        await page.evaluate(`Boolean(globalThis.results.at(-1).join() === "First,Second,Third")`),
        "true",
        "a stopped query hears no more",
    );

    // The knot points: fixed points that a module contributes to, drawn by the module's page.
    assert.equal(
        await page.evaluate(
            `const { CORE_POINTS, isPointName } = await import("/points.js");
            return JSON.stringify(["pocket.knot.view", "pocket.knot.card", "pocket.knot.actions", "pocket.knot.make", "pocket.place.view"].every((name) => Object.hasOwn(CORE_POINTS, name) && isPointName(name)))`,
        ),
        "true",
    );
    await page.evaluate(
        `(await import("/extension-ui.js")).openPage("work", "board"); return "null";`,
    );
    await see(
        `document.querySelector(".work-board .work-task-card")?.textContent === "A task card"`,
    );

    // The generic card draws with the knot points' own html.
    await page.evaluate(`
        const { GenericKnotCard } = await import("/knot-points.js");
        const { h, render } = await import("/vendor/preact.mjs");
        const box = document.createElement("div");

        box.id = "generic-knot";
        document.body.append(box);
        render(h(GenericKnotCard, { knot: { name: "Plan", type: "work.task", available: false } }), box);
        return "null";
    `);
    await see(
        `document.querySelector("#generic-knot .knot-card")?.textContent.includes("work.task is off")`,
    );
});
