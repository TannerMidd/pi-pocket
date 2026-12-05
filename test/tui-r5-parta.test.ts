import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

function extractOsc52Payloads(output: string): string[] {
    const out: string[] = [];
    const re = /\x1b\]52;c;([A-Za-z0-9+/=]*)(?:\x1b\\|\x07)/g;

    for (let match = re.exec(output); match !== null; match = re.exec(output)) {
        out.push(Buffer.from(match[1] ?? "", "base64").toString("utf8"));
    }

    return out;
}

function findRowContaining(lines: readonly string[], needle: string): { row: number; col: number } {
    for (let r = 0; r < lines.length; r++) {
        const idx = lines[r]!.indexOf(needle);

        if (idx >= 0) {
            return { row: r, col: idx };
        }
    }

    throw new Error(`Could not find "${needle}" in rendered frame:\n${lines.join("\n")}`);
}

/** Emit SGR left-button press, drag, and release across `[colStart..colEnd]` on 0-based `row`. */
function dragSelectLine(
    feed: (seq: string) => void,
    row: number,
    colStart: number,
    colEnd: number,
): void {
    const y = row + 1;
    const x1 = colStart + 1;
    const x2 = colEnd + 1;

    feed(`\x1b[<0;${x1};${y}M`);
    feed(`\x1b[<32;${x2};${y}M`);
    feed(`\x1b[<0;${x2};${y}m`);
}

test("finding 47 (P0): mouse selection obeys clipboard opt-out, destination policy, and 100 KiB size limit", async () => {
    // 1) policy = "off": mouse drag-release AND direct TuiAltScreen selection copy must emit zero OSC 52 and zero native writes.
    const nativeCallsOff: string[] = [];
    const offH = createScreenHarness({
        cols: 80,
        rows: 24,
        mouse: true,
        clipboardPolicy: "off",
        nativeClipboard: {
            async setText(text: string) {
                nativeCallsOff.push(text);
            },
        },
    });

    try {
        offH.start(1);
        offH.emitHello();
        offH.emitView(
            makeViewEvent(1, {
                entries: [{ id: 1, kind: "user", text: "SECRET_MOUSE_SELECTION", images: 0 }],
                order: [1],
            }),
        );
        const frame = await offH.flush();
        const pos = findRowContaining(frame.plainLines, "SECRET_MOUSE_SELECTION");

        offH.terminal.output = "";
        dragSelectLine(
            (seq) => offH.feed(seq),
            pos.row,
            pos.col,
            pos.col + "SECRET_MOUSE_SELECTION".length - 1,
        );
        const afterOffDrag = await offH.flush();

        assert.deepEqual(
            extractOsc52Payloads(offH.terminal.output),
            [],
            "mouse release must NOT emit OSC 52 when clipboardPolicy is off",
        );
        assert.deepEqual(
            nativeCallsOff,
            [],
            "mouse release must NOT call native clipboard when off",
        );
        assert.doesNotMatch(
            afterOffDrag.text,
            /Clipboard copy is disabled/i,
            "copyOnSelect must be disabled when policy is off (no automatic copy attempt on release)",
        );

        // Direct call to TuiAltScreen's selection-copy helper must also refuse.
        const directOk = await (
            offH.screen.tui as unknown as { copyTextToClipboard(text: string): Promise<boolean> }
        ).copyTextToClipboard("DIRECT_SECRET");

        assert.equal(directOk, false, "copyTextToClipboard must return false when policy is off");
        assert.deepEqual(extractOsc52Payloads(offH.terminal.output), []);
        assert.deepEqual(nativeCallsOff, []);
    } finally {
        offH.stop();
    }

    // 2) policy = "terminal": mouse release writes OSC 52 only, never native, and enforces 100 KiB cap.
    const nativeCallsTerm: string[] = [];
    const termH = createScreenHarness({
        cols: 80,
        rows: 24,
        mouse: true,
        clipboardPolicy: "terminal",
        nativeClipboard: {
            async setText(text: string) {
                nativeCallsTerm.push(text);
            },
        },
    });

    try {
        termH.start(1);
        termH.emitHello();
        termH.emitView(
            makeViewEvent(1, {
                entries: [{ id: 1, kind: "user", text: "TERMINAL_ONLY_TEXT", images: 0 }],
                order: [1],
            }),
        );
        const frame = await termH.flush();
        const pos = findRowContaining(frame.plainLines, "TERMINAL_ONLY_TEXT");

        termH.terminal.output = "";
        dragSelectLine(
            (seq) => termH.feed(seq),
            pos.row,
            pos.col,
            pos.col + "TERMINAL_ONLY_TEXT".length - 1,
        );
        const after = await termH.flush();
        const osc = extractOsc52Payloads(termH.terminal.output);

        assert.equal(osc.length, 1, "terminal policy should emit one OSC 52 on mouse release");
        assert.equal(osc[0], "TERMINAL_ONLY_TEXT");
        assert.deepEqual(nativeCallsTerm, [], "terminal policy must never touch native clipboard");
        assert.match(after.text, /Copy requested/i);

        // Size limit check via TuiAltScreen selection path: 150 KiB payload capped at 100 KiB.
        termH.terminal.output = "";
        await (
            termH.screen.tui as unknown as { copyTextToClipboard(text: string): Promise<boolean> }
        ).copyTextToClipboard("Z".repeat(150 * 1024));
        const cappedOsc = extractOsc52Payloads(termH.terminal.output);

        assert.equal(cappedOsc.length, 1);
        assert.equal(Buffer.byteLength(cappedOsc[0]!, "utf8"), 100 * 1024);
    } finally {
        termH.stop();
    }

    // 3) policy = "native": mouse release writes native only, zero OSC 52.
    const nativeCallsOnly: string[] = [];
    const natH = createScreenHarness({
        cols: 80,
        rows: 24,
        mouse: true,
        clipboardPolicy: "native",
        nativeClipboard: {
            async setText(text: string) {
                nativeCallsOnly.push(text);
            },
        },
    });

    try {
        natH.start(1);
        natH.emitHello();
        natH.emitView(
            makeViewEvent(1, {
                entries: [{ id: 1, kind: "user", text: "NATIVE_ONLY_TEXT", images: 0 }],
                order: [1],
            }),
        );
        const frame = await natH.flush();
        const pos = findRowContaining(frame.plainLines, "NATIVE_ONLY_TEXT");

        natH.terminal.output = "";
        dragSelectLine(
            (seq) => natH.feed(seq),
            pos.row,
            pos.col,
            pos.col + "NATIVE_ONLY_TEXT".length - 1,
        );
        await natH.flush();

        assert.deepEqual(extractOsc52Payloads(natH.terminal.output), []);
        assert.deepEqual(nativeCallsOnly, ["NATIVE_ONLY_TEXT"]);
    } finally {
        natH.stop();
    }
});

test("finding 48: Enter during attachment upload preserves exact draft/cursor and allows single send after upload completes or cancels", async () => {
    const localDir = mkdtempSync(join(tmpdir(), "pt-f48-local-"));
    const localFile = join(localDir, "notes.txt");

    writeFileSync(localFile, "attachment-body", "utf8");
    const h = createScreenHarness({ cols: 80, rows: 24, localCwd: localDir });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Upload Test" }));
        await h.flush();

        // Scenario 1: upload completes after blocked Enter.
        const deferred1 = h.client.defer<{
            id: string;
            name: string;
            mime: string;
            size: number;
            path: string;
        }>("uploadFile");

        h.type("/attach notes.txt");
        h.feed("\r");
        await h.flush();
        h.feed("\r");
        await h.untilCalled("uploadFile");

        h.type("Keep this exact draft");

        // Move cursor left 5 chars ("draft") and press Enter while upload is pending.
        for (let i = 0; i < 5; i++) {
            h.feed("\x1b[D");
        }

        h.feed("\r");
        const blocked = await h.flush();

        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 0);
        assert.match(blocked.text, /Keep this exact draft/, "draft must stay visible in editor");
        assert.match(blocked.text, /still in progress/i);

        // Verify cursor position was also preserved by inserting "!" right before "draft".
        h.type("!");
        const afterEdit = await h.flush();

        assert.match(
            afterEdit.text,
            /Keep this exact !draft/,
            "cursor position must survive blocked Enter",
        );

        // Resolve upload and press Enter: must send once with attachment.
        deferred1.resolve({
            id: "att-1",
            name: "notes.txt",
            mime: "text/plain",
            size: 15,
            path: "/uploads/notes.txt",
        });
        await h.flush();
        h.feed("\r");
        await h.flush();

        const submits1 = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits1.length, 1);
        assert.equal(submits1[0]!.args[1], "Keep this exact !draft");
        const opts1 = submits1[0]!.args[3] as { attachments?: { id: string }[] } | undefined;

        assert.equal(opts1?.attachments?.[0]?.id, "att-1");

        // Scenario 2: Enter during pending upload + Ctrl+C must NOT quit, and Ctrl+K cancel lets draft send once.
        const deferred2 = h.client.defer<{
            id: string;
            name: string;
            mime: string;
            size: number;
            path: string;
        }>("uploadFile");

        h.type("/attach notes.txt");
        h.feed("\r");
        await h.flush();
        h.feed("\r");
        await h.flush();

        h.type("Draft survives cancel");
        h.feed("\r");
        await h.flush();

        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 1);
        assert.equal(h.quitCount, 0);

        // Wait until async local file read reaches uploadFile so deferred2 is attached.
        await h.untilCalled("uploadFile", 2);

        // Cancel pending upload via Ctrl+K, then reject the aborted upload and send draft once.
        h.feed("\x0b");
        await h.flush();
        deferred2.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        await h.flush();

        h.feed("\r");
        await h.flush();

        const submits2 = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits2.length, 2);
        assert.equal(submits2[1]!.args[1], "Draft survives cancel");
        assert.equal(h.quitCount, 0);
    } finally {
        h.stop();
        rmSync(localDir, { recursive: true, force: true });
    }
});

test("finding 49: dynamic lists refuse destructive/target actions when highlighted item vanished before repaint", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                busy: true,
                inbox: [
                    { id: 1, text: "First queued message", mode: "steer" },
                    { id: 2, text: "Second queued message", mode: "followUp" },
                ],
                subagents: [
                    {
                        conversationId: 10,
                        name: "Alpha",
                        busy: true,
                    },
                    {
                        conversationId: 20,
                        name: "Beta",
                        busy: false,
                    },
                ],
            }),
        );
        await h.flush();

        // 1) QueueOverlay: render with item 1 highlighted, remove item 1 without repaint, press x.
        h.feed("\x11"); // Ctrl+Q opens queue
        const qFrame1 = await h.flush();

        assert.match(qFrame1.text, /First queued message/);

        // Deliver view removing item 1, WITHOUT flushing/repainting before pressing x.
        h.emitView(
            makeViewEvent(1, {
                busy: true,
                inbox: [{ id: 2, text: "Second queued message", mode: "followUp" }],
                subagents: [
                    {
                        conversationId: 10,
                        name: "Alpha",
                        busy: true,
                    },
                    {
                        conversationId: 20,
                        name: "Beta",
                        busy: false,
                    },
                ],
            }),
        );
        h.feed("x");
        const qFrame2 = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "withdrawQueued").length,
            0,
            "x must NOT withdraw replacement item 2 before item 2 was painted",
        );
        assert.match(qFrame2.text, /Queue changed/i);

        // Now item 2 IS painted on screen; pressing x again withdraws item 2.
        h.feed("x");
        await h.flush();
        const withdrawals = h.client.calls.filter((c) => c.method === "withdrawQueued");

        assert.equal(withdrawals.length, 1);
        assert.deepEqual(withdrawals[0]!.args, [1, 2]);

        // Close queue overlay.
        h.feed("\x1b");
        await h.flush();

        // 2) SubagentsOverlay: render with Alpha (conv 10) highlighted, remove Alpha without repaint, press o.
        h.feed("\x1bs"); // Alt+S opens subagents
        const saFrame1 = await h.flush();

        assert.match(saFrame1.text, /Alpha/);

        h.emitView(
            makeViewEvent(1, {
                busy: true,
                subagents: [{ conversationId: 20, name: "Beta", busy: false }],
            }),
        );
        h.feed("o");
        const saFrame2 = await h.flush();

        assert.equal(
            h.live.state.session,
            1,
            "o must NOT open replacement subagent 20 before repaint",
        );
        assert.match(saFrame2.text, /Subagents changed/i);

        // Now Beta (20) is painted; pressing o opens session 20.
        h.feed("o");
        await h.flush();
        assert.equal(h.live.state.session, 20);
    } finally {
        h.stop();
    }
});

test("finding 50: shell action menu stops only the displayed task ID and never falls back to a newer shell", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Shell Menu" }));
        await h.flush();

        // Track task 101 directly via live (as runShell receipt does).
        h.live.trackRunningShell({
            sessionId: 1,
            taskId: 101,
            command: "sleep 10",
            context: true,
            startedAt: h.clock.now(),
        });
        await h.flush();

        // Open session action menu while task 101 is the displayed shell.
        h.type("/menu");
        h.feed("\r");
        const menu1 = await h.flush();

        assert.match(menu1.text, /Stop shell \(\$ sleep 10\)/);

        // Add a second shell task 202 while the menu stays open.
        h.live.trackRunningShell({
            sessionId: 1,
            taskId: 202,
            command: "sleep 99",
            context: true,
            startedAt: h.clock.now() + 1000,
        });

        // Press x in the menu: must target task 101 (what the menu named), NOT 202!
        h.feed("x");
        await h.flush();

        const stopCalls = h.client.calls.filter((c) => c.method === "stopShell");

        assert.equal(stopCalls.length, 1);
        assert.deepEqual(stopCalls[0]!.args, [1, 101]);

        // Scenario 2: menu names task 202, task 202 finishes and task 303 starts before x is pressed.
        h.type("/menu");
        h.feed("\r");
        const menu2 = await h.flush();

        assert.match(menu2.text, /Stop shell \(\$ sleep 99\)/);

        // Complete task 202 via a committed shell entry while starting task 303.
        h.emitView(
            makeViewEvent(1, {
                title: "Shell Menu",
                entries: [
                    {
                        id: 50,
                        kind: "shell",
                        by: "u1",
                        name: "Owner",
                        status: "done",
                        command: "sleep 99",
                        taskId: 202,
                        code: 0,
                        output: "",
                        context: true,
                    },
                ],
                order: [50],
            }),
        );
        h.live.trackRunningShell({
            sessionId: 1,
            taskId: 303,
            command: "sleep 303",
            context: true,
            startedAt: h.clock.now() + 2000,
        });

        h.feed("x");
        const afterGone = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "stopShell").length,
            1,
            "must NOT fall back to stopping newer task 303 when displayed task 202 already finished",
        );
        assert.match(afterGone.text, /no longer running/i);
    } finally {
        h.stop();
    }
});

test("finding 51: late full-entry fetch never overwrites a newer clipboard copy or copies another session's colliding row key", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                entries: [
                    {
                        id: 1,
                        kind: "assistant",
                        blocks: [{ type: "toolCall", id: "c1", name: "bash", args: { cmd: "a" } }],
                    },
                    {
                        id: 2,
                        kind: "toolResult",
                        callId: "c1",
                        name: "bash",
                        text: "clipped-A",
                        isError: false,
                        clipped: 500,
                    },
                    { id: 3, kind: "user", text: "FULL_ROW_B", images: 0 },
                ],
                order: [1, 2, 3],
            }),
        );
        await h.flush();

        // Defer full-entry fetch for clipped row A (entry id 2).
        const deferredA = h.client.defer<{
            id: number;
            kind: "toolResult";
            callId: string;
            name: string;
            text: string;
        }>("api");

        // Move into transcript (Tab), move up to activity group, open it, move down to clipped call c1, press c.
        h.feed("\t"); // focuses transcript (bottom row = user FULL_ROW_B)
        h.feed("\x1b[A"); // Up to activity group
        h.feed("\r"); // open activity group
        h.feed("\x1b[B"); // Down to call c1 step
        await h.flush();
        h.feed("c"); // starts delayed copy of clipped A
        await h.flush();

        // Before A's fetch finishes, move down to FULL_ROW_B and press c.
        h.feed("\x1b[B");
        await h.flush();
        h.feed("c");
        await h.flush();

        assert.deepEqual(h.copiedTexts, ["FULL_ROW_B"]);

        // Now resolve A's late fetch: it must NOT overwrite B!
        deferredA.resolve({
            id: 2,
            kind: "toolResult",
            callId: "c1",
            name: "bash",
            text: "LATE_FULL_A",
        });
        await h.flush();

        assert.deepEqual(
            h.copiedTexts,
            ["FULL_ROW_B"],
            "late fetch of A must not overwrite newer clipboard copy B",
        );

        // Part 2: cross-session colliding row key ("call:c1").
        h.copiedTexts.length = 0;
        // Emit session 1 with a fresh clipped call key "c2".
        h.emitView(
            makeViewEvent(1, {
                entries: [
                    {
                        id: 10,
                        kind: "assistant",
                        blocks: [{ type: "toolCall", id: "c2", name: "bash", args: { cmd: "s1" } }],
                    },
                    {
                        id: 11,
                        kind: "toolResult",
                        callId: "c2",
                        name: "bash",
                        text: "s1-clipped",
                        isError: false,
                        clipped: 500,
                    },
                ],
                order: [10, 11],
            }),
        );
        await h.flush();

        const deferredS1 = h.client.defer<{
            id: number;
            kind: "toolResult";
            callId: string;
            name: string;
            text: string;
        }>("api");

        // Group atop:0 is already open from Part 1, so Up selects its clipped call c2 step directly.
        h.feed("\x1b[A"); // select call c2
        await h.flush();
        h.feed("c"); // start delayed copy of session 1's call:c2
        await h.flush();

        // Switch to session 2, which ALSO has a row with key call:c2 containing sensitive text.
        h.screen.openSession(2);
        h.emitView(
            makeViewEvent(2, {
                entries: [
                    {
                        id: 10,
                        kind: "assistant",
                        blocks: [{ type: "toolCall", id: "c2", name: "bash", args: { cmd: "s2" } }],
                    },
                    {
                        id: 11,
                        kind: "toolResult",
                        callId: "c2",
                        name: "bash",
                        text: "SESSION_2_UNREQUESTED_SECRET",
                        isError: false,
                    },
                ],
                order: [10, 11],
            }),
        );
        await h.flush();

        // Resolve session 1's fetch while viewing session 2.
        deferredS1.resolve({
            id: 11,
            kind: "toolResult",
            callId: "c2",
            name: "bash",
            text: "SESSION_1_LATE_FULL",
        });
        await h.flush();

        assert.deepEqual(
            h.copiedTexts,
            [],
            "late fetch from session 1 must NOT copy session 2's colliding row key or overwrite clipboard",
        );
    } finally {
        h.stop();
    }
});

test("finding 55: delayed interrupt submit resets only the originating slot and only when mode was not changed in flight", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Session A", busy: true }));
        await h.flush();

        // On busy session 1, cycle steer -> followUp -> interrupt.
        h.feed("\x14"); // Ctrl+T -> followUp
        h.feed("\x14"); // Ctrl+T -> interrupt
        await h.flush();

        // Defer session 1's interrupt submit.
        const deferredA = h.client.defer<{ submissionId: number }>("submit");

        h.type("stop A now");
        h.feed("\r");
        await h.flush();

        // Switch to busy session 2 and choose followUp there.
        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Session B", busy: true }));
        await h.flush();
        h.feed("\x14"); // Ctrl+T -> followUp on session 2
        await h.flush();

        // Resolve session 1's interrupt submit while viewing session 2.
        deferredA.resolve({ submissionId: 101 });
        await h.flush();

        // Send on session 2: its mode must STILL be followUp, NOT reset to steer!
        h.type("queued on B");
        h.feed("\r");
        await h.flush();

        const submitB = h.client.calls
            .filter((c) => c.method === "submit")
            .find((c) => c.args[0] === 2);

        assert.ok(submitB !== undefined, "expected submit on session 2");
        assert.equal(
            (submitB.args[3] as { mode?: string } | undefined)?.mode,
            "followUp",
            "session 1's interrupt resolution must NOT reset session 2's followUp mode",
        );

        // Part 2: on session 1 itself, if user changes mode while interrupt submit is in flight, do not clobber it.
        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Session A", busy: true }));
        await h.flush();
        // Session 1 WAS reset to steer by its own completed interrupt; cycle back to interrupt.
        h.feed("\x14"); // followUp
        h.feed("\x14"); // interrupt
        await h.flush();

        const deferredA2 = h.client.defer<{ submissionId: number }>("submit");

        h.type("second interrupt");
        h.feed("\r");
        await h.flush();

        // User explicitly cycles session 1 to followUp while A2 is still in flight.
        h.feed("\x14"); // interrupt -> steer
        h.feed("\x14"); // steer -> followUp
        await h.flush();

        deferredA2.resolve({ submissionId: 102 });
        await h.flush();

        h.type("should stay followUp");
        h.feed("\r");
        await h.flush();

        const lastSubmitA = h.client.calls
            .filter((c) => c.method === "submit" && c.args[0] === 1)
            .at(-1);

        assert.equal(
            (lastSubmitA?.args[3] as { mode?: string } | undefined)?.mode,
            "followUp",
            "in-flight interrupt resolution must NOT overwrite a newer mode choice on the same session",
        );
    } finally {
        h.stop();
    }
});
