import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    cpSync,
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
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { makeCheckout, repositoryUrl } from "../docker/checkout.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "pp-checkout-"));

after(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
    return execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        { cwd, encoding: "utf8" },
    );
}

// A repository with a release tag, then a commit after it on the default branch.
const origin = join(root, "origin");

mkdirSync(join(origin, "src"), { recursive: true });
git(root, "init", "--quiet", "--initial-branch=main", origin);
git(origin, "config", "uploadpack.allowFilter", "true");
writeFileSync(join(origin, ".gitattributes"), "* text=auto eol=lf\n*.cmd text eol=crlf\n");
writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
writeFileSync(join(origin, "src", "app.ts"), "export const one = 1;\n");
writeFileSync(join(origin, "start.cmd"), "@echo off\r\nnode app\r\n");
writeFileSync(
    join(origin, "package.json"),
    JSON.stringify({ name: "pi-pocket", version: "1.0.0", repository: { url: "unused" } }),
);
git(origin, "add", ".");
git(origin, "commit", "--quiet", "-m", "1.0.0");
git(origin, "tag", "v1.0.0");

const release = git(origin, "rev-parse", "HEAD").trim();

writeFileSync(join(origin, "src", "app.ts"), "export const one = 1;\nexport const two = 2;\n");
git(origin, "commit", "--quiet", "-am", "after");

const main = git(origin, "rev-parse", "HEAD").trim();
const url = pathToFileURL(origin).href;

/** The build context: the files of `commit`, without .git and the files .dockerignore leaves out. */
function context(name: string, commit: string): string {
    const dir = join(root, name);

    git(origin, "worktree", "add", "--quiet", "--detach", dir, commit);
    rmSync(join(dir, ".git"), { force: true });
    rmSync(join(dir, ".gitignore"), { force: true });

    return dir;
}

test("npm's git+https address is git's https address", () => {
    assert.equal(
        repositoryUrl({ repository: { url: "git+https://github.com/o/r.git" } }),
        "https://github.com/o/r.git",
    );
    assert.equal(
        repositoryUrl({ repository: "https://example.com/r.git" }),
        "https://example.com/r.git",
    );
    assert.equal(repositoryUrl({}), undefined);
});

test("a context with a release's files is that release's checkout", () => {
    const app = join(root, "app-release");
    const info = makeCheckout(context("ctx-release", release), app, { repository: url });

    assert.equal(info.updatable, true);
    assert.equal(info.commit, release);
    assert.equal(git(app, "rev-parse", "HEAD").trim(), release);
    assert.equal(git(app, "status", "--porcelain", "--untracked-files=no"), "");
    // What .dockerignore left out comes back from the commit.
    assert.equal(existsSync(join(app, ".gitignore")), true);

    const written = JSON.parse(readFileSync(join(app, ".pocket-image.json"), "utf8")) as {
        id: string;
    };

    assert.equal(written.id, info.id);
});

test("a context past its version's tag is the default branch's checkout", () => {
    const app = join(root, "app-main");
    const info = makeCheckout(context("ctx-main", main), app, { repository: url });

    assert.equal(info.updatable, true);
    assert.equal(info.commit, main);
});

test("a context's new files are in the image too, but not the files its .gitignore leaves out", () => {
    const ctx = context("ctx-new", main);

    writeFileSync(join(ctx, "src", "extra.ts"), "export {};\n");
    mkdirSync(join(ctx, "node_modules"));
    writeFileSync(join(ctx, "node_modules", "dep.js"), "");

    const app = join(root, "app-new");
    const info = makeCheckout(ctx, app, { repository: url });

    // Files git does not track do not stop an update, so the image stays updatable; the note says what it added.
    assert.equal(info.updatable, true);
    assert.equal(info.commit, main);
    assert.match(info.note ?? "", /1 new file .*src\/extra\.ts/);
    assert.equal(readFileSync(join(app, "src", "extra.ts"), "utf8"), "export {};\n");
    assert.equal(existsSync(join(app, "node_modules")), false);
});

test("a context with changes of its own keeps them, over the nearest commit", () => {
    const ctx = context("ctx-edited", main);

    // The tag differs in src/app.ts as well, so the default branch is the nearer commit.
    writeFileSync(join(ctx, "start.cmd"), "@echo mine\r\n");
    writeFileSync(join(ctx, "src", "new.ts"), "export {};\n");

    const app = join(root, "app-edited");
    const info = makeCheckout(ctx, app, { repository: url });

    assert.equal(info.updatable, false);
    assert.equal(info.commit, main);
    assert.match(info.note ?? "", /start\.cmd/);
    assert.equal(readFileSync(join(app, "src", "new.ts"), "utf8"), "export {};\n");
    assert.equal(git(app, "status", "--porcelain", "--untracked-files=no").trim(), "M start.cmd");
});

test("PI_POCKET_REF picks the commit", () => {
    const ctx = context("ctx-ref", release);
    const info = makeCheckout(ctx, join(root, "app-ref"), { repository: url, ref: main });

    // The context is the release, not the commit asked for: its files are kept as changes.
    assert.equal(info.commit, main);
    assert.equal(info.updatable, false);
});

test("without the repository the image is a plain copy, as before", () => {
    const ctx = join(root, "ctx-offline");

    cpSync(context("ctx-offline-source", release), ctx, { recursive: true });

    const app = join(root, "app-offline");
    const info = makeCheckout(ctx, app, { repository: pathToFileURL(join(root, "none")).href });

    assert.equal(info.updatable, false);
    assert.equal(info.commit, undefined);
    assert.equal(existsSync(join(app, ".git")), false);
    assert.equal(readFileSync(join(app, "src", "app.ts"), "utf8"), "export const one = 1;\n");
});
