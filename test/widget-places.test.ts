import assert from "node:assert/strict";
import { test } from "node:test";

const {
    anchor,
    besideRect,
    dockAt,
    outside,
    sheetRect,
    toSleep,
    docksThatFit,
    floatRect,
    readShort,
    readWidgets,
    snapRect,
    timeLeft,
} = (await import(new URL("../web/widget-places.js", import.meta.url).href)) as Record<
    string,
    (...args: any[]) => any
>;

const area = { x: 0, y: 0, w: 1440, h: 900 };
const main = { x: 392, y: 8, w: 1040, h: 884 };
const list = { x: 73, y: 8, w: 310, h: 884 };

test("a float keeps its corner when the window changes size, and stays in view", () => {
    const kept = anchor!({ x: 1076, y: 392, w: 340, h: 420 }, area);

    assert.deepEqual(kept, { x: "right", dx: 24, y: "bottom", dy: 88, w: 340, h: 420 });
    assert.deepEqual(floatRect!(kept, { ...area, w: 1200, h: 700 }), {
        x: 836,
        y: 192,
        w: 340,
        h: 420,
    });

    const small = floatRect!(kept, { ...area, w: 300, h: 300 });

    assert.ok(small.x >= 0 && small.y >= 0 && small.x + small.w <= 300 && small.y + small.h <= 300);
});

test("a drag snaps near an edge, and docks only near a side or over the session list", () => {
    assert.equal(snapRect!({ x: 1080, y: 300, w: 340, h: 420 }, area).x, 1088);
    assert.equal(snapRect!({ x: 1000, y: 300, w: 340, h: 420 }, area).x, 1000);
    assert.equal(dockAt!({ x: 900, y: 400 }, main, list), null);
    assert.equal(dockAt!({ x: 1420, y: 400 }, main, list), "right");
    assert.equal(dockAt!({ x: 410, y: 400 }, main, list), "left");
    assert.equal(dockAt!({ x: 900, y: 880 }, main, list), "bottom");
    assert.equal(dockAt!({ x: 200, y: 300 }, main, list), "sidebar");
});

test("the conversation keeps its room: the left dock goes first", () => {
    const layout = { docks: {} };
    const both = new Set(["left", "right"]);

    assert.deepEqual(
        [...docksThatFit!(layout, both, { main: { ...main, w: 1100 }, list })],
        ["right", "left"],
    );
    assert.deepEqual([...docksThatFit!(layout, both, { main, list })], ["right"]);
    assert.deepEqual([...docksThatFit!(layout, both, { main: { ...main, w: 700 }, list })], []);
    assert.deepEqual([...docksThatFit!(layout, new Set(["sidebar"]), { main, list: null })], []);
});

test("a kept layout and a short value from a page are made safe", () => {
    const read = readWidgets!(
        {
            v: 1,
            later: true,
            widgets: [{ id: "a", place: "roof", back: "window" }, { id: "a" }, { id: "bad" }, null],
        },
        (id: string) => id === "a",
    );

    assert.deepEqual(read, {
        v: 1,
        later: true,
        docks: {},
        widgets: [{ id: "a", version: null, place: "right", back: "right", folded: false }],
    });
    assert.equal(readWidgets!("broken", () => true).widgets.length, 0);
    assert.equal(readShort!({ text: 4 }), null);
    assert.deepEqual(
        readShort!({ text: "a very long value of a page", tone: "red", progress: 7 }),
        {
            text: "a very long valu",
            until: null,
            tone: null,
            progress: 1,
        },
    );
    assert.equal(timeLeft!(65_000, 0), "1:05");
    assert.equal(timeLeft!(3_725_000, 0), "1:02:05");
});

test("a new float stands beside the chat's column, and a drag snaps to it", () => {
    const chat = { x: 560, y: 700, w: 460, h: 120 };

    assert.deepEqual(besideRect!(area, chat), { x: 1032, y: 468, w: 340, h: 420 });
    // Narrower when only that fits, at the left when the right is full, and nowhere without room.
    assert.equal(besideRect!(area, { ...chat, w: 600 }).w, 256);
    assert.equal(besideRect!(area, { ...chat, w: 860 }).x, 208);
    assert.equal(besideRect!(area, { ...chat, x: 100, w: 1300 }), null);

    const rect = { x: 1040, y: 300, w: 340, h: 420 };

    assert.equal(snapRect!(rect, area, chat).x, 1032);
    assert.equal(snapRect!({ ...rect, x: 200 }, area, chat).x, 208);
    assert.equal(snapRect!(rect, area).x, 1040);
});

test("a drag out of the app, the phone's keyboard, and the pages that sleep", () => {
    assert.equal(outside!({ x: -1, y: 5 }, area), true);
    assert.equal(outside!({ x: 0, y: 5 }, area), false);

    const phone = { w: 390, h: 844 };

    assert.deepEqual(sheetRect!(phone, { y: 0, h: 844 }), { x: 0, y: 338, w: 390, h: 506 });
    assert.deepEqual(sheetRect!(phone, { y: 0, h: 460 }), { x: 0, y: 24, w: 390, h: 436 });

    const awake = [
        { id: "seen", visible: true, seen: 1 },
        { id: "new", visible: false, seen: 9 },
        { id: "old", visible: false, seen: 2 },
    ];

    assert.deepEqual(toSleep!(awake, 2), ["old"]);
    assert.deepEqual(toSleep!(awake, 3), []);
    // What the person sees never sleeps, whatever the limit.
    assert.deepEqual(toSleep!(awake, 0), ["old", "new"]);
});
