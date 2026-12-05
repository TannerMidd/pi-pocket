// Unit tests for pure TUI controller, key routing, action helpers, and Rex bridge helpers extracted in Part C.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    formatApprovalFlash,
    formatSessionSummaryFlash,
    matchModelQuery,
} from "../src/tui/builtin-commands.ts";
import { stripSenderPrefix } from "../src/tui/composer-strips.ts";
import { renderNoticeRow, renderUserRow } from "../src/tui/entries.ts";
import { truncate, wrapIndented } from "../src/tui/format.ts";
import {
    canTriggerQuestionHelp,
    type KeyRouteContext,
    nextFocusTarget,
    routeScreenKey,
} from "../src/tui/key-router.ts";
import type { LiveState, ModelSummary } from "../src/tui/live-types.ts";
import { frameBox, HelpOverlay } from "../src/tui/overlays.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
    deriveStatusStripOptions,
    formatPeopleSummary,
    windowTitle,
} from "../src/tui/rex-bridge.ts";
import {
    fullEntryIdsToFetch,
    resolveLocalAttachPath,
    shouldLoadEarlier,
    userHistoryMessages,
} from "../src/tui/local-attach.ts";
import { applyView, type Approval, type SessionView } from "../src/tui/state.ts";
import type { Row } from "../src/tui/row-helpers.ts";

function makeView(overrides: Partial<SessionView> = {}): SessionView {
    const base = applyView(undefined, {
        full: true,
        conversation: { id: 7, title: "Checkout v2", cwd: "/home/demo/dev/shop-web" },
        order: [1, 2, 3, 4],
        entries: [
            { id: 3, kind: "user", text: "first msg", from: "Owner", images: 0 },
            { id: 4, kind: "user", text: "guest msg", from: "Maya", images: 0 },
        ],
        live: { busy: false },
        approvals: [],
        inbox: [],
        held: [],
        subagents: [],
        viewers: ["Owner"],
        plan: { on: false },
        agent: {
            cwd: "/home/demo/dev/shop-web",
            model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
            modelName: "Claude Sonnet 4.6",
            thinkingLevel: "medium",
            levels: ["off", "low", "medium", "high"],
            contextWindow: 200_000,
        },
        stats: { contextTokens: 50_000, cost: 0.42 },
    })!;

    return { ...base, ...overrides };
}

function makeLiveState(overrides: Partial<LiveState> = {}): LiveState {
    return {
        connection: "open",
        me: { id: "u1", name: "Owner", role: "owner" },
        users: [],
        models: [],
        server: { home: "/home/demo" },
        folderFavorites: [],
        sessions: [
            {
                id: 7,
                title: "Checkout v2",
                cwd: "/home/demo/dev/shop-web",
                createdAt: 1,
                updatedAt: 2,
                background: 2,
            },
        ],
        sessionsLoaded: true,
        session: 7,
        view: makeView(),
        viewPersonId: "u1",
        presence: [
            { id: "u1", name: "Owner", role: "owner", tabs: 1, typing: "pi" },
            { id: "u2", name: "Maya", role: "guest", tabs: 1, typing: "pi" },
            { id: "u3", name: "Leo", role: "viewer", tabs: 1, away: true },
        ],
        runningShells: [],
        seenAt: new Map(),
        sinceServer: 0,
        missing: undefined,
        signIn: false,
        error: undefined,
        reconnectAttempt: 0,
        ...overrides,
    };
}

function makeRouteCtx(overrides: Partial<KeyRouteContext> = {}): {
    ctx: KeyRouteContext;
    calls: string[];
} {
    const calls: string[] = [];
    const ctx: KeyRouteContext = {
        mode: "session",
        overlayOpen: false,
        focus: "composer",
        pickerFilter: "",
        composerText: "",
        composerAttachments: 0,
        composerAutocompleteOpen: false,
        hasWaitingCard: false,
        hasTranscriptRows: true,
        hasTranscriptSelection: false,
        busy: false,
        markSeen: () => calls.push("markSeen"),
        closeTopOverlay: () => calls.push("closeTopOverlay"),
        clearComposer: () => calls.push("clearComposer"),
        quit: () => calls.push("quit"),
        openHelp: () => calls.push("openHelp"),
        showPicker: () => calls.push("showPicker"),
        openNewSession: () => calls.push("openNewSession"),
        scheduleLoadEarlier: () => calls.push("scheduleLoadEarlier"),
        selectPrev: () => calls.push("selectPrev"),
        selectNext: () => calls.push("selectNext"),
        toggleSelectedOrLatest: () => calls.push("toggleSelectedOrLatest"),
        openSubagents: () => calls.push("openSubagents"),
        openBackground: () => calls.push("openBackground"),
        showPeople: () => calls.push("showPeople"),
        openModelPicker: () => calls.push("openModelPicker"),
        openQueue: () => calls.push("openQueue"),
        cycleSendMode: () => calls.push("cycleSendMode"),
        openAttach: () => calls.push("openAttach"),
        removeLastAttachment: () => {
            calls.push("removeLastAttachment");

            return true;
        },
        applyFocus: (next) => calls.push(`focus:${next.target}`),
        clearTranscriptSelection: () => calls.push("clearTranscriptSelection"),
        stopRun: () => calls.push("stopRun"),
        ...overrides,
    };

    return { ctx, calls };
}

test("key-router: Tab cycles focus cleanly across composer, waiting card, and transcript", () => {
    assert.deepEqual(nextFocusTarget("composer", true, true), {
        target: "card",
        selectLastRow: false,
        clearSelection: false,
    });
    assert.deepEqual(nextFocusTarget("card", true, true), {
        target: "transcript",
        selectLastRow: true,
        clearSelection: false,
    });
    assert.deepEqual(nextFocusTarget("card", true, false), {
        target: "composer",
        selectLastRow: false,
        clearSelection: false,
    });
    assert.deepEqual(nextFocusTarget("composer", false, true), {
        target: "transcript",
        selectLastRow: true,
        clearSelection: false,
    });
    assert.deepEqual(nextFocusTarget("transcript", false, true), {
        target: "composer",
        selectLastRow: false,
        clearSelection: true,
    });
});

test("key-router: ? help trigger respects active text input and filter", () => {
    assert.equal(canTriggerQuestionHelp("picker", "", "composer", ""), true);
    assert.equal(canTriggerQuestionHelp("picker", "shop", "composer", ""), false);
    assert.equal(canTriggerQuestionHelp("session", "", "composer", ""), true);
    assert.equal(canTriggerQuestionHelp("session", "", "composer", "hello"), false);
    assert.equal(canTriggerQuestionHelp("session", "", "transcript", "draft"), true);
    assert.equal(canTriggerQuestionHelp("session", "", "card", ""), false);
});

test("key-router: routes Ctrl+C, Escape, Tab, and session shortcuts deterministically", () => {
    // Ctrl+C clears non-empty composer instead of quitting.
    const a = makeRouteCtx({ composerText: "draft" });

    assert.deepEqual(routeScreenKey("\x03", a.ctx), { consume: true });
    assert.deepEqual(a.calls, ["markSeen", "clearComposer"]);

    // Ctrl+C closes an open overlay before clearing or quitting.
    const b = makeRouteCtx({ overlayOpen: true, composerText: "draft" });

    assert.deepEqual(routeScreenKey("\x03", b.ctx), { consume: true });
    assert.deepEqual(b.calls, ["markSeen", "closeTopOverlay"]);

    // Tab passes through when autocomplete popup is visible.
    const c = makeRouteCtx({ composerAutocompleteOpen: true });

    assert.equal(routeScreenKey("\t", c.ctx), undefined);
    assert.deepEqual(c.calls, ["markSeen"]);

    // Escape stops Pi when busy and no transcript row is selected.
    const d = makeRouteCtx({ busy: true });

    assert.deepEqual(routeScreenKey("\x1b", d.ctx), { consume: true });
    assert.deepEqual(d.calls, ["markSeen", "stopRun"]);

    // Escape clears selection first before stopping.
    const e = makeRouteCtx({ busy: true, hasTranscriptSelection: true });

    assert.deepEqual(routeScreenKey("\x1b", e.ctx), { consume: true });
    assert.deepEqual(e.calls, ["markSeen", "clearTranscriptSelection"]);
});

test("session-controller: shouldLoadEarlier gates on mode, dedup, unloaded entries, and top proximity", () => {
    const view = makeView(); // order: [1, 2, 3, 4], loaded: 3, 4 -> loadedFrom = 2 -> before = 3

    assert.equal(shouldLoadEarlier("picker", view, undefined, 0, -1), undefined);
    assert.equal(shouldLoadEarlier("session", view, 7, 0, -1), undefined);
    // Not near top and nothing selected (-1) -> must NOT eagerly load!
    assert.equal(shouldLoadEarlier("session", view, undefined, 50, -1), undefined);
    // Near top -> returns first loaded entry id (3)
    assert.equal(shouldLoadEarlier("session", view, undefined, 4, -1), 3);
    // Selecting near top -> returns 3 even if scrollTop > 6
    assert.equal(shouldLoadEarlier("session", view, undefined, 40, 2), 3);
});

test("session-controller: fullEntryIdsToFetch, resolveLocalAttachPath, and userHistoryMessages", () => {
    const partialCall: Row = {
        kind: "call",
        key: "1:c:a",
        callId: "a",
        entryId: 10,
        resultEntryId: 11,
        name: "bash",
        summary: "ls",
        state: "done",
        args: {},
        argsClipped: { command: 500 },
        resultClipped: 4000,
    };

    assert.deepEqual(fullEntryIdsToFetch(partialCall), [10, 11]);
    assert.equal(
        resolveLocalAttachPath("~/notes.md", "/work/repo", "/home/demo"),
        "/home/demo/notes.md",
    );
    assert.equal(
        resolveLocalAttachPath("src/app.ts", "/work/repo", "/home/demo"),
        "/work/repo/src/app.ts",
    );
    assert.deepEqual(userHistoryMessages(makeView(), "Owner"), ["first msg"]);
});

test("rex-bridge: windowTitle, deriveStatusStripOptions, and formatPeopleSummary", () => {
    const state = makeLiveState();

    assert.equal(windowTitle("picker", state), "π Pi Pocket");
    assert.equal(windowTitle("session", state), "π Checkout v2");

    const strip = deriveStatusStripOptions(state, 3);

    assert.equal(strip.tick, 3);
    assert.equal(strip.backgroundCount, 2);
    assert.equal(strip.peopleCount, 3);
    assert.equal(strip.typingText, "Maya typing…");

    assert.equal(formatPeopleSummary(state), "Here (3): Owner (typing), Maya (typing), Leo (away)");
});

test("actions: matchModelQuery, formatSessionSummaryFlash, and formatApprovalFlash", () => {
    const models: ModelSummary[] = [
        {
            provider: "anthropic",
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            contextWindow: 200_000,
            reasoning: true,
            images: true,
            levels: ["off", "low", "medium", "high"],
        },
        {
            provider: "openai",
            id: "gpt-5",
            name: "GPT-5",
            contextWindow: 128_000,
            reasoning: true,
            images: true,
            levels: ["off", "high"],
        },
    ];

    assert.equal(matchModelQuery(models, "gpt-5").length, 1);
    assert.equal(matchModelQuery(models, "anthropic sonnet").length, 1);
    assert.equal(matchModelQuery(models, "   ").length, 0);

    assert.equal(
        formatSessionSummaryFlash(makeView(), "/home/demo"),
        "Claude Sonnet 4.6 · ctx 25% of 200k · $0.42 · ~/dev/shop-web",
    );

    const perm: Approval = { id: "a1", tool: "bash", subject: "rm", reason: "risky" };
    const form: Approval = {
        id: "a2",
        tool: "ask",
        subject: "Q",
        reason: "Q",
        form: { title: "Ask", fields: [], submit: "Send" },
    };

    assert.equal(formatApprovalFlash(perm, true), "Allowed.");
    assert.equal(formatApprovalFlash(perm, false), "Declined.");
    assert.equal(formatApprovalFlash(form, true), "Answered.");
});

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("narrow polish: HelpOverlay preserves hanging indents at 38 and 72 cols", () => {
    const help = new HelpOverlay(() => {});

    for (const width of [38, 72]) {
        const lines = help.render(width).map(stripAnsi);

        for (const line of lines) {
            assert.ok(visibleWidth(line) <= width, `width ${width} overflow: ${line}`);
        }

        // Wrapped descriptions must stay indented inside the box borders (`│   ...` narrow, `│   ...` wide).
        const wrappedCont = lines.find(
            (line) => line.includes("and transcript") && !line.includes("Switch focus"),
        );

        assert.ok(wrappedCont !== undefined, `expected wrapped description at width ${width}`);
        assert.match(
            wrappedCont!,
            width >= 60 ? /^│\s{12,}/ : /^│\s{3,}/,
            `wrapped help description lost its indent at width ${width}: ${wrappedCont}`,
        );
    }
});

test("narrow polish: frameBox priority footers, single-glyph ellipsis, indented notices, and scrollbar margin", () => {
    assert.equal(stripAnsi(truncate("abcdefghijkl", 8)), "abcdefg…");
    assert.deepEqual(wrapIndented("alpha beta gamma delta", "  · ", "    ", 16), [
        "  · alpha beta",
        "    gamma delta",
    ]);
    assert.equal(stripSenderPrefix("[from: Owner] Hello world"), "Hello world");

    const box = frameBox("New session", ["body"], 37, [
        "Enter create",
        "Esc cancel",
        "Tab complete",
        "↑↓ pick",
    ]).map(stripAnsi);
    const footerLine = box.at(-2)!;

    assert.ok(footerLine.includes("Enter create · Esc cancel"));
    assert.ok(!footerLine.includes("..."), `footer should not clip with ...: ${footerLine}`);

    const notice = renderNoticeRow(
        {
            kind: "note",
            key: "earlier:banner",
            text: "138 earlier entries not loaded (scroll up / PgUp to load)",
        },
        44,
        { selected: false, expanded: false },
    ).map(stripAnsi);

    assert.ok(notice.length >= 2);
    assert.ok(notice[1]!.startsWith("    "), `continuation line should be indented: ${notice[1]}`);

    const userLines = renderUserRow(
        { kind: "user", key: "u1", entryId: 1, text: "hello", at: Date.now() },
        80,
        { me: "Owner", multiplayer: false, selected: false },
    ).map(stripAnsi);

    assert.ok(
        visibleWidth(userLines[1]!) <= 79,
        "user row timestamp should leave 1 col for scrollbar",
    );
});
