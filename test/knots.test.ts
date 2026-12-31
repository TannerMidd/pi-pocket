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
    work,
} from "./helpers.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { KnotRolesDoc } from "../src/server/docs.ts";
import { RecordSharing } from "../src/server/record-roles.ts";
import { nativeTree, SessionSharing, SharingDoc, treeKey } from "../src/server/sharing-docs.ts";
import type { KnotTypeSpec } from "../src/server/api/knots.ts";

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
        read: { capability: "read", handler: () => ({ did: "read" }) },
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
    await share(me, { grant: engineering, user: alice.user.id, access: "participate" });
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
            `/api/knots/${id}${through ? `?through=${through}` : ""}`,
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
    const agent = {
        kind: "agent" as const,
        requester: owner,
        viewers: [app.config.userById(alice.user.id)!],
        conversationId: 1,
        request: { conversationId: 1, taskId: 1, callId: "c" } as never,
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

    const overlays = async () =>
        Object.keys((await app.harness.snapshot(KnotRolesDoc, BACKGROUND_CONTEXT))!.overlays);

    // Revoked on the app's own sheet, which leaves the overlay on disk: inert at once.
    await share(me, { grant: engineering, user: alice.user.id, access: null }, true);
    assert.equal(await role(alice.token, doc1), 404);
    assert.equal((await overlays()).length, 2);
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
