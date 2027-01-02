// The host loads exactly the bytes that it checked, and records an approval only after a version goes live (Astra
// round 3 of beta 5): an import of a file that changed since the check fails; a first version that fails records
// nothing, so a later save that reaches further waits for a card.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

const dataDir = join(root, "approval-bytes");
let app: Awaited<ReturnType<typeof openApp>> | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

const state = globalThis as {
    firstPause?: () => Promise<void>;
    secondPause?: () => Promise<void>;
    lastLabel?: number;
};

test("an own file that changes during a load is not imported: the version before stays", async () => {
    app = await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");
    const helper = join(folder, "waiter", "label.ts");
    const save = (version: number) => writeFileSync(helper, `export const label = ${version};\n`);

    mkdirSync(join(folder, "waiter"), { recursive: true });
    save(1);
    writeFileSync(
        join(folder, "waiter.ts"),
        `await (globalThis as any).firstPause?.();
const { label } = await import("./waiter/label.ts");
await (globalThis as any).secondPause?.();
export default (_h: any, web: any) => { (globalThis as any).lastLabel = label; web.route("GET", "label", () => ({ label })); };
`,
    );
    writeFileSync(
        join(folder, "waiter", "pocket.json"),
        JSON.stringify({ name: "waiter", api: 3, app: "wait" }),
    );

    const { activation } = await import("../src/server/extension-switches.ts");

    await app.setExtensionEnabled(owner(app), "waiter.ts", true);
    app.config.setExtensionEnabled("waiter.ts", true, activation(app, "waiter.ts", "wait#1"));
    app.config.setPiUpdates("wait#1", false);
    assert.equal(state.lastLabel, 1);

    const before = app.loader.runningVersion("waiter.ts");
    const first = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    state.firstPause = () => {
        first.resolve();

        return go.promise;
    };

    const loading = app.loader.reload("waiter.ts").then(
        () => "loaded",
        (error: Error) => error.message,
    );

    // The helper changes after the check and before its import, and goes back before the setup ends.
    await first.promise;
    save(2);
    state.secondPause = async () => save(1);
    go.resolve();

    assert.match(await loading, /changed since it was checked/);
    delete state.firstPause;
    delete state.secondPause;
    assert.equal(app.loader.runningVersion("waiter.ts"), before, "the version before runs");
    assert.equal(state.lastLabel, 1);
});

test("a first version that fails records nothing; a later save that reaches further waits for a card", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");

    mkdirSync(join(folder, "bad"), { recursive: true });
    writeFileSync(
        join(folder, "bad.ts"),
        'export default () => { throw new Error("setup failed"); };\n',
    );
    writeFileSync(join(folder, "bad", "pocket.json"), JSON.stringify({ name: "bad", api: 3 }));

    const before = app.config.approvalOf("bad.ts");

    await assert.rejects(app.setExtensionEnabled(owner(app), "bad.ts", true), /setup failed/);
    assert.equal(app.loader.runningVersion("bad.ts"), undefined);
    assert.deepEqual(app.config.approvalOf("bad.ts"), before, "nothing recorded");

    // A save opens a route to viewers: no reach was approved, so it waits for a card.
    writeFileSync(
        join(folder, "bad.ts"),
        'export default (_h: any, web: any) => { web.route("GET", "data", () => ({}), { access: "view" }); };\n',
    );
    await assert.rejects(app.loader.reload("bad.ts"), /no reach of it was approved yet/);
    assert.equal(app.loader.runningVersion("bad.ts"), undefined);
    assert.equal(app.config.approvedReach("bad.ts"), undefined);
});

test("with no approved baseline, a module that asks for no power still waits for its first card (Neon round 3)", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");

    mkdirSync(join(folder, "empty"), { recursive: true });
    writeFileSync(
        join(folder, "empty.ts"),
        'export default (_h: any, web: any) => { web.route("GET", "pub", () => ({ ok: 1 }), { access: "view" }); };\n',
    );
    writeFileSync(join(folder, "empty", "pocket.json"), JSON.stringify({ name: "empty", api: 3 }));
    app.config.setExtensionEnabled("empty.ts", true);
    app.config.setApprovedDigest("empty.ts", "stale-digest", undefined);
    assert.equal(app.config.approvedPowers("empty.ts"), undefined);
    assert.equal(app.customizations.holdSave("empty.ts", "save"), "empty");
});

test("a turn-on that a newer save overtakes answers 409, and nothing of it is approved (Neon round 3)", async () => {
    app ??= await openApp(scriptedModel(), dataDir);
    app.loader.watch();

    const folder = join(dataDir, "extensions");
    const gate = globalThis as { raceGate?: () => Promise<void> };
    const entered = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    gate.raceGate = () => {
        entered.resolve();

        return go.promise;
    };

    writeFileSync(
        join(folder, "race.ts"),
        'export default async (_h: any, web: any) => { await (globalThis as any).raceGate?.(); web.route("GET", "v", () => 1); };\n',
    );

    const turning = app.setExtensionEnabled(owner(app), "race.ts", true).then(
        () => "on",
        (error: Error) => error.message,
    );

    await entered.promise;
    writeFileSync(
        join(folder, "race.ts"),
        'export default (_h: any, web: any) => { web.route("GET", "v", () => 2, { access: "view" }); };\n',
    );
    go.resolve();
    assert.match(await turning, /changed on disk while it turned on, so nothing went live/);
    delete gate.raceGate;
    assert.equal(app.config.approvedDigest("race.ts"), undefined, "nothing approved");
    assert.equal(app.config.approvedReach("race.ts"), undefined);
});
