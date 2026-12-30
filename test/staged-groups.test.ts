/** Source transactions only. No simulated owner or approval. The real loader supplies the set and final host checks. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    truncateSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { documentImports, stagedEntry } from "../src/server/extension-document-imports.ts";
import { MAX_FILE_BYTES } from "../src/server/extension-web.ts";
import {
    beginStage,
    putLive,
    readStage,
    readUndo,
    recoverStages,
} from "../src/server/staged-dropins.ts";
import {
    beginGroup,
    checkGroup,
    groupKey,
    groupSpec,
    putGroup,
    readGroup,
    recoverGroups,
    type GroupSpec,
} from "../src/server/staged-groups.ts";

const spec: GroupSpec = { helper: "_shared.js", members: ["a.ts", "b.ts"] };

const hostCheck = () => {};

const helper = (version: number) => `export const value = ${version};`;
const entry = (name: string, version: number) =>
    `import { value } from "./_shared.js"; export default () => "${name}-${version}-" + value;`;
const text = (root: string, path: string) => readFileSync(join(root, path), "utf8");

const save = (root: string, path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
};

function fixture(t: TestContext) {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "staged-group-")));
    const group = join(dir, ".staged", ".groups", spec.helper);

    t.after(() => rmSync(dir, { recursive: true, force: true }));
    save(dir, spec.helper, helper(1));
    save(dir, "_other.ts", "export const other = 1;");
    save(dir, "a.ts", entry("a", 1));
    save(dir, "b.ts", entry("b", 1));
    save(dir, "c.ts", "export default 3;");
    save(dir, "a/index.js", "export default 1;");
    save(dir, "b/old.css", "body{}");
    save(dir, "a/notes.log", "not part of a version");

    const edit = (version = 2) => {
        const { folder } = beginGroup(dir, spec);

        save(folder, spec.helper, helper(version));
        save(folder, "a.ts", entry("a", version));
        save(folder, "b.ts", entry("b", version));

        return folder;
    };

    const check = (version: number) => {
        assert.equal(text(dir, spec.helper), helper(version));
        assert.equal(text(dir, "a.ts"), entry("a", version));
        assert.equal(text(dir, "b.ts"), entry("b", version));
        assert.equal(text(dir, "c.ts"), "export default 3;");
        assert.equal(text(dir, "a/notes.log"), "not part of a version");
    };

    const choose = (undo = false) => putGroup(dir, readGroup(dir, spec, undo), hostCheck);

    return { dir, group, edit, check, choose };
}

test("one named helper, both consumers and browser sources use the same proposal; one guarded Undo", async (t) => {
    const { dir, edit, check } = fixture(t);

    chmodSync(join(dir, spec.helper), 0o640);

    const draft = edit();

    save(draft, "a/index.js", "export default 2;");
    save(draft, "a.browser.js", "export default 2;");
    save(draft, "b/sub/new.css", "b{}");
    unlinkSync(join(draft, "b/old.css"));
    assert.ok(!existsSync(join(draft, "_other.ts")));
    assert.deepEqual(groupSpec(dir, spec.helper), spec);

    const group = readGroup(dir, spec);
    const stop = documentImports(
        dir,
        () => {},
        () => {},
    );

    try {
        assert.equal(group.version, readGroup(dir, spec).version);
        assert.deepEqual(
            group.stages.map((stage) => stage.changes),
            [
                ["a.browser.js", "a.ts", "a/index.js"],
                ["b.ts", "b/old.css", "b/sub/new.css"],
            ],
        );

        for (const stage of group.stages) {
            assert.notEqual(stage.sharedDigests[spec.helper], group.baseShared[spec.helper]);
            assert.equal(stage.sharedDigests["_other.ts"], group.baseShared["_other.ts"]);
            assert.ok(!stage.files.has(spec.helper));
            assert.ok(!stage.files.has("c.ts"));

            const source = stagedEntry(dir, stage.file, randomUUID(), stage.files, stage.shared);

            try {
                assert.equal((await import(source.url)).default(), `${stage.file[0]}-2-2`);
                assert.ok(source.used.has(spec.helper));
            } finally {
                source.stop();
            }
        }
    } finally {
        stop();
    }

    check(1);
    let calls = 0;
    const put = putGroup(dir, group, () => {
        check(1);
        calls++;
    });

    assert.equal(calls, 1);
    check(2);
    put.done();
    assert.equal(text(dir, "b/sub/new.css"), "b{}");
    assert.ok(!existsSync(join(dir, "b/old.css")));
    assert.ok(!existsSync(draft));
    assert.deepEqual(groupSpec(dir, spec.helper, true), spec);

    if (process.platform !== "win32") {
        assert.equal(statSync(join(dir, spec.helper)).mode & 0o777, 0o640);
    }

    const undo = readGroup(dir, spec, true);

    assert.notEqual(undo.version, group.version);
    assert.equal(undo.appliedVersion, group.version);
    assert.deepEqual(undo.baseShared, group.stages[0]!.sharedDigests);
    assert.deepEqual(undo.stages[0]!.sharedDigests, group.baseShared);
    putGroup(dir, undo, hostCheck).done();
    check(1);
    assert.ok(!existsSync(join(dir, "b/sub/new.css")));
    assert.ok(!existsSync(join(dir, "a.browser.js")));
    assert.equal(text(dir, "b/old.css"), "body{}");
    assert.equal(text(dir, "a/index.js"), "export default 1;");
    assert.throws(() => readGroup(dir, spec, true));
    assert.deepEqual(recoverGroups(dir), { messages: [], blocked: [] });
});

const explicit = (members: string[], helpers: string[]): GroupSpec => ({
    helper: groupKey(members, helpers),
    members,
    helpers,
});

test("explicit independent roots have one stable slot and tagged private files, not an implicit helper change", (t) => {
    const { dir, check } = fixture(t);
    const pair = explicit(["a.ts", "c.ts"], []);
    const { folder } = beginGroup(dir, pair);

    assert.match(pair.helper, /^g-[a-f0-9]{64}$/);
    assert.deepEqual(groupSpec(dir, pair.helper), pair);
    assert.throws(() => readGroup(dir, pair), /no changes/);
    assert.throws(() => beginStage(dir, "c.ts"), /pending/);
    assert.throws(() => beginGroup(dir, spec), /pending/);
    save(folder, "c.ts", "export default 42;");
    save(folder, "a/new.css", "body{}");
    unlinkSync(join(folder, "a/index.js"));
    save(folder, "_extra.js", helper(3));
    assert.throws(() => readGroup(dir, pair));
    unlinkSync(join(folder, "_extra.js"));

    const change = readGroup(dir, pair);

    assert.equal(change.schema, "group-2");
    assert.deepEqual(change.states.find((row) => row.path === "a/new.css")?.before, {
        kind: "absent",
    });
    assert.deepEqual(change.states.find((row) => row.path === "a/index.js")?.after, {
        kind: "absent",
    });
    assert.deepEqual(change.baseShared, change.stages[0]!.sharedDigests);
    assert.throws(() => checkGroup(dir, { ...change, states: [] }));
    assert.throws(() => putGroup(dir, { ...change, id: randomUUID() }, hostCheck));
    putGroup(dir, change, hostCheck).done();
    assert.equal(text(dir, "c.ts"), "export default 42;");
    assert.ok(!existsSync(join(dir, "a/index.js")));

    const undo = readGroup(dir, pair, true);

    assert.equal(undo.reverses, change.id);
    assert.notEqual(undo.id, change.id);
    putGroup(dir, undo, hostCheck).done();
    check(1);
    assert.equal(text(dir, "a/index.js"), "export default 1;");
    assert.ok(!existsSync(join(dir, "a/new.css")));
});

test("one consumer changes a transitive helper pair; Undo removes only the unchanged creation", (t) => {
    const { dir } = fixture(t);
    const graph = explicit(["c.ts"], ["_new.js", "_other.ts"]);
    const { folder, files } = beginGroup(dir, graph);

    assert.deepEqual(files, ["_other.ts", "c.ts"]);
    assert.deepEqual(groupSpec(dir, graph.helper), graph);
    assert.throws(() => readGroup(dir, graph));
    save(folder, "c.ts", 'import "./_other.ts"; export default 5;');
    save(folder, "_new.js", helper(2));
    assert.throws(() => readGroup(dir, graph), /has not changed/);
    unlinkSync(join(folder, "_other.ts"));
    assert.throws(() => readGroup(dir, graph));
    save(folder, "_other.ts", 'export {value as other} from "./_new.js";');

    const change = readGroup(dir, graph);
    const created = change.states.find((row) => row.path === "_new.js");

    assert.deepEqual(created?.before, { kind: "absent" });
    assert.deepEqual(created?.after, {
        kind: "present",
        digest: change.stages[0]!.sharedDigests["_new.js"],
    });
    assert.ok(!existsSync(join(dir, "_new.js")));
    save(dir, "_new.js", helper(2)); // Even the proposed bytes are not an absent target.
    assert.throws(() => putGroup(dir, change, hostCheck));
    unlinkSync(join(dir, "_new.js"));
    putGroup(dir, change, hostCheck).done();
    assert.equal(text(dir, "_new.js"), helper(2));

    const undo = readGroup(dir, graph, true);

    assert.equal(undo.reverses, change.id);
    assert.deepEqual(undo.states.find((row) => row.path === "_new.js")?.after, { kind: "absent" });
    assert.throws(() => putGroup(dir, { ...undo, reverses: randomUUID() }, hostCheck));
    save(dir, "_new.js", helper(9));
    assert.throws(() => putGroup(dir, undo, hostCheck));
    assert.equal(text(dir, "_new.js"), helper(9));
    save(dir, "_new.js", helper(2));
    putGroup(dir, undo, hostCheck).done();
    assert.ok(!existsSync(join(dir, "_new.js")));
    assert.equal(text(dir, "_other.ts"), "export const other = 1;");
    assert.equal(text(dir, "c.ts"), "export default 3;");
    assert.throws(() => readGroup(dir, graph, true));
});

test("the draft and an interrupted group reserve all named paths, even absent helpers", (t) => {
    const { dir } = fixture(t);
    const one = explicit(["c.ts"], ["_fresh.ts"]);
    const { folder } = beginGroup(dir, one);
    const other = explicit(["a.ts"], ["_FRESH.ts"]);

    assert.throws(() => beginGroup(dir, other), /pending/);
    assert.throws(() => beginStage(dir, "c.ts"), /pending/);
    save(folder, "c.ts", 'export { value as default } from "./_fresh.ts";');
    save(folder, "_fresh.ts", helper(8));
    const forward = readGroup(dir, one);

    putGroup(dir, forward, hostCheck);
    assert.throws(() => beginGroup(dir, other), { groupBlocked: true });
    assert.deepEqual(recoverGroups(dir).blocked, []);
    assert.ok(!existsSync(join(dir, "_fresh.ts")));
    assert.equal(text(dir, "c.ts"), "export default 3;");
    putGroup(dir, forward, hostCheck).done();
    const undo = readGroup(dir, one, true);

    putGroup(dir, undo, hostCheck);
    assert.ok(!existsSync(join(dir, "_fresh.ts")));
    assert.deepEqual(recoverGroups(dir).blocked, []);
    assert.equal(text(dir, "_fresh.ts"), helper(8));
    assert.deepEqual(readGroup(dir, one, true), undo);
    putGroup(dir, undo, hostCheck);
    save(dir, "_fresh.ts", "independent save");
    assert.deepEqual(recoverGroups(dir).blocked, one.members);
    assert.equal(text(dir, "_fresh.ts"), "independent save");
});

test("reject unbound sets, case aliases, links, cross-root imports and helpers outside the manifest", (t) => {
    const { dir } = fixture(t);

    for (const paths of [
        ["c.ts"],
        ["../_x.ts"],
        ["_x.d.ts"],
        ["_x.ts", "_x.ts"],
        ["_Z.ts", "_z.ts"],
        ["_z.ts", "_a.ts"],
        ["_q?.js"],
    ]) {
        assert.throws(() => explicit(["a.ts"], paths));
    }

    assert.throws(() => explicit(["c.ts"], []));
    assert.throws(() => explicit(["a.ts", "a.ts"], []));
    assert.throws(() => beginGroup(dir, explicit(["c.ts"], ["_OTHER.ts"])));
    const one = explicit(["c.ts"], ["_other.ts"]);

    assert.throws(() => beginGroup(dir, { ...one, helpers: ["_different.ts"] }));
    mkdirSync(join(dir, ".staged/C/applying"), { recursive: true });
    assert.throws(() => beginGroup(dir, one), /incomplete/);
    renameSync(join(dir, ".staged/C"), join(dir, "aside"));
    const { folder } = beginGroup(dir, one);

    unlinkSync(join(folder, "_other.ts"));
    linkSync(join(dir, "_other.ts"), join(folder, "_other.ts"));
    assert.throws(() => readGroup(dir, one), { module: "_other.ts" });
    unlinkSync(join(folder, "_other.ts"));
    save(folder, "_other.ts", 'import "./a.ts";');
    assert.throws(() => readGroup(dir, one), { module: "_other.ts" });
    save(folder, "_other.ts", helper(3));
    save(folder, "c.ts", 'import "file:///private/not-for-display";');
    assert.throws(
        () => readGroup(dir, one),
        (error: Error) => error.message.includes("c.ts") && !error.message.includes("private"),
    );
    save(folder, "c.ts", 'import "./_other.ts";');
    const change = readGroup(dir, one);

    putGroup(dir, change, hostCheck).done();
    assert.equal(text(dir, "_other.ts"), helper(3));
    putGroup(dir, readGroup(dir, one, true), hostCheck).done();
    assert.equal(text(dir, "_other.ts"), "export const other = 1;");
});

test("unknown schema, mismatched tagged states or damaged Undo provenance quarantine before any restore", (t) => {
    for (const damage of ["schema", "states", "prior"]) {
        const { dir } = fixture(t);
        const one = explicit(["c.ts"], ["_new.js"]);
        const { folder } = beginGroup(dir, one);
        const root = dirname(dirname(folder));

        save(folder, "_new.js", helper(7));
        save(folder, "c.ts", 'export { value as default } from "./_new.js";');
        putGroup(dir, readGroup(dir, one), hostCheck).done();
        putGroup(dir, readGroup(dir, one, true), hostCheck);
        const where = join(root, damage === "prior" ? "applied" : "applying");
        const record = JSON.parse(text(where, "change.json"));

        if (damage === "schema") {
            record.schema = "group-3";
        } else if (damage === "states") {
            record.states = [];
        } else {
            record.transaction = randomUUID();
        }

        const encoded = JSON.stringify(record);

        save(where, "change.json", encoded);
        save(where, "seal", createHash("sha256").update(encoded).digest("hex"));
        assert.deepEqual(recoverGroups(dir).blocked, one.members);
        assert.equal(text(dir, "c.ts"), "export default 3;");
        assert.ok(!existsSync(join(dir, "_new.js")));
    }
});

test("a schema 1 journal can still recover or supply an exact Undo", (t) => {
    const hash = (data: string) => createHash("sha256").update(data).digest("hex");

    for (const slot of ["applying", "applied"]) {
        const { dir, group, check } = fixture(t);
        const area = join(group, slot);
        const digests = (paths: string[]) =>
            Object.fromEntries(paths.map((path) => [path, hash(text(dir, path))]));
        const own = {
            "a.ts": digests(["a.ts", "a/index.js"]),
            "b.ts": digests(["b.ts", "b/old.css"]),
        };
        const shared = digests(["_other.ts", spec.helper]);
        const before = { own, shared };
        const after = { own, shared: { ...shared, [spec.helper]: hash(helper(2)) } };
        const id = randomUUID();
        const transaction = randomUUID();
        const version = hash(
            JSON.stringify(["group-1", spec.helper, spec.members, id, false, before, after]),
        );
        const encoded = JSON.stringify({
            schema: 1,
            id,
            ...spec,
            before,
            after,
            undo: false,
            version,
            transaction,
        });

        for (const path of [
            spec.helper,
            ...Object.keys(own["a.ts"]),
            ...Object.keys(own["b.ts"]),
        ]) {
            save(area, `files/${path}`, text(dir, path));
        }

        save(area, "change.json", encoded);
        save(area, "seal", hash(encoded));
        save(dir, spec.helper, helper(2));

        if (slot === "applying") {
            mkdirSync(join(area, "new"));
            mkdirSync(join(area, "removed"));
            save(
                dir,
                `.staged/.group-${hash(spec.helper)}.json`,
                JSON.stringify({ ...spec, transaction }),
            );
            assert.deepEqual(recoverGroups(dir).blocked, []);
        } else {
            const undo = readGroup(dir, spec, true);

            assert.equal(undo.appliedVersion, version);
            putGroup(dir, undo, hostCheck).done();
        }

        check(1);
    }
});

test("one unchanged member still participates; saved membership survives changed imports", (t) => {
    const { dir } = fixture(t);
    const { folder } = beginGroup(dir, spec);

    assert.throws(() => readGroup(dir, spec), /has not changed/);
    save(folder, spec.helper, helper(2));
    save(folder, "a.ts", "export default 4;");

    const edit = readGroup(dir, spec);

    assert.deepEqual(edit.stages[1]!.changes, []);
    putGroup(dir, edit, hostCheck).done();
    assert.deepEqual(groupSpec(dir, spec.helper, true), spec);
    assert.throws(() => readGroup(dir, { ...spec, members: ["b.ts", "c.ts"] }, true));
    assert.equal(
        readGroup(dir, spec, true).stages[0]!.files.get("a.ts")!.toString(),
        entry("a", 1),
    );
});

test("live, draft, untouched shared inputs and memory drift stop the delayed decision and Undo", (t) => {
    const { dir, edit, check, choose } = fixture(t);
    const draft = edit();
    const group = readGroup(dir, spec);

    for (const [root, path] of [
        [dir, spec.helper],
        [dir, "_other.ts"],
        [dir, "a/index.js"],
        [draft, "b.ts"],
        [draft, spec.helper],
    ] as const) {
        const before = text(root, path);

        save(root, path, "different");
        assert.throws(() => checkGroup(dir, group));
        assert.throws(() => putGroup(dir, group, hostCheck));
        save(root, path, before);
        check(1);
    }

    save(dir, "_new.ts", "export const x = 1;");
    assert.throws(() => readGroup(dir, spec));
    unlinkSync(join(dir, "_new.ts"));
    group.stages[0]!.files.get("a.ts")!.fill(0);
    assert.throws(() => putGroup(dir, group, hostCheck));
    choose().done();
    check(2);

    const undo = readGroup(dir, spec, true);

    unlinkSync(join(dir, "_other.ts"));
    assert.throws(() => putGroup(dir, undo, hostCheck));
    save(dir, "_other.ts", "export const other = 1;");
    save(dir, "b.ts", "later");
    assert.throws(() => readGroup(dir, spec, true));
    assert.equal(text(dir, "b.ts"), "later");
});

test("precommit refusal, host compensation and later rejection leave the previous Undo and draft", (t) => {
    const { dir, group, edit, check, choose } = fixture(t);

    edit();
    assert.throws(
        () =>
            putGroup(dir, readGroup(dir, spec), () => {
                assert.ok(existsSync(join(group, "applying", "files", "b.ts")));

                throw new Error("selection changed");
            }),
        /selection changed/,
    );
    check(1);
    assert.ok(!existsSync(join(group, "applying")));
    const earlier = choose();

    earlier.takeBack();
    check(1);
    const next = choose();

    assert.throws(() => earlier.takeBack());
    check(2);
    next.done();
    const prior = readGroup(dir, spec, true);
    const draft = edit(3);

    choose().takeBack();
    check(2);
    assert.equal(text(draft, "a.ts"), entry("a", 3));
    renameSync(dirname(draft), join(dir, "aside"));
    assert.equal(readGroup(dir, spec, true).version, prior.version);
    choose(true).done();
    check(1);
});

test("failed final rename can still compensate, including the previous Undo slot", (t) => {
    const { dir, group, check, edit, choose } = fixture(t);

    edit();
    choose().done();

    const undo = readGroup(dir, spec, true);
    const put = putGroup(dir, undo, hostCheck);
    const rename = fs.renameSync;

    t.mock.method(fs, "renameSync", (from: string, to: string) => {
        if (from === join(group, "applying") && to === join(group, "applied")) {
            throw new Error("rename failed");
        }

        rename(from, to);
    });
    syncBuiltinESMExports();

    try {
        assert.throws(put.done, /rename failed/);
        assert.ok(existsSync(join(group, "previous")));
        put.takeBack();
    } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
    }

    check(2);
    assert.deepEqual(undo, readGroup(dir, spec, true));
    assert.deepEqual(recoverGroups(dir).blocked, []);
});

test("a changed previous backup is neither used for Undo nor erased by a failed replacement", (t) => {
    const { group, edit, check, choose } = fixture(t);

    edit();
    choose().done();
    save(group, "applied/files/b.ts", "a later edit");
    assert.throws(() => choose(true));
    edit(3);
    const next = choose();

    assert.throws(next.done);
    next.takeBack();
    check(2);
    assert.equal(text(group, "applied/files/b.ts"), "a later edit");
});

test("the loader can distinguish drift before a choice from a stranded write", (t) => {
    const { dir, edit } = fixture(t);

    edit();
    const group = readGroup(dir, spec);

    save(dir, "b.ts", "independent edit");
    assert.throws(
        () => putGroup(dir, group, hostCheck),
        (error) => !(error as { groupBlocked?: boolean }).groupBlocked,
    );
    save(dir, "b.ts", entry("b", 1));
    assert.throws(
        () =>
            putGroup(dir, group, () => {
                save(dir, "b.ts", "later edit");
            }),
        { groupBlocked: true },
    );
    assert.equal(text(dir, "b.ts"), "later edit");
    assert.deepEqual(recoverGroups(dir).blocked, spec.members);
});

test("a failure installing an added browser file compensates earlier writes, including a deletion", (t) => {
    const { dir, edit, check, choose } = fixture(t);
    const draft = edit();

    save(dir, "b/blocked", "not a directory");
    unlinkSync(join(draft, "b/old.css"));
    save(draft, "b/blocked/index.js", "export default 1;");
    assert.throws(() => choose());
    check(1);
    assert.equal(text(dir, "b/old.css"), "body{}");
    assert.equal(text(dir, "b/blocked"), "not a directory");
    assert.deepEqual(recoverGroups(dir), { messages: [], blocked: [] });
});

test("simulated interruption halfway through Apply and Undo: recovery is repeatable; previous Undo survives", (t) => {
    const { dir, group, edit, check, choose } = fixture(t);
    const draft = edit();

    choose();
    // Reconstruct the exact disk prefix just before the last entry rename, including the unconsumed write.
    const written = createHash("sha256").update("b.ts").digest("hex");

    renameSync(join(dir, "b.ts"), join(group, "applying/new", written));
    save(dir, "b.ts", entry("b", 1));
    assert.deepEqual(
        recoverStages(dir, () => assert.fail()),
        [],
    );
    const recovery = recoverGroups(dir);

    assert.deepEqual(recovery.blocked, []);
    assert.equal(recovery.messages.length, 1);
    assert.deepEqual(recoverGroups(dir).messages, []);
    check(1);
    assert.ok(existsSync(draft));
    choose().done();
    const undo = readGroup(dir, spec, true);

    choose(true);
    renameSync(join(group, "applied"), join(group, "previous"));
    assert.deepEqual(recoverGroups(dir).blocked, []);
    check(2);
    assert.equal(readGroup(dir, spec, true).version, undo.version);
});

test("a later change, deletion, link, changed backup or damaged journal isolates only this group", (t) => {
    for (const damage of [
        "newer",
        "deleted",
        "link",
        "backup",
        "journal",
        "shared",
        "parent",
        "moved journal",
        "marker",
    ]) {
        const { dir, group, edit, choose } = fixture(t);
        const draft = edit();

        save(draft, "a/index.js", "export default 2;");
        const pending = choose();

        if (damage === "newer") {
            save(dir, "b.ts", "own later save");
        } else if (damage === "deleted") {
            unlinkSync(join(dir, "b.ts"));
        } else if (damage === "link") {
            unlinkSync(join(dir, "b.ts"));
            linkSync(join(dir, "c.ts"), join(dir, "b.ts"));
        } else if (damage === "backup") {
            save(group, "applying/files/a.ts", "different backup");
        } else if (damage === "journal") {
            save(group, "applying/change.json", "{");
        } else if (damage === "moved journal") {
            renameSync(join(group, "applying"), join(group, "aside"));
            symlinkSync(join(group, "aside"), join(group, "applying"), "junction");
        } else if (damage === "marker") {
            const key = createHash("sha256").update(spec.helper).digest("hex");

            save(dir, `.staged/.group-${key}.json`, "{");
        } else if (damage === "shared") {
            save(dir, "_other.ts", "later helper");
        } else {
            renameSync(join(dir, "a"), join(dir, "moved"));
            symlinkSync(join(dir, "moved"), join(dir, "a"), "junction");
        }

        assert.throws(() => pending.takeBack(), { groupBlocked: true });
        assert.deepEqual(recoverGroups(dir).blocked, spec.members);
        assert.equal(text(dir, "a.ts"), entry("a", 2));
        assert.equal(text(dir, spec.helper), helper(2));
        assert.equal(text(dir, "c.ts"), "export default 3;");
        assert.ok(existsSync(join(group, "applying")));

        if (damage === "deleted") {
            assert.ok(!existsSync(join(dir, "b.ts")));
        } else if (damage === "newer") {
            assert.equal(text(dir, "b.ts"), "own later save");
        }
    }
});

test("a lost group directory cannot hide a cut-off change or block an unrelated drop-in", (t) => {
    const { dir, group, edit, choose } = fixture(t);

    edit();
    choose();
    renameSync(group, join(dir, "aside"));
    assert.deepEqual(recoverGroups(dir).blocked, spec.members);
    assert.throws(() => beginStage(dir, "a.ts"), { groupBlocked: true });
    assert.ok(beginStage(dir, "c.ts").files.includes("c.ts"));
    renameSync(join(dir, "aside"), group);
    assert.deepEqual(recoverGroups(dir).blocked, []);
});

test("no other helpers initially: adding one blocks the original draft and a later Undo", (t) => {
    const { dir } = fixture(t);
    const named = { ...spec, helper: "_value.ts" };

    unlinkSync(join(dir, "_other.ts"));
    renameSync(join(dir, spec.helper), join(dir, named.helper));

    for (const file of spec.members) {
        save(dir, file, text(dir, file).replace(spec.helper, named.helper));
    }

    const { folder } = beginGroup(dir, named);

    save(folder, named.helper, helper(2));
    const only = readGroup(dir, named);

    assert.deepEqual(
        only.stages.map((stage) => stage.changes),
        [[], []],
    );
    save(dir, "_extra.ts", helper(3));
    assert.throws(() => putGroup(dir, only, hostCheck));
    unlinkSync(join(dir, "_extra.ts"));
    putGroup(dir, only, hostCheck).done();
    save(dir, "_extra.ts", helper(4));
    assert.throws(() => readGroup(dir, named, true));
    assert.equal(text(dir, named.helper), helper(2));
});

test("only competing stages conflict, in both directions; old journals and independent edits survive", (t) => {
    const { dir, edit, choose } = fixture(t);
    const individual = beginStage(dir, "a.ts").folder;

    save(individual, "a.ts", entry("a", 3));
    assert.throws(() => beginGroup(dir, spec), /pending/);
    const stage = readStage(dir, "a.ts");

    putLive(dir, stage).done();
    const prior = readUndo(dir, "a.ts");
    const untouched = beginStage(dir, "b.ts").folder;
    const independent = beginStage(dir, "c.ts").folder;

    save(independent, "c.ts", "export default 7;");
    edit();
    assert.throws(() => beginStage(dir, "a.ts"), /pending/);
    assert.throws(() => putLive(dir, prior), /pending/);
    assert.throws(
        () => beginGroup(dir, { helper: "_other.ts", members: ["b.ts", "c.ts"] }),
        /pending/,
    );
    save(untouched, "b.ts", entry("b", 5));
    assert.throws(() => choose(), /pending/);
    save(untouched, "b.ts", entry("b", 1));
    putLive(dir, readStage(dir, "c.ts")).done();
    choose().done();
    assert.throws(() => readUndo(dir, "a.ts"), /Shared helpers changed/);
    choose(true).done();
    assert.deepEqual(readUndo(dir, "a.ts"), prior);
    assert.equal(text(dir, "c.ts"), "export default 7;");
});

test("refuse ambiguous groups, gallery, links, protected and foreign files, missing entries and oversize", (t) => {
    const { dir, edit, check } = fixture(t);

    for (const members of [
        ["a.ts"],
        ["a.ts", "a.ts"],
        ["b.ts", "a.ts"],
        ["A.ts", "a.ts"],
        ["a.ts", "guard.ts"],
        ["a.ts", "z.ts"],
        ["../a.ts", "b.ts"],
    ]) {
        assert.throws(() => beginGroup(dir, { ...spec, members }));
    }

    for (const name of [
        "a.ts",
        "_shared.test.ts",
        "_pocket.d.ts",
        "../_shared.js",
        "_unknown.ts",
    ]) {
        assert.throws(() => beginGroup(dir, { ...spec, helper: name }));
    }

    save(dir, "b.gallery.json", "{}");
    assert.throws(() => beginGroup(dir, spec));
    unlinkSync(join(dir, "b.gallery.json"));
    linkSync(join(dir, spec.helper), join(dir, "linked"));
    assert.throws(() => beginGroup(dir, spec));
    unlinkSync(join(dir, "linked"));
    save(dir, "a.peer.ts", "export default 7;");
    const draft = edit();

    for (const name of [
        "a.peer.js",
        "a.peer.ts",
        "a.gallery.json",
        "_other.ts",
        "c.ts",
        "a/log.txt",
        "a/.key",
        "a/node_modules/other.js",
    ]) {
        save(draft, name, "not part of the group");
        assert.throws(() => readGroup(dir, spec));
        unlinkSync(join(draft, name));
    }

    rmSync(join(draft, "a/node_modules"), { recursive: true });
    unlinkSync(join(draft, "a.ts"));
    assert.throws(() => readGroup(dir, spec));
    linkSync(join(dir, "a.ts"), join(draft, "a.ts"));
    assert.throws(() => readGroup(dir, spec));
    unlinkSync(join(draft, "a.ts"));
    save(draft, "a.ts", `import "./b.ts";`);
    assert.throws(() => readGroup(dir, spec));
    save(draft, "a.ts", entry("a", 2));
    truncateSync(join(draft, spec.helper), MAX_FILE_BYTES + 1);
    assert.throws(() => readGroup(dir, spec));
    unlinkSync(join(draft, spec.helper));
    assert.throws(() => readGroup(dir, spec));
    check(1);
});
