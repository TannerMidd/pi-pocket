// Worktrees: a session or a fork works in a git checkout of its own, made from the folder as it is, and removable.
import {
    type App,
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    offerSubagents,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    renameSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { basename, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SubagentsDoc } from "../src/server/docs.ts";
import { git as runGit, GitError } from "../src/server/git.ts";
import { checkWorktreeDestination, type WorktreeDestProbe } from "../src/server/worktree-copy.ts";
import {
    createWorktree,
    discardHalfMade,
    discardWorktree,
    inWorktree,
    lookAtPaths,
    removeWorktree,
    setWorktreeGitForTest,
    type Worktree,
    worktreeReportFacts,
} from "../src/server/worktrees.ts";
import { canEnforcePosixPermissions, initWorktreeRepo } from "./worktree-helpers.ts";

/** Asked to, the model writes a file in its folder. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("written")]);
    }

    if (text.endsWith("write the plan")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "plan.md", content: "approach B\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("work slowly")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 5" })], {
            stopReason: "toolUse",
        });
    }

    if (text.endsWith("start a helper")) {
        return fauxAssistantMessage(
            [fauxToolCall("subagent", { action: "spawn", name: "helper", message: "look around" })],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;
const repo = join(root, "repo");
const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

before(async () => {
    mkdirSync(join(repo, "app"), { recursive: true });
    gitIn(repo, "init", "-q");
    // As written: a Windows runner's `core.autocrlf` would check files out with CRLF.
    gitIn(repo, "config", "core.autocrlf", "false");
    gitIn(repo, "config", "user.email", "t@example.com");
    gitIn(repo, "config", "user.name", "T");
    writeFileSync(join(repo, "app", "main.ts"), "export const answer = 1;\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", "init");
    // Uncommitted work, a new file, and an ignored one: the first two come along into a worktree.
    writeFileSync(join(repo, "app", "main.ts"), "export const answer = 2;\n");
    writeFileSync(join(repo, "app", "notes.md"), "new notes\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "big.js"), "ignored\n");
    app = await openApp(scriptedModel(route));
    offerSubagents(app);
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("a session in its own worktree starts with the folder as it is, on a branch of its own, and works apart", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        title: "Try B",
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const worktree = app.sessionMeta(id)!.worktree!;

    assert.match(worktree.branch, /^pocket\/try-b-[0-9a-f]{6}$/);
    assert.equal(worktree.source, join(repo, "app"));
    assert.ok(worktree.path.startsWith(join(root, "data", "worktrees")));
    const cwd = app.cwdOf(id);

    assert.equal(cwd, join(worktree.path, "app"), "the same folder within the repository");
    assert.equal(
        readFileSync(join(cwd, "main.ts"), "utf8"),
        "export const answer = 2;\n",
        "uncommitted changes came along",
    );
    assert.equal(
        readFileSync(join(cwd, "notes.md"), "utf8"),
        "new notes\n",
        "new files came along",
    );
    assert.equal(existsSync(join(worktree.path, "node_modules")), false, "ignored files did not");
    assert.equal(gitIn(cwd, "rev-parse", "--abbrev-ref", "HEAD"), worktree.branch);

    await say(app, id, "write the plan");
    assert.equal(existsSync(join(cwd, "plan.md")), true);
    assert.equal(
        existsSync(join(repo, "app", "plan.md")),
        false,
        "the original folder is untouched",
    );

    // With uncommitted changes, removing asks for force; the branch stays either way.
    await assert.rejects(app.commands.removeWorktree(id, owner(app), false), { status: 409 });
    await app.commands.removeWorktree(id, owner(app), true);
    assert.equal(existsSync(worktree.path), false);
    assert.equal(app.sessionMeta(id)?.worktree, undefined);
    assert.equal(
        app.cwdOf(id),
        join(repo, "app"),
        "the session works in the original folder again",
    );
    assert.match(gitIn(repo, "branch", "--list", worktree.branch), new RegExp(worktree.branch));
});

test("a worktree Pi is working in stays until Pi stops", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "work slowly",
        requestId: "slow",
    });

    await until(() => app.isBusy(id), "Pi to start");
    await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
        status: 409,
        message: /Pi is working in the worktree/,
    });
    await app.commands.abort(id, owner(app));
    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(() => !app.isBusy(id), "Pi to stop");
    await app.commands.removeWorktree(id, owner(app), true);
});

test("a worktree another session reaches through a symbolic link stays too", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const link = join(root, "worktree-link");

    symlinkSync(app.sessionMeta(id)!.worktree!.path, link, "dir");
    await newSession(app, link);
    await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
        status: 409,
        message: /works in this worktree too/,
    });
});

test("a worktree another session works in stays, and a session's subagents leave it with the session", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const worktree = app.sessionMeta(id)!.worktree!;

    await say(app, id, "start a helper");
    await until(
        async () =>
            (await modelTexts(app, id)).some((text) => text.includes("[subagent helper answered")),
        "the helper to report",
    );
    const helper = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
        .conversationId;

    // Pi answers the report too: everything settles before the worktree may go.
    await until(
        () => !app.isBusy(id) && !app.isBusy(helper),
        "the session and its helper to be done",
    );
    assert.equal(app.cwdOf(helper), join(worktree.path, "app"));

    // A fork made without a worktree of its own works in this one.
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: Number(reply.id) });

    await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
        status: 409,
        message: /works in this worktree too/,
    });
    await app.commands.configure(fork, owner(app), { cwd: join(repo, "app") });

    await app.commands.removeWorktree(id, owner(app), true);
    assert.equal(app.cwdOf(id), join(repo, "app"));
    assert.equal(app.cwdOf(helper), join(repo, "app"), "the helper went back with it");
});

test("a fork made while its worktree is removed does not keep a folder that is gone", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, id, "hello");
    const worktree = app.sessionMeta(id)!.worktree!;
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    let removing!: () => void;
    const started = new Promise<void>((resolve) => {
        removing = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });

    // `git worktree remove` takes a moment: a fork comes in while it runs.
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            removing();
            await held;
        }

        return runGit(cwd, args, options);
    });

    try {
        const removed = app.commands.removeWorktree(id, owner(app), true);

        await started;
        const fork = app.commands
            .fork(id, owner(app), { entryId: Number(reply.id) })
            .then(({ id: forked }) => forked);
        const forked = await Promise.race([
            fork.catch(() => undefined),
            new Promise<undefined>((resolve) => setTimeout(resolve, 500)),
        ]);

        release();
        await removed;
        assert.equal(existsSync(worktree.path), false);

        // The fork is refused, or (with no fix) it works in the removed folder.
        const made = forked ?? (await fork.catch(() => undefined));

        if (made !== undefined) {
            assert.ok(
                existsSync(app.cwdOf(made)),
                `the fork works in ${app.cwdOf(made)}, which is gone`,
            );
        }

        await assert.rejects(fork, { status: 409, message: /being removed/ });
    } finally {
        release();
        setWorktreeGitForTest();
    }
});

test("a fork from a reply made in a worktree removed since works in the session's folder now", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, id, "hello");
    const worktree = app.sessionMeta(id)!.worktree!;
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;

    // Forced: the folder came with the source's uncommitted files.
    await app.commands.removeWorktree(id, owner(app), true);
    assert.equal(existsSync(worktree.path), false);
    const now = app.cwdOf(id);

    // From that reply, and from the latest one, which is that reply too.
    for (const request of [{ entryId: Number(reply.id) }, {}]) {
        const { id: fork } = await app.commands.fork(id, owner(app), request);

        assert.equal(app.cwdOf(fork), now, `the fork works in ${app.cwdOf(fork)}`);
        assert.equal(app.sessionMeta(fork)!.cwd, now);
    }

    // A session a person moved to another folder: its fork goes on there, where the session is now.
    const other = join(root, "moved-here");

    mkdirSync(other);
    await app.commands.configure(id, owner(app), { cwd: other });
    const { id: moved } = await app.commands.fork(id, owner(app), { entryId: Number(reply.id) });

    assert.equal(app.cwdOf(moved), other);
});

test("a fork into a worktree of its own and Remove worktree of its source's worktree refuse each other", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, id, "hello");
    const worktree = app.sessionMeta(id)!.worktree!;
    let entered!: () => void;
    let release!: () => void;
    let held = "";

    const hold = (verb: string) => {
        held = verb;
        const started = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        return { started, gate };
    };

    let gate: Promise<void> = Promise.resolve();

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (held !== "" && args.join(" ").startsWith(held)) {
            held = "";
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });

    try {
        // A fork into a worktree of its own comes in while Remove worktree runs: it is refused, and runs no git in
        // the folder that goes.
        const first = hold("worktree remove");

        gate = first.gate;
        const removed = app.commands.removeWorktree(id, owner(app), true);

        await first.started;
        const fork = app.commands.fork(id, owner(app), { worktree: true }).then(
            () => undefined,
            (error: unknown) => error as { status?: number; message?: string },
        );

        // Refused while the removal still runs; without the guard, the fork waits behind it instead.
        const refused = await Promise.race([
            fork,
            new Promise<{ status?: number; message?: string }>((resolve) =>
                setTimeout(() => resolve({ message: "no answer while the removal ran" }), 5_000),
            ),
        ]);

        assert.equal(
            refused?.message,
            "This worktree is being removed. Try again in another folder.",
        );
        assert.equal(refused.status, 409);
        release();
        await removed;
        await fork;
        assert.equal(existsSync(worktree.path), false);
    } finally {
        release();
        setWorktreeGitForTest();
    }

    // The other way round: Remove worktree comes in while a fork's worktree is made from this one.
    const { id: other } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(other, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, other, "hello");
    const second = hold("worktree add");

    gate = second.gate;
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (held !== "" && args.join(" ").startsWith(held)) {
            held = "";
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });

    try {
        const fork = app.commands.fork(other, owner(app), { worktree: true });

        await second.started;
        await assert.rejects(app.commands.removeWorktree(other, owner(app), true), {
            status: 409,
            message: "A session is being made in this worktree. Try again.",
        });
        release();
        const { id: forked } = await fork;

        assert.ok(existsSync(app.cwdOf(forked)));
        assert.ok(existsSync(app.sessionMeta(other)!.worktree!.path));
    } finally {
        release();
        setWorktreeGitForTest();
    }
});

test("a worktree made from a worktree that was removed since is removed too, and its session goes to the main checkout", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, id, "hello");
    const first = app.sessionMeta(id)!.worktree!;
    // A fork into a worktree of its own is made from the session's folder: the first worktree.
    const { id: fork } = await app.commands.fork(id, owner(app), { worktree: true });
    const second = app.sessionMeta(fork)!.worktree!;

    assert.ok(realpathSync.native(second.source).startsWith(realpathSync.native(first.path)));

    // Forced: the folders came with the repository's uncommitted files.
    await app.commands.removeWorktree(id, owner(app), true);
    assert.equal(existsSync(first.path), false);

    await app.commands.removeWorktree(fork, owner(app), true);
    assert.equal(existsSync(second.path), false);
    assert.equal(app.sessionMeta(fork)!.worktree, undefined);
    assert.equal(realpathSync.native(app.cwdOf(fork)), realpathSync.native(join(repo, "app")));
    assert.ok(!gitIn(repo, "worktree", "list").includes(second.path));

    // The 2 removals at once: the second waits, so the fork never goes back to a folder that goes.
    const { id: again } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(again, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, again, "hello");
    const { id: child } = await app.commands.fork(again, owner(app), { worktree: true });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });

    try {
        const childRemoved = app.commands.removeWorktree(child, owner(app), true);

        await started;
        const parentRemoved = app.commands.removeWorktree(again, owner(app), true).then(
            () => undefined,
            (error: unknown) => error as { status?: number; message?: string },
        );

        release();
        await childRemoved;
        const refused = await parentRemoved;

        assert.equal(
            refused?.message,
            "A worktree made from this one, or the one it was made from, is being removed. Try again.",
        );
        assert.ok(existsSync(app.cwdOf(child)), `the fork works in ${app.cwdOf(child)}`);
    } finally {
        release();
        setWorktreeGitForTest();
    }
});

test("a fork's worktree made from a removed worktree: a cut-off removal goes on, and a session's removal waits for its parent's", async () => {
    const pair = async () => {
        const { id } = await app.commands.createSession(owner(app), {
            cwd: join(repo, "app"),
            worktree: true,
        });

        await app.commands.configure(id, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
        });
        await say(app, id, "hello");
        const { id: fork } = await app.commands.fork(id, owner(app), { worktree: true });

        return { id, fork };
    };

    // A restart cut off Remove worktree of the fork after git removed it: the next start sends the fork to the main
    // checkout, not to the parent's worktree that went before.
    const cut = await pair();

    await app.commands.removeWorktree(cut.id, owner(app), true);
    const gone = app.sessionMeta(cut.fork)!.worktree!;

    gitIn(repo, "worktree", "remove", "--force", gone.path);
    await app.commands.finishWorktreeRemovals();
    assert.equal(app.sessionMeta(cut.fork)!.worktree, undefined);
    assert.equal(realpathSync.native(app.cwdOf(cut.fork)), realpathSync.native(join(repo, "app")));

    // A session's removal takes its worktree as Remove worktree does: not while a fork's worktree made from it goes.
    const held = await pair();
    const parent = app.sessionMeta(held.id)!.worktree!;

    gitIn(parent.path, "add", "-A");
    gitIn(parent.path, "commit", "-qm", "clean for removal");
    await app.commands.updateSession(held.id, owner(app), { archived: true });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            setWorktreeGitForTest();
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });

    try {
        const forkRemoved = app.commands.removeWorktree(held.fork, owner(app), true);

        await started;
        const removal = app.sessionCleanup.remove(owner(app).id, [held.id]);

        // With the guard it ends at once and leaves the parent's worktree; without, it waits behind the fork's.
        await Promise.race([removal, new Promise((resolve) => setTimeout(resolve, 5_000))]);
        release();
        await forkRemoved;
        const [outcome] = await removal;

        assert.equal(outcome!.done, true);
    } finally {
        release();
        setWorktreeGitForTest();
    }

    assert.ok(existsSync(app.cwdOf(held.fork)), `the fork works in ${app.cwdOf(held.fork)}`);
});

test("a stop while a session's removal waits for a fork's Remove worktree leaves the removal to the next start", async () => {
    const dataDir = join(root, "stop-while-waiting-data");
    const first = await openApp(scriptedModel(route), dataDir);

    first.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id } = await first.commands.createSession(owner(first), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await first.commands.configure(id, owner(first), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(first, id, "hello");
    const { id: fork } = await first.commands.fork(id, owner(first), { worktree: true });
    const parent = first.sessionMeta(id)!.worktree!;

    gitIn(parent.path, "add", "-A");
    gitIn(parent.path, "commit", "-qm", "clean for removal");
    await first.commands.updateSession(id, owner(first), { archived: true });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            setWorktreeGitForTest();
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });
    const whileRemoving = first.commands.whileRemoving.bind(first.commands);
    let waiting = false;

    first.commands.whileRemoving = ((...args: Parameters<typeof whileRemoving>) => {
        if (args[0].path === parent.path) {
            waiting = true;
        }

        return whileRemoving(...args);
    }) as typeof whileRemoving;
    let next: Awaited<ReturnType<typeof openApp>> | undefined;

    try {
        const forkRemoved = first.commands.removeWorktree(fork, owner(first), true);

        await started;
        const removal = first.sessionCleanup.remove(owner(first).id, [id]);

        await until(() => waiting, "the session's removal to wait for the fork's");
        // The stop begins while both wait; the fork's removal then ends, and the session's wakes into the stop.
        const closing = first.close();

        release();
        await forkRemoved;
        await removal;
        await closing;
        next = await openApp(scriptedModel(route), dataDir);
        const opened = next;

        // The next start goes on with it: the fork, back in the session's worktree, gets it.
        await until(
            () => opened.sessionMeta(fork)?.worktree?.path === parent.path,
            "the fork to get the session's worktree",
        );
        assert.ok(existsSync(parent.path));
        assert.ok(existsSync(next.cwdOf(fork)), `the fork works in ${next.cwdOf(fork)}`);
    } finally {
        release();
        setWorktreeGitForTest();
        await next?.close();
    }
});

test("Remove worktree waits for no session that is being made in the worktree, and a failed one lets it go", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const worktree = app.sessionMeta(id)!.worktree!;
    let entered!: () => void;
    const making = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });

    // A session (a fork, a linked session) is being made in the worktree: not listed yet.
    const made = app.commands.inPlace(join(worktree.path, "app"), false, "fork", async () => {
        entered();
        await held;

        return "made";
    });

    await making;
    await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
        status: 409,
        message: /A session is being made in this worktree/,
    });
    assert.equal(existsSync(worktree.path), true);
    release();
    assert.equal(await made, "made");

    // One that fails releases the worktree.
    await assert.rejects(
        app.commands.inPlace(join(worktree.path, "app"), false, "fork", () => {
            throw new Error("no session");
        }),
        /no session/,
    );
    await app.commands.removeWorktree(id, owner(app), true);
    assert.equal(existsSync(worktree.path), false);
    assert.equal(app.cwdOf(id), join(repo, "app"));
});

/** A gate: `open` lets what waits on `held` go on; `entered` resolves once something reached it. */
function gate() {
    let enter!: () => void;
    let open!: () => void;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const held = new Promise<void>((resolve) => {
        open = resolve;
    });

    return { enter, entered, held, open };
}

test("no session moves into a worktree while it is removed, and a move elsewhere stays", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const worktree = app.sessionMeta(id)!.worktree!;
    const { id: other } = await app.commands.createSession(owner(app), { cwd: repo });
    const elsewhere = join(root, "elsewhere");
    const removal = gate();

    mkdirSync(elsewhere, { recursive: true });
    // `git worktree remove` is held, and never runs: the fixture folder stays, and no folder goes.
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            removal.enter();
            await removal.held;

            return "";
        }

        return runGit(cwd, args, options);
    });

    try {
        const removed = app.commands.removeWorktree(id, owner(app), true);

        await removal.entered;
        await assert.rejects(
            app.commands.configure(other, owner(app), { cwd: join(worktree.path, "app") }),
            { status: 409, message: /being removed/ },
        );
        assert.equal(app.cwdOf(other), repo, "the refused move changed nothing");
        // Moves to other folders go on: the session itself leaves its worktree while it goes.
        await app.commands.configure(other, owner(app), { cwd: elsewhere });
        await app.commands.configure(id, owner(app), { cwd: elsewhere });
        removal.open();
        await removed;
        assert.equal(app.cwdOf(other), elsewhere);
        assert.equal(app.cwdOf(id), elsewhere, "the removal kept the move made meanwhile");
        assert.equal(app.sessionMeta(id)!.cwd, elsewhere);
        assert.equal(app.sessionMeta(id)!.worktree, undefined);
    } finally {
        removal.open();
        setWorktreeGitForTest();
    }
});

test("a move elsewhere that commits just before worktree removal updates cwd is not overwritten", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const elsewhere = join(root, "elsewhere-late-move");
    const commit = app.harness.commit;
    const conversation = app.conversation;
    const beforeForget = gate();
    let armForget = false;

    const pauseOnce = async () => {
        if (!armForget) {
            return;
        }

        armForget = false;
        app.harness.commit = commit;
        app.conversation = conversation;
        beforeForget.enter();
        await beforeForget.held;
    };

    mkdirSync(elsewhere, { recursive: true });
    // Hold the first persistence step after git finishes removing the worktree (`#forget`).
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            armForget = true;

            return "";
        }

        return runGit(cwd, args, options);
    });
    app.harness.commit = (async (...args: Parameters<typeof commit>) => {
        await pauseOnce();

        return commit.apply(app.harness, args);
    }) as typeof commit;
    app.conversation = (async (...args: Parameters<typeof conversation>) => {
        await pauseOnce();

        return conversation.apply(app, args);
    }) as typeof conversation;

    try {
        const removed = app.commands.removeWorktree(id, owner(app), true);

        await beforeForget.entered;
        // Move the session elsewhere after `#forget` reached its commit boundary, before that commit runs.
        await app.commands.configure(id, owner(app), { cwd: elsewhere });
        beforeForget.open();
        await removed;

        assert.equal(app.cwdOf(id), elsewhere, "removal must not overwrite the concurrent move");
        assert.equal((await app.agentState(id))?.cwd, elsewhere);
        assert.equal(app.sessionMeta(id)!.cwd, elsewhere);
        assert.equal(app.sessionMeta(id)!.worktree, undefined);
    } finally {
        beforeForget.open();
        app.harness.commit = commit;
        app.conversation = conversation;
        setWorktreeGitForTest();
    }
});

test("a move into a worktree that has not committed yet holds off its removal and a removed session's cleanup", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const worktree = app.sessionMeta(id)!.worktree!;
    const into = join(worktree.path, "app");
    const commit = app.harness.commit;
    let git = 0;

    // Nothing may reach git's removal in this test: the folder always stays.
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            git += 1;

            return "";
        }

        return runGit(cwd, args, options);
    });

    /** Start moving `session` into the worktree, held at its first commit. */
    const moving = async (session: typeof id) => {
        const held = gate();

        app.harness.commit = (async (...args: Parameters<typeof commit>) => {
            app.harness.commit = commit;
            held.enter();
            await held.held;

            return commit.apply(app.harness, args);
        }) as typeof commit;
        const move = app.commands.configure(session, owner(app), { cwd: into });

        await held.entered;

        return { move, open: held.open };
    };

    try {
        // Remove worktree while the move waits for its commit: refused, and the move lands.
        const { id: other } = await app.commands.createSession(owner(app), { cwd: repo });
        const first = await moving(other);

        await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
            status: 409,
            message: /moving into this worktree/,
        });
        first.open();
        await first.move;
        assert.equal(app.cwdOf(other), into);
        assert.equal(app.sessionMeta(other)!.cwd, into);
        // Once the move committed, the session that works there keeps the worktree.
        await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
            status: 409,
            message: /works in this worktree too/,
        });

        // A removed session's cleanup takes the same turn (`again`): it waits for the move, and then sees the session.
        const { id: late } = await app.commands.createSession(owner(app), { cwd: repo });
        const second = await moving(late);
        let seen: string | undefined;
        const cleanup = app.commands.whileRemoving(
            worktree,
            async () => {
                seen = app.cwdOf(late);
            },
            { again: true },
        );

        assert.equal(seen, undefined, "the cleanup waits for the move");
        second.open();
        await Promise.all([second.move, cleanup]);
        assert.equal(seen, into, "the cleanup saw the session that moved in");
        assert.equal(git, 0);
    } finally {
        app.harness.commit = commit;
        setWorktreeGitForTest();
    }
});

test("a linked session whose folder was removed while its start waited is refused", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, id, "hello");
    const worktree = app.sessionMeta(id)!.worktree!;
    const problem = app.providers.problem.bind(app.providers);
    let waiting!: () => void;
    const started = new Promise<void>((resolve) => {
        waiting = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });

    // The start took the session's folder (the worktree), then waits on the model check.
    app.providers.problem = async (...args: Parameters<typeof problem>) => {
        waiting();
        await held;

        return problem(...args);
    };

    try {
        const start = app.linkedSessions.start(id, { message: "look around" }, "stale-folder");

        await Promise.race([started, start]);
        await app.commands.removeWorktree(id, owner(app), true);
        release();
        const made = await start.then(
            ({ session }) => session,
            (error: { status?: number; message: string }) => error,
        );

        assert.ok(
            !(typeof made === "number" || typeof made === "string"),
            `the linked session works in ${app.cwdOf(made as never)}, which is gone`,
        );
        assert.equal((made as { status?: number }).status, 409);
        assert.match((made as Error).message, /is not there anymore/);
        assert.equal(existsSync(worktree.path), false);
    } finally {
        release();
        app.providers.problem = problem;
    }
});

test("a removed worktree reached through a symbolic link still holds the folders inside it", async () => {
    const real = join(root, "link-target");
    const link = join(root, "link-to-target");

    mkdirSync(join(real, "tree", "sub"), { recursive: true });
    symlinkSync(real, link, "dir");
    const tree = { path: join(link, "tree"), branch: "pocket/tree", source: repo };

    assert.throws(() => inWorktree(tree, join(real, "tree", "sub")), /did not look at/);
    await lookAtPaths([tree.path, ...["tree/sub", "other"].map((each) => join(real, each))]);
    assert.equal(inWorktree(tree, join(real, "tree", "sub")), true, "while it is there");
    rmSync(join(real, "tree"), { recursive: true });
    assert.equal(inWorktree(tree, join(real, "tree", "sub")), true, "once it is gone");
    assert.equal(inWorktree(tree, join(real, "other")), false);
});

/** Remove a worktree with the commits on its branch, which `discardWorktree` keeps. */
async function dropWorktree(worktree: Worktree): Promise<void> {
    await removeWorktree(worktree, true);
    gitIn(worktree.source, "branch", "-D", worktree.branch);
}

test("parallel worktree creation serializes per repo without index.lock races, honors .worktreeinclude safely, and reports diff/merge preflight", async () => {
    const parallelRepo = join(root, "parallel-repo");
    const outside = join(root, "outside-secret.txt");
    const outDir = join(root, "parallel-worktrees");

    mkdirSync(join(parallelRepo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(outside, "secret\n");
    writeFileSync(join(parallelRepo, ".gitignore"), "node_modules/\n.env.local\nescape-link\n");
    writeFileSync(join(parallelRepo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(parallelRepo, ".env.local"), "LOCAL=1\n");
    symlinkSync(outside, join(parallelRepo, "escape-link"));
    writeFileSync(
        join(parallelRepo, ".worktreeinclude"),
        "# bootstrap\nnode_modules\n.env.local\n../outside-secret.txt\n.git/config\nescape-link\n",
    );
    writeFileSync(join(parallelRepo, "shared.txt"), "base line\n");
    execFileSync("git", ["init", "-q"], { cwd: parallelRepo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: parallelRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: parallelRepo });
    execFileSync("git", ["add", "."], { cwd: parallelRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: parallelRepo });

    // Create 6 worktrees concurrently on the same repository: per-repo mutex prevents `.git/index.lock` failures.
    const made = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
            createWorktree(parallelRepo, outDir, `worker-${String(i)}`),
        ),
    );

    assert.equal(made.length, 6);

    const first = made[0]!;

    assert.ok(lstatSync(join(first.worktree.path, "node_modules")).isSymbolicLink());
    assert.equal(readFileSync(join(first.worktree.path, ".env.local"), "utf8"), "LOCAL=1\n");
    assert.equal(existsSync(join(first.worktree.path, "escape-link")), false);
    assert.equal(existsSync(join(first.worktree.path, "outside-secret.txt")), false);

    // Unchanged worktree returns undefined with zero diff/merge work.
    assert.equal(await worktreeReportFacts(first.worktree), undefined);

    // Worker 0 commits a clean change on a new file.
    writeFileSync(join(first.worktree.path, "clean.txt"), "hello\n");
    execFileSync("git", ["add", "clean.txt"], { cwd: first.worktree.path });
    execFileSync("git", ["commit", "-q", "-m", "add clean"], { cwd: first.worktree.path });
    const cleanFacts = await worktreeReportFacts(first.worktree);

    assert.deepEqual(cleanFacts?.files, ["clean.txt"]);
    assert.equal(cleanFacts?.mergeNote, "Clean merge.");

    // Source repo and worker 1 both edit `shared.txt` differently: merge-tree preflight reports the conflict.
    writeFileSync(join(parallelRepo, "shared.txt"), "source edit\n");
    execFileSync("git", ["add", "shared.txt"], { cwd: parallelRepo });
    execFileSync("git", ["commit", "-q", "-m", "source change"], { cwd: parallelRepo });

    const second = made[1]!;

    writeFileSync(join(second.worktree.path, "shared.txt"), "worker edit\n");
    execFileSync("git", ["add", "shared.txt"], { cwd: second.worktree.path });
    execFileSync("git", ["commit", "-q", "-m", "worker change"], { cwd: second.worktree.path });
    const conflictFacts = await worktreeReportFacts(second.worktree);

    assert.deepEqual(conflictFacts?.files, ["shared.txt"]);
    assert.match(conflictFacts?.mergeNote ?? "", /Merge conflict on: shared\.txt/);

    await Promise.all(made.map((entry) => dropWorktree(entry.worktree)));
});

test("worktree singleflight snapshots stay fresh across waves, interleave safely with discard, and verify multi-commit and subdir merges", async () => {
    const waveRepo = join(root, "wave-repo");
    const subDir = join(waveRepo, "sub");
    const outDir = join(root, "wave-worktrees");

    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(waveRepo, "tracked.txt"), "v1\n");
    writeFileSync(join(subDir, "nested.txt"), "nested-v1\n");
    execFileSync("git", ["init", "-q"], { cwd: waveRepo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: waveRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: waveRepo });
    execFileSync("git", ["add", "."], { cwd: waveRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: waveRepo });

    // Wave 1: dirty tracked change + untracked file are copied into all concurrent worktrees.
    writeFileSync(join(waveRepo, "tracked.txt"), "v1-dirty\n");
    writeFileSync(join(waveRepo, "untracked.txt"), "fresh-file\n");

    const wave1 = await Promise.all(
        Array.from({ length: 10 }, (_, i) => createWorktree(subDir, outDir, `w1-${String(i)}`)),
    );

    assert.equal(wave1.length, 10);

    for (const entry of wave1) {
        assert.equal(
            readFileSync(join(entry.worktree.path, "tracked.txt"), "utf8").trim(),
            "v1-dirty",
        );
        assert.equal(
            readFileSync(join(entry.worktree.path, "untracked.txt"), "utf8").trim(),
            "fresh-file",
        );
        assert.equal(entry.cwd, join(entry.worktree.path, "sub"));
    }

    // Wave 2 after Wave 1 settles: modifying the source repo must NOT see a stale Wave 1 snapshot,
    // and discarding Wave 1 concurrently with creating Wave 2 must not race.
    writeFileSync(join(waveRepo, "tracked.txt"), "v2-dirty\n");
    writeFileSync(join(waveRepo, "untracked.txt"), "updated-file\n");

    const [wave2] = await Promise.all([
        Promise.all(
            Array.from({ length: 4 }, (_, i) => createWorktree(subDir, outDir, `w2-${String(i)}`)),
        ),
        Promise.all(wave1.slice(2).map((entry) => dropWorktree(entry.worktree))),
    ]);

    for (const entry of wave2) {
        assert.equal(
            readFileSync(join(entry.worktree.path, "tracked.txt"), "utf8").trim(),
            "v2-dirty",
        );
        assert.equal(
            readFileSync(join(entry.worktree.path, "untracked.txt"), "utf8").trim(),
            "updated-file",
        );
    }

    // Multi-commit linear chain from a subdirectory worktree hits the clean fast-forward merge path.
    const multi = wave1[0]!;

    writeFileSync(join(multi.worktree.path, "step1.txt"), "one\n");
    execFileSync("git", ["add", "step1.txt"], { cwd: multi.worktree.path });
    execFileSync("git", ["commit", "-q", "-m", "commit 1"], { cwd: multi.worktree.path });
    writeFileSync(join(multi.worktree.path, "step2.txt"), "two\n");
    execFileSync("git", ["add", "step2.txt"], { cwd: multi.worktree.path });
    execFileSync("git", ["commit", "-q", "-m", "commit 2"], { cwd: multi.worktree.path });

    const multiFacts = await worktreeReportFacts(multi.worktree);

    assert.deepEqual(multiFacts?.files.sort(), ["step1.txt", "step2.txt"]);
    assert.equal(multiFacts?.mergeNote, "Clean merge.");

    // Source advances on a conflicting file while worktree was created from `subDir`: conflict is still detected.
    writeFileSync(join(waveRepo, "tracked.txt"), "source-conflict\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: waveRepo });
    execFileSync("git", ["commit", "-q", "-m", "source move"], { cwd: waveRepo });

    const conflictTree = wave1[1]!;

    writeFileSync(join(conflictTree.worktree.path, "tracked.txt"), "worker-conflict\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: conflictTree.worktree.path });
    execFileSync("git", ["commit", "-q", "-m", "worker move"], { cwd: conflictTree.worktree.path });

    const conflictFacts = await worktreeReportFacts(conflictTree.worktree);

    assert.deepEqual(conflictFacts?.files, ["tracked.txt"]);
    assert.match(conflictFacts?.mergeNote ?? "", /Merge conflict on: tracked\.txt/);

    await Promise.all([
        dropWorktree(multi.worktree),
        dropWorktree(conflictTree.worktree),
        ...wave2.map((entry) => dropWorktree(entry.worktree)),
    ]);
});

test("worktree destination confinement policy allows confined missing leaves and fails closed on links, replacements, and errors", async () => {
    const base = join(root, "policy-wt");
    const realDir = (rel: string): WorktreeDestProbe => ({
        kind: "dir",
        realPath: join(base, rel),
    });

    // Allowed: top-level missing leaf.
    const top = await checkWorktreeDestination(base, [".env.local"], async () => ({
        kind: "missing",
    }));

    assert.deepEqual(top, { dest: join(base, ".env.local"), missingFrom: -1 });

    // Allowed: nested path under existing confined real directories, with missing leaf.
    const existingParents = await checkWorktreeDestination(
        base,
        ["packages", "web", "local.env"],
        async (target) => {
            if (target === join(base, "packages")) {
                return realDir("packages");
            }

            if (target === join(base, "packages", "web")) {
                return realDir(join("packages", "web"));
            }

            return { kind: "missing" };
        },
    );

    assert.deepEqual(existingParents, {
        dest: join(base, "packages", "web", "local.env"),
        missingFrom: -1,
    });

    // Allowed: nested path where an intermediate parent does not exist yet.
    const missingParent = await checkWorktreeDestination(
        base,
        ["config", "local", "dev.env"],
        async (target) =>
            target === join(base, "config") ? realDir("config") : { kind: "missing" },
    );

    assert.deepEqual(missingParent, {
        dest: join(base, "config", "local", "dev.env"),
        missingFrom: 1,
    });

    // Denied: parent is a symlink, non-directory, outside-resolving directory, or ambiguous error.
    for (const badParent of [
        { kind: "symlink" },
        { kind: "other" },
        { kind: "error" },
        { kind: "dir", realPath: join(root, "elsewhere") },
    ] satisfies WorktreeDestProbe[]) {
        assert.equal(
            await checkWorktreeDestination(base, ["parent", "file.env"], async () => badParent),
            undefined,
        );
    }

    // Denied: leaf exists as a symlink (valid or dangling), regular file, directory, or ambiguous error.
    for (const badLeaf of [
        { kind: "symlink" },
        { kind: "other" },
        realDir("file.env"),
        { kind: "error" },
    ] satisfies WorktreeDestProbe[]) {
        assert.equal(
            await checkWorktreeDestination(base, ["file.env"], async () => badLeaf),
            undefined,
        );
    }

    // Denied: invalid or reserved path segments.
    for (const badParts of [[], [""], ["."], [".."], [".git", "config"], ["a/b"]]) {
        assert.equal(
            await checkWorktreeDestination(base, badParts, async () => ({ kind: "missing" })),
            undefined,
        );
    }

    // Backslash is a separator only on Windows; on POSIX it is an ordinary filename character.
    const backslashResult = await checkWorktreeDestination(base, ["a\\b.txt"], async () => ({
        kind: "missing",
    }));

    if (sep === "\\") {
        assert.equal(backslashResult, undefined);
    } else {
        assert.deepEqual(backslashResult, { dest: join(base, "a\\b.txt"), missingFrom: -1 });
    }
});

test(".worktreeinclude bootstraps nested files and directories while leaving tracked user files untouched", async () => {
    const includeRepo = join(root, "include-benign-repo");
    const outDir = join(root, "include-benign-worktrees");

    mkdirSync(join(includeRepo, "packages", "web", "cache"), { recursive: true });
    mkdirSync(join(includeRepo, "config", "local"), { recursive: true });
    writeFileSync(join(includeRepo, ".gitignore"), "config/local/\npackages/web/cache/\n");
    writeFileSync(join(includeRepo, "packages", "web", "index.ts"), "export const ok = true;\n");
    writeFileSync(join(includeRepo, "tracked.txt"), "committed\n");
    writeFileSync(join(includeRepo, "config", "local", "dev.env"), "MODE=dev\n");
    writeFileSync(join(includeRepo, "config", "local", "override.json"), '{"port":3000}\n');
    writeFileSync(join(includeRepo, "packages", "web", "cache", "item.txt"), "cached\n");
    writeFileSync(
        join(includeRepo, ".worktreeinclude"),
        "config/local/dev.env\nconfig/local/override.json\npackages/web/cache\ntracked.txt\n",
    );
    execFileSync("git", ["init", "-q"], { cwd: includeRepo });
    // As written: a Windows runner's `core.autocrlf` would check files out with CRLF.
    execFileSync("git", ["config", "--local", "core.autocrlf", "false"], { cwd: includeRepo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: includeRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: includeRepo });
    execFileSync("git", ["add", "."], { cwd: includeRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: includeRepo });
    // Uncommitted tracked edit must survive untouched even though tracked.txt is listed in .worktreeinclude.
    writeFileSync(join(includeRepo, "tracked.txt"), "edited-uncommitted\n");

    const made = await createWorktree(includeRepo, outDir, "benign");

    try {
        assert.equal(
            readFileSync(join(made.worktree.path, "config", "local", "dev.env"), "utf8"),
            "MODE=dev\n",
        );
        assert.equal(
            readFileSync(join(made.worktree.path, "config", "local", "override.json"), "utf8"),
            '{"port":3000}\n',
        );
        assert.ok(lstatSync(join(made.worktree.path, "packages", "web", "cache")).isSymbolicLink());
        assert.equal(
            readFileSync(join(made.worktree.path, "tracked.txt"), "utf8"),
            "edited-uncommitted\n",
        );
    } finally {
        await discardWorktree(made.worktree);
    }
});

test("worktree per-repo gate keeps setup git reads exclusive with discard mutations, allows parallel setup, and cleans up failed stash apply without deadlock or double creation", async () => {
    const gateRepo = join(root, "gate-repo");
    const subDir = join(gateRepo, "sub");
    const outDir = join(root, "gate-worktrees");

    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(gateRepo, "tracked.txt"), "base\n");
    execFileSync("git", ["init", "-q"], { cwd: gateRepo });
    execFileSync("git", ["config", "--local", "core.autocrlf", "false"], { cwd: gateRepo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: gateRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gateRepo });
    execFileSync("git", ["add", "."], { cwd: gateRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gateRepo });
    // Dirty tracked file ensures `createWorktree` runs `git stash apply`.
    writeFileSync(join(gateRepo, "tracked.txt"), "dirty\n");

    const seed1 = await createWorktree(subDir, outDir, "seed-1");
    const seed2 = await createWorktree(subDir, outDir, "seed-2");
    const seed3 = await createWorktree(subDir, outDir, "seed-3");

    const flush = async () => {
        for (let i = 0; i < 4; i++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
    };

    try {
        // 1. `stash apply` stays inside the per-repo read gate so `discardWorktree` cannot start any git call.
        let releaseStash!: () => void;
        let stashStarted!: () => void;
        const stashStartedPromise = new Promise<void>((resolve) => {
            stashStarted = resolve;
        });
        const stashGate = new Promise<void>((resolve) => {
            releaseStash = resolve;
        });
        let stashActive = false;
        const overlappedWhileStashActive: string[] = [];

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "stash" && args[1] === "apply") {
                stashActive = true;
                stashStarted();
                await stashGate;

                try {
                    return await runGit(cwd, args, options);
                } finally {
                    stashActive = false;
                }
            }

            if (stashActive) {
                overlappedWhileStashActive.push(args.join(" "));
            }

            return await runGit(cwd, args, options);
        });

        const creating = createWorktree(subDir, outDir, "during-stash");

        await stashStartedPromise;
        const discarding = discardWorktree(seed1.worktree);

        await flush();
        assert.deepEqual(
            overlappedWhileStashActive,
            [],
            "discard must not run git commands while stash apply holds the read gate",
        );
        releaseStash();
        const [createdTree] = await Promise.all([creating, discarding]);

        assert.equal(existsSync(seed1.worktree.path), false);
        assert.equal(
            readFileSync(join(createdTree.worktree.path, "tracked.txt"), "utf8"),
            "dirty\n",
        );

        // 2. While the deletion of a branch holds the exclusive lock, concurrent create (including snapshot) and discard wait.
        let releaseBranchDelete!: () => void;
        let branchDeleteStarted!: () => void;
        const branchDeleteStartedPromise = new Promise<void>((resolve) => {
            branchDeleteStarted = resolve;
        });
        const branchDeleteGate = new Promise<void>((resolve) => {
            releaseBranchDelete = resolve;
        });
        let branchDeleteActive = false;
        const overlappedDuringBranchDelete: string[] = [];

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "update-ref" && args[2] === `refs/heads/${seed2.worktree.branch}`) {
                branchDeleteActive = true;
                branchDeleteStarted();
                await branchDeleteGate;

                try {
                    return await runGit(cwd, args, options);
                } finally {
                    branchDeleteActive = false;
                }
            }

            if (branchDeleteActive) {
                overlappedDuringBranchDelete.push(args.join(" "));
            }

            return await runGit(cwd, args, options);
        });

        const discarding2 = discardWorktree(seed2.worktree);

        await branchDeleteStartedPromise;
        const creatingAfter = createWorktree(subDir, outDir, "after-branch-delete");
        const discarding3 = discardWorktree(seed3.worktree);

        await flush();
        assert.deepEqual(
            overlappedDuringBranchDelete,
            [],
            "create snapshot and other discards must not read git config while a branch is deleted under the exclusive lock",
        );
        releaseBranchDelete();
        const [, createdAfter] = await Promise.all([discarding2, creatingAfter, discarding3]);

        assert.equal(existsSync(seed2.worktree.path), false);
        assert.equal(existsSync(seed3.worktree.path), false);

        // 3. Concurrent `createWorktree` calls still overlap `worktree add` + `stash apply` in parallel.
        let releaseParallel!: () => void;
        let bothInStashApply!: () => void;
        const bothInStashApplyPromise = new Promise<void>((resolve) => {
            bothInStashApply = resolve;
        });
        const parallelGate = new Promise<void>((resolve) => {
            releaseParallel = resolve;
        });
        let activeStashApplies = 0;
        let maxConcurrentStashApplies = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "stash" && args[1] === "apply") {
                activeStashApplies++;
                maxConcurrentStashApplies = Math.max(maxConcurrentStashApplies, activeStashApplies);

                if (activeStashApplies === 2) {
                    bothInStashApply();
                }

                await parallelGate;

                try {
                    return await runGit(cwd, args, options);
                } finally {
                    activeStashApplies--;
                }
            }

            return await runGit(cwd, args, options);
        });

        const parallelCreates = Promise.all([
            createWorktree(subDir, outDir, "par-a"),
            createWorktree(subDir, outDir, "par-b"),
        ]);

        await bothInStashApplyPromise;
        assert.equal(maxConcurrentStashApplies, 2, "parallel worktree setups must not serialize");
        releaseParallel();
        const parallelMade = await parallelCreates;

        // 4. `stash apply` failure (even matching LOCK_RACE) does not double-create or deadlock during cleanup.
        let worktreeAddCalls = 0;
        let createdPath = "";
        let createdBranch = "";

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                worktreeAddCalls++;
                createdBranch = args[3]!;
                createdPath = args[2]!;
            }

            if (args[0] === "stash" && args[1] === "apply") {
                throw new GitError(
                    "fatal: Unable to create '.../.git/config.lock': File exists",
                    128,
                );
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(createWorktree(subDir, outDir, "fail-stash"), {
            status: 500,
            message: /The worktree could not be set up:.*config\.lock/,
        });
        assert.equal(worktreeAddCalls, 1, "stash apply failure must not retry git worktree add");
        assert.equal(existsSync(createdPath), false, "partial worktree folder was cleaned up");
        assert.equal(
            gitIn(gateRepo, "branch", "--list", createdBranch),
            "",
            "partial worktree branch was deleted",
        );

        // 5. Exclusive retry path: `worktree add` hits LOCK_RACE, retry under `withRepoLock` succeeds, then `stash apply` fails and cleans up without deadlock.
        let retryAddCalls = 0;
        let retryPath = "";
        let retryBranch = "";

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                retryAddCalls++;

                if (retryAddCalls === 1) {
                    throw new GitError(
                        "fatal: Unable to create '.../.git/packed-refs.lock': File exists",
                        128,
                    );
                }

                retryBranch = args[3]!;
                retryPath = args[2]!;
            }

            if (args[0] === "stash" && args[1] === "apply") {
                throw new GitError("error: could not apply stash on retry", 1);
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(createWorktree(subDir, outDir, "fail-after-retry"), {
            status: 500,
            message: /The worktree could not be set up:.*could not apply stash on retry/,
        });
        assert.equal(
            retryAddCalls,
            2,
            "worktree add retries once under exclusive lock after LOCK_RACE",
        );
        assert.equal(
            existsSync(retryPath),
            false,
            "partial worktree from exclusive retry was cleaned up",
        );
        assert.equal(
            gitIn(gateRepo, "branch", "--list", retryBranch),
            "",
            "partial branch from exclusive retry was deleted",
        );

        setWorktreeGitForTest();
        await Promise.all([
            discardWorktree(createdTree.worktree),
            discardWorktree(createdAfter.worktree),
            ...parallelMade.map((entry) => discardWorktree(entry.worktree)),
        ]);
    } finally {
        setWorktreeGitForTest();
    }
});

test("a Remove worktree that a restart cut off goes on at the next start", async () => {
    const dataDir = join(root, "cut-off-data");
    const first = await openApp(scriptedModel(route), dataDir);

    first.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id } = await first.commands.createSession(owner(first), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const worktree = first.sessionMeta(id)!.worktree!;

    // The server closes for a restart right after git removed the folder.
    setWorktreeGitForTest(async (cwd, args, options) => {
        const out = await runGit(cwd, args, options);

        if (args[0] === "worktree" && args[1] === "remove") {
            await first.close();
        }

        return out;
    });

    try {
        await assert.rejects(first.commands.removeWorktree(id, owner(first), true));
    } finally {
        setWorktreeGitForTest();
    }

    assert.equal(existsSync(worktree.path), false);
    const next = await openApp(scriptedModel(route), dataDir);

    try {
        // Done before the app opens for work: nothing can start in the folder that is gone.
        assert.equal(next.sessionMeta(id)?.worktree, undefined, "the removed worktree went");
        assert.equal(next.cwdOf(id), join(repo, "app"), "it works in the original folder again");
    } finally {
        await next.close();
    }
});

test("a stop waits for a Remove worktree that git runs, so the next start finds the session out of the folder", async () => {
    const dataDir = join(root, "stop-in-git-data");
    const first = await openApp(scriptedModel(route), dataDir);

    first.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id } = await first.commands.createSession(owner(first), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const worktree = first.sessionMeta(id)!.worktree!;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });

    // git removes the folder only when released: a git child that outlives its server does the same.
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            entered();
            await gate;
        }

        return runGit(cwd, args, options);
    });
    let next: App | undefined;

    try {
        const removal = first.commands.removeWorktree(id, owner(first), true).then(
            () => undefined,
            (error: unknown) => error,
        );

        await started;
        const closing = first.close();
        const closedFirst = await Promise.race([
            closing.then(() => true),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_500)),
        ]);

        if (closedFirst) {
            // The stop did not wait: the next start looks while the folder is still there, and git takes it after.
            next = await openApp(scriptedModel(route), dataDir);
            release();
            await removal;
        } else {
            // No removal starts while the stop waits.
            await assert.rejects(
                first.commands.whileRemoving(worktree, async () => {}, { again: true }),
                /The server is stopping/,
            );
            release();
            await removal;
            await closing;
            next = await openApp(scriptedModel(route), dataDir);
        }

        assert.equal(existsSync(worktree.path), false);
        assert.equal(next.sessionMeta(id)?.worktree, undefined, "the removed worktree went");
        assert.equal(next.cwdOf(id), join(repo, "app"), "it works in the original folder again");
    } finally {
        release();
        setWorktreeGitForTest();
        await next?.close();
    }
});

test("a cut-off Remove worktree goes on for a session that reached it through another path", async () => {
    // The data folder through a symbolic link; the session moved to the same worktree through its real path.
    const target = join(root, "linked-data-target");
    const dataDir = join(root, "linked-data");

    mkdirSync(target);
    symlinkSync(target, dataDir, "dir");
    const first = await openApp(scriptedModel(route), dataDir);

    first.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id } = await first.commands.createSession(owner(first), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const worktree = first.sessionMeta(id)!.worktree!;
    const realCwd = join(realpathSync(worktree.path), "app");

    assert.notEqual(realCwd, join(worktree.path, "app"), "two spellings of one folder");
    await first.commands.configure(id, owner(first), { cwd: realCwd });

    setWorktreeGitForTest(async (cwd, args, options) => {
        const out = await runGit(cwd, args, options);

        if (args[0] === "worktree" && args[1] === "remove") {
            await first.close();
        }

        return out;
    });

    try {
        await assert.rejects(first.commands.removeWorktree(id, owner(first), true));
    } finally {
        setWorktreeGitForTest();
    }

    const next = await openApp(scriptedModel(route), dataDir);

    try {
        assert.equal(next.sessionMeta(id)?.worktree, undefined);
        assert.ok(existsSync(next.cwdOf(id)), `it works in ${next.cwdOf(id)}, which is gone`);
        assert.equal(next.cwdOf(id), join(repo, "app"));
    } finally {
        await next.close();
    }
});

test("a worktree that a stop left half made, with no session, goes at the next start", async () => {
    const dataDir = join(root, "half-made-data");

    mkdirSync(dataDir);
    // A server in a child process stops dead (SIGKILL) right after `git worktree add`, before the session is made.
    const server = pathToFileURL(join(import.meta.dirname, "..", "src", "server")).href;
    const child = spawn(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `
            const { git } = await import("${server}/git.ts");
            const { setWorktreeGitForTest } = await import("${server}/worktrees.ts");
            const { PocketApp } = await import("${server}/app.ts");
            setWorktreeGitForTest(async (cwd, args, options) => {
                const out = await git(cwd, args, options);
                if (args[0] === "worktree" && args[1] === "add") {
                    process.stdout.write("ADDED\\n");
                    await new Promise(() => {});
                }
                return out;
            });
            const app = await PocketApp.open({
                dataDir: ${JSON.stringify(dataDir)},
                defaultCwd: ${JSON.stringify(repo)},
                supervised: false,
                log: () => {},
                home: ${JSON.stringify(join(root, "home"))},
            });
            const owner = app.config.users.find((user) => user.role === "owner");
            await app.commands.createSession(owner, { cwd: ${JSON.stringify(repo)}, worktree: true });
            process.stdout.write("MADE\\n");
            `,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
    );
    const said = await new Promise<string>((resolve) => {
        let out = "";

        child.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString();

            if (/ADDED|MADE/.test(out)) {
                child.kill("SIGKILL");
            }
        });
        child.on("exit", () => resolve(out));
    });

    assert.match(said, /ADDED/);
    const folders = join(dataDir, "worktrees");
    const [name] = readdirSync(folders);

    assert.ok(name !== undefined, "git made the worktree");
    const next = await openApp(scriptedModel(route), dataDir);

    try {
        // Done before the app opens for work: the folder, its branch, and git's entry for it.
        assert.equal(existsSync(join(folders, name!)), false, "the half-made worktree went");
        assert.equal(gitIn(repo, "branch", "--list", `pocket/${name!}`), "", "its branch went too");
        assert.doesNotMatch(gitIn(repo, "worktree", "list"), new RegExp(name!));
    } finally {
        await next.close();
    }
});

/** A repository with no uncommitted work, so a new worktree of it starts clean. */
function cleanRepo(): string {
    const clean = join(root, "clean-repo");

    if (!existsSync(clean)) {
        mkdirSync(join(clean, "app"), { recursive: true });
        gitIn(clean, "init", "-q");
        gitIn(clean, "config", "core.autocrlf", "false");
        gitIn(clean, "config", "user.email", "t@example.com");
        gitIn(clean, "config", "user.name", "T");
        writeFileSync(join(clean, "app", "main.ts"), "export const answer = 1;\n");
        gitIn(clean, "add", "-A");
        gitIn(clean, "commit", "-qm", "init");
    }

    return clean;
}

/** A worktree as a stop could leave it, with its record, in a data folder of its own; `before` changes it first. */
async function halfMade(
    label: string,
    before: (tree: { path: string; branch: string }, dataDir: string) => Promise<void> | void,
    record: (tree: Record<string, unknown>) => Record<string, unknown> = (tree) => tree,
) {
    const dataDir = join(root, `half-${label}`);

    mkdirSync(dataDir);
    await (await openApp(scriptedModel(route), dataDir)).close();
    const { worktree } = await createWorktree(cleanRepo(), join(dataDir, "worktrees"), label);

    assert.equal(gitIn(worktree.path, "status", "--porcelain"), "", "it starts clean");

    await before(worktree, dataDir);
    mkdirSync(join(dataDir, "worktree-pending"), { recursive: true });
    writeFileSync(
        join(dataDir, "worktree-pending", `${basename(worktree.path)}.json`),
        JSON.stringify(record({ ...worktree })),
    );

    return { worktree, dataDir };
}

test("the removal of a half-made worktree waits for its last check, and stays when that refuses", async () => {
    const { worktree } = await createWorktree(cleanRepo(), join(root, "last-check"), "last");
    let checks = 0;

    await assert.rejects(
        discardHalfMade(worktree, async () => {
            // Longer than git needs to delete it.
            await delay(++checks === 3 ? 1500 : 0);
            assert.equal(existsSync(worktree.path), true, `check ${checks}`);

            if (checks === 3) {
                throw new Error("a session has it now");
            }
        }),
        /a session has it now/,
    );
    assert.equal(checks, 3);
    assert.equal(existsSync(worktree.path), true);
});

test("start-up recovery never removes a half-made worktree that holds work or that a session uses", async () => {
    const cases = [
        await halfMade("committed", (tree) => {
            writeFileSync(join(tree.path, "work.txt"), "work\n");
            gitIn(tree.path, "add", "work.txt");
            gitIn(tree.path, "commit", "-qm", "work");
        }),
        await halfMade("detached", (tree) => {
            // A commit on a detached HEAD: the branch stays at its base, and the folder is clean.
            gitIn(tree.path, "checkout", "-q", "--detach");
            writeFileSync(join(tree.path, "detached.txt"), "work\n");
            gitIn(tree.path, "add", "detached.txt");
            gitIn(tree.path, "commit", "-qm", "detached work");
        }),
        await halfMade("dirty", (tree) => {
            writeFileSync(join(tree.path, "app", "main.ts"), "export const answer = 3;\n");
        }),
        await halfMade("used", async (tree, dataDir) => {
            const other = await openApp(scriptedModel(route), dataDir);

            other.config.lastModel ??= {
                provider: "faux",
                modelId: "faux-1",
                thinkingLevel: "off",
            };
            await other.commands.createSession(owner(other), { cwd: join(tree.path, "app") });
            await other.close();
        }),
    ];

    const control = await halfMade("clean", () => {});

    for (const { worktree, dataDir } of cases) {
        const next = await openApp(scriptedModel(route), dataDir);

        try {
            assert.equal(existsSync(worktree.path), true, `${worktree.path} stays`);
            assert.match(gitIn(cleanRepo(), "branch", "--list", worktree.branch), /pocket\//);
            assert.equal(
                existsSync(join(dataDir, "worktree-pending", `${basename(worktree.path)}.json`)),
                false,
                "its record goes",
            );
        } finally {
            await next.close();
        }
    }

    // The same with nothing in it, and nobody's: it goes.
    const next = await openApp(scriptedModel(route), control.dataDir);

    try {
        assert.equal(existsSync(control.worktree.path), false);
        assert.equal(gitIn(cleanRepo(), "branch", "--list", control.worktree.branch), "");
    } finally {
        await next.close();
    }
});

test("start-up recovery deletes no branch that a record names but Pocket did not make", async () => {
    gitIn(cleanRepo(), "branch", "kept-feature");
    const { worktree, dataDir } = await halfMade(
        "named",
        () => {},
        (tree) => ({ ...tree, branch: "kept-feature" }),
    );
    const next = await openApp(scriptedModel(route), dataDir);

    try {
        // Long enough for start-up work that runs on its own.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        assert.match(gitIn(cleanRepo(), "branch", "--list", "kept-feature"), /kept-feature/);
        assert.equal(existsSync(worktree.path), true, "a record that does not fit touches nothing");
    } finally {
        await next.close();
    }
});

test("a worktree record that cannot go does not take the session's worktree with it", async () => {
    const pending = join(root, "data", "worktree-pending");
    const place = await app.commands.inPlace(join(repo, "app"), true, "locked record", (made) => {
        // The record is held (as a virus scanner on Windows can): removing it fails.
        const file = join(pending, `${basename(made.worktree!.path)}.json`);

        rmSync(file);
        mkdirSync(join(file, "held"), { recursive: true });

        return Promise.resolve(made);
    });

    assert.equal(existsSync(place.worktree!.path), true, "the worktree stays");
    assert.match(gitIn(repo, "branch", "--list", place.worktree!.branch), /pocket\//);
    rmSync(join(pending, `${basename(place.worktree!.path)}.json`), { recursive: true });
    await discardWorktree(place.worktree!);
});

test("worktree add runs one at a time per repository, and a branch git made before it failed goes", async () => {
    const outDir = join(root, "serial-worktrees");
    let active = 0;
    let most = 0;

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] !== "worktree" || args[1] !== "add") {
            return runGit(cwd, args, options);
        }

        active++;
        most = Math.max(most, active);

        try {
            await new Promise((resolve) => setTimeout(resolve, 30));

            return await runGit(cwd, args, options);
        } finally {
            active--;
        }
    });

    try {
        const made = await Promise.all(
            Array.from({ length: 4 }, (_, i) =>
                createWorktree(repo, outDir, `serial-${String(i)}`),
            ),
        );

        assert.equal(most, 1, "no two `git worktree add` in one repository at once");
        await Promise.all(made.map((each) => discardWorktree(each.worktree)));

        // Git makes the branch, then dies reading another worktree's half-written `commondir`.
        let branch = "";

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                branch = args[3]!;

                throw new GitError(
                    "Preparing worktree (new branch)\nfatal: failed to read .git/worktrees/x/commondir: No error",
                    128,
                );
            }

            return runGit(cwd, args, options);
        });
        await assert.rejects(createWorktree(repo, outDir, "dies"), /commondir/);
        assert.notEqual(branch, "");
        assert.equal(gitIn(repo, "branch", "--list", branch), "", "the branch it made went");
    } finally {
        setWorktreeGitForTest();
    }
});

test("git has half an hour to write a checkout, however busy the disk is", async () => {
    const limits: Record<string, number | undefined> = {};

    setWorktreeGitForTest(async (cwd, args, options) => {
        limits[args.slice(0, 2).join(" ")] = options?.timeoutMs;

        return runGit(cwd, args, options);
    });

    try {
        const { worktree } = await createWorktree(repo, join(root, "slow-worktrees"), "limits");

        await discardWorktree(worktree);

        for (const command of [
            "worktree add",
            "stash apply",
            "status --porcelain=v1",
            "stash create",
            "ls-files --others",
            "worktree remove",
        ]) {
            assert.equal(limits[command], 30 * 60_000, command);
        }
    } finally {
        setWorktreeGitForTest();
    }
});

/** A repository whose files each take a while to write, as on a busy disk. */
function slowRepo(name: string): string {
    const slow = join(root, name);

    mkdirSync(slow);
    gitIn(slow, "init", "-q");
    gitIn(slow, "config", "user.email", "t@example.com");
    gitIn(slow, "config", "user.name", "T");
    writeFileSync(join(slow, ".gitattributes"), "*.txt filter=slow\n");

    for (let i = 0; i < 60; i++) {
        writeFileSync(join(slow, `f${String(i)}.txt`), `${String(i)}\n`);
    }

    gitIn(slow, "add", "-A");
    gitIn(slow, "commit", "-qm", "init");
    gitIn(slow, "config", "filter.slow.clean", "cat");
    gitIn(slow, "config", "filter.slow.smudge", "sleep 0.1; cat");

    return slow;
}

test("a worktree add stopped at its limit says so with none of git's progress, and leaves nothing", async () => {
    const slow = slowRepo("late-repo");
    let printed = "";
    let made: string[] = [];

    /** Nothing of the worktree is left: no folder, no entry in git, no branch. */
    const nothingLeft = () => {
        assert.equal(made.length, 2);
        assert.equal(existsSync(made[1]!), false, "no folder");
        assert.equal(gitIn(slow, "worktree", "list").split("\n").length, 1, "no entry in git");
        assert.equal(gitIn(slow, "branch", "--list", made[0]!), "", "no branch");
    };

    setWorktreeGitForTest((cwd, args, options) => {
        const add = args[0] === "worktree" && args[1] === "add";

        if (add) {
            made = [args[3]!, args[2]!];
        }

        // Past two seconds git reports its progress.
        return runGit(cwd, args, { ...options, ...(add ? { timeoutMs: 2500 } : {}) });
    });

    try {
        await assert.rejects(createWorktree(slow, join(root, "late"), "late"), (error: Error) => {
            printed = error.message;

            return error instanceof GitError;
        });
        assert.equal(printed, "Git took longer than 2.5 seconds to make the worktree.");
        // Also once git's own child, which outlives it, has had time to write.
        await new Promise((resolve) => setTimeout(resolve, 500));
        nothingLeft();

        // Git that dies with no chance to clean up leaves all three.
        setWorktreeGitForTest(async (cwd, args, options) => {
            const out = await runGit(cwd, args, options);

            if (args[0] === "worktree" && args[1] === "add") {
                made = [args[3]!, args[2]!];
                writeFileSync(join(made[1]!, "half.txt"), "half\n");

                throw new GitError("fatal: killed", undefined);
            }

            return out;
        });
        await assert.rejects(createWorktree(slow, join(root, "late"), "killed"), /killed/);
        nothingLeft();
    } finally {
        setWorktreeGitForTest();
    }

    // Another failure keeps git's reason, and only that.
    gitIn(slow, "config", "filter.slow.smudge", "exit 3");
    gitIn(slow, "config", "filter.slow.required", "true");
    await assert.rejects(createWorktree(slow, join(root, "late"), "fails"), (error: Error) => {
        assert.match(error.message, /smudge filter slow failed/);
        assert.doesNotMatch(error.message, /Preparing worktree|Updating files/);

        return true;
    });
});

test("git with a signal that is stopped already fails, also when the command is a fast one", async () => {
    for (const options of [{}, { allowExit: [1] }, { timeoutMs: 0 }]) {
        await assert.rejects(
            runGit(repo, ["rev-parse", "HEAD"], { ...options, signal: AbortSignal.abort() }),
            (error: Error) => error instanceof GitError && error.message === "Git was stopped.",
        );
    }
});

test("a stop ends a slow add and a wait for the repository, cleans up, and frees it for the next", async () => {
    const slow = slowRepo("stopped-repo");
    const outDir = join(root, "stopped");
    const [first, second] = [new AbortController(), new AbortController()];
    let begun = false;

    setWorktreeGitForTest((cwd, args, options) => {
        begun ||= args[0] === "worktree" && args[1] === "add";

        return runGit(cwd, args, options);
    });

    try {
        const adding = createWorktree(slow, outDir, "stopped", undefined, first.signal);

        void adding.catch(() => {});

        while (!begun) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        // One that only waits for its turn leaves at once; the add goes on.
        const waiting = createWorktree(slow, outDir, "waiting", undefined, second.signal);

        void waiting.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 200));
        second.abort();
        await assert.rejects(waiting, { name: "AbortError" });
        assert.equal(readdirSync(outDir).length, 1, "the first is still at work");

        first.abort();
        await assert.rejects(adding, { name: "AbortError" });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.deepEqual(readdirSync(outDir), [], "no folder");
        assert.equal(gitIn(slow, "worktree", "list").split("\n").length, 1, "no entry in git");
        assert.equal(gitIn(slow, "branch", "--list", "pocket/*"), "", "no branch");

        gitIn(slow, "config", "filter.slow.smudge", "cat");
        const { worktree } = await createWorktree(slow, outDir, "next");

        assert.equal(existsSync(join(worktree.path, "f59.txt")), true);
        await discardWorktree(worktree);

        // The changes are read once for all who wait for them: that git ends with the last of them.
        writeFileSync(join(slow, "f1.txt"), "changed\n");
        const reading = Promise.withResolvers<AbortSignal>();
        const stops = [new AbortController(), new AbortController()];

        setWorktreeGitForTest((cwd, args, options) => {
            if (args[0] === "stash" && args[1] === "create") {
                reading.resolve(options!.signal!);

                return new Promise((_resolve, reject) => {
                    options!.signal!.addEventListener("abort", () => {
                        reject(new GitError("Git was stopped.", undefined));
                    });
                });
            }

            return runGit(cwd, args, options);
        });
        const both = stops.map((stop) =>
            assert.rejects(createWorktree(slow, outDir, "read", undefined, stop.signal), {
                name: "AbortError",
            }),
        );
        const read = await reading.promise;

        stops[0]!.abort();
        await both[0];
        assert.equal(read.aborted, false, "another still waits for it");
        stops[1]!.abort();
        await both[1];
        assert.equal(read.aborted, true);
        setWorktreeGitForTest();
        await discardWorktree((await createWorktree(slow, outDir, "after")).worktree);

        // A stop while the changes are applied undoes the whole worktree.
        const third = new AbortController();

        setWorktreeGitForTest((cwd, args, options) => {
            if (args[0] === "stash" && args[1] === "apply") {
                third.abort();
            }

            return runGit(cwd, args, options);
        });
        await assert.rejects(createWorktree(slow, outDir, "applied", undefined, third.signal), {
            name: "AbortError",
        });
        assert.deepEqual(readdirSync(outDir), []);
        assert.equal(gitIn(slow, "branch", "--list", "pocket/*"), "");
    } finally {
        setWorktreeGitForTest();
    }
});

test("a stop keeps a new worktree where someone committed, or where a session works", async () => {
    const own = initWorktreeRepo(join(root, "kept-repo"), { "a.txt": "a\n" });

    const commit = (cwd: string): void => {
        gitIn(cwd, "commit", "-q", "--allow-empty", "-m", "work");
    };

    writeFileSync(join(own, "a.txt"), "changed\n");

    /** Runs `during` in the new worktree while `step` runs, then stops the start. Returns what the error says. */
    const stopped = async (
        step: string,
        during: (path: string) => Promise<void> | void,
        role: "owner" | "guest" = "owner",
    ) => {
        const stop = new AbortController();
        let path = "";
        let message = "";
        let failed: unknown;

        setWorktreeGitForTest(async (cwd, args, options) => {
            const command = args.slice(0, 2).join(" ");
            const out = await runGit(cwd, args, options);

            path = command === "worktree add" ? args[2]! : path;

            if (command === step) {
                try {
                    await during(path);
                } catch (error) {
                    failed = error;
                }

                stop.abort(new Error("stopped"));

                throw new GitError("Git was stopped.", undefined);
            }

            return out;
        });

        try {
            await assert.rejects(
                app.commands.inPlace(own, true, "kept", () => assert.fail("no session"), {
                    isOwner: role === "owner",
                    signal: stop.signal,
                }),
                (error: Error) => {
                    message = error.message;

                    return true;
                },
            );
        } finally {
            setWorktreeGitForTest();
        }

        // What a test does there must have happened: without it, the rest proves nothing.
        assert.equal(failed, undefined);

        return { path, branch: `pocket/${basename(path)}`, message };
    };

    /** Git hides `.git` on Windows, and a hidden file cannot be written over there: it is made again. */
    const writePointer = (path: string, text: string) => {
        rmSync(join(path, ".git"));
        writeFileSync(join(path, ".git"), text);
    };

    for (const step of ["worktree add", "stash apply"]) {
        for (const detached of [false, true]) {
            const kept = await stopped(step, (path) => {
                if (detached) {
                    gitIn(path, "checkout", "-q", "--detach");
                }

                commit(path);
            });

            assert.equal(gitIn(kept.path, "log", "-1", "--format=%s"), "work", "the commit stays");
            assert.notEqual(gitIn(own, "branch", "--list", kept.branch), "");
            assert.ok(kept.message.includes(kept.path), kept.message);
            assert.ok(kept.message.includes(kept.branch), kept.message);
        }

        // A session that moved there.
        const { id } = await app.commands.createSession(owner(app), { cwd: own });
        const used = await stopped(step, async (path) => {
            await app.commands.configure(id, owner(app), { cwd: path });
        });

        assert.equal(existsSync(join(used.path, "a.txt")), true);
        assert.match(used.message, /works in it/);
        assert.ok(used.message.includes(used.path), used.message);
    }

    // Git that cannot say if the folder holds a commit: at its limit, with a fatal error, or as a finished checkout has
    // no HEAD.
    for (const exit of [undefined, 128, 1]) {
        const unsure = await stopped("worktree add", (path) => {
            gitIn(path, "checkout", "-q", "--detach");
            commit(path);
            setWorktreeGitForTest((cwd, args, options) =>
                args[0] === "rev-parse" && args.at(-1) === "HEAD"
                    ? Promise.reject(new GitError("fatal: no answer", exit))
                    : runGit(cwd, args, options),
            );
        });

        assert.equal(gitIn(unsure.path, "log", "-1", "--format=%s"), "work", String(exit));
        assert.notEqual(gitIn(own, "branch", "--list", unsure.branch), "");
        assert.match(unsure.message, /git cannot tell if there are commits: .*no answer/);
        assert.ok(unsure.message.includes(unsure.path) && unsure.message.includes(unsure.branch));
    }

    // One that git did not finish, or whose records it deleted as it was stopped, goes. With any less than that, both
    // stay.
    const head = (admin: string) => join(admin, "HEAD");
    const none = "ref: refs/heads/none\n";
    const elsewhere = join(root, "no-such-repo", ".git", "worktrees");

    for (const [what, goes, change] of [
        ["no records", true, (admin) => rmSync(admin, { recursive: true })],
        [
            "neither HEAD nor index",
            true,
            (admin) => {
                rmSync(head(admin));
                rmSync(join(admin, "index"));
            },
        ],
        ["no HEAD, but an index", false, (admin) => rmSync(head(admin))],
        [
            "a HEAD, but no index",
            false,
            (admin) => {
                writeFileSync(head(admin), none);
                rmSync(join(admin, "index"));
            },
        ],
        ["a broken HEAD", false, (admin) => writeFileSync(head(admin), "broken\n")],
        ["a malformed .git", false, (_admin, path) => writePointer(path, "gone\n")],
        [
            "a .git that names another repository",
            false,
            (_admin, path) => writePointer(path, `gitdir: ${join(elsewhere, basename(path))}\n`),
        ],
        [
            "a .git that names another worktree",
            false,
            (admin, path) => writePointer(path, `gitdir: ${admin}-other\n`),
        ],
    ] as [string, boolean, (admin: string, path: string) => void][]) {
        const partial = await stopped("worktree add", (path) =>
            change(gitIn(path, "rev-parse", "--absolute-git-dir"), path),
        );

        assert.equal(existsSync(join(partial.path, "a.txt")), !goes, what);
        assert.equal(gitIn(own, "branch", "--list", partial.branch) === "", goes, what);
        assert.match(
            partial.message,
            goes ? /^stopped$/ : /git cannot tell if there are commits/,
            what,
        );
    }

    // With neither, all of it goes.
    const gone = await stopped("stash apply", () => {});

    assert.equal(gone.message, "stopped");
    assert.equal(existsSync(gone.path), false);
    assert.equal(gitIn(own, "branch", "--list", gone.branch), "");

    // What a guest reads names neither the folder nor what git said.
    const guest = await stopped("stash apply", commit, "guest");

    assert.equal(existsSync(guest.path), true);
    assert.equal(
        guest.message,
        "The start failed, and its clean-up is not complete. The owner can see the details.",
    );
});

test("when the session and the clean-up both fail, the owner reads both, and a guest that it failed", async () => {
    const own = initWorktreeRepo(join(root, "both-fail-repo"), { "a.txt": "a\n" });

    for (const isOwner of [true, false]) {
        let made: { path: string; branch: string } | undefined;

        setWorktreeGitForTest((cwd, args, options) =>
            args[0] === "worktree" && args[1] === "remove"
                ? Promise.reject(new GitError("fatal: no removal", 128))
                : runGit(cwd, args, options),
        );

        try {
            await assert.rejects(
                app.commands.inPlace(
                    own,
                    true,
                    "both",
                    ({ worktree }) => {
                        made = worktree;

                        return Promise.reject(new Error("no session"));
                    },
                    { isOwner },
                ),
                (error: Error) => {
                    for (const part of ["no session", "no removal", made!.path, made!.branch]) {
                        assert.equal(error.message.includes(part), isOwner, error.message);
                    }

                    return true;
                },
            );
        } finally {
            setWorktreeGitForTest();
        }
    }
});

test("when the clean-up after a failed worktree fails too, the error says where what is left is", async () => {
    const own = initWorktreeRepo(join(root, "half-undone-repo"), { "a.txt": "a\n" });
    const outDir = join(root, "half-undone");

    // The add fails and its branch cannot go; then, the add is fine, and the changes and the removal fail.
    for (const failing of [
        ["worktree add", "update-ref -d"],
        ["stash apply", "worktree remove"],
    ]) {
        let branch = "";

        writeFileSync(join(own, "a.txt"), failing[0]!);
        setWorktreeGitForTest((cwd, args, options) => {
            const command = args.slice(0, 2).join(" ");

            if (command === "branch --no-track") {
                branch = args[2]!;
            }

            return failing.includes(command)
                ? Promise.reject(new GitError(`fatal: no ${command}`, 128))
                : runGit(cwd, args, options);
        });

        try {
            await assert.rejects(createWorktree(own, outDir, "half"), (error: Error) => {
                assert.ok(error.message.includes(`fatal: no ${failing[0]!}`), error.message);
                assert.ok(error.message.includes(`fatal: no ${failing[1]!}`), error.message);
                assert.ok(error.message.includes(join(outDir, basename(branch))), error.message);
                assert.ok(error.message.includes(branch));

                return true;
            });
        } finally {
            setWorktreeGitForTest();
        }
    }
});

test("start-up recovery leaves a branch that no worktree shows to be Pocket's", async () => {
    const { worktree, dataDir } = await halfMade("no-folder", (tree) => {
        // Stopped after the record and the folder, before git: the branch at the same commit came from elsewhere.
        gitIn(cleanRepo(), "worktree", "remove", "--force", tree.path);
        mkdirSync(tree.path);
    });
    const next = await openApp(scriptedModel(route), dataDir);

    try {
        assert.equal(existsSync(worktree.path), false, "the empty folder goes");
        assert.match(gitIn(cleanRepo(), "branch", "--list", worktree.branch), /pocket\//);
        assert.deepEqual(readdirSync(join(dataDir, "worktree-pending")), []);
    } finally {
        await next.close();
    }
});

test("a failed worktree add deletes only what that try made", async () => {
    const own = join(root, "own-repo");
    const outDir = join(root, "own-worktrees");
    const lock = () => new GitError("Unable to create '.git/index.lock': File exists.", 128);

    mkdirSync(own);
    gitIn(own, "init", "-q");
    gitIn(own, "config", "user.email", "t@example.com");
    gitIn(own, "config", "user.name", "T");
    writeFileSync(join(own, "a.txt"), "a\n");
    gitIn(own, "add", "-A");
    gitIn(own, "commit", "-qm", "init");

    /** Runs a creation where `onAdd` stands in for git's try number `n`; returns the error and the names used. */
    const failing = async (
        onAdd: (
            n: number,
            add: () => Promise<string>,
            branch: string,
            path: string,
        ) => Promise<string>,
        beforeBranch: (branch: string) => void = () => {},
        // Right after a try is undone, and before the next.
        afterUndo: (branch: string, path: string) => void = () => {},
    ) => {
        const records: string[] = [];
        let tries = 0;
        let branch = "";
        let path = "";
        let message = "";

        setWorktreeGitForTest(async (cwd, args, options) => {
            const run = () => runGit(cwd, args, options);

            if (args[0] === "branch" && args[1] === "--no-track") {
                branch = args[2]!;
                beforeBranch(branch);
            }

            if (args[0] !== "worktree" || args[1] !== "add") {
                return run();
            }

            path = args[2]!;

            return onAdd((tries += 1), run, branch, path);
        });

        try {
            await assert.rejects(
                createWorktree(own, outDir, "own", {
                    root: () => mkdirSync(outDir, { recursive: true }),
                    adding: () => records.push("adding"),
                    undone: () => {
                        records.push("undone");
                        afterUndo(branch, path);
                    },
                    created: () => {},
                    check: () => {},
                }),
                (error: Error) => {
                    message = error.message;

                    return true;
                },
            );
        } finally {
            setWorktreeGitForTest();
        }

        return { branch, path, message, records, tries };
    };

    const branches = (name: string) => gitIn(own, "branch", "--list", name);

    // Someone makes the branch, at the same commit, just before git does: git refuses it.
    const branch = await failing(
        (_n, add) => add(),
        (name) => gitIn(own, "branch", name),
    );

    assert.match(branch.message, /already exists/);
    assert.notEqual(branches(branch.branch), "", "someone else's branch stays");
    assert.ok(
        branch.message.includes(
            `Left in place, as it may be someone else's: branch ${branch.branch}`,
        ),
    );
    assert.deepEqual(readdirSync(outDir), [], "this call's folder went");
    assert.deepEqual(branch.records, ["adding", "undone"], "and no record names the branch");

    // The first try hits a lock; before the second, a folder or a branch of that name is there.
    for (const kind of ["folder", "branch"]) {
        const retried = await failing(
            () => Promise.reject(lock()),
            () => {},
            (name, path) => {
                if (kind === "folder") {
                    mkdirSync(path);
                    writeFileSync(join(path, "theirs.txt"), "theirs\n");
                } else {
                    gitIn(own, "branch", name);
                }
            },
        );

        assert.equal(retried.tries, 1, "git is not asked again");
        assert.match(retried.message, /is there already/);
        assert.deepEqual(retried.records, ["adding", "undone"]);

        if (kind === "folder") {
            assert.equal(existsSync(join(retried.path, "theirs.txt")), true);
        } else {
            assert.notEqual(branches(retried.branch), "");
        }
    }

    // Another folder took the place of this call's, and the branch moved on: both stay, and the error names them.
    const swapped = await failing(async (_n, add, name, path) => {
        await add();
        renameSync(path, `${path}-moved`);
        mkdirSync(path);
        gitIn(own, "commit", "-q", "--allow-empty", "-m", "next");
        gitIn(own, "update-ref", `refs/heads/${name}`, "HEAD");

        throw new GitError("fatal: broken", 128);
    });

    assert.equal(existsSync(swapped.path), true);
    assert.notEqual(branches(swapped.branch), "");
    assert.ok(swapped.message.includes(swapped.path) && swapped.message.includes(swapped.branch));
});

test("clean snapshot skips stash create without writing index (shifted mtime), while dirty, MM, and failed status still run or fail closed", async () => {
    const clean = initWorktreeRepo(join(root, "snapshot-clean"), { "tracked.txt": "fixed\n" });
    const outDir = join(root, "snapshot-clean-out");
    const tracked = join(clean, "tracked.txt");
    const indexPath = join(clean, ".git", "index");

    let stashCreates = 0;
    let failStatus = false;

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "status" && failStatus) {
            throw new GitError("simulated tracked status failure", 128);
        }

        if (args[0] === "stash" && args[1] === "create") {
            stashCreates++;
        }

        return runGit(cwd, args, options);
    });

    try {
        writeFileSync(join(clean, "new.txt"), "untracked\n");
        const indexBefore = readFileSync(indexPath);
        const shiftedSec = statSync(tracked).mtimeMs / 1000 - 1;

        utimesSync(tracked, shiftedSec, shiftedSec);
        const m1 = await createWorktree(clean, outDir, "shifted");

        assert.equal(stashCreates, 0, "tracked-clean snapshot must skip git stash create");
        assert.equal(
            readFileSync(indexPath).equals(indexBefore),
            true,
            "tracked-clean preflight must not rewrite .git/index",
        );
        assert.equal(readFileSync(join(m1.worktree.path, "tracked.txt"), "utf8"), "fixed\n");
        assert.equal(readFileSync(join(m1.worktree.path, "new.txt"), "utf8"), "untracked\n");
        await discardWorktree(m1.worktree);

        writeFileSync(tracked, "staged\n");
        gitIn(clean, "add", "tracked.txt");
        writeFileSync(tracked, "fixed\n");
        const m2 = await createWorktree(clean, outDir, "mm");

        assert.equal(
            stashCreates,
            1,
            "MM staged reversal must not take the tracked-clean shortcut",
        );
        await discardWorktree(m2.worktree);
        gitIn(clean, "reset", "-q", "HEAD", "--", "tracked.txt");

        writeFileSync(tracked, "FIXED\n");
        utimesSync(tracked, shiftedSec, shiftedSec);
        const m3 = await createWorktree(clean, outDir, "dirty");

        assert.equal(stashCreates, 2);
        assert.equal(readFileSync(join(m3.worktree.path, "tracked.txt"), "utf8"), "FIXED\n");
        await discardWorktree(m3.worktree);
        writeFileSync(tracked, "fixed\n");

        failStatus = true;
        await assert.rejects(createWorktree(clean, outDir, "status-fail"), {
            status: 500,
            message: /simulated tracked status failure/,
        });
        failStatus = false;

        if (canEnforcePosixPermissions()) {
            chmodSync(tracked, 0o000);

            try {
                await assert.rejects(createWorktree(clean, outDir, "unreadable"), { status: 500 });
            } finally {
                chmodSync(tracked, 0o644);
            }
        }
    } finally {
        setWorktreeGitForTest();
    }
});
