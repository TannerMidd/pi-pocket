// Track A2 (design §2.2, contract 3): knots on indexed records. The move from the beta 4 catalog needs a verified
// backup, holds when the catalog does not fit the new limits, survives a crash at each page and around the switch with
// 1 authority, and never writes the 3 old documents. Every visibility path finds a knot through an index, a revoked grant
// hides it, and a store-backed self-delete inside an action answers 200.
import { cleanUp, context, newSession, owner, scriptedModel, work, type App } from "./helpers.ts";
import { type DepthWorld, openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { after, test } from "node:test";
import type { KnotTypeSpec } from "../src/server/api/knots.ts";
import { backupDataFolder } from "../src/server/backup.ts";
import { KNOT_STORE } from "../src/server/api/data.ts";
import {
    KnotCatalogDoc,
    KnotEnvelopesDoc,
    KnotRetireDoc,
    KnotRolesDoc,
    KnotStoreDoc,
    KnotSubjectsDoc,
    type KnotLink,
    type KnotRow,
} from "../src/server/docs.ts";
import { newKnotId, newLinkId } from "../src/server/knot-catalog.ts";
import { migrationHooks } from "../src/server/knot-migration.ts";
import { envelopeFields, subjectRows } from "../src/server/knot-store.ts";

after(cleanUp);

type Catalog = { items: Record<string, KnotRow>; links: Record<string, KnotLink> };

const OLD_KINDS = ["pocket.knot-catalog", "pocket.knot-roles", "pocket.knot-retire"];

/** A beta 4 catalog: `count` knots of the owner, with grants, and a chain of links. */
function beta4Catalog(ownerId: string, count: number, grants = 2): Catalog {
    const items: Record<string, KnotRow> = {};
    const links: Record<string, KnotLink> = {};
    const ids: string[] = [];

    for (let index = 0; index < count; index++) {
        const id = newKnotId();

        ids.push(id);
        items[id] = {
            id,
            type: "acme.note",
            schemaVersion: 1,
            name: `Note ${index}`,
            ownerId,
            createdAt: 1000 + index,
            updatedAt: 1000 + index,
            revision: 1,
            summary: { words: index },
            storageRef: { mode: "envelope" },
            grants: Object.fromEntries(
                Array.from({ length: grants }, (_, at) => [`person-${at}`, "viewer"]),
            ),
            groupGrants: index % 2 === 0 ? { "group-1": "editor" } : {},
        };
    }

    for (let index = 1; index < ids.length; index++) {
        const id = newLinkId();

        links[id] = {
            id,
            from: ids[index - 1]!,
            to: ids[index]!,
            rel: "next",
            createdBy: ownerId,
            createdAt: 2000 + index,
        };
    }

    return { items, links };
}

/**
 * A data folder as beta 4 left it: the catalog with its knots and links, a cleanup job and a stale overlay. It is made
 * with knots off, so no move runs on it before the test opens it with knots on.
 */
async function beta4Folder(make: (ownerId: string) => Catalog): Promise<{
    world: DepthWorld;
    catalog: Catalog;
}> {
    const world = await openWorld([]);
    const catalog = make(owner(world.app).id);

    await world.app.harness.commit(async (tx) => {
        const doc = await tx.doc(KnotCatalogDoc);

        Object.assign(doc.items, structuredClone(catalog.items));
        doc.links = structuredClone(catalog.links);
        (await tx.doc(KnotRetireDoc)).jobs["knt_gone"] = {
            knotId: "knt_gone",
            type: "acme-gone.note",
            at: 1,
            attempts: 0,
        };
        (await tx.doc(KnotRolesDoc)).overlays["place:user:someone"] = {
            placeId: "place",
            subjectKind: "user",
            subjectId: "someone",
            role: "participate",
            edgeStamp: "stamp",
        };
    }, context);
    await world.close();

    return { world, catalog };
}

/** Opens the folder with knots on: the server starts, and the move decides before owned-store intents resume. */
function reopen(world: DepthWorld): Promise<DepthWorld> {
    return openWorld(["universalKnots"], scriptedModel(), world.data);
}

/** The stored revisions of the 3 old documents, read from the database file with the server stopped. */
function oldDocuments(data: string, kinds = OLD_KINDS): string {
    const db = new DatabaseSync(join(data, "pocket.sqlite"), { readOnly: true });

    try {
        return JSON.stringify(
            db
                .prepare(
                    `SELECT d.kind, d.created_at, d.retired_at, r.seq, r.kind AS revision, r.version, r.content
                     FROM documents d JOIN document_revisions r ON r.document_id = d.id
                     WHERE d.kind IN (${kinds.map(() => "?").join(", ")})
                     ORDER BY d.kind, r.seq`,
                )
                .all(...kinds),
        );
    } finally {
        db.close();
    }
}

/** Every knot and link of the authority now: each once, and the same as the catalog. */
async function sameKnots(app: App, catalog: Catalog): Promise<void> {
    const { store, service } = app.depth.knots!;

    assert.equal(store.mode, "indexed");

    const view = await store.view();
    const listed: string[] = [];
    let after: string | undefined;

    do {
        const page = await service.query(
            { kind: "person", user: owner(app) },
            { limit: 200, ...(after === undefined ? {} : { after }) },
        );

        listed.push(...page.items.map((item) => item.id));
        after = page.next;
    } while (after !== undefined);

    assert.deepEqual(listed.toSorted(), Object.keys(catalog.items).toSorted(), "each knot once");

    for (const row of Object.values(catalog.items)) {
        assert.deepEqual(view.row(row.id), row, `knot ${row.name}`);
    }

    const links = new Map<string, KnotLink>();

    for (const id of Object.keys(catalog.items)) {
        for (const link of view.linksOf(id)) {
            links.set(link.id, link);
        }
    }

    assert.deepEqual(
        [...links.values()].toSorted((one, two) => one.id.localeCompare(two.id)),
        Object.values(catalog.links).toSorted((one, two) => one.id.localeCompare(two.id)),
        "each link once",
    );
}

/** A content knot type with inspector actions, loaded as the loader does. */
function loadNotes(app: App, extra: Partial<KnotTypeSpec> = {}) {
    const { part, web } = app.webs.stage("acme.ts", work, "acme.ts");

    const handle = web.defineKnotType!({
        name: "note",
        schemaVersion: 1,
        title: "Note",
        description: "A note.",
        category: "content",
        summaryFields: { words: "number" },
        capabilities: {
            read: { label: "Read", atLeast: "viewer" },
            edit: { label: "Edit", atLeast: "editor" },
            manage: { label: "Push", atLeast: "admin" },
        },
        actions: {
            read: { capability: "read", replay: "safe", handler: () => ({ read: true }) },
            rename: {
                capability: "edit",
                inspector: true,
                inputSchema: {
                    type: "object",
                    properties: {
                        words: { type: "integer", title: "Words" },
                        tone: { enum: ["calm", "loud"] },
                        pinned: { type: "boolean" },
                    },
                    required: ["words"],
                },
                handler: async (ctx, input) => {
                    await ctx.updateSummary({ words: (input as { words: number }).words });

                    return { renamed: true };
                },
            },
            push: {
                capability: "manage",
                inspector: true,
                danger: "Push this note to everyone?",
                handler: () => ({ pushed: true }),
            },
            export: {
                capability: "read",
                inspector: true,
                inputSchema: { type: "object", properties: { to: { type: "object" } } },
                handler: () => ({}),
            },
        },
        storage: { mode: "envelope" },
        ...extra,
    });

    app.webs.commit(part);

    return handle;
}

test("the move copies in pages, survives a crash at each step with 1 authority, and never writes the old documents", async () => {
    migrationHooks.pageChanges = 7;

    try {
        const { world: made, catalog } = await beta4Folder((ownerId) => beta4Catalog(ownerId, 12));
        const before = oldDocuments(made.data);
        const catalogBefore = oldDocuments(made.data, ["pocket.knot-catalog"]);

        // 12 knots, 24 grants, 6 group grants and 11 links: 53 changes in pages of 7.
        await backupDataFolder({ data: made.data, to: `${made.data}-backup`, verify: true });

        for (const crash of ["page:1", "page:5", "before-switch", "after-switch"]) {
            let crashed = 0;

            migrationHooks.step = (step) => {
                if (step === crash) {
                    crashed++;

                    throw new Error(`crash at ${step}`);
                }
            };

            // The move runs at the start and stops at the step; the server still starts.
            const world = await reopen(made);

            try {
                assert.ok(crashed > 0, `a crash at ${crash}`);

                const marker = await world.app.harness.snapshot(KnotStoreDoc, context);

                // Before the switch, the catalog alone answers; after it, the tables alone.
                assert.equal(marker?.version === 2, crash === "after-switch", crash);
            } finally {
                await world.close();
            }

            assert.ok(oldDocuments(made.data) === before, `the old documents after ${crash}`);

            if (crash === "after-switch") {
                break;
            }
        }

        migrationHooks.step = undefined;

        let world = await reopen(made);

        try {
            const { store } = world.app.depth.knots!;

            await store.ready();
            await sameKnots(world.app, catalog);
            await world.close();
            assert.ok(oldDocuments(made.data) === before, "the old documents after the move");
            world = await reopen(made);
            await world.app.depth.knots!.store.ready();

            const marker = await world.app.harness.snapshot(KnotStoreDoc, context);

            assert.deepEqual(
                { ...marker, at: undefined },
                { version: 2, knots: 12, links: 11, subjects: 30, at: undefined },
            );

            // Writes go to the tables: a knot, a grant, a link, an archive. The catalog stays as it was.
            loadNotes(world.app);

            const me = owner(world.app);
            const person = { kind: "person" as const, user: me };
            const { service } = world.app.depth.knots!;
            const made2 = await service.create(person, { type: "acme.note", name: "New" });
            const guest = world.person("Gus", "guest");

            await service.setGrant(person, made2.id, { userId: guest }, "viewer");
            await service.link(person, made2.id, Object.keys(catalog.items)[0]!, "cites");
            await service.archive(person, Object.keys(catalog.items)[1]!, true);
            assert.equal(
                (await world.app.depth.knots!.store.view()).row(made2.id)?.grants[guest],
                "viewer",
            );
        } finally {
            await world.close();
        }

        // `pocket.knot-roles` and `pocket.knot-retire` stay the authority for overlays and cleanup jobs, so they can
        // change now. The catalog is never written again.
        assert.ok(
            oldDocuments(made.data, ["pocket.knot-catalog"]) === catalogBefore,
            "the catalog after writes",
        );
    } finally {
        migrationHooks.pageChanges = undefined;
        migrationHooks.step = undefined;
    }
});

test("with no verified backup, knots stay read-only on the catalog, and the owner hears why", async () => {
    const { world: made, catalog } = await beta4Folder((ownerId) => beta4Catalog(ownerId, 3));

    // No backup marker: the start decides read-only, and the server starts.
    const world = await reopen(made);

    try {
        const { store } = world.app.depth.knots!;
        const id = Object.keys(catalog.items)[0]!;

        assert.equal(store.mode, "read-only");

        const state = await world.call<{ mode: string; line: string }>("knots/store");

        assert.equal(state.body.mode, "read-only");
        assert.match(state.body.line, /pi-pocket backup --verify/);
        // Reads work, from the catalog.
        assert.equal((await world.call<{ name: string }>(`knots/${id}`)).body.name, "Note 0");
        assert.equal(
            (await world.call<{ items: unknown[] }>("knots?limit=50")).body.items.length,
            3,
        );

        // No write happens: a new knot, an archive, a grant and a link are refused before any code runs.
        loadNotes(world.app);

        const refused = [
            await world.call("knots", { body: { type: "acme.note", name: "X" } }),
            await world.call(`knots/${id}/archived`, { method: "PUT", body: { archived: true } }),
            await world.call(`knots/${id}/links`, {
                body: { to: Object.keys(catalog.items)[1], rel: "cites" },
            }),
        ];

        assert.deepEqual(
            refused.map((reply) => reply.status),
            [503, 503, 503],
        );
        assert.equal(await world.app.harness.snapshot(KnotStoreDoc, context), undefined);
        assert.deepEqual(
            Object.keys((await world.app.harness.snapshot(KnotCatalogDoc, context))!.items).sort(),
            Object.keys(catalog.items).sort(),
        );
    } finally {
        await world.close();
    }
});

test("a catalog over the new limits stays the authority, with the owner's notice, and knots work as in beta 4", async () => {
    // 1 knot has 258 grants (257 people and 1 group): 2 over the limit of 256.
    const { world: made, catalog } = await beta4Folder((ownerId) => {
        const over = beta4Catalog(ownerId, 1, 257);

        return { items: { ...beta4Catalog(ownerId, 2).items, ...over.items }, links: {} };
    });
    const heavy = Object.values(catalog.items).find((row) => Object.keys(row.grants).length > 256)!;

    await backupDataFolder({ data: made.data, to: `${made.data}-backup`, verify: true });

    const world = await reopen(made);

    try {
        const { store } = world.app.depth.knots!;

        assert.equal(store.mode, "held");

        const state = await world.call<{ mode: string; line: string; held: { knots: unknown[] } }>(
            "knots/store",
        );

        assert.equal(state.status, 200, state.text);
        assert.equal(
            state.body.line,
            "Knots stay in the beta 4 catalog: 1 knot does not fit the new limits.",
        );
        assert.deepEqual(state.body.held.knots, [
            { id: heavy.id, name: heavy.name, type: "acme.note", over: "maxGrants", by: 2 },
        ]);
        // Nobody else sees it.
        world.person("Hana", "guest");
        assert.equal((await world.call("knots/store", { who: "Hana" })).status, 403);

        // Knots work as in beta 4: on the catalog, readable and writable.
        loadNotes(world.app);

        const made2 = await world.call<{ id: string }>("knots", {
            body: { type: "acme.note", name: "Still works" },
        });

        assert.equal(made2.status, 201, made2.text);
        assert.ok(
            (await world.app.harness.snapshot(KnotCatalogDoc, context))!.items[made2.body.id],
        );
        assert.equal((await world.app.harness.snapshot(KnotStoreDoc, context))?.version, undefined);

        // The owner fixes the knot and tries again: the move runs now, with the new knot too. The backup was checked
        // in this process, before beta 5 wrote the catalog.
        await store.commit(async (draft) => {
            draft.row(heavy.id)!.grants = {};
        });

        const retried = await world.call<{ mode: string }>("knots/store/retry", { body: {} });

        assert.equal(retried.body.mode, "indexed");
        assert.equal((await store.view()).row(made2.body.id)?.name, "Still works");
        assert.deepEqual((await store.view()).row(heavy.id)?.grants, {});
    } finally {
        await world.close();
    }
});

test("held knots stay held and writable after a write and a restart, and move only with a new backup", async () => {
    const { world: made, catalog } = await beta4Folder((ownerId) => beta4Catalog(ownerId, 1, 257));
    const heavy = Object.keys(catalog.items)[0]!;

    await backupDataFolder({ data: made.data, to: `${made.data}-backup`, verify: true });

    const write = async (world: DepthWorld, name: string) => {
        loadNotes(world.app);

        const reply = await world.call("knots", { body: { type: "acme.note", name } });

        assert.equal(reply.status, 201, reply.text);
    };

    let world = await reopen(made);

    try {
        assert.equal(world.app.depth.knots!.store.mode, "held");
        // The catalog no longer matches the backup's marker.
        await write(world, "Before the restart");
        await world.close();
        world = await reopen(made);

        const { store } = world.app.depth.knots!;

        await store.ready();
        assert.equal(store.mode, "held");
        await write(world, "After the restart");

        // The knot fits again, but no backup covers this catalog: nothing moves.
        await store.commit(async (draft) => {
            draft.row(heavy)!.grants = {};
        });
        await world.call("knots/store/retry", { body: {} });
        assert.equal(store.mode, "read-only");
        assert.equal((await world.app.harness.snapshot(KnotStoreDoc, context))?.version, undefined);
    } finally {
        await world.close();
    }
});

test("every visibility path finds a knot through an index, and a revoked grant hides it on the next read", async () => {
    const world = await openWorld(["universalKnots"]);

    try {
        const { app } = world;
        const { service, store } = app.depth.knots!;

        await store.ready();
        assert.equal(store.mode, "indexed");
        loadNotes(app);

        const me = { kind: "person" as const, user: owner(app) };

        const share = async (change: object) => {
            const { revision } = (await world.call<{ revision: string }>("knots/sharing")).body;
            const reply = await world.call<{
                places: { id: string; name: string }[];
                groups: { id: string; name: string }[];
            }>("knots/sharing", { body: { revision, change } });

            assert.equal(reply.status, 200, reply.text);

            return reply.body;
        };

        const ada = world.person("Ada", "guest");
        const ben = world.person("Ben", "guest");
        const cy = world.person("Cy", "guest");
        const dee = world.person("Dee", "guest");
        const eve = world.person("Eve", "guest");
        const session = await newSession(app);
        const fay = world.person("Fay", "guest", [Number(session)]);
        const nobody = world.person("Nobody", "guest");

        let view = await share({ create: "workspace", name: "Eng" });
        const eng = view.places.find((place) => place.name === "Eng")!.id;

        view = await share({ create: "project", name: "Mobile", parent: eng });
        const mobile = view.places.find((place) => place.name === "Mobile")!.id;

        view = await share({ create: "workspace", name: "Design" });
        const design = view.places.find((place) => place.name === "Design")!.id;

        view = await share({ create: "group", name: "Crew" });
        const crew = view.groups.find((group) => group.name === "Crew")!.id;

        await share({ member: crew, user: cy, include: true });
        // The session is private: of the guests, only Fay, who is limited to it, sees it.
        await share({ session: Number(session), place: "private" });
        await share({ grant: eng, user: ben, access: "read" });

        const participate = await world.call(`knots/places/${design}/grants`, {
            body: { user: dee, access: "participate" },
        });

        assert.equal(participate.status, 200, participate.text);

        const make = async (name: string, extra: object = {}) =>
            (await service.create(me, { type: "acme.note", name, ...extra })).id;

        // A guest owns a knot of her own, in no place.
        const owned = (
            await service.create(
                { kind: "person", user: app.config.userById(ada)! },
                { type: "acme.note", name: "Ada's own" },
            )
        ).id;
        const direct = await make("Direct");
        const inPlace = await make("In Eng", { placeId: eng });
        const inChild = await make("In Mobile", { placeId: mobile });
        const grouped = await make("Grouped");
        const participated = await make("In Design", { placeId: design });
        const anchored = await make("Anchored", { conversationId: Number(session) });

        await service.setGrant(me, direct, { userId: eve }, "viewer");
        await service.setGrant(me, grouped, { groupId: crew }, "editor");

        const seen = async (who: string) =>
            (
                await world.call<{ items: { id: string; access: { role: string } }[] }>(
                    "knots?limit=200",
                    { who },
                )
            ).body.items.map((item) => `${item.id}:${item.access.role}`);

        assert.deepEqual(await seen("Ada"), [`${owned}:admin`]);
        assert.deepEqual(await seen("Eve"), [`${direct}:viewer`]);
        assert.deepEqual(
            (await seen("Ben")).sort(),
            [`${inChild}:viewer`, `${inPlace}:viewer`].sort(),
        );
        assert.deepEqual(await seen("Cy"), [`${grouped}:editor`]);
        assert.deepEqual(await seen("Dee"), [`${participated}:participant`]);
        assert.deepEqual(await seen("Fay"), [`${anchored}:viewer`]);
        assert.deepEqual(await seen("Nobody"), []);
        assert.ok((await seen("owner")).length >= 7);

        // The index narrowed the work: a guest's query read only the knots that can reach him.
        await seen("Eve");
        assert.ok(service.examined <= 1, `examined ${service.examined}`);

        // Through Mobile, with its ancestors: Ben reads the knot of Eng there too.
        const through = await world.call<{ items: { id: string }[] }>(
            `knots?placeId=${mobile}&includeAncestors=true`,
            { who: "Ben" },
        );

        assert.deepEqual(
            through.body.items.map((item) => item.id).sort(),
            [inChild, inPlace].sort(),
        );

        // Revoked: gone at the next read.
        await service.setGrant(me, direct, { userId: eve }, "none");
        assert.deepEqual(await seen("Eve"), []);
        await share({ member: crew, user: cy, include: false });
        assert.deepEqual(await seen("Cy"), []);
        void nobody;
        void fay;
    } finally {
        await world.close();
    }
});

test("the inspector shows grant details to managers only, and a danger action asks first", async () => {
    const world = await openWorld(["universalKnots"]);

    try {
        const { app } = world;
        const { service, store } = app.depth.knots!;

        await store.ready();
        loadNotes(app);

        const me = { kind: "person" as const, user: owner(app) };
        const editor = world.person("Ed", "guest");
        const id = (await service.create(me, { type: "acme.note", name: "Plan" })).id;

        await service.setGrant(me, id, { userId: editor }, "editor");

        type Inspection = {
            actions: { name: string; danger?: string; fields: { name: string; type: string }[] }[];
            sharing?: { grants: { userId: string; name: string; role: string }[] };
        };

        const mine = await world.call<Inspection>(`knots/${id}/inspector`);
        const his = await world.call<Inspection>(`knots/${id}/inspector`, { who: "Ed" });

        assert.equal(mine.status, 200, mine.text);
        assert.deepEqual(mine.body.sharing?.grants, [
            { userId: editor, name: "Ed", role: "editor" },
        ]);
        assert.equal("sharing" in his.body, false, "an editor sees no grant details");
        // Only inspector actions with a scalar form, that the role allows.
        assert.deepEqual(
            mine.body.actions.map((action) => action.name),
            ["rename", "push"],
        );
        assert.deepEqual(
            his.body.actions.map((action) => action.name),
            ["rename"],
        );
        assert.deepEqual(
            mine.body.actions[0]!.fields.map((field) => `${field.name}:${field.type}`),
            ["words:number", "tone:choice", "pinned:boolean"],
        );

        // The form takes only its own scalar fields.
        const bad = await world.call(`knots/${id}/inspector/actions/rename`, {
            body: { input: { words: "many" } },
        });

        assert.equal(bad.status, 400, bad.text);

        const renamed = await world.call<{ output: unknown }>(
            `knots/${id}/inspector/actions/rename`,
            { body: { input: { words: 7, tone: "calm" } } },
        );

        assert.equal(renamed.status, 200, renamed.text);
        assert.equal((await service.get(me, id)).summary.words, 7);

        // A danger action: the host asks first, with its text; it runs only with that text back.
        const asked = await world.call<{ confirm: string }>(`knots/${id}/inspector/actions/push`, {
            body: {},
        });

        assert.equal(asked.status, 409);
        assert.equal(asked.body.confirm, "Push this note to everyone?");

        const pushed = await world.call<{ output: unknown }>(`knots/${id}/inspector/actions/push`, {
            body: { confirm: "Push this note to everyone?" },
        });

        assert.deepEqual(pushed.body.output, { pushed: true });
        // The editor cannot run it at all.
        assert.equal(
            (
                await world.call(`knots/${id}/inspector/actions/push`, {
                    body: { confirm: "Push this note to everyone?" },
                    who: "Ed",
                })
            ).status,
            404,
        );
    } finally {
        await world.close();
    }
});

test("an action that removes its own store-backed knot answers 200", async () => {
    const world = await openWorld(["universalKnots"]);

    try {
        const { app } = world;
        const { intents, store } = app.depth.knots!;

        await store.ready();

        // An owned store as its contract says: the rows, then the host's op in a Durable commit.
        const owned = {
            withDurable: async <T>(
                _op: string,
                writeRows: (tx: never) => Promise<T>,
                durable: Parameters<typeof intents.apply>[2],
            ): Promise<T> => {
                const result = await writeRows({} as never);

                await app.harness.commit((tx) => intents.apply(tx, "acme-store", durable), context);

                return result;
            },
        };
        const { part, web } = app.webs.stage("acme-store.ts", work, "acme-store.ts");
        let ops = 0;
        const handle = web.defineKnotType!({
            name: "board",
            schemaVersion: 1,
            title: "Board",
            description: "",
            category: "content",
            capabilities: { drop: { label: "Delete", atLeast: "admin" } },
            actions: {
                drop: {
                    capability: "drop",
                    handler: async ({ knot, request }) => {
                        await handle.removeWithStore(
                            request!,
                            knot.id,
                            owned,
                            `op-${++ops}`,
                            async () => "ok",
                        );

                        return { deleted: true };
                    },
                },
            },
            storage: { mode: "store" },
        });

        web.route("POST", "drop/:id", (request) =>
            web.knots!.invoke(request, request.params.id!, "drop", {}),
        );
        app.webs.commit(part);

        const made = await world.call<{ id: string }>("knots", {
            body: { type: "acme-store.board", name: "Roadmap" },
        });

        assert.equal(made.status, 201, made.text);

        const dropped = await world.call<{ deleted: boolean }>(
            `x/acme-store/drop/${made.body.id}`,
            {
                body: {},
            },
        );

        assert.equal(dropped.status, 200, dropped.text);
        assert.deepEqual(dropped.body, { deleted: true });
        assert.equal((await world.call(`knots/${made.body.id}`)).status, 404);
    } finally {
        await world.close();
    }
});

test("at the cap, a query reads an index, not every knot, with a p95 under 20 ms", async () => {
    const world = await openWorld(["universalKnots"]);

    try {
        const { app } = world;
        const { service, store } = app.depth.knots!;

        await store.ready();
        loadNotes(app);

        const { revision } = (await world.call<{ revision: string }>("knots/sharing")).body;
        const lab = (
            await world.call<{ places: { id: string; name: string }[] }>("knots/sharing", {
                body: { revision, change: { create: "workspace", name: "Lab" } },
            })
        ).body.places.find((place) => place.name === "Lab")!.id;
        const hal = world.person("Hal", "guest");
        const granted = await world.call(`knots/places/${lab}/grants`, {
            body: { user: hal, access: "read" },
        });

        assert.equal(granted.status, 200, granted.text);

        // 99,999 knots with 1 grant each, written as the move writes its pages: 300 in Lab, 20 granted to Hal.
        const total = KNOT_STORE.maxRows - 1;
        const me = owner(app).id;
        const page = 10_000;

        for (let start = 0; start < total; start += page) {
            await app.harness.commit(async (tx) => {
                const knots = await tx.doc(KnotEnvelopesDoc);
                const subjects = await tx.doc(KnotSubjectsDoc);
                const ids: string[] = [];
                const keys: string[] = [];

                for (let index = start; index < Math.min(total, start + page); index++) {
                    const id = newKnotId();
                    const row: KnotRow = {
                        id,
                        type: index % 2 === 0 ? "acme.note" : "acme.other",
                        schemaVersion: 1,
                        name: `Note ${index}`,
                        ownerId: me,
                        placeId: index < 300 ? lab : `place-${index % 1000}`,
                        createdAt: index,
                        updatedAt: index,
                        revision: 1,
                        summary: { words: index },
                        storageRef: { mode: "envelope" },
                        grants: {
                            [index >= 300 && index < 320 ? hal : `person-${index}`]: "viewer",
                        },
                        groupGrants: {},
                    };

                    knots.rows[id] = envelopeFields(row);
                    ids.push(id);

                    for (const [key, grant] of subjectRows(row)) {
                        subjects.rows[key] = grant;
                        keys.push(key);
                    }
                }

                store.tables.knots.stamp(knots, ids);
                store.tables.subjects.stamp(subjects, keys);
            }, context);
        }

        const person = { kind: "person" as const, user: app.config.userById(hal)! };
        const boss = { kind: "person" as const, user: owner(app) };

        await service.query(person);

        const bytes = store.tables.knots.bytes;

        assert.ok(bytes < KNOT_STORE.maxBytes, `the knots take ${bytes} bytes`);

        const p95 = async (
            label: string,
            run: () => Promise<{ items: unknown[] }>,
            want: number,
        ) => {
            const times: number[] = [];

            // Warm up until the reads settle (5 in a row, the slowest at most 2 times their median; 50 at most), then
            // settle: what the writes before started (commit listeners, a checkpoint) ends before the window counts.
            const warm: number[] = [];

            for (let round = 0; round < 50; round++) {
                const started = performance.now();

                await run();
                warm.push(performance.now() - started);

                const last = warm.slice(-5).toSorted((one, two) => one - two);

                if (last.length === 5 && last[4]! <= 2 * last[2]!) {
                    break;
                }
            }

            await new Promise((resolve) => setTimeout(resolve, 100));

            for (let round = 0; round < 40; round++) {
                const started = performance.now();
                const { items } = await run();

                times.push(performance.now() - started);
                assert.equal(items.length, want, label);
                assert.ok(service.examined <= 400, `${label} read ${service.examined} knots`);
            }

            const sorted = times.toSorted((one, two) => one - two);
            const value = sorted[Math.floor(sorted.length * 0.95)]!;

            console.log(
                `${label}: p95 ${value.toFixed(1)} ms, median ${sorted[20]!.toFixed(1)} ms`,
            );

            return { label, value, times };
        };

        const results = [
            await p95("a guest's knots", () => service.query(person, { limit: 200 }), 200),
            await p95(
                "a guest's knots of 1 type",
                () => service.query(person, { type: "acme.note", limit: 200 }),
                160,
            ),
            await p95(
                "the owner's knots of 1 place",
                () => service.query(boss, { placeId: lab, limit: 50 }),
                50,
            ),
        ];

        // A write at the cap, for the report: the last knot fits, the next one does not.
        const started = performance.now();

        await service.create(boss, { type: "acme.note", name: "The last one" });
        console.log(
            `a write at the cap: ${(performance.now() - started).toFixed(0)} ms; ${bytes} bytes of knots`,
        );
        await assert.rejects(service.create(boss, { type: "acme.note", name: "1 too many" }), {
            status: 409,
        });

        for (const { label, value, times } of results) {
            assert.ok(
                value < 20,
                `${label}: p95 ${value} ms; each round: ${times.map((ms) => ms.toFixed(1)).join(" ")}`,
            );
        }
    } finally {
        await world.close();
    }
});

test("the manifest's inspector and danger reach the knot type, and win over the code", async () => {
    const world = await openWorld(["universalKnots"]);

    try {
        await world.app.depth.knots!.store.ready();
        await world.dropIn(
            {
                "acme-m.ts": `export default (_host: any, web: any) => {
    web.defineKnotType({
        name: "note",
        schemaVersion: 1,
        title: "Note",
        description: "",
        category: "content",
        capabilities: { read: { label: "Read", atLeast: "viewer" } },
        actions: {
            push: { capability: "read", inspector: false, danger: "The code asks.", handler: () => ({ pushed: true }) },
            peek: { capability: "read", inspector: true, handler: () => ({}) },
            tag: { capability: "read", handler: () => ({}) },
        },
        storage: { mode: "envelope" },
    });
};
`,
                "acme-m/pocket.json": JSON.stringify({
                    name: "acme-m",
                    api: 3,
                    knots: {
                        note: {
                            actions: {
                                push: { inspector: true, danger: "The manifest asks." },
                                peek: { inspector: false },
                            },
                        },
                    },
                }),
            },
            "acme-m.ts",
        );
        assert.equal(world.error("acme-m.ts"), undefined);

        const { actions } = world.app.depth.knots!.types.live("acme-m.note")!.spec;

        assert.deepEqual(
            Object.fromEntries(
                Object.entries(actions).map(([name, each]) => [
                    name,
                    [each.inspector, each.danger],
                ]),
            ),
            {
                push: [true, "The manifest asks."],
                peek: [false, undefined],
                tag: [undefined, undefined],
            },
        );

        const made = await world.call<{ id: string }>("knots", {
            body: { type: "acme-m.note", name: "N" },
        });
        const shown = await world.call<{ actions: { name: string; danger?: string }[] }>(
            `knots/${made.body.id}/inspector`,
        );

        assert.deepEqual(shown.body.actions, [
            { name: "push", label: "Read", fields: [], danger: "The manifest asks." },
        ]);
    } finally {
        await world.close();
    }
});
