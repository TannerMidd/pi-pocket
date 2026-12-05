/**
 * Mouse capture in pocket-tui: on by default, and with it off the terminal's wheel must not reach the message box
 * as Up and Down keys.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mouseSetting } from "../src/tui/main.ts";
import { createScreenHarness } from "./tui-e2e-harness.ts";

const ALTERNATE_SCROLL_OFF = "\x1b[?1007l";
const ALTERNATE_SCROLL_ON = "\x1b[?1007h";

test("the mouse is on unless a flag or the environment turns it off, and a flag wins", () => {
    assert.deepEqual(mouseSetting({}, undefined), { mouse: true, mouseOverride: undefined });
    assert.deepEqual(mouseSetting({}, "1"), { mouse: true, mouseOverride: undefined });
    assert.deepEqual(mouseSetting({}, "0"), { mouse: false, mouseOverride: undefined });
    assert.deepEqual(mouseSetting({}, "false"), { mouse: false, mouseOverride: undefined });
    assert.deepEqual(mouseSetting({ "no-mouse": true }, "1"), {
        mouse: false,
        mouseOverride: false,
    });
    assert.deepEqual(mouseSetting({ mouse: true }, "0"), { mouse: true, mouseOverride: true });
});

test("with the mouse off, the wheel-as-arrow-keys mode is off while pocket-tui runs and back on after", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24, mouse: false });

    h.start(undefined);
    await h.flush();
    assert.ok(h.terminal.output.includes(ALTERNATE_SCROLL_OFF), "start turns alternate scroll off");
    assert.ok(
        !h.terminal.output.includes(ALTERNATE_SCROLL_ON),
        "nothing turns it on while running",
    );
    h.terminal.clearOutput();
    h.stop();
    assert.ok(
        h.terminal.output.includes(ALTERNATE_SCROLL_ON),
        "stop gives the shell its wheel back",
    );
});

test("with the mouse on, pocket-tui leaves the wheel-as-arrow-keys mode alone", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24, mouse: true });

    h.start(undefined);
    await h.flush();
    h.stop();
    assert.ok(
        !h.terminal.output.includes("?1007"),
        "no alternate scroll change with mouse capture",
    );
});
