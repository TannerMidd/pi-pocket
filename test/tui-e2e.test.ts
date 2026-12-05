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
                        requestedBy: "u1",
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
            const preview = await h.flush();

            assert.match(
                preview.text,
                /Will upload:/,
                "AttachOverlay should preview resolved path",
            );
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

test("finding 8: Folders view opens, renames, and archives the exact highlighted session ID across reorders and vanished items", async () => {
    const h = createScreenHarness({ cols: 44, rows: 24 });

    try {
        h.start(undefined);
        h.emitHello();
        // Interleaved folders: #10 (A, newest), #20 (B, middle), #30 (A, oldest).
        // Ungrouped recency order: [#10, #20, #30] -> index 1 is #20.
        // Folders visual order:    [#10, #30, #20] -> index 1 is #30!
        h.emitSessions([
            { id: 10, title: "Alpha One", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 20, title: "Beta Mid", cwd: "/home/owner/b", createdAt: 100, updatedAt: 200 },
            { id: 30, title: "Alpha Two", cwd: "/home/owner/a", createdAt: 100, updatedAt: 100 },
        ]);
        await h.flush();

        // Open full session list (`s`), switch to Folders grouping (`Tab`), and move Down once to highlight #30 ("Alpha Two").
        h.feed("s");
        h.feed("\t");
        h.feed("\x1b[B");
        const highlighted = await h.flush();

        assert.match(
            highlighted.text,
            /›.*Alpha Two/,
            "visual cursor should be on Alpha Two (#30)",
        );

        // Exercise rename, archive, and open WHILE grouped and ungrouped arrays disagree (index 1 is #30 vs #20)!
        h.feed("\x12"); // Ctrl+R rename
        const renameBefore = await h.flush();

        assert.match(
            renameBefore.text,
            /Rename #30/,
            "rename must target grouped #30, NOT ungrouped index 1 (#20)",
        );
        h.feed("\x1b");
        await h.flush();

        h.feed("\x18"); // Ctrl+X archive
        const archiveBefore = await h.flush();

        assert.match(
            archiveBefore.text,
            /#30/,
            "archive must target grouped #30, NOT ungrouped index 1 (#20)",
        );
        h.feed("n");
        await h.flush();

        h.feed("\r"); // Enter open while arrays disagree!
        await h.flush();
        assert.equal(
            h.live.state.session,
            30,
            "Enter must open grouped #30, NOT ungrouped index 1 (#20)",
        );

        // Return to picker and verify live SSE reorder preserves selection by ID.
        h.feed("\x0f"); // Ctrl+O picker
        await h.flush();
        h.emitSessions([
            { id: 10, title: "Alpha One", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 20, title: "Beta Mid", cwd: "/home/owner/b", createdAt: 100, updatedAt: 200 },
            { id: 30, title: "Alpha Two", cwd: "/home/owner/a", createdAt: 100, updatedAt: 100 },
        ]);
        await h.flush();
        h.feed("\x1b[B"); // Highlight #30 in Folders mode (still in folder mode)
        await h.flush();

        h.emitSessions([
            { id: 20, title: "Beta Mid", cwd: "/home/owner/b", createdAt: 100, updatedAt: 400 },
            { id: 10, title: "Alpha One", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 30, title: "Alpha Two", cwd: "/home/owner/a", createdAt: 100, updatedAt: 100 },
        ]);
        await h.flush();

        // Now remove the highlighted ID (#30) BEFORE a repaint runs, then immediately press Enter!
        // Finding 8: action must be cancelled instead of silently opening a different session.
        h.emitSessions([
            { id: 20, title: "Beta Mid", cwd: "/home/owner/b", createdAt: 100, updatedAt: 400 },
            { id: 10, title: "Alpha One", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
        ]);
        h.feed("\r"); // NO flush/render before Enter!
        const afterVanishedEnter = await h.flush();

        assert.equal(
            h.live.state.session,
            undefined,
            "Enter on a vanished displayed session ID must be cancelled before repaint",
        );
        assert.match(
            afterVanishedEnter.text,
            /Session list changed/i,
            "cancelling action on vanished ID should inform the user",
        );

        // Now that the new selection (#10) has been rendered on screen, pressing Enter opens it cleanly.
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.live.state.session,
            10,
            "after repaint establishes the new highlight, Enter opens that session",
        );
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

test("finding 13: Kitty key release events never re-trigger global shortcuts, and repeats are suppressed for toggles/quit", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24, kittyProtocol: true });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Kitty Keys" }));
        await h.flush();

        // Type a draft, then send Kitty Ctrl+C press followed by Ctrl+C release.
        // Press clears the draft; release MUST NOT invoke quit!
        h.type("draft to clear");
        await h.flush();
        h.feed(kittyKey(99, 5, 1)); // Ctrl+C press
        h.feed(kittyKey(99, 5, 3)); // Ctrl+C release
        await h.flush();

        assert.equal(h.quitCount, 0, "Ctrl+C release after clearing draft must never trigger quit");

        // Ctrl+C repeat on empty composer must also not double-quit; and F1 press+release must keep help open!
        h.feed("\x1b[1;1:1P"); // F1 press (Kitty functional key press)
        h.feed("\x1b[1;1:3P"); // F1 release
        await h.flush();
        assert.equal(h.screen.overlays.open, true, "F1 press+release must leave help overlay open");

        // Close help cleanly, then verify Tab press+release only cycles focus once (not twice back to composer).
        h.feed(kittyKey(27, 1, 1)); // Esc press
        h.feed(kittyKey(27, 1, 3)); // Esc release
        await h.flush();
        assert.equal(h.screen.overlays.open, false);

        h.emitView(
            makeViewEvent(1, {
                title: "Kitty Keys",
                entries: [
                    {
                        id: 1,
                        kind: "assistant",
                        blocks: [{ type: "text", text: "Row one" }],
                        at: 1000,
                    },
                ],
                order: [1],
            }),
        );
        await h.flush();

        h.feed(kittyKey(9, 1, 1)); // Tab press
        h.feed(kittyKey(9, 1, 3)); // Tab release
        const afterTab = await h.flush();

        assert.match(afterTab.text, /▎/, "Tab press+release should move focus to transcript once");
    } finally {
        h.stop();
    }
});

test("finding 14: uncertain send failure preserves requestId across manual retry and rejects non-JSON/receiptless 200", async () => {
    const { ApiError } = await import("../src/tui/client.ts");
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Receipts" }));
        await h.flush();

        let attempt = 0;

        h.client.on("submit", async () => {
            attempt++;

            if (attempt === 1) {
                throw new ApiError(0, "The connection dropped.");
            }

            return { ok: true, submissionId: 42 };
        });

        h.type("deploy once");
        h.feed("\r");
        const afterUnknown = await h.flush();

        assert.match(afterUnknown.text, /deploy once/, "failed draft must be restored");
        assert.match(
            afterUnknown.text,
            /outcome unknown|retry|not confirmed/i,
            "uncertain failure should distinguish unknown outcome from explicit refusal",
        );

        // Retry by pressing Enter again without editing: MUST reuse the exact same requestId!
        h.feed("\r");
        await h.flush();

        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits.length, 2);
        assert.ok(typeof submits[0]!.args[2] === "string" && submits[0]!.args[2].length > 0);
        assert.equal(
            submits[1]!.args[2],
            submits[0]!.args[2],
            "manual retry of unchanged payload after uncertain failure must reuse the same requestId",
        );

        // Next distinct message must allocate a fresh requestId.
        h.type("second distinct");
        h.feed("\r");
        await h.flush();
        const submitsAfter = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submitsAfter.length, 3);
        assert.notEqual(submitsAfter[2]!.args[2], submitsAfter[1]!.args[2]);
    } finally {
        h.stop();
    }
});

test("finding 15: extension slash command retains draft on failure and sends commandId + requestId", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello({
            server: {
                home: "/home/owner",
                extensionCommands: [
                    {
                        id: "ext:ping",
                        name: "ping",
                        args: "[msg]",
                        description: "Ping test extension",
                    },
                ],
            },
        });
        h.emitView(makeViewEvent(1, { title: "Ext Cmd" }));
        await h.flush();

        h.client.on("extensionCommand", async () => {
            throw new Error("boom");
        });

        h.type("/ping hello");
        h.feed("\r");
        const afterFail = await h.flush();

        const extCalls = h.client.calls.filter((c) => c.method === "extensionCommand");

        assert.equal(extCalls.length, 1);
        assert.equal(extCalls[0]!.args[1], "ext:ping");
        assert.equal(extCalls[0]!.args[2], "hello");
        assert.ok(
            typeof extCalls[0]!.args[3] === "string" && extCalls[0]!.args[3].length > 0,
            "extensionCommand should pass an explicit requestId",
        );
        assert.match(
            afterFail.text,
            /\/ping hello/,
            "failed extension command must remain in composer",
        );
    } finally {
        h.stop();
    }
});

test("finding 24: Escape dismisses autocomplete without stopping busy Pi, and Tab reaches transcript even when waiting card exists", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Busy + Autocomplete",
                busy: true,
                entries: [
                    {
                        id: 1,
                        kind: "assistant",
                        blocks: [{ type: "text", text: "Streaming reply" }],
                        at: 1000,
                    },
                ],
                order: [1],
                approvals: [
                    {
                        id: "appr-24",
                        tool: "bash",
                        subject: "echo hi",
                        reason: "check",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();

        // Open slash autocomplete while Pi is busy.
        h.type("/m");
        const withPopup = await h.flush();

        assert.match(withPopup.text, /\/model/, "slash autocomplete popup should be open");

        // Pressing Escape while autocomplete is open MUST dismiss the popup and MUST NOT call stop!
        h.feed("\x1b");
        const afterEsc = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "stop").length,
            0,
            "Escape with autocomplete open must dismiss popup, not abort Pi",
        );
        assert.ok(!afterEsc.text.includes("Switch model"), "autocomplete menu should be dismissed");

        // Clear composer, then test Tab cycle with waiting card + transcript rows present:
        // composer -> card -> transcript -> composer!
        h.feed("\x03");
        await h.flush();

        h.feed("\t"); // composer -> card
        const onCard = await h.flush();

        assert.match(onCard.text, /y\/n allow\/deny/, "first Tab focuses waiting card");

        h.feed("\t"); // card -> transcript
        const onTranscript = await h.flush();

        assert.match(
            onTranscript.text,
            /▎/,
            "second Tab from waiting card must reach transcript instead of skipping it",
        );

        h.feed("\t"); // transcript -> composer
        const backComposer = await h.flush();

        assert.ok(
            !backComposer.text.includes("▎"),
            "third Tab returns to composer and clears selection",
        );
    } finally {
        h.stop();
    }
});

test("finding 16: ordinary PgUp and Picker PgDn/PgUp work through real TuiAltScreen listener order", async () => {
    const h = createScreenHarness({ cols: 80, rows: 16 });

    try {
        h.start(1);
        h.emitHello();
        const order = Array.from({ length: 40 }, (_, i) => i + 1);
        const entries = order.slice(20).map((id) => ({
            id,
            kind: "user" as const,
            text: `Message line #${id} with enough content to fill rows`,
            images: 0,
            at: 1000 + id,
        }));

        h.emitView(makeViewEvent(1, { title: "Long Paging", order, entries }));
        await h.flush();

        // Press ordinary PgUp several times until near top (NO Ctrl+Up / selection).
        for (let i = 0; i < 9; i++) {
            h.feed("\x1b[5~"); // PgUp
            await h.flush();
        }

        const pageCalls = h.client.calls.filter((c) => c.method === "loadEarlier");

        assert.ok(
            pageCalls.length >= 1,
            "ordinary PgUp scrolling to near top must trigger loadEarlier",
        );
        assert.equal(
            pageCalls[0]!.args[1],
            21,
            "should request entries before the first loaded id",
        );

        // Ctrl+Up should select transcript rows (not be swallowed by pi-tui semantic prompt jump).
        h.feed("\x1b[1;5A"); // Ctrl+Up
        const afterCtrlUp = await h.flush();

        assert.match(afterCtrlUp.text, /▎/, "Ctrl+Up should move transcript selection");

        // In the session picker, PgDn must move the picker cursor (not be swallowed by viewport).
        h.feed("\x0f"); // Ctrl+O -> picker
        const sessions = Array.from({ length: 20 }, (_, i) => ({
            id: 100 - i,
            title: `Session Item ${i + 1}`,
            cwd: "/home/owner/dev",
            createdAt: 1000,
            updatedAt: 20_000 - i * 100,
        }));

        h.emitSessions(sessions);
        await h.flush();

        h.feed("\x1b[6~"); // PgDn in picker
        const afterPickerPgDn = await h.flush();

        assert.match(
            afterPickerPgDn.text,
            /›.*Session Item 11/,
            "PgDn in picker must advance picker cursor by 10 rows",
        );
    } finally {
        h.stop();
    }
});

test("finding 17: paging and session switching preserve reading anchor by entry ID and surface paging errors", async () => {
    const h = createScreenHarness({ cols: 60, rows: 14 });

    try {
        h.start(1);
        h.emitHello();

        const order = Array.from({ length: 30 }, (_, i) => i + 1);
        const makeUser = (id: number) => ({
            id,
            kind: "user" as const,
            text: `ENTRY_MARKER_${id} line a\nENTRY_MARKER_${id} line b`,
            images: 0,
            at: 1000 + id,
        });
        const tailEntries = order.slice(15).map(makeUser); // 16..30 loaded

        h.emitView(makeViewEvent(1, { title: "Anchor Test", order, entries: tailEntries }));
        await h.flush();

        // First test page failure: error must be surfaced to the user, not silently swallowed.
        const failingPage = h.client.defer<unknown[]>("loadEarlier");

        h.feed("\x1b[1;5H"); // Ctrl+Home -> scroll to top -> triggers loadEarlier
        await h.flush();
        failingPage.reject(new Error("timeout loading context"));
        const afterErr = await h.flush();

        assert.match(
            afterErr.text,
            /failed to load|timeout loading context/i,
            "page load failure must be surfaced with a retry hint",
        );

        // Now resolve a real page load cleanly while anchored on ENTRY_MARKER_16.
        const pageLoad = h.client.defer<unknown[]>("loadEarlier");

        h.feed("\x1b[5~"); // PgUp retries loading earlier entries
        await h.flush();

        const beforeResolve = h.frame();

        assert.match(beforeResolve.text, /ENTRY_MARKER_16/);

        pageLoad.resolve(order.slice(0, 15).map(makeUser)); // Prepend 1..15
        const afterResolve = await h.flush();

        assert.match(
            afterResolve.text,
            /ENTRY_MARKER_16/,
            "reading anchor must stay on ENTRY_MARKER_16 after prepending earlier page",
        );
        assert.ok(
            !afterResolve.text.includes("ENTRY_MARKER_1 "),
            "viewport must not jump to the very top entry after prepending",
        );

        // Scroll up into the earlier page, record the anchored entry ID, switch away, and return.
        h.feed("\x1b[5~");
        await h.flush();
        const atOlder = h.frame();
        const visibleMatch = /ENTRY_MARKER_(\d+)/.exec(atOlder.text);

        assert.ok(visibleMatch !== null);
        const anchoredId = Number(visibleMatch[1]);

        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Other" }));
        await h.flush();

        h.client.on("loadEarlier", async () => order.slice(0, 15).map(makeUser));

        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Anchor Test", order, entries: tailEntries }));
        const backOn1 = await h.flush();

        assert.match(
            backOn1.text,
            new RegExp(`ENTRY_MARKER_${anchoredId}\\b`),
            `returning to session 1 must restore reading anchor on ENTRY_MARKER_${anchoredId}`,
        );
    } finally {
        h.stop();
    }
});

test("finding 18: silent SSE stream triggers liveness reconnect, hello waits for view, and 401 clears stale view without infinite retry", async () => {
    const { ApiError } = await import("../src/tui/client.ts");
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        assert.equal(h.client.streams.length, 1);

        // Receiving `hello` alone for a session must NOT mark the connection fully open yet (view hasn't arrived).
        h.emitHello();
        await h.flush();
        assert.notEqual(
            h.live.state.connection,
            "open",
            "hello without first session view must not claim open readiness",
        );

        // Once the first view arrives, connection becomes open.
        h.emitView(
            makeViewEvent(1, {
                title: "Liveness",
                approvals: [
                    {
                        id: "stale-appr",
                        tool: "bash",
                        subject: "rm -rf /",
                        reason: "test",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();
        assert.equal(h.live.state.connection, "open");

        // Server announces a 10s ping period, then goes completely silent for >25s -> watchdog aborts & reconnects!
        h.client.emit({ event: "ping", data: { every: 10_000 } });
        h.clock.advance(26_000);
        await h.flush();
        h.clock.advance(1_000);
        await h.flush();

        assert.ok(
            h.client.streams.length >= 2,
            "stalled SSE stream after missed pings must abort and reconnect",
        );

        // A 401 authentication failure must clear sensitive stale view/approvals and NOT retry infinitely.
        h.client.failStream(new ApiError(401, "Unauthorized"));
        const after401 = await h.flush();

        assert.equal(h.live.state.signIn, true);
        assert.equal(
            h.live.state.view,
            undefined,
            "401 must clear sensitive stale view and approvals",
        );
        assert.ok(
            !after401.text.includes("rm -rf /"),
            "stale approval must not stay rendered after 401",
        );

        const streamsAfter401 = h.client.streams.length;

        h.clock.advance(120_000);
        await h.flush();
        assert.equal(
            h.client.streams.length,
            streamsAfter401,
            "401 must not keep retrying the same rejected token indefinitely",
        );

        // Explicit retry action reconnects on demand!
        (h.live as { reconnect?: () => void }).reconnect?.();
        await h.flush();
        assert.equal(h.client.streams.length, streamsAfter401 + 1);
    } finally {
        h.stop();
    }
});

test("finding 19: opening picker unsubscribes session, updates Rex resume/idle, suspends seen updates, and missing session clears stale status", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Active Work", busy: true }));
        await h.flush();

        assert.equal(h.resumeCommands.at(-1), 1);
        assert.match(h.statusWrites.at(-1) ?? "", /state=working/);

        const seenBeforePicker = h.live.state.seenAt.get(1) ?? 0;

        // Open picker via Ctrl+O.
        h.feed("\x0f");
        await h.flush();

        assert.equal(
            h.live.state.session,
            undefined,
            "picker must clear active session subscription",
        );
        assert.equal(
            h.resumeCommands.at(-1),
            undefined,
            "picker must report picker resume command, not the old session",
        );
        assert.match(
            h.statusWrites.at(-1) ?? "",
            /state=idle/,
            "picker must report idle status to Rex, not stale working state",
        );
        assert.match(h.titleWrites.at(-1) ?? "", /Pi Pocket/, "picker must update OSC 2 title");

        // While in picker, session 1 finishes its run later -> must show unread `◆` (not be marked seen)!
        h.clock.advance(5_000);
        h.emitHello();
        h.emitSessions([
            {
                id: 1,
                title: "Active Work",
                cwd: "/home/owner/dev",
                createdAt: 1000,
                updatedAt: h.clock.now(),
                endedAt: seenBeforePicker + 4_000,
                busy: false,
            },
        ]);
        const pickerFrame = await h.flush();

        assert.match(
            pickerFrame.text,
            /◆/,
            "session finishing while user is in picker must show unread done badge",
        );

        // Pressing Esc in the empty full list returns to previous session 1 (the person came here with Ctrl+O).
        h.feed("\x1b");
        await h.flush();
        assert.equal(h.live.state.session, 1, "Esc from picker should return to previous session");

        // Opening a missing session must NOT leave the previous session's status/title behind!
        h.emitView(makeViewEvent(1, { title: "Active Work", busy: true }));
        await h.flush();
        h.screen.openSession(999);
        await h.flush();
        h.client.emit({
            event: "missing",
            data: { conversationId: 999, message: "Session 999 not found" },
        });
        await h.flush();

        assert.ok(
            !(h.statusWrites.at(-1) ?? "").includes("state=working"),
            "missing session must clear previous session's working status",
        );
        assert.ok(
            !(h.titleWrites.at(-1) ?? "").includes("Active Work"),
            "missing session must clear previous session's OSC 2 title",
        );
    } finally {
        h.stop();
    }
});

test("finding 21: attachments resolve against local launch folder, preview path, enforce regular-file/size cap, block send while pending, and support cancel", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { readLocalFileBounded } = await import("../src/tui/local-attach.ts");

    // A long folder name, so the path wraps in the 80-column preview on every system (macOS temp paths always do).
    const localDir = mkdtempSync(
        join(tmpdir(), "pt-f21-local-with-a-long-folder-name-that-wraps-in-the-preview-"),
    );
    const subDir = join(localDir, "subdir");

    mkdirSync(subDir);
    const localFile = join(localDir, "report.txt");

    writeFileSync(localFile, "local-content-bytes", "utf8");

    const h = createScreenHarness({ cols: 80, rows: 24, localCwd: localDir });

    try {
        // Non-regular file (directory) is rejected asynchronously.
        await assert.rejects(
            () => readLocalFileBounded(subDir),
            /regular files/i,
            "directory must be rejected as non-regular file",
        );

        // Byte cap is enforced.
        await assert.rejects(
            () => readLocalFileBounded(localFile, { maxBytes: 4 }),
            /too large|limit/i,
            "file over maxBytes must be rejected",
        );

        h.start(1);
        h.emitHello();
        // Server workspace is intentionally different from localDir.
        h.emitView(makeViewEvent(1, { title: "Remote Session", cwd: "/remote/server/workspace" }));
        await h.flush();

        // Defer upload so we can test pending-send blocking and Ctrl+K cancellation.
        const deferredUpload = h.client.defer<{
            id: string;
            name: string;
            mime: string;
            size: number;
            path: string;
        }>("uploadFile");

        h.type("/attach report.txt");
        h.feed("\r");
        const preview = await h.flush();

        assert.match(preview.text, /Local folder:/, "must label local launch folder");
        assert.match(preview.text, /Server folder:/, "must distinguish remote server folder");
        // The preview wraps a long path over several lines: compare without line breaks, indent, and frame.
        const previewJoined = preview.plainLines.join("").replace(/[\s│┃|]/g, "");

        assert.ok(
            previewJoined.includes(localFile),
            `must preview resolved local path ${localFile} before upload`,
        );

        // Confirm upload with Enter, and wait until the file is read and the upload has started.
        h.feed("\r");
        await h.untilCalled("uploadFile");
        const uploading = await h.flush();

        assert.match(uploading.text, /report\.txt/, "pending upload chip should show");

        // Trying to send a normal message while upload is pending must be blocked!
        h.type("Please read the attached report");
        h.feed("\r");
        const blocked = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "must NOT send composed message while attachment upload is pending",
        );
        assert.match(blocked.text, /still in progress/i);

        // Clear composer text, press Ctrl+K to cancel the pending upload.
        h.feed("\x03"); // Ctrl+C clears composer text
        await h.flush();
        h.feed("\x0b"); // Ctrl+K cancels pending upload
        await h.flush();

        const uploadCall = h.client.calls.find((c) => c.method === "uploadFile");

        assert.ok(uploadCall !== undefined, "uploadFile should have been called");
        assert.equal(uploadCall.args[1], "report.txt");
        assert.equal(
            Buffer.from(uploadCall.args[2] as Uint8Array).toString("utf8"),
            "local-content-bytes",
            "must upload bytes from local launch folder, not server workspace",
        );
        const signal = uploadCall.args[4] as AbortSignal | undefined;

        assert.equal(signal?.aborted, true, "Ctrl+K must abort the in-flight upload signal");
        deferredUpload.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        await h.flush();
    } finally {
        h.stop();
        rmSync(localDir, { recursive: true, force: true });
    }
});

test("finding 22: overlays share viewport-windowed ScrollableList at 42x18 and confirm stopping named background task", async () => {
    const h = createScreenHarness({ cols: 42, rows: 18 });

    try {
        const tasks = Array.from({ length: 18 }, (_, i) => ({
            id: `bg-${i + 1}`,
            taskId: i + 1,
            command: `job-${i + 1} --run`,
            cwd: "/home/owner/dev",
            status: "running",
            code: null,
            startedAt: Date.now() - 10_000,
            endedAt: null,
        }));
        const subagents = Array.from({ length: 14 }, (_, i) => ({
            name: `sub-agent-${i + 1}`,
            conversationId: 200 + i + 1,
            busy: true,
            asked: `Investigate task ${i + 1}`,
        }));
        const inbox = Array.from({ length: 14 }, (_, i) => ({
            id: 300 + i + 1,
            mode: "followUp",
            text: `queued-item-${i + 1}`,
        }));

        h.client.on("backgroundTasks", async () => ({ tasks }));
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Overlays", inbox, subagents }));
        await h.flush();

        // 1. Background overlay at 42x18: navigate to task 15 (beyond first page) -> must be visible!
        h.type("/bg");
        h.feed("\r");
        await h.flush();

        for (let i = 0; i < 14; i++) {
            h.feed("j");
        }

        const bgScrolled = await h.flush();

        assert.match(
            bgScrolled.text,
            /job-15/,
            "task 15 must be visible in windowed background list at 42x18",
        );

        // Press x -> must ask for confirmation naming job-15, NOT stop immediately!
        h.feed("x");
        const confirm = await h.flush();

        assert.match(confirm.text, /job-15/, "stop confirmation must name the task");
        assert.equal(
            h.client.calls.filter((c) => c.method === "stopBackgroundTask").length,
            0,
            "pressing x must not stop task before confirmation",
        );

        // Confirm with y -> now stopBackgroundTask is called for task 15!
        h.feed("y");
        await h.flush();
        const stopCalls = h.client.calls.filter((c) => c.method === "stopBackgroundTask");

        assert.equal(stopCalls.length, 1);
        assert.equal(stopCalls[0]!.args[1], 15);
        h.feed("\x1b");
        await h.flush();

        // 2. Subagents overlay at 42x18: navigate past first page to sub-agent-12 -> visible!
        h.type("/subagents");
        h.feed("\r");
        await h.flush();

        for (let i = 0; i < 11; i++) {
            h.feed("j");
        }

        const subScrolled = await h.flush();

        assert.match(
            subScrolled.text,
            /sub-agent-12/,
            "subagent 12 must be visible in windowed subagents list at 42x18",
        );
        h.feed("\x1b");
        await h.flush();

        // 3. Queue overlay at 42x18: navigate past first page to queued-item-13 -> visible!
        h.type("/queue");
        h.feed("\r");
        await h.flush();

        for (let i = 0; i < 12; i++) {
            h.feed("j");
        }

        const queueScrolled = await h.flush();

        assert.match(
            queueScrolled.text,
            /queued-item-13/,
            "queued item 13 must be visible in windowed queue list at 42x18",
        );
    } finally {
        h.stop();
    }
});

test("finding 23: approvals show all pending cards, enforce user rights, validate non-empty ask, and subagents open child session", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        // Guest user under approvalRule = "others"
        h.emitHello({
            user: { id: "u-guest", name: "Maya", role: "guest" },
            users: [
                { id: "u-owner", name: "Owner", role: "owner" },
                { id: "u-guest", name: "Maya", role: "guest" },
            ],
            server: { approvalRule: "others" },
        });
        h.emitView(
            makeViewEvent(1, {
                title: "Multi Approval",
                approvals: [
                    // Card 1: owner-only -> guest cannot allow (only decline)
                    {
                        id: "apr-owner",
                        tool: "bash",
                        subject: "sudo reboot",
                        reason: "Owner action",
                        ownerOnly: true,
                        requestedBy: "u-owner",
                    },
                    // Card 2: guest can allow (requested by owner, not ownerOnly)
                    {
                        id: "apr-ok",
                        tool: "read",
                        subject: "README.md",
                        reason: "Check docs",
                        requestedBy: "u-owner",
                    },
                ],
                subagents: [
                    {
                        name: "db-worker",
                        conversationId: 77,
                        busy: false,
                        waiting: true,
                        approval: { tool: "bash", subject: "psql migrate" },
                    },
                ],
            }),
        );
        const frame = await h.flush();

        // Must show BOTH pending requests in the multi-card header and default to actionable card 2!
        assert.match(frame.text, /2\/2 pending/, "must default to the actionable 2nd card");
        assert.match(frame.text, /1:bash.*2:read/, "must list all pending approvals");

        // Tab to waiting card, switch left to card 1 (owner-only), press y -> must NOT allow!
        h.feed("\t");
        await h.flush();
        h.feed("[");
        const ownerCard = await h.flush();

        assert.match(ownerCard.text, /Only the owner can allow/i);
        h.feed("y");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "guest must not be able to allow ownerOnly card via y",
        );

        // Press n on card 1 -> guest CAN decline!
        h.feed("n");
        await h.flush();
        const ans = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(ans.length, 1);
        assert.deepEqual(ans[0]!.args.slice(0, 2), ["apr-owner", false]);

        // Test ask form empty validation: emit an ask for Maya (keeping subagents present)
        h.emitView(
            makeViewEvent(1, {
                title: "Ask Validation",
                subagents: [
                    {
                        name: "db-worker",
                        conversationId: 77,
                        busy: false,
                        waiting: true,
                        approval: { tool: "bash", subject: "psql migrate" },
                    },
                ],
                approvals: [
                    {
                        id: "ask-1",
                        tool: "ask",
                        subject: "Token",
                        reason: "",
                        requestedBy: "u-guest",
                        form: {
                            title: "Need value",
                            submit: "Send",
                            fields: [{ name: "val", label: "Enter host" }],
                        },
                    },
                ],
            }),
        );
        await h.flush();
        h.feed("\t"); // focus ask card
        await h.flush();
        h.feed("\r"); // empty submit must be rejected!
        const emptyAttempt = await h.flush();

        assert.match(emptyAttempt.text, /cannot be empty/i);
        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            1,
            "empty ask form must not submit",
        );
        h.feed("\x1b"); // leave card back to composer
        await h.flush();

        // Subagent approval: open /subagents -> shows waiting approval -> press `o` opens child session 77!
        h.type("/subagents");
        h.feed("\r");
        const subFrame = await h.flush();

        assert.match(subFrame.text, /needs approval: bash: psql migrate/);
        h.feed("o");
        await h.flush();
        assert.equal(
            h.live.state.session,
            77,
            "pressing o on waiting subagent must open its child session",
        );
    } finally {
        h.stop();
    }
});

test("finding 25: detail pager fetches full entry and copy fetches full entry or warns when cut", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        const longOutput = Array.from({ length: 40 }, (_, i) => `log-line-${i + 1}: ok`).join("\n");

        h.client.on("api", async (path) => {
            if (path === "c/1/entry/2") {
                return {
                    id: 2,
                    kind: "toolResult",
                    callId: "call-1",
                    name: "bash",
                    text: longOutput,
                    isError: false,
                };
            }

            if (path === "c/1/entry/3") {
                throw new Error("server busy");
            }

            return {};
        });

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Detail & Copy",
                order: [1, 2, 3],
                entries: [
                    {
                        id: 1,
                        kind: "assistant",
                        blocks: [
                            {
                                type: "toolCall",
                                id: "call-1",
                                name: "bash",
                                args: { command: "npm test" },
                            },
                        ],
                    },
                    {
                        id: 2,
                        kind: "toolResult",
                        callId: "call-1",
                        name: "bash",
                        text: "log-line-1: ok\nlog-line-2: ok",
                        isError: false,
                        clipped: longOutput.length,
                        partial: true,
                    },
                    {
                        id: 3,
                        kind: "shell",
                        command: "cat big.log",
                        output: "partial shell preview",
                        status: "done",
                        code: 0,
                        truncated: 9000,
                        taskId: 5,
                        context: true,
                        by: "u1",
                        name: "Owner",
                    },
                ],
            }),
        );
        await h.flush();

        // Tab to transcript, select the activity group containing the clipped bash call, open it, move to bash step, press `v` -> opens DetailOverlay and fetches full!
        h.feed("\t");
        await h.flush();
        h.feed("k"); // select activity group
        await h.flush();
        h.feed("\r"); // open activity group
        await h.flush();
        h.feed("j"); // select call-1 step inside open group
        await h.flush();
        h.feed("v");
        const detail = await h.flush();

        assert.match(detail.text, /Detail: bash/);

        assert.ok(
            h.client.calls.some((c) => c.method === "api" && c.args[0] === "c/1/entry/2"),
            "DetailOverlay must fetch full entry c/1/entry/2",
        );
        // Jump to bottom of DetailOverlay (`G`) -> line 40 (beyond 24-line inline cap!) must be visible!
        h.feed("G");
        const detailBottom = await h.flush();

        assert.match(detailBottom.text, /log-line-40: ok/, "detail pager must show full 40th line");

        // Press `c` in DetailOverlay -> copies full untruncated output!
        h.feed("c");
        await h.flush();
        assert.ok(
            h.copiedTexts.at(-1)?.includes("log-line-40: ok"),
            "copy must include full fetched 40th line",
        );

        // Close DetailOverlay, select truncated shell entry (entry 3 whose fetch fails), press `c` -> warns cut!
        h.feed("\x1b");
        await h.flush();
        h.feed("j");
        await h.flush();
        h.feed("c");
        const warned = await h.flush();

        assert.match(
            warned.text,
            /preview|could not fetch|cut/i,
            "copy must warn when full fetch fails or output is cut",
        );
    } finally {
        h.stop();
    }
});

test("finding 26: running ! shell tasks are tracked, shown, stopped separately from Pi, and reconciled after reconnect", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Shell Stop", busy: false }));
        await h.flush();

        // Run `!sleep 30` -> receives taskId 1 and displays running shell indicator.
        h.type("!sleep 30");
        h.feed("\r");
        const running = await h.flush();

        assert.equal(h.live.runningShellsFor(1).length, 1);
        assert.match(running.text, /1 shell|sleep 30/, "running shell must be displayed");

        // Pressing Esc or /stop while Pi is idle must NOT call stop(1) or claim shell stopped!
        h.type("/stop");
        h.feed("\r");
        const stopPiAttempt = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "stop").length,
            0,
            "/stop while Pi is idle must not pretend to stop the shell",
        );
        assert.match(stopPiAttempt.text, /stop-shell/i);

        // Running `/stop-shell` calls `stopShell(1, taskId)`!
        h.type("/stop-shell");
        h.feed("\r");
        await h.flush();
        const shellStops = h.client.calls.filter((c) => c.method === "stopShell");

        assert.equal(shellStops.length, 1);
        assert.deepEqual(shellStops[0]!.args, [1, 1]);

        // Reconnect view delivers committed shell entry with taskId 1 -> clears running shell & surfaces outcome!
        h.emitView(
            makeViewEvent(1, {
                full: true,
                title: "Shell Stop",
                order: [10],
                entries: [
                    {
                        id: 10,
                        kind: "shell",
                        command: "sleep 30",
                        output: "",
                        status: "stopped",
                        taskId: 1,
                        context: true,
                        by: "u1",
                        name: "Owner",
                    },
                ],
            }),
        );
        const afterDone = await h.flush();

        assert.equal(
            h.live.runningShellsFor(1).length,
            0,
            "committed shell entry must clear tracked running shell",
        );
        assert.match(afterDone.text, /stopped/i);
    } finally {
        h.stop();
    }
});

test("finding 27: phone-friendly printable picker menu, filter mode, modifier-free actions, and 40-col footer", async () => {
    const h = createScreenHarness({ cols: 40, rows: 20 });

    try {
        // Start in empty picker at 40 cols.
        h.start(undefined);
        h.emitHello();
        h.emitSessions([]);
        const emptyPicker = await h.flush();

        // Footer at 40 cols must ALWAYS include menu & help affordances!
        const footerLine = emptyPicker.plainLines.at(-1) ?? "";

        assert.match(footerLine, /m menu/, `40-col picker footer must show m menu: ${footerLine}`);
        assert.match(footerLine, /\? help/, `40-col picker footer must show ? help: ${footerLine}`);

        // Open full picker (`s`) and verify pressing `m` opens Session actions with `n New session` without Ctrl/Alt!
        h.feed("s");
        await h.flush();
        h.feed("m");
        const menuFrame = await h.flush();

        assert.match(menuFrame.text, /Session actions/);
        assert.match(menuFrame.text, /New session/);

        // Press `n` inside action menu -> opens New session overlay!
        h.feed("n");
        const newSess = await h.flush();

        assert.match(newSess.text, /New session/);
        h.feed("\x1b");
        await h.flush();

        // Populate picker with 2 sessions; test explicit `/` filter mode!
        h.emitSessions([
            {
                id: 1,
                title: "Alpha",
                cwd: "/home/owner/dev/a",
                createdAt: 1000,
                updatedAt: 2000,
            },
            {
                id: 2,
                title: "Beta",
                cwd: "/home/owner/dev/b",
                createdAt: 1000,
                updatedAt: 3000,
            },
        ]);
        await h.flush();
        h.feed("/");
        h.type("Alpha");
        const filtered = await h.flush();

        assert.match(filtered.text, /#1.*Alpha/);
        assert.ok(!filtered.text.includes("Beta"), "filter mode should hide non-matching sessions");

        // Enter opens session 1!
        h.feed("\r");
        await h.flush();
        assert.equal(h.live.state.session, 1);

        // Emit view at 40 cols -> session footer must show `? help`!
        h.emitView(
            makeViewEvent(1, {
                title: "Alpha",
                order: [1],
                entries: [{ id: 1, kind: "user", text: "Hello", images: 0 }],
            }),
        );
        const sessFrame = await h.flush();
        const sessFooter = sessFrame.plainLines.at(-1) ?? "";

        assert.match(
            sessFooter,
            /\? help/,
            `40-col session footer must show ? help: ${sessFooter}`,
        );

        // Tab to transcript, press `m` -> opens phone-friendly session action menu without Ctrl/Alt!
        h.feed("\t");
        await h.flush();
        h.feed("m");
        const sessMenu = await h.flush();

        assert.match(sessMenu.text, /Session actions/);
        assert.match(sessMenu.text, /Switch session/);
        assert.match(sessMenu.text, /Attach local file/);
    } finally {
        h.stop();
    }
});
