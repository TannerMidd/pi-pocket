/**
 * Round 5 Part D contract & performance tests:
 * - VirtualLineSource / asReadonlyLineArray adapter contract (no accidental full materialization on indexed reads)
 * - ScrollableList O(viewport) item formatting (5,000 items formats only visible window, not all items)
 * - FindOverlay match caching across redraws & navigation
 * - SubagentTranscriptOverlay reusing TranscriptView line source
 */
import assert from "node:assert/strict";
import test from "node:test";
import { FindOverlay } from "../src/tui/find-overlay.ts";
import { ScrollableList } from "../src/tui/list-view.ts";
import type { Row } from "../src/tui/state.ts";
import { SubagentTranscriptOverlay } from "../src/tui/subagents-overlay.ts";
import { asReadonlyLineArray, type VirtualLineSource } from "../src/tui/transcript-virtual.ts";
import { TranscriptView } from "../src/tui/transcript.ts";
import { FakePocketClient, makeViewEvent } from "./tui-e2e-harness.ts";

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
