import assert from "node:assert/strict";
import test from "node:test";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

test("Part C: waiting notices stay in the quiet status line and never cover header or transcript at 44 cols", async () => {
    const h = createScreenHarness({ cols: 44, rows: 22 });

    try {
        h.start(1);
        h.emitHello();
        h.emitSessions([
            { id: 1, title: "Deploy API", cwd: "/w", createdAt: 1, updatedAt: 10, waiting: true },
            { id: 2, title: "DB Migration", cwd: "/w", createdAt: 1, updatedAt: 9, waiting: true },
            { id: 3, title: "Docs Build", cwd: "/w", createdAt: 1, updatedAt: 8, waiting: true },
        ]);
        h.emitView(
            makeViewEvent(1, {
                title: "Deploy API",
                entries: [{ id: 1, kind: "user", text: "FIRST_TRANSCRIPT_LINE", images: 0 }],
                order: [1],
                approvals: [
                    {
                        id: "appr-c1",
                        tool: "bash",
                        subject: "npm run deploy",
                        reason: "Release v2",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        const frame44 = await h.flush();

        // Header (row 0) must keep the session title completely unobstructed by floating notices!
        assert.match(frame44.plainLines[0] ?? "", /Deploy API/);
        assert.doesNotMatch(frame44.plainLines[0] ?? "", /Approval waiting|Tab to review/i);

        // First transcript content must also remain unobstructed.
        assert.match(frame44.text, /FIRST_TRANSCRIPT_LINE/);

        // Quiet status line above composer shows count + Tab next action.
        assert.match(frame44.text, /1 approval waiting · Tab/);

        // At 80 cols, other waiting sessions appear as a quiet count only ("2 other sessions wait · Ctrl+O").
        h.terminal.resize(80, 22);
        const frame80 = await h.flush();

        assert.match(frame80.plainLines[0] ?? "", /Deploy API/);
        assert.doesNotMatch(frame80.plainLines[0] ?? "", /Approval waiting|Tab to review/i);
        assert.match(frame80.text, /1 approval waiting · Tab/);
        assert.match(frame80.text, /2 other sessions wait · Ctrl\+O/);
    } finally {
        h.stop();
    }
});

test("Part C: ask scene removes duplicate chrome (no top flash, no busy mode strip, no repeated inline key row)", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Release Ask",
                busy: true,
                approvals: [
                    {
                        id: "ask-c2",
                        tool: "ask",
                        subject: "Target environment",
                        reason: "Pick deploy target",
                        requestedBy: "u1",
                        form: {
                            title: "Target environment",
                            text: "Choose where to ship.",
                            submit: "Ship",
                            fields: [
                                {
                                    name: "env",
                                    label: "Environment",
                                    choices: [{ label: "staging" }, { label: "production" }],
                                },
                            ],
                        },
                    },
                ],
            }),
        );
        const unfocused = await h.flush();

        // No floating top-right "Question waiting:" flash covering header row 0.
        assert.match(unfocused.plainLines[0] ?? "", /Release Ask/);
        assert.doesNotMatch(unfocused.plainLines[0] ?? "", /Question waiting/i);

        // Busy send-mode strip ("mode: steer") must not stack while a waiting card is active.
        assert.doesNotMatch(unfocused.text, /\bmode:\s+steer\b/);

        // Status line has one concise wait indicator + next action.
        assert.match(unfocused.text, /1 question waiting · Tab/);

        // Focus the ask card: card does not duplicate inline "Enter send · Ctrl+D decline · Esc back";
        // footer alone carries those controls.
        h.feed("\t");
        const focused = await h.flush();
        const cardLines = focused.plainLines.filter((l) => l.includes("┃"));

        assert.ok(cardLines.length > 0);
        assert.doesNotMatch(cardLines.join("\n"), /Ctrl\+D decline · Esc back/);
        assert.match(focused.plainLines[focused.plainLines.length - 1] ?? "", /Enter send/);
    } finally {
        h.stop();
    }
});

test("Part C: help starts with the current context and toggles to all keys with a", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(undefined); // Start screen -> open full session picker (`s`)
        h.emitHello();
        h.emitSessions([{ id: 1, title: "Alpha", cwd: "/w", createdAt: 1, updatedAt: 10 }]);
        await h.flush();
        h.feed("s");
        await h.flush();

        h.feed("?");
        const pickerHelp = await h.flush();

        assert.match(pickerHelp.text, /Keyboard shortcuts \(Session picker\)/);
        assert.match(pickerHelp.text, /a all keys/);
        assert.doesNotMatch(pickerHelp.text, /Question card/);

        // Toggle to all keys with `a`.
        h.feed("a");
        const allHelp = await h.flush();

        assert.match(allHelp.text, /Keyboard shortcuts/);
        assert.match(allHelp.text, /a this view/);
    } finally {
        h.stop();
    }
});

test("Part C: no wrong hints while reconnecting, idle, or in narrow 44-col picker", async () => {
    const h = createScreenHarness({ cols: 44, rows: 22 });

    try {
        // 1) Full picker at 44 cols must not show truncated duplicate `m me…`.
        h.start(undefined);
        h.emitHello();
        h.emitSessions([{ id: 658, title: "Pocket TUI", cwd: "/w", createdAt: 1, updatedAt: 10 }]);
        await h.flush();
        h.feed("s");
        const pickerFrame = await h.flush();

        assert.doesNotMatch(pickerFrame.text, /m me…/);
        assert.match(pickerFrame.plainLines[pickerFrame.plainLines.length - 1] ?? "", /m menu/);

        // 2) Open idle session: footer must NOT offer `Esc stop`.
        h.feed("\r");
        h.emitView(makeViewEvent(658, { title: "Pocket TUI", busy: false }));
        const idleFrame = await h.flush();
        const idleFooter = idleFrame.plainLines[idleFrame.plainLines.length - 1] ?? "";

        assert.doesNotMatch(idleFooter, /Esc stop/);

        // 3) Busy session loses connection -> reconnecting: footer must NOT offer `Esc stop`, shows `r reconnect`.
        h.emitView(makeViewEvent(658, { title: "Pocket TUI", busy: true }));
        await h.flush();
        h.client.failStream(new Error("socket dropped"));
        const lostFrame = await h.flush();
        const lostFooter = lostFrame.plainLines[lostFrame.plainLines.length - 1] ?? "";

        assert.doesNotMatch(lostFooter, /Esc stop/, "reconnecting footer must NOT offer Esc stop");
        assert.match(lostFooter, /r reconnect/, "reconnecting footer must offer connection action");
    } finally {
        h.stop();
    }
});
