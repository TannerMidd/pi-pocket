// Pure UI unit tests for pocket-tui: theme color modes, header & status strip truncation at 40 and 120 columns,
// key-binding table & footer hints, Markdown rendering, folded/expanded thinking & tool-call rows, and overlays.
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    allSlashCommands,
    extractAtMention,
    parseShellCommand,
    parseSlashCommand,
    PocketAutocompleteProvider,
} from "../src/tui/commands.ts";
import { formatComposerChips } from "../src/tui/composer-strips.ts";
import { renderRow } from "../src/tui/entries.ts";
import {
    ago,
    fitSegments,
    formatCost,
    formatDuration,
    formatTokens,
    linkifyUrls,
    shortFolder,
    shortModelName,
} from "../src/tui/format.ts";
import { formatHeader } from "../src/tui/header.ts";
import { footerHints, helpBindings } from "../src/tui/keys.ts";
import { isSessionUnread, type ModelSummary, type SessionSummary } from "../src/tui/live-types.ts";
import { groupModels, ModelPickerOverlay } from "../src/tui/model-picker.ts";
import { buildFolderChoices } from "../src/tui/new-session.ts";
import { HelpOverlay } from "../src/tui/overlays.ts";
import { QueueOverlay } from "../src/tui/queue-overlay.ts";
import {
    dayBucket,
    filterSessions,
    groupSessions,
    sessionVisualState,
    todayStart,
} from "../src/tui/picker-model.ts";
import { Picker } from "../src/tui/picker.ts";
import { applyView, type ViewEvent } from "../src/tui/state.ts";
import { rowCopyText } from "../src/tui/row-helpers.ts";
import { transcript } from "../src/tui/transcript-rows.ts";
import { formatFooter, formatStatusStrip } from "../src/tui/status-bar.ts";
import { SubagentsOverlay, subagentState } from "../src/tui/subagents-overlay.ts";
import { createTheme, detectColorMode } from "../src/tui/theme.ts";
import { TranscriptView } from "../src/tui/transcript.ts";

const BASE = "http://127.0.0.1:8899";

function sampleView(extra: Partial<ViewEvent> = {}) {
    return applyView(undefined, {
        full: true,
        conversation: {
            id: 12,
            title: "Refactor authentication middleware",
            cwd: "/home/alice/work/pi-pocket/tools/worktrees/pocket-tui",
        },
        entries: [
            { id: 1, kind: "user", text: "Check the tests", images: 0, at: 1_700_000_000_000 },
            {
                id: 2,
                kind: "assistant",
                blocks: [
                    { type: "thinking", text: "Let me inspect the test suite.\nLine two." },
                    {
                        type: "toolCall",
                        id: "c1",
                        name: "bash",
                        args: { command: "npm test" },
                    },
                    {
                        type: "text",
                        text: "# Summary\n\nAll **tests** pass:\n\n```ts\nconst ok = true;\n```\n\n| Suite | Pass |\n| --- | --- |\n| TUI | yes |\n",
                    },
                ],
                stopReason: "stop",
                at: 1_700_000_001_000,
            },
            {
                id: 3,
                kind: "toolResult",
                callId: "c1",
                name: "bash",
                text: "pass 21\nfail 0",
                isError: false,
                at: 1_700_000_003_400,
            },
        ],
        order: [1, 2, 3],
        live: { busy: false },
        agent: {
            model: { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" },
            modelName: "Claude Sonnet 4.5",
            thinkingLevel: "high",
            contextWindow: 200_000,
            reasoning: true,
            levels: ["off", "low", "medium", "high"],
        },
        stats: {
            cost: 0.42,
            contextTokens: 84_000,
        },
        branch: { branch: "feat/rex-tui" },
        approvals: [],
        viewers: ["Alice", "Bob"],
        inbox: [{ id: 99, text: "Follow up later", mode: "followUp" }],
        ...extra,
    })!;
}

test("theme detects truecolor, 256-color fallback, and NO_COLOR cleanly", () => {
    assert.equal(detectColorMode({ COLORTERM: "truecolor" }), "truecolor");
    assert.equal(detectColorMode({ COLORTERM: "24bit" }), "truecolor");
    assert.equal(detectColorMode({}), "256color");
    assert.equal(detectColorMode({ COLORTERM: "truecolor", NO_COLOR: "1" }), "none");
    assert.equal(detectColorMode({ COLORTERM: "truecolor", NO_COLOR: "" }), "truecolor");

    const tc = createTheme("truecolor");
    const c256 = createTheme("256color");
    const none = createTheme("none");

    assert.match(tc.accent("hi"), /\x1b\[38;2;86;130;227mhi\x1b\[39m/);
    assert.match(c256.accent("hi"), /\x1b\[38;5;\d+mhi\x1b\[39m/);
    assert.equal(none.accent("hi"), "hi");
    assert.equal(none.chip("Sonnet"), "[Sonnet]");
});

test("formatting helpers shorten paths, models, durations, tokens, and costs", () => {
    assert.equal(
        shortFolder("/home/alice/work/projects/pocket-tui", 16, "/home/alice"),
        "~/…/pocket-tui",
    );
    assert.equal(shortModelName("claude-sonnet-4-5-20250929"), "sonnet-4-5");
    assert.equal(formatDuration(350), "350ms");
    assert.equal(formatDuration(2400), "2.4s");
    assert.equal(formatDuration(72_000), "1m12s");
    assert.equal(formatCost(0.004), "$0.004");
    assert.equal(formatCost(1.5), "$1.50");
    assert.equal(formatTokens(200_000), "200k");
    assert.equal(ago(Date.now() - 120_000), "2m");
    assert.equal(fitSegments(["one", "two", "three"], " · ", 10), "one · two");
});

test("header and status strip fit cleanly at both 40 columns and 120 columns", () => {
    const view = sampleView();
    const state = {
        connection: "open" as const,
        signIn: false,
        error: undefined,
        me: { id: "u1", name: "Alice", role: "owner" },
        session: 12,
        missing: undefined,
        view,
    };
    const none = createTheme("none");

    for (const width of [40, 44, 120]) {
        const header = formatHeader("session", state, width, none);

        assert.equal(visibleWidth(header), width, `header fits exactly at ${width}`);
        assert.ok(stripTerminalSequences(header).includes("π"));

        const strip = formatStatusStrip(state, width, { tick: 0, activeTheme: none });

        assert.ok(visibleWidth(strip) <= width, `status strip fits within ${width}`);
        assert.ok(stripTerminalSequences(strip).includes("ready"));

        const footer = formatFooter("session", {
            busy: false,
            webUrl: `${BASE}/s/12`,
            width,
            activeTheme: none,
        });

        assert.ok(visibleWidth(footer) <= width, `footer fits within ${width}`);
    }

    const wideHeader = stripTerminalSequences(formatHeader("session", state, 120, none));

    assert.ok(wideHeader.includes("feat/rex-tui"), "wide header includes git branch");
    assert.ok(wideHeader.includes("Claude Sonnet 4.5"), "wide header includes model");

    const wideStrip = stripTerminalSequences(
        formatStatusStrip(state, 120, { tick: 0, activeTheme: none }),
    );

    assert.ok(wideStrip.includes("ctx 42%"), "wide status strip shows context %");
    assert.ok(wideStrip.includes("$0.42"), "wide status strip shows cost");
    assert.ok(wideStrip.includes("1 queued"), "wide status strip shows queued count");
    assert.ok(wideStrip.includes("2 here"), "wide status strip shows people count");
});

test("key table drives both footer hints and help overlay cleanly at narrow widths", () => {
    const narrow = footerHints("session", { busy: false, maxWidth: 40 });

    assert.ok(visibleWidth(narrow) <= 40);
    assert.ok(narrow.includes("Enter send"));

    const busy = footerHints("session", { busy: true, maxWidth: 80 });

    assert.ok(busy.includes("Esc stop"));
    assert.ok(!busy.includes("Enter send"));
    assert.ok(helpBindings("transcript").some((binding) => binding.key === "c"));

    const help = new HelpOverlay(() => {});
    const lines = help.render(42);

    assert.ok(lines.length > 5);

    for (const line of lines) {
        assert.ok(
            visibleWidth(line) <= 42,
            `help line fits 42 cols: ${stripTerminalSequences(line)}`,
        );
    }
});

test("transcript renderers draw Markdown, folded/expanded thinking, and tool calls with duration", () => {
    const view = sampleView();
    const rows = transcript(view, BASE);
    const none = createTheme("none");

    const group = rows.find((row) => row.kind === "activity")!;

    assert.equal(group.kind, "activity");
    assert.equal(group.summary, "Thought, ran 1 command");
    assert.equal(group.durationMs, 2400);

    const foldedGroup = renderRow(group, 80, {
        me: "Alice",
        multiplayer: false,
        selected: false,
        expanded: false,
        tick: 0,
        activeTheme: none,
    });

    assert.equal(foldedGroup.length, 1);
    assert.match(stripTerminalSequences(foldedGroup[0]!), /▸ Thought, ran 1 command · 2\.4s/);

    const thinking = group.steps.find((step) => step.kind === "thinking")!;
    const foldedThinking = renderRow(thinking, 60, {
        me: "Alice",
        multiplayer: false,
        selected: false,
        expanded: false,
        tick: 0,
        activeTheme: none,
    });

    assert.equal(foldedThinking.length, 1);
    assert.match(stripTerminalSequences(foldedThinking[0]!), /thought · 2 lines/);

    const openThinking = renderRow(thinking, 60, {
        me: "Alice",
        multiplayer: false,
        selected: true,
        expanded: true,
        tick: 0,
        activeTheme: none,
    });

    assert.ok(openThinking.some((line) => line.includes("Let me inspect the test suite.")));

    const call = group.steps.find((step) => step.kind === "call")!;

    assert.equal(call.kind, "call");
    assert.equal(call.durationMs, 2400);

    const foldedCall = renderRow(call, 80, {
        me: "Alice",
        multiplayer: false,
        selected: false,
        expanded: false,
        tick: 0,
        activeTheme: none,
    });

    assert.equal(foldedCall.length, 1);
    assert.match(stripTerminalSequences(foldedCall[0]!), /bash npm test · 2\.4s/);

    const openCall = renderRow(call, 80, {
        me: "Alice",
        multiplayer: false,
        selected: false,
        expanded: true,
        tick: 0,
        activeTheme: none,
    });

    assert.ok(openCall.some((line) => line.includes("command=npm test")));
    assert.ok(openCall.some((line) => line.includes("pass 21")));
    assert.ok(rowCopyText(call).includes("pass 21"));

    const assistant = rows.find((row) => row.kind === "assistant")!;
    const mdLines = renderRow(assistant, 44, {
        me: "Alice",
        multiplayer: false,
        selected: false,
        expanded: false,
        tick: 0,
        activeTheme: none,
    });

    assert.ok(mdLines.some((line) => line.includes("Summary")));
    assert.ok(mdLines.some((line) => line.includes("const ok = true;")));

    for (const line of mdLines) {
        assert.ok(
            visibleWidth(line) <= 44,
            `markdown fits 44 cols: ${stripTerminalSequences(line)}`,
        );
    }
});

test("session picker supports fuzzy filter, Recent/Folders grouping, archived toggle, and states", () => {
    const now = new Date("2026-12-03T18:00:00Z").getTime();
    const start = todayStart(now);
    const sessions: SessionSummary[] = [
        {
            id: 1,
            title: "Build dashboard",
            cwd: "/work/web",
            createdAt: start - 40 * 86_400_000,
            updatedAt: start - 40 * 86_400_000,
            failed: true,
        },
        {
            id: 2,
            title: "Fix authentication",
            cwd: "/work/api",
            createdAt: start + 1000,
            updatedAt: start + 5000,
            busy: true,
        },
        {
            id: 3,
            title: "Deploy release",
            cwd: "/work/web",
            createdAt: start - 86_400_000 + 1000,
            updatedAt: start - 86_400_000 + 2000,
            endedAt: start + 10_000,
        },
        {
            id: 4,
            title: "Old spike",
            cwd: "/work/api",
            createdAt: start,
            updatedAt: start + 2000,
            archived: true,
        },
    ];

    assert.equal(dayBucket(start + 100, start), "Today");
    assert.equal(dayBucket(start - 100, start), "Yesterday");
    assert.equal(dayBucket(start - 40 * 86_400_000, start), "Earlier");

    // Empty filter hides archived unless asked; fuzzy filter finds non-contiguous letters.
    assert.deepEqual(
        filterSessions(sessions, "", false).map((s) => s.id),
        [2, 3, 1],
    );
    assert.deepEqual(
        filterSessions(sessions, "", true).map((s) => s.id),
        [2, 4, 3, 1],
    );
    assert.deepEqual(
        filterSessions(sessions, "fxauth").map((s) => s.id),
        [2],
    );

    const byRecent = groupSessions(filterSessions(sessions, ""), "recent", now);

    assert.deepEqual(
        byRecent.map((group) => group.label),
        ["Today", "Yesterday", "Earlier"],
    );

    const byFolder = groupSessions(filterSessions(sessions, ""), "folder", now);

    assert.deepEqual(
        byFolder.map((group) => group.label),
        ["/work/api", "/work/web"],
    );

    // States and unread badge.
    const seen = new Map<number, number>([[3, start + 1000]]);

    assert.equal(isSessionUnread(sessions[2]!, seen, start), true);
    assert.equal(sessionVisualState(sessions[2]!, true).state, "done");
    assert.equal(sessionVisualState(sessions[1]!, false).state, "working");
    assert.equal(sessionVisualState(sessions[0]!, false).state, "failed");
    assert.equal(sessionVisualState({ ...sessions[0]!, waiting: true }, false).state, "waiting");
    assert.equal(
        sessionVisualState({ ...sessions[0]!, limited: now + 60_000 }, false).state,
        "limited",
    );

    // Picker renders cleanly at 40 columns.
    const picker = new Picker();

    picker.sessions = sessions;
    picker.loaded = true;
    picker.height = () => 24;

    for (const line of picker.render(40)) {
        assert.ok(visibleWidth(line) <= 40, `picker fits 40 cols: ${stripTerminalSequences(line)}`);
    }

    const choices = buildFolderChoices({
        favorites: ["/work/fav"],
        recent: ["/work/fav", "/work/recent"],
        currentCwd: "/work/current",
    });

    assert.deepEqual(
        choices.map((choice) => [choice.group, choice.path]),
        [
            ["current", "/work/current"],
            ["favorite", "/work/fav"],
            ["recent", "/work/recent"],
        ],
    );
});

test("slash commands, ! / !! shell commands, @ mentions, model picker, queue, and composer chips", async () => {
    const cmds = allSlashCommands({
        extensions: ["pocket-plan"],
        extensionCommands: [
            { id: "ext:deploy", name: "deploy", args: "<env>", description: "Deploy app" },
        ],
        prompts: [{ name: "review", description: "Code review template" }],
    });

    assert.equal(parseSlashCommand("/model sonnet", cmds)?.command.name, "model");
    assert.equal(parseSlashCommand("/model sonnet", cmds)?.arg, "sonnet");
    assert.equal(parseSlashCommand("/deploy prod", cmds)?.command.extensionId, "ext:deploy");
    assert.equal(parseSlashCommand("/review", cmds)?.command.source, "prompt");
    assert.equal(parseSlashCommand("/etc/hosts", cmds), null);

    assert.deepEqual(parseShellCommand("!git status"), { command: "git status", context: true });
    assert.deepEqual(parseShellCommand("!!ls -la"), { command: "ls -la", context: false });
    assert.equal(parseShellCommand("hello"), null);
    assert.equal(extractAtMention("check @src/tui", 14), "@src/tui");

    const ac = new PocketAutocompleteProvider(
        () => cmds,
        async () => ["src/tui/main.ts", "src/tui/screen.ts", "README.md"],
    );
    const acSlash = await ac.getSuggestions(["/dep"], 0, 4, {
        signal: new AbortController().signal,
    });

    assert.equal(acSlash?.items[0]?.value, "deploy");

    const acFiles = await ac.getSuggestions(["look at @scr"], 0, 12, {
        signal: new AbortController().signal,
    });

    assert.equal(acFiles?.items[0]?.value, "@src/tui/screen.ts");

    const models: ModelSummary[] = [
        {
            provider: "anthropic",
            id: "claude-sonnet-4-5",
            name: "Claude Sonnet 4.5",
            contextWindow: 200_000,
            reasoning: true,
            images: true,
            levels: ["off", "low", "high"],
            scoped: true,
        },
        {
            provider: "openai",
            id: "gpt-5",
            name: "GPT-5",
            contextWindow: 128_000,
            reasoning: false,
            images: true,
            levels: ["off"],
        },
    ];

    assert.equal(groupModels(models, "", true).length, 1);
    assert.equal(groupModels(models, "", false).length, 2);

    const picker = new ModelPickerOverlay({
        models,
        currentModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
        currentThinking: "high",
        onSelect: () => {},
        onCancel: () => {},
        onRender: () => {},
    });

    for (const line of picker.render(42)) {
        assert.ok(visibleWidth(line) <= 42);
    }

    const queue = new QueueOverlay(
        () => [
            { kind: "queued", item: { id: 1, text: "Check logs", mode: "steer" } },
            { kind: "held", item: { key: "h1", text: "Hold this", mode: "followUp" } },
        ],
        {
            onEditQueued: () => {},
            onWithdrawQueued: () => {},
            onMoveQueued: () => {},
            onEditHeld: () => {},
            onDropHeld: () => {},
            onSendAllHeld: () => {},
            onClose: () => {},
            onRender: () => {},
        },
    );

    for (const line of queue.render(42)) {
        assert.ok(visibleWidth(line) <= 42);
    }

    const chips = formatComposerChips({
        attachments: [{ id: "a1", name: "notes.txt", mime: "text/plain", size: 12, path: "/x" }],
        busy: true,
        sendMode: "followUp",
    });

    assert.equal(chips.length, 1);
    assert.ok(stripTerminalSequences(chips[0]!).includes("notes.txt"));

    const busyStatus = stripTerminalSequences(
        formatStatusStrip(
            {
                connection: "open",
                signIn: false,
                error: undefined,
                missing: undefined,
                view: sampleView({ live: { busy: true } }),
            },
            80,
            { tick: 0, sendMode: "followUp", showSendMode: true, activeTheme: createTheme("none") },
        ),
    );

    assert.ok(busyStatus.includes("mode: queue"));
});

test("transcript view caches frames in O(1) across repeated renders with thousands of entries", () => {
    const tv = new TranscriptView();
    const rows = Array.from({ length: 1500 }, (_, i) =>
        i % 2 === 0
            ? { kind: "user" as const, key: `u${i}`, entryId: i + 1, text: `Prompt ${i}` }
            : {
                  kind: "assistant" as const,
                  key: `a${i}`,
                  entryId: i + 1,
                  text: `Answer ${i}`,
                  live: false,
              },
    );

    tv.setParts(rows, []);
    const first = tv.render(80);
    const second = tv.render(80);

    // Exact same array reference returned in O(1) when nothing changed.
    assert.strictEqual(first, second);
    assert.ok(first.length >= 3000);

    // Resizing re-renders cleanly for the new width.
    const narrow = tv.render(40);

    assert.notStrictEqual(narrow, first);

    for (const line of narrow.slice(0, 40)) {
        assert.ok(visibleWidth(line) <= 40);
    }
});

test("subagents overlay, background count, and typing indicators render cleanly at 42 and 120 cols", () => {
    const subagents = [
        {
            name: "researcher",
            conversationId: 21,
            busy: true,
            asked: "Check API endpoints",
            runsOn: { name: "Sonnet 4.5" },
        },
        {
            name: "tester",
            conversationId: 22,
            busy: false,
            waiting: true,
            asked: "Run migration",
        },
        {
            name: "linter",
            conversationId: 23,
            busy: false,
            failed: true,
            error: "Lint failed",
        },
    ];

    assert.equal(subagentState(subagents[0]!).kind, "working");
    assert.equal(subagentState(subagents[1]!).kind, "waiting");
    assert.equal(subagentState(subagents[2]!).kind, "failed");

    const overlay = new SubagentsOverlay({
        getSubagents: () => subagents,
        onOpen: () => {},
        onClose: () => {},
        onRender: () => {},
    });

    for (const width of [42, 90]) {
        for (const line of overlay.render(width)) {
            assert.ok(visibleWidth(line) <= width);
        }
    }

    const view = sampleView();
    const strip = stripTerminalSequences(
        formatStatusStrip(
            { connection: "open", signIn: false, error: undefined, missing: undefined, view },
            120,
            {
                tick: 0,
                backgroundCount: 2,
                subagentCount: 1,
                typingText: "Bob typing…",
                activeTheme: createTheme("none"),
            },
        ),
    );

    assert.ok(strip.includes("1 sub"));
    assert.ok(strip.includes("2 bg"));
    assert.ok(strip.includes("Bob typing…"));

    const linked = linkifyUrls("See https://example.com/docs.");

    assert.ok(
        linked.includes(
            "\x1b]8;;https://example.com/docs\x1b\\https://example.com/docs\x1b]8;;\x1b\\.",
        ),
    );
    assert.equal(linkifyUrls("no links here"), "no links here");
});
