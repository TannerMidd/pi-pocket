/** Managed collections through the real drop-in loader, HTTP dispatcher, tool registry and SQLite. */
import {
    cleanUp,
    context,
    fakeTab,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
    ownerApproves,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../src/server/http.ts";
import type { RecordRecipient, RecordSharingView, RecordSnapshot } from "../types/pocket.d.ts";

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
            await ownerApproves(app, "lists.ts");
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

// An alternative workflow: the drop-in supplies its own roster, binds a project to a session and
// uses ordinary managed rows, service calls and a real tool. No actor or decision comes from the module.
const teamwork = lists
    .replace(
        'const fruit = web.records("fruit", {',
        'const fruit = web.records("fruit", {scope:"app",',
    )
    .replace(
        "web.provide({read: fruit.read, save: save(fruit)});",
        `
    web.provide({read: fruit.read, save: save(fruit), tree:fruit.sharing.read, query:r => fruit.query(r)});
    web.route("GET", "query", r => fruit.query(r), {access:"view"});
    for (const [path, access] of [["tree", "owner"], ["team", "steer"]]) {
        web.route("GET", path, r => fruit.sharing.read(r), {access});
        web.route("POST", path, r => fruit.sharing.change(r,r.body.revision,r.body.change), {access});
        web.route("GET", path+"-rows", fruit.read, {access});
        web.route("POST", path+"-rows", save(fruit), {access});
    }
    web.route("GET", "row/:row", r => fruit.sharing.read(r,r.params.row));
    web.route("POST", "new", r => r.createSession(r.body));
    web.route("GET", "native", r => web.sharing.read(r));
    web.route("POST", "native", r => web.sharing.change(r,r.body.revision,r.body.change));
`,
    );

test("native session rules are atomic, survive a fork and respect invite and server role ceilings", async (t) => {
    const { app, api, first, guest, install } = await setup(t, "private-session");
    const viewer = app.config.addUser("Viewer", "viewer");
    const invited = app.config.addUser("Invite", "guest", [String(first)]);
    const path = "lists/native";
    const edit = async (change: object, status = 200) =>
        api<RecordSharingView>(
            path,
            {
                revision: (await api<RecordSharingView>(path)).revision,
                change,
            },
            undefined,
            status,
        );
    const create = (place: string) => api<{ id: typeof first }>("lists/new", { cwd: work, place });

    await install("lists", teamwork);
    const root = (await edit({ create: "workspace", name: "Space" })).places[0]!.id;
    const band = (await edit({ create: "group", name: "Band" })).groups[0]!.id;
    const members = [guest.user.id, viewer.user.id];

    await edit({ roster: band, users: [...members, invited.user.id] }, 404);
    await edit({ roster: band, users: members });
    await edit({ grant: root, group: band, access: "read" });
    await edit({ session: Number(first), place: "private" });
    assert.equal(app.canSee(invited.user, first), true);
    assert.equal(app.canSee(guest.user, first), false);
    await api("../extension-records/spaces", undefined, invited.token, 403);
    const privateSession = await create("private");
    const parent = await create(root);

    assert.equal(app.canSee(invited.user, parent.id), false);
    assert.equal(app.canSee(viewer.user, parent.id), true);
    assert.equal(app.canSee(guest.user, parent.id), false);
    assert.equal(app.canSee(viewer.user, privateSession.id), false);
    const child = await app.commands.fork(parent.id, owner(app), {});

    assert.equal(app.canSee(viewer.user, child.id), true);
    assert.equal(app.canSee(guest.user, child.id), false);
    await edit({ grant: root, group: band, access: "edit" });
    assert.equal(app.canSee(guest.user, child.id), true);
    assert.equal(app.mayInviteToSession(guest.user, String(child.id)), false);
    await edit({ session: Number(child.id), user: guest.user.id, allow: true });
    await edit({ roster: band, users: [] });
    assert.equal(app.canSee(guest.user, child.id), true);
    assert.equal(app.canSee(guest.user, parent.id), false);
    assert.equal(app.canSee(viewer.user, child.id), false);
    assert.equal(
        app.sessions(guest.user).find((item) => item.id === Number(child.id))?.forkedFrom,
        undefined,
    );
    // A guest who sees only the fork must not receive its source id, even in later view updates.
    const reader = fakeTab(child.id, guest.user);
    const admin = fakeTab(child.id, owner(app));

    const source = (tab: typeof reader) => {
        const info = tab.field("conversation") as { id: number; forkedFrom?: { id: number } };

        assert.equal(info.id, Number(child.id));

        return info.forkedFrom?.id;
    };

    await app.attach(reader.client);
    await app.attach(admin.client);

    try {
        assert.equal(source(reader), undefined);
        assert.equal(source(admin), Number(parent.id));
        const room = await app.openRoom(child.id);

        assert.ok(room);
        room.push(reader.client, false);
        assert.equal(source(reader), undefined);
        await edit({ roster: band, users: members });
        await until(() => source(reader) === Number(parent.id), "source link becomes visible");
        await edit({ roster: band, users: [] });
        await until(
            () => source(reader) === undefined,
            "source link is removed from the open fork",
        );
        room.push(reader.client, false);
        room.push(admin.client, false);
        assert.equal(source(reader), undefined);
        assert.equal(source(admin), Number(parent.id));
        await edit({ session: Number(child.id), user: guest.user.id, allow: false });
        assert.equal(app.canSee(guest.user, child.id), false);
    } finally {
        app.detach(reader.client);
        app.detach(admin.client);
    }
});

test("delegated group grants check the complete live roster, not the members shown to the manager", async (t) => {
    const { app, api, first, guest, install } = await setup(t, "delegated-roster");
    const manager = app.config.addUser("Manager", "guest");
    const outsider = app.config.addUser("Outside", "guest");
    const user = guest.user.id;
    const tree = (token?: string) =>
        api<RecordSharingView>(token ? "lists/team" : "lists/tree", undefined, token);
    const change = async (
        command: object,
        token?: string,
        status = 200,
        prior?: RecordSharingView,
    ) =>
        api<RecordSharingView>(
            token ? "lists/team" : "lists/tree",
            {
                revision: (prior ?? (await tree(token))).revision,
                change: command,
            },
            token,
            status,
        );

    await install("lists", teamwork);
    const project = (await change({ create: "project", name: "Tour" })).places[0]!.id;
    const group = (await change({ create: "group", name: "Crew", parent: project })).groups[0]!.id;
    const grant = (access: "read" | "edit" | null) => ({ grant: project, group, access });

    await change({ grant: project, user: manager.user.id, access: "manage" });
    await change({ candidate: project, user, allow: true });
    await change({ member: group, user, include: true }, manager.token);
    const reviewed = await tree(manager.token);

    // An owner import can change the roster without changing the manager's visible revision.
    await change({ roster: group, users: [user, outsider.user.id] });
    assert.deepEqual((await tree(manager.token)).groups[0]!.members, [user]);
    await change(grant("read"), manager.token, 404, reviewed);
    assert.equal((await tree(outsider.token)).places.length, 0);
    await change(grant("edit"));
    assert.equal((await tree(outsider.token)).places[0]?.role, "edit");
    await change(grant("read"), manager.token);
    await change(grant("edit"), manager.token, 404);
    assert.equal((await tree(outsider.token)).places[0]?.role, "read");
    await change(grant(null), manager.token);
    await change({ roster: group, users: [user] });
    await change(grant("read"), manager.token);
    const beforeRemoval = await tree(manager.token);

    await change({ candidate: project, user, allow: false });
    await change(grant("edit"), manager.token, 409, beforeRemoval);
    await change(grant("edit"), manager.token, 404);
    await change(grant(null), manager.token);
    await change(grant("read"), manager.token, 404);
    await change({ candidate: project, user, allow: true });
    await change(grant("read"), manager.token);
    await change(grant("edit"), manager.token);
    await change(grant(null), manager.token);
    app.config.updateUser(user, { sessions: [String(first)] });
    await change(grant("read"), manager.token, 404);
    await change({ candidate: project, user: manager.user.id, allow: true });
    await change({ roster: group, users: [manager.user.id] });
    await change(grant("read"), manager.token, 404);
});

test("one People edit revokes a bound roster across a pane, sessions, a tool, a watch and warm queries", async (t) => {
    const s = await setup(t, "bound-roster");
    const { app, api, first, second, guest, tool } = s;
    const other = app.config.addUser("Fellow", "guest");
    const user = guest.user.id;
    const tree = "lists/tree";
    const native = "lists/native";
    const rows = "lists/tree-rows";
    const team = "lists/team-rows";
    const inspect = (path: string) => api<RecordSharingView>(path);
    const edit = async (path: string, change: object, status = 200) =>
        api<RecordSharingView>(
            path,
            { revision: (await inspect(path)).revision, change },
            undefined,
            status,
        );
    const query = (token = guest.token) => api("lists/query", undefined, token);
    const saveRows = async (...changes: object[]) => api(rows, save(await api(rows), ...changes));

    writeFileSync(
        join(root, "bound-roster", "extensions", "lists.js"),
        "export default function setup() {}\n",
    );
    await s.install(
        "lists",
        teamwork.replace(
            "const versions =",
            'web.client("lists.js", {access:"view"}); const versions =',
        ),
    );
    await s.install(
        "reader",
        consumer.replace(
            "const service =",
            'web.route("GET", "query", r => service().query(r), {access:"view"}); const service =',
        ),
    );
    const workspace = (await edit(native, { create: "workspace", name: "Company" })).places[0]!.id;
    const group = (await edit(native, { create: "group", name: "Cast" })).groups[0]!.id;
    const project = (await edit(native, { create: "project", parent: workspace, name: "Show" }))
        .places[1]!.id;
    const scoped = (await edit(native, { create: "group", name: "Local", parent: project }))
        .groups[1]!.id;
    const local = (await edit(tree, { create: "workspace", name: "List" })).places[0]!.id;
    const child = (await edit(tree, { create: "project", name: "Child", parent: local })).places[1]!
        .id;
    const direct = (await edit(tree, { create: "project", name: "Group only" })).places[2]!.id;
    const bind = (kind: string, id: string, access = "edit", place = local) => ({
        bind: place,
        source: { kind, id, access },
    });
    const include = (include: boolean) => edit(native, { member: group, user, include });
    const cap = (access: string | null) => edit(native, { limit: project, user, access });

    await edit(native, { roster: group, users: [user, other.user.id] });
    await edit(native, { grant: workspace, group, access: "manage" });
    await edit(native, { session: Number(second), place: project });
    await edit(native, bind("place", project), 404);
    await edit(tree, bind("group", scoped), 404);
    await edit(tree, bind("place", project, "manage"), 404);
    await edit(tree, bind("place", project));
    const unused = (await edit(native, { create: "group", name: "Another" })).groups[2]!.id;

    await edit(tree, bind("group", unused, "read", direct));
    await edit(native, { remove: unused }, 409);
    await edit(tree, bind("group", group, "read", direct));
    await edit(native, { remove: unused });
    const third = await newSession(app);

    await edit(tree, { session: Number(third), place: child });
    const visible = await api<RecordSharingView>("lists/team", undefined, guest.token);

    assert.equal(visible.places.find((p) => p.id === child)?.role, "edit");
    assert.equal(visible.native, undefined);
    assert.doesNotMatch(JSON.stringify(visible), /Company|Cast|Show|controls/);

    for (const change of [bind("place", project), { limit: child, user, access: "none" }]) {
        await api("lists/team", { revision: visible.revision, change }, guest.token, 403);
    }

    const saved = await saveRows(
        { ...add("Rehearsal"), place: child },
        { ...add("Handbill"), place: direct },
        add("Independent"),
    );
    const [row, handbill, keep] = saved.rows.map((r) => r.id) as [string, string, string];

    await saveRows(grant(keep, user, "read"), grant(keep, other.user.id, "read"));
    const firstPage = await api(team, undefined, guest.token);

    assert.equal(firstPage.rows.length, 3);
    assert.match(await tool("read"), /Rehearsal/);
    await api(team, save(firstPage, change(handbill, "denied")), guest.token, 404);
    const report = (await inspect(`lists/row/${row}`)).record!;

    assert.match(report.effective.find((p) => p.user === user)!.via, /People · Cast · Company/);
    await cap("read");
    assert.equal(app.canSee(guest.user, second), false);
    assert.equal(app.canSee(guest.user, third), false);
    assert.equal(app.canSee(other.user, second), true);
    assert.equal(app.canSee(other.user, third), true);
    assert.equal((await query()).rows.length, 3);
    await api(
        team,
        save(await api(team, undefined, guest.token), change(row, "denied")),
        guest.token,
        404,
    );
    await cap("none");
    assert.deepEqual(new Set((await query()).rows.map((r) => r.id)), new Set([handbill, keep]));
    assert.equal((await query(other.token)).rows.length, 3);
    await cap(null);
    await api(team, save(firstPage, change(row, "stale")), guest.token, 409);
    await edit(tree, { limit: child, user, access: "none" });
    assert.equal(app.canSee(guest.user, second), true);
    assert.equal(app.canSee(guest.user, third), false);
    assert.equal((await query()).rows.length, 2);
    await edit(tree, { grant: child, user, access: "read" });
    assert.equal((await query()).rows.length, 3, "direct grant survives the inherited limit");
    await edit(tree, { grant: child, user, access: null });
    await edit(tree, { limit: child, user, access: null });
    await edit(native, { grant: workspace, group, access: "read" });
    await cap("edit");
    assert.equal(app.canSee(guest.user, second), false, "an edit ceiling cannot elevate read");
    await cap(null);
    await edit(native, { grant: workspace, group, access: "edit" });

    const tab = fakeTab(first, guest.user);
    const active = fakeTab(third, guest.user);
    const watch = { module: "lists", consumer: "lists", collection: "fruit" };
    const room = await app.room(second);

    assert.ok(room);
    await app.attach(tab.client);

    try {
        app.paneWatch.set(guest.user, tab.client.connection, 0, 1, [second]);
        await until(() => room.panes.size === 1, "a pane in the native project");
        app.recordWatch.set(guest.user, tab.client.connection, 1, [watch]);
        await cap("none");
        assert.equal(room.panes.size, 0);
        assert.equal(tab.last("pane")?.missing, true);
        assert.deepEqual(tab.last("records"), watch);
        assert.doesNotMatch(await tool("read"), /Rehearsal/);
        await cap(null);
        await app.attach(active.client);
        app.paneWatch.set(guest.user, tab.client.connection, 0, 2, [second]);
        await until(() => room.panes.size === 1, "the project after lifting the personal limit");
        tab.events.length = 0;
        const reviewed = await inspect(tree);
        const stale = await api(team, undefined, guest.token);

        for (const path of ["lists/query", "reader/query"]) {
            assert.equal((await api(path, undefined, guest.token)).rows.length, 3);
        }

        await include(false);
        assert.equal(room.panes.size, 0);
        assert.equal(tab.last("pane")?.missing, true);
        assert.equal(active.last("missing")?.conversationId, Number(third));
        assert.deepEqual(tab.last("records"), watch);
        assert.deepEqual(tab.last("sharing"), {});
        assert.equal(app.canSee(guest.user, second), false);
        assert.equal(app.canSee(guest.user, third), false);
        assert.equal(app.canSee(guest.user, first), true);
        assert.equal(app.canSee(other.user, third), true);
        assert.deepEqual(
            JSON.parse(await tool("read")).map((r: { id: string }) => r.id),
            [keep],
        );

        for (const path of [team, "lists/query", "reader/query"]) {
            assert.deepEqual(
                (await api(path, undefined, guest.token)).rows.map((r) => r.id),
                [keep],
            );
        }

        await api(
            tree,
            { revision: reviewed.revision, change: { bind: local, source: null } },
            undefined,
            409,
        );
        await include(true);
        await api(team, save(stale, change(row, "old roster")), guest.token, 409);
        assert.equal((await query()).rows.length, 3);
    } finally {
        app.detach(tab.client);
        app.detach(active.client);
    }

    await s.restart();
    assert.equal(s.app.canSee(guest.user, third), true);
    await s.app.setExtensionEnabled(owner(s.app), "lists.ts", false);
    await edit("../extension-records/spaces", { member: group, user, include: false });
    assert.equal(s.app.canSee(guest.user, third), false);
    await s.app.setExtensionEnabled(owner(s.app), "lists.ts", true);
    assert.deepEqual(
        (await query()).rows.map((r) => r.id),
        [keep],
    );
});

test("project managers, membership changes and inherited access stay scoped through removal and restart", async (t) => {
    const s = await setup(t, "teamwork");
    const { api, first, second, guest, tool } = s;
    const manager = s.app.config.addUser("Project manager", "guest");
    const outsider = s.app.config.addUser("Outside", "guest");
    const user = guest.user.id;
    const rowPath = "lists/tree-rows";
    const teamPath = "lists/team-rows";
    const spaces = "../extension-records/spaces";
    const tree = (path = "lists/tree", token?: string) =>
        api<RecordSharingView>(path, undefined, token);

    const update = async (
        change: object,
        token?: string,
        status = 200,
        path = token ? "lists/team" : "lists/tree",
    ) => {
        const { revision } = await tree(path, token);

        return api<RecordSharingView>(path, { revision, change }, token, status);
    };

    await s.install("lists", teamwork);
    const peer = consumer.replace(
        "const service =",
        `
        web.route("GET", "query", r => service().query(r), {access:"view"});
        web.route("GET", "tree", r => service().tree(r));
        const service =`,
    );

    await s.install("reader", peer);
    await s.install("editor", peer);
    const root = (await update({ create: "workspace", name: "Studio" })).places[0]!.id;
    const group = (await update({ create: "group", name: "Band" })).groups[0]!.id;

    await update({ roster: group, users: [user] });
    await update({ grant: root, group, access: "edit" });
    const project = (await update({ create: "project", parent: root, name: "Live" })).places.find(
        (p) => p.parent,
    )!.id;

    await update({ grant: project, user: manager.user.id, access: "manage" });
    await update({ candidate: project, user, allow: true });
    const view = await tree("lists/team", manager.token);

    assert.deepEqual(
        view.recipients.map((r) => r.id),
        [user],
    );
    assert.equal(view.places.length, 1);
    assert.doesNotMatch(JSON.stringify(view), /Band|Studio|Outside/);
    assert.deepEqual((await tree("lists/team", outsider.token)).places, []);
    await update({ grant: root, user, access: "edit" }, manager.token, 403);
    await update({ grant: project, user, access: "manage" }, manager.token, 403);
    await update({ grant: project, user: outsider.user.id, access: "edit" }, manager.token, 404);
    await update({ member: group, user, include: false }, manager.token, 403);
    await update({ session: Number(first), place: project }, manager.token, 403);
    await update({ grant: project, user, access: "read" }, manager.token);
    await update({ grant: project, user, access: null }, manager.token);
    const subgroup = (
        await update({ create: "group", parent: project, name: "Guests" }, manager.token)
    ).groups[0]!.id;

    await update({ member: subgroup, user, include: true }, manager.token);
    await update({ grant: project, group: subgroup, access: "read" }, manager.token);
    await update({ grant: root, group: subgroup, access: "edit" }, undefined, 404);
    await update({ member: subgroup, user, include: false }, manager.token);
    await update({ move: root, parent: project }, undefined, 409);
    await update({ session: Number(first), place: project });
    await update({ session: Number(second), place: "private" });
    assert.equal(s.app.canSee(guest.user, first), true);
    assert.equal(s.app.canSee(guest.user, second), false);
    assert.equal(s.app.canSee(outsider.user, first), false);
    const row = (
        await api(
            teamPath,
            save(await api(teamPath, undefined, manager.token), {
                ...add("Rehearsal"),
                place: project,
            }),
            manager.token,
        )
    ).rows[0]!.id;
    const read = `reader/list/${first}`;

    await update({ remove: project }, undefined, 409);
    const visible = await api(teamPath, undefined, guest.token);

    assert.equal((await api(read, undefined, guest.token)).rows[0]?.id, row);
    assert.equal((await api("lists/query", undefined, guest.token)).rows[0]?.place, project);

    for (const service of ["reader", "editor"]) {
        await api(`${service}/tree`, undefined, undefined, 403);
        const warm = await api(`${service}/query`, undefined, guest.token);

        assert.equal(warm.rows[0]?.id, row);
        assert.equal(warm.rows[0]?.place, undefined);
    }

    assert.equal((await api(teamPath, undefined, outsider.token)).rows.length, 0);
    assert.match(await tool("read"), /Rehearsal/);
    assert.match(JSON.stringify((await tree(`lists/row/${row}`)).record), /Band · Studio/);
    const events = t.mock.method(s.app.recordWatch, "recordChanged");

    await update({ grant: root, group, access: "read" });
    await api(teamPath, save(visible, change(row, "stale")), guest.token, 409);
    await api(
        teamPath,
        save(await api(teamPath, undefined, guest.token), change(row, "read only")),
        guest.token,
        404,
    );
    await update({ grant: root, group, access: "edit" });
    await update({ roster: group, users: [] });
    assert.ok(events.mock.calls.at(-1)?.arguments[0].users?.has(user));
    assert.equal(s.app.canSee(guest.user, first), false);
    assert.deepEqual((await api(teamPath, undefined, guest.token)).rows, []);

    for (const route of ["reader/query", "editor/query", "lists/query"]) {
        assert.deepEqual((await api(route, undefined, guest.token)).rows, []);
    }

    await api(read, undefined, guest.token, 404);
    await update({ session: Number(first), user, allow: true });
    assert.equal(await tool("read"), "[]");
    assert.deepEqual((await api(read, undefined, guest.token)).rows, []);
    await update({ roster: group, users: [user] });
    await api(teamPath, save(visible, change(row, "still stale")), guest.token, 409);
    await api(rowPath, save(await api(rowPath), grant(row, user, "read")));
    await update({ roster: group, users: [] });
    assert.equal((await api(read, undefined, guest.token)).rows[0]?.id, row);
    assert.equal(s.app.canSee(guest.user, first), true);
    await update({ session: Number(first), user, allow: false });
    await s.restart();
    assert.equal(s.app.canSee(guest.user, first), false);
    assert.equal((await api(teamPath, undefined, guest.token)).rows[0]?.id, row);
    await s.app.setExtensionEnabled(owner(s.app), "lists.ts", false);
    assert.equal(s.app.canSee(guest.user, first), false);
    await update({ roster: group, users: [user] }, undefined, 200, `${spaces}?module=lists`);
    assert.equal(s.app.canSee(guest.user, first), true);
    assert.equal(s.app.canSee(guest.user, second), false);
    await update({ roster: group, users: [] }, undefined, 200, `${spaces}?module=lists`);
    assert.equal(s.app.canSee(guest.user, first), false);
});

const linked = `export default (_, web) => {
    const policy = { grants: true, services: { reader: "read", editor: "edit" } };
    const task = { title:"string", state:{enum:["open", "done"]}, project:{ref:"projects"}, due:{type:"string", optional:true} };
    const tasks = web.records("tasks", { ...policy, versions:[{version:1, fields:task}] });
    const projects = web.records("projects", { ...policy, versions:[{version:1, fields:{name:"string"}}] });
    const library = web.records("library", {scope:"app", versions:[{version:1,fields:{name:"string"}}]});
    const books = web.records("books", {scope:"app", versions:[{version:1,fields:{title:"string", library:{ref:"library", optional:true}}}]});
    const owner = { conversation:"id" };
    const view = { conversation:"id", access:"view" };
    const steer = { conversation:"id", access:"steer" };
    const batch = (r) => web.saveRecords(r, r.body);
    web.provide({ read: tasks.read, save: batch });
    web.conversationRoute("POST", "batch/:id", batch, owner);
    web.conversationRoute("POST", "edit/:id", batch, steer);
    web.conversationRoute("POST", "copy/:id", r => batch({...r}), owner);
    web.conversationRoute("GET", "get/:id", r => web.saveRecords(r,{ tasks:{revision:"",changes:[]} }), owner);
    web.route("GET", "library", library.read);
    web.route("GET", "books", books.read);
    web.route("POST", "app", batch);
    for (const [name, list] of Object.entries({ projects, tasks })) {
        const save = (r) => list.save(r, r.body.revision, r.body.changes);
        web.conversationRoute("GET", name+"/:id", list.read, view);
        web.conversationRoute("POST", name+"/:id", save, steer);
        web.conversationRoute("GET", "manage-"+name+"/:id", list.read, owner);
        web.conversationRoute("POST", "manage-"+name+"/:id", save, owner);
    }
};`;

type Plan = { projects: RecordSnapshot; tasks: RecordSnapshot };
const task = (project: string) => ({ title: "@plan", state: "open", project });
const plan = (projects: RecordSnapshot, tasks: RecordSnapshot) => ({
    tasks: save(tasks, { add: { ...task("@plan"), due: "Friday" } }),
    projects: save(projects, { ...add("New"), as: "plan" }),
});

test("a first batch commits both names once, resolves forward references and checks final state across restart", async (t) => {
    const s = await setup(t, "linked");
    const { first, second, api } = s;
    const projects = `lists/projects/${first}`;
    const tasks = `lists/tasks/${first}`;
    const batch = `lists/batch/${first}`;
    const events = t.mock.method(s.app.recordWatch, "recordChanged");

    await s.install("lists", linked);
    const start = plan(await api(projects), await api(tasks));

    await api(batch, {}, undefined, 400);
    await api(batch, { a: {}, b: {}, c: {}, d: {}, e: {} }, undefined, 400);
    await api(
        batch,
        { ...start, library: save(await api("lists/library"), add("no")) },
        undefined,
        400,
    );
    await api(batch, { ...start, other: start.projects }, undefined, 400);
    await api(`lists/copy/${first}`, start, undefined, 403);
    await api(`lists/get/${first}`, undefined, undefined, 403);
    await api(`lists/batch/${second}`, start, undefined, 409);
    await api("lists/app", start, undefined, 403);
    await api(
        batch,
        { ...start, projects: { ...start.projects, revision: "stale" } },
        undefined,
        409,
    );
    await api(
        batch,
        { ...start, tasks: save(await api(tasks), { add: task(randomUUID()) }) },
        undefined,
        409,
    );
    await api(
        batch,
        { ...start, projects: save(await api(projects), add("unlabelled")) },
        undefined,
        400,
    );
    await api(
        batch,
        { ...start, tasks: save(await api(tasks), { add: task("@plan"), as: "plan" }) },
        undefined,
        400,
    );
    await api(
        batch,
        { ...start, tasks: save(await api(tasks), { add: task("@wrong"), as: "wrong" }) },
        undefined,
        400,
    );
    await api(tasks, start.tasks, undefined, 400);
    await api(projects, start.projects, undefined, 400);
    assert.equal(events.mock.callCount(), 0);
    assert.deepEqual((await api(projects)).rows, []);
    assert.deepEqual((await api(tasks)).rows, []);

    const created = await api<Plan>(batch, start);
    const id = created.projects.rows[0]!.id;
    const item = created.tasks.rows[0]!.id;

    assert.deepEqual(created.tasks.rows[0]!.fields, { ...task(id), due: "Friday" });
    assert.deepEqual(
        events.mock.calls.map(({ arguments: [event] }) => [event.collection, event.source]),
        [
            ["tasks", first],
            ["projects", first],
        ],
    );
    assert.deepEqual((await api(tasks)).rows[0]!.fields, created.tasks.rows[0]!.fields);
    const remove = save(created.projects, { remove: id });

    await api(projects, remove, undefined, 409);
    await api(
        batch,
        { projects: remove, tasks: save(created.tasks, { replace: item, fields: task(id) }) },
        undefined,
        409,
    );
    await api(
        batch,
        { projects: remove, tasks: { revision: "stale", changes: [{ remove: item }] } },
        undefined,
        409,
    );

    for (const fields of [
        { ...task(id), state: "other" },
        { ...task(id), due: null },
        { ...task(id), extra: 1 },
        { title: "missing" },
    ]) {
        await api(tasks, save(created.tasks, { replace: item, fields }), undefined, 400);
    }

    assert.equal(events.mock.callCount(), 2);
    const cleared = await api(tasks, save(created.tasks, { replace: item, fields: task(id) }));

    assert.deepEqual(cleared.rows[0]!.fields, task(id));
    // Reading an absent relative for validation must not mint an empty document there.
    const other = `lists/projects/${second}`;

    await api(`lists/manage-projects/${second}`, save(await api(other), add("separate")));
    assert.deepEqual((await api(`lists/tasks/${second}`)).rows, []);
    await api(
        `lists/manage-tasks/${second}`,
        save(await api(`lists/tasks/${second}`), { add: task(id) }),
        undefined,
        409,
    );
    await s.restart();
    assert.deepEqual((await api(tasks)).rows, [{ id: item, fields: task(id) }]);
    await api(batch, { projects: remove, tasks: save(cleared, { remove: item }) }, undefined, 409);
    await api(projects, save(await api(projects), { remove: id }), undefined, 409);
    const removed = await api<Plan>(batch, {
        projects: save(await api(projects), { remove: id }),
        tasks: save(await api(tasks), { remove: item }),
    });

    assert.deepEqual(removed.projects.rows, []);
    assert.deepEqual(removed.tasks.rows, []);
});

test("grants and delegated access cover every reference, including single saves and revocation", async (t) => {
    const s = await setup(t, "linked-access");
    const { first, api, guest } = s;
    const viewer = s.app.config.addUser("View", "viewer");
    const limited = s.app.config.addUser("Invite", "guest", [String(first)]);
    const projects = `lists/manage-projects/${first}`;
    const tasks = `lists/manage-tasks/${first}`;
    const batch = `lists/batch/${first}`;
    const edit = `lists/edit/${first}`;
    const read = `lists/tasks/${first}`;
    const projectList = `lists/projects/${first}`;
    const editor = `editor/list/${first}`;
    const events = t.mock.method(s.app.recordWatch, "recordChanged");

    await s.install("lists", linked);
    await s.install("editor", consumer);
    await s.install("reader", consumer);
    const created = await api<Plan>(batch, plan(await api(projects), await api(tasks)));
    const project = created.projects.rows[0]!.id;
    const item = created.tasks.rows[0]!.id;
    const shareTask = save(created.tasks, grant(item, guest.user.id, "edit"));

    const blocked = await api<{ error: string }>(tasks, shareTask, undefined, 409);

    assert.match(blocked.error, /Share.*projects.*first/);
    assert.deepEqual((await api(read, undefined, guest.token)).rows, []);
    assert.equal(events.mock.callCount(), 2);
    const shared = await api<Plan>(batch, {
        tasks: shareTask,
        projects: save(created.projects, grant(project, guest.user.id, "edit"), add("private")),
    });
    const hidden = shared.projects.rows[1]!.id;
    const visible = await api(read, undefined, guest.token);
    const targets = await api(projectList, undefined, guest.token);
    const replace = (id: string) => save(visible, { replace: item, fields: task(id) });
    const good = { projects: save(targets, change(project, "edited")), tasks: replace(project) };

    assert.deepEqual(visible.rows, [{ id: item, fields: { ...task(project), due: "Friday" } }]);
    const filtered = await api<{ error: string }>(read, replace(hidden), guest.token, 409);

    assert.deepEqual(filtered, await api(read, replace(randomUUID()), guest.token, 409));
    assert.doesNotMatch(filtered.error, /projects|tasks/);
    await api(edit, { ...good, tasks: replace(hidden) }, guest.token, 409);
    await api(edit, good, viewer.token, 404);
    await api(edit, good, limited.token, 404);
    await api(
        edit,
        { ...good, tasks: save(visible, grant(item, viewer.user.id, "read")) },
        guest.token,
        403,
    );
    await api(edit, { ...good, projects: save(targets, { remove: project }) }, guest.token, 403);
    await api(`reader/list/${first}`, good, guest.token, 403);
    const revoke = await api<{ error: string }>(
        projects,
        save(shared.projects, grant(project, guest.user.id, null)),
        undefined,
        409,
    );

    assert.match(revoke.error, /tasks.*Revoke.*first/);
    assert.equal(events.mock.callCount(), 4);
    assert.deepEqual(await api(projectList, undefined, guest.token), targets);
    const edited = await api<Plan>(editor, good, guest.token);

    assert.equal(edited.projects.rows[0]!.fields.name, "edited");
    assert.equal(edited.projects.rows.length, 1);
    assert.equal(edited.tasks.rows[0]!.grants, undefined);
    const latest = await api(tasks);

    await api(batch, {
        projects: save(await api(projects), grant(project, guest.user.id, null)),
        tasks: save(latest, grant(item, guest.user.id, null)),
    });
    assert.deepEqual((await api(read, undefined, guest.token)).rows, []);
    await api(edit, good, guest.token, 409);
    await s.reload(
        linked.replace('"projects", { ...policy,', '"projects", { ...policy, services:{},'),
    );
    await api(editor, undefined, undefined, 403);
    await api(editor, { tasks: replace(project) }, undefined, 403);

    // The editor has permission for tasks and projects, but not for their nested target.
    await s.reload(
        linked.replace(
            'const projects = web.records("projects", { ...policy, versions:[{version:1, fields:{name:"string"}}] });',
            `
        web.records("zones", {grants:true, versions:[{version:1,fields:{name:"string"}}]});
        const fields = {name:"string"};
        const projects = web.records("projects", {...policy, versions:[{version:1,fields},{
            version:2, fields:{...fields,zone:{ref:"zones",optional:true}},migrate:{},earlier:"project"
        }]});`,
        ),
    );
    await api(editor, undefined, undefined, 403);
});

test("app links, optional fields and old projections survive schema changes without dangling targets", async (t) => {
    const s = await setup(t, "linked-app");
    const { api, reload } = s;
    const library = "lists/library";
    const books = "lists/books";
    const batch = "lists/app";
    const legacy = linked.replace(
        'title:"string", library:{ref:"library", optional:true}',
        'title:"string"',
    );
    const newer = legacy.replace(
        'fields:{title:"string"}}]',
        'fields:{title:"string"}},{version:2,fields:{title:"string",library:{ref:"library",optional:true}},migrate:{},earlier:"project"}]',
    );

    await s.install("lists", legacy);
    await assert.rejects(
        reload(linked.replace('ref:"library"', 'ref:"projects"')),
        /module and scope/,
    );
    await assert.rejects(
        reload(linked.replace('ref:"library"', 'ref:"unknown"')),
        /module and scope/,
    );
    await assert.rejects(
        reload(linked.replace('"tasks", { ...policy,', '"tasks", { ...policy, grants:false,')),
        /protected collection/,
    );
    await assert.rejects(
        reload(linked.replace('["open", "done"]', '["open", "open"]')),
        /invalid field/,
    );
    await assert.rejects(
        reload(linked.replace('type:"string", optional:true', 'type:"string", optional:false')),
        /invalid field/,
    );
    await api(batch, {
        library: save(await api(library), add("North")),
        books: save(await api(books), { add: { title: "First" } }),
    });
    await reload(newer);
    const id = (await api(library)).rows[0]!.id;
    const page = await api(books);
    const book = page.rows[0]!.id;

    assert.deepEqual(page.rows[0]!.fields, { title: "First" });
    await api(batch, {
        books: save(page, { replace: book, fields: { title: "Linked", library: id } }),
    });
    await reload(legacy);
    assert.deepEqual((await api(books)).rows[0]!.fields, { title: "Linked" });
    await api(batch, {
        books: save(await api(books), { replace: book, fields: { title: "Old writer" } }),
    });
    await api(batch, { library: save(await api(library), { remove: id }) }, undefined, 409);
    await reload(newer);
    assert.deepEqual((await api(books)).rows[0]!.fields, { title: "Old writer", library: id });
    await api(batch, {
        library: save(await api(library), { remove: id }),
        books: save(await api(books), { replace: book, fields: { title: "Unlinked" } }),
    });
    assert.deepEqual((await api(library)).rows, []);
});

test("a tool batch needs both edit policies and the whole live audience", async (t) => {
    const s = await setup(t, "linked-tool");
    const { first, api, guest, tool } = s;
    const code =
        `import { defineExtension, defineTool } from "@earendil-works/pi-durable";
        import { obj, str } from "@earendil-works/pi-schema";
        export const pocketApi = 2;
        ` +
        linked.replace("const policy = {", 'const policy = { tools:{sample_list:"edit"},').replace(
            /\n};$/,
            `
        const edit = defineTool({
            name:"sample_list", description:"Edit the plan", parameters:obj({action:str()}),
            async execute({action}, api) {
                const a = await projects.read(api);
                const b = await tasks.read(api);
                if (!a.rows.length || !b.rows.length) {
                    return {output:[{type:"text",text:"not shared"}]};
                }
                const pages = await web.saveRecords(api, {
                    tasks:{revision:b.revision, changes:[{replace:b.rows[0].id, fields:{...b.rows[0].fields,title:action}}]},
                    projects:{revision:a.revision, changes:[{replace:a.rows[0].id, fields:{name:action}}]},
                });
                return {output:[{type:"text",text:pages.tasks.rows[0].fields.title}]};
            },
        });
        return defineExtension({name:"linked-tool",tools:[edit]});
    };`,
        );
    const batch = `lists/batch/${first}`;
    const projects = `lists/manage-projects/${first}`;
    const tasks = `lists/manage-tasks/${first}`;

    await s.install("lists", code);
    const initial = await api<Plan>(batch, plan(await api(projects), await api(tasks)));

    await api(batch, {
        projects: save(
            initial.projects,
            grant(initial.projects.rows[0]!.id, guest.user.id, "edit"),
        ),
        tasks: save(initial.tasks, grant(initial.tasks.rows[0]!.id, guest.user.id, "edit")),
    });
    assert.equal(await tool("updated"), "updated");
    assert.equal((await api(projects)).rows[0]!.fields.name, "updated");
    await s.reload(
        code.replace(
            '"projects", { ...policy,',
            '"projects", { ...policy, tools:{sample_list:"read"},',
        ),
    );
    assert.match(await tool("blocked"), /cannot use these records/);
    assert.equal((await api(tasks)).rows[0]!.fields.title, "updated");
    await s.reload(code);
    s.app.config.addUser("Viewer", "viewer");
    assert.equal(await tool("blocked"), "not shared");
    assert.equal((await api(projects)).rows[0]!.fields.name, "updated");
});

test("a four-collection cycle resolves batch aliases and cannot be broken by a single deletion", async (t) => {
    const s = await setup(t, "linked-cycle");
    const { api } = s;
    const code = `export default (_, web) => {
        for (const [name, target] of [["a","b"],["b","c"],["c","d"],["d","a"]]) {
            const list = web.records(name,{scope:"app",versions:[{version:1,fields:{to:{ref:target}}}]});
            web.route("GET", name, list.read);
            web.route("POST", name, r => list.save(r, r.body.revision, r.body.changes));
        }
        web.route("POST", "batch", r => web.saveRecords(r,r.body));
    };`;

    await s.install("lists", code);
    const create = async (as: string, to: string) =>
        save(await api(`lists/${as}`), { add: { to }, as });
    const result = await api<Record<"a" | "b" | "c" | "d", RecordSnapshot>>("lists/batch", {
        a: await create("a", "@b"),
        b: await create("b", "@c"),
        c: await create("c", "@d"),
        d: await create("d", "@a"),
    });

    assert.equal(result.d.rows[0]!.fields.to, result.a.rows[0]!.id);
    assert.equal(result.a.rows[0]!.fields.to, result.b.rows[0]!.id);
    await api("lists/b", save(result.b, { remove: result.b.rows[0]!.id }), undefined, 409);
    assert.deepEqual(await api("lists/b"), result.b);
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

    for (const name of ["table", "chart"]) {
        const client = `fruit-${name}.js`;

        writeFileSync(
            join(app.dataDir, "extensions", client),
            readFileSync(new URL(`../docs/extensions/npm/${name}/${client}`, import.meta.url)),
        );
    }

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
