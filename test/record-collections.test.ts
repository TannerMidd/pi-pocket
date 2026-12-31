/** Managed collections through the real drop-in loader, HTTP dispatcher, tool registry and SQLite. */
import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../src/server/http.ts";
import type { RecordRecipient, RecordSnapshot } from "../types/pocket.d.ts";

after(cleanUp);

const lists = `
import {defineExtension, defineTool} from "@earendil-works/pi-durable";
import {obj, str} from "@earendil-works/pi-schema";
export const pocketApi = 2;
export default (_, web) => {
    const versions = [{version:1, fields:{name:"string"}}];
    const local = web.records("local", versions);
    const library = web.records("library", {scope:"app", versions});
    const fruit = web.records("fruit", {
        versions, grants:true,
        services:{reader:"read", editor:"edit"}, tools:{sample_list:"edit"},
    });
    const view = {conversation:"id", access:"view"};
    const steer = {conversation:"id", access:"steer"};
    const save = (records) => (r) => records.save(r, r.body.revision, r.body.changes);
    web.route("GET", "library", library.read);
    web.route("POST", "library", save(library));
    web.route("GET", "unbound", fruit.read);
    web.conversationRoute("GET", "library/:id", library.read, view);
    web.conversationRoute("GET", "local/:id", local.read, view);
    web.conversationRoute("POST", "local/:id", save(local), steer);
    web.conversationRoute("GET", "fruit/:id", fruit.read, view);
    web.conversationRoute("POST", "fruit/:id", save(fruit), steer);
    web.conversationRoute("GET", "manage/:id", fruit.read, {conversation:"id"});
    web.conversationRoute("POST", "manage/:id", save(fruit), {conversation:"id"});
    web.provide({read: fruit.read, save: save(fruit)});
    const tool = defineTool({
        name: "sample_list", description: "Test the records API.", parameters: obj({action:str()}),
        async execute({action}, api) {
            const page = await fruit.read(action === "copy" ? {...api} : api);
            const result = action === "edit" ? await fruit.save(api, page.revision, [
                {replace:page.rows[0]?.id, fields:{name:"changed"}}
            ]) : page;
            return {output:[{type:"text", text: JSON.stringify(result.rows)}]};
        }
    });
    return defineExtension({name:"sample-lists", tools:[tool]});
};`;

const consumer = `export default (_, web) => {
    const service = () => web.use("lists");
    web.conversationRoute("GET", "list/:id", (r) => {
        r.user = {role:"owner", id:"owner"};
        return service().read(r);
    }, {conversation:"id",access:"view"});
    web.conversationRoute("POST", "list/:id", (r) => service().save(r), {conversation:"id",access:"steer"});
    web.conversationRoute("GET", "copy/:id", (r) => service().read({...r}), {conversation:"id"});
    web.conversationRoute("POST", "view/:id", (r) => service().save(r), {conversation:"id",access:"view"});
    web.conversationRoute("GET", "get/:id", (r) => service().save(r), {conversation:"id"});
};`;

async function setup(t: TestContext, folder: string) {
    const data = join(root, folder);
    let answer = "";
    let action = "";
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        if (role === "toolResult") {
            answer = text;

            return fauxAssistantMessage([fauxText("done")]);
        }

        return fauxAssistantMessage([fauxToolCall("sample_list", { action })], {
            stopReason: "toolUse",
        });
    });
    let app = await openApp(model, data);
    const server = createServer((request, response) =>
        createHandler({ app, listen: {}, restart: () => {} } as never)(request, response),
    );

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/`;
    const first = await newSession(app);
    const second = await newSession(app);
    const guest = app.config.addUser("Guest", "guest");
    const write = (name: string, code: string) =>
        writeFileSync(join(data, "extensions", `${name}.ts`), code);

    const install = async (name: string, code: string) => {
        write(name, code);
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    };

    const api = async <T = RecordSnapshot>(
        path: string,
        body?: object,
        token = app.config.ownerToken,
        status = 200,
    ) => {
        const response = await fetch(base + path, {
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

    return {
        api,
        first,
        second,
        guest,
        install,
        get app() {
            return app;
        },
        async reload(code: string) {
            write("lists", code);
            await app.loader.reload("lists.ts");
        },
        async restart() {
            await app.close();
            app = await openApp(model, data);
        },
        async tool(next: string, user = guest.user) {
            action = next;
            answer = "";
            const { submissionId } = await app.commands.submit(first, user, {
                text: action,
                requestId: randomUUID(),
            });

            await (await app.harness.submission(submissionId, context))!.wait(context);

            return answer;
        },
    };
}

const save = (page: RecordSnapshot, ...changes: object[]) => ({ revision: page.revision, changes });
const add = (name: string) => ({ add: { name } });
const change = (replace: string, name: string) => ({ replace, fields: { name } });
const grant = (id: string, user: string, access: "read" | "edit" | null) => ({
    grant: id,
    user,
    access,
});

test("named sets retain their own schemas, rows and scope across projections, reordering and restart", async (t) => {
    const { first, second, api, install, reload, restart } = await setup(t, "catalog");
    const local = `lists/local/${first}`;
    const shared = "lists/library";
    const legacy = lists.replace(
        /    const library =[\s\S]*$/,
        `
        web.conversationRoute("GET", "local/:id", local.read, {conversation:"id"});
        web.conversationRoute("POST", "local/:id", (r)=>local.save(r,r.body.revision,r.body.changes), {conversation:"id"});
    };`,
    );

    await install("lists", legacy);
    const initial = await api(local, save(await api(local), add("private")));

    await reload(lists);
    assert.deepEqual((await api(local)).rows, initial.rows);
    await api(shared, save(await api(local), add("wrong")), undefined, 409);
    const before = await api(shared, save(await api(shared), add("shared")));
    const id = before.rows[0]!.id;

    assert.deepEqual((await api(`lists/local/${second}`)).rows, []);
    assert.deepEqual((await api(`lists/library/${second}`)).rows, before.rows);
    await api("lists/unbound", undefined, undefined, 403);
    const v2 = lists.replace(
        'scope:"app", versions',
        'scope:"app", versions:[...versions,{version:2,fields:{name:"string",price:"number"},migrate:{price:0},earlier:"project"}]',
    );

    await reload(v2);
    await api(shared, save(before, add("old")), undefined, 400);
    const page = await api(shared);

    assert.deepEqual(page.rows[0]!.fields, { name: "shared", price: 0 });
    await api(
        shared,
        save(before, { replace: id, fields: { name: "lost", price: 1 } }),
        undefined,
        409,
    );
    await api(shared, save(page, { replace: id, fields: { name: "shared", price: 7 } }));
    await reload(lists.replace(/(    const local = .*\n)(    const library = .*\n)/, "$2$1"));
    await api(shared, save(await api(shared), change(id, "updated")));
    await restart();
    await reload(v2);
    assert.deepEqual((await api(local)).rows, initial.rows);
    assert.deepEqual((await api(shared)).rows[0]!.fields, { name: "updated", price: 7 });
    await assert.rejects(reload(legacy), /restore the declaration/);
    await assert.rejects(
        reload(lists.replace('scope:"app"', 'scope:"conversation"')),
        /original scope/,
    );
    await assert.rejects(
        reload(lists.replace('records("library"', 'records("local"')),
        /distinct names/,
    );
});

test("services and HTTP see only their caller's rows; grants cannot widen a route, live service or collection", async (t) => {
    const s = await setup(t, "grants");
    const { first, api, install, guest } = s;
    const viewer = s.app.config.addUser("Viewer", "viewer");
    const limited = s.app.config.addUser("Limited", "guest", [String(first)]);
    const manage = `lists/manage/${first}`;
    const list = `lists/fruit/${first}`;
    const read = `reader/list/${first}`;
    const edit = `editor/list/${first}`;

    await install("lists", lists);

    for (const name of ["editor", "reader", "other"]) {
        await install(name, consumer);
    }

    const empty = await api(read, undefined, guest.token);
    const start = await api(manage, save(await api(manage), add("plum"), add("hidden")));
    const [id, hidden] = start.rows.map((row) => row.id) as [string, string];

    assert.deepEqual(await api(read, undefined, guest.token), empty);
    await api(manage, save(start, grant(id, limited.user.id, "read")), undefined, 404);
    const local = `lists/local/${first}`;

    await api(local, save(await api(local), add("other set")));
    const visible = await api(
        manage,
        save(start, grant(id, guest.user.id, "read"), grant(id, viewer.user.id, "read")),
    );
    const page = await api(read, undefined, guest.token);

    assert.deepEqual(page.rows, [{ id, fields: { name: "plum" } }]);
    assert.deepEqual((await api(list, undefined, viewer.token)).rows, page.rows);
    assert.deepEqual((await api(read, undefined, viewer.token)).rows, page.rows);
    assert.deepEqual((await api(`lists/fruit/${s.second}`, undefined, guest.token)).rows, []);
    await api(read, undefined, limited.token, 404);
    await api(`other/list/${first}`, undefined, undefined, 403);
    await api(`editor/copy/${first}`, undefined, undefined, 403);
    await api(`editor/get/${first}`, undefined, undefined, 403);
    await api(`editor/view/${first}`, save(page, change(id, "no")), guest.token, 403);
    await api(list, save(page, change(id, "no")), viewer.token, 405);
    await api(list, save(page, change(id, "no")), guest.token, 404);
    await api(edit, save(page, change(id, "no")), guest.token, 404);
    await api(list, save(page, grant(id, guest.user.id, "edit")), guest.token, 403);
    await api(edit, save(visible, grant(id, guest.user.id, "edit")), undefined, 403);
    await api(list, save(page, add("extra")), guest.token, 403);
    await api(manage, save(visible, grant(id, guest.user.id, "edit")));
    const editable = await api(edit, undefined, guest.token);

    await api(read, save(editable, change(id, "no")), guest.token, 403);
    const missing = await api(edit, save(editable, { remove: randomUUID() }), guest.token, 404);

    assert.deepEqual(
        await api(edit, save(editable, change(id, "no"), { remove: hidden }), guest.token, 404),
        missing,
    );
    const edited = await api(edit, save(editable, change(id, "pear")), guest.token);

    assert.deepEqual(edited.rows, [{ id, fields: { name: "pear" } }]);
    await s.restart();
    assert.equal((await api(local)).rows[0]?.fields.name, "other set");
    assert.deepEqual((await api(read, undefined, guest.token)).rows, edited.rows);
    await s.reload(lists.replace('reader:"read",', ""));
    await api(read, undefined, guest.token, 403);
    await s.reload(lists);
    await assert.rejects(s.reload(lists.replace("grants:true", "grants:false")), /original scope/);
    const permitted = await api(edit, undefined, guest.token);

    await api(manage, save(await api(manage), grant(id, guest.user.id, null)));
    assert.deepEqual((await api(read, undefined, guest.token)).rows, []);
    await api(edit, save(permitted, change(id, "stale")), guest.token, 409);
    const denied = await api(list, undefined, guest.token);

    await api(list, save(denied, { remove: id }), guest.token, 404);
    assert.equal((await api(list, undefined, viewer.token)).rows[0]?.fields.name, "pear");
});

test("the live tool uses the real requester and whole session audience, including after revocation", async (t) => {
    const s = await setup(t, "tool");
    const { first, api, guest, install, tool } = s;
    const manage = `lists/manage/${first}`;

    await install("lists", lists);
    const initial = await api(manage, save(await api(manage), add("plum"), add("private")));
    const id = initial.rows[0]!.id;

    assert.equal(await tool("read"), "[]");
    const readable = await api(manage, save(initial, grant(id, guest.user.id, "read")));

    assert.deepEqual(JSON.parse(await tool("read")), [{ id, fields: { name: "plum" } }]);
    assert.match(await tool("edit"), /No such editable record/);
    assert.match(await tool("copy"), /not authorized/);
    await api(manage, save(readable, grant(id, guest.user.id, "edit")));
    assert.deepEqual(JSON.parse(await tool("edit")), [{ id, fields: { name: "changed" } }]);
    const viewer = s.app.config.addUser("New viewer", "viewer");

    assert.equal(await tool("read", owner(s.app)), "[]");
    await api(manage, save(await api(manage), grant(id, viewer.user.id, "read")));
    assert.deepEqual(JSON.parse(await tool("read")), [{ id, fields: { name: "changed" } }]);
    await api(manage, save(await api(manage), grant(id, guest.user.id, null)));
    assert.equal(await tool("read"), "[]");
    s.app.config.addUser("Session invite", "viewer", [String(first)]);
    assert.match(await tool("read"), /steering access is required/);
});

test("the npm chart counts only granted fruit, not hidden names, ids or totals", async (t) => {
    const { app, first, second, api, guest, install } = await setup(t, "orchard");
    const viewer = app.config.addUser("Viewer", "viewer");
    const limited = app.config.addUser("Limited", "guest", [String(first)]);

    app.config.addInvite("pending-invite", {
        role: "guest",
        expiresAt: Date.now() + 60_000,
        createdBy: owner(app).id,
    });
    const tableSource = readFileSync(
        new URL("../docs/extensions/npm/table/fruit-table.ts", import.meta.url),
        "utf8",
    );

    assert.doesNotMatch(tableSource, /fruit-chart/);
    await install("fruit-table", tableSource);
    await install(
        "fruit-chart",
        readFileSync(
            new URL("../docs/extensions/npm/chart/fruit-chart.ts", import.meta.url),
            "utf8",
        ),
    );
    await install(
        "fruit-summary",
        `export const pocketApi = 2;
        export default (_, web) => {
            web.conversationRoute("GET", "summary/:id", (r) => web.use("fruit-table").counts(r), {
                conversation: "id",
                access: "view",
            });
        };`,
    );

    const rows = `fruit-table/rows/${first}`;
    const share = `fruit-table/share/${first}`;
    const recipients = `fruit-table/recipients/${first}`;
    const chart = `fruit-chart/chart/${first}`;
    const summary = `fruit-summary/summary/${first}`;

    assert.deepEqual(await api<{ recipients: RecordRecipient[] }>(recipients), {
        recipients: [
            { id: guest.user.id, name: guest.user.name },
            { id: viewer.user.id, name: viewer.user.name },
        ],
    });
    await api(recipients, undefined, guest.token, 404);
    await api(recipients, undefined, viewer.token, 404);
    await api(recipients, undefined, limited.token, 404);

    for (const fruit of ["plum", "plum", "pear"]) {
        await api(rows, { fruit });
    }

    assert.deepEqual(await api(chart), { bars: ["plum ▇▇", "pear ▇"] });
    assert.deepEqual(await api(summary), { plum: 2, pear: 1 });
    assert.deepEqual(await api(chart, undefined, guest.token), { bars: [] });
    assert.deepEqual(await api(summary, undefined, guest.token), {});
    const page = await api(share);
    const grant = { row: page.rows[0]!.id, user: guest.user.id };
    const allowed = await api(share, { revision: page.revision, ...grant, access: "read" });

    assert.deepEqual(await api(chart, undefined, guest.token), { bars: ["plum ▇"] });
    assert.deepEqual(await api(summary, undefined, guest.token), { plum: 1 });
    assert.deepEqual(await api(`fruit-summary/summary/${second}`, undefined, guest.token), {});
    assert.deepEqual(await api(rows, undefined, guest.token), { rows: ["plum"] });
    await api(share, { revision: allowed.revision, ...grant, access: null });
    assert.deepEqual(await api(chart, undefined, guest.token), { bars: [] });
    assert.deepEqual(await api(summary, undefined, guest.token), {});
    app.config.removeUser(viewer.user.id);
    assert.deepEqual(await api<{ recipients: RecordRecipient[] }>(recipients), {
        recipients: [{ id: guest.user.id, name: guest.user.name }],
    });
});

test("open read-only services and recipient discovery keep request, grant, scope and revocation boundaries", async (t) => {
    const s = await setup(t, "open-service");
    const { first, second, api, guest, install, reload, tool } = s;
    const viewer = s.app.config.addUser("Viewer", "viewer");
    const openLists = lists
        .replace(
            'web.records("local", versions)',
            'web.records("local", {versions, services:"read"})',
        )
        .replace('scope:"app", versions', 'scope:"app", versions, grants:true, services:"read"')
        .replace('services:{reader:"read", editor:"edit"}', 'services:"read"')
        .replace(
            "web.provide({read: fruit.read, save: save(fruit)});",
            `let staleOwner;
            web.conversationRoute("GET", "rec/:id", (r) => ((staleOwner = r), fruit.recipients(r)), {conversation:"id"});
            web.conversationRoute("GET", "rec-view/:id", fruit.recipients, view);
            web.route("GET", "rec-unbound", fruit.recipients);
            web.conversationRoute("GET", "rec-plain/:id", local.recipients, {conversation:"id"});
            web.conversationRoute("GET", "rec-copy/:id", (r) => fruit.recipients({...r}), {conversation:"id"});
            web.conversationRoute("GET", "rec-stale/:id", () => fruit.recipients(staleOwner), {conversation:"id"});
            web.route("GET", "app-rec", library.recipients);
            web.provide({
                read: fruit.read, save: save(fruit), readLocal: local.read, saveLocal: save(local),
                readApp: library.read, recipients: fruit.recipients,
            });`,
        )
        .replace(
            'const page = await fruit.read(action === "copy" ? {...api} : api);',
            `if (action === "recipients") { await fruit.recipients(api); }
            const page = await fruit.read(api);`,
        );
    const alt = consumer.replace(
        /\n};$/,
        `
    let stale;
    web.conversationRoute("GET", "capture/:id", (r) => ((stale = r), service().read(r)), {conversation:"id"});
    web.conversationRoute("GET", "stale/:id", () => service().read(stale), {conversation:"id", access:"view"});
    web.route("GET", "unbound", (r) => service().read(r));
    web.conversationRoute("GET", "local/:id", (r) => service().readLocal(r), {conversation:"id"});
    web.conversationRoute("GET", "local-view/:id", (r) => service().readLocal(r), {conversation:"id", access:"view"});
    web.conversationRoute("POST", "local/:id", (r) => service().saveLocal(r), {conversation:"id"});
    web.route("GET", "app", (r) => service().readApp(r), {access:"view"});
    web.conversationRoute("GET", "rec/:id", (r) => service().recipients(r), {conversation:"id"});
    web.conversationRoute("GET", "noservice/:id", (r) => web.use("relay").call(r), {conversation:"id"});
};`,
    );

    await install("lists", openLists);
    await install(
        "relay",
        `export default (_, web) => {
            let fn;
            web.provide({ register(f) { fn = f; }, call(r) { return fn(r); } });
        };`,
    );
    await install(
        "noservice",
        `export default (_, web) => {
            const x = web.records("x", {versions:[{version:1, fields:{name:"string"}}], grants:true, services:"read"});
            web.conversationRoute("GET", "own/:id", x.read, {conversation:"id"});
            web.use("relay").register(x.read);
        };`,
    );
    await install("alt", alt);

    await assert.rejects(
        reload(openLists.replace('services:"read"', 'services:"edit"')),
        /give "read" or up to 32 service consumers/,
    );
    await assert.rejects(
        reload(openLists.replace('tools:{sample_list:"edit"}', 'tools:"read"')),
        /give up to 32 tool names/,
    );
    assert.deepEqual((await api(`noservice/own/${first}`)).rows, []);
    await api(`alt/noservice/${first}`, undefined, undefined, 403);
    assert.match(await tool("recipients", owner(s.app)), /cannot use these records/);

    const limited = s.app.config.addUser("Limited", "guest", [String(first)]);

    s.app.config.addInvite("invite-secret", {
        role: "guest",
        expiresAt: Date.now() + 60_000,
        createdBy: owner(s.app).id,
    });
    const manage = `lists/manage/${first}`;
    const openRows = await api(manage, save(await api(manage), add("plum"), add("secret")));
    const [openId] = openRows.rows.map((row) => row.id) as [string, string];
    const localPath = `lists/local/${first}`;

    await api(localPath, save(await api(localPath), add("plain")));
    const appRows = await api(
        "lists/library",
        save(await api("lists/library"), add("shared-doc"), add("hidden-doc")),
    );
    const [appId] = appRows.rows.map((row) => row.id) as [string, string];

    // Alternate consumer reads granted/ungranted/app collections with actor, scope and read-only limits.
    const ownerAlt = await api(`alt/list/${first}`);

    assert.equal(ownerAlt.rows.length, 2);
    assert.equal("grants" in ownerAlt.rows[0]!, false);
    assert.deepEqual((await api(`alt/list/${first}`, undefined, guest.token)).rows, []);
    const granted = await api(manage, save(openRows, grant(openId, guest.user.id, "edit")));
    const guestAlt = await api(`alt/list/${first}`, undefined, guest.token);

    assert.deepEqual(guestAlt.rows, [{ id: openId, fields: { name: "plum" } }]);
    assert.deepEqual((await api(`alt/list/${second}`, undefined, guest.token)).rows, []);
    await api(`alt/list/${first}`, save(guestAlt, change(openId, "no")), guest.token, 403);
    await api(`alt/list/${first}`, save(ownerAlt, add("no")), undefined, 403);
    await api("alt/unbound", undefined, undefined, 403);
    assert.equal((await api(`alt/local/${first}`)).rows[0]?.fields.name, "plain");
    await api(`alt/local-view/${first}`, undefined, undefined, 403);
    await api(`alt/local-view/${first}`, undefined, guest.token, 403);
    await api(
        `alt/local/${first}`,
        save(await api(`alt/local/${first}`), add("no")),
        undefined,
        403,
    );
    await api("lists/library", save(appRows, grant(appId, guest.user.id, "read")));
    assert.deepEqual((await api("alt/app", undefined, guest.token)).rows, [
        { id: appId, fields: { name: "shared-doc" } },
    ]);
    assert.deepEqual((await api("alt/app", undefined, viewer.token)).rows, []);

    // Stale and forged requests fail closed.
    await api(`alt/capture/${first}`);
    await api(`alt/stale/${first}`, undefined, guest.token, 409);
    await api(`alt/copy/${first}`, undefined, undefined, 403);

    // Owner-only recipient discovery, denied to guests, non-owner routes, consumers and unprotected sets.
    const expected = [
        { id: guest.user.id, name: guest.user.name },
        { id: viewer.user.id, name: viewer.user.name },
    ];

    assert.deepEqual(await api<RecordRecipient[]>(`lists/rec/${first}`), expected);
    assert.deepEqual(await api<RecordRecipient[]>("lists/app-rec"), expected);
    await api(`lists/rec/${first}`, undefined, guest.token, 404);
    await api(`lists/rec/${first}`, undefined, limited.token, 404);
    await api("lists/app-rec", undefined, guest.token, 404);
    await api(`lists/rec-view/${first}`, undefined, guest.token, 403);
    await api(`lists/rec-view/${first}`, undefined, undefined, 403);
    await api("lists/rec-unbound", undefined, undefined, 403);
    await api(`lists/rec-plain/${first}`, undefined, undefined, 403);
    await api(`lists/rec-copy/${first}`, undefined, undefined, 403);
    await api(`lists/rec-stale/${first}`, undefined, undefined, 409);
    await api(`alt/rec/${first}`, undefined, undefined, 403);

    // Revocation: row grant, account removal, session scoping and provider opt-out.
    await api(manage, save(granted, grant(openId, guest.user.id, null)));
    assert.deepEqual((await api(`alt/list/${first}`, undefined, guest.token)).rows, []);
    s.app.config.removeUser(viewer.user.id);
    assert.deepEqual(await api<RecordRecipient[]>(`lists/rec/${first}`), [
        { id: guest.user.id, name: guest.user.name },
    ]);
    s.app.config.updateUser(guest.user.id, { sessions: [String(first)] });
    assert.deepEqual(await api<RecordRecipient[]>(`lists/rec/${first}`), []);
    assert.deepEqual(await api<RecordRecipient[]>("lists/app-rec"), []);
    await api(`alt/list/${first}`, undefined, guest.token, 404);
    await reload(openLists.replace('services:"read", tools', "tools"));
    await api(`alt/list/${first}`, undefined, undefined, 403);
});
