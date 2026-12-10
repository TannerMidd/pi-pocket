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
import { execFileSync } from "node:child_process";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SubagentsDoc } from "../src/server/docs.ts";
import { git as runGit, GitError } from "../src/server/git.ts";
import {
    checkWorktreeDestination,
    createWorktree,
    discardWorktree,
    parseDriverConfigKeys,
    setWorktreeGitForTest,
    type WorktreeDestProbe,
    worktreeReportFacts,
} from "../src/server/worktrees.ts";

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

    await Promise.all(made.map((entry) => discardWorktree(entry.worktree)));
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
        Promise.all(wave1.slice(2).map((entry) => discardWorktree(entry.worktree))),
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
        discardWorktree(multi.worktree),
        discardWorktree(conflictTree.worktree),
        ...wave2.map((entry) => discardWorktree(entry.worktree)),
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

        // 2. While `branch -D` holds the exclusive lock, concurrent create (including snapshot) and discard wait.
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
            if (args[0] === "branch" && args[1] === "-D" && args[2] === seed2.worktree.branch) {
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
            "create snapshot and other discards must not read git config while branch -D holds the exclusive lock",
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
                createdPath = args[4]!;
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
                retryPath = args[4]!;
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

test("transient sibling worktree commondir empty-read race retries once exclusively after settling, while persistent corruption, non-zero FS errors, unsafe paths, and partial own worktrees fail closed", async () => {
    const raceRepo = join(root, "commondir-race-repo");
    const outDir = join(root, "commondir-race-worktrees");

    mkdirSync(raceRepo, { recursive: true });
    writeFileSync(join(raceRepo, "file.txt"), "base\n");
    execFileSync("git", ["init", "-q"], { cwd: raceRepo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: raceRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: raceRepo });
    execFileSync("git", ["add", "."], { cwd: raceRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: raceRepo });
    // Leave a dirty tracked change so `stash apply` runs inside `withRepoRead`.
    writeFileSync(join(raceRepo, "file.txt"), "dirty\n");

    try {
        // 1. Positive modeled macOS race: sibling holds `withRepoRead`, racer hits
        //    `fatal: failed to read .git/worktrees/sib-worker/commondir: Undefined error: 0`,
        //    waits for `withRepoLock` until sibling settles with a real non-empty commondir,
        //    and retries `worktree add` once cleanly.
        let releaseSibling!: () => void;
        let siblingInApply!: () => void;
        let racerHitRace!: () => void;
        const siblingReady = new Promise<void>((resolve) => {
            siblingInApply = resolve;
        });
        const siblingGate = new Promise<void>((resolve) => {
            releaseSibling = resolve;
        });
        const racerFailedOnce = new Promise<void>((resolve) => {
            racerHitRace = resolve;
        });
        let racerAddCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "stash" && args[1] === "apply" && cwd.endsWith("sib-worker")) {
                siblingInApply();
                await siblingGate;
            }

            if (args[0] === "worktree" && args[1] === "add" && args[4]?.endsWith("racer-worker")) {
                racerAddCalls++;

                if (racerAddCalls === 1) {
                    racerHitRace();

                    throw new GitError(
                        "fatal: failed to read .git/worktrees/sib-worker/commondir: Undefined error: 0",
                        128,
                    );
                }
            }

            return await runGit(cwd, args, options);
        });

        const siblingPromise = createWorktree(raceRepo, outDir, "sib", undefined, {
            name: "sib-worker",
        });

        await siblingReady;

        const racerPromise = createWorktree(raceRepo, outDir, "racer", undefined, {
            name: "racer-worker",
        });

        await racerFailedOnce;

        // Give the event loop several turns: racer MUST wait for withRepoLock rather than retrying while sibling is active.
        for (let i = 0; i < 6; i++) {
            await new Promise((resolve) => setImmediate(resolve));
        }

        assert.equal(racerAddCalls, 1, "retry must wait for withRepoLock while sibling is active");

        releaseSibling();

        const [siblingRes, racerRes] = await Promise.all([siblingPromise, racerPromise]);

        assert.equal(
            racerAddCalls,
            2,
            "racer retries worktree add exactly once after sibling settles",
        );
        const restoredText = readFileSync(join(racerRes.worktree.path, "file.txt"), "utf8");

        assert.equal(restoredText.replace(/\r\n/g, "\n"), "dirty\n");

        setWorktreeGitForTest();
        await Promise.all([
            discardWorktree(siblingRes.worktree),
            discardWorktree(racerRes.worktree),
        ]);

        // 2. Negative case: persistent 0-byte sibling commondir corruption on disk MUST NOT retry.
        const corruptDir = join(raceRepo, ".git", "worktrees", "corrupt-wt");

        mkdirSync(corruptDir, { recursive: true });
        writeFileSync(join(corruptDir, "gitdir"), `${join(outDir, "corrupt-wt", ".git")}\n`);
        writeFileSync(join(corruptDir, "commondir"), "");

        let corruptCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                corruptCalls++;

                throw new GitError(
                    "fatal: failed to read .git/worktrees/corrupt-wt/commondir: Undefined error: 0",
                    128,
                );
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(
            createWorktree(raceRepo, outDir, "corrupt-check", undefined, { name: "corrupt-check" }),
            /failed to read .*corrupt-wt.*commondir/,
        );
        assert.equal(corruptCalls, 1, "persistent 0-byte commondir corruption must NOT retry");
        rmSync(corruptDir, { recursive: true, force: true });

        // 3. Negative case: missing commondir inside an existing sibling admin dir MUST NOT retry.
        const incompleteDir = join(raceRepo, ".git", "worktrees", "incomplete-wt");

        mkdirSync(incompleteDir, { recursive: true });
        writeFileSync(join(incompleteDir, "gitdir"), `${join(outDir, "incomplete-wt", ".git")}\n`);

        let incompleteCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                incompleteCalls++;

                throw new GitError(
                    "fatal: failed to read .git/worktrees/incomplete-wt/commondir: Undefined error: 0",
                    128,
                );
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(
            createWorktree(raceRepo, outDir, "incomplete-check", undefined, {
                name: "incomplete-check",
            }),
            /incomplete-wt/,
        );
        assert.equal(
            incompleteCalls,
            1,
            "missing commondir in existing sibling dir must NOT retry",
        );
        rmSync(incompleteDir, { recursive: true, force: true });

        // 4. Negative cases: real OS filesystem errors, unsafe/outside paths, and own-worktree error MUST NOT retry.
        const nonRetryableMessages = [
            "fatal: failed to read .git/worktrees/other-wt/commondir: Permission denied",
            "fatal: failed to read .git/worktrees/other-wt/commondir: No such file or directory",
            "fatal: failed to read .git/worktrees/../evil/commondir: Undefined error: 0",
            "fatal: failed to read /nonexistent-repo/.git/worktrees/other-wt/commondir: Undefined error: 0",
            "fatal: failed to read .git/worktrees/own-wt/commondir: Undefined error: 0",
        ];

        for (const [idx, message] of nonRetryableMessages.entries()) {
            let calls = 0;

            setWorktreeGitForTest(async (cwd, args, options) => {
                if (args[0] === "worktree" && args[1] === "add") {
                    calls++;

                    throw new GitError(message, 128);
                }

                return await runGit(cwd, args, options);
            });

            await assert.rejects(
                createWorktree(raceRepo, outDir, `neg-${String(idx)}`, undefined, {
                    name: idx === 4 ? "own-wt" : `neg-${String(idx)}`,
                }),
                /failed to read/,
            );
            assert.equal(calls, 1, `must not retry non-race error: ${message}`);
        }

        // 5. Negative case: partially-created current worktree directory MUST NOT retry.
        const partialPath = join(outDir, "partial-wt");
        let partialCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                partialCalls++;
                mkdirSync(partialPath, { recursive: true });

                throw new GitError(
                    "fatal: failed to read .git/worktrees/other-wt/commondir: Undefined error: 0",
                    128,
                );
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(
            createWorktree(raceRepo, outDir, "partial", undefined, { name: "partial-wt" }),
            /failed to read/,
        );
        assert.equal(partialCalls, 1, "partially-created current worktree must NOT retry");
        rmSync(partialPath, { recursive: true, force: true });
    } finally {
        setWorktreeGitForTest();
    }
});

test("real git worktree add -b commondir race after branch creation retries exclusively with the created branch, handles Windows CRLF No error output, and fails closed on pre-existing or mismatched refs", async () => {
    const realRaceRepo = join(root, "commondir-real-race-repo");
    const outDir = join(root, "commondir-real-race-worktrees");

    mkdirSync(realRaceRepo, { recursive: true });
    writeFileSync(join(realRaceRepo, "file.txt"), "base\n");
    execFileSync("git", ["init", "-q"], { cwd: realRaceRepo });
    execFileSync("git", ["config", "--local", "core.autocrlf", "false"], { cwd: realRaceRepo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: realRaceRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: realRaceRepo });
    execFileSync("git", ["add", "."], { cwd: realRaceRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: realRaceRepo });
    const firstCommit = gitIn(realRaceRepo, "rev-parse", "HEAD");

    writeFileSync(join(realRaceRepo, "file.txt"), "second\n");
    execFileSync("git", ["add", "."], { cwd: realRaceRepo });
    execFileSync("git", ["commit", "-q", "-m", "second"], { cwd: realRaceRepo });
    const headCommit = gitIn(realRaceRepo, "rev-parse", "HEAD");

    writeFileSync(join(realRaceRepo, "file.txt"), "dirty\n");

    try {
        // 1. Real git binary hits 0-byte sibling commondir AFTER `git worktree add -b` has
        //    spawned `git branch` and created `refs/heads/pocket/racer-real`.
        let releaseSibling!: () => void;
        let siblingInApply!: () => void;
        let racerFailedOnce!: () => void;
        const siblingReady = new Promise<void>((resolve) => {
            siblingInApply = resolve;
        });
        const siblingGate = new Promise<void>((resolve) => {
            releaseSibling = resolve;
        });
        const racerFailedPromise = new Promise<void>((resolve) => {
            racerFailedOnce = resolve;
        });
        const racerCalls: string[][] = [];

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "stash" && args[1] === "apply" && cwd.endsWith("sib-real")) {
                siblingInApply();
                await siblingGate;
            }

            const isRacerAdd =
                args[0] === "worktree" &&
                args[1] === "add" &&
                args.some((arg) => arg.endsWith("racer-real"));

            if (isRacerAdd) {
                racerCalls.push([...args]);

                try {
                    return await runGit(cwd, args, options);
                } catch (error) {
                    if (racerCalls.length === 1) {
                        racerFailedOnce();
                    }

                    throw error;
                }
            }

            return await runGit(cwd, args, options);
        });

        const siblingPromise = createWorktree(realRaceRepo, outDir, "sib-real", undefined, {
            name: "sib-real",
        });

        await siblingReady;

        // Truncate sibling's commondir to 0 bytes to reproduce the exact `O_CREAT|O_TRUNC` window.
        const siblingCommonDir = join(realRaceRepo, ".git", "worktrees", "sib-real", "commondir");
        const savedCommonDir = readFileSync(siblingCommonDir, "utf8");

        writeFileSync(siblingCommonDir, "");

        const racerPromise = createWorktree(realRaceRepo, outDir, "racer-real", undefined, {
            name: "racer-real",
        });

        await racerFailedPromise;

        // Real `git worktree add -b` already created `refs/heads/pocket/racer-real` before failing.
        assert.equal(
            readFileSync(
                join(realRaceRepo, ".git", "refs", "heads", "pocket", "racer-real"),
                "utf8",
            ).trim(),
            headCommit,
        );
        assert.equal(existsSync(join(outDir, "racer-real")), false);

        for (let i = 0; i < 6; i++) {
            await new Promise((resolve) => setImmediate(resolve));
        }

        assert.equal(
            racerCalls.length,
            1,
            "racer must wait for withRepoLock while sibling holds withRepoRead",
        );

        writeFileSync(siblingCommonDir, savedCommonDir);
        releaseSibling();

        const [siblingRes, racerRes] = await Promise.all([siblingPromise, racerPromise]);

        assert.equal(racerCalls.length, 2, "racer retries worktree add once after settling");
        assert.equal(
            racerCalls[1]!.includes("-b"),
            false,
            "retry reuses the branch created by the failed add -b without passing -b again",
        );
        assert.equal(
            gitIn(racerRes.worktree.path, "rev-parse", "--abbrev-ref", "HEAD"),
            "pocket/racer-real",
        );
        assert.equal(
            readFileSync(join(racerRes.worktree.path, "file.txt"), "utf8").replace(/\r\n/g, "\n"),
            "dirty\n",
        );

        setWorktreeGitForTest();
        await Promise.all([
            discardWorktree(siblingRes.worktree),
            discardWorktree(racerRes.worktree),
        ]);

        // 2. Exact Windows CRLF multi-line stderr shape (`Preparing worktree ...` + `No error`).
        let releaseWinSibling!: () => void;
        let winSiblingInApply!: () => void;
        let winRacerFailed!: () => void;
        const winSiblingReady = new Promise<void>((resolve) => {
            winSiblingInApply = resolve;
        });
        const winSiblingGate = new Promise<void>((resolve) => {
            releaseWinSibling = resolve;
        });
        const winRacerFailedPromise = new Promise<void>((resolve) => {
            winRacerFailed = resolve;
        });
        let winRacerCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "stash" && args[1] === "apply" && cwd.endsWith("sib-win")) {
                winSiblingInApply();
                await winSiblingGate;
            }

            if (
                args[0] === "worktree" &&
                args[1] === "add" &&
                args.some((arg) => arg.endsWith("win-racer"))
            ) {
                winRacerCalls++;

                if (winRacerCalls === 1) {
                    gitIn(realRaceRepo, "branch", "pocket/win-racer", headCommit);
                    winRacerFailed();

                    throw new GitError(
                        "Preparing worktree (new branch 'pocket/win-racer')\r\nfatal: failed to read .git/worktrees/sib-win/commondir: No error\r\nhint: trailing",
                        128,
                    );
                }
            }

            return await runGit(cwd, args, options);
        });

        const winSibPromise = createWorktree(realRaceRepo, outDir, "sib-win", undefined, {
            name: "sib-win",
        });

        await winSiblingReady;

        const winRacerPromise = createWorktree(realRaceRepo, outDir, "win-racer", undefined, {
            name: "win-racer",
        });

        await winRacerFailedPromise;
        releaseWinSibling();

        const [winSibRes, winRacerRes] = await Promise.all([winSibPromise, winRacerPromise]);

        assert.equal(winRacerCalls, 2);
        assert.equal(
            gitIn(winRacerRes.worktree.path, "rev-parse", "--abbrev-ref", "HEAD"),
            "pocket/win-racer",
        );

        setWorktreeGitForTest();
        await Promise.all([
            discardWorktree(winSibRes.worktree),
            discardWorktree(winRacerRes.worktree),
        ]);

        // 3. Negative case: real persistent 0-byte commondir corruption MUST NOT retry even after
        //    real `git worktree add -b` created the branch.
        const corruptRealDir = join(realRaceRepo, ".git", "worktrees", "corrupt-real-wt");

        mkdirSync(corruptRealDir, { recursive: true });
        writeFileSync(
            join(corruptRealDir, "gitdir"),
            `${join(outDir, "corrupt-real-wt", ".git")}\n`,
        );
        writeFileSync(join(corruptRealDir, "commondir"), "");

        let corruptRealCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                corruptRealCalls++;
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(
            createWorktree(realRaceRepo, outDir, "corrupt-real", undefined, {
                name: "corrupt-real",
            }),
            /failed to read .*corrupt-real-wt.*commondir/,
        );
        assert.equal(
            corruptRealCalls,
            1,
            "real persistent 0-byte commondir corruption must NOT retry",
        );
        rmSync(corruptRealDir, { recursive: true, force: true });
        gitIn(realRaceRepo, "branch", "-D", "pocket/corrupt-real");

        // 4. Negative case: pre-existing branch (already present before add) MUST NOT be reused.
        gitIn(realRaceRepo, "branch", "pocket/preexisting-wt", headCommit);
        let preexistingCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                preexistingCalls++;

                throw new GitError(
                    "Preparing worktree (new branch 'pocket/preexisting-wt')\nfatal: failed to read .git/worktrees/other-wt/commondir: No error",
                    128,
                );
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(
            createWorktree(realRaceRepo, outDir, "preexisting-wt", undefined, {
                name: "preexisting-wt",
            }),
            /failed to read/,
        );
        assert.equal(preexistingCalls, 1, "pre-existing branch must NOT be reused on retry");
        gitIn(realRaceRepo, "branch", "-D", "pocket/preexisting-wt");

        // 5. Negative case: branch pointing to a different commit SHA than baseCommit MUST NOT retry.
        let wrongOidCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                wrongOidCalls++;
                gitIn(realRaceRepo, "branch", "pocket/wrong-oid-wt", firstCommit);

                throw new GitError(
                    "Preparing worktree (new branch 'pocket/wrong-oid-wt')\nfatal: failed to read .git/worktrees/other-wt/commondir: No error",
                    128,
                );
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(
            createWorktree(realRaceRepo, outDir, "wrong-oid-wt", undefined, {
                name: "wrong-oid-wt",
            }),
            /failed to read/,
        );
        assert.equal(wrongOidCalls, 1, "mismatched branch OID must NOT be reused on retry");
        gitIn(realRaceRepo, "branch", "-D", "pocket/wrong-oid-wt");

        // 6. Negative case: partial `.git/worktrees/<ownName>` admin dir MUST NOT retry even when branch matches.
        const partialAdminDir = join(realRaceRepo, ".git", "worktrees", "partial-admin-wt");
        let partialAdminCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                partialAdminCalls++;
                gitIn(realRaceRepo, "branch", "pocket/partial-admin-wt", headCommit);
                mkdirSync(partialAdminDir, { recursive: true });

                throw new GitError(
                    "Preparing worktree (new branch 'pocket/partial-admin-wt')\nfatal: failed to read .git/worktrees/other-wt/commondir: No error",
                    128,
                );
            }

            return await runGit(cwd, args, options);
        });

        await assert.rejects(
            createWorktree(realRaceRepo, outDir, "partial-admin-wt", undefined, {
                name: "partial-admin-wt",
            }),
            /failed to read/,
        );
        assert.equal(partialAdminCalls, 1, "partial worktree admin dir must NOT retry");
        rmSync(partialAdminDir, { recursive: true, force: true });
        gitIn(realRaceRepo, "branch", "-D", "pocket/partial-admin-wt");
    } finally {
        setWorktreeGitForTest();
    }
});

test("hardened worktree driver config inspection distinguishes empty config from errors, fails closed before checkout without leaking config, and preserves ordinary local worktrees", async () => {
    // 1. Strict bounded machine-formatted key parser checks.
    assert.deepEqual(
        parseDriverConfigKeys(
            "filter.noop.clean\0filter.my driver.smudge\0filter.dotted.name.process\0diff.doc.textconv\0",
        ),
        {
            filters: ["noop", "my driver", "dotted.name"],
            diffs: ["doc"],
        },
    );

    for (const malformed of [
        "",
        "filter.noop.clean",
        "\0",
        "filter..smudge\0",
        "filter.a=b.smudge\0",
        "filter.bad\nname.clean\0",
        "diff.bad=name.command\0",
        "filter.noop.clean value\0",
        "core.autocrlf\0",
        `filter.${"x".repeat(257)}.clean\0`,
        Array.from({ length: 513 }, (_, i) => `filter.d${String(i)}.clean`).join("\0") + "\0",
        Array.from({ length: 129 }, (_, i) => `filter.d${String(i)}.clean`).join("\0") + "\0",
    ]) {
        assert.throws(() => parseDriverConfigKeys(malformed), {
            status: 500,
            message: /Worktree creation refused:/,
        });
    }

    const driverRepo = join(root, "driver-check-repo");
    const outDir = join(root, "driver-check-worktrees");

    mkdirSync(driverRepo, { recursive: true });
    writeFileSync(join(driverRepo, "hello.txt"), "clean-head\n");
    gitIn(driverRepo, "init", "-q");
    gitIn(driverRepo, "config", "--local", "core.autocrlf", "false");
    gitIn(driverRepo, "config", "user.email", "t@example.com");
    gitIn(driverRepo, "config", "user.name", "Test");
    gitIn(driverRepo, "add", ".");
    gitIn(driverRepo, "commit", "-qm", "init");

    // 2. Genuine empty effective driver config (exit 1 with empty stdout/stderr) succeeds.
    try {
        let sawNameOnlyNull = false;
        let worktreeAddCalls = 0;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "config") {
                sawNameOnlyNull = args.includes("--name-only") && args.includes("--null");
                assert.equal(options?.rejectStderr, true);
                assert.equal(options?.allowExit, undefined);

                throw new GitError("Command failed with exit code 1", 1, true);
            }

            if (args.includes("worktree") && args.includes("add")) {
                worktreeAddCalls += 1;
            }

            return await runGit(cwd, args, options);
        });

        const emptyOk = await createWorktree(driverRepo, outDir, "empty-drivers", undefined, {
            requireRepoRoot: true,
            hardened: true,
            cleanFromHead: true,
        });

        assert.equal(sawNameOnlyNull, true);
        assert.equal(worktreeAddCalls, 1);
        await discardWorktree(emptyOk.worktree, undefined, { hardened: true });

        // 3. Harmless no-op driver fixtures (including a driver name with a space) are neutralized by name only.
        gitIn(driverRepo, "config", "--local", "filter.noop.clean", "cat");
        gitIn(driverRepo, "config", "--local", "filter.my driver.smudge", "cat");
        gitIn(driverRepo, "config", "--local", "diff.doc.textconv", "cat");

        let capturedAddArgs: string[] = [];

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args.includes("worktree") && args.includes("add")) {
                capturedAddArgs = [...args];
            }

            return await runGit(cwd, args, options);
        });

        const noopOk = await createWorktree(driverRepo, outDir, "noop-drivers", undefined, {
            requireRepoRoot: true,
            hardened: true,
            cleanFromHead: true,
        });

        assert.equal(capturedAddArgs.includes("filter.noop.clean="), true);
        assert.equal(capturedAddArgs.includes("filter.my driver.smudge="), true);
        assert.equal(capturedAddArgs.includes("diff.doc.textconv="), true);
        await discardWorktree(noopOk.worktree, undefined, { hardened: true });

        // 4. Every error/warning/oversize/unparseable config lookup fails closed BEFORE checkout and never leaks raw config.
        const secretMarker = "SENTINEL_RAW_CONFIG_VALUE_DO_NOT_LEAK";
        const injectedFailures: { label: string; run: () => Promise<string> }[] = [
            {
                label: "exit-128",
                run: async () => {
                    throw new GitError(`fatal: bad config line ${secretMarker}`, 128, false);
                },
            },
            {
                label: "exit-1-non-quiet-stderr",
                run: async () => {
                    throw new GitError(`warning: unable to access ${secretMarker}`, 1, false);
                },
            },
            {
                label: "oversize-max-buffer",
                run: async () => {
                    throw new GitError(
                        `stdout maxBuffer length exceeded ${secretMarker}`,
                        undefined,
                        false,
                    );
                },
            },
            {
                label: "unparseable-output",
                run: async () => `filter.bad=driver.smudge\0`,
            },
            {
                label: "truncated-without-nul",
                run: async () => "filter.noop.clean",
            },
        ];

        for (const failure of injectedFailures) {
            let addAttempted = false;
            const branch = `pocket/fail-${failure.label}`;
            const targetPath = join(outDir, `fail-${failure.label}`);

            setWorktreeGitForTest(async (cwd, args, options) => {
                if (args[0] === "config") {
                    return await failure.run();
                }

                if (args.includes("worktree") && args.includes("add")) {
                    addAttempted = true;
                }

                return await runGit(cwd, args, options);
            });

            await assert.rejects(
                createWorktree(driverRepo, outDir, failure.label, undefined, {
                    requireRepoRoot: true,
                    hardened: true,
                    cleanFromHead: true,
                    name: `fail-${failure.label}`,
                    branch,
                }),
                (error: unknown) => {
                    const msg = error instanceof Error ? error.message : String(error);

                    assert.match(msg, /Worktree creation refused:/);
                    assert.equal(
                        msg.includes(secretMarker),
                        false,
                        "raw Git config or stderr must never appear in worktree error",
                    );

                    return true;
                },
            );
            assert.equal(
                addAttempted,
                false,
                `${failure.label}: must fail closed before git worktree add`,
            );
            assert.equal(existsSync(targetPath), false, `${failure.label}: no folder created`);
            assert.equal(
                gitIn(driverRepo, "branch", "--list", branch),
                "",
                `${failure.label}: no branch created`,
            );
        }

        // 5. Ordinary local worktree (non-hardened) still works normally without running driver config lookup.
        let configCalledForLocal = false;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "config") {
                configCalledForLocal = true;

                throw new GitError("unexpected config call", 128, false);
            }

            return await runGit(cwd, args, options);
        });

        const localOk = await createWorktree(driverRepo, outDir, "ordinary-local");

        assert.equal(configCalledForLocal, false);
        assert.equal(
            readFileSync(join(localOk.worktree.path, "hello.txt"), "utf8"),
            "clean-head\n",
        );
        await discardWorktree(localOk.worktree);
    } finally {
        setWorktreeGitForTest();
    }
});
