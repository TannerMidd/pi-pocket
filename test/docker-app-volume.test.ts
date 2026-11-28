import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    decide,
    MARKER,
    prepare,
    type Folder,
    type ImageInfo,
    type Marker,
} from "../docker/app-volume.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "pp-app-volume-"));

after(() => rmSync(root, { recursive: true, force: true }));

const image: ImageInfo = { id: "new", version: "0.32.0", updatable: true };
const marker: Marker = { id: "old", version: "0.31.0", updatable: true, head: "a", changes: "" };
const folder = (more: Partial<Folder>): Folder => ({
    empty: false,
    present: true,
    marker,
    version: "0.31.0",
    pending: false,
    head: "a",
    changes: "",
    ...more,
});

test("a new folder, or a copy that stopped, gets the image's copy", () => {
    assert.equal(decide(image, folder({ empty: true, present: false })).copy, true);
    assert.equal(
        decide(image, folder({ present: false, marker: { ...marker, copying: true } })).copy,
        true,
    );
});

test("a folder that is not the image's is never replaced", () => {
    assert.equal(decide(image, folder({ marker: undefined })).copy, false);

    const other = decide(image, folder({ marker: undefined, present: false }));

    assert.equal(other.copy, false);
    assert.equal(other.fail, true);
});

test("the same image keeps the folder, with the updates the app made in it", () => {
    const decision = decide(
        { ...image, id: "old" },
        folder({ version: "0.33.0", head: "b", changes: "" }),
    );

    assert.equal(decision.copy, false);
});

test("a rebuilt image replaces the folder unless the folder is newer, busy, or changed", () => {
    assert.equal(decide(image, folder({})).copy, true);
    assert.equal(decide({ ...image, version: "0.31.0" }, folder({})).copy, true);
    assert.equal(decide(image, folder({ version: "0.32.0-beta.3" })).copy, true);
    assert.equal(decide(image, folder({ version: "0.33.0" })).copy, false);
    assert.equal(decide(image, folder({ pending: true })).copy, false);
    assert.equal(decide(image, folder({ changes: "edited" })).copy, false);
    // An image built with changes of its own has them in the folder from the start.
    assert.equal(
        decide(image, folder({ changes: "built", marker: { ...marker, changes: "built" } })).copy,
        true,
    );
    // Without git there is nothing to tell changes by: a newer image replaces the folder.
    assert.equal(decide(image, folder({ head: undefined, changes: undefined })).copy, true);
});

function git(cwd: string, ...args: string[]): string {
    return execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        { cwd, encoding: "utf8" },
    );
}

function build(name: string, version: string): string {
    const dir = join(root, name);

    mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
    git(root, "init", "--quiet", dir);
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n/.pocket-image.json\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-pocket", version }));
    writeFileSync(join(dir, "node_modules", "dep", "index.js"), "");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", version);
    writeFileSync(
        join(dir, MARKER),
        JSON.stringify({ id: name, version, updatable: true } satisfies ImageInfo),
    );

    return dir;
}

test("the folder takes the image's checkout, keeps it, and keeps edits from a new image", () => {
    const first = build("image-1", "0.31.0");
    const app = join(root, "app");

    assert.equal(prepare(first, app).copy, true);
    assert.equal(existsSync(join(app, ".git")), true);
    assert.equal(existsSync(join(app, "node_modules", "dep", "index.js")), true);
    assert.equal(git(app, "status", "--porcelain", "--untracked-files=no"), "");

    const copied = JSON.parse(readFileSync(join(app, MARKER), "utf8")) as Marker;

    assert.equal(copied.id, "image-1");
    assert.equal(copied.copying, undefined);
    assert.equal(copied.changes, "");

    assert.equal(prepare(first, app).copy, false);

    // An edit in the folder stays, even when a newer image comes.
    const second = build("image-2", "0.32.0");

    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "pi-pocket", version: "x" }));
    assert.equal(prepare(second, app).copy, false);

    git(app, "checkout", "--quiet", "--", "package.json");
    assert.equal(prepare(second, app).copy, true);
    assert.equal(
        (JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as { version: string })
            .version,
        "0.32.0",
    );
});

test("a folder with other files in it is not emptied", () => {
    const app = join(root, "other");

    mkdirSync(app);
    writeFileSync(join(app, "notes.txt"), "mine");
    assert.throws(() => prepare(build("image-3", "0.31.0"), app), /holds no Pi Pocket/);
    assert.equal(readFileSync(join(app, "notes.txt"), "utf8"), "mine");
});

test("a checkout of the owner's runs as it is, and gets its packages once", () => {
    const app = join(root, "own");
    const installed: string[] = [];

    const install = (folder: string) => {
        installed.push(folder);
        mkdirSync(join(folder, "node_modules"));
    };

    mkdirSync(app);
    writeFileSync(
        join(app, "package.json"),
        JSON.stringify({ name: "pi-pocket", version: "0.1.0" }),
    );
    writeFileSync(join(app, "package-lock.json"), "{}");

    const image = build("image-4", "0.32.0");

    assert.equal(prepare(image, app, install).copy, false);
    assert.equal(prepare(image, app, install).copy, false);
    assert.deepEqual(installed, [app]);
    assert.equal(existsSync(join(app, MARKER)), false);
});
