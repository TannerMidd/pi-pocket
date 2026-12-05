/**
 * End-to-end and unit tests for calm session-view activity groups, short step descriptions,
 * blank-line prose rhythm, link discipline, one quiet status line, and folded streaming perf.
 */
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import test from "node:test";
import type { ClientBlock, ClientEntry } from "../src/server/projection.ts";
import { renderRow } from "../src/tui/entries.ts";
import { applyView } from "../src/tui/state.ts";
import { formatStatusStrip } from "../src/tui/status-bar.ts";
import { describeToolStep, shortenBashCommand } from "../src/tui/step-describe.ts";
import { transcript, transcriptParts } from "../src/tui/transcript-rows.ts";
import { createTheme } from "../src/tui/theme.ts";
import { TranscriptView } from "../src/tui/transcript.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

const webTurns = (await import(new URL("../web/turns.js", import.meta.url).href)) as {
    summarize(steps: readonly { block: ClientBlock }[], thinking?: boolean): string;
};

/** Build a realistic 45-call working turn modeled after a real multi-step session. */
function buildHeavyTurn(options: { working?: boolean } = {}): {
    entries: ClientEntry[];
    order: number[];
    live?: {
        busy: boolean;
        tools?: { callId: string; name: string; status: "running" | "done" }[];
    };
} {
    const entries: ClientEntry[] = [];
    let id = 1;
    let at = 1_700_000_000_000;

    entries.push({
        id: id++,
        kind: "user",
        text: "Polish the theme and verify the preview harness.",
        images: 0,
        at,
    });
    at += 1000;

    const addCallStep = (
        callId: string,
        name: string,
        args: Record<string, unknown>,
        result: { text: string; isError?: boolean; durationMs: number },
        thoughtText?: string,
    ) => {
        const blocks: ClientBlock[] = [
            { type: "thinking", text: thoughtText ?? "" },
            { type: "toolCall", id: callId, name, args },
        ];

        entries.push({
            id: id++,
            kind: "assistant",
            blocks,
            stopReason: "toolUse",
            at,
        });
        at += result.durationMs;
        entries.push({
            id: id++,
            kind: "toolResult",
            callId,
            name,
            text: result.text,
            isError: result.isError === true,
            at,
        });
        at += 200;
    };

    // Group 1: 18 calls (long piped bash, cd /tmp prefixes, read, 2 failures, empty thoughts + 1 real thought)
    addCallStep(
        "g1-1",
        "bash",
        {
            command:
                "cat /home/owner/.config/theme/sync; ls -la /srv/code/app; pacman -Ql app 2>/dev/null | grep -v '/$' | head -30",
        },
        {
            text: "cat: No such file or directory\nCommand exited with code 1",
            isError: true,
            durationMs: 4200,
        },
    );
    addCallStep(
        "g1-2",
        "bash",
        {
            command:
                "cd /tmp; curl -fsSL https://example.test/v1/docs/config-reference.json -o cfg.json 2>&1 | head -20",
        },
        { text: "downloaded cfg.json", durationMs: 3100 },
    );
    addCallStep(
        "g1-3",
        "read",
        { path: "/srv/code/app/config/themes/palette-reference.mdx" },
        { text: "# Palette\naccent = #7aa2f7", durationMs: 1400 },
        "Checking the palette keys.\nComparing accent and surface tokens.\nReady to patch.",
    );

    for (let i = 4; i <= 18; i++) {
        addCallStep(
            `g1-${i}`,
            "bash",
            {
                command: `cd /tmp; grep -n 'surface_${i}' /srv/code/app/src/theme.rs 2>&1 | head -60; echo done`,
            },
            {
                text: i === 11 ? "grep failed\nexit code: 2" : `match line ${i}`,
                isError: i === 11,
                durationMs: 2000,
            },
        );
    }

    // Mid-turn prose sentence from Pi
    entries.push({
        id: id++,
        kind: "assistant",
        blocks: [
            {
                type: "text",
                text: "Now I'll build a preview harness: a separate session with a copy of the config, rendered to HTML so I can inspect it.",
            },
        ],
        stopReason: "toolUse",
        at,
    });
    at += 1000;

    // Group 2: 27 more calls (total 45 calls across both groups: bash with heredoc, 3 browser calls, read, edit, 1 failure)
    addCallStep(
        "g2-1",
        "bash",
        {
            command:
                "cd /tmp/hp; cat > scene.sh <<'EOF'\n#!/bin/bash\n# Build preview scene\necho ready\nEOF",
        },
        { text: "wrote scene.sh", durationMs: 1800 },
    );
    addCallStep(
        "g2-2",
        "browser",
        { action: "viewport", viewport: "1440x900" },
        { text: "viewport set", durationMs: 900 },
    );
    addCallStep(
        "g2-3",
        "browser",
        { action: "navigate", url: "file:///tmp/hp/shot.html" },
        { text: "loaded", durationMs: 1200 },
    );
    addCallStep(
        "g2-4",
        "browser",
        { action: "screenshot" },
        { text: "saved shot.png", durationMs: 1100 },
        "Line 1 of analysis\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7",
    );

    const group2Total = options.working ? 26 : 27;

    for (let i = 5; i <= group2Total; i++) {
        addCallStep(
            `g2-${i}`,
            i === 15 ? "edit" : "bash",
            i === 15
                ? {
                      path: "/srv/code/app/src/ui/palette.rs",
                      edits: [{ oldText: "a", newText: "b" }],
                  }
                : {
                      command: `cd /tmp/hp; sed -n ${i},${i + 20}p /srv/code/app/src/panes.rs 2>&1 | head -40`,
                  },
            {
                text: i === 20 ? "UNIQUE_FAIL_NEEDLE_42\nCommand exited with code 1" : `ok ${i}`,
                isError: i === 20,
                durationMs: 1500,
            },
        );
    }

    if (options.working) {
        // Call #45 is currently running!
        entries.push({
            id: id++,
            kind: "assistant",
            blocks: [
                { type: "thinking", text: "" },
                {
                    type: "toolCall",
                    id: "g2-27",
                    name: "bash",
                    args: {
                        command:
                            "cd /tmp/hp; grep -n 'palette' /srv/code/app/src/ui/panes.rs 2>&1 | head -30",
                    },
                },
            ],
            stopReason: "toolUse",
            at,
        });

        return {
            entries,
            order: entries.map((e) => e.id),
            live: {
                busy: true,
                tools: [{ callId: "g2-27", name: "bash", status: "running" }],
            },
        };
    }

    // Final prose answer
    entries.push({
        id: id++,
        kind: "assistant",
        blocks: [
            {
                type: "text",
                text: "Updated the theme tokens and verified the preview output cleanly.",
            },
        ],
        stopReason: "stop",
        at,
    });

    return { entries, order: entries.map((e) => e.id) };
}

test("folded activity line text matches summarize() from web/turns.js and 45 calls fold to ~6-10 lines", async () => {
    const h = createScreenHarness({ cols: 120, rows: 40 });

    try {
        const heavy = buildHeavyTurn();

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Polish Theme",
                cwd: "/srv/code/app",
                entries: heavy.entries,
                order: heavy.order,
                agent: {
                    model: { provider: "anthropic", modelId: "claude-opus-5-5" },
                    modelName: "Claude Opus 5.5",
                    thinkingLevel: "high",
                    contextWindow: 200_000,
                    reasoning: true,
                },
                stats: { contextTokens: 14_000, cost: 0.77 },
            }),
        );
        const frame = await h.flush();

        // Verify folded summary wording matches web/turns.js summarize() directly.
        const view = h.live.state.view!;
        const rows = transcript(view, h.client.base);
        const groups = rows.filter((r) => r.kind === "activity");

        assert.equal(
            groups.length,
            2,
            "45 calls split by mid-turn prose become exactly 2 activity groups",
        );

        const g1Blocks: { block: ClientBlock }[] = groups[0]!.steps.map((step) =>
            step.kind === "thinking"
                ? { block: { type: "thinking", text: step.text } }
                : {
                      block: {
                          type: "toolCall",
                          id: step.callId,
                          name: step.name,
                          args: step.args,
                      },
                  },
        );
        const g2Blocks: { block: ClientBlock }[] = groups[1]!.steps.map((step) =>
            step.kind === "thinking"
                ? { block: { type: "thinking", text: step.text } }
                : {
                      block: {
                          type: "toolCall",
                          id: step.callId,
                          name: step.name,
                          args: step.args,
                      },
                  },
        );

        assert.equal(groups[0]!.summary, webTurns.summarize(g1Blocks, false));
        assert.equal(groups[1]!.summary, webTurns.summarize(g2Blocks, false));
        assert.equal(groups[0]!.failedCount, 2);
        assert.equal(groups[1]!.failedCount, 1);

        // Density check: whole 45-call turn transcript materializes to <= 12 lines (vs ~50+ before!).
        const tv = new TranscriptView();
        const parts = transcriptParts(view, h.client.base);

        tv.setParts(parts.committed, parts.live, parts.committedOverrides, parts.overrideVersion);
        const transcriptLines = tv.materializeLines(120);
        const nonBlankLines = transcriptLines.filter((line) => line.trim() !== "");

        assert.ok(
            nonBlankLines.length >= 5 && nonBlankLines.length <= 10,
            `expected 45-call turn to render in 5-10 non-blank transcript lines, got ${nonBlankLines.length}:\n${transcriptLines.map(stripTerminalSequences).join("\n")}`,
        );

        // Failed steps do NOT force groups open; both groups stay folded with failed count shown.
        assert.ok(frame.text.includes(`▸ ${groups[0]!.summary}`));
        assert.ok(frame.text.includes("2 failed"));
        assert.ok(frame.text.includes(`▸ ${groups[1]!.summary}`));
        assert.ok(frame.text.includes("1 failed"));

        // Prose stands out with blank lines above and below; empty thoughts never show; no web: link in folded transcript.
        const plainTranscript = transcriptLines.map(stripTerminalSequences);
        const midProseIdx = plainTranscript.findIndex((line) =>
            line.includes("Now I'll build a preview harness"),
        );

        assert.ok(midProseIdx > 0, "mid-turn prose must be visible");
        assert.equal(plainTranscript[midProseIdx - 1], "", "prose must have a blank line above");
        assert.equal(plainTranscript[midProseIdx + 1], "", "prose must have a blank line below");
        assert.ok(
            !plainTranscript.some((line) => line.includes("web:")),
            "folded transcript must never print web: links under browser calls",
        );
        assert.ok(
            !plainTranscript.some((line) => /^\s*▸\s*thought\b/i.test(line)),
            "empty thoughts must never appear in folded transcript",
        );
        // Footer keeps its one web link.
        assert.ok(
            frame.plainLines.at(-1)?.includes("web: https://pocket.example/s/1"),
            "footer keeps its single web link",
        );

        // Error color appears on `failed` ONLY when failedCount > 0.
        const colorTheme = createTheme("truecolor");
        const okGroupLine = renderRow({ ...groups[0]!, failedCount: 0 }, 100, {
            me: "Owner",
            multiplayer: false,
            selected: false,
            expanded: false,
            tick: 0,
            activeTheme: colorTheme,
        })[0]!;
        const errGroupLine = renderRow(groups[0]!, 100, {
            me: "Owner",
            multiplayer: false,
            selected: false,
            expanded: false,
            tick: 0,
            activeTheme: colorTheme,
        })[0]!;

        assert.ok(!stripTerminalSequences(okGroupLine).includes("failed"));
        assert.ok(errGroupLine.includes(colorTheme.danger("2 failed")));
    } finally {
        h.stop();
    }
});

test("live group shows quiet working mark, count so far, and ONLY the single current step; folds when done", async () => {
    const h = createScreenHarness({ cols: 100, rows: 30 });

    try {
        const working = buildHeavyTurn({ working: true });

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Live Work",
                entries: working.entries,
                order: working.order,
                live: working.live!,
            }),
        );
        const liveFrame = await h.flush();

        // Only the single currently running step (grep -n 'palette' ...) appears under the live group.
        assert.match(liveFrame.text, /▸ .*Ran 23 commands.*1 failed/);
        assert.match(liveFrame.text, /bash grep -n 'palette'/);
        assert.ok(
            !liveFrame.text.includes("scene.sh"),
            "finished steps must stay folded into the count",
        );
        assert.ok(
            !liveFrame.text.includes("browser viewport"),
            "finished browser steps must stay folded",
        );
        assert.ok(
            !liveFrame.plainLines.slice(1, -2).some((line) => line.includes("web:")),
            "live folded group must not show web: links",
        );

        // When step ends and final prose arrives, current step folds away cleanly.
        const done = buildHeavyTurn({ working: false });

        h.emitView(
            makeViewEvent(1, {
                title: "Live Work",
                entries: done.entries,
                order: done.order,
                live: { busy: false },
            }),
        );
        const doneFrame = await h.flush();

        assert.ok(
            !doneFrame.text.includes("bash grep -n 'palette'"),
            "once finished, current step folds into group count",
        );
        assert.ok(doneFrame.text.includes("Updated the theme tokens"));
    } finally {
        h.stop();
    }
});

test("open/close groups (Enter, →, ←, Alt+E), step detail on Enter, inline expand, links, and empty thoughts", async () => {
    const h = createScreenHarness({ cols: 110, rows: 36 });

    try {
        const entries: ClientEntry[] = [
            { id: 1, kind: "user", text: "Check theme", images: 0, at: 1000 },
            {
                id: 2,
                kind: "assistant",
                blocks: [
                    { type: "thinking", text: "" },
                    { type: "thinking", text: "   \n  " },
                    { type: "thinking", text: "", redacted: true },
                    {
                        type: "thinking",
                        text: "First thought line\nSecond thought line\nThird thought line",
                    },
                    {
                        type: "toolCall",
                        id: "c-bash",
                        name: "bash",
                        args: {
                            command:
                                "cd /tmp; grep -n 'accent' /srv/code/app/theme.rs 2>&1 | head -30; echo done",
                        },
                    },
                    {
                        type: "toolCall",
                        id: "c-browser",
                        name: "browser",
                        args: { action: "navigate", url: "file:///tmp/hp/shot.html" },
                    },
                ],
                stopReason: "toolUse",
                at: 2000,
            },
            {
                id: 3,
                kind: "toolResult",
                callId: "c-bash",
                name: "bash",
                text: "FULL_BASH_OUTPUT_LINE_99",
                isError: false,
                at: 4400,
            },
            {
                id: 4,
                kind: "toolResult",
                callId: "c-browser",
                name: "browser",
                text: "navigated ok",
                isError: false,
                at: 6200,
            },
            {
                id: 5,
                kind: "assistant",
                blocks: [{ type: "text", text: "All checked." }],
                stopReason: "stop",
                at: 7000,
            },
        ];

        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { entries, order: entries.map((e) => e.id) }));
        const folded = await h.flush();

        // Folded: 3 visible rows (user, activity, assistant). Empty thoughts never show; no web: link in body.
        assert.equal(folded.plainLines.filter((l) => l.includes("↗ web:")).length, 0);
        assert.ok(folded.text.includes("▸ Thought, ran 1 command, used the browser · 4.2s"));

        // Selection order when folded: Tab focuses transcript at last row (assistant "All checked."),
        // Up moves straight to the activity group, Up moves straight to user (skips folded steps!).
        h.feed("\t"); // assistant
        await h.flush();
        h.feed("k"); // activity group
        await h.flush();
        // Open group with Right arrow (`→`).
        h.feed("\x1b[C");
        const opened = await h.flush();

        assert.ok(opened.text.includes("▾ Thought, ran 1 command, used the browser · 4.2s"));
        // Inside open group: 1 thought with text (`thought · 3 lines`), NOT the 3 empty thoughts!
        const thoughtMatches = opened.plainLines.filter((l) => l.includes("thought"));

        assert.equal(
            thoughtMatches.length,
            1,
            "only the non-empty thought should show inside open group",
        );
        assert.match(thoughtMatches[0]!, /thought · 3 lines/);
        // Bash step shows shortened command without `cd /tmp;` or `2>&1 | head -30`.
        assert.match(opened.text, /✓ bash grep -n 'accent' \/srv\/code\/app\/theme\.rs · 2\.4s/);
        // Browser step shows action + target WITHOUT repeating `↗ web:` under steps (link stays in DetailOverlay & footer).
        assert.match(opened.text, /✓ browser navigate file:\/\/\/tmp\/hp\/shot\.html · 4\.2s/);
        assert.equal(
            opened.plainLines.filter((l) => l.includes("↗ web:")).length,
            0,
            "open group steps must not print repeated ↗ web: lines",
        );

        // Move down into steps: j -> thinking step, expand inline with `e`!
        h.feed("j");
        await h.flush();
        h.feed("e");
        const expandedThought = await h.flush();

        assert.ok(expandedThought.text.includes("Second thought line"));

        // Move down to bash step (`j`), expand inline with `e` -> shows full command & output inline!
        h.feed("j");
        await h.flush();
        h.feed("e");
        const inlineCall = await h.flush();

        assert.ok(inlineCall.text.includes("FULL_BASH_OUTPUT_LINE_99"));
        assert.ok(inlineCall.text.includes("head -30"), "inline expand shows full raw command arg");

        // Press `Enter` on bash step -> opens DetailOverlay with full command and output!
        h.feed("\r");
        const detail = await h.flush();

        assert.match(detail.text, /Detail: bash/);
        assert.ok(detail.text.includes("FULL_BASH_OUTPUT_LINE_99"));
        assert.ok(detail.text.includes("head -30"));

        // Close DetailOverlay (`Esc`), move down to browser step (`j`), press `Enter` -> detail view shows web link!
        h.feed("\x1b");
        await h.flush();
        h.feed("j");
        await h.flush();
        h.feed("\r");
        const browserDetail = await h.flush();

        assert.match(browserDetail.text, /Detail: browser/);
        assert.ok(browserDetail.text.includes("web: https://pocket.example/s/1"));

        // Close detail (`Esc`), press Left arrow (`←`) on step -> closes parent group and selects group header!
        h.feed("\x1b");
        await h.flush();
        h.feed("\x1b[D");
        const closed = await h.flush();

        assert.ok(closed.text.includes("▸ Thought, ran 1 command, used the browser"));
        assert.equal(closed.plainLines.filter((l) => l.includes("↗ web:")).length, 0);

        // Open and close with Alt+E (`\x1be`) too!
        h.feed("\x1be");
        const reopened = await h.flush();

        assert.ok(reopened.text.includes("▾ Thought, ran 1 command, used the browser"));
        h.feed("\x1be");
        const refolded = await h.flush();

        assert.ok(refolded.text.includes("▸ Thought, ran 1 command, used the browser"));
    } finally {
        h.stop();
    }
});

test("/find finds text inside a folded group, opens the group, and jumps straight to the matching step", async () => {
    const h = createScreenHarness({ cols: 100, rows: 30 });

    try {
        const heavy = buildHeavyTurn();

        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { entries: heavy.entries, order: heavy.order }));
        const initial = await h.flush();

        assert.ok(
            !initial.text.includes("UNIQUE_FAIL_NEEDLE_42"),
            "needle starts hidden inside folded group",
        );

        h.type("/find UNIQUE_FAIL_NEEDLE_42");
        h.feed("\r");
        const findOpen = await h.flush();

        assert.match(findOpen.text, /Find \(1 match\)/);
        assert.ok(findOpen.text.includes("UNIQUE_FAIL_NEEDLE_42"));

        // Press Enter to jump -> closes FindOverlay, opens Group 2, selects the failing bash step!
        h.feed("\r");
        const jumped = await h.flush();

        assert.ok(!jumped.text.includes("Find (1 match)"));
        assert.match(jumped.text, /▎\s+✗ bash sed -n 20,40p/);
        // Scrolling up to the top confirms Group 2's header is open (`▾`).
        h.feed("g");
        const top = await h.flush();

        assert.match(top.text, /▾ Ran 23 commands/);
    } finally {
        h.stop();
    }
});

test("one quiet status line: omits repeated model, gates mode: steer, and fits on one line at 44 cols", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Status Test",
                entries: [{ id: 1, kind: "user", text: "Go", images: 0 }],
                order: [1],
                live: { busy: true },
                agent: {
                    model: { provider: "anthropic", modelId: "claude-opus-5-5" },
                    modelName: "Claude Opus 5.5",
                    thinkingLevel: "high",
                    contextWindow: 200_000,
                    reasoning: true,
                },
                stats: { contextTokens: 14_000, cost: 0.77 },
            }),
        );
        const busyEmpty = await h.flush();

        // Header shows the model; status line does NOT repeat it, and `mode:` is hidden when composer & queue are empty!
        assert.ok(busyEmpty.plainLines[0]!.includes("Claude Opus 5.5"), "header shows model");
        const statusLines = busyEmpty.plainLines.slice(1).filter((l) => l.includes("working"));

        assert.equal(statusLines.length, 1);
        assert.ok(
            !statusLines[0]!.includes("Opus"),
            "status line must not repeat model from header",
        );
        assert.ok(statusLines[0]!.includes("ctx 7%"));
        assert.ok(statusLines[0]!.includes("$0.77"));
        assert.ok(
            !busyEmpty.text.includes("mode:"),
            "mode: steer must NOT show when busy with empty composer and no queue",
        );

        // Typing into the composer while busy reveals `mode: steer` on the SAME single status line.
        h.type("wait a sec");
        const busyTyped = await h.flush();
        const typedStatus = busyTyped.plainLines.slice(1).filter((l) => l.includes("working"));

        assert.equal(typedStatus.length, 1);
        assert.ok(
            typedStatus[0]!.includes("mode: steer"),
            "mode: steer shows on status line when typing while busy",
        );
        assert.equal(
            busyTyped.plainLines.filter((l) => l.includes("mode:")).length,
            1,
            "mode: lives on the single status line, not a second line",
        );

        // Clearing composer hides `mode:` again.
        h.feed("\x03"); // Ctrl+C clears composer
        const cleared = await h.flush();

        assert.ok(!cleared.text.includes("mode:"), "clearing composer hides mode: again");

        // Pressing Ctrl+T while busy shows `mode: queue` on the status line!
        h.feed("\x14");
        const cycled = await h.flush();

        assert.ok(cycled.text.includes("mode: queue"));

        // Queue while busy shows `mode:` even with empty composer and fresh run.
        h.emitView(
            makeViewEvent(1, {
                full: false,
                order: undefined,
                live: { busy: false },
                inbox: [],
            }),
        );
        await h.flush();
        h.emitView(
            makeViewEvent(1, {
                full: false,
                order: undefined,
                live: { busy: true },
                inbox: [{ id: 1, text: "queued item", mode: "steer" }],
            }),
        );
        const queuedBusy = await h.flush();

        assert.ok(
            queuedBusy.text.includes("mode: queue") || queuedBusy.text.includes("mode: steer"),
        );

        // Verify 44 columns fits on ONE line with `visibleWidth <= 44`.
        const narrow = formatStatusStrip(h.live.state, 44, {
            tick: 0,
            sendMode: "steer",
            showSendMode: true,
            activeTheme: createTheme("none"),
        });

        assert.ok(!narrow.includes("\n"));
        assert.ok(visibleWidth(narrow) <= 44, `44-col status line overflowed: ${narrow}`);
        assert.ok(narrow.includes("mode: steer"));
        assert.ok(narrow.includes("ctx 7%"));
    } finally {
        h.stop();
    }
});

test("short step descriptions, hostile command sanitization, NO_COLOR, and widths 40..200", () => {
    assert.equal(
        shortenBashCommand(
            "cd /tmp; export FOO=1; grep -n '^#' /srv/code/docs/conf.mdx 2>&1 | head -60; jq -r '.a' x.json",
        ),
        "grep -n '^#' /srv/code/docs/conf.mdx",
    );
    assert.equal(
        shortenBashCommand("cd /tmp/hp; cat > scene.sh <<'EOF'\n#!/bin/bash\necho hi\nEOF"),
        "cat scene.sh",
    );
    assert.ok(
        shortenBashCommand(
            "git clone -q --depth 1 --branch v0.9.5 https://example.test/org/very-long-repository-name-here.git target-dir 2>&1 | tail -2",
        ).length <= 60,
    );
    assert.equal(
        describeToolStep(
            "read",
            { path: "/home/owner/very/deeply/nested/workspace/src/session.ts" },
            30,
        ),
        "…/workspace/src/session.ts",
    );
    assert.equal(
        describeToolStep("browser", { action: "navigate", url: "file:///tmp/hp/shot.html" }),
        "navigate file:///tmp/hp/shot.html",
    );

    // Hostile command with ANSI, OSC 52, C1 control sequences, and huge unbroken token.
    const hostileCmd =
        "cd /tmp; \x1b]52;c;UFdO\x07\x9b31mrun\x1b[0m " + "A".repeat(200) + " 2>&1 | head -30";
    const safeDesc = describeToolStep("bash", { command: hostileCmd }, 60);

    assert.ok(!safeDesc.includes("\x1b"), "ESC must be stripped");
    assert.ok(!safeDesc.includes("\x9b"), "C1 CSI must be stripped");
    assert.ok(!safeDesc.includes("]52;"), "OSC 52 must be stripped");
    assert.ok(
        visibleWidth(safeDesc) <= 60,
        `hostile desc exceeded 60 cols: ${visibleWidth(safeDesc)}`,
    );

    // Check every width from 40 to 200 (sampled across key breakpoints) with NO_COLOR theme.
    const heavy = buildHeavyTurn({ working: true });
    const view = applyView(
        undefined,
        makeViewEvent(1, { entries: heavy.entries, order: heavy.order, live: heavy.live! }),
    )!;
    const rows = transcript(view, "https://pocket.example");
    const noColor = createTheme("none");

    for (const width of [40, 44, 60, 80, 120, 200]) {
        for (const row of rows) {
            const lines = renderRow(row, width, {
                me: "Owner",
                multiplayer: false,
                selected: false,
                expanded: false,
                tick: 1,
                activeTheme: noColor,
            });

            for (const line of lines) {
                assert.ok(
                    !/\x1b\[(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])[;m]/.test(line),
                    `NO_COLOR must emit no color escape codes: ${JSON.stringify(line)}`,
                );
                assert.ok(
                    visibleWidth(line) <= width,
                    `row ${row.kind} overflowed ${width} cols (${visibleWidth(line)}): ${line}`,
                );
            }
        }
    }
});

test("streaming a new step into a folded group keeps committed array stable and re-renders only that one row", () => {
    const entries: ClientEntry[] = [];
    const order: number[] = [];

    for (let i = 1; i <= 400; i++) {
        order.push(i);
        entries.push({ id: i, kind: "user", text: `Earlier message ${i}`, images: 0 });
    }

    order.push(401, 402);
    entries.push(
        {
            id: 401,
            kind: "assistant",
            blocks: [{ type: "toolCall", id: "c1", name: "bash", args: { command: "echo 1" } }],
            stopReason: "toolUse",
            at: 1000,
        },
        {
            id: 402,
            kind: "toolResult",
            callId: "c1",
            name: "bash",
            text: "1",
            isError: false,
            at: 1500,
        },
    );

    let view = applyView(undefined, makeViewEvent(1, { entries, order, live: { busy: true } }))!;
    const tv = new TranscriptView();

    tv.getViewport = () => ({ scrollTop: 0, viewportHeight: 24, followingEnd: true });
    const first = transcriptParts(view, "https://pocket.example");
    const baseCommitted = first.committed;

    tv.setParts(first.committed, first.live, first.committedOverrides, first.overrideVersion);
    tv.render(80);

    // Track map scans on committed history during folded-group streaming updates.
    let mapScans = 0;
    const origValues = view.entries.values.bind(view.entries);

    view.entries.values = function () {
        mapScans++;

        return origValues();
    };

    const baselineLineCount = tv.lineCount;

    // Stream 20 successive tool calls into the same folded trailing activity group via live.generation deltas.
    const liveBlocks: ClientBlock[] = [];

    for (let step = 1; step <= 20; step++) {
        liveBlocks.push({
            type: "toolCall",
            id: `live-${step}`,
            name: "bash",
            args: { command: `cd /tmp; echo step-${step} 2>&1 | head -1` },
        });
        view = applyView(
            view,
            makeViewEvent(1, {
                full: false,
                entries: [],
                order: undefined,
                live: {
                    busy: true,
                    generation: { attempt: 1, message: { blocks: [...liveBlocks] } },
                },
            }),
        )!;
        const parts = transcriptParts(view, "https://pocket.example");

        assert.strictEqual(
            parts.committed,
            baseCommitted,
            "streaming a new step into a folded group must keep committed array identity",
        );
        assert.equal(parts.committedOverrides.size, 1, "only the 1 active group row is overridden");
        assert.equal(parts.live.length, 0, "continuation steps fold into the trailing group");

        tv.setParts(parts.committed, parts.live, parts.committedOverrides, parts.overrideVersion);
        const lines = tv.render(80);

        // Height changes at most once (1 line -> 2 lines when current step appears), then stays constant across all 20 steps.
        assert.equal(
            tv.lineCount,
            baselineLineCount + 1,
            "folded group height stays fixed at 2 lines while steps stream",
        );
        const tail = [lines[lines.length - 2] ?? "", lines[lines.length - 1] ?? ""].map(
            stripTerminalSequences,
        );

        assert.match(tail[0]!, new RegExp(`Ran ${step + 1} commands`));
        assert.match(tail[1]!, new RegExp(`bash echo step-${step}`));
    }

    assert.equal(
        mapScans,
        0,
        "streaming steps into a folded group must do 0 full-history entry scans",
    );
});
