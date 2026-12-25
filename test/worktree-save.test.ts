import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectGitLocks } from "../src/server/worktree-inventory.ts";
import { filesOf, requireSavable, saveWorktree } from "../src/server/worktree-save.ts";
import {
    continueIsolatedRemoval,
    deleteReleasedBranch,
    isolateAndRemoveWorktree,
    provenRepository,
    repositoryId,
    settleReleasedBranch,
    type Worktree,
} from "../src/server/worktrees.ts";
import { gitIn, initWorktreeRepo, makeTempDir } from "./worktree-helpers.ts";

const FILES = { ".gitignore": "*.log\n", "a.ts": "a\n", "sub/b.ts": "b\n" };

/** A clone that can commit: it does not get the name in its remote's settings, and not every machine has one. */
function cloneIn(cwd: string, ...args: string[]): void {
    gitIn(cwd, "clone", "-q", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args);
}

async function setup(t: TestContext) {
    const base = makeTempDir(t, "pp-save-");
    const repo = initWorktreeRepo(join(base, "repo"), FILES);
    const path = join(base, "tree");

    gitIn(repo, "worktree", "add", "-q", "-b", "pocket/one", path);

    const worktree: Worktree = {
        path,
        branch: "pocket/one",
        source: repo,
        gitDir: join(repo, ".git"),
        repoId: await repositoryId(join(repo, ".git")),
    };
    const saveAll = async (folder = path, earlier: string[] = []) =>
        saveWorktree(folder, {
            earlier,
            branch: worktree.branch,
            wtAdmin: (await inspectGitLocks(folder)).wtAdmin!,
            at: 1_700_000_000_000,
        });
    const save = async (folder = path) => (await saveAll(folder)).refs[0];

    return { base, repo, path, worktree, save, saveAll };
}

test("a save holds each file that no branch has, and changes nothing in the worktree", async (t) => {
    const { base, repo, path, save } = await setup(t);

    assert.equal(await save(), undefined);
    writeFileSync(join(path, "x.log"), "ignored\n");
    assert.equal(await save(), undefined);

    writeFileSync(join(path, "forced.log"), "forced\n");
    gitIn(path, "add", "-f", "forced.log");
    writeFileSync(join(path, "a.ts"), "changed\n");
    writeFileSync(join(path, "*"), "star\n");
    writeFileSync(join(path, "large.bin"), Buffer.alloc(40 * 1024 * 1024, 7));
    rmSync(join(path, "sub", "b.ts"));
    writeFileSync(join(base, "secret"), "outside\n");
    symlinkSync(join(base, "secret"), join(path, "link"));
    const before = gitIn(path, "status", "--porcelain");
    const ref = await save();

    assert.match(ref!, /^refs\/pocket\/saved\/one-[0-9a-f]{10}$/);
    assert.equal(await save(), ref);
    assert.equal(gitIn(path, "status", "--porcelain"), before);
    assert.deepEqual(gitIn(repo, "ls-tree", "-r", "--name-only", ref!).split("\n"), [
        "*",
        ".gitignore",
        "a.ts",
        "forced.log",
        "large.bin",
        "link",
    ]);
    assert.equal(gitIn(repo, "show", `${ref!}:a.ts`), "changed");
    assert.equal(gitIn(repo, "show", `${ref!}:link`), join(base, "secret"));
    assert.equal(gitIn(repo, "cat-file", "-s", `${ref!}:large.bin`), String(40 * 1024 * 1024));
    assert.equal(gitIn(repo, "rev-parse", `${ref!}^`), gitIn(repo, "rev-parse", "pocket/one"));
});

test("a file that cannot be read fails the save", async (t) => {
    const { path, save } = await setup(t);

    writeFileSync(join(path, "closed.txt"), "x\n");
    chmodSync(join(path, "closed.txt"), 0o000);
    await assert.rejects(save(), /closed\.txt/);
    assert.equal(existsSync(join(path, "closed.txt")), true);
});

test("a sparse checkout is no change", async (t) => {
    const { path, save } = await setup(t);

    gitIn(path, "sparse-checkout", "set", "--no-cone", "/a.ts", "/.gitignore");
    assert.equal(existsSync(join(path, "sub", "b.ts")), false);
    assert.equal(await save(), undefined);
});

test("a worktree with a submodule moves, saves, and goes; a link in it never takes its target", async (t) => {
    const { base, repo, path, worktree, save } = await setup(t);
    const library = initWorktreeRepo(join(base, "library"), { "lib.ts": "lib\n" });

    gitIn(path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "library");
    gitIn(path, "commit", "-qm", "add library");
    writeFileSync(join(path, "library", "lib.ts"), "own work\n");
    await assert.rejects(save(), /the Git repository inside it at library/);
    gitIn(join(path, "library"), "checkout", "-q", "lib.ts");

    mkdirSync(join(base, "outside"));
    writeFileSync(join(base, "outside", "keep"), "keep\n");
    symlinkSync(join(base, "outside"), join(path, "out.log"));
    const isolated = join(base, ".releasing-tree");
    let checked = false;

    await isolateAndRemoveWorktree(worktree, {
        prepare: async () => ({ originalPath: path, isolatedPath: isolated }),
        checkBeforeMove: () => {},
        verifyIsolated: async (folder) => {
            assert.equal(existsSync(path), false);
            assert.equal(await save(folder), undefined);
            checked = true;
        },
        checkBeforeRemove: () => {},
        canRestore: async () => true,
    });
    assert.equal(checked, true);
    assert.equal(existsSync(isolated), false);
    assert.equal(existsSync(join(base, "outside", "keep")), true);
    assert.equal(gitIn(repo, "worktree", "list").split("\n").length, 1);
    assert.equal(gitIn(repo, "log", "-1", "--format=%s", "pocket/one"), "add library");
});

test("staged work that the disk has no more, or has otherwise, is saved too", async (t) => {
    const { repo, path, save } = await setup(t);

    writeFileSync(join(path, "gone.ts"), "only staged\n");
    writeFileSync(join(path, "a.ts"), "staged\n");
    gitIn(path, "add", ".");
    rmSync(join(path, "gone.ts"));
    writeFileSync(join(path, "a.ts"), "on disk\n");
    const ref = await save();

    assert.equal(gitIn(repo, "show", `${ref!}:a.ts`), "on disk");
    assert.equal(gitIn(repo, "show", `${ref!}^2:a.ts`), "staged");
    assert.equal(gitIn(repo, "show", `${ref!}^2:gone.ts`), "only staged");
    assert.equal(await save(), ref);
});

test("a folder that cannot be read fails the save, ignored or not", async (t) => {
    const { path, save } = await setup(t);

    for (const name of ["closed", "closed.log"]) {
        const folder = join(path, name);

        mkdirSync(folder);
        writeFileSync(join(folder, "work.ts"), "x\n");
        chmodSync(folder, 0o000);
        await assert.rejects(save(), new RegExp(`the folder ${name} cannot be read`));
        chmodSync(folder, 0o700);
        rmSync(folder, { recursive: true });
    }
});

test("a repository inside it stays safe: ignored ones are found, and no setting hides work", async (t) => {
    const { base, path, save } = await setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });
    const inner = join(path, "deep", "clone.log");

    mkdirSync(join(path, "deep"));
    cloneIn(base, remote, inner);
    assert.equal(await save(), undefined);

    gitIn(inner, "tag", "-m", "tag", "v1");
    assert.equal(await save(), undefined, "a tag alone is no work");

    mkdirSync(join(path, "empty.log"));
    gitIn(join(path, "empty.log"), "init", "-q");
    assert.equal(await save(), undefined, "a new repository with no files is no work");
    writeFileSync(join(path, "empty.log", "own.ts"), "own\n");
    await assert.rejects(save(), /at empty\.log has work/);
    rmSync(join(path, "empty.log"), { recursive: true });

    gitIn(inner, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(inner, "own.ts"), "own\n");
    await assert.rejects(save(), /at deep\/clone\.log has work/);
    gitIn(inner, "add", "own.ts");
    gitIn(inner, "stash", "-q");
    await assert.rejects(save(), /at deep\/clone\.log has work/, "a stash is work");
    gitIn(inner, "stash", "drop", "-q");
    assert.equal(await save(), undefined);

    gitIn(inner, "update-index", "--assume-unchanged", "r.ts");
    writeFileSync(join(inner, "r.ts"), "hidden\n");
    await assert.rejects(save(), /at deep\/clone\.log has work/);
});

test("a clone inside it keeps the folder when its remote no longer has the work, or does not answer", async (t) => {
    const { base, path, save } = await setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });
    const inner = join(path, "clone.log");

    gitIn(remote, "branch", "feature");
    cloneIn(base, "-b", "feature", remote, inner);
    writeFileSync(join(inner, "own.ts"), "own\n");
    gitIn(inner, "add", ".");
    gitIn(inner, "commit", "-qm", "own");
    gitIn(inner, "push", "-q", "origin", "feature");
    assert.equal(await save(), undefined);
    gitIn(remote, "branch", "-D", "feature");
    assert.notEqual(gitIn(inner, "rev-parse", "refs/remotes/origin/feature"), "");
    await assert.rejects(save(), /on no remote/);
    gitIn(remote, "branch", "again", "HEAD");
    gitIn(inner, "push", "-q", "origin", "feature");
    assert.equal(await save(), undefined);
    renameSync(remote, join(base, "offline"));
    await assert.rejects(save(), /does not answer/);
});

test("work that a paused rebase put aside in a repository inside it keeps the folder", async (t) => {
    const { base, path, save } = await setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });
    const inner = join(path, "clone.log");

    cloneIn(base, remote, inner);
    writeFileSync(join(inner, "r.ts"), "put aside\n");
    gitIn(inner, "-c", "sequence.editor=echo break >", "rebase", "-i", "--autostash", "HEAD");
    assert.equal(gitIn(inner, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(inner, "r.ts"), "utf8"), "r\n");
    await assert.rejects(save(), /at clone\.log has work/);
});

test("a file written in a clone inside it after the save fails the last look", async (t) => {
    const { base, path, saveAll } = await setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });

    cloneIn(base, remote, join(path, "clone.log"));
    const { files } = await saveAll();

    assert.equal(await filesOf(path), files);
    writeFileSync(join(path, "clone.log", "new.ts"), "late\n");
    await assert.rejects(requireSavable(path), /at clone\.log has work/);
});

test("a clean clone inside it that a worktree somewhere else needs keeps the folder", async (t) => {
    const { base, path, save } = await setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });
    const inner = join(path, "clone.log");
    const elsewhere = join(base, "elsewhere");

    cloneIn(base, remote, inner);
    gitIn(inner, "worktree", "add", "-q", "--detach", elsewhere);
    await assert.rejects(save(), /at clone\.log .*a worktree somewhere else needs it/);
    gitIn(inner, "worktree", "remove", elsewhere);
    assert.equal(await save(), undefined);

    // One of its own goes with it, also after a removal moved the folder.
    gitIn(inner, "worktree", "add", "-q", "--detach", join(path, "own.log"));
    await requireSavable(path);
    rmSync(join(path, "own.log"), { recursive: true });
    renameSync(path, `${path}-moved`);
    await requireSavable(`${path}-moved`, undefined, path);
    await assert.rejects(requireSavable(`${path}-moved`), /somewhere else/);
});

test(
    "a worktree of a clone inside it that nobody can look for keeps the folder",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async (t) => {
        const { base, path, save } = await setup(t);
        const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });
        const inner = join(path, "clone.log");
        const closed = join(base, "closed");

        cloneIn(base, remote, inner);
        mkdirSync(join(path, "far.log"));
        mkdirSync(closed);
        gitIn(inner, "worktree", "add", "-q", "--detach", join(path, "far.log", "tree"));
        // It is somewhere else now, behind a link that cannot be followed.
        renameSync(join(path, "far.log"), join(closed, "far"));
        symlinkSync(join(closed, "far"), join(path, "far.log"));
        chmodSync(closed, 0o000);

        try {
            await assert.rejects(save(), /at clone\.log/);
        } finally {
            chmodSync(closed, 0o700);
        }
    },
);

test("env files that nobody committed are in no save, staged or not; committed ones and templates are normal files", async (t) => {
    const { repo, path, saveAll } = await setup(t);
    const names = [
        "node_modules/dev/.env",
        ".envrc",
        "sub/.env.local",
        ".env.production.local",
        "staged/.env",
        "prod.env",
        ".plane.env",
    ];

    writeFileSync(join(path, ".env.committed"), "OLD=1\n");
    gitIn(path, "add", "-f", ".env.committed");
    gitIn(path, "commit", "-qm", "an env file that git has");
    const before = await saveAll();

    assert.deepEqual([before.refs, before.envLeft], [[], undefined]);

    for (const name of names) {
        mkdirSync(dirname(join(path, name)), { recursive: true });
        writeFileSync(join(path, name), "KEY=secret\n");
    }

    gitIn(path, "add", "-f", "staged/.env");
    assert.deepEqual((await saveAll()).refs, [], "env files alone are no work to save");
    writeFileSync(join(path, ".env.committed"), "NEW=1\n");
    writeFileSync(join(path, ".env.example"), "KEY=\n");

    // Names that only look like it are normal files, staged or not.
    for (const name of [
        ".env.d.ts",
        ".env.local.example",
        ".environment.ts",
        ".envoy.yaml",
        "x.env",
    ]) {
        writeFileSync(join(path, name), "x\n");
    }

    gitIn(path, "add", ".env.local.example", ".env.d.ts");
    writeFileSync(join(path, "node_modules", "dev", "index.js"), "x\n");
    const { refs, envLeft } = await saveAll();
    const [ref] = refs;

    assert.equal(envLeft, true);
    assert.deepEqual(gitIn(repo, "diff", "--name-only", "pocket/one", ref!).split("\n"), [
        ".env.committed",
        ".env.d.ts",
        ".env.example",
        ".env.local.example",
        ".environment.ts",
        ".envoy.yaml",
        "node_modules/dev/index.js",
        "x.env",
    ]);

    for (const commit of gitIn(repo, "rev-list", ref!).split("\n")) {
        const files = gitIn(repo, "ls-tree", "-r", "--name-only", commit).split("\n");

        assert.deepEqual(
            files.filter((file) => names.includes(file)),
            [],
        );
    }
});

test("a repository in an ignored node_modules holds nothing back", async (t) => {
    const { repo, path, save } = await setup(t);

    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
    initWorktreeRepo(join(path, "node_modules", "dev", "fixture"), { "f.js": "f\n" });
    assert.equal(await save(), undefined);
});

test("work that a stopped rebase or merge put aside gets a ref of its own", async (t) => {
    const { repo, path, saveAll } = await setup(t);

    writeFileSync(join(path, "a.ts"), "branch\n");
    gitIn(path, "commit", "-qam", "branch");
    writeFileSync(join(repo, "a.ts"), "main\n");
    gitIn(repo, "commit", "-qam", "main");
    const main = gitIn(repo, "rev-parse", "HEAD");

    writeFileSync(join(path, "sub", "b.ts"), "put aside\n");

    for (const command of [
        ["rebase", "--autostash", main],
        ["rebase", "--apply", "--autostash", main],
        ["merge", "--autostash", main],
    ]) {
        assert.throws(() => gitIn(path, ...command), "it stops on the conflict");
        assert.equal(readFileSync(join(path, "sub", "b.ts"), "utf8"), "b\n");
        const { refs } = await saveAll();

        assert.ok(
            refs.some((ref) => gitIn(repo, "show", `${ref}:sub/b.ts`) === "put aside"),
            command.join(" "),
        );
        gitIn(path, command[0]!, "--abort");
        assert.equal(readFileSync(join(path, "sub", "b.ts"), "utf8"), "put aside\n");

        for (const ref of refs) {
            gitIn(repo, "update-ref", "-d", ref);
        }
    }
});

test("what a git filter takes out of a file is saved; a filter that gives all back changes nothing", async (t) => {
    const { repo, path, save } = await setup(t);

    gitIn(repo, "config", "filter.strip.clean", "sed /output/d");
    gitIn(repo, "config", "filter.strip.smudge", "cat");
    gitIn(repo, "config", "filter.turn.clean", "tr a-z A-Z");
    gitIn(repo, "config", "filter.turn.smudge", "tr A-Z a-z");
    writeFileSync(join(path, ".gitattributes"), "*.ipynb filter=strip\n*.up filter=turn\n");
    writeFileSync(join(path, "n b.ipynb"), "code\n");
    writeFileSync(join(path, "x.up"), "text\n");
    gitIn(path, "add", ".");
    gitIn(path, "commit", "-qm", "filters");
    assert.equal(await save(), undefined);

    writeFileSync(join(path, "n b.ipynb"), "code\noutput 42\n");
    assert.equal(gitIn(path, "diff"), "", "git itself sees no change");
    const ref = await save();

    assert.equal(gitIn(repo, "cat-file", "blob", `${ref!}:n b.ipynb`), "code\noutput 42");
    assert.equal(gitIn(repo, "cat-file", "blob", `${ref!}:x.up`), "TEXT");
});

test("a bare repository with a commit of its own keeps the folder, ignored or not", async (t) => {
    const { base, path, save } = await setup(t);
    const other = initWorktreeRepo(join(base, "other"), { "o.ts": "o\n" });

    for (const name of ["bare", "bare.log"]) {
        gitIn(path, "init", "-q", "--bare", name);
        await assert.doesNotReject(save(), "an empty one holds no work");
        gitIn(other, "push", "-q", join(path, name), "HEAD:refs/heads/only-here");
        await assert.rejects(
            save(),
            new RegExp(`inside it at ${name.replace(".", "\\.")} has work`),
        );
        rmSync(join(path, name), { recursive: true });
    }
});

test("a new repository with no files, and one in an ignored node_modules, hold nothing back", async (t) => {
    const { repo, path, save } = await setup(t);

    mkdirSync(join(path, "empty"));
    gitIn(join(path, "empty"), "init", "-q");
    assert.equal(await save(), undefined);

    initWorktreeRepo(join(path, "node_modules", "pkg", "fixture"), { "f.js": "f\n" });
    await assert.rejects(save(), /inside it at node_modules\/pkg\/fixture/, "git would save it");
    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
    assert.equal(await save(), undefined);
});

test("after a cut-off removal, a detached commit with a known tree is saved", async (t) => {
    const { repo, path, saveAll } = await setup(t);

    writeFileSync(join(path, "a.ts"), "work\n");
    const [first] = (await saveAll()).refs;

    gitIn(path, "checkout", "-q", "--detach");
    gitIn(path, "commit", "-qam", "same tree, on no branch");
    const head = gitIn(path, "rev-parse", "HEAD");
    const { refs } = await saveAll(path, [first!]);

    assert.deepEqual(
        refs.map((ref) => gitIn(repo, "rev-parse", ref)),
        [head],
    );
    assert.deepEqual((await saveAll(path, [first!, ...refs])).refs, []);
});

test("a write during the save shows in the list of files", async (t) => {
    const { repo, path, saveAll } = await setup(t);

    writeFileSync(join(path, ".env"), "A=1\n");
    const { files } = await saveAll();

    assert.equal(await filesOf(path), files);

    for (const name of ["a.ts", "new.ts"]) {
        const before = await filesOf(path);

        writeFileSync(join(path, name), "late write\n");
        assert.notEqual(await filesOf(path), before, name);
    }

    // The same size, and the time of the content put back.
    const file = join(path, "a.ts");

    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const before = await filesOf(path);

    writeFileSync(file, "LATE WRITE\n");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    assert.notEqual(await filesOf(path), before, "a write that hides its time");

    // A move of the folder is no write.
    const after = await filesOf(path);

    gitIn(repo, "worktree", "move", path, `${path}-moved`);
    assert.equal(await filesOf(`${path}-moved`), after);
});

test("a normal push sends no saved work", async (t) => {
    const { base, repo, path, save } = await setup(t);
    const remote = join(base, "remote.git");

    gitIn(base, "init", "-q", "--bare", remote);
    gitIn(repo, "remote", "add", "origin", remote);
    writeFileSync(join(path, "work.ts"), "x\n");
    assert.ok(await save());
    gitIn(repo, "push", "-q", "--all", "origin");
    gitIn(repo, "push", "-q", "--tags", "origin");
    assert.equal(gitIn(remote, "for-each-ref", "refs/pocket"), "");
});

test(
    "a removal that fails in the middle never puts the folder back, and can go on",
    { skip: process.platform === "darwin" ? false : "needs chflags" },
    async (t) => {
        const { base, repo, path, worktree } = await setup(t);
        const isolated = join(base, ".releasing-tree");
        const locked = join(isolated, "sub", "b.ts");
        let restored = false;

        t.after(() => existsSync(locked) && execFileSync("chflags", ["nouchg", locked]));
        await assert.rejects(
            isolateAndRemoveWorktree(worktree, {
                prepare: async () => ({ originalPath: path, isolatedPath: isolated }),
                checkBeforeMove: () => {},
                verifyIsolated: async () => {},
                checkBeforeRemove: () => {
                    execFileSync("chflags", ["uchg", locked]);
                },
                canRestore: async () => true,
                onRestored: () => {
                    restored = true;
                },
            }),
        );
        assert.equal(restored, false);
        assert.equal(existsSync(path), false);
        assert.equal(existsSync(locked), true);

        execFileSync("chflags", ["nouchg", locked]);
        let checked = false;

        // Through a link, as /var is on a Mac, and with the `.git` file gone.
        symlinkSync(base, `${base}-link`);
        t.after(() => rmSync(`${base}-link`, { force: true }));
        rmSync(join(isolated, ".git"), { force: true });
        await continueIsolatedRemoval(worktree, join(`${base}-link`, ".releasing-tree"), {
            verifyIsolated: async () => {
                assert.equal(gitIn(isolated, "rev-parse", "--abbrev-ref", "HEAD"), "pocket/one");
                checked = true;
            },
            checkBeforeRemove: () => {},
        });
        assert.equal(checked, true);
        assert.equal(existsSync(isolated), false);
        assert.equal(gitIn(repo, "worktree", "list").split("\n").length, 1);
    },
);

/** A worktree with commits and files, as `release` leaves it: saved, and without its folder. */
async function released(t: TestContext) {
    const all = await setup(t);
    const { repo, path, worktree, saveAll } = all;

    const write = (name: string, text: string, folder = path) => {
        writeFileSync(join(folder, name), text);
    };

    const commit = (name: string, text: string, folder = path) => {
        write(name, text, folder);
        gitIn(folder, "add", name);
        gitIn(folder, "commit", "-qm", `write ${name}`);

        return gitIn(folder, "rev-parse", "HEAD");
    };

    const release = async () => {
        const { refs } = await saveAll();

        gitIn(repo, "worktree", "remove", "--force", path);

        return refs;
    };

    const settle = (refs: string[] = []) => settled(worktree, refs);
    const left = () =>
        gitIn(repo, "for-each-ref", "--format=%(refname)", "refs/heads/pocket", "refs/pocket");

    return { ...all, write, commit, release, settle, left };
}

const BRANCH = "refs/heads/pocket/one";
const GONE = { work: "gone", beside: [] };

const settled = async (...args: Parameters<typeof settleReleasedBranch>) => {
    const { work, beside } = await settleReleasedBranch(...args);

    return { work, beside };
};

const KEPT = { work: "kept", beside: [] };

test("a branch goes only when a local branch that Pi Pocket did not make has its commits", async (t) => {
    const empty = await released(t);

    await empty.release();
    gitIn(empty.repo, "config", "branch.pocket/one.description", "x");
    assert.deepEqual(await empty.settle(), GONE);
    assert.equal(empty.left(), "");
    assert.doesNotMatch(readFileSync(join(empty.repo, ".git", "config"), "utf8"), /pocket\/one/);
    assert.deepEqual(await empty.settle(), GONE, "a branch that is gone stays gone");

    const { base, repo, commit, release, settle, left } = await released(t);
    const url = join(base, "remote.git");

    gitIn(base, "init", "-q", "--bare", url);
    gitIn(repo, "remote", "add", "origin", url);
    commit("new.ts", "n\n");
    gitIn(repo, "push", "-q", "origin", "pocket/one:feature");
    await release();
    gitIn(repo, "tag", "v1", "pocket/one");
    gitIn(repo, "branch", "pocket/same", "pocket/one");
    gitIn(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/pocket/same");
    assert.deepEqual(
        await settle(),
        KEPT,
        "a remote-tracking ref, a tag, and an alias do not count",
    );
    gitIn(repo, "checkout", "-q", "pocket/same");
    assert.deepEqual(await settle(), KEPT, "nor does a pocket branch in the main folder");
    gitIn(repo, "checkout", "-q", "-");
    gitIn(repo, "merge", "-q", "--squash", "pocket/one");
    gitIn(repo, "commit", "-qm", "squash");
    assert.deepEqual(await settle(), KEPT, "a squash merge has not its commits");
    gitIn(repo, "merge", "-q", "--no-edit", "pocket/one");
    gitIn(repo, "branch", "-D", "pocket/same");
    assert.deepEqual(await settle(), GONE);
    assert.equal(left(), "");
});

test("two workers with the same commit, and one that takes it back, keep their branches", async (t) => {
    const { base, repo, worktree, commit, release, settle, left } = await released(t);
    const second = join(base, "second");

    commit("new.ts", "n\n");
    gitIn(repo, "worktree", "add", "-q", "-b", "pocket/two", second, "pocket/one");
    gitIn(second, "revert", "--no-edit", "HEAD");
    gitIn(repo, "branch", "pocket/three", "pocket/one");
    const before = left();

    await release();
    gitIn(repo, "worktree", "remove", second);
    const all = ["pocket/one", "pocket/two", "pocket/three"].map((branch) =>
        settleReleasedBranch({ ...worktree, branch }, []),
    );

    assert.deepEqual(await Promise.all(all), [KEPT, KEPT, KEPT]);
    assert.equal(left(), before);
    assert.deepEqual(await settle(), KEPT);
});

test("a source folder that leads to another repository, or a repository in the place of the first, deletes nothing", async (t) => {
    const { base, repo, worktree, release } = await released(t);
    const link = join(base, "link");
    const other = initWorktreeRepo(join(base, "other"), FILES);
    const linked = { ...worktree, source: link };

    symlinkSync(repo, link);
    await release();
    gitIn(other, "branch", "pocket/one");
    rmSync(link);
    symlinkSync(other, link);
    await assert.rejects(settleReleasedBranch(linked, []), /another Git repository/);
    await assert.rejects(
        deleteReleasedBranch(linked, gitIn(other, "rev-parse", "pocket/one")),
        /another Git repository/,
    );
    assert.notEqual(gitIn(other, "branch", "--list", "pocket/one"), "");

    // A record of an earlier version, with no proof of its repository: a clone can have the name too.
    const { gitDir: _gitDir, repoId: _repoId, ...unproved } = linked;

    await assert.rejects(
        deleteReleasedBranch(unproved, gitIn(other, "rev-parse", "pocket/one")),
        /cannot be sure.*git branch -D pocket\/one/,
    );
    await assert.rejects(settleReleasedBranch(unproved, []), /cannot be sure/);
    assert.notEqual(gitIn(other, "branch", "--list", "pocket/one"), "");

    // The same place, but not the same repository.
    renameSync(repo, join(base, "moved"));
    renameSync(other, repo);
    await assert.rejects(settleReleasedBranch(worktree, []), /another Git repository/);
    assert.notEqual(gitIn(repo, "branch", "--list", "pocket/one"), "");
});

test("only a branch whose own log tells of its start proves the repository of an old release", async (t) => {
    const { base, repo } = await setup(t);
    const at = Date.now() + 1000;
    const old = { branch: "pocket/one", source: repo, at };

    assert.equal((await provenRepository(old))?.gitDir, join(repo, ".git"));
    assert.equal(await provenRepository({ ...old, at: at - 3_600_000 }), undefined);
    symlinkSync(repo, join(base, "link"));
    assert.equal(await provenRepository({ ...old, source: join(base, "link") }), undefined);
    rmSync(join(repo, ".git", "logs", "refs", "heads", "pocket", "one"));
    assert.equal(await provenRepository(old), undefined);
});

test("saved work goes on the branch, which then stays until a person deletes both", async (t) => {
    const { repo, path, worktree, write, commit, release, settle, left } = await released(t);

    commit("done.ts", "done\n");
    write("a.ts", "staged\n");
    gitIn(path, "add", ".");
    write("a.ts", "on disk\n");
    const refs = await release();

    assert.deepEqual(await settle(refs), KEPT);
    const tip = gitIn(repo, "rev-parse", BRANCH);

    assert.equal(gitIn(repo, "rev-parse", refs[0]!), tip);
    assert.equal(gitIn(repo, "show", "pocket/one:a.ts"), "on disk");
    assert.equal(gitIn(repo, "show", "pocket/one:done.ts"), "done");
    assert.equal(gitIn(repo, "show", "pocket/one^2:a.ts"), "staged");
    gitIn(repo, "merge", "-q", "--no-edit", "pocket/one");
    assert.deepEqual(
        await settle(),
        KEPT,
        "also once it is merged, and with no word of it in the record",
    );
    assert.equal(gitIn(repo, "rev-parse", BRANCH), tip);
    await deleteReleasedBranch(worktree, tip);
    assert.equal(left(), "");
});

test("work beside the branch stays in its own ref, and is named", async (t) => {
    const { repo, path, write, commit, release, settle, left } = await released(t);
    const tip = commit("tip.ts", "tip\n");

    gitIn(path, "checkout", "-q", "--detach", "HEAD^");
    const detached = commit("detached.ts", "detached\n");

    write("loose.ts", "loose\n");
    const refs = await release();
    const before = left();

    assert.deepEqual(await settle(refs), { work: "kept", beside: refs });
    assert.equal(left(), before);
    assert.equal(gitIn(repo, "rev-parse", BRANCH), tip);
    assert.equal(gitIn(repo, "show", `${refs[0]!}:loose.ts`), "loose");
    gitIn(repo, "merge-base", "--is-ancestor", detached, refs[0]!);

    // Commits of a detached HEAD that only another worker's branch or an old remote ref has are no safer.
    const other = await released(t);

    gitIn(other.path, "checkout", "-q", "--detach");
    const only = other.commit("detached.ts", "detached\n");

    gitIn(other.repo, "branch", "pocket/two", only);
    gitIn(other.repo, "update-ref", "refs/remotes/origin/gone", only);
    assert.deepEqual(await other.settle(await other.release()), KEPT);
    assert.equal(gitIn(other.repo, "rev-parse", BRANCH), only);

    // A branch of its own that the worker made and is on keeps them.
    const own = await released(t);

    gitIn(own.path, "checkout", "-q", "-b", "feature");
    own.commit("new.ts", "n\n");
    assert.deepEqual(await own.release(), []);
    assert.deepEqual(await own.settle(), GONE);
    assert.equal(gitIn(own.repo, "show", "feature:new.ts"), "n");
});

test("uncommitted work of a worker that renamed its branch gets that branch again, but never over one that is there", async (t) => {
    const { repo, path, worktree, write, commit, release, settle, left } = await released(t);

    commit("new.ts", "n\n");
    gitIn(path, "branch", "-m", "feat");
    write("loose.ts", "loose\n");
    const refs = await release();
    const feat = gitIn(repo, "rev-parse", "feat");

    assert.deepEqual(await settle(refs), KEPT);
    const tip = gitIn(repo, "rev-parse", BRANCH);

    assert.equal(tip, gitIn(repo, "rev-parse", refs[0]!));
    assert.equal(gitIn(repo, "show", "pocket/one:loose.ts"), "loose");
    assert.equal(gitIn(repo, "rev-parse", "feat"), feat);
    await deleteReleasedBranch(worktree, tip);
    assert.equal(left(), "");

    // Another commit is on a branch of that name by now.
    gitIn(repo, "update-ref", refs[0]!, tip);
    gitIn(repo, "branch", "pocket/one", gitIn(repo, "commit-tree", "HEAD^{tree}", "-m", "other"));
    const other = gitIn(repo, "rev-parse", BRANCH);

    assert.deepEqual(await settle(refs), { work: "kept", beside: refs });
    assert.equal(gitIn(repo, "rev-parse", BRANCH), other);
});

test("a removal that stopped after the folder went leaves no record in Git that holds the branch", async (t) => {
    const { base, repo, path, worktree, settle, left } = await released(t);
    const place = join(base, ".releasing-one-0123456789ab");
    const other = join(base, ".releasing-two-0123456789ab");

    gitIn(repo, "worktree", "move", path, place);
    gitIn(repo, "worktree", "add", "-q", "-b", "pocket/two", other);
    await assert.rejects(settle(), /checked out/);
    rmSync(place, { recursive: true });
    rmSync(other, { recursive: true });
    assert.deepEqual(await settle(), GONE);
    assert.equal(left(), "refs/heads/pocket/two");
    assert.match(gitIn(repo, "worktree", "list"), /releasing-two/, "only its own record goes");
    assert.deepEqual(await settled({ ...worktree, branch: "pocket/two" }, []), GONE);
});

test("a branch that is checked out, changed, or not of Pi Pocket is never deleted", async (t) => {
    const { base, repo, worktree, commit, release, settle, left } = await released(t);

    await release();
    gitIn(repo, "worktree", "add", "-q", join(base, "again"), "pocket/one");
    await assert.rejects(settle(), /checked out/);
    const tip = gitIn(repo, "rev-parse", "pocket/one");

    await assert.rejects(deleteReleasedBranch(worktree, tip), /checked out/);
    gitIn(join(base, "again"), "commit", "-q", "--allow-empty", "-m", "more");
    gitIn(repo, "worktree", "remove", join(base, "again"));
    await assert.rejects(deleteReleasedBranch(worktree, tip), /changed/);
    assert.equal(left(), BRANCH);
    gitIn(repo, "branch", "mine");
    await assert.rejects(settleReleasedBranch({ ...worktree, branch: "mine" }, []), /did not make/);
    await assert.rejects(
        deleteReleasedBranch({ ...worktree, branch: "mine" }, tip),
        /did not make/,
    );
    commit("a.ts", "main\n", repo);
    // Also when the folder that it was made from is gone.
    const gone = { ...worktree, source: join(base, "gone") };

    await deleteReleasedBranch(gone, gitIn(repo, "rev-parse", "pocket/one"));
    assert.equal(left(), "");
    assert.notEqual(gitIn(repo, "branch", "--list", "mine"), "");
});
