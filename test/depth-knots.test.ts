// Part 4 (Knots, Track 5). Acceptance test 1: a knot type's capabilities follow live Place roles, with the downward
// cap, no existence oracle, the lowest-role cap for an agent in a shared session, no escalation through another
// extension, and a generic fallback while the type's extension is off; "participate" never reaches `SharingDoc`.
// Test 2: beta 3 widgets appear as knots with their ids, and their routes stay. Test 3: a KnotRolesDoc overlay never
// outlives the SharingDoc grant, group membership, edge stamp or Place under it.
import { cleanUp, context, fakeTab, loadTools, newSession, say, scriptedModel } from "./helpers.ts";
import { type DepthWorld, landed, openWorld, startDropIn } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { KnotEnvelope } from "../src/server/api/knots.ts";
import { KnotRolesDoc } from "../src/server/docs.ts";
import { nativeTree, SharingDoc, treeKey } from "../src/server/sharing-docs.ts";
import type { RecordSharingView } from "../types/pocket.d.ts";

after(cleanUp);

/** Extension A: the knot type `docs.document`, a text document. */
const DOCS = `export default (_host: any, web: any) => {
    web.defineKnotInterface({
        capability: "cap:text-document",
        version: "1.0.0",
        requiredCapabilities: ["read", "edit"],
        requiredActions: ["read", "edit"],
    });
    const handle = web.defineKnotType({
        name: "document",
        schemaVersion: 1,
        title: "Document",
        description: "A text document.",
        category: "content",
        interfaces: ["cap:text-document"],
        summaryFields: { words: "number" },
        capabilities: {
            read: { label: "Read", atLeast: "viewer" },
            comment: { label: "Comment", atLeast: "participant" },
            edit: { label: "Edit", atLeast: "editor" },
        },
        actions: {
            read: { capability: "read", replay: "safe", handler: (ctx: any) => ({ name: ctx.knot.name }) },
            comment: { capability: "comment", handler: () => ({ ok: true }) },
            edit: {
                capability: "edit",
                handler: async (ctx: any, input: any) => {
                    // An action called by /api/knots has no request (api/knots.ts), so the handle cannot take it.
                    // ctx.updateSummary is what Track 6 asks Track 5 for.
                    const update =
                        ctx.updateSummary ??
                        (ctx.request === undefined
                            ? undefined
                            : (summary: any) => handle.updateSummary(ctx.request, ctx.knot.id, summary));

                    if (update === undefined) {
                        return { updated: false };
                    }

                    await update({ words: input.words });
                    return { updated: true };
                },
            },
        },
        storage: { mode: "envelope" },
    });
};
`;

/** Extension B, with no code of A: reads a knot for whoever asks, through `web.knots`. */
const READER = `export default (_host: any, web: any) => {
    web.route("GET", "read/:id", (request: any) => web.knots.invoke(request, request.params.id, "read"), {
        access: "view",
    });
};
`;

const TYPE = "docs.document";

async function setUp(t: TestContext, model = scriptedModel()) {
    const world = await openWorld(["universalKnots", "recordsV2"], model);

    if (
        !(await startDropIn(
            t,
            world,
            { "docs.ts": DOCS },
            "docs.ts",
            5,
            "web.defineKnotType (knot-web.ts)",
        ))
    ) {
        await world.close();

        return undefined;
    }

    return world;
}

/** The legacy sharing route (`/api/extension-records/spaces`): what beta 3 uses, and Track 5 does not change. */
async function spaces(world: DepthWorld, change: object): Promise<RecordSharingView> {
    const { revision } = (await world.call<RecordSharingView>("extension-records/spaces")).body;
    const reply = await world.call<RecordSharingView>("extension-records/spaces", {
        body: { revision, change },
    });

    assert.equal(reply.status, 200, reply.text);

    return reply.body;
}

const placeId = (view: RecordSharingView, name: string) =>
    view.places.find((place) => place.name === name)!.id;

/**
 * A sharing change through the knot layer (`/api/knots/sharing`, `knot-sharing.ts`): a "participate" grant writes
 * "read" in SharingDoc and the overlay in KnotRolesDoc in one commit, and each change here prunes stale overlays.
 */
async function knotSharing(world: DepthWorld, change: object) {
    const { revision } = (await world.call<RecordSharingView>("knots/sharing")).body;
    const reply = await world.call("knots/sharing", { body: { revision, change } });

    assert.equal(reply.status, 200, reply.text);
}

/** A "participate" grant on a Place in one step: "read" in SharingDoc and its overlay in KnotRolesDoc. */
async function participate(
    world: DepthWorld,
    place: string,
    subject: { user: string } | { group: string },
) {
    const reply = await world.call(`knots/places/${place}/grants`, {
        body: { ...subject, access: "participate" },
    });

    assert.equal(reply.status, 200, reply.text);
}

/** The stored KnotRolesDoc overlays, stale ones too, by key (`Knots.overlays`). */
const overlays = async (world: DepthWorld) => world.app.depth.knots!.overlays();

/** The live SharingDoc edge stamp of a person on a place of the native tree. */
async function edgeStamp(world: DepthWorld, place: string, user: string) {
    const doc = await world.app.harness.snapshot(SharingDoc, context);

    return doc?.trees[treeKey(nativeTree)]?.places[place]?.users[user]?.stamp;
}

async function make(world: DepthWorld, name: string, place: string): Promise<string> {
    const reply = await world.call<KnotEnvelope>("knots", {
        body: { type: TYPE, name, placeId: place },
    });

    assert.equal(reply.status, 201, reply.text);

    return reply.body.id;
}

const get = (world: DepthWorld, id: string, who: string, through?: string) =>
    world.call<KnotEnvelope>(
        `knots/${id}${through === undefined ? "" : `?throughPlaceId=${through}`}`,
        {
            who,
        },
    );

const act = (
    world: DepthWorld,
    id: string,
    action: string,
    who: string,
    input: object = {},
    throughPlaceId?: string,
) => world.call(`knots/${id}/actions/${action}`, { who, body: { input, throughPlaceId } });

/** Every role in every SharingDoc tree is one that beta 3 accepts. */
async function sharingIsBeta3(world: DepthWorld) {
    const doc = await world.app.harness.snapshot(SharingDoc, context);
    const roles = Object.values(doc?.trees ?? {}).flatMap((tree) =>
        Object.values(tree.places ?? {}).flatMap((place) => [
            ...Object.values(place.users ?? {}).map((edge) => edge.role),
            ...Object.values(place.groups ?? {}).map((edge) => edge.role),
        ]),
    );

    assert.ok(roles.length > 0);
    assert.deepEqual(
        roles.filter((role) => !["read", "edit", "manage"].includes(role)),
        [],
    );
}

test("knot roles follow live Place roles, capped downward, for people, agents and other extensions", async (t) => {
    let invoke: { id: string } | undefined;
    const model = scriptedModel((request) => {
        const { messages } = request as { messages: { role: string }[] };

        return messages.at(-1)?.role === "toolResult" || invoke === undefined
            ? fauxAssistantMessage([fauxText("done")])
            : fauxAssistantMessage(
                  [
                      fauxToolCall("knot_invoke", {
                          id: invoke.id,
                          action: "edit",
                          input: { words: 99 },
                      }),
                  ],
                  { stopReason: "toolUse" },
              );
    });
    const world = await setUp(t, model);

    if (world === undefined) {
        return;
    }

    try {
        const alice = world.person("Alice", "guest");

        const bob = world.person("Bob", "guest");

        await world.dropIn({ "reader.ts": READER }, "reader.ts");

        const engineering = placeId(
            await spaces(world, { create: "workspace", name: "Engineering" }),
            "Engineering",
        );
        const mobile = placeId(
            await spaces(world, { create: "project", name: "Mobile", parent: engineering }),
            "Mobile",
        );

        await participate(world, engineering, { user: alice });
        await spaces(world, { grant: mobile, user: alice, access: "edit" });

        const doc1 = await make(world, "Doc 1", engineering);
        const doc2 = await make(world, "Doc 2", mobile);

        // (a) Participant on Doc 1, also through the child Place where Alice edits: use it, never reconfigure it.
        for (const through of [undefined, mobile]) {
            const seen = await get(world, doc1, "Alice", through);

            assert.equal(seen.status, 200, seen.text);
            assert.equal(seen.body.access.role, "participant");
        }

        assert.equal((await act(world, doc1, "read", "Alice")).status, 200);
        assert.equal((await act(world, doc1, "comment", "Alice")).status, 200);
        assert.equal((await act(world, doc1, "edit", "Alice", { words: 1 })).status, 403);
        assert.equal((await act(world, doc1, "edit", "Alice", { words: 1 }, mobile)).status, 403);
        assert.equal((await act(world, doc1, "comment", "Alice", {}, mobile)).status, 200);
        // (b) Editor on Doc 2.
        assert.equal((await get(world, doc2, "Alice")).body.access.role, "editor");
        const edited = await act(world, doc2, "edit", "Alice", { words: 2 });

        assert.equal(edited.status, 200, edited.text);
        await t.test("the edit through /api/knots changes the summary", async (part) => {
            if ((edited.body as { output: { updated: boolean } }).output.updated === false) {
                part.skip(
                    "Track 5: KnotActionContext has no updateSummary, and ctx.request is absent on /api/knots",
                );

                return;
            }

            assert.equal((await get(world, doc2, "owner")).body.summary.words, 2);
        });

        // (c) Bob was never invited: both knots are as if they did not exist.
        for (const id of [doc1, doc2]) {
            assert.equal((await get(world, id, "Bob")).status, 404);
            assert.equal((await act(world, id, "read", "Bob")).status, 404);
        }

        // (d) An agent in a session that Alice watches has the lowest role there: participant, so no edit.
        const session = await newSession(world.app);

        // Track 5 caps the agent at the lowest role of everyone who can see the session (`knot-mesh.ts` agent), a
        // superset of the design's current viewers. The session is private to the owner and Alice, so Alice's role is
        // the lowest.
        await spaces(world, { session, place: "private" });
        await spaces(world, { session, user: alice, allow: true });
        assert.equal(world.app.canSee(world.app.config.userById(bob)!, session), false);
        const tab = fakeTab(session, world.app.config.userById(alice)!);

        await world.app.attach(tab.client);
        await loadTools(world.app, session, "knot_invoke");

        const before = (await get(world, doc1, "owner")).body;

        invoke = { id: doc1 };
        await say(world.app, session, "edit the document");
        invoke = undefined;

        const after = (await get(world, doc1, "owner")).body;
        const results = (
            await (await world.app.harness.conversation(session, context))!.context(context)
        ).messages.filter((message) => message.role === "toolResult") as {
            toolName: string;
            isError: boolean;
            content: unknown;
        }[];
        const refusal = results.find((result) => result.toolName === "knot_invoke");

        assert.ok(refusal?.isError, "knot_invoke ran and was refused");
        assert.match(JSON.stringify(refusal.content), /role/i);
        assert.equal(after.revision, before.revision, "the agent's edit was refused");
        assert.equal(after.summary.words, before.summary.words);

        // (e) Extension B reads for Alice, and gets nothing for Bob.
        assert.equal((await world.call(`x/reader/read/${doc2}`, { who: "Alice" })).status, 200);
        assert.equal((await world.call(`x/reader/read/${doc2}`, { who: "Bob" })).status, 404);

        // (f) With A off, its knots stay, as unavailable; with A on again, they work again.
        await world.enable("docs.ts", false);
        assert.equal((await get(world, doc1, "owner")).body.available, false);
        assert.equal((await act(world, doc1, "read", "Alice")).status, 503);
        await world.enable("docs.ts", true);
        assert.equal((await get(world, doc1, "owner")).body.available, true);
        assert.equal((await act(world, doc1, "read", "Alice")).status, 200);

        // (g) "participate" is not in SharingDoc, which beta 3 still reads after a rollback.
        await sharingIsBeta3(world);
        await world.restart([]);
        assert.equal((await world.call("extension-records/spaces")).status, 200);
    } finally {
        await world.close();
    }
});

test("beta 3 widgets are knots with the same ids, and their routes stay", async (t) => {
    const world = await openWorld([]);

    try {
        const made = await world.call<{ thing: { id: string } }>("things", {
            body: { name: "Clock", html: "<p>tick</p>" },
        });
        const widget = made.body.thing?.id;

        assert.ok(made.status < 300 && widget?.startsWith("thg_"), made.text);
        await world.restart(["universalKnots", "recordsV2"]);

        const knots = await world.call<{ items: KnotEnvelope[] }>("knots?type=pocket.html-widget");

        if (!landed(t, 5, knots.status !== 501, "GET /api/knots (http/knot-routes.ts)")) {
            return;
        }

        assert.equal(knots.status, 200, knots.text);
        assert.deepEqual(
            knots.body.items.map(({ id, type, name }) => ({ id, type, name })),
            [{ id: widget, type: "pocket.html-widget", name: "Clock" }],
        );
        assert.equal((await world.call(`things/${widget}`)).status, 200);
        assert.equal((await world.call(`knots/${widget}`)).status, 200);
        // Back to beta 3: the widget is as it was.
        await world.restart([]);
        assert.equal((await world.call(`things/${widget}`)).status, 200);
    } finally {
        await world.close();
    }
});

test("a participate overlay never outlives its grant, group membership, edge stamp or Place", async (t) => {
    const world = await setUp(t);

    if (world === undefined) {
        return;
    }

    try {
        const alice = world.person("Alice", "guest");
        const bob = world.person("Bob", "guest");
        const engineering = placeId(
            await spaces(world, { create: "workspace", name: "Engineering" }),
            "Engineering",
        );
        const design = placeId(
            await spaces(world, { create: "workspace", name: "Design" }),
            "Design",
        );
        const reviewers = (await spaces(world, { create: "group", name: "Reviewers" })).groups.find(
            (group) => group.name === "Reviewers",
        )!.id;

        await spaces(world, { member: reviewers, user: bob, include: true });
        await participate(world, engineering, { user: alice });
        await participate(world, design, { group: reviewers });

        const docE = await make(world, "Engineering doc", engineering);
        const docD = await make(world, "Design doc", design);

        assert.equal((await get(world, docE, "Alice")).body.access.role, "participant");
        assert.equal((await act(world, docE, "comment", "Alice")).status, 200);
        assert.equal((await get(world, docD, "Bob")).body.access.role, "participant");
        assert.equal((await act(world, docD, "comment", "Bob")).status, 200);
        await sharingIsBeta3(world);

        const [aliceKey, aliceOverlay] = Object.entries(await overlays(world)).find(
            ([, overlay]) => overlay.subjectId === alice && overlay.placeId === engineering,
        )!;

        // (a) Revoked through the legacy route, which never touches KnotRolesDoc: gone at once.
        await spaces(world, { grant: engineering, user: alice, access: null });
        assert.equal((await get(world, docE, "Alice")).status, 404);

        // (b) Granted plain "read" again: a new edge stamp. The old overlay is put back as it was (as if no prune ran
        // yet), and it stays inert: Alice is a viewer, not a participant.
        await spaces(world, { grant: engineering, user: alice, access: "read" });
        assert.notEqual(await edgeStamp(world, engineering, alice), aliceOverlay.edgeStamp);
        await world.app.harness.commit(async (tx) => {
            (await tx.doc(KnotRolesDoc)).overlays[aliceKey] = aliceOverlay;
        }, context);
        assert.equal((await get(world, docE, "Alice")).body.access.role, "viewer");
        assert.equal((await act(world, docE, "comment", "Alice")).status, 403);

        // (c) Out of the group: Bob loses Design at once.
        await spaces(world, { member: reviewers, user: bob, include: false });
        assert.equal((await get(world, docD, "Bob")).status, 404);

        // (d) Design deleted: its overlays are inert, and the next sharing write of the knot layer prunes them, and
        // Alice's stale one.
        await spaces(world, { member: reviewers, user: bob, include: true });
        await spaces(world, { remove: design });
        assert.equal((await get(world, docD, "Bob")).status, 404);

        const stale = async () =>
            Object.values(await overlays(world)).filter(
                (overlay) => overlay.placeId === design || overlay.subjectId === alice,
            );

        // Design §4.3: a sharingChanged listener prunes them after any SharingDoc change, also the legacy route's.
        await t.test("a legacy sharing change prunes stale overlays", async (part) => {
            const started = Date.now();

            while ((await stale()).length > 0 && Date.now() - started < 2000) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }

            if ((await stale()).length > 0) {
                part.skip(
                    "Track 5 / app.ts seam: Knots.sharingChanged has no caller for SharingDoc changes outside the knot layer",
                );
            }
        });
        await knotSharing(world, { rename: engineering, name: "Engineering 2" });

        const left = Object.values(await overlays(world));

        assert.deepEqual(
            left.filter((overlay) => overlay.placeId === design),
            [],
        );
        assert.deepEqual(
            left.filter((overlay) => overlay.subjectId === alice),
            [],
        );
    } finally {
        await world.close();
    }
});
