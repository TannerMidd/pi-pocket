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
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectGitLocks } from "../src/server/worktree-inventory.ts";
import { filesOf, pruneSavedEnv, saveWorktree } from "../src/server/worktree-save.ts";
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
    const saveAll = async (folder = path, earlier: string[] = []) =>
        saveWorktree(folder, {
            earlier,
            branch: worktree.branch,
            wtAdmin: (await inspectGitLocks(folder)).wtAdmin!,
            source: repo,
            at: 1_700_000_000_000,
            env: { dataDir, name: "one" },
        });
    const save = async (folder = path) => (await saveAll(folder)).refs[0];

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

    assert.equal(await filesOf(path, undefined), files);
    writeFileSync(join(path, "clone.log", "new.ts"), "late\n");
    await assert.rejects(filesOf(path, undefined), /at clone\.log has work/);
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

    assert.deepEqual(readdirSync(copy, { recursive: true }).sort(), [
        ".env.example",
        "sub",
        "sub/.env.new",
    ]);
    assert.equal(readFileSync(join(copy, "sub", ".env.new"), "utf8"), "KEY=secret\n");
    assert.equal(statSync(join(copy, "sub", ".env.new")).mode & 0o777, 0o600);
    assert.equal(statSync(copy).mode & 0o777, 0o700);
    assert.equal(
        gitIn(repo, "ls-tree", "-r", "--name-only", work.refs[0]!).includes(".env.new"),
        false,
    );
    const old = Date.now() / 1000 - 31 * 24 * 60 * 60;

    // A second save starts the 30 days again.
    utimesSync(copy, old, old);
    await saveAll();
    pruneSavedEnv(dataDir);
    assert.equal(existsSync(copy), true);
    utimesSync(copy, old, old);
    pruneSavedEnv(dataDir);
    assert.equal(existsSync(copy), false);
});

test("an env file that git does not ignore stays out of git in each folder", async (t) => {
    const { repo, path, dataDir, saveAll } = setup(t);

    for (const name of ["node_modules/dev/.env", ".envrc", "sub/.env.sample"]) {
        mkdirSync(dirname(join(path, name)), { recursive: true });
        writeFileSync(join(path, name), "KEY=secret\n");
    }

    writeFileSync(join(path, "node_modules", "dev", "index.js"), "x\n");
    const { refs, env } = await saveAll();
    const files = gitIn(repo, "ls-tree", "-r", "--name-only", refs[0]!);

    assert.match(files, /node_modules\/dev\/index\.js/);
    assert.doesNotMatch(files, /\.env/);

    for (const name of ["node_modules/dev/.env", ".envrc", "sub/.env.sample"]) {
        assert.equal(readFileSync(join(dataDir, env!, name), "utf8"), "KEY=secret\n");
    }
});

test("an env file in an ignored node_modules is copied; a repository there still holds nothing back", async (t) => {
    const { repo, path, dataDir, saveAll } = setup(t);
    const dev = join(path, "node_modules", "dev");

    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
    initWorktreeRepo(join(dev, "fixture"), { "f.js": "f\n" });
    writeFileSync(join(dev, ".env.local"), "KEY=secret\n");
    const { refs, env } = await saveAll();

    assert.deepEqual(refs, []);
    assert.equal(
        readFileSync(join(dataDir, env!, "node_modules", "dev", ".env.local"), "utf8"),
        "KEY=secret\n",
    );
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

    assert.equal(await filesOf(path, undefined), files);

    for (const name of ["a.ts", ".env", "new.ts"]) {
        const before = await filesOf(path, undefined);

        writeFileSync(join(path, name), "late write\n");
        assert.notEqual(await filesOf(path, undefined), before, name);
    }

    // The same size, and the time of the content put back.
    const file = join(path, "a.ts");

    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const before = await filesOf(path, undefined);

    writeFileSync(file, "LATE WRITE\n");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    assert.notEqual(await filesOf(path, undefined), before, "a write that hides its time");

    // A move of the folder is no write.
    const after = await filesOf(path, undefined);

    gitIn(repo, "worktree", "move", path, `${path}-moved`);
    assert.equal(await filesOf(`${path}-moved`, undefined), after);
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
