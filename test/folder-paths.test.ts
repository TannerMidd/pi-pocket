// The folder picker's path rules: a whole path on this machine or on Windows, a folder's name, and the steps above it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { crumbsOf, joined, nameOf, notThere, whole } from "../web/sheets/paths.js";

test("a path is whole when it starts at a root, a drive, or a share", () => {
    for (const path of ["/", "/home/x", "~", "~/x", "R:", "R:/x", "R:\\x", "//host/share/x"]) {
        assert.equal(whole(path), true, path);
    }

    for (const path of ["notes", "./x", "../x", "C", "c:notes"]) {
        assert.equal(whole(path), false, path);
    }

    assert.equal(joined("/a", "b"), "/a/b");
    assert.equal(joined("/", "b"), "/b");
    assert.equal(joined("/a/", "/b"), "/a/b");
});

test("a folder's name is its last part, whichever separator", () => {
    assert.equal(nameOf("/home/me", "/home/me"), "~");
    assert.equal(nameOf("/home/me/docs", "/home/me"), "docs");
    assert.equal(nameOf("/home/me/docs/", "/home/me"), "docs");
    assert.equal(nameOf("C:\\Users\\me\\docs", "C:\\Users\\me"), "docs");
    assert.equal(nameOf("/", "/home/me"), "/");
});

test("the steps above a folder start where the path does", () => {
    assert.deepEqual(
        crumbsOf("/home/me/docs/a", "/home/me").map((crumb) => crumb.path),
        ["/home/me/", "/home/me/docs", "/home/me/docs/a"],
    );

    // Outside home, from the computer's own root.
    assert.deepEqual(
        crumbsOf("/srv/a", "/home/me").map((crumb) => crumb.path),
        ["/", "/srv", "/srv/a"],
    );

    // A Windows path, written with either separator, starts at its drive.
    for (const path of ["R:\\work\\a", "R:/work/a"]) {
        const crumbs = crumbsOf(path, "C:\\Users\\me");

        assert.deepEqual(
            crumbs.map((crumb) => crumb.path),
            ["R:/", "R:/work", "R:/work/a"],
        );
        assert.equal(crumbs[0]?.name, "R:");
    }

    // A share starts at its own root, not at the first of its slashes.
    const share = crumbsOf("//host/share/a/b", "/home/me");

    assert.deepEqual(
        share.map((crumb) => crumb.path),
        ["//host/share/", "//host/share/a", "//host/share/a/b"],
    );
    assert.equal(share[0]?.name, "share");

    // Home itself is one step, called ~.
    assert.deepEqual(crumbsOf("/home/me", "/home/me"), [{ name: "~", path: "/home/me/" }]);
});

test("only a whole path can be made, and only when the server says it is not there", () => {
    const nowhere = { status: 404, message: "That folder isn't there." };

    assert.equal(notThere(nowhere, "/home/me/new"), true);
    assert.equal(notThere(nowhere, "R:/new"), true);
    assert.equal(notThere(nowhere, "new"), false);
    assert.equal(notThere({ status: 404, message: "Not found" }, "/home/me/new"), false);
});
