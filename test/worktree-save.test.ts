import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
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
    settleReleasedBranch,
    type Worktree,
} from "../src/server/worktrees.ts";
import { gitIn, initWorktreeRepo, makeTempDir } from "./worktree-helpers.ts";

const FILES = { ".gitignore": "*.log\n", "a.ts": "a\n", "sub/b.ts": "b\n" };

function setup(t: TestContext) {
    const base = makeTempDir(t, "pp-save-");
    const repo = initWorktreeRepo(join(base, "repo"), FILES);
    const path = join(base, "tree");

    gitIn(repo, "worktree", "add", "-q", "-b", "pocket/one", path);

    const worktree: Worktree = {
        path,
        branch: "pocket/one",
        source: repo,
        gitDir: join(repo, ".git"),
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
    const { base, repo, path, save } = setup(t);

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
    const { path, save } = setup(t);

    writeFileSync(join(path, "closed.txt"), "x\n");
    chmodSync(join(path, "closed.txt"), 0o000);
    await assert.rejects(save(), /closed\.txt/);
    assert.equal(existsSync(join(path, "closed.txt")), true);
});

test("a sparse checkout is no change", async (t) => {
    const { path, save } = setup(t);

    gitIn(path, "sparse-checkout", "set", "--no-cone", "/a.ts", "/.gitignore");
    assert.equal(existsSync(join(path, "sub", "b.ts")), false);
    assert.equal(await save(), undefined);
});

test("a worktree with a submodule moves, saves, and goes; a link in it never takes its target", async (t) => {
    const { base, repo, path, worktree, save } = setup(t);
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
        canRestore: () => true,
    });
    assert.equal(checked, true);
    assert.equal(existsSync(isolated), false);
    assert.equal(existsSync(join(base, "outside", "keep")), true);
    assert.equal(gitIn(repo, "worktree", "list").split("\n").length, 1);
    assert.equal(gitIn(repo, "log", "-1", "--format=%s", "pocket/one"), "add library");
});

test("staged work that the disk has no more, or has otherwise, is saved too", async (t) => {
    const { repo, path, save } = setup(t);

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
    const { path, save } = setup(t);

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
    const { base, path, save } = setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });
    const inner = join(path, "deep", "clone.log");

    mkdirSync(join(path, "deep"));
    gitIn(base, "clone", "-q", remote, inner);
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

test("work that a paused rebase put aside in a repository inside it keeps the folder", async (t) => {
    const { base, path, save } = setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });
    const inner = join(path, "clone.log");

    gitIn(base, "clone", "-q", remote, inner);
    writeFileSync(join(inner, "r.ts"), "put aside\n");
    gitIn(inner, "-c", "sequence.editor=echo break >", "rebase", "-i", "--autostash", "HEAD");
    assert.equal(gitIn(inner, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(inner, "r.ts"), "utf8"), "r\n");
    await assert.rejects(save(), /at clone\.log has work/);
});

test("a file written in a clone inside it after the save fails the last look", async (t) => {
    const { base, path, saveAll } = setup(t);
    const remote = initWorktreeRepo(join(base, "remote"), { "r.ts": "r\n" });

    gitIn(base, "clone", "-q", remote, join(path, "clone.log"));
    const { files } = await saveAll();

    assert.equal(await filesOf(path), files);
    writeFileSync(join(path, "clone.log", "new.ts"), "late\n");
    await assert.rejects(requireSavable(path), /at clone\.log has work/);
});

test("env files that nobody committed are in no save, staged or not; committed ones and templates are normal files", async (t) => {
    const { repo, path, saveAll } = setup(t);
    const names = ["node_modules/dev/.env", ".envrc", "sub/.env.new", "staged/.env", "prod.env"];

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
    writeFileSync(join(path, "node_modules", "dev", "index.js"), "x\n");
    const { refs, envLeft } = await saveAll();
    const [ref] = refs;

    assert.equal(envLeft, true);
    assert.deepEqual(gitIn(repo, "diff", "--name-only", "pocket/one", ref!).split("\n"), [
        ".env.committed",
        ".env.example",
        "node_modules/dev/index.js",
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
    const { repo, path, save } = setup(t);

    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
    initWorktreeRepo(join(path, "node_modules", "dev", "fixture"), { "f.js": "f\n" });
    assert.equal(await save(), undefined);
});

test("work that a stopped rebase or merge put aside gets a ref of its own", async (t) => {
    const { repo, path, saveAll } = setup(t);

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
    const { repo, path, save } = setup(t);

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
    const { base, path, save } = setup(t);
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
    const { repo, path, save } = setup(t);

    mkdirSync(join(path, "empty"));
    gitIn(join(path, "empty"), "init", "-q");
    assert.equal(await save(), undefined);

    initWorktreeRepo(join(path, "node_modules", "pkg", "fixture"), { "f.js": "f\n" });
    await assert.rejects(save(), /inside it at node_modules\/pkg\/fixture/, "git would save it");
    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
    assert.equal(await save(), undefined);
});

test("after a cut-off removal, a detached commit with a known tree is saved", async (t) => {
    const { repo, path, saveAll } = setup(t);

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
    const { repo, path, saveAll } = setup(t);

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
    const { base, repo, path, save } = setup(t);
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
        const { base, repo, path, worktree } = setup(t);
        const isolated = join(base, ".releasing-tree");
        const locked = join(isolated, "sub", "b.ts");
        let restored = false;

        t.after(() => existsSync(locked) && execFileSync("chflags", ["nouchg", locked]));
        await assert.rejects(
            isolateAndRemoveWorktree(worktree, {
                prepare: async () => ({ originalPath: path, isolatedPath: isolated }),
                checkBeforeMove: () => {},
                verifyIsolated: async () => {},
                checkBeforeRemove: () => execFileSync("chflags", ["uchg", locked]),
                canRestore: () => true,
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
function released(t: TestContext) {
    const all = setup(t);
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

    const settle = (refs: string[] = []) => settleReleasedBranch(worktree, refs);
    const left = () =>
        gitIn(repo, "for-each-ref", "--format=%(refname)", "refs/heads/pocket", "refs/pocket");

    return { ...all, write, commit, release, settle, left };
}

const BRANCH = "refs/heads/pocket/one";

test("a branch goes when another local or remote branch has its commits, or when it has none", async (t) => {
    const empty = released(t);

    await empty.release();
    gitIn(empty.repo, "config", "branch.pocket/one.description", "x");
    assert.equal(await empty.settle(), undefined);
    assert.equal(empty.left(), "");
    assert.doesNotMatch(readFileSync(join(empty.repo, ".git", "config"), "utf8"), /pocket\/one/);
    assert.equal(await empty.settle(), undefined, "a branch that is gone stays gone");

    const local = released(t);

    local.commit("new.ts", "n\n");
    await local.release();
    gitIn(local.repo, "merge", "-q", "--no-ff", "-m", "merge", "pocket/one");
    assert.equal(await local.settle(), undefined);
    assert.equal(local.left(), "");

    const remote = released(t);
    const url = join(remote.base, "remote.git");

    gitIn(remote.base, "init", "-q", "--bare", url);
    gitIn(remote.repo, "remote", "add", "origin", url);
    remote.commit("new.ts", "n\n");
    gitIn(remote.repo, "push", "-q", "origin", "pocket/one");
    await remote.release();
    assert.equal(await remote.settle(), undefined);
    assert.equal(remote.left(), "");
});

test("a branch goes after a squash merge, also when the main branch moved on", async (t) => {
    const { repo, commit, release, settle, left } = released(t);

    commit("a.ts", "a\nstep 1\n");
    const tip = commit("a.ts", "a\nstep 2\n");

    await release();
    assert.equal(await settle(), tip, "nothing is merged yet");
    gitIn(repo, "merge", "-q", "--squash", "pocket/one");
    gitIn(repo, "commit", "-qm", "squash");
    commit("sub/b.ts", "later\n", repo);
    commit("a.ts", "before\na\nstep 2\n", repo);
    assert.equal(await settle(), undefined);
    assert.equal(left(), "");
});

test("a branch stays while any of its work is nowhere else", async (t) => {
    const part = released(t);

    part.commit("new.ts", "n\n");
    const tip = part.commit("other.ts", "o\n");

    await part.release();
    part.commit("new.ts", "n\n", part.repo);
    assert.equal(await part.settle(), tip, "one of two files is merged");

    const reverted = released(t);
    const work = reverted.commit("new.ts", "n\n");

    await reverted.release();
    gitIn(reverted.repo, "merge", "-q", "--squash", "pocket/one");
    gitIn(reverted.repo, "commit", "-qm", "squash");
    gitIn(reverted.repo, "revert", "--no-edit", "HEAD");
    assert.equal(await reverted.settle(), work, "the squash merge was taken back");

    const driver = released(t);

    gitIn(driver.repo, "config", "merge.ours.driver", "true");
    driver.commit(".gitattributes", "a.ts merge=ours\n", driver.repo);
    driver.commit("a.ts", "main\n", driver.repo);
    const own = driver.commit("a.ts", "worker\n");

    await driver.release();
    assert.equal(await driver.settle(), own, "a merge driver that drops the work proves nothing");

    const tagged = released(t);
    const only = tagged.commit("new.ts", "n\n");

    gitIn(tagged.repo, "tag", "v1", "pocket/one");
    await tagged.release();
    assert.equal(await tagged.settle(), only, "a tag is no branch");
});

test("saved work goes on the branch, and its refs go", async (t) => {
    const { repo, path, write, commit, release, settle, left } = released(t);

    commit("done.ts", "done\n");
    write("a.ts", "staged\n");
    gitIn(path, "add", ".");
    write("a.ts", "on disk\n");
    const refs = await release();
    const kept = await settle(refs);

    assert.equal(left(), BRANCH);
    assert.equal(gitIn(repo, "rev-parse", BRANCH), kept);
    assert.equal(gitIn(repo, "show", "pocket/one:a.ts"), "on disk");
    assert.equal(gitIn(repo, "show", "pocket/one:done.ts"), "done");
    assert.equal(gitIn(repo, "show", "pocket/one^2:a.ts"), "staged");
    assert.equal(await settle(refs), kept, "a second look changes nothing");

    gitIn(repo, "merge", "-q", "--squash", "pocket/one");
    gitIn(repo, "commit", "-qm", "squash");
    assert.equal(await settle(), kept, "the staged version is not merged");
});

test("work beside the branch goes on it too, in one commit", async (t) => {
    const { repo, path, write, commit, release, settle, left } = released(t);
    const tip = commit("tip.ts", "tip\n");

    gitIn(path, "checkout", "-q", "--detach", "HEAD^");
    const detached = commit("detached.ts", "detached\n");

    write("loose.ts", "loose\n");
    const kept = await settle(await release());

    assert.equal(left(), BRANCH);
    assert.equal(gitIn(repo, "show", "pocket/one:loose.ts"), "loose");

    for (const each of [tip, detached]) {
        gitIn(repo, "merge-base", "--is-ancestor", each, kept!);
    }

    // The branch of a worker who committed nothing there just moves to the commits of its detached HEAD.
    const other = released(t);

    gitIn(other.path, "checkout", "-q", "--detach");
    const only = other.commit("detached.ts", "detached\n");

    assert.equal(await other.settle(await other.release()), only);
    assert.equal(other.left(), BRANCH);
});

test("a branch that is checked out, changed, or not of Pi Pocket is never deleted", async (t) => {
    const { base, repo, worktree, commit, release, settle, left } = released(t);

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
