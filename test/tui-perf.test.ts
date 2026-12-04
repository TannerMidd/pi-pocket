import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { ClientEntry } from "../src/server/projection.ts";
import { applyView, type SessionView, transcriptParts, type ViewEvent } from "../src/tui/state.ts";
import { TranscriptView } from "../src/tui/transcript.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

function buildHistoryView(entryCount: number): SessionView {
    const entries: ClientEntry[] = [];
    const order: number[] = [];

    for (let i = 1; i <= entryCount; i++) {
        order.push(i);

        if (i % 2 === 1) {
            entries.push({
                id: i,
                kind: "user",
                text: `Question ${i}: check module ${i % 17} and report status.`,
                images: 0,
            });
        } else {
            entries.push({
                id: i,
                kind: "assistant",
                blocks: [
                    {
                        type: "text",
                        text: `Answer ${i}: inspected **module ${i % 17}** and verified \`ok\`.`,
                    },
                ],
            });
        }
    }

    const initial: ViewEvent = {
        full: true,
        conversation: { id: 1, title: `History ${entryCount}`, cwd: "/tmp/bench" },
        entries,
        order,
        live: {
            busy: true,
            generation: {
                attempt: 1,
                message: { blocks: [{ type: "text", text: "Starting reply.\n\n" }] },
            },
        },
        approvals: [],
    };

    const view = applyView(undefined, initial);

    assert.ok(view !== null);

    return view;
}

function measureStreamingUpdates(
    entryCount: number,
    updates = 30,
    width = 44,
    viewportHeight = 24,
): { avgMs: number; totalMs: number; lineCount: number } {
    let view = buildHistoryView(entryCount);
    const tv = new TranscriptView();

    tv.getViewport = () => ({ scrollTop: 0, viewportHeight, followingEnd: true });

    // Initial render warms the visible viewport window.
    const firstParts = transcriptParts(view, "https://pocket.example");

    tv.setParts(firstParts.committed, firstParts.live);
    const initialLines = tv.render(width);
    const initialBottom = Math.max(0, initialLines.length - viewportHeight);

    for (let i = initialBottom; i < initialLines.length; i++) {
        void initialLines[i];
    }

    const baseEntriesRef = view.entries;
    const baseOrderRef = view.order;
    const baseCommittedRef = firstParts.committed;
    let liveLen = "Starting reply.\n\n".length;
    const t0 = performance.now();

    for (let step = 1; step <= updates; step++) {
        const chunk =
            step % 10 === 0 ? `\n\nParagraph ${step}: streamed status update.\n` : ` token${step}`;
        const nextView = applyView(view, {
            full: false,
            conversation: { id: 1, title: `History ${entryCount}`, cwd: "/tmp/bench" },
            entries: [],
            live: {
                busy: true,
                generation: {
                    attempt: 1,
                    message: {
                        keep: 0,
                        blocks: [{ type: "text", from: liveLen, text: chunk }],
                    },
                },
            },
            approvals: [],
        });

        assert.ok(nextView !== null);
        // Finding 20 invariant: live-only events must keep entries Map & order identity.
        assert.strictEqual(nextView.entries, baseEntriesRef);
        assert.strictEqual(nextView.order, baseOrderRef);
        liveLen += chunk.length;
        view = nextView;

        const parts = transcriptParts(view, "https://pocket.example");

        // Finding 20 invariant: committed rows array & row objects must keep identity on live-only updates.
        assert.strictEqual(parts.committed, baseCommittedRef);

        tv.setParts(parts.committed, parts.live);
        const lines = tv.render(width);
        const start = Math.max(0, lines.length - viewportHeight);

        for (let i = start; i < lines.length; i++) {
            void lines[i];
        }
    }

    const totalMs = performance.now() - t0;

    return { avgMs: totalMs / updates, totalMs, lineCount: tv.lineCount };
}

test("finding 20: streaming live-only updates stay O(live + viewport) at 500, 5,000, and 20,000 entries", () => {
    // Warm up JIT briefly before measuring.
    measureStreamingUpdates(200, 5);

    const r500 = measureStreamingUpdates(500, 30);
    const r5k = measureStreamingUpdates(5_000, 30);
    const r20k = measureStreamingUpdates(20_000, 30);

    console.log(
        `[finding 20 benchmark @ 44 cols, 30 live-only updates] ` +
            `500: ${r500.avgMs.toFixed(3)}ms/upd (${r500.totalMs.toFixed(1)}ms) | ` +
            `5,000: ${r5k.avgMs.toFixed(3)}ms/upd (${r5k.totalMs.toFixed(1)}ms) | ` +
            `20,000: ${r20k.avgMs.toFixed(3)}ms/upd (${r20k.totalMs.toFixed(1)}ms)`,
    );

    assert.ok(
        r20k.avgMs < 5,
        `expected <5ms per streaming update at 20,000 entries, got ${r20k.avgMs.toFixed(3)}ms`,
    );
    assert.ok(
        r20k.avgMs < Math.max(2.5, r500.avgMs * 6),
        `streaming time grew too much with 40x history (500=${r500.avgMs.toFixed(3)}ms, 20k=${r20k.avgMs.toFixed(3)}ms)`,
    );
});

test("finding 20: rapid live-only SSE bursts coalesce draws cleanly in Screen", async () => {
    const h = createScreenHarness({ cols: 44, rows: 20 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Stream Burst",
                busy: true,
                live: {
                    busy: true,
                    generation: {
                        attempt: 1,
                        message: { blocks: [{ type: "text", text: "Hello" }] },
                    },
                },
            }),
        );
        await h.flush();

        // Emit 15 live-only token deltas synchronously in a single burst.
        let len = 5;

        for (let i = 1; i <= 15; i++) {
            const delta = ` w${i}`;

            h.emitView(
                makeViewEvent(1, {
                    full: false,
                    entries: [],
                    order: undefined,
                    busy: true,
                    live: {
                        busy: true,
                        generation: {
                            attempt: 1,
                            message: {
                                keep: 0,
                                blocks: [{ type: "text", from: len, text: delta }],
                            },
                        },
                    },
                }),
            );
            len += delta.length;
        }

        const frame = await h.flush();

        assert.match(frame.text, /Hello w1 [\s\S]*w15/);
    } finally {
        h.stop();
    }
});
