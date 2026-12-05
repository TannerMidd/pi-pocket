/**
 * Round 5 Part D contract & performance tests:
 * - VirtualLineSource / asReadonlyLineArray adapter contract (no accidental full materialization on indexed reads)
 * - ScrollableList O(viewport) item formatting (5,000 items formats only visible window, not all items)
 * - FindOverlay match caching across redraws & navigation
 * - SubagentTranscriptOverlay reusing TranscriptView line source
 */
import { type Component, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import test from "node:test";
import { configureEditorKeybindings } from "../src/tui/composer-slots.ts";
import { FindOverlay } from "../src/tui/find-overlay.ts";
import { ScrollableList } from "../src/tui/list-view.ts";
import type { Row } from "../src/tui/row-helpers.ts";
import { SubagentTranscriptOverlay } from "../src/tui/subagents-overlay.ts";
import {
    asReadonlyLineArray,
    PagingScrollView,
    type VirtualLineSource,
} from "../src/tui/transcript-virtual.ts";
import { TranscriptView } from "../src/tui/transcript.ts";
import {
    createScreenHarness,
    FakePocketClient,
    FakeTerminal,
    makeViewEvent,
} from "./tui-e2e-harness.ts";

test("Part D: asReadonlyLineArray honors length, indexing, slice, iteration, and never calls materialize on reads", () => {
    let materializeCalls = 0;
    const requested: number[] = [];
    const source: VirtualLineSource = {
        length: 1000,
        lineAt(index) {
            requested.push(index);

            return index >= 0 && index < 1000 ? `line-${index}` : undefined;
        },
        slice(start = 0, end = 1000) {
            const out: string[] = [];

            for (let i = start; i < end; i++) {
                out.push(this.lineAt(i) ?? "");
            }

            return out;
        },
        materialize() {
            materializeCalls++;

            return Array.from({ length: 1000 }, (_, i) => `line-${i}`);
        },
    };
    const arr = asReadonlyLineArray(source);

    assert.equal(arr.length, 1000);
    assert.equal(arr[0], "line-0");
    assert.equal(arr[999], "line-999");
    assert.equal(arr[1000], undefined);
    assert.deepEqual(arr.slice(10, 13), ["line-10", "line-11", "line-12"]);
    assert.equal(materializeCalls, 0);
    assert.equal(requested.length, 6);

    const view = new TranscriptView();
    const rows: Row[] = Array.from({ length: 200 }, (_, i) => ({
        kind: "note",
        key: `n:${i}`,
        text: `Row ${i}`,
    }));

    view.setParts(rows, []);
    const all = view.materializeLines(80);

    assert.equal(all.length, 200);
    assert.match(all[0]!, /Row 0/);
    assert.match(all[199]!, /Row 199/);
});

test("Part D: ScrollableList renders only visible items instead of formatting all 5,000 items", () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({ id: `id-${i}`, label: `Item ${i}` }));
    const list = new ScrollableList<{ id: string; label: string }>();
    let formatCalls = 0;

    const first = list.render(items, {
        getId: (item) => item.id,
        maxLines: 12,
        renderItem: (item, selected) => {
            formatCalls++;

            return [`${selected ? ">" : " "} ${item.label}`];
        },
    });

    assert.equal(first.lines.length, 12);
    assert.ok(
        formatCalls < 40,
        `expected O(viewport) formatting, got ${formatCalls} renderItem calls`,
    );

    // Jump to the bottom and ensure formatting remains O(viewport).
    list.handleNavigation("\x1b[F", items, (item) => item.id);
    formatCalls = 0;
    const end = list.render(items, {
        getId: (item) => item.id,
        maxLines: 12,
        renderItem: (item, selected) => {
            formatCalls++;

            return [`${selected ? ">" : " "} ${item.label}`];
        },
    });

    assert.equal(end.lines.length, 12);
    assert.ok(end.lines.some((line) => line.includes("Item 4999")));
    assert.ok(formatCalls < 40, `expected O(viewport) formatting at end, got ${formatCalls} calls`);
});

test("Part D: FindOverlay caches matches across redraws and cursor navigation", () => {
    let textReads = 0;
    const rows: Row[] = Array.from({ length: 200 }, (_, i) => {
        const row = {
            kind: "note" as const,
            key: `k:${i}`,
            get text() {
                textReads++;

                return i % 10 === 0 ? `needle entry ${i}` : `plain entry ${i}`;
            },
        };

        return row as Row;
    });

    const overlay = new FindOverlay({
        getRows: () => rows,
        initialQuery: "needle",
        onJump: () => {},
        onClose: () => {},
        onRender: () => {},
        maxHeight: () => 10,
    });

    overlay.render(80);
    const readsAfterFirstRender = textReads;

    // Repeated renders and down-arrow navigation with unchanged rows/query must reuse cached matches.
    overlay.handleInput("\x1b[B");
    overlay.render(80);
    overlay.handleInput("\x1b[B");
    overlay.render(80);

    // Only the visible list rows formatted for display should read text; full-list rescan would add 400+ reads.
    assert.ok(
        textReads - readsAfterFirstRender < 60,
        `expected cached matches without rescanning all 200 rows; delta=${textReads - readsAfterFirstRender}`,
    );
});

test("Part D: SubagentTranscriptOverlay reuses TranscriptView and scrolls without re-rendering full history", async () => {
    const client = new FakePocketClient();
    const viewer = new SubagentTranscriptOverlay({
        client,
        agent: {
            conversationId: 77,
            name: "Worker",
            busy: false,
            waiting: false,
            reporting: false,
        },
        onOpenSession: () => {},
        onClose: () => {},
        onRender: () => {},
        maxHeight: () => 8,
    });

    await new Promise((r) => setImmediate(r));
    client.emit({
        event: "hello",
        data: { user: { id: "u1", name: "Alex", role: "owner" }, users: [] },
    });
    const entries = Array.from({ length: 150 }, (_, i) => ({
        kind: "note" as const,
        id: i + 1,
        name: "sys",
        text: `subagent line ${i + 1}`,
    }));

    client.emit({
        event: "view",
        data: makeViewEvent(77, { entries, order: entries.map((e) => e.id) }),
    });

    const frameBottom = viewer.render(80).join("\n");

    assert.match(frameBottom, /subagent line 150/);
    assert.doesNotMatch(frameBottom, /subagent line 1\b/);

    viewer.handleInput("g");
    const frameTop = viewer.render(80).join("\n");

    assert.match(frameTop, /subagent line 1\b/);
    viewer.dispose();
});

test("pi-tui line-source contract: TuiAltScreen and PagingScrollView only use supported array ops and stay O(viewport)", async () => {
    configureEditorKeybindings();
    const supportedProps = new Set<string | symbol>(["length", "slice", Symbol.iterator]);
    const unsupportedAccessed: string[] = [];
    let materializeCalls = 0;
    let lineAtCalls = 0;
    const totalLines = 10_000;

    const source: VirtualLineSource = {
        length: totalLines,
        lineAt(index) {
            lineAtCalls++;

            return index >= 0 && index < totalLines ? `virtual-line-${index}` : undefined;
        },
        slice(start = 0, end = totalLines) {
            const out: string[] = [];

            for (let i = start; i < end; i++) {
                out.push(this.lineAt(i) ?? "");
            }

            return out;
        },
        materialize() {
            materializeCalls++;

            return Array.from({ length: totalLines }, (_, i) => `virtual-line-${i}`);
        },
    };

    const guarded = new Proxy(asReadonlyLineArray(source), {
        get(target, prop, receiver) {
            const isIndex =
                typeof prop === "string" &&
                Number.isInteger(Number(prop)) &&
                Number(prop) >= 0 &&
                String(Number(prop)) === prop;

            if (!isIndex && !supportedProps.has(prop)) {
                unsupportedAccessed.push(String(prop));
            }

            return Reflect.get(target, prop, receiver);
        },
    });

    const child: Component = {
        render: () => guarded,
        invalidate() {},
    };
    const scroll = new PagingScrollView(child, {
        follow: "end",
        primary: true,
        overscroll: "chain",
        scrollbar: "auto",
    });
    const terminal = new FakeTerminal(80, 20);
    const tui = new TuiAltScreen(terminal, true, undefined, {
        mouse: true,
        copyOnSelect: false,
    });

    tui.setLayoutRoot(
        new VStack([{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 }]),
    );
    tui.start();

    try {
        const settle = async () => {
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
        };

        await settle();

        // Exercise scrolling, jump to top/end, resize, and unbound prompt-jump / search keys.
        terminal.feed("\x1b[5~"); // PgUp
        terminal.feed("\x1b[6~"); // PgDn
        terminal.feed("\x1b[1;5H"); // Ctrl+Home
        terminal.feed("\x1b[1;5F"); // Ctrl+End
        terminal.feed("\x1b[1;6A"); // Ctrl+Shift+Up (must stay unbound — no full scan)
        terminal.feed("\x1b[1;6B"); // Ctrl+Shift+Down (must stay unbound — no full scan)
        terminal.feed("\x1b[70;6u"); // Kitty Ctrl+Shift+F (unbound from pi-tui's full-scan search)
        terminal.resize(60, 16);
        await settle();

        assert.deepEqual(
            unsupportedAccessed,
            [],
            `pi-tui accessed unsupported array properties on asReadonlyLineArray: ${unsupportedAccessed.join(", ")}`,
        );
        assert.equal(
            materializeCalls,
            0,
            "pi-tui must never materialize all lines during render/scroll/navigation",
        );
        assert.ok(
            lineAtCalls < 500,
            `expected O(viewport) line reads across 10,000 lines, got ${lineAtCalls}`,
        );
    } finally {
        tui.stop({ preserveScreen: true });
    }
});

test("Ctrl+Shift+F opens pocket-tui FindOverlay and Ctrl+Shift+Up/Down do not trigger pi-tui prompt scan", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Search Routing",
                order: [1, 2],
                entries: [
                    { id: 1, kind: "user", text: "first needle token", images: 0 },
                    {
                        id: 2,
                        kind: "assistant",
                        blocks: [{ type: "text", text: "second response" }],
                        stopReason: "stop",
                    },
                ],
            }),
        );
        await h.flush();

        // Ctrl+Shift+Up and Ctrl+Shift+Down are unbound from pi-tui's prompt jump.
        h.feed("\x1b[1;6A");
        h.feed("\x1b[1;6B");
        await h.flush();
        assert.equal(h.screen.overlays.open, false);

        // Ctrl+Shift+F routes to pocket-tui's FindOverlay (not pi-tui's built-in search).
        h.feed("\x1b[70;6u");
        const findFrame = await h.flush();

        assert.equal(h.screen.overlays.open, true);
        assert.ok(h.screen.overlays.topComponent instanceof FindOverlay);
        assert.match(findFrame.text, /Find in transcript/);
    } finally {
        h.stop();
    }
});
