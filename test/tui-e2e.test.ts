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

test("finding 4: arriving approval never steals focus or treats next y as consent, and blocks double submit", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Deploy" }));
        await h.flush();

        // An approval arrives while composer is empty.
        h.emitView(
            makeViewEvent(1, {
                title: "Deploy",
                approvals: [
                    {
                        id: "appr-1",
                        tool: "bash",
                        subject: "rm -rf dist",
                        reason: "clean build",
                    },
                ],
            }),
        );
        await h.flush();

        // Typing 'y' immediately must go into the composer, NOT approve the tool!
        h.feed("y");
        const afterY = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "ordinary 'y' after arriving approval must not submit consent",
        );
        assert.match(afterY.text, /y/, "keystroke should remain in composer");

        // Clear composer, explicitly Tab into the approval card, and press y twice while pending.
        h.feed("\x03"); // Ctrl+C clears composer
        await h.flush();
        h.feed("\t"); // Explicit Tab into waiting card
        await h.flush();

        const pendingAnswer = h.client.defer("answer");

        h.feed("y");
        h.feed("y"); // Second press while pending must be ignored (no double submit).
        await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            1,
            "explicit Tab + y submits once and suppresses double submit while pending",
        );

        pendingAnswer.resolve({ ok: true });
        await h.flush();
    } finally {
        h.stop();
    }
});

test("finding 5: drafts, history, chips, and late failed responses stay isolated per session", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Private Session" }));
        await h.flush();

        // Type a draft in session 1 and start a slow send that will fail later.
        const slowFail = h.client.defer("submit");

        h.type("private secret draft");
        h.feed("\r");
        await h.flush();

        // Also type a second draft in session 1, then switch to session 2.
        h.type("still private");
        await h.flush();

        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Shared Session" }));
        const onSession2 = await h.flush();

        assert.ok(
            !onSession2.text.includes("still private"),
            "draft from session 1 must never appear in session 2",
        );

        // Type newer text in session 2, then let session 1's send fail!
        h.type("shared hello");
        await h.flush();
        slowFail.reject(new Error("network drop"));
        const afterLateFail = await h.flush();

        assert.ok(
            !afterLateFail.text.includes("private secret draft"),
            "late failed send from session 1 must not write into session 2",
        );
        assert.match(afterLateFail.text, /shared hello/, "session 2 typing must stay intact");

        // Switch back to session 1: both its unsent draft AND recovered failed text should be there.
        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Private Session" }));
        const backOn1 = await h.flush();

        assert.match(backOn1.text, /still private/);
        assert.match(backOn1.text, /private secret draft/);

        // Up-arrow history on session 2 must NOT recall session 1's history.
        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Shared Session" }));
        await h.flush();
        h.feed("\x03"); // clear session 2 composer
        await h.flush();
        h.feed("\x1b[A"); // Up arrow
        const hist2 = await h.flush();

        assert.ok(
            !hist2.text.includes("private secret draft"),
            "session 1 history must never leak into session 2",
        );
    } finally {
        h.stop();
    }
});

test("finding 6: !! and / commands still run with attachments present, retain chips, and label !! accurately", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Shell + Attach" }));
        await h.flush();

        // Upload a dummy attachment via /attach or composer API (use /attach against a temp file).
        const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const dir = mkdtempSync(join(tmpdir(), "pt-f6-"));
        const dummyFile = join(dir, "notes.txt");

        try {
            writeFileSync(dummyFile, "dummy attachment bytes", "utf8");
            h.type(`/attach ${dummyFile}`);
            h.feed("\r");
            const withChip = await h.flush();

            assert.match(withChip.text, /notes\.txt/, "attachment chip should be visible");

            // Now run !!pwd with the chip attached: must call runShell(context:false), NOT submit to Pi!
            h.type("!!echo ok");
            h.feed("\r");
            const afterShell = await h.flush();

            assert.equal(
                h.client.calls.filter((c) => c.method === "submit").length,
                0,
                "!! with an attachment must NEVER submit to Pi",
            );
            const shellCalls = h.client.calls.filter((c) => c.method === "runShell");

            assert.equal(shellCalls.length, 1, "!! must dispatch to runShell");
            assert.equal(shellCalls[0]!.args[1], "echo ok");
            assert.equal(shellCalls[0]!.args[2], false, "!! must pass context=false");
            assert.match(
                afterShell.text,
                /visible to people, not sent to Pi/i,
                "!! flash label must accurately describe visibility",
            );
            assert.match(afterShell.text, /notes\.txt/, "attachment chip must be retained");

            // Slash command with chip attached must also execute as a slash command, not submit to Pi.
            h.type("/session");
            h.feed("\r");
            await h.flush();
            assert.equal(
                h.client.calls.filter((c) => c.method === "submit").length,
                0,
                "/session with an attachment must not submit to Pi",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    } finally {
        h.stop();
    }
});

test("finding 7: second Enter while a send is pending never deletes or drops the second draft", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Double Enter" }));
        await h.flush();

        const firstSend = h.client.defer("submit");

        h.type("first message");
        h.feed("\r");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 1);

        // Type a second message and press Enter while first POST is still in flight.
        h.type("second draft must survive");
        h.feed("\r");
        const whilePending = await h.flush();

        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 1);
        assert.match(
            whilePending.text,
            /second draft must survive/,
            "second draft must remain visible and editable after Enter while first send is pending",
        );

        // Resolve first send -> second draft stays intact and can now be sent!
        firstSend.resolve({ ok: true, submissionId: 1 });
        await h.flush();
        h.feed("\r");
        await h.flush();

        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(
            submits.length,
            2,
            "second draft should submit cleanly once first send finishes",
        );
        assert.equal(submits[1]!.args[1], "second draft must survive");
    } finally {
        h.stop();
    }
});

test("finding 8: Folders view opens, renames, and archives the exact highlighted session ID across reorders", async () => {
    const h = createScreenHarness({ cols: 44, rows: 24 });

    try {
        h.start(undefined);
        h.emitHello();
        // Interleaved folders: #10 (A, newest), #20 (B, middle), #30 (A, oldest).
        // In Folders mode, visual order is: Folder A [#10, #30], Folder B [#20].
        // Index 1 in Folders mode is #30 (NOT #20!).
        h.emitSessions([
            { id: 10, title: "Alpha One", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 20, title: "Beta Mid", cwd: "/home/owner/b", createdAt: 100, updatedAt: 200 },
            { id: 30, title: "Alpha Two", cwd: "/home/owner/a", createdAt: 100, updatedAt: 100 },
        ]);
        await h.flush();

        // Switch to Folders grouping (Tab) and move Down once to highlight #30 ("Alpha Two").
        h.feed("\t");
        h.feed("\x1b[B");
        const highlighted = await h.flush();

        assert.match(
            highlighted.text,
            /›.*Alpha Two/,
            "visual cursor should be on Alpha Two (#30)",
        );

        // Test live SSE reorder: bump #20 to newest; selection must stay on #30 by ID!
        h.emitSessions([
            { id: 20, title: "Beta Mid", cwd: "/home/owner/b", createdAt: 100, updatedAt: 400 },
            { id: 10, title: "Alpha One", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 30, title: "Alpha Two", cwd: "/home/owner/a", createdAt: 100, updatedAt: 100 },
        ]);
        await h.flush();

        // Press Ctrl+R to rename -> must target #30!
        h.feed("\x12");
        const renameBox = await h.flush();

        assert.match(
            renameBox.text,
            /Rename #30/,
            "rename dialog must target highlighted session #30",
        );
        h.feed("\x1b"); // Cancel rename
        await h.flush();

        // Press Ctrl+X to archive -> must target #30!
        h.feed("\x18");
        const archiveBox = await h.flush();

        assert.match(archiveBox.text, /#30/, "archive confirm must target highlighted session #30");
        h.feed("n"); // Cancel archive
        await h.flush();

        // Press Enter -> must open #30!
        h.feed("\r");
        await h.flush();
        assert.equal(h.live.state.session, 30, "Enter in Folders mode must open session #30");
    } finally {
        h.stop();
    }
});

test("finding 10: quit exits alternate screen without printing unsent composer or queue text to primary scrollback", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Sensitive Session",
                inbox: [{ id: 1, mode: "steer", text: "QUEUED_MARKER_F10" }],
            }),
        );
        await h.flush();

        h.type("UNSENT_COMPOSER_MARKER_F10");
        await h.flush();

        const beforeStopLen = h.terminal.output.length;

        h.stop();
        const stopSuffix = h.terminal.output.slice(beforeStopLen);

        assert.ok(stopSuffix.includes("\x1b[?1049l"), "stop should exit alternate screen");
        assert.ok(
            !stopSuffix.includes("UNSENT_COMPOSER_MARKER_F10"),
            "stop must not print unsent composer text to primary screen",
        );
        assert.ok(
            !stopSuffix.includes("QUEUED_MARKER_F10"),
            "stop must not print queued message text to primary screen",
        );
    } finally {
        h.stop();
    }
});
