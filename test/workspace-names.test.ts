// Workspaces are each person's own: read, changed, and sent only to them, and two devices at once lose none.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    openApp,
    owner,
    root,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WorkspaceNamesDoc } from "../src/server/docs.ts";

let app: App;

before(async () => {
    app = await openApp(scriptedModel());
});

after(async () => {
    await app.close();
    cleanUp();
});

const id = (name: string) => `ws:${name.padEnd(8, "-")}`;
const named = async (user = owner(app)) =>
    Object.fromEntries(
        (await app.workspaceNames.list(user)).items.map((item) => [item.name, item.folders]),
    );

test("each person reads, changes, and hears only their own workspaces, on all their devices", async () => {
    const me = owner(app);
    const guest = app.config.addUser("Guest", "guest").user;
    const tabs = { phone: fakeTab(undefined, me), desktop: fakeTab(undefined, me) };
    const theirs = fakeTab(undefined, guest);

    for (const tab of [tabs.phone, tabs.desktop, theirs]) {
        await app.attach(tab.client);
    }

    try {
        await app.workspaceNames.save(me, {
            create: true,
            id: id("mine"),
            name: " Mine ",
            add: ["/mine/"],
        });
        const mine = {
            items: [{ id: id("mine"), name: "Mine", folders: ["/mine"] }],
            order: [],
        };

        assert.deepEqual(await app.workspaceNames.list(me), mine);
        assert.deepEqual(tabs.phone.last("workspaces"), mine);
        assert.deepEqual(tabs.desktop.last("workspaces"), mine);
        assert.deepEqual(await app.workspaceNames.list(guest), { items: [], order: [] });
        assert.ok(!JSON.stringify(theirs.events).includes("Mine"), "no name reaches a guest");
    } finally {
        for (const tab of [tabs.phone, tabs.desktop, theirs]) {
            app.detach(tab.client);
        }
    }
});

test("changes at the same time keep one another", async () => {
    const me = owner(app);
    const names = Array.from({ length: 8 }, (_, i) => `at-once-${i}`);

    await Promise.all(
        names.map((name) =>
            app.workspaceNames.save(me, { create: true, id: id(name), name, add: [`/${name}`] }),
        ),
    );
    // One device renames, another adds a folder, a third takes one out.
    await Promise.all([
        app.workspaceNames.save(me, { id: id("at-once-0"), name: "Renamed" }),
        app.workspaceNames.save(me, { id: id("at-once-0"), add: ["/more"] }),
        app.workspaceNames.save(me, { id: id("at-once-0"), remove: ["/at-once-0"] }),
    ]);
    const now = await named();

    assert.deepEqual(now.Renamed, ["/more"]);
    assert.ok(names.slice(1).every((name) => now[name]?.[0] === `/${name}`));
    // The same request twice, as after a lost answer: one workspace.
    const twice = { create: true, id: id("twice"), name: "Twice", add: ["/twice"] };

    await app.workspaceNames.save(me, twice);
    await app.workspaceNames.save(me, twice);
    assert.equal(
        (await app.workspaceNames.list(me)).items.filter((item) => item.name === "Twice").length,
        1,
    );
});

test("a folder is in one workspace, and only Delete takes a workspace away", async () => {
    const me = owner(app);

    await app.workspaceNames.save(me, {
        create: true,
        id: id("shop"),
        name: "Shop",
        add: ["/shop", "/api"],
    });
    await app.workspaceNames.save(me, {
        create: true,
        id: id("other"),
        name: "Other",
        add: ["/api", "/shop"],
    });
    assert.deepEqual((await named()).Shop, []);
    assert.deepEqual((await named()).Other, ["/api", "/shop"]);

    await app.workspaceNames.save(me, {
        id: id("shop"),
        order: ["dir:/x", id("other"), id("shop")],
        orderWas: [],
    });
    await app.workspaceNames.remove(me, id("other"));
    assert.equal((await named()).Other, undefined);
    assert.deepEqual((await app.workspaceNames.list(me)).order, ["dir:/x", id("shop")]);

    // A folder's own place in the order stays when it gets a name.
    await app.workspaceNames.save(me, {
        create: true,
        id: id("x"),
        name: "X",
        add: ["/x"],
        replaces: "dir:/x",
    });
    assert.deepEqual((await app.workspaceNames.list(me)).order, [id("x"), id("shop")]);
    // A change to one deleted elsewhere meanwhile says so: it does not come back, with a name and folders either.
    await assert.rejects(
        app.workspaceNames.save(me, { id: id("other"), name: "Other", add: ["/y"] }),
        { status: 409 },
    );
    assert.equal((await named()).Other, undefined);
    // A folder that another device named meanwhile is not taken from that name.
    await assert.rejects(
        app.workspaceNames.save(me, {
            create: true,
            id: id("late"),
            name: "Late",
            add: ["/x"],
            replaces: "dir:/x",
        }),
        { status: 409, message: "This folder was put in X on another device." },
    );
    // An order made from one that changed since is refused, and nothing else of that save is kept.
    await assert.rejects(
        app.workspaceNames.save(me, {
            id: id("x"),
            name: "Moved",
            order: [id("shop"), id("x")],
            orderWas: [id("shop")],
        }),
        { status: 409 },
    );
    assert.deepEqual((await named()).X, ["/x"]);
    assert.deepEqual((await app.workspaceNames.list(me)).order, [id("x"), id("shop")]);
});

test("Undo puts back what is still free, in its place, an empty workspace too", async () => {
    const user = app.config.addUser("Undo", "guest").user;
    const names = app.workspaceNames;
    const make = (name: string, add: string[]) =>
        names.save(user, { create: true, id: id(name), name, add });

    await make("a", ["/a", "/a2"]);
    await make("b", ["/b"]);
    await make("empty", ["/e"]);
    await make("c", ["/c", "/e"]);
    const order = [id("a"), id("b"), id("empty"), id("c")];

    await names.save(user, { id: id("a"), order, orderWas: [] });
    const { deleted, workspaces } = await names.remove(user, id("a"));

    assert.deepEqual(deleted, { id: id("a"), name: "a", folders: ["/a", "/a2"], order });
    assert.ok(!workspaces.items.some((item) => item.name === "a"));
    // Meanwhile another device puts one folder in another workspace, and changes the order.
    await names.save(user, {
        id: id("b"),
        add: ["/a2"],
        order: [id("c"), id("b"), id("empty")],
        orderWas: order.slice(1),
    });
    await names.restore(user, deleted!);
    await names.restore(user, deleted!);
    assert.deepEqual(await named(user), {
        a: ["/a"],
        b: ["/b", "/a2"],
        empty: [],
        c: ["/c", "/e"],
    });
    assert.deepEqual((await names.list(user)).order, [id("a"), id("c"), id("b"), id("empty")]);

    const empty = (await names.remove(user, id("empty"))).deleted!;

    await names.restore(user, empty);
    assert.deepEqual((await named(user)).empty, []);
    assert.equal((await names.list(user)).order.at(-1), id("empty"));
    // One that another device deleted first gives nothing to undo.
    await names.remove(user, id("empty"));
    assert.equal((await names.remove(user, id("empty"))).deleted, null);
});

test("a person's workspaces have a size limit, an order has only ids, and a removed person leaves none", async () => {
    const { user } = app.config.addUser("Full", "guest");
    const names = app.workspaceNames;
    const long = (from: number) =>
        Array.from({ length: 30 }, (_, i) => `/${String(from + i).padEnd(4000, "x")}`);

    await names.save(user, { create: true, id: id("one"), name: "One", add: long(100) });
    await names.save(user, { create: true, id: id("two"), name: "Two", add: long(200) });
    await assert.rejects(names.save(user, { id: id("two"), add: long(300) }), { status: 409 });
    assert.equal((await named(user)).Two?.length, 30, "nothing of it is kept");
    await names.save(user, { id: id("two"), remove: long(200).slice(1) });
    assert.equal((await named(user)).Two?.length, 1);

    for (const wrong of [["two"], ["ws:short"], ["dir:relative"], ["dir:/a\nb"], [1], "none"]) {
        await assert.rejects(names.save(user, { id: id("two"), order: wrong, orderWas: [] }), {
            status: 400,
        });
    }

    await names.save(user, {
        id: id("two"),
        order: [id("two"), id("nobody-has"), "dir:/a/", id("two")],
        orderWas: [],
    });
    assert.deepEqual((await names.list(user)).order, [id("two"), "dir:/a"]);

    await app.removeUser(owner(app), user.id);
    const doc = await app.harness.snapshot(WorkspaceNamesDoc, context);

    assert.equal(doc?.users[user.id], undefined);
    assert.ok(doc?.users[owner(app).id], "others keep theirs");
});

test("a Windows drive keeps its root", async () => {
    const { user } = app.config.addUser("Windows", "guest");
    const add = ["C:\\", "D:/", "C:\\dev\\"];

    await app.workspaceNames.save(user, { create: true, id: id("disk"), name: "Disk", add });
    assert.deepEqual(await named(user), { Disk: ["C:\\", "D:/", "C:\\dev"] });
    // Edit and Undo send the folders back as they came.
    await app.workspaceNames.save(user, { id: id("disk"), remove: ["C:\\"] });
    await app.workspaceNames.save(user, { id: id("disk"), add: ["C:\\"] });
    const { deleted } = await app.workspaceNames.remove(user, id("disk"));

    await app.workspaceNames.restore(user, deleted!);
    assert.deepEqual(await named(user), { Disk: ["D:/", "C:\\dev", "C:\\"] });
});

test("workspaces stay after a restart", async () => {
    const data = join(root, "restart");
    const first = await openApp(scriptedModel(), data);

    await first.workspaceNames.save(owner(first), {
        create: true,
        id: id("kept"),
        name: "Kept",
        add: ["/kept"],
    });
    await first.close();
    const second = await openApp(scriptedModel(), data);

    assert.deepEqual((await second.workspaceNames.list(owner(second))).items, [
        { id: id("kept"), name: "Kept", folders: ["/kept"] },
    ]);
    await second.close();
});

test("someone invited to one session has none, a viewer has their own, and only whole paths count", async () => {
    const viewer = app.config.addUser("Viewer", "viewer").user;
    const scoped = app.config.addUser("Scoped", "guest", ["1"]).user;
    const made = { create: true, id: id("made"), name: "Made", add: ["ssh://host/made"] };
    const tab = fakeTab(undefined, scoped);

    await app.attach(tab.client);

    try {
        await app.workspaceNames.save(viewer, made);
        assert.deepEqual(await named(viewer), { Made: ["ssh://host/made"] });
        await assert.rejects(app.workspaceNames.save(scoped, made), { status: 403 });
        await assert.rejects(app.workspaceNames.remove(scoped, made.id), { status: 403 });
        await assert.rejects(
            app.workspaceNames.restore(scoped, { ...made, folders: [], order: [] }),
            { status: 403 },
        );
        assert.deepEqual(await app.workspaceNames.list(scoped), { items: [], order: [] });
        assert.equal(tab.last("workspaces"), undefined);
    } finally {
        app.detach(tab.client);
    }

    for (const wrong of [
        { ...made, add: ["relative"] },
        { ...made, add: ["/a\nb"] },
        { ...made, name: "  " },
        { ...made, name: "x".repeat(61) },
        { ...made, id: "made" },
    ]) {
        await assert.rejects(app.workspaceNames.save(viewer, wrong), { status: 400 });
    }
});
