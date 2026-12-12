import {
    cleanUp,
    context,
    home,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { DeletedDoc, SessionsDoc, SurfacesDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import { compactSqliteDatabase, readPendingPurge } from "../src/server/sqlite-purge.ts";
import { clearPending, writePending } from "../src/server/update-state.ts";
import { issueUpload } from "../src/server/upload-references.ts";
import { git as runGit } from "../src/server/git.ts";
import { inWorktree, setWorktreeGitForTest } from "../src/server/worktrees.ts";

const dataDir = join(root, "data");
const repo = join(root, "repo");
let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let base = "";
let guest = "";
const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function start(): Promise<void> {
    app = await openApp(scriptedModel(), dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function stop(): Promise<void> {
    server.closeAllConnections();
    server.close();
    await app.close();
}

before(async () => {
    mkdirSync(repo, { recursive: true });
    gitIn(repo, "init", "-q");
    gitIn(repo, "config", "core.autocrlf", "false");
    gitIn(repo, "config", "user.email", "t@example.com");
    gitIn(repo, "config", "user.name", "T");
    writeFileSync(join(repo, "main.ts"), "export const answer = 1;\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", "init");
    await start();
    guest = app.config.addUser("Gale", "guest").token;
});

after(async () => {
    await stop();
    cleanUp();
});

async function call(path: string, body?: unknown, token = app.config.ownerToken) {
    const response = await fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, any> };
}

async function worktreeSession(title: string): Promise<ConversationId> {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: repo,
        title,
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return id;
}

function filesOf(id: ConversationId) {
    const uploads = app.managedStorage.uploadFolder(Number(id), true)!;
    const logs = app.managedStorage.folder("background", String(id), true)!;

    writeFileSync(join(uploads, "photo.png"), "x".repeat(2048));
    writeFileSync(join(logs, "abc.log.aaaaaa"), "output\n");

    const attachment = {
        path: join(uploads, "photo.png"),
        name: "photo.png",
        mime: "application/octet-stream",
        size: 2048,
    };

    return { uploads, logs, attachment };
}

const archive = (id: ConversationId) =>
    app.commands.updateSession(id, owner(app), { archived: true });

test("an archived session leaves the app with Pocket's own files; its SQLite rows stay until owner schedules restart purge; a guest cannot", async () => {
    const id = await worktreeSession("Old work");
    const other = await newSession(app);
    const worktree = app.sessionMeta(id)!.worktree!;
    const files = filesOf(id);
    const folders = {
        uploads: { [String(id)]: app.managedStorage.capture("uploads", String(id)) },
        background: { [String(id)]: app.managedStorage.capture("background", String(id)) },
        worktree: app.managedStorage.capture("worktrees", basename(worktree.path)),
    };
    const removed: number[] = [];

    app.events.on("session.removed", (event) => removed.push(event.conversationId));
    await say(app, id, "hello");
    await app.schedules.add(id, { requestedBy: owner(app).id, when: "in 30m", text: "later" });

    const early = await call("/api/x/session-cleanup/remove", { ids: [id] });

    assert.equal(early.data.outcomes[0].done, false);
    assert.match(early.data.outcomes[0].why, /Archive it first/);

    await archive(id);
    assert.equal((await call("/api/x/session-cleanup/plan", { ids: [id] }, guest)).status, 404);
    assert.equal((await call("/api/x/session-cleanup/remove", { ids: [id] }, guest)).status, 404);

    const [plan] = (await call("/api/x/session-cleanup/plan", { olderThanDays: 0 })).data.sessions;

    assert.equal(plan.id, id);
    assert.equal(plan.blocked, undefined);
    assert.equal(plan.worktree.state, "clean");
    assert.equal(plan.uploads.bytes, 2048);
    assert.equal(plan.ends.schedules, 1);

    assert.equal((await call(`/api/c/${id}/trust`)).status, 200);
    const done = await call("/api/x/session-cleanup/remove", { ids: [id] });

    assert.equal(done.data.outcomes[0].done, true);
    assert.ok(done.data.outcomes[0].bytes >= 2048);
    assert.deepEqual(
        app.sessions().map((session) => session.id),
        [other],
        "it left the list; the other session stays",
    );
    assert.equal((await call(`/api/c/${id}/trust`)).status, 404, "nobody opens it again");
    assert.equal(existsSync(files.uploads), false);
    assert.equal(existsSync(files.logs), false);
    assert.equal(existsSync(worktree.path), false);
    assert.match(gitIn(repo, "branch", "--list", worktree.branch), /pocket\//, "the branch stays");
    assert.deepEqual(await app.schedules.list(id), [], "its schedule ended");
    assert.deepEqual(removed, [Number(id)]);

    const record = (await app.harness.snapshot(DeletedDoc, context))!.items[String(id)]!;

    assert.deepEqual(record.folders, folders);
    assert.ok(record.done !== undefined);
    assert.equal(record.purged, undefined, "SQLite rows are never deleted behind an open Harness");
    assert.ok(record.conversations.includes(Number(id)));
    assert.ok(
        (await modelTexts(app, id)).some((text) => text.includes("hello")),
        "the transcript stays in SQLite until the owner schedules a restart purge",
    );
});

test("a fork made in the worktree while its session's removal is planned keeps the worktree", async () => {
    const id = await worktreeSession("Forked during removal");
    const worktree = app.sessionMeta(id)!.worktree!;

    await say(app, id, "hello");
    await archive(id);
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    const commit = app.harness.commit.bind(app.harness);
    let fork: ConversationId | undefined;
    let armed = true;

    // The plan found the worktree clean and nobody else in it. Before the removal's commit, a person forks the session
    // without a worktree of its own: the fork works in the worktree.
    app.harness.commit = (async (...args: Parameters<typeof commit>) => {
        if (armed) {
            armed = false;
            fork = (
                await app.commands.fork(id, owner(app), {
                    entryId: Number(reply.id),
                    worktree: false,
                })
            ).id;
        }

        return commit(...args);
    }) as typeof app.harness.commit;

    try {
        const [outcome] = await app.sessionCleanup.remove(owner(app).id, [id]);

        assert.equal(outcome!.done, true);
    } finally {
        app.harness.commit = commit;
    }

    assert.ok(fork !== undefined);
    assert.ok(app.cwdOf(fork).startsWith(worktree.path), "the fork works in the worktree");
    assert.equal(existsSync(app.cwdOf(fork)), true, "the worktree stays for the fork");
    assert.equal(
        (await app.harness.snapshot(DeletedDoc, context))!.items[String(id)]!.worktree,
        undefined,
        "the removal does not hold the worktree",
    );
});

test("a worktree that Remove worktree takes while the session is removed leaves no false note", async () => {
    const id = await worktreeSession("Removed twice over");
    const worktree = app.sessionMeta(id)!.worktree!;

    await archive(id);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let held = false;

    // Remove worktree's git command waits, holding the repository's gate; the session's removal queues behind it.
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (!held && args[0] === "worktree" && args[1] === "remove") {
            held = true;
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });

    const verifiedFolder = app.managedStorage.verifiedFolder.bind(app.managedStorage);
    let looks = 0;

    app.managedStorage.verifiedFolder = ((...args: Parameters<typeof verifiedFolder>) => {
        if (args[0] === "worktrees" && held) {
            looks++;
        }

        return verifiedFolder(...args);
    }) as typeof verifiedFolder;

    try {
        const removeTree = app.commands.removeWorktree(id, owner(app), false).then(
            () => undefined,
            (error: unknown) => error,
        );

        await started;
        const removal = app.sessionCleanup.remove(owner(app).id, [id]);

        // The removal's second look at the folder's proof is removeWorktree's first check: it then waits at the gate.
        await until(() => looks >= 2, "the removal at the repository's gate");
        release();
        const [outcome] = await removal;

        await removeTree;
        assert.equal(outcome!.done, true);
    } finally {
        release();
        setWorktreeGitForTest();
        app.managedStorage.verifiedFolder = verifiedFolder;
    }

    const record = (await app.harness.snapshot(DeletedDoc, context))!.items[String(id)]!;

    assert.equal(existsSync(worktree.path), false);
    assert.ok(record.done !== undefined);
    assert.equal(record.left, undefined, `a false note: ${JSON.stringify(record.left)}`);
});

test("a session removed while a worktree made from its worktree goes waits, and the fork back in it gets it", async () => {
    const id = await worktreeSession("Parent of a worktree");
    const worktree = app.sessionMeta(id)!.worktree!;

    await say(app, id, "hello");
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    const { id: fork } = await app.commands.fork(id, owner(app), {
        entryId: Number(reply.id),
        worktree: true,
    });
    const child = app.sessionMeta(fork)!.worktree!;

    assert.ok(inWorktree(worktree, child.source), "the fork's worktree is made from the session's");
    await archive(id);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let held = false;

    // Remove worktree of the fork waits in its git command; the session's removal runs meanwhile.
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (!held && args[0] === "worktree" && args[1] === "remove") {
            held = true;
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });

    const whileRemoving = app.commands.whileRemoving.bind(app.commands);
    let reached = false;

    app.commands.whileRemoving = ((...args: Parameters<typeof whileRemoving>) => {
        if (args[0].path === worktree.path) {
            reached = true;
        }

        return whileRemoving(...args);
    }) as typeof whileRemoving;
    let outcome;

    try {
        const removeTree = app.commands.removeWorktree(fork, owner(app), false);

        await started;
        const removal = app.sessionCleanup.remove(owner(app).id, [id]);

        await until(() => reached, "the removal at the session's worktree");
        release();
        await removeTree;
        [outcome] = await removal;
    } finally {
        release();
        setWorktreeGitForTest();
        app.commands.whileRemoving = whileRemoving;
    }

    const record = (await app.harness.snapshot(DeletedDoc, context))!.items[String(id)]!;

    assert.equal(outcome!.done, true, JSON.stringify(outcome));
    assert.equal(record.left, undefined, `a note: ${JSON.stringify(record.left)}`);
    assert.equal(existsSync(child.path), false);
    assert.ok(
        inWorktree(worktree, app.cwdOf(fork)!),
        "the fork works in the session's worktree again",
    );
    assert.deepEqual(app.sessionMeta(fork)!.worktree, worktree, "the fork has the worktree now");
    assert.equal(existsSync(worktree.path), true);
});

test("a removed session's shared worktree goes to the oldest session that works in it, and leaves with the last", async () => {
    const id = await worktreeSession("Shared worktree");
    const worktree = app.sessionMeta(id)!.worktree!;

    await say(app, id, "hello");
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    // Two forks without a worktree of their own work in the session's worktree.
    const { id: older } = await app.commands.fork(id, owner(app), {
        entryId: Number(reply.id),
        worktree: false,
    });
    const { id: younger } = await app.commands.fork(id, owner(app), {
        entryId: Number(reply.id),
        worktree: false,
    });

    assert.ok(app.cwdOf(older).startsWith(worktree.path));
    await archive(id);
    const [first] = await app.sessionCleanup.remove(owner(app).id, [id]);

    assert.equal(first!.done, true, JSON.stringify(first));
    assert.equal(existsSync(worktree.path), true, "the forks still work in it");
    assert.deepEqual(app.sessionMeta(older)!.worktree, worktree, "the oldest fork has it now");
    assert.equal(app.sessionMeta(younger)!.worktree, undefined, "one owner only");
    assert.equal(
        (await app.harness.snapshot(DeletedDoc, context))!.items[String(id)]!.worktree,
        undefined,
        "the removal does not hold it",
    );

    // The owner goes while the other fork still works there: the other fork has it then.
    await archive(older);
    const [second] = await app.sessionCleanup.remove(owner(app).id, [older]);

    assert.equal(second!.done, true, JSON.stringify(second));
    assert.deepEqual(app.sessionMeta(younger)!.worktree, worktree);
    assert.equal(existsSync(worktree.path), true);

    // The last one to leave removes it, as a session's own worktree goes.
    await archive(younger);
    const [last] = await app.sessionCleanup.remove(owner(app).id, [younger]);

    assert.equal(last!.done, true, JSON.stringify(last));
    assert.equal(existsSync(worktree.path), false);
    assert.match(gitIn(repo, "branch", "--list", worktree.branch), /pocket\//, "the branch stays");
});

test("a worktree handed to a session while its own removal is planned refuses that removal", async () => {
    const id = await worktreeSession("Hands over");
    const worktree = app.sessionMeta(id)!.worktree!;

    await say(app, id, "hello");
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    const { id: fork } = await app.commands.fork(id, owner(app), {
        entryId: Number(reply.id),
        worktree: false,
    });

    await archive(id);
    await archive(fork);
    const commit = app.harness.commit.bind(app.harness);
    let armed = true;

    // The fork's removal planned with no worktree. Before its commit, the session's removal hands the worktree to it.
    app.harness.commit = (async (...args: Parameters<typeof commit>) => {
        if (armed) {
            armed = false;
            const [handed] = await app.sessionCleanup.remove(owner(app).id, [id]);

            assert.equal(handed!.done, true);
            assert.deepEqual(app.sessionMeta(fork)!.worktree, worktree);
        }

        return commit(...args);
    }) as typeof app.harness.commit;

    let outcome;

    try {
        [outcome] = await app.sessionCleanup.remove(owner(app).id, [fork]);
    } finally {
        app.harness.commit = commit;
    }

    assert.equal(outcome!.done, false, "the stale plan does not remove the new owner");
    assert.equal(outcome!.why, "The session worktree changed during cleanup.");
    assert.deepEqual(app.sessionMeta(fork)!.worktree, worktree, "the fork still owns it");
    assert.equal(existsSync(worktree.path), true);

    // Asked again, the removal sees the worktree and takes it.
    const [again] = await app.sessionCleanup.remove(owner(app).id, [fork]);

    assert.equal(again!.done, true);
    assert.equal(existsSync(worktree.path), false);
});

test("a removal planned with a shared worktree whose last sharer goes meanwhile is refused, and keeps its worktree", async () => {
    const id = await worktreeSession("Sharer leaves");
    const worktree = app.sessionMeta(id)!.worktree!;

    await say(app, id, "hello");
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    const { id: fork } = await app.commands.fork(id, owner(app), {
        entryId: Number(reply.id),
        worktree: false,
    });

    await archive(id);
    await archive(fork);
    const commit = app.harness.commit.bind(app.harness);
    let armed = true;

    // The session's plan finds the fork in its worktree ("shared"). Before its commit, the fork is removed.
    app.harness.commit = (async (...args: Parameters<typeof commit>) => {
        if (armed) {
            armed = false;
            const [gone] = await app.sessionCleanup.remove(owner(app).id, [fork]);

            assert.equal(gone!.done, true);
        }

        return commit(...args);
    }) as typeof app.harness.commit;

    let outcome;

    try {
        [outcome] = await app.sessionCleanup.remove(owner(app).id, [id]);
    } finally {
        app.harness.commit = commit;
    }

    assert.equal(
        outcome!.done,
        false,
        "a removal on the stale plan leaves the worktree with no owner",
    );
    assert.equal(outcome!.why, "The session worktree changed during cleanup.");
    assert.deepEqual(app.sessionMeta(id)!.worktree, worktree);

    // Planned again, with nobody else in it: the worktree goes with the session.
    const [again] = await app.sessionCleanup.remove(owner(app).id, [id]);

    assert.equal(again!.done, true);
    assert.equal(existsSync(worktree.path), false);
});

test("uncommitted changes in its worktree keep a session; a live fork keeps the uploads it reads", async () => {
    const dirty = await worktreeSession("Dirty");

    writeFileSync(join(app.sessionMeta(dirty)!.worktree!.path, "wip.ts"), "unsaved\n");
    await archive(dirty);

    const [kept] = (await call("/api/x/session-cleanup/remove", { ids: [dirty] })).data.outcomes;

    assert.equal(kept.done, false);
    assert.match(kept.why, /uncommitted changes/);
    assert.ok(app.sessionMeta(dirty) !== undefined);

    // A fork of a fork stays: removing its parent and grandparent together keeps the grandparent's uploads, which it
    // still reads through the removed parent.
    const grand = await newSession(app);

    const grandFiles = filesOf(grand);

    await issueUpload(app, grand, grandFiles.attachment);
    await say(app, grand, "hello", [grandFiles.attachment]);
    const forkOf = async (id: ConversationId) =>
        (
            await app.commands.fork(id, owner(app), {
                entryId: (await app.transcripts.allEntries(id, false)).at(-1)!.id,
            })
        ).id;
    const parent = await forkOf(grand);
    const parentFiles = filesOf(parent);

    await issueUpload(app, parent, parentFiles.attachment);
    await say(app, parent, "attached in the fork", [parentFiles.attachment]);
    const child = await forkOf(parent);

    for (const { uploads } of [grandFiles, parentFiles]) {
        writeFileSync(join(uploads, "draft.txt"), "unattached");
    }

    await archive(grand);
    await archive(parent);
    // The child is selected but cannot leave. Its inherited attachments stay in both sources.
    const ids = [grand, parent, child];
    const plans = await app.sessionCleanup.plan(owner(app).id, ids);

    for (const plan of plans.slice(0, 2)) {
        assert.deepEqual(plan.uploads, {
            bytes: 2058,
            removableBytes: 10,
            retainedBytes: 2048,
            kept: true,
        });
    }

    assert.match(plans[2]!.blocked!, /Archive it first/);
    const outcomes = (await call("/api/x/session-cleanup/remove", { ids })).data.outcomes;

    assert.deepEqual(
        outcomes.map((item: { bytes?: number }) => item.bytes),
        [17, 17, undefined],
    );

    assert.deepEqual(
        outcomes.map((outcome: { id: number; done: boolean }) => [outcome.id, outcome.done]),
        [
            [grand, true],
            [parent, true],
            [child, false],
        ],
    );

    for (const { uploads, attachment } of [grandFiles, parentFiles]) {
        assert.equal(existsSync(attachment.path), true, "the fork still reads its attachment");
        assert.equal(existsSync(join(uploads, "draft.txt")), false);
    }

    assert.equal(existsSync(grandFiles.logs), false);
    assert.ok(app.sessionMeta(child) !== undefined);

    await archive(child);
    assert.equal((await call("/api/x/session-cleanup/remove", { ids: [child] })).status, 200);
    assert.equal(existsSync(grandFiles.uploads), false);
    assert.equal(existsSync(parentFiles.uploads), false);
});

test("a fork made while the removal checks the session keeps the uploads it reads", async () => {
    const id = await newSession(app);
    const files = filesOf(id);

    await issueUpload(app, id, files.attachment);
    await say(app, id, "hello", [files.attachment]);
    const entryId = (await app.transcripts.allEntries(id, false)).at(-1)!.id;
    const get = app.watches.get.bind(app.watches);
    let fork: ConversationId | undefined;

    await archive(id);

    // The plan's slow steps: a person forks the session in the meantime.
    app.watches.get = async (each) => {
        fork ??= (await app.commands.fork(id, owner(app), { entryId })).id;

        return get(each);
    };

    const done = await call("/api/x/session-cleanup/remove", { ids: [id] }).finally(() => {
        app.watches.get = get;
    });

    assert.equal(done.data.outcomes[0].done, true);
    assert.ok(fork !== undefined && app.sessionMeta(fork) !== undefined);
    assert.equal(existsSync(files.uploads), true, "the fork reads them");
});

test("a fork that a removal overtakes is refused, so it never reads uploads that go", async () => {
    const id = await newSession(app);

    await say(app, id, "hello");
    const files = filesOf(id);
    const entryId = (await app.transcripts.allEntries(id, false)).at(-1)!.id;
    const agentState = app.agentState.bind(app);

    await archive(id);

    // The fork has passed its checks; the removal commits before the fork does.
    app.agentState = async (each) => {
        app.agentState = agentState;
        assert.equal((await call("/api/x/session-cleanup/remove", { ids: [id] })).status, 200);

        return agentState(each);
    };

    await assert.rejects(app.commands.fork(id, owner(app), { entryId }), { status: 409 });
    assert.equal(existsSync(files.uploads), false);
});

test("surviving forks retain the union of their exact files until their last reference goes", async () => {
    const source = await newSession(app);
    const { uploads } = filesOf(source);
    const first = await newSession(app);
    const last = await newSession(app);

    for (const name of ["first.txt", "both.txt", "last.txt"]) {
        writeFileSync(join(uploads, name), name);
    }

    await app.harness.commit(async (tx) => {
        const sessions = await tx.doc(SessionsDoc);

        for (const [id, names] of [
            [first, ["first.txt", "both.txt"]],
            [last, ["last.txt", "both.txt"]],
        ] as const) {
            const reader = sessions.items[String(id)]!;

            reader.forkedFrom = { id: Number(source) };
            reader.inheritedUploads = names.map((name) => `${source}/${name}`);
        }
    }, context);

    for (const [id, names] of [
        [source, ["both.txt", "first.txt", "last.txt"]],
        [first, ["both.txt", "last.txt"]],
        [last, []],
    ] as const) {
        await archive(id);
        const [outcome] = await app.sessionCleanup.remove(owner(app).id, [id]);

        assert.equal(outcome?.done, true);
        assert.deepEqual(existsSync(uploads) ? (await fs.readdir(uploads)).sort() : [], names);

        if (id === source) {
            await stop();
            await start();
        }
    }
});

test("an old or uncertain fork retains its source folder, but a known empty list does not", async () => {
    for (const refs of [undefined, ["unrecognized reference"], []]) {
        const source = await newSession(app);
        const files = filesOf(source);
        const reader = await newSession(app);

        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(reader)]!;

            meta.forkedFrom = { id: Number(source) };

            if (refs !== undefined) {
                meta.inheritedUploads = refs;
            }
        }, context);
        await archive(source);
        const [outcome] = await app.sessionCleanup.remove(owner(app).id, [source]);

        assert.equal(outcome?.done, true);
        assert.equal(existsSync(files.attachment.path), refs?.length !== 0);
        await archive(reader);
        await app.sessionCleanup.remove(owner(app).id, [reader]);
        assert.equal(existsSync(files.uploads), false);
    }
});

test("a folder rejected at removal stays rejected after restart", async () => {
    const source = await newSession(app);
    const files = filesOf(source);
    const previous = files.uploads + ".previous";
    const sentinel = join(files.uploads, "sentinel.txt");

    await archive(source);
    await fs.rename(files.uploads, previous);
    await fs.mkdir(files.uploads);
    await fs.writeFile(sentinel, "unrelated fixture");

    const [plan] = await app.sessionCleanup.plan(owner(app).id, [source]);

    assert.equal(plan?.uploads.removableBytes, 0);
    const [outcome] = await app.sessionCleanup.remove(owner(app).id, [source]);

    assert.equal(outcome?.bytes, 7, "only the log was removed");
    const record = (await app.harness.snapshot(DeletedDoc, context))!.items[String(source)]!;

    assert.equal(record.folders?.uploads[String(source)]?.state, "changed");
    assert.deepEqual(record.keepUploads, [Number(source)]);
    await stop();
    await start();
    await app.sessionCleanup.resume();
    assert.equal(await fs.readFile(sentinel, "utf8"), "unrelated fixture");
    assert.ok(existsSync(join(previous, "photo.png")));
});

async function waitForCleanup(id: ConversationId): Promise<void> {
    await until(
        async () =>
            (await app.harness.snapshot(DeletedDoc, context))?.items[String(id)]?.done !==
            undefined,
        "the removal to finish",
    );
}

for (const verified of [true, false]) {
    test(`restart cancels schedules and ${verified ? "removes verified" : "keeps legacy"} folders`, async () => {
        const id = await worktreeSession("Pending removal");
        const files = filesOf(id);
        const tree = app.sessionMeta(id)!.worktree!;

        await archive(id);
        await app.schedules.add(id, { requestedBy: owner(app).id, when: "in 30m", text: "later" });
        assert.equal((await call(`/api/c/${id}/trust`)).status, 200);
        // The commit succeeded, but the app stopped before it touched the files or schedules.
        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const meta = sessions.items[String(id)]!;
            const key = String(id);
            const folders = verified
                ? {
                      uploads: { [key]: app.managedStorage.capture("uploads", key) },
                      background: { [key]: app.managedStorage.capture("background", key) },
                      worktree: app.managedStorage.capture("worktrees", basename(tree.path)),
                  }
                : undefined;

            delete sessions.items[key];
            (await tx.doc(DeletedDoc)).items[key] = {
                cwd: meta.cwd,
                conversations: [Number(id)],
                worktree: tree,
                ...(folders === undefined ? {} : { folders }),
                by: owner(app).id,
                at: Date.now(),
            };
        }, context);
        await stop();
        await start();
        await waitForCleanup(id);

        assert.deepEqual(await app.schedules.list(id), []);
        assert.equal((await call(`/api/c/${id}/trust`)).status, 404);

        if (verified) {
            for (const folder of [files.uploads, files.logs, tree.path]) {
                assert.equal(existsSync(folder), false);
            }
        } else {
            assert.equal(await fs.readFile(files.attachment.path, "utf8"), "x".repeat(2048));
            assert.equal(await fs.readFile(join(files.logs, "abc.log.aaaaaa"), "utf8"), "output\n");
            assert.equal(
                await fs.readFile(join(tree.path, "main.ts"), "utf8"),
                "export const answer = 1;\n",
            );
        }
    });
}

test("retry keeps new uploads, logs, and a clean worktree, including folders absent at removal", async () => {
    const id = await worktreeSession("Recorded checkout");
    const absent = await newSession(app);
    const tree = app.sessionMeta(id)!.worktree!;
    const files = filesOf(id);
    const replacement = join(root, "replacement-checkout");
    const replacements: string[] = [];

    gitIn(repo, "worktree", "add", "--detach", replacement, "HEAD");

    for (const each of [id, absent]) {
        for (const store of ["uploads", "background"] as const) {
            const folder = join(dataDir, store, String(each));
            const staged = `${folder}.staged`;

            assert.equal(existsSync(folder), each === id);
            await fs.mkdir(staged);
            await fs.writeFile(join(staged, "sentinel"), "replacement");
            replacements.push(folder);
        }

        await archive(each);
    }

    const outcomes = await app.sessionCleanup.remove(owner(app).id, [id, absent]);

    assert.deepEqual(
        outcomes.map((row) => row.done),
        [true, true],
    );

    for (const folder of [tree.path, files.logs, files.uploads]) {
        assert.equal(existsSync(folder), false);
    }

    // Replay the exact authorizations from ordinary removal, as if completion was not recorded.
    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(DeletedDoc);

        const folders = items[String(absent)]!.folders;

        assert.equal(folders?.uploads[String(absent)]?.state, "absent");
        assert.equal(folders?.background[String(absent)]?.state, "absent");

        for (const each of [id, absent]) {
            delete items[String(each)]!.done;
        }
    }, context);
    await stop();

    for (const folder of replacements) {
        await fs.rename(`${folder}.staged`, folder);
    }

    gitIn(replacement, "checkout", "-q", tree.branch);
    gitIn(repo, "worktree", "move", replacement, tree.path);
    await start();
    await waitForCleanup(id);
    await waitForCleanup(absent);

    for (const folder of replacements) {
        assert.equal(await fs.readFile(join(folder, "sentinel"), "utf8"), "replacement");
    }

    assert.equal(
        await fs.readFile(join(tree.path, "main.ts"), "utf8"),
        "export const answer = 1;\n",
    );
});

test("release after restart does not apply a removed source's partial grant to another folder", async () => {
    const source = await newSession(app);
    const reader = await newSession(app);
    const { uploads } = filesOf(source);

    await fs.writeFile(join(uploads, "draft.txt"), "unattached");
    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(reader)]!;

        meta.forkedFrom = { id: Number(source) };
        meta.inheritedUploads = [`${source}/photo.png`];
    }, context);
    await archive(source);
    const [outcome] = await app.sessionCleanup.remove(owner(app).id, [source]);

    assert.equal(outcome?.done, true);
    assert.deepEqual(await fs.readdir(uploads), ["photo.png"]);
    const record = (await app.harness.snapshot(DeletedDoc, context))!.items[String(source)]!;

    assert.deepEqual(record.keepUploads, [Number(source)]);
    await stop();
    await fs.rename(uploads, join(root, "retained-original"));
    await fs.mkdir(uploads);
    await fs.writeFile(join(uploads, "photo.png"), "different photo");
    await fs.writeFile(join(uploads, "draft.txt"), "different draft");
    await start();
    await archive(reader);
    const [released] = await app.sessionCleanup.remove(owner(app).id, [reader]);

    assert.equal(released?.done, true);
    assert.equal(await fs.readFile(join(uploads, "photo.png"), "utf8"), "different photo");
    assert.equal(await fs.readFile(join(uploads, "draft.txt"), "utf8"), "different draft");

    // The original is still authorized. The last reader has already left.
    await fs.rename(uploads, join(root, "retained-replacement"));
    await fs.rename(join(root, "retained-original"), uploads);
    await stop();
    await start();
    await until(
        async () =>
            (await app.harness.snapshot(DeletedDoc, context))!.items[String(source)]!
                .keepUploads === undefined,
        "completion of the retained upload sweep",
    );
    assert.equal(existsSync(uploads), false);
    assert.equal(
        await fs.readFile(join(root, "retained-replacement", "draft.txt"), "utf8"),
        "different draft",
    );
});

test("an env file that git ignores keeps a worktree, also in an ignored folder", async () => {
    const id = await worktreeSession("Secrets");
    const env = join(app.sessionMeta(id)!.worktree!.path, "deps", "a", "prod.env");

    writeFileSync(join(repo, ".git", "info", "exclude"), "deps/\n");
    mkdirSync(join(env, ".."), { recursive: true });
    writeFileSync(env, "KEY=1\n");
    await archive(id);

    const [plan] = (await call("/api/x/session-cleanup/plan", { ids: [id] })).data.sessions;
    const [kept] = (await call("/api/x/session-cleanup/clean-up", { ids: [id] })).data.outcomes;
    const [stays] = (await call("/api/x/session-cleanup/remove", { ids: [id] })).data.outcomes;

    assert.equal(plan.worktree.state, "env");
    assert.match(kept.why, /env file that git ignores/);
    assert.equal(stays.done, false);
    assert.ok(existsSync(env));
});

test("R2-S1: removing a guest after removing a session with an open card never fails Harness; startup purge cleanly erases rows on restart", async () => {
    const tempGuest = app.config.addUser("TempGuest", "guest");
    const session = await newSession(app);
    const other = await newSession(app);

    await say(app, session, "guest card context");
    // Write a real open waiting Surface card owned by tempGuest straight to SurfacesDoc (auditor R2-S1 repro).
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SurfacesDoc, session);

        doc.items["s1"] = {
            v: 1,
            id: "s1",
            title: "Confirm",
            status: "open",
            who: "requester",
            by: tempGuest.user.id,
            taskId: "t1",
            callId: "c1",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            rev: 1,
            pv: 1,
            root: "r1",
            components: { r1: { type: "text", text: "Confirm" } },
            data: {},
            wait: {
                taskId: "t1",
                key: "s1.1",
                gen: 1,
                by: tempGuest.user.id,
            },
        };
    }, context);

    await archive(session);
    const removed = await call("/api/x/session-cleanup/remove", { ids: [session] });

    assert.equal(removed.data.outcomes[0].done, true);

    // Removing the guest triggers PendingActions.cancelRevoked against session's SurfacesDoc and MUST NOT fail Harness!
    await app.removeUser(owner(app), tempGuest.user.id);
    const closedCard = (await app.harness.snapshot(SurfacesDoc, session, context))?.items["s1"];

    assert.equal(
        closedCard?.status,
        "cancelled",
        "PendingActions.cancelRevoked actually wrote to the removed session's SurfacesDoc",
    );
    await say(app, other, "other session stays healthy after guest removal");
    assert.ok(
        (await modelTexts(app, other)).some((text) =>
            text.includes("other session stays healthy after guest removal"),
        ),
    );

    // A plain restart WITHOUT scheduling a purge does NOT touch SQLite rows (protects 0.30 removals on upgrade).
    await stop();
    await start();
    const stillThere = (await app
        .sqliteDatabase()!
        .db.get("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", Number(session))) as {
        n: number;
    };

    assert.equal(stillThere.n, 1, "unscheduled restart never auto-purges SQLite rows");

    // Scheduling a purge (owner-only) and restarting erases the rows BEFORE Pi Durable opens.
    assert.equal((await call("/api/x/session-cleanup/schedule-purge", {}, guest)).status, 404);
    const scheduled = await call("/api/x/session-cleanup/schedule-purge", { compact: false });

    assert.equal(scheduled.status, 200);
    assert.ok(scheduled.data.scheduled.sessions >= 1);

    await stop();
    await start();
    await until(
        async () =>
            (await app.harness.snapshot(DeletedDoc, context))?.items[String(session)]?.purged !==
            undefined,
        "startup purge timestamp synced to DeletedDoc",
    );

    const remaining = (await app
        .sqliteDatabase()!
        .db.get(
            "SELECT (SELECT COUNT(*) FROM conversations WHERE id = ?) + (SELECT COUNT(*) FROM entries WHERE conversation_id = ?) + (SELECT COUNT(*) FROM documents WHERE scope_kind = 'conversation' AND owner_id = ?) AS n",
            Number(session),
            Number(session),
            Number(session),
        )) as { n: number };

    assert.equal(remaining.n, 0, "all SQLite rows for session were purged before Harness opened");
    await say(app, other, "healthy after startup purge");
    assert.ok(
        (await modelTexts(app, other)).some((text) => text.includes("healthy after startup purge")),
    );
});

test("startup purge retains a removed parent's transcript while a live fork exists, then purges both once the fork leaves", async () => {
    const parent = await newSession(app);

    await say(app, parent, "parent secret context for fork");
    const entryId = (await app.transcripts.allEntries(parent, false)).at(-1)!.id;
    const child = (await app.commands.fork(parent, owner(app), { entryId })).id;

    await archive(parent);
    const removeParent = await call("/api/x/session-cleanup/remove", { ids: [parent] });

    assert.equal(removeParent.data.outcomes[0].done, true);

    // Even if the owner schedules a startup purge & compact now, parent stays in SQLite for the live fork.
    await call("/api/x/session-cleanup/schedule-purge", { compact: true });
    await stop();
    await start();

    const parentRecord = (await app.harness.snapshot(DeletedDoc, context))!.items[String(parent)]!;

    assert.equal(
        parentRecord.purged,
        undefined,
        "parent stays in SQLite while its live fork reads it",
    );
    assert.ok(
        (await modelTexts(app, child)).some((text) =>
            text.includes("parent secret context for fork"),
        ),
        "live fork still reads inherited history across restart",
    );

    // Removing the child fork and scheduling a restart purge now purges BOTH child and parent!
    await archive(child);
    const removeChild = await call("/api/x/session-cleanup/remove", { ids: [child] });

    assert.equal(removeChild.data.outcomes[0].done, true);
    await call("/api/x/session-cleanup/schedule-purge", { compact: false });
    await stop();
    await start();
    await until(async () => {
        const items = (await app.harness.snapshot(DeletedDoc, context))?.items ?? {};

        return (
            items[String(parent)]?.purged !== undefined &&
            items[String(child)]?.purged !== undefined
        );
    }, "both parent and child marked purged after restart");

    const remaining = (await app
        .sqliteDatabase()!
        .db.get(
            "SELECT COUNT(*) AS n FROM conversations WHERE id IN (?, ?)",
            Number(parent),
            Number(child),
        )) as { n: number };

    assert.equal(remaining.n, 0, "both parent and child are gone from SQLite");
});

test("scheduling purge with compaction shrinks pocket.sqlite on restart and keeps future sessions healthy", async () => {
    const big = await newSession(app);
    const payload = "A".repeat(200_000);

    await say(app, big, "start");
    await app.harness.commit(async (tx) => {
        for (let i = 0; i < 6; i++) {
            await tx.appendEntry(big, {
                kind: "pocket.activity",
                data: { kind: "activity", text: `chunk-${i}-${payload}`, at: Date.now() },
            });
        }
    }, context);

    const dbPath = join(dataDir, "pocket.sqlite");
    const dbSize = () =>
        statSync(dbPath).size + (existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0);

    await app.sqliteDatabase()!.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const sizeBefore = dbSize();

    await archive(big);
    const planRes = await call("/api/x/session-cleanup/plan", { ids: [big] });

    assert.ok(planRes.data.sessions[0].dbBytes > 1_000_000, "plan reports SQLite size");
    assert.ok(planRes.data.storage.fileBytes > 0, "plan reports database storage stats");

    const removed = await call("/api/x/session-cleanup/remove", { ids: [big] });

    assert.equal(removed.data.outcomes[0].done, true);

    // Schedule + cancel works cleanly.
    const sched1 = await call("/api/x/session-cleanup/schedule-purge", { compact: true });

    assert.equal(sched1.status, 200);
    const cancelled = await call("/api/x/session-cleanup/cancel-purge", {});

    assert.equal(cancelled.data.cancelled, true);

    // Re-schedule with compaction and restart: pocket.sqlite shrinks before Pi Durable opens.
    const sched2 = await call("/api/x/session-cleanup/schedule-purge", { compact: true });

    assert.equal(sched2.status, 200);
    await stop();
    await start();
    await until(
        async () =>
            (await app.harness.snapshot(DeletedDoc, context))?.items[String(big)]?.purged !==
            undefined,
        "big session marked purged",
    );

    assert.ok(dbSize() < sizeBefore - 500_000, "pocket.sqlite actually shrank on disk");

    const statusAfter = (await call("/api/x/session-cleanup/plan", { olderThanDays: 0 })).data
        .storage;

    assert.equal(statusAfter.scheduledPurge, null);
    assert.ok(statusAfter.lastPurge.compacted === true);
    assert.ok(statusAfter.lastPurge.freedBytes > 500_000);

    const fresh = await newSession(app);

    await say(app, fresh, "still healthy after startup purge and vacuum");
    assert.ok(
        (await modelTexts(app, fresh)).some((text) =>
            text.includes("still healthy after startup purge and vacuum"),
        ),
    );
});

test("async remove job reports live progress and finishes cleanly without blocking HTTP", async () => {
    const first = await newSession(app);
    const second = await newSession(app);

    await say(app, first, "async first");
    await say(app, second, "async second");
    await archive(first);
    await archive(second);

    const started = await call("/api/x/session-cleanup/remove", {
        ids: [first, second],
        async: true,
    });

    assert.equal(started.status, 200);
    assert.equal(started.data.job.kind, "remove");
    assert.equal(started.data.job.total, 2);

    let finishedJob: Record<string, any> | undefined;

    await until(async () => {
        const res = await call("/api/x/session-cleanup/job");

        if (res.data.job?.phase === "done") {
            finishedJob = res.data.job;

            return true;
        }

        return false;
    }, "async remove job to complete");

    assert.equal(finishedJob?.removedCount, 2);
    assert.equal(finishedJob?.failedCount, 0);
});

test("compactSqliteDatabase refuses safely when free disk or temp space is insufficient", async () => {
    const sqlite = app.sqliteDatabase()!;

    await assert.rejects(
        compactSqliteDatabase(sqlite.db, sqlite.path, { availableBytesOverride: 1024 }),
        /Not enough free disk space to compact database/i,
    );
    await assert.rejects(
        compactSqliteDatabase(sqlite.db, sqlite.path, { tempAvailableBytesOverride: 1024 }),
        /Not enough free temporary space/i,
    );
});

test("R3-S1: restoring an older pocket.sqlite backup skips a scheduled purge so restored sessions survive", async () => {
    const restored = await newSession(app);

    await say(app, restored, "survives backup restore");
    await app.sqliteDatabase()!.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    // Take a clean backup while the session is still live.
    const dbPath = join(dataDir, "pocket.sqlite");
    const backupPath = join(root, "pocket-backup.sqlite");

    copyFileSync(dbPath, backupPath);

    // Remove the session and schedule a startup purge.
    await archive(restored);
    const removed = await call("/api/x/session-cleanup/remove", { ids: [restored] });

    assert.equal(removed.data.outcomes[0].done, true);
    const scheduled = await call("/api/x/session-cleanup/schedule-purge", { compact: false });

    assert.equal(scheduled.status, 200);
    assert.ok(readPendingPurge(dataDir) !== undefined);

    // Stop, restore the older backup, and restart: the stale plan MUST NOT delete the live session.
    await stop();
    copyFileSync(backupPath, dbPath);
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    await start();

    assert.equal(readPendingPurge(dataDir), undefined, "stale purge plan was cleared on startup");
    const liveRow = (await app
        .sqliteDatabase()!
        .db.get("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", Number(restored))) as {
        n: number;
    };

    assert.equal(liveRow.n, 1, "restored session row survived startup");
    assert.ok(
        (await modelTexts(app, restored)).some((text) => text.includes("survives backup restore")),
        "restored session transcript survived startup",
    );
});

test("R3-S2: startup defers a scheduled purge while an app update is pending and runs it on the next normal restart", async () => {
    const deferred = await newSession(app);

    await say(app, deferred, "wait for update to finish before purging");
    await archive(deferred);
    const removed = await call("/api/x/session-cleanup/remove", { ids: [deferred] });

    assert.equal(removed.data.outcomes[0].done, true);
    const scheduled = await call("/api/x/session-cleanup/schedule-purge", { compact: true });

    assert.equal(scheduled.status, 200);
    assert.ok(readPendingPurge(dataDir) !== undefined);

    // Simulate an app update restart by creating a pending update record in an isolated appRoot.
    const fakeAppRoot = join(root, "fake-update-root");

    mkdirSync(fakeAppRoot, { recursive: true });
    writePending(fakeAppRoot, {
        v: 1,
        tag: "v0.31.0",
        fromVersion: "0.30.1",
        toVersion: "0.31.0",
        from: "0".repeat(40),
        to: "1".repeat(40),
        branch: null,
        modules: false,
        oneWay: false,
        phase: "switching",
        at: Date.now(),
    });

    await stop();
    const updateApp = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        appRoot: fakeAppRoot,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(scriptedModel().provider),
        home,
    });

    try {
        const stillQueued = readPendingPurge(dataDir);

        assert.ok(stillQueued !== undefined, "pending purge stays queued across update startup");
        const rowDuringUpdate = (await updateApp
            .sqliteDatabase()!
            .db.get("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", Number(deferred))) as {
            n: number;
        };

        assert.equal(rowDuringUpdate.n, 1, "purge/VACUUM did not run during update startup");
    } finally {
        await updateApp.close();
        clearPending(fakeAppRoot);
    }

    // Next normal restart (with no pending update) runs the queued purge cleanly.
    await start();
    assert.equal(readPendingPurge(dataDir), undefined, "queued purge ran on next normal restart");
    const rowAfterRestart = (await app
        .sqliteDatabase()!
        .db.get("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", Number(deferred))) as {
        n: number;
    };

    assert.equal(rowAfterRestart.n, 0, "deferred session was purged on the next normal restart");
});
