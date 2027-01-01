// The Knots layer (depth, `universalKnots`): its acceptance tests. Roles over the native tree with `participate`
// overlays that never outlive their `read` edge, the downward cap, the agent's lowest-role cap, a module's knot type
// that goes off and comes back, the widget adapter, and a `SharingDoc` that beta 3 still reads.
import {
    cleanUp,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    type App,
    until,
    work,
} from "./helpers.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RecordSharing } from "../src/server/record-roles.ts";
import { nativeTree, SessionSharing, SharingDoc, treeKey } from "../src/server/sharing-docs.ts";
import type { KnotTypeHandle, KnotTypeSpec } from "../src/server/api/knots.ts";

process.env.PI_POCKET_DEPTH_UNIVERSAL_KNOTS = "1";

const dataDir = join(root, "data-knots");
let app: App;
let server: Server;
let port = 0;

before(async () => {
    // "knot-get ID": Pi reads the knot with its tool, and then says what the tool answered.
    app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            if (role === "toolResult") {
                return fauxAssistantMessage([fauxText(`ok: ${text}`)]);
            }

            const [verb, id] = text.replace(/^\[from: [^\]]+\] /, "").split(" ");

            return verb === "knot-get"
                ? fauxAssistantMessage([fauxToolCall("knot_get", { id: id ?? "" })], {
                      stopReason: "toolUse",
                  })
                : fauxAssistantMessage("ok");
        }),
        dataDir,
    );

    const { createHandler } = await import("../src/server/http.ts");

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

async function call(token: string, method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();

    return { status: response.status, json: text === "" ? undefined : JSON.parse(text), text };
}

/** One sharing change, by the knots path or by the app's own sheet (which knows nothing of overlays). */
async function share(token: string, change: unknown, legacy = false) {
    const path = legacy ? "/api/extension-records/spaces" : "/api/knots/sharing";
    const view = await call(token, "GET", path);

    assert.equal(view.status, 200, view.text);

    const changed = await call(token, "POST", path, { revision: view.json.revision, change });

    assert.equal(changed.status, 200, changed.text);

    return changed.json;
}

const docType = (calls: string[]): KnotTypeSpec => ({
    name: "document",
    schemaVersion: 1,
    title: "Document",
    description: "A text document.",
    category: "content",
    interfaces: ["cap:text-document"],
    capabilities: {
        read: { label: "Read", atLeast: "viewer" },
        comment: { label: "Comment", atLeast: "participant", implies: ["read"] },
        edit: { label: "Edit", atLeast: "editor", implies: ["comment"] },
        vote: { label: "Vote", atLeast: "viewer", for: "people" },
    },
    actions: {
        // Replay-safe: another module's GET route runs it (e).
        read: { capability: "read", replay: "safe", handler: () => ({ did: "read" }) },
        comment: { capability: "comment", handler: () => ({ did: "comment" }) },
        edit: { capability: "edit", handler: () => ({ did: "edit" }) },
        vote: { capability: "vote", handler: () => ({ did: "vote" }) },
    },
    storage: { mode: "envelope" },
    lifecycle: {
        onDelete: async ({ knotId }) => {
            calls.push(knotId);
        },
    },
});

/** Loads a version of a module, as the loader does: register, then put it live. */
function load(file: string, register: (web: ReturnType<App["webs"]["stage"]>["web"]) => void) {
    const { part, web } = app.webs.stage(file, work, file);

    register(web);
    app.webs.commit(part);
}

test("participate overlays, the downward cap, the agent cap, a type that goes off, and a beta 3 SharingDoc", async () => {
    const me = app.config.ownerToken;
    const alice = app.config.addUser("Alice", "guest");
    const bob = app.config.addUser("Bob", "guest");
    const carol = app.config.addUser("Carol", "guest");
    const deleted: string[] = [];

    load("acme-docs.ts", (web) => web.defineKnotType!(docType(deleted)));
    load("acme-reader.ts", (web) =>
        web.route(
            "GET",
            "/read/:id",
            (request) => web.knots!.invoke(request, request.params.id!, "read"),
            {
                access: "view",
            },
        ),
    );

    const placeId = (view: { places: { id: string; name: string }[] }, name: string) =>
        view.places.find((place) => place.name === name)!.id;
    const groupId = (view: { groups: { id: string; name: string }[] }, name: string) =>
        view.groups.find((group) => group.name === name)!.id;

    let view = await share(me, { create: "workspace", name: "Engineering" });
    const engineering = placeId(view, "Engineering");

    view = await share(me, { create: "project", name: "Mobile", parent: engineering });
    const mobile = placeId(view, "Mobile");

    view = await share(me, { create: "workspace", name: "Design" });
    const design = placeId(view, "Design");

    view = await share(me, { create: "group", name: "Reviewers" });
    const reviewers = groupId(view, "Reviewers");

    await share(me, { member: reviewers, user: bob.user.id, include: true });
    // A place grant in one step: the route reads the revision itself.
    const granted = await call(me, "POST", `/api/knots/places/${engineering}/grants`, {
        user: alice.user.id,
        access: "participate",
    });

    assert.equal(granted.status, 200, granted.text);
    await share(me, { grant: mobile, user: alice.user.id, access: "edit" });
    view = await share(me, { grant: design, group: reviewers, access: "participate" });
    assert.deepEqual(
        view.participants.map((each: { placeId: string }) => each.placeId).sort(),
        [engineering, design].sort(),
    );

    const make = async (name: string, place: string) => {
        const made = await call(me, "POST", "/api/knots", {
            type: "acme-docs.document",
            name,
            placeId: place,
        });

        assert.equal(made.status, 201, made.text);

        return made.json.id as string;
    };

    const doc1 = await make("Spec", engineering);
    const doc2 = await make("Mobile notes", mobile);
    const doc3 = await make("Mockups", design);

    const role = async (token: string, id: string, through?: string) => {
        const got = await call(
            token,
            "GET",
            `/api/knots/${id}${through ? `?throughPlaceId=${through}` : ""}`,
        );

        return got.status === 200 ? got.json.access.role : got.status;
    };

    const act = async (token: string, id: string, action: string, throughPlaceId?: string) =>
        (await call(token, "POST", `/api/knots/${id}/actions/${action}`, { throughPlaceId }))
            .status;

    // (a) Alice participates in Engineering, also through Mobile, where she edits: the cap keeps her a participant.
    assert.equal(await role(alice.token, doc1), "participant");
    assert.equal(await act(alice.token, doc1, "comment"), 200);
    assert.equal(await act(alice.token, doc1, "edit"), 403);
    assert.equal(await role(alice.token, doc1, mobile), "participant");
    assert.equal(await act(alice.token, doc1, "edit", mobile), 403);
    // (b) She edits in Mobile.
    assert.equal(await role(alice.token, doc2), "editor");
    assert.equal(await act(alice.token, doc2, "edit"), 200);
    // (c) Someone not invited learns nothing: 404, never 403.
    assert.equal(await role(carol.token, doc1), 404);
    assert.equal(await role(carol.token, doc2), 404);
    assert.equal(await act(carol.token, doc1, "read"), 404);
    // A group's overlay.
    assert.equal(await role(bob.token, doc3), "participant");
    assert.equal(await act(bob.token, doc3, "comment"), 200);

    // (d) An agent in a session that the owner and Alice see acts as the lower of them, and never with a people-only
    // capability.
    const { service } = app.depth.knots!;
    const owner = app.config.users.find((user) => user.role === "owner")!;
    const seen = await newSession(app);

    await share(me, { session: Number(seen), place: "private" });
    await share(me, { session: Number(seen), user: alice.user.id, allow: true });

    const agent = {
        kind: "agent" as const,
        requester: owner,
        viewers: [app.config.userById(alice.user.id)!],
        conversationId: Number(seen),
        request: { conversationId: seen, taskId: 1, callId: "c" } as never,
    };

    await assert.rejects(service.invoke(agent, doc1, "edit", undefined), { status: 403 });
    assert.deepEqual(await service.invoke(agent, doc1, "comment", undefined), { did: "comment" });
    await assert.rejects(service.invoke({ ...agent, viewers: [] }, doc1, "vote", undefined), {
        status: 403,
    });
    assert.equal(
        (await service.query(agent, { type: "acme-docs.document" })).items.some(
            (each) => each.id === doc3,
        ),
        false,
        "Alice cannot read Mockups, so the agent cannot show it",
    );

    // (e) Another module's route reads a knot for the person who asks, never for someone without a role.
    const read = await call(alice.token, "GET", `/api/x/acme-reader/read/${doc2}`);

    assert.equal(read.status, 200, read.text);
    assert.deepEqual(read.json, { did: "read" });
    assert.equal((await call(carol.token, "GET", `/api/x/acme-reader/read/${doc2}`)).status, 404);

    // (f) The type's module goes off: its knots stay, unavailable; actions answer 503; the host still archives.
    load("acme-docs.ts", () => {});
    assert.equal((await call(me, "GET", `/api/knots/${doc1}`)).json.available, false);
    assert.equal(await act(me, doc1, "read"), 503);
    assert.equal(
        (await call(me, "GET", "/api/knots/types")).json.items.find(
            (each: { id: string }) => each.id === "acme-docs.document",
        ).available,
        false,
    );
    assert.equal(
        (await call(me, "PUT", `/api/knots/${doc1}/archived`, { archived: true })).status,
        200,
    );
    assert.equal(
        (await call(me, "PUT", `/api/knots/${doc1}/archived`, { archived: false })).status,
        200,
    );
    load("acme-docs.ts", (web) => web.defineKnotType!(docType(deleted)));
    assert.equal((await call(me, "GET", `/api/knots/${doc1}`)).json.available, true);
    assert.equal(await act(alice.token, doc1, "comment"), 200);

    // (g) SharingDoc holds only beta 3's roles: beta 3 opens it as it is.
    const sharing = (await app.harness.snapshot(SharingDoc, BACKGROUND_CONTEXT))!;

    assert.doesNotThrow(() => new SessionSharing(sharing));
    assert.doesNotThrow(() => new RecordSharing(sharing.trees[treeKey(nativeTree)]));
    assert.equal(JSON.stringify(sharing).includes("participate"), false);

    const overlays = async () => Object.keys(await app.depth.knots!.overlays());

    // Revoked on the app's own sheet: inert at once, and the sharing change prunes it from disk after the commit.
    await share(me, { grant: engineering, user: alice.user.id, access: null }, true);
    assert.equal(await role(alice.token, doc1), 404);
    await until(
        async () => (await overlays()).length === 1,
        "the sheet's revocation to prune the overlay",
    );
    // Granted read again: a new edge stamp, so the old overlay does not come back.
    await share(me, { grant: engineering, user: alice.user.id, access: "read" }, true);
    assert.equal(await role(alice.token, doc1), "viewer");
    assert.equal(await act(alice.token, doc1, "comment"), 403);
    // Out of the group: the group's overlay counts for him no more.
    await share(me, { member: reviewers, user: bob.user.id, include: false }, true);
    assert.equal(await role(bob.token, doc3), 404);
    // The place goes on the knots path: the commit prunes its overlay and the stale one.
    view = await share(me, { remove: design });
    assert.deepEqual(await overlays(), []);
    assert.deepEqual(view.participants, []);

    // A deleted knot's type cleans its payload up once.
    assert.equal((await call(me, "DELETE", `/api/knots/${doc3}`)).status, 200);
    await service.retire("acme-docs.document");
    assert.deepEqual(deleted, [doc3]);
    assert.deepEqual(await app.depth.knots!.catalog.jobs(), []);
});

test("widgets show as pocket.html-widget knots, with their thg_ ids and roles, and /api/things unchanged", async () => {
    const me = app.config.ownerToken;
    const guest = app.config.addUser("Gina", "guest");
    const made = await call(me, "POST", "/api/things", {
        name: "Counter",
        html: "<!doctype html><p>1</p>",
    });

    assert.equal(made.status, 201, made.text);

    const id = made.json.thing.id as string;
    const listed = await call(me, "GET", "/api/knots?type=pocket.html-widget");

    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(
        listed.json.items.map((each: { id: string }) => each.id),
        [id],
    );
    assert.equal(listed.json.items[0].summary.newestVersion, 1);
    assert.equal(listed.json.items[0].access.role, "admin");
    assert.equal((await call(guest.token, "GET", `/api/knots/${id}`)).status, 404);
    assert.equal(
        (await call(me, "POST", `/api/knots/${id}/actions/read`, {})).json.output.name,
        "Counter",
    );
    assert.equal((await call(me, "PUT", `/api/knots/${id}/place`, { placeId: null })).status, 409);
    assert.equal((await call(me, "GET", `/api/things/${id}`)).status, 200);

    // A grant made through the knot reaches the widget's own sharing.
    assert.equal(
        (
            await call(me, "PUT", `/api/knots/${id}/grants`, {
                userId: guest.user.id,
                role: "viewer",
            })
        ).status,
        200,
    );
    assert.equal((await call(guest.token, "GET", `/api/things/${id}`)).status, 200);
});

test("the knot tools act with the lowest role of everyone who sees the session", async () => {
    const me = app.config.ownerToken;
    const view = await share(me, { create: "workspace", name: "Owner only" });
    const place = view.places.find((each: { name: string }) => each.name === "Owner only").id;
    const made = await call(me, "POST", "/api/knots", {
        type: "acme-docs.document",
        name: "Plans",
        placeId: place,
    });

    assert.equal(made.status, 201, made.text);

    const conversation = await newSession(app);

    await loadTools(app, conversation, "knot_get");
    // Every guest sees a new session, and none of them may read the knot: the agent may not either.
    await say(app, conversation, `knot-get ${made.json.id}`);
    assert.match((await modelTexts(app, conversation)).join("\n"), /No such knot/);

    // Only the owner sees the session now: the agent reads the knot as the owner.
    await share(me, { session: Number(conversation), place: "private" });
    await say(app, conversation, `knot-get ${made.json.id}`);
    assert.match((await modelTexts(app, conversation)).join("\n"), /\\"role\\":\\"admin\\"/);
});

/** A knot's event stream, read as the browser reads it. */
function stream(token: string, id: string) {
    const controller = new AbortController();
    const events: { event: string; data: any }[] = [];
    const done = (async () => {
        const response = await fetch(`http://127.0.0.1:${port}/api/knots/${id}/stream`, {
            headers: { authorization: `Bearer ${token}` },
            signal: controller.signal,
        });
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        for (;;) {
            const { value, done } = await reader.read();

            if (done) {
                return;
            }

            buffer += decoder.decode(value, { stream: true });

            let end = buffer.indexOf("\n\n");

            while (end >= 0) {
                const frame = buffer.slice(0, end);

                buffer = buffer.slice(end + 2);
                end = buffer.indexOf("\n\n");

                const event = /^event: (.*)$/m.exec(frame)?.[1];
                const data = /^data: (.*)$/m.exec(frame)?.[1];

                if (event !== undefined && data !== undefined) {
                    events.push({ event, data: JSON.parse(data) });
                }
            }
        }
    })().catch(() => {});

    const waitFor = async (event: string) => {
        for (let tries = 0; tries < 200; tries++) {
            const found = events.find((each) => each.event === event);

            if (found !== undefined) {
                return found.data;
            }

            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        throw new Error(`No ${event}; saw ${events.map((each) => each.event).join(", ")}`);
    };

    return { events, waitFor, done, close: () => controller.abort() };
}

test("live streams, links, store intents, and the sharing prune", async () => {
    const me = app.config.ownerToken;
    const dana = app.config.addUser("Dana", "guest");
    const erin = app.config.addUser("Erin", "guest");
    const { intents } = app.depth.knots!;
    const ops: string[] = [];
    // Track 2's store, as its contract says: the rows, then the host's op in a Durable commit.
    const store = {
        withDurable: async <T>(
            op: string,
            writeRows: (tx: never) => Promise<T>,
            durable: Parameters<typeof intents.apply>[2],
        ): Promise<T> => {
            const result = await writeRows({} as never);

            ops.push(op);
            await app.harness.commit(
                (tx) => intents.apply(tx, "acme-board", durable),
                BACKGROUND_CONTEXT,
            );

            return result;
        },
    };
    let handle!: KnotTypeHandle<{ cards: number }>;

    load("acme-board.ts", (web) => {
        handle = web.defineKnotType!<{ cards: number }>({
            name: "board",
            schemaVersion: 1,
            title: "Board",
            description: "",
            category: "content",
            liveHub: true,
            summaryFields: { cards: "number" },
            capabilities: { read: { label: "Read", atLeast: "viewer" } },
            actions: {},
            storage: { mode: "store" },
        });
        web.route(
            "POST",
            "/bump/:id",
            (request) =>
                handle.updateWithStore(
                    request,
                    request.params.id!,
                    store,
                    "bump",
                    async () => "ok",
                    {
                        cards: Number(request.body.cards),
                    },
                ),
            { access: "steer" },
        );
        web.route("POST", "/drop/:id", (request) =>
            handle.removeWithStore(request, request.params.id!, store, "drop", async () => "ok"),
        );
    });

    const view = await share(me, { create: "workspace", name: "Boards" });
    const boards = view.places.find((each: { name: string }) => each.name === "Boards").id;

    await share(me, { grant: boards, user: dana.user.id, access: "read" });

    const make = async (name: string) => {
        const made = await call(me, "POST", "/api/knots", {
            type: "acme-board.board",
            name,
            placeId: boards,
        });

        assert.equal(made.status, 201, made.text);

        return made.json.id as string;
    };

    const board = await make("Roadmap");
    const other = await make("Backlog");

    // A stream: ready with the knot, then the type's own events.
    const live = stream(dana.token, board);

    assert.equal((await live.waitFor("ready")).knot.access.role, "viewer");
    handle.publish(board, "moved", { card: 1 });
    assert.deepEqual(await live.waitFor("event"), { name: "moved", data: { card: 1 } });
    assert.equal((await call(erin.token, "GET", `/api/knots/${board}/stream`)).status, 404);

    // Links: an editor links 2 knots; a viewer cannot; someone who cannot read an end sees nothing.
    const linked = await call(me, "POST", `/api/knots/${board}/links`, {
        to: other,
        rel: "blocks",
    });

    assert.equal(linked.status, 201, linked.text);
    assert.equal(
        (await call(dana.token, "POST", `/api/knots/${board}/links`, { to: other, rel: "x" }))
            .status,
        403,
    );
    assert.deepEqual(
        (await call(dana.token, "GET", `/api/knots/${other}/links`)).json.items.map(
            (each: { rel: string; other: { id: string } }) => [each.rel, each.other.id],
        ),
        [["blocks", board]],
    );
    assert.equal((await call(erin.token, "GET", `/api/knots/${board}/links`)).status, 404);

    // The store's rows and the summary in one step; a viewer may not; the host's op runs again with no change.
    assert.equal(
        (await call(dana.token, "POST", `/api/x/acme-board/bump/${board}`, { cards: 9 })).status,
        403,
    );

    const bumped = await call(me, "POST", `/api/x/acme-board/bump/${board}`, { cards: 3 });

    assert.equal(bumped.status, 200, bumped.text);

    const after = (await call(me, "GET", `/api/knots/${board}`)).json;

    assert.equal(after.summary.cards, 3);
    await app.harness.commit(
        (tx) =>
            intents.apply(tx, "acme-board", {
                kind: "knot.upsertSummary",
                knotId: board,
                summary: { cards: 3 },
            }),
        BACKGROUND_CONTEXT,
    );
    assert.equal((await call(me, "GET", `/api/knots/${board}`)).json.revision, after.revision);
    // Another module's journal cannot touch this module's knots.
    await assert.rejects(
        app.harness.commit(
            (tx) => intents.apply(tx, "acme-docs", { kind: "knot.retire", knotId: board }),
            BACKGROUND_CONTEXT,
        ),
        { status: 403 },
    );

    // Revoked on the app's own sheet: the app tells knots, and the stream closes at once.
    await share(me, { grant: boards, user: dana.user.id, access: null }, true);
    await app.depth.knots!.sharingChanged();
    assert.deepEqual(await live.waitFor("closed"), { reason: "forbidden" });
    live.close();
    // Nothing stale now: it writes nothing.
    await app.depth.knots!.sharingChanged();

    // Removed through the journal: the envelope and its links go in that commit.
    assert.equal((await call(me, "POST", `/api/x/acme-board/drop/${other}`, {})).status, 200);
    assert.equal((await call(me, "GET", `/api/knots/${other}`)).status, 404);
    assert.deepEqual((await call(me, "GET", `/api/knots/${board}/links`)).json.items, []);
    assert.deepEqual(ops, ["bump", "drop"]);
});

// Review finding 7: an action's `updateSummary` reads the role through the same place as the action, and a GET route
// runs only an action that its type marks replay-safe.
test("an action through a place changes the summary, and a GET route runs only replay-safe actions", async () => {
    const me = app.config.ownerToken;
    const dana = app.config.addUser("Dana", "guest");
    const counter: KnotTypeSpec = {
        name: "counter",
        schemaVersion: 1,
        title: "Counter",
        description: "A count.",
        category: "content",
        summaryFields: { count: "number" },
        capabilities: {
            read: { label: "Read", atLeast: "viewer" },
            bump: { label: "Bump", atLeast: "participant", implies: ["read"] },
        },
        actions: {
            bump: {
                capability: "bump",
                handler: async (ctx) =>
                    (await ctx.updateSummary({ count: Number(ctx.knot.summary.count ?? 0) + 1 }))
                        .summary,
            },
            look: { capability: "read", replay: "safe", handler: () => ({ did: "look" }) },
        },
        storage: { mode: "envelope" },
    };

    load("acme-count.ts", (web) => web.defineKnotType!(counter));
    load("acme-count-route.ts", (web) =>
        web.route(
            "GET",
            "/run/:id/:action",
            (request) => web.knots!.invoke(request, request.params.id!, request.params.action!),
            { access: "view" },
        ),
    );

    let view = await share(me, { create: "workspace", name: "Support" });
    const support = view.places.find((each: { name: string }) => each.name === "Support").id;

    view = await share(me, { create: "project", name: "Tickets", parent: support });
    const tickets = view.places.find((each: { name: string }) => each.name === "Tickets").id;

    await share(me, { grant: tickets, user: dana.user.id, access: "edit" });

    const made = await call(me, "POST", "/api/knots", {
        type: "acme-count.counter",
        name: "Queue",
        placeId: support,
    });

    assert.equal(made.status, 201, made.text);

    const id = made.json.id as string;

    // Dana has no role at Support: only through Tickets, as a participant.
    const bumped = await call(dana.token, "POST", `/api/knots/${id}/actions/bump`, {
        throughPlaceId: tickets,
    });

    assert.equal(bumped.status, 200, bumped.text);
    assert.deepEqual(bumped.json.output, { count: 1 });
    assert.equal((await call(me, "GET", `/api/knots/${id}`)).json.summary.count, 1);

    // A GET route cannot run a changing action, even for the owner; a replay-safe one runs.
    const viaGet = await call(me, "GET", `/api/x/acme-count-route/run/${id}/bump`);

    assert.equal(viaGet.status, 403, viaGet.text);
    assert.equal((await call(me, "GET", `/api/knots/${id}`)).json.summary.count, 1);

    const look = await call(me, "GET", `/api/x/acme-count-route/run/${id}/look`);

    assert.equal(look.status, 200, look.text);
    assert.deepEqual(look.json, { did: "look" });
});

test("a move needs the move role at the source place too, and admin for a configuration type that is off", async () => {
    const me = app.config.ownerToken;
    const dave = app.config.addUser("Dave", "guest");
    const settingType: KnotTypeSpec = {
        name: "setting",
        schemaVersion: 1,
        title: "Setting",
        description: "A setting of a place.",
        category: "configuration",
        capabilities: { read: { label: "Read", atLeast: "viewer" } },
        actions: { read: { capability: "read", replay: "safe", handler: () => ({ did: "read" }) } },
        storage: { mode: "envelope" },
    };

    load("acme-move-docs.ts", (web) => web.defineKnotType!({ ...docType([]), lifecycle: {} }));
    load("acme-settings.ts", (web) => web.defineKnotType!(settingType));

    const placeId = (view: { places: { id: string; name: string }[] }, name: string) =>
        view.places.find((place) => place.name === name)!.id;
    let view = await share(me, { create: "workspace", name: "Archive" });
    const archive = placeId(view, "Archive");

    view = await share(me, { create: "workspace", name: "Studio" });

    const studio = placeId(view, "Studio");

    view = await share(me, { create: "workspace", name: "Lab" });

    const lab = placeId(view, "Lab");

    // Dave reads Archive, and edits in Studio and Lab.
    await share(me, { grant: archive, user: dave.user.id, access: "read" });
    await share(me, { grant: studio, user: dave.user.id, access: "edit" });
    await share(me, { grant: lab, user: dave.user.id, access: "edit" });

    const make = async (type: string, name: string, place: string) => {
        const made = await call(me, "POST", "/api/knots", { type, name, placeId: place });

        assert.equal(made.status, 201, made.text);

        return made.json.id as string;
    };

    const move = async (token: string, id: string, to: string) =>
        call(token, "PUT", `/api/knots/${id}/place`, { placeId: to });
    const at = async (id: string) => (await call(me, "GET", `/api/knots/${id}`)).json.placeId;

    // A direct grant makes him an editor of a knot in Archive, where he only reads: he cannot take it out of there.
    const doc = await make("acme-move-docs.document", "Old notes", archive);
    const granted = await call(me, "PUT", `/api/knots/${doc}/grants`, {
        userId: dave.user.id,
        role: "editor",
    });

    assert.equal(granted.status, 200, granted.text);
    assert.equal((await call(dave.token, "GET", `/api/knots/${doc}`)).json.access.role, "editor");
    assert.equal((await move(dave.token, doc, studio)).status, 403);
    assert.equal(await at(doc), archive);

    // Content that he edits on both sides moves.
    const note = await make("acme-move-docs.document", "Note", studio);

    assert.equal((await move(dave.token, note, lab)).status, 200);
    assert.equal(await at(note), lab);

    // A configuration knot needs admin to move, also while its type's module is off.
    const setting = await make("acme-settings.setting", "Theme", studio);

    assert.equal((await move(dave.token, setting, lab)).status, 403);
    load("acme-settings.ts", () => {});
    assert.equal((await call(me, "GET", `/api/knots/${setting}`)).json.available, false);
    assert.equal((await move(dave.token, setting, lab)).status, 403);
    assert.equal(await at(setting), studio);
    // The owner still moves it (design §4: an unavailable type's knots stay host-movable by admins).
    assert.equal((await move(me, setting, lab)).status, 200);
    assert.equal(await at(setting), lab);
});

test("an action's result is given only if the audience may still use the action when it ends", async () => {
    const me = app.config.ownerToken;
    const erin = app.config.addUser("Erin", "guest");
    let entered!: () => void;
    let release!: () => void;
    let arrived = new Promise<void>((resolve) => (entered = resolve));
    let gate = Promise.resolve();

    load("acme-slow.ts", (web) =>
        web.defineKnotType!({
            name: "note",
            schemaVersion: 1,
            title: "Note",
            description: "A note with a slow read.",
            category: "content",
            capabilities: { read: { label: "Read", atLeast: "viewer" } },
            actions: {
                peek: {
                    capability: "read",
                    handler: async () => {
                        entered();
                        await gate;

                        return { secret: "s3cret" };
                    },
                },
            },
            storage: { mode: "envelope" },
        }),
    );

    const view = await share(me, { create: "workspace", name: "Vault" });
    const vault = view.places.find((each: { name: string }) => each.name === "Vault").id;

    await share(me, { grant: vault, user: erin.user.id, access: "read" });

    const made = await call(me, "POST", "/api/knots", {
        type: "acme-slow.note",
        name: "Keys",
        placeId: vault,
    });

    assert.equal(made.status, 201, made.text);

    // Erin sees the session on her own, whatever her grant in Vault.
    const conversation = await newSession(app);

    await share(me, { session: Number(conversation), place: "private" });
    await share(me, { session: Number(conversation), user: erin.user.id, allow: true });

    const { service } = app.depth.knots!;
    const owner = app.config.users.find((user) => user.role === "owner")!;
    const agent = {
        kind: "agent" as const,
        requester: owner,
        viewers: [app.config.userById(erin.user.id)!],
        conversationId: Number(conversation),
        request: { conversationId: conversation, taskId: 1, callId: "c" } as never,
    };

    assert.deepEqual(await service.invoke(agent, made.json.id, "peek", undefined), {
        secret: "s3cret",
    });

    // Her read grant goes while the action runs: its result does not reach the session she sees.
    arrived = new Promise<void>((resolve) => (entered = resolve));
    gate = new Promise<void>((resolve) => (release = resolve));

    const running = service.invoke(agent, made.json.id, "peek", undefined);

    await arrived;
    await share(me, { grant: vault, user: erin.user.id, access: null });
    release();
    await assert.rejects(running, { status: 404 });
});

test("an action's error is given only if the audience may still use the action when it ends", async () => {
    const me = app.config.ownerToken;
    const fay = app.config.addUser("Fay", "guest");
    let entered!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));

    load("acme-loud.ts", (web) =>
        web.defineKnotType!({
            name: "note",
            schemaVersion: 1,
            title: "Note",
            description: "A note whose read fails, and says what it read.",
            category: "content",
            capabilities: { read: { label: "Read", atLeast: "viewer" } },
            actions: {
                peek: {
                    capability: "read",
                    handler: async () => {
                        entered();
                        await gate;

                        throw new Error("The key is s3cret.");
                    },
                },
            },
            storage: { mode: "envelope" },
        }),
    );

    const view = await share(me, { create: "workspace", name: "Safe" });
    const safe = view.places.find((each: { name: string }) => each.name === "Safe").id;

    await share(me, { grant: safe, user: fay.user.id, access: "read" });

    const made = await call(me, "POST", "/api/knots", {
        type: "acme-loud.note",
        name: "Keys",
        placeId: safe,
    });

    assert.equal(made.status, 201, made.text);

    const { service } = app.depth.knots!;
    const person = { kind: "person" as const, user: app.config.userById(fay.user.id)! };

    // Her read grant goes while the action runs: its error, which quotes the knot, does not reach her.
    const running = service.invoke(person, made.json.id, "peek", undefined);

    await arrived;
    await share(me, { grant: safe, user: fay.user.id, access: null });
    release();
    await assert.rejects(running, (error: Error & { status?: number }) => {
        assert.equal(error.status, 404);
        assert.equal(error.message, "No such knot.");

        return true;
    });
});

test("an action that removes its own knot gives its outcome to the audience that may still use it", async () => {
    const me = app.config.ownerToken;
    const { service } = app.depth.knots!;
    const owner = app.config.users.find((user) => user.role === "owner")!;
    const gone = (id: string) => service.remove({ kind: "person", user: owner }, id);

    load("acme-drop.ts", (web) =>
        web.defineKnotType!({
            name: "note",
            schemaVersion: 1,
            title: "Note",
            description: "A note that can delete itself.",
            category: "content",
            capabilities: { drop: { label: "Delete", atLeast: "admin" } },
            actions: {
                drop: {
                    capability: "drop",
                    handler: async ({ knot }) => {
                        await gone(knot.id);

                        return { deleted: true };
                    },
                },
                fail: {
                    capability: "drop",
                    handler: async ({ knot }) => {
                        await gone(knot.id);

                        throw new Error("Deleted, but the clean-up failed.");
                    },
                },
            },
            storage: { mode: "envelope" },
        }),
    );

    const make = async () => {
        const made = await call(me, "POST", "/api/knots", { type: "acme-drop.note", name: "N" });

        assert.equal(made.status, 201, made.text);

        return made.json.id as string;
    };

    const act = (id: string, action: string) =>
        call(me, "POST", `/api/knots/${id}/actions/${action}`, {});

    // The delete worked: it does not read as a knot that was never there.
    const dropped = await make();
    const done = await act(dropped, "drop");

    assert.equal(done.status, 200, done.text);
    assert.deepEqual(done.json.output, { deleted: true });
    assert.equal((await call(me, "GET", `/api/knots/${dropped}`)).status, 404);

    // Its own error reaches the same audience.
    const failed = await act(await make(), "fail");

    assert.equal(failed.status, 500, failed.text);
    assert.match(failed.text, /the clean-up failed/);
});

test("an action's outcome goes with a removed knot only when the action removed it, on the grants it removed", async () => {
    const me = app.config.ownerToken;
    const hal = app.config.addUser("Hal", "guest");
    const { service } = app.depth.knots!;
    const owner = {
        kind: "person" as const,
        user: app.config.users.find((user) => user.role === "owner")!,
    };
    const person = { kind: "person" as const, user: app.config.userById(hal.user.id)! };
    const revoke = (id: string) => service.setGrant(owner, id, { userId: hal.user.id }, "none");
    let entered!: () => void;
    let release!: () => void;
    let arrived = Promise.resolve();
    let gate = Promise.resolve();

    load("acme-gone.ts", (web) =>
        web.defineKnotType!({
            name: "note",
            schemaVersion: 1,
            title: "Note",
            description: "A note whose read can be slow, or delete it.",
            category: "content",
            capabilities: { read: { label: "Read", atLeast: "viewer" } },
            actions: {
                peek: {
                    capability: "read",
                    handler: async () => {
                        entered();
                        await gate;

                        throw new Error("The key is s3cret.");
                    },
                },
                drop: {
                    capability: "read",
                    handler: async ({ knot }) => {
                        await service.remove(owner, knot.id);

                        return { deleted: true };
                    },
                },
                "revoke-and-drop": {
                    capability: "read",
                    handler: async ({ knot }) => {
                        await revoke(knot.id);
                        await service.remove(owner, knot.id);

                        return { secret: "s3cret" };
                    },
                },
            },
            storage: { mode: "envelope" },
        }),
    );

    // A knot with no place: Hal has only his direct viewer grant.
    const make = async () => {
        const made = await call(me, "POST", "/api/knots", { type: "acme-gone.note", name: "N" });

        assert.equal(made.status, 201, made.text);

        const id = made.json.id as string;

        await service.setGrant(owner, id, { userId: hal.user.id }, "viewer");

        return id;
    };

    const generic = (error: Error & { status?: number }) => {
        assert.equal(error.status, 404);
        assert.equal(error.message, "No such knot.");

        return true;
    };

    /** Hal's slow read, with `meanwhile` done by another caller while it runs. */
    const slow = async (meanwhile: (id: string) => Promise<void>) => {
        const id = await make();

        arrived = new Promise<void>((resolve) => (entered = resolve));
        gate = new Promise<void>((resolve) => (release = resolve));

        const running = service.invoke(person, id, "peek", undefined);

        await arrived;
        await meanwhile(id);
        release();

        return running;
    };

    // His grant goes, and another caller removes the knot: the grants from before do not come back.
    await assert.rejects(
        slow(async (id) => {
            await revoke(id);
            await service.remove(owner, id);
        }),
        generic,
    );

    // Another caller removes the knot, grant or not: the action did not remove it.
    await assert.rejects(
        slow((id) => service.remove(owner, id)),
        generic,
    );

    // The action removes its own knot: Hal still had the grant when it went.
    assert.deepEqual(await service.invoke(person, await make(), "drop", undefined), {
        deleted: true,
    });

    // The action takes his grant and then removes the knot: the grants it removed count.
    await assert.rejects(
        service.invoke(person, await make(), "revoke-and-drop", undefined),
        generic,
    );
});

test("an override knot comes back from the archive only where no other one of its type is live", async () => {
    const me = app.config.ownerToken;

    load("acme-theme.ts", (web) =>
        web.defineKnotType!({
            name: "theme",
            schemaVersion: 1,
            title: "Theme",
            description: "The theme of a place.",
            category: "configuration",
            override: true,
            capabilities: { read: { label: "Read", atLeast: "viewer" } },
            actions: {},
            storage: { mode: "envelope" },
        }),
    );

    const view = await share(me, { create: "workspace", name: "Gallery" });
    const gallery = view.places.find((each: { name: string }) => each.name === "Gallery").id;
    const make = async (name: string) =>
        call(me, "POST", "/api/knots", { type: "acme-theme.theme", name, placeId: gallery });
    const archived = (id: string, value: boolean) =>
        call(me, "PUT", `/api/knots/${id}/archived`, { archived: value });

    const dark = (await make("Dark")).json.id as string;

    assert.equal((await make("Light")).status, 409);
    assert.equal((await archived(dark, true)).status, 200);

    const light = await make("Light");

    assert.equal(light.status, 201, light.text);
    // Dark cannot come back beside Light: one live theme in a place.
    assert.equal((await archived(dark, false)).status, 409);
    assert.notEqual((await call(me, "GET", `/api/knots/${dark}`)).json.archivedAt, undefined);
    assert.equal((await archived(light.json.id, true)).status, 200);
    assert.equal((await archived(dark, false)).status, 200);
});

test("a knot of a type that is not declared since the start stays archived beside a live one", async () => {
    const me = app.config.ownerToken;
    const { newKnotId } = await import("../src/server/knot-catalog.ts");

    load("acme-plain.ts", (web) =>
        web.defineKnotType!({
            name: "note",
            schemaVersion: 1,
            title: "Note",
            description: "A plain note.",
            category: "configuration",
            capabilities: { read: { label: "Read", atLeast: "viewer" } },
            actions: {},
            storage: { mode: "envelope" },
        }),
    );

    const view = await share(me, { create: "workspace", name: "Attic" });
    const attic = view.places.find((each: { name: string }) => each.name === "Attic").id;
    const made = await call(me, "POST", "/api/knots", {
        type: "acme-plain.note",
        name: "Model",
        placeId: attic,
    });

    assert.equal(made.status, 201, made.text);

    // After a restart with its module off, nothing declared acme-gone.theme: whether it overrides is not known.
    const { store } = app.depth.knots!;
    const live = newKnotId();
    const old = newKnotId();

    await store.commit(async (draft) => {
        const row = draft.row(made.json.id)!;

        draft.add({ ...structuredClone(row), id: live, type: "acme-gone.theme", name: "Dark" });
        draft.add({
            ...structuredClone(row),
            id: old,
            type: "acme-gone.theme",
            name: "Light",
            archivedAt: row.createdAt,
        });
    });

    const back = await call(me, "PUT", `/api/knots/${old}/archived`, { archived: false });

    assert.equal(back.status, 409, back.text);
    assert.notEqual((await call(me, "GET", `/api/knots/${old}`)).json.archivedAt, undefined);
});
