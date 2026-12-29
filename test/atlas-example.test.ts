// The Atlas example (docs/examples/atlas/): which projects its views show, in which order, and what they leave out.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error A browser file of the example, with no types.
import { nowOf, projectsOf, shortAgo } from "../docs/examples/atlas/projects.js";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

let ids = 0;

const session = (cwd: string, daysAgo: number, more: object = {}) => ({
    id: ++ids,
    title: `s${ids}`,
    cwd,
    archived: false,
    updatedAt: NOW - daysAgo * DAY,
    state: "idle",
    running: false,
    needsYou: null,
    unread: false,
    pinned: false,
    parentId: null,
    ...more,
});

type Project = { name: string; quiet: boolean; sessions: { id: number }[] };
const projects = (sessions: object[]): Project[] => projectsOf(sessions, { now: NOW });

test("projects that need the person come first, then the latest; an old one is quiet", () => {
    const found = projects([
        session("/w/new", 0),
        session("/w/old", 30),
        session("/w/asks", 20, { state: "waiting", needsYou: "ask" }),
        session("/w/kept", 40, { pinned: true }),
    ]);

    assert.deepEqual(
        found.map(({ name, quiet }) => [name, quiet]),
        [
            ["asks", false],
            ["new", false],
            ["old", true],
            ["kept", false],
        ],
    );
});

test("2 folders with one name say their parents' too, and archived sessions are left out", () => {
    assert.deepEqual(
        projects([
            session("/a/web", 0),
            session("C:\\b\\web", 1),
            session("/a/gone", 0, { archived: true }),
        ]).map((project) => project.name),
        ["a/web", "b/web"],
    );
});

test("a linked session shows while it is new or needs the person, or when its parent is not here", () => {
    const parent = session("/w/p", 0);
    const quiet = session("/w/p", 0, { parentId: parent.id });
    const done = session("/w/p", 1, { parentId: parent.id, state: "done" });
    const orphan = session("/w/p", 2, { parentId: 999_999 });

    assert.deepEqual(
        projects([parent, quiet, done, orphan])[0]!.sessions.map((each) => each.id),
        [done.id, parent.id, orphan.id],
    );
});

test("the board's first lines are what needs the person, then the rest that is live, at most 5", () => {
    const working = session("/w", 0, { state: "working" });
    const failed = session("/w", 3, { state: "failed", needsYou: "failed" });

    assert.deepEqual(nowOf([session("/w", 0), working, failed]), [failed, working]);
    assert.equal(
        nowOf(Array.from({ length: 9 }, () => session("/w", 0, { state: "done" }))).length,
        5,
    );
    assert.deepEqual(
        [0, 5, 47 * 60, 72 * 60].map((m) => shortAgo(NOW - m * 60_000, NOW)),
        ["now", "5m", "47h", "3d"],
    );
});
