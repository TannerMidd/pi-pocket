// How sessions fall into workspaces: every session in exactly one, with no setup, and numbers that match the rows.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: browser module without declarations.
import * as model from "../web/workspaces-model.js";

const { colorsFor, letterOf, movedTo, rowCount, usedFolders, workspacesOf } = model;

const none = { items: [], order: [] };
let clock = 1000;
const session = (id: number, cwd: string, more = {}) => ({ id, cwd, updatedAt: clock--, ...more });
const names = (list: { name: string }[]) => list.map((item) => item.name);

test("each folder with sessions is a workspace by itself, the newest first", () => {
    const sessions = [
        session(1, "/home/me/dev/shop"),
        session(2, "/home/me"),
        session(3, "/work/api"),
        session(4, "/home/me/dev/shop/"),
        session(5, "/other/api"),
        session(6, "/old", { archived: true }),
    ];
    const { list, of } = workspacesOf(sessions, none, "/home/me");

    assert.deepEqual(names(list), ["shop", "Home", "work/api", "other/api"]);
    assert.equal(of.get(4), of.get(1));
    assert.equal(of.size, sessions.length, "an archived session has one too");
});

test("a name holds its own folders only, and a worktree's sessions are in its source's", () => {
    const sessions = [
        session(1, "/dev/shop"),
        session(2, "/trees/shop-tests", {
            linkedFrom: { id: 1 },
            worktree: { path: "/trees/shop-tests", branch: "tests", source: "/dev/shop" },
        }),
        session(3, "/trees/deeper", {
            worktree: { path: "/trees/deeper", branch: "b", source: "/trees/shop-tests" },
        }),
        session(4, "/trees/gone", {
            worktreeReleased: { branch: "c", source: "/dev/api", state: "released" },
        }),
        session(5, "/dev/shop/packages/one"),
    ];
    const saved = {
        items: [
            { id: "ws:shop", name: "Shop", folders: ["/dev/shop", "/dev/api"] },
            { id: "ws:none", name: "Empty", folders: ["/dev/none"] },
        ],
        order: ["ws:none"],
    };
    const { list, of } = workspacesOf(sessions, saved, "/home/me");

    assert.deepEqual(
        [1, 2, 3, 4, 5].map((id) => of.get(id).name),
        ["Shop", "Shop", "Shop", "Shop", "one"],
    );
    assert.equal(list.at(-1).name, "Empty", "what the person placed comes after what they did not");
    // The linked one folds under its lead: three rows.
    assert.equal(rowCount(sessions, saved.items[0]!.folders), 3);
    assert.equal(rowCount(sessions, []), 0);
});

test("a linked session is in the workspace of its top lead, whatever its own folder", () => {
    const from = (id: number) => ({ linkedFrom: { id } });
    const sessions = [
        session(1, "/dev/app"),
        session(2, "/code", from(1)),
        session(3, "/code/beta", from(1)),
        session(4, "/video", from(1)),
        // A worker of a worker, in a worktree of one more folder.
        session(5, "/trees/desktop", {
            ...from(3),
            worktree: { path: "/trees/desktop", branch: "d", source: "/code/desktop" },
        }),
        session(6, "/video"),
        // Its lead is deleted; the lead of the last one is not this person's to see, and the server says only that.
        session(7, "/lost", from(99)),
        session(8, "/hidden", { linkedOrigin: true }),
    ];
    const { list, of, homes } = workspacesOf(sessions, none, "/home/me");

    assert.deepEqual(names(list), ["app", "video", "lost", "hidden"]);
    assert.deepEqual(
        sessions.map(({ id }) => of.get(id).name),
        ["app", "app", "app", "app", "app", "video", "lost", "hidden"],
    );
    assert.equal(homes.get(5), "/dev/app", "under its lead's folder too");
    // The team is one row, and a folder with workers only has none, but can still be chosen.
    assert.equal(rowCount(sessions, ["/dev/app"]), 1);
    assert.equal(rowCount(sessions, ["/code"]), 0);
    assert.ok(
        ["/code", "/code/beta", "/code/desktop"].every((folder) =>
            usedFolders(sessions).includes(folder),
        ),
    );

    // A name on a worker's folder does not take it from its lead.
    const saved = { items: [{ id: "ws:code", name: "Code", folders: ["/code"] }], order: [] };

    assert.equal(workspacesOf(sessions, saved, "/home/me").of.get(2).name, "app");
});

test("a workspace keeps its folder's color, and gives way only next to its like", () => {
    const colors = ["blue", "green", "pink"];
    const folder = (id: string, color: string) => ({ id, name: id, folders: [color] });
    const own = (color: string) => color;
    const list = [
        folder("a", "blue"),
        folder("b", "blue"),
        folder("c", "green"),
        folder("d", "blue"),
    ];
    const given = colorsFor(list, colors, own);

    assert.deepEqual([...given.values()], ["blue", "pink", "green", "blue"]);
    assert.equal(colorsFor(list.slice(2), colors, own).get("d"), "blue");

    const same = colorsFor(
        Array.from({ length: 40 }, (_, i) => folder(String(i), "blue")),
        colors,
        own,
    );

    assert.ok([...same.values()].every((color, at, all) => at === 0 || color !== all[at - 1]));
});

test("a session at a Windows drive's root is in the workspace that has it", () => {
    const saved = { items: [{ id: "ws:disk", name: "Disk", folders: ["C:\\"] }], order: [] };
    const { of } = workspacesOf([session(1, "C:\\"), session(2, "D:\\")], saved, "C:\\Users\\me");

    assert.equal(of.get(1).name, "Disk");
    assert.deepEqual(of.get(2).folders, ["D:\\"]);
});

test("a workspace moves one place in the order", () => {
    assert.deepEqual(movedTo(["a", "b", "c"], 0, 1), ["b", "a", "c"]);
    assert.deepEqual(movedTo(["a", "b", "c"], 2, 1), ["a", "c", "b"]);
});

test("a mark is the name's first letter or number", () => {
    assert.deepEqual(["webshop", ".pi", "42", "écrit", "日本", "—"].map(letterOf), [
        "W",
        "P",
        "4",
        "É",
        "日",
        "•",
    ]);
});
