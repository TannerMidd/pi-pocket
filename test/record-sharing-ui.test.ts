/** Host sharing with 2 independent drop-ins. Neither registers a sharing route or sends events. */
import {
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { TurnsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import type { RecordSharingView, RecordSnapshot } from "../types/pocket.d.ts";

const tabs = new Browsers({
    dataDir: join(root, "record-tabs"),
    load: async () => undefined,
    save: () => {},
});

after(async () => {
    await tabs.closeAll({ final: true });
    cleanUp();
});

const table = `export const pocketApi = 2;
export default (_, web) => {
    const versions = [{ version: 1, fields: { name: "string" } }];
    const items = web.records("items", { versions, grants: true, services: { chart: "read" } });
    const catalog = web.records("catalog", { versions, grants: true, scope: "app" });
    const orders = web.records("orders", {
        versions: [{ version: 1, fields: { item: { ref: "items" } } }], grants: true,
    });
    web.conversationRoute("GET", "orders/:id", orders.read, { conversation: "id", access: "view" });
    web.conversationRoute("POST", "orders/:id", (r) =>
        orders.save(r, r.body.revision, [{ add: { item: r.body.item } }]), { conversation: "id" });
    const save = (list) => (r) => {
        const { revision, name, id } = r.body;
        return list.save(r, revision, [id ? { replace: id, fields: { name } } : { add: { name } }]);
    };
    web.conversationRoute("GET", "items/:id", items.read, { conversation: "id", access: "view" });
    web.conversationRoute("POST", "items/:id", save(items), { conversation: "id" });
    web.route("GET", "catalog", catalog.read);
    web.route("POST", "catalog", save(catalog));
    web.provide({ names: async (r) => (await items.read(r)).rows.map(row => row.fields.name) },
        { capability: "sample-table" });
    web.client("TABLE.js", { access: "view" });
};`;

const chart = `export const pocketApi = 2;
export default (_, web) => {
    web.conversationRoute("GET", "bars/:id", (r) => web.use("cap:sample-table")?.names(r) ?? [],
        { conversation: "id", access: "view" });
    web.client("chart.js", { access: "view" });
};`;

// The page uses only the public API. Keep its calls for assertions even after the module goes away.
const chartClient = `export const pocketApi = 2;
export default function setup(pocket) {
    const { html, useState, useEffect } = pocket;
    const changes = globalThis.changes = [];
    function Bars() {
        const [names, setNames] = useState(null);
        useEffect(() => {
            let request = 0;
            const refresh = async () => {
                const current = ++request;
                const data = await pocket.api("bars/SESSION").catch(() => []);
                if (current === request) setNames(data);
            };
            const stop = pocket.onRecords({ module: "cap:sample-table", collection: "items", conversationId: SESSION },
                (...args) => { changes.push(args); void refresh(); });
            void refresh();
            return () => { ++request; stop(); };
        }, []);
        return html\`<output id="bars">\${names ? names.join(" · ") || "Empty" : "Loading"}</output>\`;
    }
    pocket.page({ id: "bars", title: "Items", component: Bars });
    globalThis.chart = pocket;
}`;

async function setup(t: TestContext, folder: string) {
    const data = join(root, folder);
    const app = await openApp(scriptedModel(), data);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const opened: number[] = [];

    t.after(async () => {
        for (const number of opened) {
            await tabs.close(number);
        }

        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const id = await newSession(app);
    const guest = app.config.addUser("Ada", "guest");
    const other = app.config.addUser("Beth", "guest");

    const install = async (name: string, source: string, client: string) => {
        writeFileSync(
            join(data, "extensions", `${name}.js`),
            client.replaceAll("SESSION", String(id)),
        );
        writeFileSync(join(data, "extensions", `${name}.ts`), source.replace("TABLE", name));
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    };

    const provider = (name: string) =>
        install(
            name,
            table,
            `export const pocketApi = 2; export default p => { globalThis.${name} = p; };`,
        );

    await provider("inventory");
    await install("chart", chart, chartClient);

    const api = async <T = RecordSnapshot>(
        path: string,
        body?: object,
        token = app.config.ownerToken,
        status = 200,
    ): Promise<T> => {
        const response = await fetch(`${base}/api/${path}`, {
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
        const text = await response.text();

        assert.equal(response.status, status, `${path}: ${text}`);

        return JSON.parse(text) as T;
    };

    const list = `x/inventory/items/${id}`;
    const save = async (name: string, row?: string, path = list) =>
        api(path, { revision: (await api(path)).revision, name, id: row });
    const first = (await save("Pear")).rows[0]!.id;
    const hidden = (await save("Private")).rows[1]!.id;

    const tab = async (number: number, token: string) => {
        const page = await tabs.open(number);

        opened.push(number);

        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
        await waitForModules(page, "inventory", "chart");

        return page;
    };

    return { app, api, base, id, guest, other, provider, list, first, hidden, save, tab, install };
}

test("only the declaring module's owner can share, with the right scope, turn and revision", async (t) => {
    const { app, api, base, id, guest, other, list, first, hidden, save } = await setup(
        t,
        "authority",
    );
    const limited = app.config.addUser("Limited", "guest", [String(id)]);
    const share = `extension-records/inventory/items/rows/${first}/share`;
    const read = `${share}?conversationId=${id}`;
    const access = (revision: string, user = guest.user.id) => ({
        revision,
        user,
        access: "read",
        conversationId: id,
    });
    const state = await api<{ revision: string }>(read);

    const crossSite = await fetch(`${base}/api/${read}`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}` },
    });

    assert.equal(crossSite.status, 403);
    await crossSite.body?.cancel();
    assert.deepEqual(Object.keys(state).sort(), ["grants", "recipients", "revision"]);
    assert.doesNotMatch(JSON.stringify(state), /Pear|Private|Limited/);
    assert.ok(!JSON.stringify(state).includes(hidden));
    await api(read, undefined, guest.token, 403);
    await api(share, { ...access(state.revision), actor: owner(app).id }, guest.token, 403);
    await api(share, { ...access(state.revision), module: "inventory" }, undefined, 400);
    await api(share, access(state.revision, limited.user.id), undefined, 404);
    await api(read.replace("inventory", "chart"), undefined, undefined, 404);
    await api(share, undefined, undefined, 400);
    await save("Plum", first);
    await api(share, access(state.revision), undefined, 409);
    assert.deepEqual((await api(list, undefined, guest.token)).rows, []);
    const current = await api<{ revision: string }>(read);

    await api(share, access(current.revision));
    await api(share, access(current.revision, other.user.id), undefined, 409);
    assert.deepEqual((await api(list, undefined, guest.token)).rows, [
        { id: first, fields: { name: "Plum" } },
    ]);
    assert.deepEqual((await api(list, undefined, other.token)).rows, []);
    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, id), { on: true, driver: guest.user.id, asks: [] });
    }, context);
    const latest = await api<{ revision: string }>(read);

    await api(share, access(latest.revision, other.user.id), undefined, 409);
    // The app collection has no source conversation or turn.
    const catalog = await save("App", undefined, "x/inventory/catalog");
    const appShare = `extension-records/inventory/catalog/rows/${catalog.rows[0]!.id}/share`;

    await api(`${appShare}?conversationId=${id}`, undefined, undefined, 400);
    await api(appShare, { revision: catalog.revision, user: guest.user.id, access: "read" });
});

test("only authorized connected tabs receive an invalidation, with no record data", async (t) => {
    const { app, api, id, guest, other, provider, first, hidden, save } = await setup(t, "events");
    const a = fakeTab(id, guest.user);
    const b = fakeTab(id, other.user);
    const watch = {
        consumer: "chart",
        module: "cap:sample-table",
        collection: "items",
        conversationId: id,
    };
    const changes = (tab: typeof a) =>
        tab.events.filter((e) => e.event === "records").map((e) => e.data);
    const subscribe = async (tab: typeof a, token: string, seq: number, watches: object[]) =>
        api("extension-records/watch", { connection: tab.client.connection, seq, watches }, token);

    await provider("backup");
    await app.attach(a.client);
    await app.attach(b.client);
    t.after(() => {
        app.detach(a.client);
        app.detach(b.client);
    });
    // A real client module with no service delegation, and an attempted cross-account unsubscribe.
    await subscribe(a, guest.token, 1, [watch, { ...watch, consumer: "backup" }]);
    await subscribe(a, other.token, 99, []);
    await api(
        "extension-records/watch",
        { connection: a.client.connection, seq: 2, watches: Array(65).fill(watch) },
        guest.token,
        400,
    );
    await subscribe(b, other.token, 1, [watch]);
    await save("Private edit", hidden);
    assert.deepEqual(changes(a), []);
    const share = `extension-records/inventory/items/rows/${first}/share`;
    const grant = async (access: string | null) =>
        api(share, {
            revision: (await api(`${share}?conversationId=${id}`)).revision,
            user: guest.user.id,
            access,
            conversationId: id,
        });

    await grant("read");
    await save("Plum", first);
    await save("Not in the chart", hidden);
    await grant(null);
    await save("Revoked", first);
    assert.deepEqual(changes(a), [watch, watch, watch]);
    assert.deepEqual(changes(b), []);
    await subscribe(a, guest.token, 3, []);
    await subscribe(a, guest.token, 2, [watch]);
    await grant("edit");
    assert.equal(changes(a).length, 3);
    await subscribe(a, guest.token, 4, [watch]);
    app.config.updateUser(guest.user.id, { sessions: [String(id)] });
    await save("No more full access", first);
    assert.equal(changes(a).length, 3);
});

const see = (page: BrowserPage, expression: string) =>
    until(async () => (await page.evaluate(expression)) === "true", expression);
const bars = (page: BrowserPage, text: string) =>
    see(page, `document.querySelector('#bars')?.textContent === ${JSON.stringify(text)}`);
const browser = { skip: findBrowser() ? false : "no Chromium-based browser on this machine" };

async function openChart(page: BrowserPage, expected = "Empty") {
    await page.evaluate(`chart.openPage("bars")`);
    await bars(page, expected);
}

test(
    "a phone shares a placed record, then revokes the last inherited chart row",
    browser,
    async (t) => {
        const { app, api, id, guest, other, first, tab } = await setup(t, "places");
        const page = await tab(1, app.config.ownerToken);
        const member = await tab(2, guest.token);
        const outsider = await tab(3, other.token);
        const tree = `extension-records/inventory/items/sharing?conversationId=${id}`;

        const edit = async (selector: string, value: string) => {
            await see(page, `document.querySelector('${selector}')?.disabled === false`);
            await page.select({ selector }, value);
        };

        await openChart(member);
        await openChart(outsider);
        assert.equal(
            await page.evaluate(
                `inventory.shareRecord({ collection: "items", row: "${first}", conversationId: ${id} })`,
            ),
            "true",
        );
        await see(page, `!!document.querySelector('.widget-form [aria-expanded=false]')`);
        await clickNavigation(page, { selector: ".widget-form [aria-expanded=false]" });
        await see(page, `!!document.querySelector('input[aria-label="Name"]')`);
        await page.type({ selector: 'input[aria-label="Name"]' }, "Studio");
        await clickNavigation(page, { selector: ".widget-form .widget-form .button.primary" });
        const role = 'select[aria-label="Role for Ada"]';

        await see(page, `!!document.querySelector('${role}')`);
        const workspace = (await api<RecordSharingView>(tree)).places[0]!.id;

        await edit(role, "read");
        await see(
            page,
            `document.querySelector('${role}')?.value === "read" && document.querySelector('.widget-form').textContent.includes('read · Studio')`,
        );
        await edit('select[aria-label="Record location"]', workspace);
        await bars(member, "Pear");
        await bars(outsider, "Empty");
        await see(
            page,
            `document.querySelector('.widget-form').scrollWidth <= document.querySelector('.widget-form').clientWidth`,
        );
        await edit(role, "");
        await bars(member, "Empty");
        assert.equal(await outsider.evaluate("JSON.stringify(changes)"), "[]");
        assert.deepEqual(
            [page, member, outsider].flatMap((tab) =>
                tab.logs().filter((entry) => entry.level === "error"),
            ),
            [],
        );
    },
);

test(
    "an owner links an app project to People and limits just one member on a phone",
    browser,
    async (t) => {
        const { api, app, guest, other, tab, id } = await setup(t, "bound-phone");
        const tree = "extension-records/inventory/catalog/sharing";
        const native = "extension-records/spaces";
        const update = async (path: string, change: object) =>
            api<RecordSharingView>(path, {
                revision: (await api<RecordSharingView>(path)).revision,
                change,
            });
        const group = (await update(native, { create: "group", name: "Crew" })).groups[0]!.id;
        const local = (await update(tree, { create: "project", name: "Costumes" })).places[0]!.id;

        await update(native, { roster: group, users: [guest.user.id, other.user.id] });
        const conversation = "extension-records/inventory/items/sharing";
        const isolated = await api<RecordSharingView>(`${conversation}?conversationId=${id}`);

        assert.equal(isolated.native, undefined);
        const separate = await api<RecordSharingView>(conversation, {
            conversationId: id,
            revision: isolated.revision,
            change: { create: "workspace", name: "Conversation" },
        });

        await api(
            conversation,
            {
                conversationId: id,
                revision: separate.revision,
                change: {
                    bind: separate.places[0]!.id,
                    source: { kind: "group", id: group, access: "edit" },
                },
            },
            undefined,
            404,
        );
        const page = await tab(1, app.config.ownerToken);
        const picker = 'select[aria-label="Workspaces, projects & groups"]';
        const link = 'select[aria-label="Access from People"]';
        const limit = 'select[aria-label="Limit for Ada"]';
        const roles = async () =>
            (await api<RecordSharingView>(tree)).places[0]!.controls!.effective;

        await page.evaluate(`inventory.shareRecord({ collection: "catalog" })`);
        await see(page, `!!document.querySelector('${picker}')`);
        await page.select({ selector: picker }, local);
        await see(page, `!!document.querySelector('${link}')`);
        await page.select({ selector: link }, `${group}:edit`);
        await see(
            page,
            `document.querySelector('.sheet')?.textContent.includes('edit · People · Crew')`,
        );
        await page.evaluate(`document.querySelector('${limit}').closest('details').open = true`);
        await page.select({ selector: limit }, "read");
        await see(
            page,
            `document.querySelector('.sheet')?.textContent.includes('Costumes limit: read')`,
        );
        await page.select({ selector: limit }, "none");
        await until(async () => (await roles())?.length === 1, "Ada lost inherited access");
        assert.deepEqual(await roles(), [
            { user: other.user.id, role: "edit", via: "People · Crew" },
        ]);
        await see(
            page,
            `document.querySelector('${limit}')?.disabled === false && !document.querySelector('.sheet').textContent.includes('Costumes limit: read')`,
        );
        await page.select({ selector: link }, "");
        await until(async () => !(await roles())?.length, "unlink removes only the bound grant");
        assert.deepEqual(
            page.logs().filter((entry) => entry.level === "error"),
            [],
        );
    },
);

test(
    "a live roster page and the selected People view can go away without changing session rules",
    browser,
    async (t) => {
        const { app, api, id, guest, other, tab, install } = await setup(t, "fallback");
        const path = "extension-records/spaces";
        const update = async (change: object) =>
            api<RecordSharingView>(path, {
                revision: (await api<RecordSharingView>(path)).revision,
                change,
            });
        const team = (await update({ create: "group", name: "Cast" })).groups[0]!.id;
        const show = (await update({ create: "workspace", name: "Show" })).places[0]!.id;

        await update({ grant: show, group: team, access: "edit" });
        await update({ session: Number(id), place: show });
        const example = (extension: string, name = "roster") =>
            readFileSync(new URL(`../docs/examples/${name}.${extension}`, import.meta.url), "utf8");

        await install("control-room", example("ts", "control-room"), example("js", "control-room"));
        await install(
            "roster",
            example("ts"),
            example("js").replace(
                "function setup(pocket) {",
                "function setup(pocket) { globalThis.roster = pocket;",
            ),
        );
        const page = await tab(1, app.config.ownerToken);

        await see(page, "!!globalThis.roster");
        await page.evaluate(`roster.openPage("roster")`);
        const toggle = `.widget-form button[aria-pressed]`;

        await see(page, `document.querySelector('${toggle}')?.innerText.includes('Ada')`);
        await clickNavigation(page, { selector: toggle });
        await see(page, `document.querySelector('${toggle}')?.innerText.includes('On stage')`);
        assert.equal(app.canSee(guest.user, id), true);
        assert.equal(app.canSee(other.user, id), false);
        await update({ member: team, user: guest.user.id, include: false });
        await see(page, `document.querySelector('${toggle}')?.innerText.includes('Off stage')`);
        await update({ member: team, user: guest.user.id, include: true });
        await see(page, `document.querySelector('${toggle}')?.innerText.includes('On stage')`);
        const member = fakeTab(id, guest.user);

        await app.attach(member.client);
        t.after(() => app.detach(member.client));
        await page.evaluate(`roster.closePage()`);
        await see(page, `!document.querySelector('${toggle}')`);
        const area = "core:controls/sharing";
        const field = `[...document.querySelectorAll('[data-area="${area}"] .layout-choice')].find(node => node.innerText.includes('Console strip'))`;

        await page.evaluate(
            `(await import('/store.js')).openSheet({type:'appearance',tab:'layout',area:'${area}'})`,
        );
        await see(page, `${field}?.innerText.includes('Reads')`);
        await page.evaluate(`${field}.querySelector('input').focus()`);
        await page.press("Space");
        await see(page, `(await import('/views.js')).viewAccess('${area}', 'screens')`);
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await see(page, `!document.querySelector('.sheet-host')`);
        await page.evaluate(`
            globalThis.notices = [];
            const stop = roster.onSharing((online) => notices.push(online));
            stop();
            roster.onSharing(() => globalThis.liveCount = (globalThis.liveCount || 0) + 1);
            (await import('/view-choices.js')).setViewChoice('core:roster', 'ext:roster:cast');
            (await import('/store.js')).openSheet({type:'people'});
        `);
        await see(
            page,
            `[...document.querySelectorAll('.sheet button')].some(b => b.innerText.includes('Workspaces'))`,
        );
        await page.evaluate(
            `[...document.querySelectorAll('.sheet button')].find(b => b.innerText.includes('Workspaces')).click()`,
        );
        const picker = 'select[aria-label="Workspaces, projects & groups"]';

        await see(page, `!!document.querySelector('${picker}')`);
        await page.select({ selector: picker }, team);
        const host = '[data-control="sharing"] [data-fact="Access"]';
        const remove = `${host} [aria-label="Member: Ada"]`;
        const add = `${host} [aria-label="Member: Beth"]`;
        const cast = `document.querySelector('.sheet')?.innerText.includes('On stage')`;

        await see(page, `${cast} && !!document.querySelector('${add}')`);
        assert.equal(
            await page.evaluate(`document.querySelector('${remove}').innerText`),
            "Remove",
        );
        await page.evaluate(`document.querySelector('${add}').click()`);
        assert.equal(
            app.canSee(other.user, id),
            false,
            "a synthetic press cannot grant membership",
        );
        await clickNavigation(page, { selector: add });
        await until(() => app.canSee(other.user, id), "People uses the host membership action");
        await see(page, `globalThis.liveCount > 1`);
        assert.equal(await page.evaluate(`JSON.stringify(notices)`), "[true]");
        await app.setExtensionEnabled(owner(app), "roster.ts", false);
        await see(page, `!${cast} && document.querySelector('${remove}')?.innerText === 'Remove'`);
        const count = await page.evaluate(`globalThis.liveCount`);

        assert.equal(app.canSee(other.user, id), true);
        await clickNavigation(page, { selector: remove });
        await until(() => member.client.conversationId === undefined, "evicted on revocation");
        assert.equal(await page.evaluate(`globalThis.liveCount`), count);
        assert.equal(app.canSee(guest.user, id), false);
        assert.ok(!app.sessions(guest.user).some((session) => session.id === Number(id)));
        assert.deepEqual(
            page.logs().filter((entry) => entry.level === "error"),
            [],
        );
    },
);

test(
    "row sharing: conflicts, chart privacy and the order of grants on linked collections",
    browser,
    async (t) => {
        const { app, api, id, guest, other, list, first, hidden, save, tab } = await setup(
            t,
            "phone",
        );
        const page = await tab(1, app.config.ownerToken);
        const ada = await tab(2, guest.token);
        const beth = await tab(3, other.token);
        const picker = ".widget-form label select";
        const share = ".widget-form .button.primary";
        const role = 'select[aria-label="Access for Ada"]';
        const revoke = 'button[aria-label="Revoke access for Ada"]';
        const ready = (selector: string) =>
            see(page, `document.querySelector('${selector}')?.disabled === false`);

        const click = async (selector: string) => {
            await ready(selector);
            await clickNavigation(page, { selector });
        };

        await openChart(ada);
        await openChart(beth);
        const target = {
            collection: "items",
            row: first,
            conversationId: id,
            label: ` Pear\n\u202e<b>lot</b> ${"x".repeat(2000)}`,
        };
        const open = `inventory.shareRecord(${JSON.stringify(target)})`;

        assert.equal(await ada.evaluate(open), "false");
        assert.equal(await ada.evaluate(`!!document.querySelector('.widget-form')`), "false");
        assert.equal(await page.evaluate(open), "true");
        await ready(picker);
        const label = await page.evaluate(
            `document.querySelector('.widget-form strong').textContent`,
        );

        assert.match(label, /^Pear <b>lot<\/b> x+…$/);
        assert.equal(label.length, 100);
        await page.select({ selector: picker }, guest.user.id);
        await save("Invisible change", hidden);
        await click(share);
        await see(
            page,
            `document.querySelector('.widget-form [role=alert]')?.textContent.includes('changed') === true`,
        );
        await bars(ada, "Empty");
        await click(share);
        await bars(ada, "Pear");
        await ready(role);
        await page.select({ selector: role }, "edit");
        await see(ada, "changes.length === 2");
        await save("Still private", hidden);
        await save("Apple", first);
        await bars(ada, "Apple");
        await click(revoke);
        await see(
            page,
            `document.querySelector('.widget-form [role=alert]')?.textContent.includes('changed') === true`,
        );
        await click(revoke);
        await bars(ada, "Empty");
        await bars(beth, "Empty");
        assert.equal(await ada.evaluate("JSON.stringify(changes)"), "[[],[],[],[]]");
        assert.equal(await beth.evaluate("JSON.stringify(changes)"), "[]");
        await ada.evaluate(`(await import('/store.js')).connect()`);
        await see(ada, "changes.length === 5");
        await bars(ada, "Empty");
        await click('.sheet [aria-label="Close"]');
        await see(page, `!document.querySelector('.widget-form')`);

        // The grant is gone. A new reference requires its own ordered grant and revocation.
        const orders = `x/inventory/orders/${id}`;
        const created = await api(orders, { revision: (await api(orders)).revision, item: first });
        const order = created.rows[0]!.id;

        const shareRow = async (collection: string, row: string) => {
            const target = { collection, row, conversationId: id };

            assert.equal(
                await page.evaluate(`inventory.shareRecord(${JSON.stringify(target)})`),
                "true",
            );
            await see(
                page,
                `document.querySelector('.widget-form .muted')?.textContent.includes('· ${collection}') === true`,
            );
        };

        const alert = `document.querySelector('.widget-form [role=alert]')?.textContent`;

        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await shareRow("orders", order);
        await see(page, `document.querySelector('${picker}')?.disabled === false`);
        await page.select({ selector: picker }, guest.user.id);
        await click(".widget-form .button.primary");
        await see(page, `/Share.*items.*first/.test(${alert})`);
        assert.deepEqual((await api(orders, undefined, guest.token)).rows, []);
        assert.deepEqual((await api(list, undefined, guest.token)).rows, []);

        // Share the target and then the source. The failed grant did not consume the revision.
        const grant = (collection: string, row: string, revision: string) =>
            api(`extension-records/inventory/${collection}/rows/${row}/share`, {
                revision,
                user: guest.user.id,
                access: "read",
                conversationId: id,
            });

        await click('.sheet [aria-label="Close"]');
        await see(page, `!document.querySelector('.widget-form')`);
        await grant("items", first, (await api(list)).revision);
        await grant("orders", order, created.revision);
        await shareRow("items", first);
        await click(revoke);
        await see(page, `/orders.*Revoke.*first/.test(${alert})`);
        await see(page, `document.querySelector('${revoke}')?.disabled === false`);
        assert.deepEqual(
            (await api(list, undefined, guest.token)).rows.map(({ id }) => id),
            [first],
        );
        assert.deepEqual(
            (await api(orders, undefined, guest.token)).rows.map(({ id }) => id),
            [order],
        );
        const errors = [page, ada, beth].flatMap((tab) =>
            tab.logs().filter((line) => line.level === "error"),
        );

        // Stale revisions and linked grant errors are HTTP 409s, not script failures.
        assert.deepEqual(
            errors.filter((line) => !line.source?.endsWith("/share") || !line.text.includes("409")),
            [],
        );
    },
);

test("local and named listeners stop on unsubscribe and module removal", browser, async (t) => {
    const { app, id, save, tab } = await setup(t, "cleanup");
    const page = await tab(1, app.config.ownerToken);

    await page.evaluate(`
        const local = { collection: "items", conversationId: ${id} };
        const target = { ...local, module: "inventory" };
        globalThis.calls = { local: 0, named: 0, app: 0, stopped: 0 };
        inventory.onRecords(local, () => calls.local++);
        inventory.onRecords({ collection: "catalog" }, () => calls.app++);
        chart.onRecords(target, () => calls.named++);
        const stop = chart.onRecords(target, () => calls.stopped++);
        stop();
        stop();
        await inventory.api("catalog");
    `);
    await save("App item", undefined, "x/inventory/catalog");
    await save("Other session", undefined, `x/inventory/items/${await newSession(app)}`);
    await save("Apple");
    await see(
        page,
        "calls.app === 1 && calls.local === 1 && calls.named === 1 && calls.stopped === 0",
    );
    await app.setExtensionEnabled(owner(app), "chart.ts", false);
    await see(
        page,
        `(await import('/extension-ui.js')).browserModuleState('chart')?.status !== 'ready'`,
    );
    await save("Mango");
    await see(page, "calls.local === 2");
    assert.deepEqual(JSON.parse(await page.evaluate("JSON.stringify(calls)")), {
        local: 2,
        named: 1,
        app: 1,
        stopped: 0,
    });
});

test(
    "a chart follows only the selected service, then drops the old provider",
    browser,
    async (t) => {
        const { app, id, provider, save, tab } = await setup(t, "switch");
        const page = await tab(1, app.config.ownerToken);
        const spare = `x/backup/items/${id}`;

        await openChart(page, "Pear · Private");
        await provider("backup");
        await waitForModules(page, "backup");
        const replacement = (await save("Kiwi", undefined, spare)).rows[0]!.id;

        // A write to the active provider is an ordering fence for changes to the standby.
        await save("Apple");
        await bars(page, "Pear · Private · Apple");
        assert.equal(await page.evaluate("JSON.stringify(changes)"), "[[]]");
        await app.setExtensionEnabled(owner(app), "inventory.ts", false);
        await bars(page, "Kiwi");
        await save("Mango", replacement, spare);
        await bars(page, "Mango");
        await app.setExtensionEnabled(owner(app), "backup.ts", false);
        await bars(page, "Empty");
        assert.equal(await page.evaluate("JSON.stringify(changes)"), "[[],[],[],[]]");
    },
);
