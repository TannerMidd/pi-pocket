// Changes: Pi's edits from its tool calls, and a repository's uncommitted changes with their diffs.
import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { changesIn } from "../src/server/changes.ts";

/** The model edits one file and writes another, as asked. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("done")]);
    }

    if (text.endsWith("edit it")) {
        return fauxAssistantMessage(
            [fauxToolCall("edit", { path: "keep.txt", edits: [{ oldText: "b", newText: "c" }] })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("write notes")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "notes/todo.md", content: "- one\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("write outside")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "../outside.txt", content: "x\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("script it")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("codemode", {
                    code: 'await tools.write({ path: "scripted.txt", content: "x\\n" });\nawait tools.write({ path: "../scripted-outside.txt", content: "y\\n" });',
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;
const repo = join(root, "repo");
const gitIn = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

before(async () => {
    mkdirSync(repo, { recursive: true });
    gitIn("init", "-q");
    gitIn("config", "user.email", "t@example.com");
    gitIn("config", "user.name", "T");
    writeFileSync(join(repo, "keep.txt"), "a\nb\n");
    writeFileSync(join(repo, "other.txt"), "untouched by Pi\n");
    gitIn("add", "-A");
    gitIn("commit", "-qm", "init");
    app = await openApp(scriptedModel(route));
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("a session's changes list git's uncommitted files, mark Pi's, and give each file's diff", async () => {
    const id = await newSession(app, repo);

    await say(app, id, "edit it");
    await say(app, id, "write notes");
    await say(app, id, "write outside");
    writeFileSync(join(repo, "other.txt"), "changed by a person\n");

    const changes = await app.workspace.changes(id, owner(app));

    assert.equal(changes.repo?.root, realpathSync(repo));
    assert.match(changes.repo?.branch ?? "", /^(main|master)$/);
    assert.deepEqual(
        changes.files.map(({ path, kind, added, removed, byPi }) => ({
            path,
            kind,
            added,
            removed,
            byPi,
        })),
        [
            { path: "keep.txt", kind: "modified", added: 1, removed: 1, byPi: true },
            { path: "other.txt", kind: "modified", added: 1, removed: 1, byPi: false },
            {
                path: "notes/todo.md",
                kind: "new",
                added: 1,
                removed: 0,
                byPi: true,
            },
        ],
    );
    assert.deepEqual(
        changes.piOnly.map((each) => each.path),
        ["../outside.txt"],
        "outside the repository, only Pi's list has it",
    );

    assert.match(await app.workspace.changeDiff(id, owner(app), "keep.txt"), /^-b\n\+c$/m);
    assert.match(await app.workspace.changeDiff(id, owner(app), "notes/todo.md"), /^\+- one$/m);
    await assert.rejects(app.workspace.changeDiff(id, owner(app), "../outside.txt"), {
        status: 404,
    });
    await assert.rejects(app.workspace.changeDiff(id, owner(app), "/etc/passwd"), { status: 404 });
    await assert.rejects(app.workspace.changeDiff(id, owner(app), "README.md"), {
        status: 404,
        message: /no uncommitted changes/,
    });
    const viewer = app.config.addUser("Vee", "viewer").user;

    await assert.rejects(app.workspace.changes(id, viewer), { status: 403 });

    // A same-line-count rewrite still changes its version, so the browser reads the new diff.
    const versionOf = async (path: string) =>
        (await app.workspace.changes(id, owner(app))).files.find((file) => file.path === path)
            ?.version;
    const before = await versionOf("notes/todo.md");

    assert.ok(before);
    writeFileSync(join(repo, "notes/todo.md"), "- two, and longer\n");
    assert.notEqual(await versionOf("notes/todo.md"), before);
});

test("diffs read the same whatever a person's git config says", async () => {
    const id = await newSession(app, repo);

    writeFileSync(join(repo, "fresh.txt"), "new\n");
    gitIn("config", "diff.mnemonicPrefix", "true");
    gitIn("config", "color.diff", "always");

    try {
        const changed = await app.workspace.changeDiff(id, owner(app), "other.txt");
        const added = await app.workspace.changeDiff(id, owner(app), "fresh.txt");

        assert.match(changed, /^diff --git a\/other\.txt b\/other\.txt$/m);
        assert.match(added, /^\+\+\+ b\/fresh\.txt$/m);
        assert.ok(!`${changed}${added}`.includes("\u001b"), "no colors");
    } finally {
        gitIn("config", "--unset", "diff.mnemonicPrefix");
        gitIn("config", "--unset", "color.diff");
        rmSync(join(repo, "fresh.txt"));
    }
});

test("files a codemode script wrote are Pi's too, shown at the reply that ran it", async () => {
    const id = await newSession(app, repo);

    await say(app, id, "script it");
    const changes = await app.workspace.changes(id, owner(app));

    assert.equal(changes.files.find((file) => file.path === "scripted.txt")?.byPi, true);
    assert.equal(changes.more, 0);
    const [outside] = changes.piOnly.filter((each) => each.path === "../scripted-outside.txt");

    assert.equal((await app.transcripts.fullEntry(id, outside!.entryId))?.kind, "assistant");
});

/** A repository of its own, with one commit of `files`. */
function repository(name: string, files: Record<string, string>): string {
    const folder = join(root, name);

    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(folder, path, ".."), { recursive: true });
        writeFileSync(join(folder, path), text);
    }

    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
            cwd: folder,
        });

    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");

    return folder;
}

test("someone invited to one session sees the changes in its folder, not the rest of the repository", async () => {
    const shared = repository("shared", {
        "public/page.txt": "hello\n",
        "private/notes.txt": "notes\n",
    });

    writeFileSync(join(shared, "public", "page.txt"), "hello again\n");
    writeFileSync(join(shared, "private", "secret.txt"), "the secret\n");
    const id = await newSession(app, join(shared, "public"));
    const guest = app.config.addUser("Scoped", "guest", [String(id)]).user;

    assert.deepEqual(
        (await app.workspace.changes(id, guest)).files.map((file) => file.path),
        ["public/page.txt"],
    );
    assert.match(await app.workspace.changeDiff(id, guest, "public/page.txt"), /^\+hello again$/m);
    await assert.rejects(app.workspace.changeDiff(id, guest, "private/secret.txt"), {
        status: 404,
        message: /no uncommitted changes/,
    });
    assert.deepEqual(
        (await app.workspace.changes(id, owner(app))).files.map((file) => file.path),
        ["public/page.txt", "private/secret.txt"],
        "the owner sees them all",
    );
});

test("a renamed file's diff is what changed in it, under both its names", async () => {
    const moved = repository("moved", { "café.txt": "one\ntwo\nthree\n" });

    execFileSync("git", ["mv", "café.txt", "thé.txt"], { cwd: moved });
    writeFileSync(join(moved, "thé.txt"), "one\ntwo\nthree\nfour\n");
    const id = await newSession(app, moved);
    const [file] = (await app.workspace.changes(id, owner(app))).files;
    const diff = await app.workspace.changeDiff(id, owner(app), "thé.txt");

    assert.deepEqual([file?.path, file?.kind, file?.added], ["thé.txt", "renamed", 1]);
    assert.match(diff, /^rename from "caf\\303\\251\.txt"$/m);
    assert.match(diff, /^\+four$/m);
    assert.doesNotMatch(diff, /^\+one$/m, "not the whole file as new");
});

test("each look finds Pi's edits since the last one, in a fork too", async () => {
    const folder = repository("looks", { "keep.txt": "a\nb\n" });
    const id = await newSession(app, folder);

    const byPi = async (session: ConversationId) => {
        const changes = await app.workspace.changes(session, owner(app));

        return [
            ...changes.files.filter((file) => file.byPi).map((file) => file.path),
            ...changes.piOnly.map((each) => each.path),
        ];
    };

    await say(app, id, "edit it");
    assert.deepEqual(await byPi(id), ["keep.txt"]);
    await say(app, id, "write notes");
    assert.deepEqual(await byPi(id), ["keep.txt", "notes/todo.md"]);

    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: last.id });

    assert.deepEqual(await byPi(fork), ["keep.txt", "notes/todo.md"]);
    await say(app, fork, "write outside");
    assert.deepEqual(await byPi(fork), ["keep.txt", "notes/todo.md", "../outside.txt"]);
});

/** Count direct `execFile` launches during `fn` without touching real git execution. */
async function countSpawns<T>(fn: () => Promise<T>): Promise<{ result: T; spawns: number }> {
    const original = childProcess.execFile;
    let spawns = 0;

    (childProcess as { execFile: typeof original }).execFile = ((
        ...args: Parameters<typeof original>
    ) => {
        spawns++;

        return original(...args);
    }) as typeof original;
    syncBuiltinESMExports();

    try {
        return { result: await fn(), spawns };
    } finally {
        (childProcess as { execFile: typeof original }).execFile = original;
        syncBuiltinESMExports();
    }
}

test("untracked counts stay O(1) git processes and preserve Git semantics across edge cases", async () => {
    const folder = repository("batched", {
        "tracked.txt": "old\n",
        ".gitattributes": "*.fakebin binary\n*.faketext diff\n*.crlf eol=crlf\n",
    });

    writeFileSync(join(folder, "tracked.txt"), "new\nline2\n");

    for (let index = 0; index < 45; index++) {
        writeFileSync(join(folder, `u-${String(index).padStart(2, "0")}.txt`), "a\nb\nc\n");
    }

    writeFileSync(join(folder, "no-eol.txt"), "a\nb");
    writeFileSync(join(folder, "empty.txt"), "");
    writeFileSync(join(folder, "crlf.txt"), "a\r\nb\r\n");
    writeFileSync(join(folder, "attr.crlf"), "a\r\nb\r\nc\r\n");
    writeFileSync(join(folder, "bin.bin"), Buffer.from([0, 1, 2, 10]));
    writeFileSync(join(folder, "text.fakebin"), "one\ntwo\n");
    writeFileSync(join(folder, "bin.faketext"), Buffer.from([0, 65, 10, 66, 10]));
    writeFileSync(join(folder, "space name.txt"), "hi\n");
    writeFileSync(join(folder, "-dash.txt"), "d1\n");
    writeFileSync(join(folder, "café.txt"), "u1\nu2\n");
    writeFileSync(join(folder, "oversized.txt"), "x".repeat(2_000_001));

    const posix = process.platform !== "win32";
    const nonRootPosix = posix && process.getuid?.() !== 0;

    if (posix) {
        const externalSecret = join(root, "batched-external-secret.txt");

        writeFileSync(externalSecret, "s1\ns2\ns3\ns4\ns5\n");
        writeFileSync(join(folder, "tab\tname.txt"), "t1\nt2\n");
        writeFileSync(join(folder, "glob*.txt"), "g1\n");
        writeFileSync(join(folder, ":(top)magic.txt"), "m1\nm2\n");
        mkdirSync(join(folder, "sub"), { recursive: true });
        symlinkSync("tracked.txt", join(folder, "link-in"));
        symlinkSync(externalSecret, join(folder, "link-secret"));
        symlinkSync("missing-target", join(folder, "link-dangling"));
        symlinkSync("sub", join(folder, "link-dir"));
    }

    if (nonRootPosix) {
        writeFileSync(join(folder, "unreadable.txt"), "secret\n");
        chmodSync(join(folder, "unreadable.txt"), 0o000);
        chmodSync(join(folder, ".git", "objects"), 0o555);
        chmodSync(join(folder, ".git"), 0o555);
    }

    try {
        const { result, spawns } = await countSpawns(() => changesIn(folder, []));
        const byPath = new Map(result.files.map((file) => [file.path, file]));

        assert.ok(spawns <= 8, `expected O(1) git spawns, got ${spawns}`);
        assert.equal(byPath.get("tracked.txt")?.added, 2);
        assert.equal(byPath.get("tracked.txt")?.removed, 1);
        assert.equal(byPath.get("u-00.txt")?.added, 3);
        assert.equal(byPath.get("u-44.txt")?.added, 3);
        assert.equal(byPath.get("no-eol.txt")?.added, 2);
        assert.equal(byPath.get("empty.txt")?.added, 0);
        assert.equal(byPath.get("crlf.txt")?.added, 2);
        assert.equal(byPath.get("attr.crlf")?.added, 3);
        assert.equal(byPath.get("bin.bin")?.added, undefined);
        assert.equal(byPath.get("text.fakebin")?.added, undefined);
        assert.equal(byPath.get("bin.faketext")?.added, 2);
        assert.equal(byPath.get("space name.txt")?.added, 1);
        assert.equal(byPath.get("-dash.txt")?.added, 1);
        assert.equal(byPath.get("café.txt")?.added, 2);
        assert.equal(byPath.get("oversized.txt")?.kind, "new");
        assert.equal(byPath.get("oversized.txt")?.added, undefined);

        if (posix) {
            assert.equal(byPath.get("tab\tname.txt")?.added, 2);
            assert.equal(byPath.get("glob*.txt")?.added, 1);
            assert.equal(byPath.get(":(top)magic.txt")?.added, 2);
            // Symlinks count their target string (1 line), never dereferencing external targets.
            assert.equal(byPath.get("link-in")?.added, 1);
            assert.equal(byPath.get("link-secret")?.added, 1);
            assert.equal(byPath.get("link-dangling")?.added, 1);
            assert.equal(byPath.get("link-dir")?.added, 1);
        }

        if (nonRootPosix) {
            assert.equal(byPath.get("unreadable.txt")?.kind, "new");
            assert.equal(byPath.get("unreadable.txt")?.added, undefined);
        }
    } finally {
        if (nonRootPosix) {
            chmodSync(join(folder, ".git"), 0o755);
            chmodSync(join(folder, ".git", "objects"), 0o755);
            chmodSync(join(folder, "unreadable.txt"), 0o644);
        }
    }

    // Unborn repository (no HEAD commit): staged and untracked files both get counts in O(1) spawns.
    const unborn = join(root, "unborn");

    mkdirSync(unborn, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: unborn });
    writeFileSync(join(unborn, "staged.txt"), "one\ntwo\n");
    execFileSync("git", ["add", "staged.txt"], { cwd: unborn });
    writeFileSync(join(unborn, "fresh.txt"), "three");

    const unbornRun = await countSpawns(() => changesIn(unborn, []));
    const unbornByPath = new Map(unbornRun.result.files.map((file) => [file.path, file]));

    assert.ok(
        unbornRun.spawns <= 8,
        `expected O(1) git spawns for unborn repo, got ${unbornRun.spawns}`,
    );
    assert.equal(unbornByPath.get("staged.txt")?.added, 2);
    assert.equal(unbornByPath.get("fresh.txt")?.added, 1);

    // Linked git worktree: batched counting leaves the worktree's real index untouched.
    const worktree = join(root, "batched-wt");

    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-test", worktree], { cwd: folder });
    writeFileSync(join(worktree, "wt-new.txt"), "x\ny\n");

    const wtChanges = await changesIn(worktree, []);

    assert.equal(wtChanges.files.find((file) => file.path === "wt-new.txt")?.added, 2);
    assert.equal(
        execFileSync("git", ["status", "--porcelain=v1"], {
            cwd: worktree,
            encoding: "utf8",
        }).trim(),
        "?? wt-new.txt",
    );
});

test("concurrent sessions in one folder coalesce repo git scans without crossing permission scopes", async () => {
    const shared = repository("coalesce", {
        "public/keep.txt": "a\nb\n",
        "private/secret.txt": "top\n",
    });

    for (let index = 0; index < 30; index++) {
        writeFileSync(join(shared, "public", `u-${index}.txt`), "1\n2\n");
    }

    writeFileSync(join(shared, "private", "new-secret.txt"), "hidden\n");

    const pubDir = join(shared, "public");
    const s1 = await newSession(app, pubDir);
    const s2 = await newSession(app, pubDir);
    const s3 = await newSession(app, pubDir);

    await say(app, s1, "edit it");

    const {
        result: [c1, c2, c3],
        spawns,
    } = await countSpawns(() =>
        Promise.all([
            app.workspace.changes(s1, owner(app)),
            app.workspace.changes(s2, owner(app)),
            app.workspace.changes(s3, owner(app)),
        ]),
    );

    assert.ok(spawns <= 8, `expected coalesced O(1) git spawns across 3 sessions, got ${spawns}`);
    assert.equal(c1.files.find((file) => file.path === "public/keep.txt")?.byPi, true);
    assert.equal(c2.files.find((file) => file.path === "public/keep.txt")?.byPi, false);
    assert.equal(c3.files.find((file) => file.path === "public/u-0.txt")?.added, 2);

    // Concurrent owner (`onlyHere: false`) and scoped guest (`onlyHere: true`) never share scope.
    const guest = app.config.addUser("ScopedRace", "guest", [String(s2)]).user;
    const [ownerRes, guestRes] = await Promise.all([
        app.workspace.changes(s1, owner(app)),
        app.workspace.changes(s2, guest),
    ]);

    assert.ok(ownerRes.files.some((file) => file.path === "private/new-secret.txt"));
    assert.ok(!guestRes.files.some((file) => file.path.startsWith("private/")));
    assert.ok(guestRes.files.some((file) => file.path === "public/u-0.txt"));
});

test("untracked counts do not run post-index-change hooks or write split-index files", async () => {
    const marker = join(root, "post-index-change.marker");
    const hook = `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`;

    const addHook = (dir: string) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "post-index-change"), hook, { mode: 0o755 });
    };

    const shared = (dir: string) =>
        readdirSync(join(dir, ".git")).filter((name) => name.startsWith("sharedindex."));
    const hooksDir = join(root, "iso-hooks");
    const committed = repository("iso-split", { "keep.txt": "a\n" });
    const unborn = join(root, "iso-unborn");

    addHook(hooksDir);
    execFileSync("git", ["config", "core.splitIndex", "true"], { cwd: committed });
    execFileSync("git", ["update-index", "--split-index"], { cwd: committed });
    execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: committed });
    writeFileSync(join(committed, "fresh.txt"), "a\nb\nc\n");
    mkdirSync(unborn, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: unborn });
    execFileSync("git", ["config", "core.splitIndex", "true"], { cwd: unborn });
    addHook(join(unborn, ".git", "hooks"));
    writeFileSync(join(unborn, "fresh.txt"), "x\ny\n");

    const beforeShared = shared(committed);
    const [committedRes, unbornRes] = await Promise.all([
        changesIn(committed, []),
        changesIn(unborn, []),
    ]);

    assert.equal(beforeShared.length, 1);
    assert.equal(committedRes.files.find((file) => file.path === "fresh.txt")?.added, 3);
    assert.equal(unbornRes.files.find((file) => file.path === "fresh.txt")?.added, 2);
    assert.deepEqual(
        { committed: shared(committed), unborn: shared(unborn), hookRan: existsSync(marker) },
        { committed: beforeShared, unborn: [], hookRan: false },
    );
});

test("a scan past git status does not coalesce with later same-folder changes requests", async () => {
    const folder = repository("overlap", { "before.txt": "1\n" });
    const s1 = await newSession(app, folder);
    const s2 = await newSession(app, folder);
    const original = childProcess.execFile;
    const gate = Promise.withResolvers<() => void>();
    let paused = false;

    (childProcess as { execFile: typeof original }).execFile = ((
        file: string,
        args: readonly string[],
        options: unknown,
        callback: (...result: unknown[]) => void,
    ) => {
        if (file === "git" && Array.isArray(args) && args.includes("status") && !paused) {
            paused = true;

            return original(
                file,
                args as string[],
                options as never,
                ((...result: unknown[]) => {
                    gate.resolve(() => callback(...result));
                }) as never,
            );
        }

        return original(file, args as string[], options as never, callback as never);
    }) as typeof original;
    syncBuiltinESMExports();

    try {
        const first = app.workspace.changes(s1, owner(app));
        const release = await gate.promise;

        writeFileSync(join(folder, "after.txt"), "2\n");

        const later = app.workspace.changes(s2, owner(app));

        release();
        const [firstRes, laterRes] = await Promise.all([first, later]);

        assert.deepEqual(
            firstRes.files.map((file) => file.path),
            [],
        );
        assert.deepEqual(
            laterRes.files.map((file) => file.path),
            ["after.txt"],
        );
    } finally {
        (childProcess as { execFile: typeof original }).execFile = original;
        syncBuiltinESMExports();
    }
});

test("temp directory failure keeps tracked counts and all rows without leaking temp dirs", async () => {
    const folder = repository("temp-fail", { "tracked.txt": "1\n" });
    const tmpBase = join(root, "temp-fail-tmp");
    const saved = [
        ["TMPDIR", process.env.TMPDIR],
        ["TEMP", process.env.TEMP],
        ["TMP", process.env.TMP],
    ] as const;
    const originalMkdir = fsp.mkdir;

    mkdirSync(tmpBase, { recursive: true });
    writeFileSync(join(folder, "tracked.txt"), "1\n2\n");
    writeFileSync(join(folder, "fresh.txt"), "x\n");

    try {
        process.env.TMPDIR = process.env.TEMP = process.env.TMP = join(tmpBase, "absent");
        const noTmp = await changesIn(folder, []);

        assert.deepEqual(
            noTmp.files.map((file) => [file.path, file.added]),
            [
                ["tracked.txt", 1],
                ["fresh.txt", undefined],
            ],
        );

        process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmpBase;
        (fsp as { mkdir: typeof originalMkdir }).mkdir = (async (
            path: Parameters<typeof originalMkdir>[0],
            ...rest: unknown[]
        ) => {
            if (String(path).startsWith(tmpBase) && String(path).endsWith("objects")) {
                throw Object.assign(new Error("synthetic no space"), { code: "ENOSPC" });
            }

            return originalMkdir(path, ...(rest as [never]));
        }) as typeof originalMkdir;
        syncBuiltinESMExports();

        const noObjects = await changesIn(folder, []);

        assert.deepEqual(
            noObjects.files.map((file) => [file.path, file.added]),
            [
                ["tracked.txt", 1],
                ["fresh.txt", undefined],
            ],
        );
        assert.deepEqual(readdirSync(tmpBase), []);
    } finally {
        (fsp as { mkdir: typeof originalMkdir }).mkdir = originalMkdir;
        syncBuiltinESMExports();

        for (const [key, value] of saved) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
});
