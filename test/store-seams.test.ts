// The seams of owned stores (depth seam batch 2): knot ops of a store's intent journal, the store disclosure on the
// approval cards of drop-ins, and owned stores through staged group changes and the withdrawal of a first activation.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    cleanUp,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    type App,
} from "./helpers.ts";

process.env.PI_POCKET_DEPTH_OWNED_STORES = "1";
process.env.PI_POCKET_DEPTH_UNIVERSAL_KNOTS = "1";

const { beginStage, readFirst } = await import("../src/server/staged-dropins.ts");
const groupStore = await import("../src/server/staged-groups.ts");
const { storeOpLedgerDoc } = await import("../src/server/docs.ts");
const { newKnotId } = await import("../src/server/knot-catalog.ts");
const { storeFile } = await import("../src/server/owned-store-paths.ts");

/**
 * The app's drop-in folder, in its native path, as `customizations.ts` stages it: on Windows the test root can be a
 * short path (C:\Users\RUNNER~1), and the staged folder's link check compares native paths.
 */
const dropInsOf = (app: { dataDir: string }) =>
    realpathSync.native(join(app.dataDir, "extensions"));

test.after(cleanUp);

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" ? /apply (\{.*\})$/.exec(text)?.[1] : undefined;

    return args === undefined
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage([fauxToolCall("apply_customization", JSON.parse(args))], {
              stopReason: "toolUse",
          });
});

const write = (folder: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, path)), { recursive: true });
        writeFileSync(join(folder, path), text);
    }
};

/** A drop-in with an owned store `events`. Version 2 adds a column; its data step throws at the row `throwAt`. */
const storeModule = (name: string, version: 1 | 2, throwAt = "", helper = false) => `
import { evolveTable, int, str, table } from "pi-pocket/store";
${helper ? 'import { w } from "./_words.ts";' : "const w = 0;"}

const EventsV1 = table("events", { version: 1, columns: { id: str(), at: int() }, key: ["id"] });
${
    version === 1
        ? "const Events = EventsV1;"
        : `const Events = evolveTable(EventsV1, (t) =>
    t.add("weight", int({ default: 0 })).rows((row) => {
        if (row.id === ${JSON.stringify(throwAt)}) {
            throw new Error("the data step threw");
        }

        return { weight: row.at };
    }),
);`
}

export default (_host, web) => {
    const store = web.store({ optIn: true, purpose: "Events of ${name}.", tables: [Events] });

    (globalThis.storeSeams ??= {})["${name}:${version}"] = { store, Events, w };

    return [];
};
`;

type Probe = {
    store: {
        tx(
            fn: (tx: { put(table: unknown, row: unknown): void }) => Promise<unknown>,
        ): Promise<unknown>;
    };
    Events: unknown;
};

const probe = (name: string, version: 1 | 2) =>
    (globalThis as { storeSeams?: Record<string, Probe> }).storeSeams![`${name}:${version}`]!;

/** Rows of the module's store file, by id, read on a read-only connection. */
function rows(app: App, module: string): string[] {
    const db = new DatabaseSync(storeFile(app.dataDir, module), { readOnly: true });

    try {
        return (
            db.prepare(`SELECT id FROM "pocket.ext.${module}.store:events" ORDER BY id`).all() as {
                id: string;
            }[]
        ).map(({ id }) => id);
    } finally {
        db.close();
    }
}

async function fill(app: App, name: string, version: 1 | 2, ids: string[]): Promise<void> {
    await until(() => app.depth.ownedStores!.liveBinding(name) !== undefined, `${name}'s store`);
    await probe(name, version).store.tx(async (tx) => {
        for (const [at, id] of ids.entries()) {
            tx.put(probe(name, version).Events, { id, at });
        }
    });
}

const served = (app: App, name: string) =>
    app.depth.ownedStores!.liveBinding(name)?.spec.tables[0]?.version;

test("a knot op of a store's journal applies once with its module off, and a refused one writes nothing", async (t) => {
    const app = await openApp(model, join(root, "knot-intents"));

    t.after(() => app.close());

    const stores = app.depth.ownedStores!;
    const own = newKnotId();
    const other = newKnotId();
    const row = (id: string, module: string) => ({
        id,
        type: `${module}.note`,
        schemaVersion: 1,
        name: id,
        ownerId: owner(app).id,
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
        summary: { words: 1 },
        storageRef: { mode: "store" as const, module, key: id },
        grants: {},
        groupGrants: {},
    });
    // Knots are kept where their store says (`knot-store.ts`): the host tables on a new server.
    const { store } = app.depth.knots!;
    const knot = async (id: string) => (await store.view()).row(id);

    await store.commit(async (draft) => {
        draft.add(row(own, "notes"));
        draft.add(row(other, "other"));
    });

    // No module `notes` exists: the store opens with the host's own object only. The start's sweep is over first, or it
    // can close the store of a module that is off under the test.
    await stores.swept;

    const entry = stores.registry.entry("notes");

    await entry.gate.exclusive(() => entry.openFiles());

    // What a crash right after step 1 leaves: the intent in the store, nothing in Durable.
    const leave = (op: string, opSeq: number) =>
        entry.live().self.tx(async (tx) => {
            tx.put(entry.live().reserved.intents, {
                op,
                opSeq,
                at: Date.now(),
                opKind: "knot.upsertSummary",
                payload: {
                    kind: "knot.upsertSummary",
                    knotId: own,
                    summary: { words: 3 },
                } as never,
            });
        }, context);
    const reopen = () =>
        entry.gate.exclusive(async () => {
            await entry.close();
            await entry.openFiles();
        });

    await leave("op-1", 1);
    await reopen();
    assert.deepEqual(entry.lastReconcile?.rolledForwardOps, ["op-1"]);
    assert.deepEqual((await knot(own))?.summary, { words: 3 });
    assert.equal((await knot(own))?.revision, 2);

    // The same intent again (an old snapshot holds it): Durable has the op, so it is not applied twice.
    await leave("op-1", 1);
    await reopen();
    assert.deepEqual(entry.lastReconcile?.alreadyAppliedOps, ["op-1"]);
    assert.equal((await knot(own))?.revision, 2);

    // A knot of another module: refused before step 1, so nothing is written anywhere.
    let wrote = false;

    await assert.rejects(
        entry.journal.run(
            "op-2",
            { kind: "knot.upsertSummary", knotId: other, summary: { words: 9 } },
            async () => {
                wrote = true;
            },
        ),
        /cannot change knot/,
    );
    await assert.rejects(
        async () =>
            entry.journal.run("op-3", { kind: "knot.retire", knotId: "knt_nope" }, async () => {
                wrote = true;
            }),
        /names a knot by its id/,
    );
    assert.equal(wrote, false);
    assert.deepEqual((await knot(other))?.summary, { words: 1 });
    assert.equal(
        (await app.harness.snapshot(storeOpLedgerDoc("notes"), context))?.recent.some(
            (each) => each.op === "op-2",
        ),
        false,
    );

    // A retirement through the whole protocol.
    await entry.journal.run("op-4", { kind: "knot.retire", knotId: own }, (intent) =>
        entry.live().self.tx(async (tx) => {
            tx.put(entry.live().reserved.intents, { ...intent, payload: intent.payload as never });
        }, context),
    );
    assert.equal(await knot(own), undefined);
    assert.ok(await knot(other));
});

test("a drop-in with a store shows the store disclosure on its approval cards", async (t) => {
    const app = await openApp(model, join(root, "store-cards"));
    const dropIns = dropInsOf(app);

    t.after(() => app.close());

    const id = await newSession(app);

    const card = async (args: object) => {
        // It ends once the card is answered.
        const said = say(app, id, `apply ${JSON.stringify(args)}`);

        await until(() => app.approvals.forConversation(id)[0] !== undefined, "the card");

        const request = app.approvals.forConversation(id)[0]!;

        app.approvals.answer(request.id, { allow: false, by: "test", userId: owner(app).id });
        await said;

        return request.customization!.summary;
    };

    // A new drop-in, staged: the card shows its store before any of its code runs.
    write(beginStage(dropIns, "delta.ts", true).folder, { "delta.ts": storeModule("delta", 1) });

    const staged = await card({
        kind: "extension_staged",
        file: "delta.ts",
        action: "apply",
        summary: "delta events",
    });

    assert.match(staged, /^delta events\nOwned SQLite store — delta\n/);
    assert.match(staged, /Purpose \(declared by extension\): "Events of delta\."/);
    assert.match(staged, /Tables: events v1 \(new\) · Quota: 256 MiB/);

    // One that is off, turned on with its live files.
    write(dropIns, { "epsilon.ts": storeModule("epsilon", 2) });
    await until(() => app.loader.list().some((each) => each.file === "epsilon.ts"), "epsilon");

    const turnOn = await card({ kind: "extension", file: "epsilon.ts", summary: "epsilon events" });

    assert.match(turnOn, /Owned SQLite store — epsilon/);
    assert.match(turnOn, /Tables: events v2 \(new\)/);

    // One with no store: no store line, only what its manifest says (design §2.3).
    write(dropIns, { "plain.ts": "export default () => [];\n" });
    await until(() => app.loader.list().some((each) => each.file === "plain.ts"), "plain");
    assert.equal(
        await card({ kind: "extension", file: "plain.ts", summary: "plain" }),
        [
            "plain",
            "Manifest: derived from the beta 4 code.",
            "Server: plain.ts runs once, with the owner's rights.",
        ].join("\n"),
    );
});

test("a group whose migration fails is refused and every store goes back; its Undo restores the stores", async (t) => {
    const app = await openApp(model, join(root, "store-group"));
    const dropIns = dropInsOf(app);
    const spec = { helper: "_words.ts", members: ["alpha.ts", "beta.ts"] };

    t.after(() => app.close());
    write(dropIns, {
        "_words.ts": "export const w = 1;\n",
        "alpha.ts": storeModule("alpha", 1, "", true),
        "beta.ts": storeModule("beta", 1, "", true),
    });

    for (const file of spec.members) {
        await until(() => app.loader.list().some((each) => each.file === file), file);
        await app.setExtensionEnabled(owner(app), file, true);
    }

    const ids = Array.from({ length: 20 }, (_, at) => `e${String(at).padStart(3, "0")}`);

    await fill(app, "alpha", 1, ids);
    await fill(app, "beta", 1, ids);

    const draft = groupStore.beginGroup(dropIns, spec).folder;

    const apply = (undo = false) => {
        const group = app.loader.readGroup(spec.helper, undo);

        return app.loader.applyGroup(spec.helper, {
            consent: app.loader.groupConsent(group, "test"),
            binding: "test",
            undo,
            still: () => {},
        });
    };

    // alpha migrates first; beta's data step throws: the group is refused, and alpha's store goes back too.
    write(draft, {
        "_words.ts": "export const w = 2;\n",
        "alpha.ts": storeModule("alpha", 2, "", true),
        "beta.ts": storeModule("beta", 2, "e010", true),
    });
    await assert.rejects(apply(), /migration of the store of beta failed/);

    for (const name of ["alpha", "beta"]) {
        assert.equal(served(app, name), 1, `${name} runs version 1`);
        assert.deepEqual((await app.depth.ownedStores!.state(name)).tableVersions, { events: 1 });
        assert.deepEqual(rows(app, name), ids);
    }

    // Mended: both migrate, and the group's Undo puts both stores back to their snapshots.
    write(draft, { "beta.ts": storeModule("beta", 2, "", true) });
    await apply();
    assert.equal(served(app, "alpha"), 2);
    assert.equal(served(app, "beta"), 2);
    await probe("alpha", 2).store.tx(async (tx) =>
        tx.put(probe("alpha", 2).Events, { id: "v2-row", at: 1, weight: 2 }),
    );

    await apply(true);

    for (const name of ["alpha", "beta"]) {
        assert.equal(served(app, name), 1, `${name} runs version 1 again`);
        assert.deepEqual((await app.depth.ownedStores!.state(name)).tableVersions, { events: 1 });
        assert.deepEqual(rows(app, name), ids);
    }
});

test("withdrawing a first activation that migrated puts the store back", async (t) => {
    const app = await openApp(model, join(root, "store-withdraw"));
    const dropIns = dropInsOf(app);
    const file = "gamma.ts";

    t.after(() => app.close());
    write(dropIns, { [file]: storeModule("gamma", 1) });
    await until(() => app.loader.list().some((each) => each.file === file), file);
    await app.setExtensionEnabled(owner(app), file, true);

    const ids = ["a", "b", "c"];

    await fill(app, "gamma", 1, ids);
    await app.setExtensionEnabled(owner(app), file, false);

    // Off, then a new version turned on in one step: it migrates the store after a snapshot.
    write(beginStage(dropIns, file).folder, { [file]: storeModule("gamma", 2) });
    await app.loader.applyStaged(file, {
        approved: true,
        first: {
            change: readFirst(dropIns, file),
            turnOn: () => {
                app.config.setExtensionEnabled(file, true);

                return () => app.config.setExtensionEnabled(file, false);
            },
        },
        still: () => {},
    });
    assert.equal(served(app, "gamma"), 2);
    await probe("gamma", 2).store.tx(async (tx) =>
        tx.put(probe("gamma", 2).Events, { id: "v2-row", at: 1, weight: 2 }),
    );

    await app.loader.withdrawStaged(file, {
        still: () => {},
        turnOff: () => app.setExtensionEnabled(owner(app), file, false),
    });
    assert.equal(app.loader.enabled(file), false);
    assert.deepEqual((await app.depth.ownedStores!.state("gamma")).tableVersions, { events: 1 });
    assert.deepEqual(rows(app, "gamma"), ids);
});

test("a staged Undo that puts a store back waits for the owner's tap on a card that says so", async (t) => {
    const app = await openApp(model, join(root, "store-undo-text"));
    const dropIns = dropInsOf(app);
    const file = "zeta.ts";

    t.after(() => app.close());
    write(dropIns, { [file]: storeModule("zeta", 1) });
    await until(() => app.loader.list().some((each) => each.file === file), file);
    await app.setExtensionEnabled(owner(app), file, true);
    await fill(app, "zeta", 1, ["a"]);

    const id = await newSession(app);
    const ask = (action: "apply" | "undo") =>
        app.commands.submit(id, owner(app), {
            text: `apply ${JSON.stringify({ kind: "extension_staged", file, action, summary: "zeta" })}`,
            requestId: crypto.randomUUID(),
        });
    // The tool's answer, as the model reads it: the entry that names the change.
    const answer = async (marker: string) =>
        (await modelTexts(app, id)).filter((text) => text.includes(marker)).at(-1) ?? "";
    const done = async ({ submissionId }: Awaited<ReturnType<typeof ask>>) =>
        (await app.harness.submission(submissionId, context))!.wait(context);

    const card = async () => {
        await until(() => app.approvals.forConversation(id).length > 0, "the Undo card");

        return app.approvals.forConversation(id)[0]!;
    };

    // A migration asks with the app's card (design §2.4 rule 7): its answer says what its Undo does.
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);
    write(beginStage(dropIns, file).folder, { [file]: storeModule("zeta", 2) });

    const applied = await ask("apply");
    const change = await card();

    assert.match(change.customization!.summary, /events v1 → v2 \(migrated\)/);
    assert.equal(served(app, "zeta"), 1, "nothing migrates before the tap");
    await app.customizations.allow(change.id, owner(app), tab.client.connection, {
        schema: "app",
        digest: change.customization!.app!.digest,
        look: false,
    });
    await done(applied);
    assert.match(
        await answer("The app zeta"),
        /puts the owned store of zeta back to its snapshot from before this change: store writes saved since then are lost\. It asks with a card first\./,
    );
    assert.equal(served(app, "zeta"), 2);
    await probe("zeta", 2).store.tx(async (tx) =>
        tx.put(probe("zeta", 2).Events, { id: "v2-row", at: 1, weight: 2 }),
    );

    // The Undo shows the owner what it does to the store before anything changes; a decline changes nothing.
    const declined = await ask("undo");
    const first = await card();

    assert.equal(first.ownerOnly, true);
    assert.equal(first.customization?.title, "Undo the last change of zeta");
    assert.match(
        first.customization!.summary,
        /Undo puts the owned store of zeta back to its snapshot from before this change: store writes saved since then are lost\./,
    );
    assert.equal(served(app, "zeta"), 2, "nothing is undone before the tap");
    // A tap that names no Undo (a page that cannot show this card) is refused.
    await assert.rejects(app.customizations.allow(first.id, owner(app)), { status: 409 });
    await app.answerApproval(first.id, false, owner(app));
    await done(declined);
    assert.match(
        await answer("The owner declined the Undo"),
        /zeta\.ts and its owned store stay as they are/,
    );
    assert.equal(served(app, "zeta"), 2);
    assert.deepEqual(rows(app, "zeta"), ["a", "v2-row"]);

    // The owner's tap on the card for this very Undo: the files and the store go back.
    const allowed = await ask("undo");
    const second = await card();

    await app.customizations.allow(second.id, owner(app), undefined, {
        schema: "store-undo",
        digest: second.customization!.storeUndo!.digest,
    });
    await done(allowed);
    assert.match(
        await answer("The version from before the last staged change of zeta.ts is live"),
        /Undo puts the owned store of zeta back to its snapshot from before this change: store writes saved since then are lost\./,
    );
    assert.equal(served(app, "zeta"), 1);
    assert.deepEqual(rows(app, "zeta"), ["a"]);
});

test("a files-only Undo queued behind a migration is refused, and puts no snapshot back", async (t) => {
    const app = await openApp(model, join(root, "store-undo-queued"));
    const dropIns = dropInsOf(app);
    const file = "kappa.ts";
    const { readUndo } = await import("../src/server/staged-dropins.ts");
    const { undoRestoresStore } = await import("../src/server/owned-store-disclosure.ts");

    t.after(() => app.close());
    write(dropIns, { [file]: storeModule("kappa", 1) });
    await until(() => app.loader.list().some((each) => each.file === file), file);
    await app.setExtensionEnabled(owner(app), file, true);
    await fill(app, "kappa", 1, ["a"]);

    // A change of files only: its Undo needs no card, and puts no store back.
    write(beginStage(dropIns, file).folder, {
        [file]: `${storeModule("kappa", 1)}// files only\n`,
    });
    await app.loader.applyStaged(file, { approved: true, still: () => {} });
    assert.equal(undoRestoresStore(readUndo(dropIns, file)), false);

    // A migration waits in the queue, after its snapshot.
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    let paused = false;
    const unpause = app.depth.ownedStores!.pauseAt("kappa", "snapshot-captured", async () => {
        paused = true;
        await held;
    });

    write(beginStage(dropIns, file).folder, { [file]: storeModule("kappa", 2) });

    const migration = app.loader.applyStaged(file, { approved: true, still: () => {} });

    await until(() => paused, "the migration's snapshot");

    // The files-only Undo is checked now, and waits behind the migration.
    const applyStaged = app.loader.applyStaged.bind(app.loader);
    let queued = false;

    app.loader.applyStaged = (each, options) => {
        queued ||= each === file && options.undo === true;

        return applyStaged(each, options);
    };

    const id = await newSession(app);
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: `apply ${JSON.stringify({ kind: "extension_staged", file, action: "undo", summary: "kappa" })}`,
        requestId: crypto.randomUUID(),
    });

    await until(() => queued, "the queued Undo");
    unpause();
    letGo();
    await migration;
    await (await app.harness.submission(submissionId, context))!.wait(context);

    // The migration stays, with its store and the Undo that would put its snapshot back.
    assert.equal(served(app, "kappa"), 2);
    assert.deepEqual((await app.depth.ownedStores!.state("kappa")).tableVersions, { events: 2 });
    assert.equal(undoRestoresStore(readUndo(dropIns, file)), true);
    assert.equal(app.approvals.forConversation(id).length, 0, "no card was shown");
    assert.match(
        (await modelTexts(app, id)).find((text) => text.includes("Not applied")) ?? "",
        /changed meanwhile/,
    );
});

test("the Undo of a staged change that turned a drop-in on and migrated its store waits for the owner's tap", async (t) => {
    const app = await openApp(model, join(root, "store-undo-first"));
    const dropIns = dropInsOf(app);
    const file = "theta.ts";

    t.after(() => app.close());
    write(dropIns, { [file]: storeModule("theta", 1) });
    await until(() => app.loader.list().some((each) => each.file === file), file);
    await app.setExtensionEnabled(owner(app), file, true);
    await fill(app, "theta", 1, ["a"]);
    await app.setExtensionEnabled(owner(app), file, false);

    // Off, then a new version turned on in one step: it migrates the store after a snapshot.
    write(beginStage(dropIns, file).folder, { [file]: storeModule("theta", 2) });
    await app.loader.applyStaged(file, {
        approved: true,
        first: {
            change: readFirst(dropIns, file),
            turnOn: () => {
                app.config.setExtensionEnabled(file, true);

                return () => app.config.setExtensionEnabled(file, false);
            },
        },
        still: () => {},
    });
    assert.equal(served(app, "theta"), 2);

    const id = await newSession(app);
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: `apply ${JSON.stringify({ kind: "extension_staged", file, action: "undo", summary: "theta" })}`,
        requestId: crypto.randomUUID(),
    });

    await until(() => app.approvals.forConversation(id).length > 0, "the Undo card");

    const request = app.approvals.forConversation(id)[0]!;

    assert.match(request.customization!.summary, /Undo puts the owned store of theta back/);
    assert.equal(app.loader.enabled(file), true, "nothing is undone before the tap");
    await app.answerApproval(request.id, false, owner(app));
    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.equal(app.loader.enabled(file), true);
    assert.equal(served(app, "theta"), 2);
});

test("a drop-in opens only the store that its files declare, and its card promises no more", async (t) => {
    const app = await openApp(model, join(root, "store-dynamic"));
    const dropIns = dropInsOf(app);
    const { disclosureLines, storeDisclosure } =
        await import("../src/server/owned-store-disclosure.ts");

    t.after(() => app.close());

    // The card says what Pi Pocket does, and that the server code runs with the owner's rights.
    const lines = disclosureLines(
        storeDisclosure(
            "eta",
            { purpose: "x", quotaMiB: undefined, durableIntents: false, tables: undefined },
            {},
        ),
    ).join("\n");

    assert.doesNotMatch(lines, /accounts|secrets|approval decisions/);
    assert.match(lines, /server code still runs with your rights/);
    assert.match(lines, /declared at run time\): Pi Pocket refuses it at activation/);

    // A table made at run time: the card could not show it, so the drop-in does not load, and nothing opens.
    write(dropIns, {
        "eta.ts": `import { str, table } from "pi-pocket/store";

const name = ["ev", "ents"].join("");

export default (_host, web) => {
    web.store({
        optIn: true,
        purpose: "Made at run time.",
        tables: [table(name, { version: 1, columns: { id: str() }, key: ["id"] })],
    });

    return [];
};
`,
    });
    await until(() => app.loader.list().some((each) => each.file === "eta.ts"), "eta");
    await app.setExtensionEnabled(owner(app), "eta.ts", true).catch(() => {});
    assert.match(
        app.loader.list().find((each) => each.file === "eta.ts")?.error ?? "",
        /approval did not cover: its tables could not be read before it ran/,
    );
    assert.equal(app.depth.ownedStores!.liveBinding("eta"), undefined);
    assert.equal(existsSync(storeFile(app.dataDir, "eta")), false);
});

test("a drop-in with its tables in another file, and another object's store call, loads its store", async (t) => {
    const app = await openApp(model, join(root, "store-two-files"));
    const dropIns = dropInsOf(app);

    t.after(() => app.close());

    // The table comes from the module's second file, `web` has another name, and a cache has a `store` method.
    write(dropIns, {
        "zeta/tables.ts": `import { str, table } from "pi-pocket/store";

const Events = table("events", { version: 1, columns: { id: str() }, key: ["id"] });

export { Events as ZetaEvents };
`,
        "zeta.ts": `import { ZetaEvents } from "./zeta/tables.ts";

class Cache {
    store(_key, _value) {}
}

const cache = new Cache();

export default (_host, w) => {
    const { store } = w;

    cache.store("k", 1);
    store({ optIn: true, purpose: "Events of zeta.", tables: [ZetaEvents] });

    return [];
};
`,
    });
    await until(() => app.loader.list().some((each) => each.file === "zeta.ts"), "zeta");
    await app.setExtensionEnabled(owner(app), "zeta.ts", true);
    assert.equal(app.loader.list().find((each) => each.file === "zeta.ts")?.error, undefined);
    await until(() => served(app, "zeta") === 1, "zeta's store");
    await until(() => app.depth.ownedStores!.registry.get("zeta")?.open === true, "zeta opens");
});

test("a group's card shows the store of each member, and its Undo card what the Undo does to it", async (t) => {
    const app = await openApp(model, join(root, "store-group-card"));
    const dropIns = dropInsOf(app);
    const spec = { helper: "_words.ts", members: ["alpha.ts", "beta.ts"] };

    t.after(() => app.close());
    write(dropIns, {
        "_words.ts": "export const w = 1;\n",
        "alpha.ts": storeModule("alpha", 1, "", true),
        "beta.ts": storeModule("beta", 1, "", true),
    });

    for (const file of spec.members) {
        await until(() => app.loader.list().some((each) => each.file === file), file);
        await app.setExtensionEnabled(owner(app), file, true);
    }

    await fill(app, "alpha", 1, ["a"]);
    await fill(app, "beta", 1, ["a"]);

    const id = await newSession(app);
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);

    // The owner asks from the tab; the card is declined, and the call's answer ends it.
    const card = async (action: "apply" | "undo") => {
        const requestId = crypto.randomUUID();

        app.customizations.submitting(
            id,
            owner(app),
            requestId,
            tab.client.id,
            tab.client.connection,
        );

        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: `apply ${JSON.stringify({ kind: "extension_group", file: spec.helper, action, summary: "words" })}`,
            requestId,
        });

        await until(() => app.approvals.forConversation(id)[0] !== undefined, "the card");

        const request = app.approvals.forConversation(id)[0]!;

        app.approvals.answer(request.id, { allow: false, by: "test", userId: owner(app).id });
        await (await app.harness.submission(submissionId, context))!.wait(context);

        return request.customization!.summary;
    };

    write(groupStore.beginGroup(dropIns, spec).folder, {
        "_words.ts": "export const w = 2;\n",
        "alpha.ts": storeModule("alpha", 2, "", true),
    });

    const apply = await card("apply");

    assert.match(apply, /^words\nOwned SQLite store — alpha\n/);
    assert.match(apply, /Tables: events v1 → v2 \(migrated\)/);
    assert.match(apply, /Owned SQLite store — beta\n[^]*Tables: events v1 \(unchanged\)/);

    // The same change, applied: the card of its Undo says that alpha's store goes back to its snapshot.
    const group = app.loader.readGroup(spec.helper);

    await app.loader.applyGroup(spec.helper, {
        consent: app.loader.groupConsent(group, "test"),
        binding: "test",
        still: () => {},
    });
    assert.equal(served(app, "alpha"), 2);
    // Then what each member's manifest says (design §2.3), by member.
    assert.match(
        await card("undo"),
        /^words\nUndo puts the owned store of alpha back to its snapshot from before this change: store writes saved since then are lost\.\nalpha\.ts · Manifest: /,
    );
});
