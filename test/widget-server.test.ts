// Widgets outside sessions, on the server: one connection for all of a tab's widgets, and each device's own layout.
import {
    type App,
    cleanUp,
    fakeTab,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

let app: App;

before(async () => {
    app = await openApp(scriptedModel());
});

after(async () => {
    await app.close();
    cleanUp();
});

type Heard = { thing: string; event: string; data: Record<string, unknown> };

const make = async (name: string, more = {}) =>
    (await app.things.create(owner(app), { name, html: "<p>hi", ...more })).thing.id;
const heard = (tab: ReturnType<typeof fakeTab>, thing: string, event?: string) =>
    tab.events
        .filter((each) => each.event === "widget")
        .map((each) => each.data as unknown as Heard)
        .filter((each) => each.thing === thing && (event === undefined || each.event === event));

test("a tab hears of all its widgets on its own connection, and of none it may not see", async () => {
    const me = owner(app);
    const guest = app.config.addUser("Jamie", "guest").user;
    const mine = fakeTab(undefined, me);
    const theirs = fakeTab(undefined, guest);
    const [open, secret, other] = [
        await make("Open", { scope: "shared" }),
        await make("Secret"),
        await make("Other"),
    ];

    await app.attach(mine.client);
    await app.attach(theirs.client);
    app.setWidgets(me, mine.client.connection, [open, secret], 1);
    app.setWidgets(guest, theirs.client.connection, [open, secret], 1);
    // Another person's connection is not theirs to set.
    app.setWidgets(guest, mine.client.connection, [], 9);
    await until(() => heard(mine, secret, "ready").length === 1, "the state of each widget");
    await until(() => heard(theirs, open, "ready").length === 1, "the state of the shared one");

    assert.deepEqual(
        heard(theirs, secret).map((each) => [each.event, each.data]),
        [["closed", { reason: "forbidden" }]],
    );
    assert.equal(app.things.hub.people(open).length, 2);
    assert.equal(app.things.hub.people(secret).length, 1);

    await app.things.changeState(me, open, { ops: [["s", ["count"], 1]] });
    await app.things.changeState(me, secret, { ops: [["s", ["code"], "x"]] });
    assert.deepEqual(heard(theirs, open, "state").at(-1)?.data.value, { count: 1 });
    assert.ok(!JSON.stringify(theirs.events).includes('"code"'));

    // The list is whole: one left out ends, one that stays goes on, and a late list changes nothing.
    app.setWidgets(me, mine.client.connection, [open, other], 3);
    app.setWidgets(me, mine.client.connection, [secret], 2);
    await until(() => heard(mine, other, "ready").length === 1, "the added widget");
    assert.equal(app.things.hub.people(secret).length, 0);
    assert.equal(heard(mine, open, "ready").length, 1);

    // One that missed something starts again from its state.
    app.setWidgets(me, mine.client.connection, [open, other], 4, [open]);
    await until(() => heard(mine, open, "ready").length === 2, "the state again");
    assert.equal(heard(mine, other, "ready").length, 1);

    // Access that ends, and a widget that is deleted, end there at once.
    await app.things.update(me, open, { scope: "private" });
    assert.equal(heard(theirs, open).at(-1)?.event, "closed");
    await app.things.remove(me, other);
    assert.equal(heard(mine, other).at(-1)?.event, "deleted");

    app.detach(mine.client);
    app.detach(theirs.client);
    assert.equal(app.things.hub.size(), 0);
});

test("a widget of a session goes when the session is no longer shared", async () => {
    const me = owner(app);
    const session = await newSession(app);
    const guest = app.config.addUser("Robin", "guest").user;
    const id = await make("Board", { scope: "session", conversationId: Number(session) });
    const tab = fakeTab(undefined, guest);

    await app.attach(tab.client);
    app.setWidgets(guest, tab.client.connection, [id], 1);
    await until(() => heard(tab, id, "ready").length === 1, "the widget");
    await app.setAccess(me, guest.id, { sessions: [] });
    await until(() => heard(tab, id).at(-1)?.event === "closed", "the widget to go");
    app.detach(tab.client);
});

test("each person and device keeps its own layout, without the widgets they may not see", async () => {
    const me = owner(app);
    const guest = app.config.addUser("Sam", "guest").user;
    const shared = await make("Shared", { scope: "shared" });
    const secret = await make("Private");
    const [laptop, phone] = [crypto.randomUUID(), crypto.randomUUID()];
    const layout = {
        v: 1,
        later: { kept: true },
        widgets: [
            { id: shared, version: null, place: "right", folded: false },
            { id: secret, version: null, place: "float", float: { x: "right", dx: 24 } },
        ],
        docks: { right: { size: 400, active: shared } },
    };
    const save = (user = me, device = laptop, form = "wide") =>
        app.widgetLayouts.save(user, device, { name: "Mac", app: "web", form, layout });

    assert.equal(await app.widgetLayouts.any(guest), false);
    await save();
    await save(me, phone, "phone");
    await save(guest);

    const list = await app.widgetLayouts.list(me);

    assert.deepEqual(new Set(list.map((each) => each.device)), new Set([laptop, phone]));
    assert.deepEqual(list.find((each) => each.device === laptop)?.layout, layout);
    assert.deepEqual(
        (await app.widgetLayouts.list(guest)).map((each) =>
            (each.layout as unknown as typeof layout).widgets.map(({ id }) => id),
        ),
        [[shared]],
    );

    await assert.rejects(
        app.widgetLayouts.save(me, "laptop", { app: "web", form: "wide", layout }),
    );
    await assert.rejects(
        app.widgetLayouts.save(me, laptop, {
            app: "web",
            form: "wide",
            layout: { v: 1, widgets: [{ id: "no" }] },
        }),
    );
    await assert.rejects(
        app.widgetLayouts.save(me, laptop, {
            app: "web",
            form: "wide",
            layout: { ...layout, big: "x".repeat(40_000) },
        }),
    );

    for (let i = 0; i < 25; i++) {
        await save(me, crypto.randomUUID());
    }

    assert.equal((await app.widgetLayouts.list(me)).length, 20);
    await app.widgetLayouts.forget(me.id);
    assert.equal(await app.widgetLayouts.any(me), false);
    assert.equal(await app.widgetLayouts.any(guest), true);
});
