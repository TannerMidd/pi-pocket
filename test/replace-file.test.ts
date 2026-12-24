// Writing a whole file (`replace-file.ts`): a disk that is full or bad in the middle of it leaves the old file whole.
import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type FileCalls, replaceFile } from "../src/server/replace-file.ts";

const root = mkdtempSync(join(tmpdir(), "pocket-replace-"));

after(() => rmSync(root, { recursive: true, force: true }));

const failure = (code: string) => Object.assign(new Error(`${code}: failed`), { code });
const OLD = "the old text, which is whole";

/** A file with the old text in a folder of its own, and what is written where. */
function file() {
    const folder = mkdtempSync(join(root, "f-"));
    const path = join(folder, "a.txt");
    const asides: [string, boolean][] = [];

    writeFileSync(path, OLD);

    return {
        folder,
        path,
        asides,
        replace: (calls: Partial<FileCalls>) =>
            replaceFile(path, "new text", (aside, on) => asides.push([aside, on]), {
                ...fs,
                ...calls,
            }),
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
        { copyFile: () => Promise.reject(failure("EACCES")) },
        // It is mounted on its own, or open on Windows.
        { rename: () => Promise.reject(failure("EBUSY")) },
    ]) {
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
