// Writing a whole file (`replace-file.ts`): a disk that is full or bad in the middle of it leaves the old file whole.
import assert from "node:assert/strict";
import {
    linkSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { type FileCalls, replaceFile } from "../src/server/replace-file.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pocket-replace-")));

after(() => rmSync(root, { recursive: true, force: true }));

const failure = (code: string) => Object.assign(new Error(`${code}: failed`), { code });
const OLD = "the old text, which is whole";

/** A file with the old text in a folder of its own, and what is written where. */
function file() {
    const folder = mkdtempSync(join(root, "f-"));
    const path = join(folder, "a.txt");
    const asides: [string, boolean][] = [];
    const copies: [string, boolean][] = [];
    /** Where copies go that cannot be beside their file. */
    const spare = join(folder, "..", "spare");

    writeFileSync(path, OLD);

    return {
        folder,
        path,
        asides,
        copies,
        spare,
        replace: (calls: Partial<FileCalls>) =>
            replaceFile(
                path,
                "new text",
                spare,
                {
                    aside: (aside, on) => void asides.push([aside, on]),
                    copy: (copy, _target, on) => void copies.push([copy, on]),
                },
                { ...fs, ...calls },
            ),
    };
}

/** Writes half of the text, and fails. */
const half =
    (code: string): FileCalls["writeFile"] =>
    async (path) => {
        await fs.writeFile(path, "new ");

        throw failure(code);
    };

test("a write that fails in the middle leaves the old file whole, and nothing beside it", async () => {
    for (const code of ["ENOSPC", "EDQUOT", "EIO", "ETIMEDOUT", "EFBIG"]) {
        const { folder, path, asides, replace } = file();

        await assert.rejects(replace({ writeFile: half(code) }), { code });
        assert.equal(readFileSync(path, "utf8"), OLD, code);
        assert.deepEqual(readdirSync(folder), ["a.txt"], code);
        assert.deepEqual(
            asides.map(([, on]) => on),
            [true, false],
        );
    }

    // The copy before it, and the last step.
    for (const calls of [
        { copyFile: () => Promise.reject(failure("ENOSPC")) },
        { rename: () => Promise.reject(failure("EIO")) },
    ]) {
        const { folder, path, replace } = file();

        await assert.rejects(replace(calls));
        assert.equal(readFileSync(path, "utf8"), OLD);
        assert.deepEqual(readdirSync(folder), ["a.txt"]);
    }
});

test("a file that cannot be replaced is written in place", async () => {
    for (const calls of [
        // Its folder takes no new file.
        {
            copyFile: (from, to, mode) =>
                String(to).includes("spare")
                    ? fs.copyFile(from, to, mode)
                    : Promise.reject(failure("EACCES")),
        },
        // It is mounted on its own, or open on Windows.
        { rename: () => Promise.reject(failure("EBUSY")) },
    ] satisfies Partial<FileCalls>[]) {
        const { folder, path, replace } = file();
        const { ino } = await fs.stat(path);

        await replace(calls);
        assert.equal(readFileSync(path, "utf8"), "new text");
        assert.equal((await fs.stat(path)).ino, ino);
        assert.deepEqual(readdirSync(folder), ["a.txt"]);
    }

    const { folder, path, replace } = file();

    linkSync(path, join(folder, "b.txt"));
    await replace({});
    assert.equal(readFileSync(join(folder, "b.txt"), "utf8"), "new text");
});

test("a write in place that fails puts the file back as it was, and drops the copy", async () => {
    const { folder, path, copies, replace } = file();
    const twin = join(folder, "b.txt");

    linkSync(path, twin);

    let writes = 0;

    // The first write is cut off; the one that puts it back is not.
    await assert.rejects(
        replace({
            writeFile: (...args) =>
                ++writes === 1 ? half("ENOSPC")(...args) : fs.writeFile(...args),
        }),
        { code: "ENOSPC" },
    );
    assert.equal(writes, 2);
    assert.equal(readFileSync(path, "utf8"), OLD);
    assert.equal(readFileSync(twin, "utf8"), OLD, "still one file");
    assert.deepEqual(readdirSync(folder).sort(), ["a.txt", "b.txt"]);
    assert.deepEqual(
        copies.map(([, on]) => on),
        [true, false],
    );
});

test("without room for a copy a file is not written in place", async () => {
    const { folder, path, replace } = file();
    let writes = 0;

    linkSync(path, join(folder, "b.txt"));
    await assert.rejects(
        replace({
            copyFile: () => Promise.reject(failure("ENOSPC")),
            writeFile: async () => void writes++,
        }),
        { code: "ENOSPC" },
    );
    assert.equal(writes, 0);
    assert.equal(readFileSync(path, "utf8"), OLD);
    assert.deepEqual(readdirSync(folder).sort(), ["a.txt", "b.txt"]);
});

test("a copy that cannot be put back stays, and the error names it", async () => {
    const { folder, path, replace } = file();

    linkSync(path, join(folder, "b.txt"));
    const error = await replace({ writeFile: half("ENOSPC") }).then(
        () => assert.fail("it failed"),
        (error: Error) => error,
    );
    const copy = readdirSync(folder).find((name) => name.endsWith(".before"))!;

    assert.ok(error.message.includes(join(folder, copy)), error.message);
    assert.equal(readFileSync(join(folder, copy), "utf8"), OLD);
    assert.equal(readFileSync(path, "utf8"), "new ");
});

test("where the folder takes no new file, the copy goes to the data folder", async () => {
    const { folder, path, spare, replace } = file();
    const beside = (to: unknown) => String(to).startsWith(folder + sep);
    let writes = 0;

    await assert.rejects(
        replace({
            copyFile: (from, to, mode) =>
                beside(to) ? Promise.reject(failure("EACCES")) : fs.copyFile(from, to, mode),
            writeFile: async (...args) => {
                if (++writes === 1) {
                    assert.equal(readdirSync(spare).length, 1);

                    return half("EIO")(...args);
                }

                return fs.writeFile(...args);
            },
        }),
        { code: "EIO" },
    );
    assert.equal(readFileSync(path, "utf8"), OLD);
    assert.deepEqual(readdirSync(spare), []);
});

test("only a file that is not there counts as new: another error writes and deletes nothing", async () => {
    for (const look of ["stat", "lstat", "realpath"] as const) {
        for (const code of ["EACCES", "EIO", "ETIMEDOUT"]) {
            const { folder, path, replace } = file();
            const changes: string[] = [];

            linkSync(path, join(folder, "b.txt"));
            await assert.rejects(
                replace({
                    [look]: () => Promise.reject(failure(code)),
                    writeFile: async () => void changes.push("write"),
                    rm: async () => void changes.push("rm"),
                }),
                { code },
            );
            assert.deepEqual(changes, [], `${look} ${code}`);
            assert.equal(readFileSync(path, "utf8"), OLD);
        }
    }
});
