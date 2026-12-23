// Workspaces are each person's own: read, changed, and sent only to them, and two devices at once lose none.
import { type App, cleanUp, fakeTab, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";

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
        await app.workspaceNames.save(me, { id: id("mine"), name: " Mine ", add: ["/mine/"] });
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
        names.map((name) => app.workspaceNames.save(me, { id: id(name), name, add: [`/${name}`] })),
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
    const twice = { id: id("twice"), name: "Twice", add: ["/twice"] };

    await app.workspaceNames.save(me, twice);
    await app.workspaceNames.save(me, twice);
    assert.equal(
        (await app.workspaceNames.list(me)).items.filter((item) => item.name === "Twice").length,
        1,
    );
});

test("a folder is in one workspace, and only Delete takes a workspace away", async () => {
    const me = owner(app);

    await app.workspaceNames.save(me, { id: id("shop"), name: "Shop", add: ["/shop", "/api"] });
    await app.workspaceNames.save(me, { id: id("other"), name: "Other", add: ["/api", "/shop"] });
    assert.deepEqual((await named()).Shop, []);
    assert.deepEqual((await named()).Other, ["/api", "/shop"]);

    await app.workspaceNames.reorder(me, ["dir:/x", id("other"), id("shop")]);
    await app.workspaceNames.remove(me, id("other"));
    assert.equal((await named()).Other, undefined);
    assert.deepEqual((await app.workspaceNames.list(me)).order, ["dir:/x", id("shop")]);

    // A folder's own place in the order stays when it gets a name.
    await app.workspaceNames.save(me, {
        id: id("x"),
        name: "X",
        add: ["/x"],
        replaces: "dir:/x",
    });
    assert.deepEqual((await app.workspaceNames.list(me)).order, [id("x"), id("shop")]);
    // A change to one deleted elsewhere meanwhile says so, and does not make a nameless one.
    await assert.rejects(app.workspaceNames.save(me, { id: id("other"), add: ["/y"] }), {
        status: 409,
    });
});

test("workspaces stay after a restart", async () => {
    const data = join(root, "restart");
    const first = await openApp(scriptedModel(), data);

    await first.workspaceNames.save(owner(first), { id: id("kept"), name: "Kept", add: ["/kept"] });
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
    const made = { id: id("made"), name: "Made", add: ["ssh://host/made"] };
    const tab = fakeTab(undefined, scoped);

    await app.attach(tab.client);

    try {
        await app.workspaceNames.save(viewer, made);
        assert.deepEqual(await named(viewer), { Made: ["ssh://host/made"] });
        await assert.rejects(app.workspaceNames.save(scoped, made), { status: 403 });
        await assert.rejects(app.workspaceNames.remove(scoped, made.id), { status: 403 });
        await assert.rejects(app.workspaceNames.reorder(scoped, []), { status: 403 });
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
