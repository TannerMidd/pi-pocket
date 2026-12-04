/**
 * End-to-end Screen tests for pocket-tui (finding 28 harness + regression tests named by finding number).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createScreenHarness, kittyKey, makeViewEvent } from "./tui-e2e-harness.ts";
import { renderGalleryHtml } from "./tui-shots.ts";

test("finding 28: end-to-end harness drives Screen through real terminal listener stack, clock, and delayed transport", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "E2E Check",
                entries: [
                    {
                        id: 1,
                        kind: "assistant",
                        blocks: [{ type: "text", text: "Hello from server" }],
                        at: 1000,
                    },
                ],
                order: [1],
            }),
        );

        const initial = await h.flush();

        assert.equal(initial.plainLines.length, 24);
        assert.match(initial.text, /E2E Check/);
        assert.match(initial.text, /Hello from server/);
        assert.ok(h.terminal.output.length > 0, "raw terminal bytes should be captured");

        // Verify delayed transport and resize work deterministically.
        const pendingSubmit = h.client.defer("submit");

        h.type("ship it");
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            1,
            "submit should fire through the real Editor -> Composer -> ScreenActions path",
        );

        h.terminal.resize(44, 30);
        const narrow = await h.flush();

        assert.equal(narrow.plainLines.length, 30);

        // Verify Kitty sequence helper produces valid press and release CSI-u bytes.
        assert.equal(kittyKey(99, 5, 1), "\x1b[99;5:1u");
        assert.equal(kittyKey(99, 5, 3), "\x1b[99;5:3u");

        pendingSubmit.resolve({ ok: true, submissionId: 1 });
        await h.flush();
    } finally {
        h.stop();
    }
});

test("gallery HTML panels size to full row line-height and never clip bottom rows", () => {
    const rows = 30;
    const cols = 44;
    const lines = Array.from({ length: rows }, (_, i) =>
        i === rows - 1 ? "FOOTER_ROW_VISIBLE" : `row-${i + 1}`,
    );
    const bySize = new Map([
        [
            "44x30",
            {
                scenario: "picker-recent",
                size: "44x30",
                cols,
                rows,
                ansi: lines.join("\n"),
                plain: lines.join("\n"),
            },
        ],
    ]);
    const html = renderGalleryHtml(new Map([["picker-recent", bySize]]), "2026-12-03");

    // Must not use height:30em with line-height:1.25 and overflow:hidden (which clipped the bottom 20%).
    assert.doesNotMatch(html, /style="width:44ch;height:30em"/);
    assert.doesNotMatch(html, /pre\.term\s*\{[^}]*overflow:\s*hidden/);
    assert.match(html, /min-height:calc\(30 \* var\(--term-lh\)\)/);
    assert.match(html, /FOOTER_ROW_VISIBLE/);
});
