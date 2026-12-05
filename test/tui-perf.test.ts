import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { ClientEntry } from "../src/server/projection.ts";
import { applyView, type SessionView, type ViewEvent } from "../src/tui/state.ts";
import { transcriptParts } from "../src/tui/transcript-rows.ts";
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

test("finding 20: rapid live-only SSE bursts coalesce draws cleanly in Screen with seeded history", async () => {
    const h = createScreenHarness({ cols: 44, rows: 20 });

    try {
        h.start(1);
        h.emitHello();
        const seededEntries: ClientEntry[] = [];
        const seededOrder: number[] = [];

        for (let i = 1; i <= 40; i++) {
            seededOrder.push(i);
            seededEntries.push({ id: i, kind: "user", text: `Seeded history #${i}`, images: 0 });
        }

        h.emitView(
            makeViewEvent(1, {
                title: "Stream Burst",
                entries: seededEntries,
                order: seededOrder,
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

        const baseEntriesRef = h.live.state.view!.entries;
        const baseOrderRef = h.live.state.view!.order;
        let renderCalls = 0;
        const origRequestRender = h.screen.tui.requestRender.bind(h.screen.tui);

        h.screen.tui.requestRender = ((force?: boolean) => {
            renderCalls++;

            return origRequestRender(force);
        }) as typeof h.screen.tui.requestRender;

        // Emit 15 live-only token deltas synchronously in a single burst (no `order` property).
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

        assert.strictEqual(
            h.live.state.view!.entries,
            baseEntriesRef,
            "live-only delta burst must preserve entries Map identity",
        );
        assert.strictEqual(
            h.live.state.view!.order,
            baseOrderRef,
            "live-only delta burst must preserve order array identity",
        );
        assert.ok(
            renderCalls <= 3,
            `expected microtask coalescing to schedule <=3 renders for 15 burst events, got ${renderCalls}`,
        );
        assert.match(frame.text, /Hello w1 [\s\S]*w15/);
    } finally {
        h.stop();
    }
});

test("finding 52: changing open tool-call output and tracked shells stay O(1) with 20,000-entry history", async () => {
    const buildOpenCallView = (entryCount: number): { entries: ClientEntry[]; order: number[] } => {
        const entries: ClientEntry[] = [];
        const order: number[] = [];

        for (let i = 1; i < entryCount; i++) {
            order.push(i);
            entries.push({ id: i, kind: "user", text: `History entry ${i}`, images: 0 });
        }

        order.push(entryCount);
        entries.push({
            id: entryCount,
            kind: "assistant",
            blocks: [{ type: "toolCall", id: "open-call-1", name: "bash", args: { cmd: "run" } }],
        });

        return { entries, order };
    };

    const measureOpenCall = (entryCount: number): { avgMs: number } => {
        const { entries, order } = buildOpenCallView(entryCount);
        let view = applyView(undefined, {
            full: true,
            conversation: { id: 1, title: "Tool Bench", cwd: "/tmp" },
            entries,
            order,
            live: {
                busy: true,
                tools: [
                    { callId: "open-call-1", name: "bash", status: "running", output: "line 0" },
                ],
            },
            approvals: [],
        })!;
        const tv = new TranscriptView();

        tv.getViewport = () => ({ scrollTop: 0, viewportHeight: 24, followingEnd: true });
        const init = transcriptParts(view, "https://pocket.example");

        tv.setParts(init.committed, init.live, init.committedOverrides, init.overrideVersion);
        tv.render(44);
        const baseCommittedRef = init.committed;

        const t0 = performance.now();

        for (let step = 1; step <= 30; step++) {
            view = applyView(view, {
                full: false,
                conversation: { id: 1, title: "Tool Bench", cwd: "/tmp" },
                entries: [],
                live: {
                    busy: true,
                    tools: [
                        {
                            callId: "open-call-1",
                            name: "bash",
                            status: "running",
                            output: `line ${step}`,
                        },
                    ],
                },
                approvals: [],
            })!;
            const parts = transcriptParts(view, "https://pocket.example");

            assert.strictEqual(
                parts.committed,
                baseCommittedRef,
                "open tool output update must keep committed array identity (sparse override)",
            );
            tv.setParts(
                parts.committed,
                parts.live,
                parts.committedOverrides,
                parts.overrideVersion,
            );
            const lines = tv.render(44);
            const start = Math.max(0, lines.length - 24);

            for (let i = start; i < lines.length; i++) {
                void lines[i];
            }
        }

        return { avgMs: (performance.now() - t0) / 30 };
    };

    measureOpenCall(200);
    const tool500 = measureOpenCall(500);
    const tool20k = measureOpenCall(20_000);

    console.log(
        `[finding 52 tool-output @ 44 cols, 30 updates] 500: ${tool500.avgMs.toFixed(3)}ms/upd | 20,000: ${tool20k.avgMs.toFixed(3)}ms/upd`,
    );
    assert.ok(
        tool20k.avgMs < 2.5,
        `expected <2.5ms/upd for changing tool output at 20,000 entries, got ${tool20k.avgMs.toFixed(3)}ms`,
    );

    // Tracked shell path: 0 full-history scans on unrelated live deltas!
    const h = createScreenHarness({ cols: 44, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        const entries: ClientEntry[] = [];
        const order: number[] = [];

        for (let i = 1; i <= 5_000; i++) {
            order.push(i);
            entries.push({ id: i, kind: "user", text: `Msg ${i}`, images: 0 });
        }

        h.emitView(
            makeViewEvent(1, {
                title: "Shell Perf",
                entries,
                order,
                busy: true,
                live: {
                    busy: true,
                    generation: { attempt: 1, message: { blocks: [{ type: "text", text: "A" }] } },
                },
            }),
        );
        await h.flush();

        h.live.trackRunningShell({
            sessionId: 1,
            taskId: 777,
            command: "sleep 30",
            context: true,
        });
        await h.flush();

        let mapValueVisits = 0;
        const origValues = h.live.state.view!.entries.values.bind(h.live.state.view!.entries);

        h.live.state.view!.entries.values = function () {
            mapValueVisits++;

            return origValues();
        };

        for (let step = 1; step <= 30; step++) {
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
                                blocks: [{ type: "text", from: step, text: "x" }],
                            },
                        },
                    },
                }),
            );
        }

        await h.flush();
        assert.equal(
            mapValueVisits,
            0,
            `tracked shell must do 0 full-history entry scans on live deltas (got ${mapValueVisits})`,
        );
    } finally {
        h.stop();
    }
});
