// The folder picker's path rules: whole paths on POSIX and Windows (drives, UNC shares), joining, folder names,
// breadcrumbs, and home expansion with either separator.
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { expandHome } from "../src/server/paths.ts";
import { crumbsOf, joined, nameOf, notThere, typedPath, whole } from "../web/sheets/paths.js";

test("a path is whole when it starts at a root, home, a drive, or a UNC share", () => {
    for (const path of [
        "/",
        "/home/x",
        "~",
        "~/x",
        "~\\x",
        "R:",
        "R:/x",
        "R:\\x",
        "//host/share/x",
        "\\\\host\\share\\x",
    ]) {
        assert.equal(whole(path), true, path);
    }

    for (const path of ["notes", "./x", "../x", "C", "c:notes", "\\single"]) {
        assert.equal(whole(path), false, path);
    }
});

test("joining keeps the folder's separator and strips duplicate slashes", () => {
    assert.equal(joined("/a", "b"), "/a/b");
    assert.equal(joined("/", "b"), "/b");
    assert.equal(joined("/a/", "/b"), "/a/b");
    assert.equal(joined("R:\\", "work"), "R:\\work");
    assert.equal(joined("R:\\work\\", "\\a"), "R:\\work\\a");
    assert.equal(joined("R:/", "work"), "R:/work");
});

test("typed paths open bare Windows drives at their root and join relative names", () => {
    assert.equal(typedPath("D:", "C:\\Users\\me"), "D:\\");
    assert.equal(typedPath("  d:  ", "C:\\Users\\me"), "d:\\");
    assert.equal(typedPath("D:/work", "C:\\Users\\me"), "D:/work");
    assert.equal(typedPath("\\\\host\\share", "C:\\Users\\me"), "\\\\host\\share");
    assert.equal(typedPath("sub", "C:\\Users\\me"), "C:\\Users\\me\\sub");
    assert.equal(typedPath("sub", "/home/me"), "/home/me/sub");
});

test("a folder's name is its last part, whichever separator", () => {
    assert.equal(nameOf("/home/me", "/home/me"), "~");
    assert.equal(nameOf("C:\\Users\\me", "C:\\Users\\me"), "~");
    assert.equal(nameOf("C:/Users/me", "C:\\Users\\me"), "~");
    assert.equal(nameOf("/home/me/docs", "/home/me"), "docs");
    assert.equal(nameOf("/home/me/docs/", "/home/me"), "docs");
    assert.equal(nameOf("C:\\Users\\me\\docs", "C:\\Users\\me"), "docs");
    assert.equal(nameOf("R:\\", "C:\\Users\\me"), "R:");
    assert.equal(nameOf("/", "/home/me"), "/");
});

test("the steps above a folder start where the path does", () => {
    assert.deepEqual(crumbsOf("/home/me/docs/a", "/home/me"), [
        { name: "~", path: "/home/me" },
        { name: "docs", path: "/home/me/docs" },
        { name: "a", path: "/home/me/docs/a" },
    ]);

    // Outside home, from the computer's own root.
    assert.deepEqual(
        crumbsOf("/srv/a", "/home/me").map((crumb) => crumb.path),
        ["/", "/srv", "/srv/a"],
    );

    // Literal backslashes in POSIX folder names are preserved rather than split as separators.
    assert.equal(nameOf("/srv/a\\b", "/home/me"), "a\\b");
    assert.deepEqual(crumbsOf("/srv/a\\b", "/home/me"), [
        { name: "/", path: "/" },
        { name: "srv", path: "/srv" },
        { name: "a\\b", path: "/srv/a\\b" },
    ]);
    assert.equal(joined("/srv/a\\b", "c"), "/srv/a\\b/c");

    // A Windows path under home starts at ~.
    assert.deepEqual(crumbsOf("C:\\Users\\me\\docs", "C:\\Users\\me"), [
        { name: "~", path: "C:/Users/me" },
        { name: "docs", path: "C:/Users/me/docs" },
    ]);

    // A Windows path on another drive, with either separator, starts at its drive root.
    for (const path of ["R:\\work\\a", "R:/work/a"]) {
        const crumbs = crumbsOf(path, "C:\\Users\\me");

        assert.deepEqual(
            crumbs.map((crumb) => crumb.path),
            ["R:/", "R:/work", "R:/work/a"],
        );
        assert.equal(crumbs[0]?.name, "R:");
    }

    // A UNC share starts at its own root, with either separator.
    for (const path of ["//host/share/a/b", "\\\\host\\share\\a\\b"]) {
        const share = crumbsOf(path, "/home/me");

        assert.deepEqual(
            share.map((crumb) => crumb.path),
            ["//host/share/", "//host/share/a", "//host/share/a/b"],
        );
        assert.equal(share[0]?.name, "share");
    }

    // Home itself is one step, called ~.
    assert.deepEqual(crumbsOf("/home/me", "/home/me"), [{ name: "~", path: "/home/me" }]);
});

test("only a whole path can be made, and only when the server says it is not there", () => {
    const nowhere = { status: 404, message: "That folder isn't there." };

    assert.equal(notThere(nowhere, "/home/me/new"), true);
    assert.equal(notThere(nowhere, "R:/new"), true);
    assert.equal(notThere(nowhere, "R:\\new"), true);
    assert.equal(notThere(nowhere, "\\\\host\\share\\new"), true);
    assert.equal(notThere(nowhere, "new"), false);
    assert.equal(notThere({ status: 404, message: "Not found" }, "/home/me/new"), false);
});

test("expandHome handles both POSIX and Windows separators", () => {
    assert.equal(expandHome("~"), homedir());
    assert.equal(expandHome("~/code"), join(homedir(), "code"));
    assert.equal(expandHome("~\\code"), join(homedir(), "code"));
});
