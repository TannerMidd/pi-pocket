// The folder picker's listing must not follow a symlink whose target hangs (a stale automount): that stalled the
// whole server when it was a synchronous stat.
import assert from "node:assert/strict";
import { type Dirent, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { listSubfolders } from "../src/server/http/api.ts";
import { cleanUp, root } from "./helpers.ts";

after(cleanUp);

const entry = (name: string, kind: "dir" | "file" | "link"): Dirent =>
    ({ name, isDirectory: () => kind === "dir", isSymbolicLink: () => kind === "link" }) as Dirent;

const expected = (dir: string, ...names: string[]) =>
    names.map((name) => ({ name, path: join(dir, name) }));

const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
};

const flush = async () => {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve();
    }
};

test("slow symlinks wait until the deadline, include in-time answers, and handle late errors cleanly", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const dir = join(root, "listing-deadline");
    const slowOk = deferred<boolean>();
    const lateError = deferred<boolean>();
    let settled = false;
    const listing = listSubfolders(dir, false, {
        readDir: () => [
            entry("plain", "dir"),
            entry("note.txt", "file"),
            entry("slow-ok", "link"),
            entry("late-error", "link"),
            entry("throws", "link"),
        ],
        statLink: (target) => {
            if (target.endsWith("throws")) {
                throw new Error("sync boom");
            }

            return target.endsWith("slow-ok") ? slowOk.promise : lateError.promise;
        },
        timeoutMs: 1000,
    });

    void listing.then(() => {
        settled = true;
    });

    await flush();
    t.mock.timers.tick(500);
    await flush();
    assert.equal(settled, false);

    slowOk.resolve(true);
    t.mock.timers.tick(499);
    await flush();
    assert.equal(settled, false);

    t.mock.timers.tick(1);
    assert.deepEqual(await listing, expected(dir, "plain", "slow-ok"));
    lateError.reject(new Error("late EIO"));
    await flush();
});

test("repeated loads reuse an in-flight stat without caching settled results", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const dir = join(root, "listing-reuse");
    const calls = new Map<string, number>();
    const stuck = deferred<boolean>();

    const statLink = (target: string) => {
        const count = (calls.get(target) ?? 0) + 1;

        calls.set(target, count);

        return target.endsWith("stuck")
            ? count === 1
                ? stuck.promise
                : Promise.resolve(false)
            : Promise.resolve(true);
    };

    const readDir = () => [
        entry("plain", "dir"),
        entry("healthy", "link"),
        entry("stuck", "link"),
        entry(".secret", "link"),
    ];

    for (let i = 0; i < 10; i++) {
        const load = listSubfolders(dir, false, { readDir, statLink, timeoutMs: 1000 });

        await flush();
        t.mock.timers.tick(1000);
        assert.deepEqual(await load, expected(dir, "healthy", "plain"));
    }

    assert.equal(calls.get(join(dir, "stuck")), 1);
    assert.equal(calls.get(join(dir, ".secret")), undefined);

    const recovered = listSubfolders(dir, false, { readDir, statLink, timeoutMs: 1000 });

    await flush();
    stuck.resolve(true);
    assert.deepEqual(await recovered, expected(dir, "healthy", "plain", "stuck"));
    assert.deepEqual(
        await listSubfolders(dir, false, { readDir, statLink, timeoutMs: 1000 }),
        expected(dir, "healthy", "plain"),
    );
    assert.equal(calls.get(join(dir, "stuck")), 2);
});

test("active slow stats stay capped at 2, drop expired queued links, and recover once a slot frees", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const dir = join(root, "listing-cap");
    const hungA = deferred<boolean>();
    const hungB = deferred<boolean>();
    const hung = new Map([
        [join(dir, "hung-a"), hungA.promise],
        [join(dir, "hung-b"), hungB.promise],
    ]);
    const started: string[] = [];

    const statLink = (target: string) => {
        started.push(target);

        return hung.get(target) ?? Promise.resolve(target.endsWith("healthy"));
    };

    const readDir = () => [
        entry("hung-a", "link"),
        entry("hung-b", "link"),
        entry("hung-c", "link"),
        entry("healthy", "link"),
        entry("plain", "dir"),
    ];

    for (let i = 0; i < 2; i++) {
        const load = listSubfolders(dir, false, { readDir, statLink, timeoutMs: 1000 });

        await flush();
        t.mock.timers.tick(1000);
        assert.deepEqual(await load, expected(dir, "plain"));
    }

    assert.deepEqual(started, [join(dir, "hung-a"), join(dir, "hung-b")]);
    assert.deepEqual(
        await listSubfolders(dir, false, { readDir: () => [entry("plain", "dir")], statLink }),
        expected(dir, "plain"),
    );

    hungA.resolve(false);
    await flush();
    assert.deepEqual(started, [join(dir, "hung-a"), join(dir, "hung-b")]);

    const onlyHealthy = () => [entry("healthy", "link"), entry("plain", "dir")];
    const [a, b] = await Promise.all([
        listSubfolders(dir, false, { readDir: onlyHealthy, statLink, timeoutMs: 1000 }),
        listSubfolders(dir, false, { readDir: onlyHealthy, statLink, timeoutMs: 1000 }),
    ]);

    assert.deepEqual(a, expected(dir, "healthy", "plain"));
    assert.deepEqual(b, a);
    assert.deepEqual(started, [join(dir, "hung-a"), join(dir, "hung-b"), join(dir, "healthy")]);
    hungB.resolve(false);
    await flush();
});

test("real directory links, files, hidden folders, and readDir errors behave consistently", async () => {
    const dir = join(root, "listing-links");

    mkdirSync(join(dir, "real"), { recursive: true });
    mkdirSync(join(dir, ".hidden"), { recursive: true });
    writeFileSync(join(dir, "plain.txt"), "hello\n");
    symlinkSync(join(dir, "real"), join(dir, "link"), "junction");

    assert.deepEqual(await listSubfolders(dir, false), expected(dir, "link", "real"));
    assert.deepEqual(await listSubfolders(dir, true), expected(dir, ".hidden", "link", "real"));
    await assert.rejects(
        listSubfolders(dir, false, {
            readDir: () => {
                throw Object.assign(new Error("permission denied"), { code: "EACCES" });
            },
        }),
        { code: "EACCES" },
    );
});
