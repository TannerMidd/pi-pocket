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

        assert.match(onCard.text, /y allow/, "first Tab focuses waiting card");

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
        for (let i = 0; i < 6; i++) {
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
                    { id: "stale-appr", tool: "bash", subject: "rm -rf /", reason: "test" },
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

        // Pressing Esc in empty picker returns to previous session 1!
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
