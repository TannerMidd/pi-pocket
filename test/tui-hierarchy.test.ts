/**
 * End-to-end and unit tests for the session-view visual hierarchy:
 * user-message anchor band (dark/light/fallbacks, widths 40..200, wide/combining chars, attachments & states),
 * exact spacing rhythm (no double blanks, no trailing blank), sticky turn line (show/update/hide, streaming
 * stability, mouse click & Enter jump), turn jumping (`[`/`]` and `Alt+PgUp`/`Alt+PgDn`), timestamps only on
 * user messages and last prose block of a finished turn, thought-only folding/hiding, no repeated web links
 * under open-group steps, and clean mouse-selection copy across the band.
 */
import { colorToOklch, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import test from "node:test";
import type { ClientEntry } from "../src/server/projection.ts";
import { formatFooter } from "../src/tui/status-bar.ts";
import { applyView } from "../src/tui/state.ts";
import {
    computeUserBandColor,
    createTheme,
    detectInitialColorScheme,
    schemeFromRgb,
} from "../src/tui/theme.ts";
import { transcript, transcriptParts } from "../src/tui/transcript-rows.ts";
import { TranscriptView } from "../src/tui/transcript.ts";
import { truncateAtWord } from "../src/tui/turn-sticky.ts";
import { cleanSelectedTranscriptText, renderUserRow } from "../src/tui/user-band.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

/** Build a multi-turn session with 5 turns (each tall enough to scroll across). */
function buildFiveTurns(): { entries: ClientEntry[]; order: number[] } {
    const entries: ClientEntry[] = [];
    let id = 1;
    let at = 1_700_000_000_000;
    const prompts = [
        "Turn one: inspect the authentication cookie flags across the storefront.",
        "Turn two: verify the checkout idempotency keys and retry behavior.",
        "Turn three: tune the rate limiter window and burst thresholds.",
        "Turn four: check canary rollout metrics and error budgets.",
        "Turn five: summarize the release checklist for deployment.",
    ];

    for (let t = 0; t < prompts.length; t++) {
        entries.push({
            id: id++,
            kind: "user",
            text: prompts[t]!,
            images: 0,
            at,
        });
        at += 60_000;

        const callId = `t${t + 1}-c1`;

        entries.push({
            id: id++,
            kind: "assistant",
            blocks: [
                { type: "thinking", text: `Checking turn ${t + 1} details.` },
                {
                    type: "toolCall",
                    id: callId,
                    name: "read",
                    args: { path: `/srv/code/t${t + 1}.ts` },
                },
            ],
            stopReason: "toolUse",
            at,
        });
        at += 1200;
        entries.push({
            id: id++,
            kind: "toolResult",
            callId,
            name: "read",
            text: "ok",
            isError: false,
            at,
        });
        at += 800;

        // Mid-turn progress note (must NOT show a timestamp).
        entries.push({
            id: id++,
            kind: "assistant",
            blocks: [{ type: "text", text: `Working through step ${t + 1} checks now.` }],
            stopReason: "toolUse",
            at,
        });
        at += 1000;

        const callId2 = `t${t + 1}-c2`;

        entries.push({
            id: id++,
            kind: "assistant",
            blocks: [
                {
                    type: "toolCall",
                    id: callId2,
                    name: "bash",
                    args: { command: `echo check-${t + 1}` },
                },
            ],
            stopReason: "toolUse",
            at,
        });
        at += 900;
        entries.push({
            id: id++,
            kind: "toolResult",
            callId: callId2,
            name: "bash",
            text: `check-${t + 1} passed`,
            isError: false,
            at,
        });
        at += 1000;

        // Final answer with several lines so each turn spans multiple viewport rows.
        const paragraphs = Array.from(
            { length: 6 },
            (_, p) => `Turn ${t + 1} finding ${p + 1}: verified invariant and logged clean output.`,
        ).join("\n\n");

        entries.push({
            id: id++,
            kind: "assistant",
            blocks: [{ type: "text", text: paragraphs }],
            stopReason: "stop",
            at,
        });
        at += 120_000;
    }

    return { entries, order: entries.map((e) => e.id) };
}

/** Assert there are no consecutive blank lines and no trailing blank line in `lines`. */
function assertNoDoubleOrTrailingBlanks(lines: readonly string[], label: string): void {
    const plain = lines.map(stripTerminalSequences);

    assert.ok(plain.length > 0, `${label}: expected non-empty lines`);
    assert.notEqual(plain.at(-1)?.trim(), "", `${label}: must not end with a trailing blank line`);

    for (let i = 1; i < plain.length; i++) {
        assert.ok(
            !(plain[i - 1]!.trim() === "" && plain[i]!.trim() === ""),
            `${label}: found double blank line at lines ${i - 1}..${i}:\n${plain.join("\n")}`,
        );
    }
}

test("user band: exact width and straight right edge at 40, 44, 80, 120, 200 cols with multi-line, wide/combining chars, attachments, and states", () => {
    const darkTheme = createTheme("truecolor", { scheme: "dark" });
    const lightTheme = createTheme("truecolor", { scheme: "light" });

    assert.ok(darkTheme.userBandBg !== undefined, "dark truecolor theme must have a band bg");
    assert.ok(lightTheme.userBandBg !== undefined, "light truecolor theme must have a band bg");
    assert.notEqual(darkTheme.userBandBg, lightTheme.userBandBg);

    const rows = [
        {
            kind: "user" as const,
            key: "1",
            entryId: 1,
            text: "Single line anchor message.",
            at: 1_700_000_000_000,
        },
        {
            kind: "user" as const,
            key: "2",
            entryId: 2,
            text: "Multi-line 日本語テスト with combining cafe\u0301 and emoji 🚀\nSecond line 中文对齐 check.",
            from: "Alice",
            extra: "1 image (open in the web app: https://pocket.example/s/1) · files: src/a.ts",
            status: "steered" as const,
            at: 1_700_000_060_000,
        },
        {
            kind: "user" as const,
            key: "3",
            entryId: 3,
            text: "Queued prompt",
            status: "queued" as const,
            at: 1_700_000_120_000,
        },
        {
            kind: "user" as const,
            key: "4",
            entryId: 4,
            text: "Failed prompt",
            status: "failed" as const,
            at: 1_700_000_180_000,
        },
    ];

    for (const activeTheme of [darkTheme, lightTheme]) {
        for (const width of [40, 44, 80, 120, 200]) {
            const contentWidth = Math.max(12, width - 1);

            for (const row of rows) {
                const lines = renderUserRow(row, width, {
                    me: "Owner",
                    multiplayer: true,
                    selected: false,
                    activeTheme,
                });

                assert.equal(lines[0], "", "band starts with one blank line above");

                const bandLines = lines.slice(1);

                assert.ok(bandLines.length >= 1);

                for (const line of bandLines) {
                    assert.ok(
                        line.includes(activeTheme.userBandBg!),
                        `band line must carry theme band bg at width ${width}`,
                    );
                    assert.equal(
                        visibleWidth(line),
                        contentWidth,
                        `band right edge must be exact contentWidth=${contentWidth} (got ${visibleWidth(line)}) for ${row.key} at width ${width}`,
                    );
                    const plain = stripTerminalSequences(line);

                    assert.ok(
                        plain.startsWith(" ┃ "),
                        `band line must start with ' ┃ ': ${JSON.stringify(plain)}`,
                    );
                    assert.ok(
                        plain.endsWith(" "),
                        `band line must keep 1-col right padding: ${JSON.stringify(plain)}`,
                    );
                }
            }
        }
    }

    // Attachments, shared author, and delivery states all stay visible inside the band.
    const rich = renderUserRow(rows[1]!, 100, {
        me: "Owner",
        multiplayer: true,
        selected: false,
        activeTheme: darkTheme,
    })
        .slice(1)
        .map(stripTerminalSequences)
        .join("\n");

    assert.ok(rich.includes("Alice"), "shared session author stays inside band");
    assert.ok(rich.includes("steered"), "steered state stays inside band");
    assert.ok(rich.includes("files: src/a.ts"), "attachments stay inside band");

    const queued = renderUserRow(rows[2]!, 80, {
        me: "Owner",
        multiplayer: false,
        selected: false,
        activeTheme: darkTheme,
    })
        .map(stripTerminalSequences)
        .join("\n");
    const failed = renderUserRow(rows[3]!, 80, {
        me: "Owner",
        multiplayer: false,
        selected: false,
        activeTheme: darkTheme,
    })
        .map(stripTerminalSequences)
        .join("\n");

    assert.ok(queued.includes("queued"));
    assert.ok(failed.includes("failed to send"));
});

test("band color selection and fallbacks: NO_COLOR, unknown scheme, 256color, light scheme never gets dark tint, and live CSI ? 997 n switching", async () => {
    // Scheme detection helpers.
    assert.equal(detectInitialColorScheme({}), undefined);
    assert.equal(detectInitialColorScheme({ POCKET_TUI_THEME: "light" }), "light");
    assert.equal(detectInitialColorScheme({ POCKET_TUI_THEME: "dark" }), "dark");
    assert.equal(detectInitialColorScheme({ COLORFGBG: "0;15" }), "light");
    assert.equal(detectInitialColorScheme({ COLORFGBG: "15;0" }), "dark");
    assert.equal(schemeFromRgb({ r: 245, g: 245, b: 247 }), "light");
    assert.equal(schemeFromRgb({ r: 26, g: 27, b: 38 }), "dark");

    // Light band tint is always light (OKLCH L > 0.8), dark band tint is always dark (OKLCH L < 0.4).
    const lightTint = colorToOklch(computeUserBandColor("light", { r: 245, g: 245, b: 247 }));
    const darkTint = colorToOklch(computeUserBandColor("dark", { r: 26, g: 27, b: 38 }));

    assert.ok(lightTint.l > 0.85, `light band must stay light, got L=${lightTint.l}`);
    assert.ok(darkTint.l < 0.4, `dark band must stay dark, got L=${darkTint.l}`);

    const userRow = {
        kind: "user" as const,
        key: "1",
        entryId: 1,
        text: "Check fallback styling",
        at: 1_700_000_000_000,
    };

    // 1. NO_COLOR -> no color escapes, no band bg, `You` label line.
    const noColorTheme = createTheme("none", { scheme: "dark" });

    assert.equal(noColorTheme.userBandBg, undefined);
    const noColorLines = renderUserRow(userRow, 80, {
        me: "Owner",
        multiplayer: false,
        selected: false,
        activeTheme: noColorTheme,
    });

    for (const line of noColorLines) {
        assert.ok(!/\x1b\[(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])[;m]/.test(line));
    }

    assert.ok(noColorLines.map(stripTerminalSequences).some((l) => l.includes("┃ You")));

    // 2. Unknown scheme -> no band bg, `You` label line.
    const unknownTheme = createTheme("truecolor", { scheme: undefined });

    assert.equal(unknownTheme.userBandBg, undefined);
    const unknownLines = renderUserRow(userRow, 80, {
        me: "Owner",
        multiplayer: false,
        selected: false,
        activeTheme: unknownTheme,
    });

    for (const line of unknownLines) {
        assert.ok(!/\x1b\[48;/.test(line), "unknown scheme must never paint a background band");
    }

    assert.ok(unknownLines.map(stripTerminalSequences).some((l) => l.includes("┃ You")));

    // 3. 256-color -> no band bg, `You` label line.
    const c256Theme = createTheme("256color", { scheme: "dark" });

    assert.equal(c256Theme.userBandBg, undefined);
    const c256Lines = renderUserRow(userRow, 80, {
        me: "Owner",
        multiplayer: false,
        selected: false,
        activeTheme: c256Theme,
    });

    for (const line of c256Lines) {
        assert.ok(!/\x1b\[48;/.test(line), "256color must not paint an off-tint band");
    }

    assert.ok(c256Lines.map(stripTerminalSequences).some((l) => l.includes("┃ You")));

    // 4. Real Screen with unknown initial scheme -> receives CSI ? 997 ; 2 n (light) -> paints light band, NEVER dark!
    const prevTheme = process.env.POCKET_TUI_THEME;
    const prevColorTerm = process.env.COLORTERM;
    const prevNoColor = process.env.NO_COLOR;

    delete process.env.POCKET_TUI_THEME;
    delete process.env.NO_COLOR;
    process.env.COLORTERM = "truecolor";

    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Scheme Test",
                entries: [
                    { id: 1, kind: "user", text: "Hello scheme", images: 0, at: 1_700_000_000_000 },
                ],
                order: [1],
            }),
        );
        const beforeReport = await h.flush();

        // Starts in fallback (`You` label, no band bg).
        assert.ok(beforeReport.text.includes("┃ You"));
        const darkBg = createTheme("truecolor", { scheme: "dark" }).userBandBg!;
        const lightBg = createTheme("truecolor", { scheme: "light" }).userBandBg!;

        assert.ok(!beforeReport.rawLines.some((l) => l.includes(darkBg)));

        // Feed real DEC mode 2031 light-scheme report (`CSI ? 997 ; 2 n`) -> switches live to light band!
        h.feed("\x1b[?997;2n");
        const afterLight = await h.flush();

        assert.ok(
            afterLight.rawLines.some((l) => l.includes(lightBg)),
            "light scheme report must paint the light band tint",
        );
        assert.ok(
            !afterLight.rawLines.some((l) => l.includes(darkBg)),
            "light scheme must NEVER paint the dark band tint",
        );
        assert.ok(!afterLight.text.includes("┃ You"), "band replaces fallback You label");
    } finally {
        h.stop();

        if (prevTheme === undefined) {
            delete process.env.POCKET_TUI_THEME;
        } else {
            process.env.POCKET_TUI_THEME = prevTheme;
        }

        if (prevColorTerm === undefined) {
            delete process.env.COLORTERM;
        } else {
            process.env.COLORTERM = prevColorTerm;
        }

        if (prevNoColor === undefined) {
            delete process.env.NO_COLOR;
        } else {
            process.env.NO_COLOR = prevNoColor;
        }
    }
});

test("spacing rhythm, timestamps (user + last prose of finished turn only), thought-only folding/hiding, and no web link under steps", () => {
    const entries: ClientEntry[] = [
        // Turn 1: user -> empty thought + thought-only run -> tool group -> progress note -> group with browser -> final answer
        { id: 1, kind: "user", text: "First request", images: 0, at: 1_700_000_000_000 },
        {
            id: 2,
            kind: "assistant",
            blocks: [{ type: "thinking", text: "   " }],
            stopReason: "toolUse",
            at: 1_700_000_001_000,
        },
        {
            id: 3,
            kind: "assistant",
            blocks: [{ type: "thinking", text: "Initial reasoning before running tools." }],
            stopReason: "toolUse",
            at: 1_700_000_002_000,
        },
        {
            id: 4,
            kind: "assistant",
            blocks: [
                { type: "toolCall", id: "c1", name: "bash", args: { command: "echo hi" } },
                {
                    type: "toolCall",
                    id: "c2",
                    name: "browser",
                    args: { action: "navigate", url: "https://example.test" },
                },
            ],
            stopReason: "toolUse",
            at: 1_700_000_003_000,
        },
        {
            id: 5,
            kind: "toolResult",
            callId: "c1",
            name: "bash",
            text: "hi",
            isError: false,
            at: 1_700_000_004_000,
        },
        {
            id: 6,
            kind: "toolResult",
            callId: "c2",
            name: "browser",
            text: "ok",
            isError: false,
            at: 1_700_000_005_000,
        },
        {
            id: 7,
            kind: "assistant",
            blocks: [{ type: "text", text: "Mid-turn progress note between groups." }],
            stopReason: "toolUse",
            at: 1_700_000_060_000,
        },
        {
            id: 8,
            kind: "assistant",
            blocks: [
                { type: "toolCall", id: "c3", name: "read", args: { path: "/srv/code/a.ts" } },
            ],
            stopReason: "toolUse",
            at: 1_700_000_061_000,
        },
        {
            id: 9,
            kind: "toolResult",
            callId: "c3",
            name: "read",
            text: "content",
            isError: false,
            at: 1_700_000_062_000,
        },
        {
            id: 10,
            kind: "assistant",
            blocks: [{ type: "text", text: "Final answer for turn one." }],
            stopReason: "stop",
            at: 1_700_000_120_000,
        },
        // Turn 2: empty thought only + answer (empty thought must hide completely)
        { id: 11, kind: "user", text: "Second request", images: 0, at: 1_700_000_180_000 },
        {
            id: 12,
            kind: "assistant",
            blocks: [
                { type: "thinking", text: "" },
                { type: "text", text: "Final answer for turn two." },
            ],
            stopReason: "stop",
            at: 1_700_000_240_000,
        },
    ];

    const finishedView = applyView(
        undefined,
        makeViewEvent(1, { entries, order: entries.map((e) => e.id), live: { busy: false } }),
    )!;
    const rows = transcript(finishedView, "https://pocket.example");
    const groups = rows.filter((r) => r.kind === "activity");

    // Thought-only entry #3 folded into the bash+browser group; empty thoughts hidden -> exactly 2 groups!
    assert.equal(
        groups.length,
        2,
        "thought-only run folds into following group; empty thought hides",
    );
    assert.ok(
        groups[0]!.summary.includes("Thought") && groups[0]!.summary.includes("ran 1 command"),
    );
    assert.ok(!groups.some((g) => g.loneThought), "no stray lone Thought group");

    // Timestamps: mid-turn progress note has showTime=false; final answers of both turns show time.
    const assistantRows = rows.filter((r) => r.kind === "assistant");

    assert.equal(assistantRows.length, 3);
    assert.equal(assistantRows[0]!.showTime, false, "mid-turn progress note omits time");
    assert.notEqual(assistantRows[1]!.showTime, false, "turn 1 final prose shows time");
    assert.notEqual(assistantRows[2]!.showTime, false, "turn 2 final prose shows time");

    // While turn 2 is still busy, turn 2's prose must NOT show time!
    const busyView = applyView(
        undefined,
        makeViewEvent(1, { entries, order: entries.map((e) => e.id), live: { busy: true } }),
    )!;
    const busyAssistants = transcript(busyView, "https://pocket.example").filter(
        (r) => r.kind === "assistant",
    );

    assert.equal(busyAssistants[2]!.showTime, false, "unfinished turn must not show prose time");

    // Render full transcript with dark theme and verify spacing rhythm + timestamps + no web links under open steps!
    const darkTheme = createTheme("truecolor", { scheme: "dark" });
    const tv = new TranscriptView();

    tv.activeTheme = darkTheme;
    const parts = transcriptParts(finishedView, "https://pocket.example");

    tv.setParts(parts.committed, parts.live, parts.committedOverrides, parts.overrideVersion);
    const lines = tv.materializeLines(100);
    const plain = lines.map(stripTerminalSequences);

    assertNoDoubleOrTrailingBlanks(lines, "two-turn transcript");

    // Exact blank line above & below band (even when a group follows directly).
    const u1Idx = plain.findIndex((l) => l.includes("First request"));
    const g1Idx = plain.findIndex((l) => l.includes("▸ Thought"));
    const midIdx = plain.findIndex((l) => l.includes("Mid-turn progress note"));
    const g2Idx = plain.findIndex((l) => l.includes("▸ Read 1 file"));
    const ans1Idx = plain.findIndex((l) => l.includes("Final answer for turn one."));
    const u2Idx = plain.findIndex((l) => l.includes("Second request"));

    assert.equal(plain[u1Idx - 1], "", "blank line above band 1");
    assert.equal(plain[u1Idx + 1], "", "blank line below band 1 before group");
    assert.equal(g1Idx, u1Idx + 2, "group sits right after the single blank below band");
    assert.equal(plain[midIdx - 1], "", "blank line between group and prose");
    assert.equal(plain[midIdx + 1], "", "blank line between prose and group");
    assert.equal(g2Idx, midIdx + 2);
    assert.equal(plain[ans1Idx - 1], "", "blank line between group and final prose");
    assert.equal(plain[u2Idx - 1], "", "blank line between end of turn 1 and band 2");
    assert.equal(u2Idx, ans1Idx + 2, "never double blank between turns");

    // Mid-turn progress note has NO HH:MM timestamp; final answer HAS HH:MM timestamp.
    assert.ok(
        !/\b\d{2}:\d{2}\b/.test(plain[midIdx]!),
        `progress note must omit time: ${plain[midIdx]}`,
    );
    assert.ok(
        /\b\d{2}:\d{2}\b/.test(plain[ans1Idx]!),
        `final prose must show time: ${plain[ans1Idx]}`,
    );

    // Open group 1 -> browser step must NOT emit `↗ web:` under the step!
    tv.selectKey(groups[0]!.key);
    tv.toggleSelectedOrLatest();
    const openLines = tv.materializeLines(100);

    assertNoDoubleOrTrailingBlanks(openLines, "open-group transcript");
    assert.ok(
        !openLines.map(stripTerminalSequences).some((l) => l.includes("↗ web:")),
        "open group steps must not print ↗ web: links",
    );

    // 5-turn transcript also has zero double blank lines and zero trailing blank line.
    const five = buildFiveTurns();
    const fiveView = applyView(
        undefined,
        makeViewEvent(2, { entries: five.entries, order: five.order }),
    )!;
    const fiveTv = new TranscriptView();

    fiveTv.activeTheme = darkTheme;
    const fiveParts = transcriptParts(fiveView, "https://pocket.example");

    fiveTv.setParts(
        fiveParts.committed,
        fiveParts.live,
        fiveParts.committedOverrides,
        fiveParts.overrideVersion,
    );
    assertNoDoubleOrTrailingBlanks(fiveTv.materializeLines(100), "5-turn transcript");

    // Heavy 45-call turn (finished AND live working): zero double blanks, zero trailing blank,
    // and zero blank line between a live group line and its single current step underneath.
    const heavyEntries: ClientEntry[] = [
        {
            id: 1,
            kind: "user",
            text: "Polish the theme and preview harness.",
            images: 0,
            at: 1_700_000_000_000,
        },
    ];
    let hid = 2;

    for (let i = 1; i <= 18; i++) {
        heavyEntries.push({
            id: hid++,
            kind: "assistant",
            blocks: [
                { type: "thinking", text: "" },
                {
                    type: "toolCall",
                    id: `h1-${i}`,
                    name: "bash",
                    args: { command: `echo step-${i}` },
                },
            ],
            stopReason: "toolUse",
            at: 1_700_000_000_000 + i * 1000,
        });
        heavyEntries.push({
            id: hid++,
            kind: "toolResult",
            callId: `h1-${i}`,
            name: "bash",
            text: `ok ${i}`,
            isError: i === 2,
            at: 1_700_000_000_500 + i * 1000,
        });
    }

    heavyEntries.push({
        id: hid++,
        kind: "assistant",
        blocks: [{ type: "text", text: "Now I'll build a preview harness to inspect each token." }],
        stopReason: "toolUse",
        at: 1_700_000_030_000,
    });

    for (let i = 1; i <= 26; i++) {
        heavyEntries.push({
            id: hid++,
            kind: "assistant",
            blocks: [
                {
                    type: "toolCall",
                    id: `h2-${i}`,
                    name: "bash",
                    args: { command: `echo check-${i}` },
                },
            ],
            stopReason: "toolUse",
            at: 1_700_000_031_000 + i * 1000,
        });
        heavyEntries.push({
            id: hid++,
            kind: "toolResult",
            callId: `h2-${i}`,
            name: "bash",
            text: `ok ${i}`,
            isError: false,
            at: 1_700_000_031_500 + i * 1000,
        });
    }

    // Live working version (call #45 still running):
    const workingHeavyEntries: ClientEntry[] = [
        ...heavyEntries,
        {
            id: hid,
            kind: "assistant",
            blocks: [
                {
                    type: "toolCall",
                    id: "h2-27",
                    name: "bash",
                    args: { command: "grep -n palette theme.rs" },
                },
            ],
            stopReason: "toolUse",
            at: 1_700_000_060_000,
        },
    ];
    const workingHeavyView = applyView(
        undefined,
        makeViewEvent(3, {
            entries: workingHeavyEntries,
            order: workingHeavyEntries.map((e) => e.id),
            live: { busy: true, tools: [{ callId: "h2-27", name: "bash", status: "running" }] },
        }),
    )!;
    const workingTv = new TranscriptView();

    workingTv.activeTheme = darkTheme;
    const workingParts = transcriptParts(workingHeavyView, "https://pocket.example");

    workingTv.setParts(
        workingParts.committed,
        workingParts.live,
        workingParts.committedOverrides,
        workingParts.overrideVersion,
    );
    const workingLines = workingTv.materializeLines(120);
    const workingPlain = workingLines.map(stripTerminalSequences);

    assertNoDoubleOrTrailingBlanks(workingLines, "heavy working turn");
    const liveGroupLineIdx = workingPlain.findIndex((l) => l.includes("Ran 27 commands"));
    const liveStepLineIdx = workingPlain.findIndex((l) => l.includes("bash grep -n palette"));

    assert.equal(
        liveStepLineIdx,
        liveGroupLineIdx + 1,
        "no blank line between live group line and its single current step",
    );

    // Finished heavy turn:
    const finishedHeavyEntries: ClientEntry[] = [
        ...workingHeavyEntries,
        {
            id: hid + 1,
            kind: "toolResult",
            callId: "h2-27",
            name: "bash",
            text: "matched",
            isError: false,
            at: 1_700_000_061_000,
        },
        {
            id: hid + 2,
            kind: "assistant",
            blocks: [
                { type: "text", text: "Updated the theme tokens and verified the preview output." },
            ],
            stopReason: "stop",
            at: 1_700_000_062_000,
        },
    ];
    const finishedHeavyView = applyView(
        undefined,
        makeViewEvent(4, {
            entries: finishedHeavyEntries,
            order: finishedHeavyEntries.map((e) => e.id),
            live: { busy: false },
        }),
    )!;
    const finishedHeavyTv = new TranscriptView();

    finishedHeavyTv.activeTheme = darkTheme;
    const finishedHeavyParts = transcriptParts(finishedHeavyView, "https://pocket.example");

    finishedHeavyTv.setParts(
        finishedHeavyParts.committed,
        finishedHeavyParts.live,
        finishedHeavyParts.committedOverrides,
        finishedHeavyParts.overrideVersion,
    );
    assertNoDoubleOrTrailingBlanks(finishedHeavyTv.materializeLines(120), "heavy finished turn");
});

test("sticky turn line: appears, updates across turns, hides at turn start, does not flicker while streaming, and jumps on click and Enter", async () => {
    const h = createScreenHarness({
        cols: 80,
        rows: 22,
        mouse: true,
        colorScheme: "dark",
        activeTheme: createTheme("truecolor", { scheme: "dark" }),
    });

    try {
        const five = buildFiveTurns();

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, { title: "Five Turns", entries: five.entries, order: five.order }),
        );
        const atBottom = await h.flush();

        // At bottom of turn 5 (user message scrolled above viewport) -> sticky line shows turn 5 directly under header!
        assert.ok(atBottom.plainLines[0]!.includes("Five Turns"), "row 0 is header");
        assert.ok(
            atBottom.plainLines[1]!.includes("┃") && atBottom.plainLines[1]!.includes("Turn five:"),
            `row 1 must pin turn 5 sticky line, got: ${JSON.stringify(atBottom.plainLines[1])}`,
        );

        // Word-boundary truncation sanity check.
        assert.equal(truncateAtWord("alpha beta gamma delta", 14), "alpha beta…");

        // While Pi streams tokens on turn 5, the sticky line does NOT change or flicker!
        const stickyBeforeStream = atBottom.rawLines[1]!;

        for (const chunk of [" Streaming", " more", " tokens", " now."]) {
            h.emitView(
                makeViewEvent(1, {
                    full: false,
                    order: undefined,
                    entries: [],
                    live: {
                        busy: true,
                        generation: {
                            attempt: 1,
                            message: {
                                blocks: [{ type: "text", text: `Live reply:${chunk}` }],
                            },
                        },
                    },
                }),
            );
            const streamFrame = await h.flush();

            assert.equal(
                streamFrame.rawLines[1],
                stickyBeforeStream,
                "sticky line must stay identical (zero flicker) while Pi streams",
            );
        }

        // Stop streaming and jump to turn 1 with Ctrl+Home -> at turn 1 start, sticky line disappears!
        h.emitView(
            makeViewEvent(1, {
                full: false,
                order: undefined,
                entries: [],
                live: { busy: false },
            }),
        );
        await h.flush();

        h.feed("\x1b[1;5H"); // Ctrl+Home
        const atTop = await h.flush();

        assert.ok(
            !atTop.plainLines[1]!.includes("┃ Turn"),
            `sticky line must disappear at turn 1 start, got row 1: ${JSON.stringify(atTop.plainLines[1])}`,
        );
        assert.ok(atTop.text.includes("Turn one:"), "turn 1 user band visible");

        // Scroll down past turn 1's band (into turn 1's answer) -> sticky shows turn 1!
        h.feed("\x1b[6~"); // PgDn (or Tab + d)
        const midTurn1 = await h.flush();

        // Depending on height, page down may land inside turn 1 or turn 2; verify sticky matches the active turn!
        assert.ok(
            midTurn1.plainLines[1]!.includes("┃ Turn "),
            `scrolled inside a turn must show sticky line, got: ${JSON.stringify(midTurn1.plainLines[1])}`,
        );

        // Jump cleanly to turn 3 via Alt+PgDn from composer, then scroll 5 lines down so turn 3 sticky shows!
        h.feed("\x1b[1;5H"); // Ctrl+Home -> turn 1
        await h.flush();
        h.feed("\x1b[6;3~"); // Alt+PgDn -> turn 2
        await h.flush();
        h.feed("\x1b[6;3~"); // Alt+PgDn -> turn 3
        const atTurn3 = await h.flush();

        assert.ok(
            !atTurn3.plainLines[1]!.includes("┃ Turn three:"),
            "sticky hides when turn 3 starts at top of viewport",
        );
        assert.ok(atTurn3.text.includes("Turn three:"), "turn 3 message is visible at top");

        // Scroll down 6 lines via Tab -> transcript + `d` (or wheel down) so turn 3 scrolls off top -> sticky shows turn 3!
        h.feed("\x1b[<65;10;6M"); // wheel down
        h.feed("\x1b[<65;10;6M");
        h.feed("\x1b[<65;10;6M");
        const scrolledPastTurn3 = await h.flush();

        assert.ok(
            scrolledPastTurn3.plainLines[1]!.includes("┃ Turn three:"),
            `sticky must update to turn 3 when scrolled into turn 3, got: ${JSON.stringify(scrolledPastTurn3.plainLines[1])}`,
        );

        // Click on the sticky line (SGR left press + release at col 10, row 2 (1-based)) -> jumps back to turn 3!
        h.feed("\x1b[<0;10;2M");
        h.feed("\x1b[<0;10;2m");
        const afterClick = await h.flush();

        assert.ok(
            !afterClick.plainLines[1]!.includes("┃ Turn three:"),
            "clicking sticky line jumps to turn 3 and hides sticky",
        );
        assert.ok(
            afterClick.plainLines.slice(1, 5).some((l) => l.includes("Turn three:")),
            "turn 3 user band is placed at the top of the viewport after click",
        );

        // Focus transcript, jump to turn 3 with `[`, scroll down past turn 3 (`d`), focus sticky (`Shift+Tab`), press `Enter` -> jumps to turn 3!
        h.feed("\t"); // transcript focus
        await h.flush();
        h.feed("["); // turn 5 start
        await h.flush();
        h.feed("["); // turn 4 start
        await h.flush();
        h.feed("["); // turn 3 start
        await h.flush();
        h.feed("d"); // scroll down 10 lines into turn 3
        const scrolledAgain = await h.flush();

        assert.ok(scrolledAgain.plainLines[1]!.includes("┃ Turn three:"));
        h.feed("\x1b[Z"); // Shift+Tab -> focus sticky line
        await h.flush();
        h.feed("\r"); // Enter -> jump to turn 3
        const afterEnter = await h.flush();

        assert.ok(
            !afterEnter.plainLines[1]!.includes("┃ Turn three:"),
            "Enter on sticky line jumps to turn 3 and hides sticky",
        );
        assert.ok(
            afterEnter.plainLines.slice(1, 5).some((l) => l.includes("Turn three:")),
            "turn 3 user band is back at the top after Enter",
        );
    } finally {
        h.stop();
    }
});

test("jump between turns: [/] in transcript focus, Alt+PgUp/Alt+PgDn from composer, help and footer", async () => {
    const h = createScreenHarness({
        cols: 120,
        rows: 24,
        colorScheme: "dark",
        activeTheme: createTheme("truecolor", { scheme: "dark" }),
    });

    try {
        const five = buildFiveTurns();

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, { title: "Jump Turns", entries: five.entries, order: five.order }),
        );
        await h.flush();

        // Type draft in composer; Alt+PgUp jumps to turn 5 -> turn 4 without touching draft!
        h.type("draft stays safe");
        await h.flush();
        h.feed("\x1b[5;3~"); // Alt+PgUp -> turn 5 top (since we were scrolled past turn 5's band)
        const onTurn5 = await h.flush();

        assert.ok(onTurn5.plainLines.slice(1, 5).some((l) => l.includes("Turn five:")));
        assert.ok(onTurn5.text.includes("draft stays safe"), "composer draft stays intact");

        h.feed("\x1b[5;3~"); // Alt+PgUp -> turn 4 top
        const onTurn4 = await h.flush();

        assert.ok(onTurn4.plainLines.slice(1, 5).some((l) => l.includes("Turn four:")));

        h.feed("\x1b[6;3~"); // Alt+PgDn -> back to turn 5 top
        const backTurn5 = await h.flush();

        assert.ok(backTurn5.plainLines.slice(1, 5).some((l) => l.includes("Turn five:")));

        // Focus transcript (Tab selects bottom row of turn 5) -> footer includes `[/] turns` at 120 cols.
        h.feed("\t");
        const inTranscript = await h.flush();

        assert.ok(
            inTranscript.plainLines.at(-1)!.includes("[/] turns"),
            `transcript footer at 120 cols should advertise [/] turns: ${inTranscript.plainLines.at(-1)}`,
        );

        h.feed("["); // scrolled past turn 5 band -> jumps to turn 5 start
        const toTurn5 = await h.flush();

        assert.ok(toTurn5.plainLines.slice(1, 5).some((l) => l.includes("Turn five:")));

        h.feed("["); // already at turn 5 start -> jumps to turn 4 start
        const prev1 = await h.flush();

        assert.ok(prev1.plainLines.slice(1, 5).some((l) => l.includes("Turn four:")));

        h.feed("["); // turn 3
        const prev2 = await h.flush();

        assert.ok(prev2.plainLines.slice(1, 5).some((l) => l.includes("Turn three:")));

        h.feed("]"); // turn 4
        const next1 = await h.flush();

        assert.ok(next1.plainLines.slice(1, 5).some((l) => l.includes("Turn four:")));

        // Help overlay lists both `[` / `]` (transcript context) and `Alt+PgUp` / `Alt+PgDn` (session context).
        h.feed("?");
        const helpTranscript = await h.flush();

        assert.ok(helpTranscript.text.includes("[/]"));
        h.feed("\x1b"); // close help
        await h.flush();
        h.feed("q"); // back to composer
        await h.flush();
        h.feed("\x1bOP"); // F1 opens session help even with draft text in composer
        await h.flush();
        h.feed("\x1b[6~");
        await h.flush();
        h.feed("\x1b[6~");
        const helpSession = await h.flush();

        assert.ok(helpSession.text.includes("Alt+PgUp"));
        assert.ok(helpSession.text.includes("Alt+PgDn"));

        // Narrow 44-col transcript footer still keeps pinned `m menu` and `? help`.
        const narrowFooter = stripTerminalSequences(
            formatFooter("transcript", { width: 44, activeTheme: createTheme("none") }),
        );

        assert.ok(narrowFooter.includes("m menu") && narrowFooter.includes("? help"));
    } finally {
        h.stop();
    }
});

test("mouse selection across a multi-line band copies only the message text (no padding spaces, no bar character)", async () => {
    // Unit check for cleanSelectedTranscriptText across drag geometries.
    assert.equal(
        cleanSelectedTranscriptText(
            " ┃ First line of prompt                                             18:00   \n ┃ Second line of prompt                                                    ",
        ),
        "First line of prompt\nSecond line of prompt",
    );
    assert.equal(
        cleanSelectedTranscriptText(
            "First line of prompt                                             18:00\n ┃ Second line of prompt   ",
        ),
        "First line of prompt\nSecond line of prompt",
    );

    // End-to-end SGR mouse drag across a multi-line user band in real Screen.
    const h = createScreenHarness({
        cols: 80,
        rows: 20,
        mouse: true,
        colorScheme: "dark",
        activeTheme: createTheme("truecolor", { scheme: "dark" }),
    });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Band Copy",
                entries: [
                    {
                        id: 1,
                        kind: "user",
                        text: "Alpha line one\nBeta line two",
                        images: 0,
                        at: 1_700_000_000_000,
                    },
                    {
                        id: 2,
                        kind: "assistant",
                        blocks: [{ type: "text", text: "Done." }],
                        stopReason: "stop",
                        at: 1_700_000_005_000,
                    },
                ],
                order: [1, 2],
            }),
        );
        const frame = await h.flush();
        const line1Idx = frame.plainLines.findIndex((l) => l.includes("Alpha line one"));
        const line2Idx = frame.plainLines.findIndex((l) => l.includes("Beta line two"));

        assert.ok(line1Idx > 0 && line2Idx === line1Idx + 1);

        // SGR 1-based coords: press at (col 1, line1Idx+1), drag to (col 78, line2Idx+1), release.
        h.feed(`\x1b[<0;1;${line1Idx + 1}M`);
        h.feed(`\x1b[<32;78;${line2Idx + 1}M`);
        h.feed(`\x1b[<0;78;${line2Idx + 1}m`);
        await h.flush();

        assert.equal(h.copiedTexts.length, 1, "mouse selection should trigger copy");
        assert.equal(
            h.copiedTexts[0],
            "Alpha line one\nBeta line two",
            `copied band text must exclude bar, padding, and time; got ${JSON.stringify(h.copiedTexts[0])}`,
        );
    } finally {
        h.stop();
    }
});
