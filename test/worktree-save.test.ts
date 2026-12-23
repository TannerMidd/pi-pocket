import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectGitLocks } from "../src/server/worktree-inventory.ts";
import { pruneSavedEnv, saveWorktree } from "../src/server/worktree-save.ts";
import {
    continueIsolatedRemoval,
    isolateAndRemoveWorktree,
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
    const dataDir = join(base, "data");
    const saveAll = async (folder = path) =>
        saveWorktree(folder, {
            branch: worktree.branch,
            wtAdmin: (await inspectGitLocks(folder)).wtAdmin!,
            source: repo,
            at: 1_700_000_000_000,
            env: { dataDir, name: "one" },
        });
    const save = async (folder = path) => (await saveAll(folder)).ref;

    return { base, repo, path, worktree, dataDir, save, saveAll };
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

test("env files go to the data folder for 30 days, never into git", async (t) => {
    const { repo, path, dataDir, saveAll } = setup(t);

    // The source ignores them, the worktree does not know of `.env.new`.
    writeFileSync(join(repo, ".env"), "SAME=1\n");
    writeFileSync(join(path, ".env"), "SAME=1\n");
    writeFileSync(join(path, ".env.example"), "KEY=\n");
    writeFileSync(join(path, ".gitignore"), "*.log\n.env\n");
    writeFileSync(join(path, "sub", ".env.new"), "KEY=secret\n");
    const work = await saveAll();
    const copy = join(dataDir, work.env!);

    assert.deepEqual(readdirSync(copy, { recursive: true }).sort(), ["sub", "sub/.env.new"]);
    assert.equal(readFileSync(join(copy, "sub", ".env.new"), "utf8"), "KEY=secret\n");
    assert.equal(statSync(join(copy, "sub", ".env.new")).mode & 0o777, 0o600);
    assert.equal(statSync(copy).mode & 0o777, 0o700);
    assert.equal(
        gitIn(repo, "ls-tree", "-r", "--name-only", work.ref!).includes(".env.new"),
        false,
    );
    writeFileSync(join(path, "sub", ".env.new"), "KEY=other\n");
    assert.notEqual((await saveAll()).envHash, work.envHash);

    pruneSavedEnv(dataDir);
    assert.equal(existsSync(copy), true);
    const old = Date.now() / 1000 - 31 * 24 * 60 * 60;

    utimesSync(copy, old, old);
    pruneSavedEnv(dataDir);
    assert.equal(existsSync(copy), false);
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

        await continueIsolatedRemoval(worktree, isolated, {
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
