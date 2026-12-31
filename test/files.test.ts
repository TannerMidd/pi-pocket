import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import {
    FileLists,
    listFiles,
    skipWalkDirectory,
    viewFile,
    type FileFilter,
} from "../src/server/files.ts";
import { loadRead } from "../src/server/folder-reads.ts";
import { folders, type ReadName } from "../src/server/folders.ts";

const root = mkdtempSync(join(tmpdir(), "pocket-list-"));

after(() => rmSync(root, { recursive: true, force: true }));

/** Make the files at `paths` (each holding its own name) under `dir`. */
function files(dir: string, paths: string[]): void {
    for (const path of paths) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), path);
    }
}

test("in a repository, the list is git's: tracked and untracked files, not ignored ones, relative to the folder", async () => {
    const repo = join(root, "mention-repo");

    files(repo, [
        ".gitignore",
        "README.md",
        "src/app.ts",
        "src/deep/util.ts",
        "build/out.js",
        "notes.txt",
    ]);
    writeFileSync(join(repo, ".gitignore"), "build/\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });

    git("init", "-q");
    git("add", ".gitignore", "README.md", "src");
    const list = await listFiles(repo);

    assert.deepEqual(list.files.sort(), [
        ".gitignore",
        "README.md",
        "notes.txt",
        "src/app.ts",
        "src/deep/util.ts",
    ]);
    assert.equal(list.truncated, false);
    // From a folder inside the repository: its own files, relative to it.
    assert.deepEqual((await listFiles(join(repo, "src"))).files.sort(), ["app.ts", "deep/util.ts"]);
});

for (const repository of [false, true]) {
    test(`a restricted ${repository ? "git list" : "walk"} prunes before counting files`, async () => {
        const dir = join(root, `filtered-${repository}`);
        const doors = new Map<string, string[]>([
            [dir, ["shared", "closed", "empty", "absent", "shared", "../bad"]],
            [join(dir, "closed"), []],
            [join(dir, "shared"), ["permitted", "ignored.txt", "denied", "tracked.txt"]],
        ]);
        const filter: FileFilter = {
            children(path) {
                assert.ok(isAbsolute(path));

                return doors.get(path);
            },
            allow(path) {
                assert.ok(isAbsolute(path));
                assert.ok(!path.includes("unseen"), `enumerated a private name: ${path}`);

                return basename(path) !== "denied";
            },
        };

        files(dir, [
            "unseen",
            "closed/unseen",
            "shared/unseen",
            "shared/permitted",
            "shared/denied",
            "shared/ignored.txt",
            "shared/tracked.txt",
        ]);
        mkdirSync(join(dir, "empty"));

        if (repository) {
            writeFileSync(join(dir, ".gitignore"), "*.txt\n");
            execFileSync("git", ["init", "-q"], { cwd: dir });
            execFileSync("git", ["add", "-f", "shared/tracked.txt"], { cwd: dir });
        }

        const expected = ["shared/permitted", "shared/tracked.txt"];

        if (!repository) {
            expected.unshift("shared/ignored.txt");
        }

        const list = await listFiles(dir, expected.length, filter);

        assert.deepEqual(list.files, expected);
        assert.equal(list.truncated, false);
        files(dir, ["closed/new", "unseen-too"]);
        assert.deepEqual(await listFiles(dir, expected.length, filter), list);
        const shorter = await listFiles(dir, 1, filter);

        assert.equal(shorter.files.length, 1);
        assert.ok(expected.includes(shorter.files[0]!));
        assert.equal(shorter.truncated, true);
        doors.set(dir, []);
        assert.deepEqual((await listFiles(dir, 0, filter)).files, []);
        assert.equal((await listFiles(dir, 0, filter)).truncated, false);
    });
}

for (const repository of [false, true]) {
    test(`an ordinary ${repository ? "Git" : "non-Git"} workspace keeps the owner's order and version`, async () => {
        const dir = join(root, `ordinary-${repository}`);
        const all: FileFilter = {
            ordinaryTree: true,
            children: () => undefined,
            allow: () => true,
        };

        files(dir, ["z", "a/src", "b/sub/deep", "b/src", "a/file", "a!/file"]);

        if (repository) {
            execFileSync("git", ["init", "-q"], { cwd: dir });
            execFileSync("git", ["add", "a"], { cwd: dir });
        }

        assert.deepEqual(await listFiles(dir, 20, all), await listFiles(dir, 20));
        const visible = await listFiles(dir, 1, {
            ...all,
            allow: (path) => path === join(dir, "a", "src"),
        });

        assert.deepEqual(visible.files, ["a/src"]);
        assert.equal(visible.truncated, false);
    });
}

/** Read in this process, which has the folders and the home of the test, until the test ends. */
function readHere(t: TestContext): void {
    t.mock.method(folders, "read", async (_folder: string, name: ReadName, ...args: unknown[]) =>
        (await loadRead(name))(...args),
    );
}

test("non-Git walks apply the same visible cap without creating a large fixture", async (t) => {
    const dir = join(root, "synthetic-large");

    mkdirSync(dir);
    const open = t.mock.method(fs, "opendir", async (path: string) => {
        assert.equal(path, dir);

        return (async function* () {
            for (let i = 0; i < 50_100; i++) {
                yield { name: String(i).padStart(5, "0"), isDirectory: () => false };
            }
        })();
    });

    syncBuiltinESMExports();
    readHere(t);
    // Exercise the visible cap, not the independent time limit, even on a busy runner.
    const now = Date.now();

    t.mock.method(Date, "now", () => now);

    try {
        const owner = await listFiles(dir);
        const restricted = await listFiles(dir, undefined, {
            children: () => undefined,
            allow: () => true,
        });

        assert.equal(owner.files.length, 50_000);
        assert.equal(owner.truncated, true);
        assert.deepEqual(restricted, owner);
    } finally {
        open.mock.restore();
        syncBuiltinESMExports();
    }
});

test("a restricted non-Git walk stops at its deadline before reaching the cap", async (t) => {
    const dir = join(root, "restricted-budget");
    let now = Date.now();

    files(dir, ["a", "b", "c"]);
    t.mock.method(Date, "now", () => now);
    const list = await listFiles(dir, 10, {
        children: () => undefined,
        allow: () => {
            now += 60_000;

            return true;
        },
    });

    assert.equal(list.files.length, 1);
    assert.equal(list.truncated, true);
});

test("ordinary Git still stops checking names when its evaluation budget expires", async (t) => {
    const dir = join(root, "ordinary-budget");
    let now = Date.now();

    files(dir, ["a", "b", "c"]);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    t.mock.method(Date, "now", () => now);
    let examined = 0;
    const list = await listFiles(dir, 10, {
        ordinaryTree: true,
        children: () => undefined,
        allow: () => {
            now += 60_000;
            examined++;

            return true;
        },
    });

    assert.equal(examined, 1);
    assert.deepEqual(list.files, ["a"]);
    assert.equal(list.truncated, true);
});

test("a folder view counts only visible children, including when more than 1000 names are hidden", async () => {
    const dir = join(root, "view");
    const hidden = Array.from({ length: 1100 }, (_, i) => `private-${i}`);

    files(dir, [...hidden, "one.txt", "project/source"]);

    const allow = (path: string) => {
        assert.ok(isAbsolute(path));

        return !basename(path).startsWith("private-");
    };

    assert.deepEqual(await viewFile(dir, allow), {
        kind: "folder",
        entries: [
            { name: "project", dir: true },
            { name: "one.txt", dir: false },
        ],
        truncated: false,
    });
    assert.deepEqual(await viewFile(dir, () => false), {
        kind: "folder",
        entries: [],
        truncated: false,
    });
    const list = await listFiles(dir, 2, { allow, children: () => undefined });

    assert.deepEqual(list.files, ["one.txt", "project/source"]);
    assert.equal(list.truncated, false);
    const full = await viewFile(dir, () => true);

    assert.ok(full.kind === "folder" && full.entries.length === 1000 && full.truncated);
});

test("restricted requests use fresh grants and filesystem state; unrestricted requests share the cache", async () => {
    const dir = join(root, "cache");
    const cache = new FileLists(() => 100);
    let grant = true;
    const filter: FileFilter = { allow: () => grant, children: () => undefined };

    files(dir, ["one"]);
    const owner = cache.get(dir);

    assert.equal(cache.get(dir), owner);
    assert.deepEqual((await owner).files, ["one"]);
    assert.deepEqual((await cache.get(dir, filter)).files, ["one"]);
    grant = false;
    assert.deepEqual((await cache.get(dir, filter)).files, []);
    files(dir, ["two"]);
    grant = true;
    assert.deepEqual((await cache.get(dir, filter)).files, ["one", "two"]);
    assert.equal(cache.get(dir), owner);
    assert.deepEqual((await owner).files, ["one"]);
});

test("on macOS, a walk outside git skips Library, System, and Apple media bundles, but keeps a project's Library", () => {
    const home = "/Users/alice";

    assert.equal(skipWalkDirectory(home, "", "Library", "darwin", home), true);
    // APFS is case-insensitive by default and mounts user data under /System/Volumes/Data.
    assert.equal(skipWalkDirectory(home, "", "library", "darwin", home), true);
    assert.equal(
        skipWalkDirectory("/System/Volumes/Data/Users/alice", "", "Library", "darwin", home),
        true,
    );
    assert.equal(
        skipWalkDirectory(home, "", "Library", "darwin", "/System/Volumes/Data/Users/alice"),
        true,
    );
    assert.equal(skipWalkDirectory("/", "", "Library", "darwin", home), true);
    assert.equal(skipWalkDirectory("/", "", "System", "darwin", home), true);
    assert.equal(skipWalkDirectory("/System/Volumes/Data", "", "Library", "darwin", home), true);

    for (const bundle of [
        "Photos Library.photoslibrary",
        "Old.photolibrary",
        "Music Library.musiclibrary",
        "TV Library.tvlibrary",
        "Aperture.aplibrary",
        "Archive.PHOTOSLIBRARY",
    ]) {
        assert.equal(skipWalkDirectory(home, "Pictures", bundle, "darwin", home), true, bundle);
    }

    assert.equal(skipWalkDirectory("/Users/alice/project", "", "Library", "darwin", home), false);
    assert.equal(skipWalkDirectory(home, "project", "Library", "darwin", home), false);
    assert.equal(skipWalkDirectory("/Users/alice/project", "", "System", "darwin", home), false);
});

test("on Windows, a walk outside git skips user app-data and drive-root system folders, but keeps project folders", () => {
    const home = "C:\\Users\\alice";

    assert.equal(skipWalkDirectory(home, "", "AppData", "win32", home), true);
    assert.equal(skipWalkDirectory(home, "", "appdata", "win32", home), true);
    assert.equal(skipWalkDirectory(home, "", "Application Data", "win32", home), true);
    assert.equal(skipWalkDirectory(home, "", "Local Settings", "win32", home), true);
    assert.equal(skipWalkDirectory("C:\\Users", "alice", "AppData", "win32", home), true);

    for (const systemDir of [
        "Windows",
        "ProgramData",
        "$Recycle.Bin",
        "System Volume Information",
        "Recovery",
    ]) {
        assert.equal(skipWalkDirectory("C:\\", "", systemDir, "win32", home), true, systemDir);
    }

    assert.equal(skipWalkDirectory("D:\\", "", "Windows", "win32", home), true);
    assert.equal(
        skipWalkDirectory("C:\\Users\\alice\\project", "", "Windows", "win32", home),
        false,
    );
    assert.equal(
        skipWalkDirectory("C:\\Users\\alice\\project", "", "AppData", "win32", home),
        false,
    );
    assert.equal(skipWalkDirectory("C:\\repo", "", "recovery", "win32", home), false);
});

test("on Linux, a walk outside git skips root virtual filesystems, but keeps project folders of the same name", () => {
    const home = "/home/alice";

    for (const dir of ["proc", "sys", "dev", "run"]) {
        assert.equal(skipWalkDirectory("/", "", dir, "linux", home), true, dir);
    }

    assert.equal(skipWalkDirectory("/home/alice/project", "", "dev", "linux", home), false);
    assert.equal(skipWalkDirectory("/home/alice/project", "", "proc", "linux", home), false);
    assert.equal(skipWalkDirectory("/repo", "", "sys", "linux", home), false);
    assert.equal(skipWalkDirectory("/repo", "", "run", "linux", home), false);
});

test("outside a repository, listFiles skips OS home and media folders while keeping project files", async (t) => {
    const fakeHome = join(root, "fake-home");

    files(fakeHome, [
        "notes/todo.md",
        "project/Library/keep.txt",
        "project/AppData/keep.txt",
        "Library/Caches/big.bin",
        "AppData/Local/cache.bin",
        "Photos.photoslibrary/database.sqlite",
        ".hidden/secret.txt",
        "node_modules/pkg/index.js",
    ]);

    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    readHere(t);

    try {
        const list = await listFiles(fakeHome);

        assert.ok(list.files.includes("notes/todo.md"));
        assert.ok(list.files.includes("project/Library/keep.txt"));
        assert.ok(list.files.includes("project/AppData/keep.txt"));
        assert.ok(!list.files.includes(".hidden/secret.txt"));
        assert.ok(!list.files.includes("node_modules/pkg/index.js"));

        if (process.platform === "darwin") {
            assert.ok(!list.files.includes("Library/Caches/big.bin"));
            assert.ok(!list.files.includes("Photos.photoslibrary/database.sqlite"));
        }

        if (process.platform === "win32") {
            assert.ok(!list.files.includes("AppData/Local/cache.bin"));
        }
    } finally {
        if (savedHome === undefined) {
            delete process.env.HOME;
        } else {
            process.env.HOME = savedHome;
        }

        if (savedProfile === undefined) {
            delete process.env.USERPROFILE;
        } else {
            process.env.USERPROFILE = savedProfile;
        }
    }
});
