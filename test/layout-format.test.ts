/** The same narrow wire format in the browser, the server and a contributed preset. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPreset, validLayout, validLayoutName } from "../web/layout-format.js";

const session = { mode: "session" };
const reader = { mode: "reader" };
const branch = (first: unknown, second: unknown) => ({ axis: "column", ratio: 0.2, first, second });
const example = {
    look: "lantern",
    theme: "gruvbox",
    text: 16.5,
    density: "comfortable",
    width: "full",
    sidebar: "open",
    sessionTabs: false,
    sessionDetails: true,
    tiling: false,
    peeks: false,
    group: "recent",
    sessionsBy: "folder",
    split: branch(session, reader),
    layout: { topbar: { hidden: { "core:people": true }, order: ["ext:demo:time"] } },
    railPins: ["core:widgets"],
    views: {
        home: "ext:demo:home",
        "screen:core:sheet:find": "ext:demo:find",
        "layer:core:sheet:find/ext:demo:hint": "ext:demo:hint",
    },
};

test("snapshots have only portable fields, public ids and bounded shapes", () => {
    assert.ok(validLayout(example));
    assert.ok(validLayoutName("My Review 2"));
    assert.ok(!validLayoutName("/Users/private"));
    const four = branch(branch(session, session), branch(session, session));

    for (const patch of [
        { motion: "fluid" },
        { theme: "../private" },
        { layout: { topbar: { order: ["/private/data"] } } },
        { views: { "core:composer-editor": "ext:demo:editor" } },
        { views: { "my.point/session/5": "ext:demo:private" } },
        { views: { "view-access": { token: "private" } } },
        { railPins: ["ext:demo:/private"] },
        { split: { ...session, id: 4 } },
        { split: branch(reader, session) },
        { split: branch(four, session) },
        { split: { ...example.split, ratio: 0.19 } },
        { split: { ...example.split, second: { ...reader, path: "/private" } } },
    ]) {
        assert.equal(validLayout({ ...example, ...patch }), false, JSON.stringify(patch));
    }
});

test("a preset offers data for review, not a capability, a rule, or a mutable reference", () => {
    const offer = { phone: { views: { home: "ext:reading-room:resume" } } };
    const accepted = readPreset(offer);

    offer.phone.views.home = "ext:demo:replacement";
    assert.deepEqual(accepted, { phone: { views: { home: "ext:reading-room:resume" } } });

    for (const invalid of [
        {},
        { desktop: {} },
        { wide: { enable: "demo" } },
        { wide: { views: { conversation: "ext:demo:chat" } } },
        { wide: { views: { "behavior:core:sheet:find": "ext:demo:rule" } } },
        { wide: { split: { ...session, draft: "private" } } },
        { phone: { token: "private" } },
    ]) {
        assert.throws(() => readPreset(invalid));
    }
});
