// A workspace pane is a reader, not another tab in the session.
import {
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";

after(cleanUp);

test("workspace readers: limited to this person's connection, current visit, listed sessions and public prose", async (t) => {
    const app = await openApp(scriptedModel());
    const person = owner(app);
    const a = await newSession(app);
    const b = await newSession(app);
    const c = await newSession(app);
    const other = app.config.addUser("Sam", "guest").user;
    const scoped = app.config.addUser("Lee", "viewer", [String(a)]).user;
    const tab = fakeTab(a, person);
    const guest = fakeTab(a, other);
    const invite = fakeTab(a, scoped);
    const { connection } = tab.client;
    const room = await app.room(b);
    const set = (seq: number, ids: ConversationId[], visit = 0) =>
        app.paneWatch.set(person, connection, visit, seq, ids);
    const events = (n: number) =>
        tab.events.filter(({ event, data }) => event === "pane" && data.seq === n);

    t.after(async () => {
        for (const each of [tab, guest, invite]) {
            app.detach(each.client);
        }

        await app.close();
    });
    await say(app, b, "read only here");
    await app.attach(tab.client);
    await app.attach(guest.client);
    await app.attach(invite.client);
    assert.equal(room.panes.size, 0);
    app.paneWatch.set(other, connection, 0, 99, [b]);
    app.paneWatch.set(scoped, invite.client.connection, 0, 1, [b]);
    assert.equal(invite.last("pane")?.missing, true);
    assert.equal(tab.last("pane"), undefined);
    assert.equal(room.panes.size, 0);

    const review = app.approvals.request(
        {
            id: "pane-review",
            conversationId: b,
            taskId: 1 as never,
            tool: "team",
            ownerOnly: true,
            subject: "only for the active review",
            reason: "Allow once",
            createdAt: Date.now(),
        },
        context,
    );

    set(1, [a, b, b, 999999 as unknown as ConversationId]);
    await until(
        () => events(1).some(({ data }) => data.view != null),
        "initial independent conversation",
    );
    assert.deepEqual(
        events(1)
            .filter(({ data }) => data.missing)
            .map(({ data }) => data.id),
        [a, 999999],
    );
    assert.equal(room.panes.size, 1);
    assert.equal(room.clients.size, 0);
    assert.equal(
        room.has(person.id),
        false,
        "reader is not here and cannot suppress notifications",
    );
    assert.deepEqual(room.presence().people, []);
    const first = events(1).find(({ data }) => data.view != null)!.data.view as Record<
        string,
        unknown
    >;

    assert.deepEqual(Object.keys(first).sort(), [
        "conversation",
        "entries",
        "full",
        "live",
        "order",
    ]);
    assert.match(JSON.stringify(first.entries), /echo: \[from: Owner\] read only here/);
    assert.doesNotMatch(JSON.stringify(first), /only for the active review/);
    assert.equal(app.paneWatch.earlier(other, connection, 1, b, 2), undefined);
    const order = first.order as number[];

    assert.equal(app.paneWatch.earlier(person, connection, 1, b, order.at(-1)!)?.[0]?.id, order[0]);
    assert.equal(app.paneWatch.earlier(person, connection, 0, b, 2), undefined);
    assert.equal(app.paneWatch.earlier(person, connection, 1, c, 2), undefined);
    assert.ok(await app.answerApproval("pane-review", false, person));
    await review;

    await say(app, b, "this changes live");
    await until(
        () => JSON.stringify(events(1)).includes("echo: [from: Owner] this changes live"),
        "live update",
    );
    assert.equal(tab.client.conversationId, a);
    assert.equal(
        tab.events.some(
            (entry) =>
                entry.event === "view" && JSON.stringify(entry.data).includes("this changes live"),
        ),
        false,
    );
    set(3, []);
    set(2, [b]);
    assert.equal(room.panes.size, 0, "a delayed list cannot bring the reader back");
    set(4, [b]);
    set(5, []);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(events(4).length, 0, "an open that finished after unmount is retired");

    set(6, [b]);
    await until(() => room.panes.size === 1, "the pane reopened");
    assert.ok(app.switchTo(person, connection, c, undefined, 1));
    assert.equal(room.panes.size, 0);
    set(7, [b]);
    assert.equal(events(7).length, 0, "a request from the previous route is stale");
    set(8, [b], 1);
    await until(() => room.panes.size === 1, "new route's pane");
    app.detach(tab.client);
    assert.equal(room.panes.size, 0);

    app.paneWatch.set(other, guest.client.connection, 0, 1, [b]);
    await until(() => room.panes.size === 1, "Sam's pane");
    await app.setAccess(person, other.id, { role: "viewer" });
    assert.equal(room.panes.size, 0);
    assert.equal(guest.last("pane")?.missing, true);
    app.paneWatch.set(other, guest.client.connection, 0, 2, [b]);
    await until(() => room.panes.size === 1, "a viewer with access can read");
    await app.setAccess(person, other.id, { sessions: [String(a)] });
    assert.equal(room.panes.size, 0);
    assert.equal(guest.last("pane")?.missing, true);
    assert.equal(app.paneWatch.earlier(other, guest.client.connection, 2, b, 2), undefined);
});
