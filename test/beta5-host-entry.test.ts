// Which live entry file is the host's own (`hostPut`, for `off` by app): the very file that its last apply, its Undo or
// a change that went back put in place. A file that a hand put there is not, even with the same bytes.
import { cleanUp, root } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { beginStage, hostPut, putLive, readStage, readUndo } from "../src/server/staged-dropins.ts";

after(cleanUp);

test("the host's own puts are known by the file, not by its bytes", () => {
    mkdirSync(join(root, "host-entry"), { recursive: true });

    const folder = realpathSync.native(join(root, "host-entry"));
    const live = join(folder, "desk.ts");
    const text = (version: number) => `export default () => ${version};\n`;

    const stage = (path: string, contents: string) => {
        // A change that went back leaves its draft.
        rmSync(join(folder, ".staged", "desk", "files"), { recursive: true, force: true });

        const { folder: draft } = beginStage(folder, "desk.ts");

        mkdirSync(join(draft, "desk"), { recursive: true });
        writeFileSync(join(draft, path), contents);

        return putLive(folder, readStage(folder, "desk.ts"));
    };

    const replaceByHand = (contents: string) => {
        writeFileSync(join(folder, ".next"), contents);
        renameSync(join(folder, ".next"), live);
    };

    writeFileSync(live, text(1));
    assert.equal(hostPut(folder, "desk.ts"), false, "a file that a hand wrote");

    stage("desk.ts", text(2)).done();
    assert.equal(hostPut(folder, "desk.ts"), true, "after an apply");

    stage("desk.ts", text(3)).takeBack();
    assert.equal(hostPut(folder, "desk.ts"), true, "after a change that went back");

    putLive(folder, readUndo(folder, "desk.ts")).done();
    assert.equal(hostPut(folder, "desk.ts"), true, "after the Undo");

    replaceByHand(text(1));
    assert.equal(hostPut(folder, "desk.ts"), false, "the same bytes in another file");

    // An apply that does not write the entry does not take a hand's file for the host's.
    stage("desk/more.ts", "export {};\n").done();
    assert.equal(hostPut(folder, "desk.ts"), false, "after an apply of another file");
});
