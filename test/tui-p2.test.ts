import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { formatRowDetailLines } from "../src/tui/detail-overlay.ts";
import { findTranscriptMatches } from "../src/tui/find-overlay.ts";
import { parseKeyOverrides } from "../src/tui/keys.ts";
import { NonTtyLineReader } from "../src/tui/cli-auth.ts";
import { ModelPickerOverlay } from "../src/tui/model-picker.ts";
import { resumeArgv } from "../src/tui/rex.ts";
import { copyToClipboard, detectClipboardPolicy } from "../src/tui/rex-bridge.ts";
import { EventParser } from "../src/tui/sse.ts";
import { applyView } from "../src/tui/state.ts";
import type { Row } from "../src/tui/row-helpers.ts";
import { transcript } from "../src/tui/transcript-rows.ts";
import { extractProbeLeftover } from "../src/tui/terminal.ts";
import { TranscriptView } from "../src/tui/transcript.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

test("finding 29: copy policy defaults to terminal over SSH, honors off, caps size, and reports copy requested for OSC 52", async () => {
    assert.equal(detectClipboardPolicy({ SSH_CONNECTION: "1.2.3.4 1 2 3" }), "terminal");
    assert.equal(detectClipboardPolicy({}), "both");
    assert.equal(detectClipboardPolicy({ POCKET_TUI_CLIPBOARD: "off" }), "off");

    const writes: string[] = [];
    const offRes = await copyToClipboard("secret", {
        policy: "off",
        write: (d) => writes.push(d),
        native: false,
    });

    assert.equal(offRes.ok, false);
    assert.equal(offRes.status, "disabled");
    assert.equal(writes.length, 0);

    const oscRes = await copyToClipboard("x".repeat(200), {
        policy: "terminal",
        maxBytes: 64,
        write: (d) => writes.push(d),
        native: false,
    });

    assert.equal(oscRes.ok, true);
    assert.equal(oscRes.status, "requested");
    assert.equal(oscRes.truncated, true);
    assert.match(oscRes.message, /Copy requested/i);
    assert.equal(writes.length, 1);

    const decoded = Buffer.from(
        writes[0]!.slice("\x1b]52;c;".length, -"\x1b\\".length),
        "base64",
    ).toString("utf8");

    assert.equal(Buffer.byteLength(decoded, "utf8"), 64);

    // Finding 29 (R3): await native setText() rejection and fall back honestly to "requested" when OSC 52 wrote.
    const fallbackWrites: string[] = [];
    const nativeFailRes = await copyToClipboard("hello", {
        policy: "both",
        write: (d) => fallbackWrites.push(d),
        native: true,
        nativeClipboard: {
            async setText() {
                throw new Error("no display");
            },
        },
    });

    assert.equal(nativeFailRes.ok, true);
    assert.equal(nativeFailRes.status, "requested");
    assert.match(nativeFailRes.message, /Copy requested/i);
    assert.equal(fallbackWrites.length, 1);
});

test("finding 30: SSE parser retains trailing CR across chunk splits and full reconnect discards stale partial entries", () => {
    const parser = new EventParser();

    // Split right between CR and LF on the event line: must NOT manufacture a blank line resetting event to "message"!
    assert.deepEqual(parser.push("event: view\r"), []);
    const events = parser.push('\ndata: {"ok":true}\r\n\r\n');

    assert.deepEqual(events, [{ event: "view", data: { ok: true } }]);

    // Full reconnect view with new entries must discard old partial entries kept from before.
    const initial = applyView(undefined, {
        full: true,
        conversation: { id: 1, title: "T", cwd: "/w" },
        order: [1, 2],
        entries: [
            {
                id: 1,
                kind: "assistant",
                blocks: [{ type: "thinking", text: "", partial: true }],
                partial: true,
            },
            { id: 2, kind: "user", text: "full entry", images: 0 },
        ],
        live: { busy: false },
        approvals: [],
    })!;

    assert.equal(initial.entries.has(1), true);

    const reconnected = applyView(initial, {
        full: true,
        conversation: { id: 1, title: "T", cwd: "/w" },
        order: [1, 2, 3],
        entries: [{ id: 3, kind: "user", text: "newest", images: 0 }],
        live: { busy: false },
        approvals: [],
    })!;

    assert.equal(
        reconnected.entries.has(1),
        false,
        "stale partial entry outside reconnect window must be discarded so paging reloads it whole",
    );
    assert.equal(reconnected.entries.has(2), true, "full entry should remain cached");
    assert.equal(reconnected.entries.has(3), true);
});

test("finding 31: model selection omits thinkingLevel unless changed and interrupt mode resets after one send", async () => {
    const models = [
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
            contextWindow: 200_000,
            reasoning: true,
            images: true,
            levels: ["off", "medium", "high"],
        },
    ];

    // 1. ModelPickerOverlay without cycling thinking passes undefined thinkingLevel.
    let pickedThinking: string | undefined = "sentinel";
    const picker = new ModelPickerOverlay({
        models,
        currentModel: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        currentThinking: "high",
        onSelect: (_m, t) => {
            pickedThinking = t;
        },
        onCancel: () => {},
        onRender: () => {},
    });

    picker.handleInput("\x1b[B"); // Down to GPT-5
    picker.handleInput("\r"); // Enter without changing thinking
    assert.equal(
        pickedThinking,
        undefined,
        "selecting a model without changing thinking must omit thinkingLevel",
    );

    // 2. E2E: `/model gpt-5` sends only `{ model }` and interrupt resets to steer immediately after submit!
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello({ models });
        h.emitView(
            makeViewEvent(1, {
                title: "Model & Interrupt",
                busy: true,
                agent: {
                    model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
                    modelName: "Claude Sonnet 4.6",
                    thinkingLevel: "high",
                    levels: ["off", "low", "medium", "high"],
                },
            }),
        );
        await h.flush();

        h.type("/model gpt-5");
        h.feed("\r");
        await h.flush();

        const cfg = h.client.calls.find((c) => c.method === "configure");

        assert.ok(cfg !== undefined);
        assert.deepEqual(cfg.args[1], {
            model: { provider: "openai", modelId: "gpt-5" },
        });

        // Cycle busy send mode twice: steer -> followUp -> interrupt.
        h.feed("\x14"); // Ctrl+T -> followUp
        h.feed("\x14"); // Ctrl+T -> interrupt
        await h.flush();

        h.type("urgent fix");
        h.feed("\r");
        await h.flush();

        h.type("next message");
        h.feed("\r");
        await h.flush();

        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits.length, 2);
        assert.equal((submits[0]!.args[3] as { mode?: string })?.mode, "interrupt");
        assert.equal(
            (submits[1]!.args[3] as { mode?: string })?.mode,
            "steer",
            "interrupt must be a one-send choice and reset to steer immediately after sending",
        );
    } finally {
        h.stop();
    }
});

test("finding 32: /find searches loaded transcript and jumps to entry, and compaction summaries are expandable", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Find & Compact",
                order: [1, 2, 3],
                entries: [
                    { id: 1, kind: "user", text: "Check needle-alpha in checkout", images: 0 },
                    {
                        id: 2,
                        kind: "compaction",
                        summary: "Compacted summary: kept checkout invariant.",
                    },
                    {
                        id: 3,
                        kind: "assistant",
                        blocks: [{ type: "text", text: "All tests pass now." }],
                    },
                ],
            }),
        );
        const initial = await h.flush();

        assert.match(initial.text, /context was compacted \(Enter\/v for summary\)/);

        const view = h.live.state.view!;
        const rows = transcript(view, h.client.base);
        const matches = findTranscriptMatches(rows, "needle-alpha");

        assert.equal(matches.length, 1);
        assert.equal(matches[0]!.row.key, "1");

        // Run `/find compacted summary` -> FindOverlay shows match -> Enter jumps and focuses transcript!
        h.type("/find compacted summary");
        h.feed("\r");
        const findFrame = await h.flush();

        assert.match(findFrame.text, /Find \(1 match\)/);
        h.feed("\r");
        await h.flush();

        // Now focused on compaction row -> press Enter to expand summary inline!
        h.feed("\r");
        const expanded = await h.flush();

        assert.match(expanded.text, /Compacted summary: kept checkout invariant/);
    } finally {
        h.stop();
    }
});

test("finding 33: single huge entry (>150,000 lines) renders without hitting JS argument limit", () => {
    const hugeText = Array.from({ length: 160_000 }, (_, i) => `line-${i}`).join("\n");
    const row: Row = {
        kind: "user",
        key: "huge-1",
        entryId: 1,
        text: hugeText,
    };
    const tv = new TranscriptView();

    tv.setParts([row], []);
    const lines = tv.render(44);

    assert.ok(lines.length >= 160_000);
    assert.ok(lines[0] !== undefined);
    assert.ok(lines[159_999] !== undefined);

    const detail = formatRowDetailLines(row, 44);

    assert.ok(detail.length >= 160_000);
});

test("finding 34: NonTtyLineReader preserves multi-line piped input, probe preserves typing, and resumeArgv preserves non-secret flags", async () => {
    const stream = new PassThrough();
    const reader = new NonTtyLineReader(stream);

    stream.end("https://pocket.example/join/abc\nAlice\n");
    assert.equal(await reader.nextLine(), "https://pocket.example/join/abc");
    assert.equal(await reader.nextLine(), "Alice");
    assert.equal(await reader.nextLine(), "");

    assert.equal(extractProbeLeftover("\x1b]7501;?\x1b\\hello\x1b[?62;22c world"), "hello world");

    const argv = resumeArgv({
        onPath: "/opt/bin/pocket-tui",
        script: "/opt/bin/pocket-tui",
        node: "/usr/bin/node",
        url: "http://10.0.0.5:8080",
        session: 42,
        mouseOverride: true,
    });

    assert.deepEqual(argv, [
        "pocket-tui",
        "--url",
        "http://10.0.0.5:8080",
        "--session",
        "42",
        "--mouse",
    ]);
});

test("finding 36: KEY_BINDINGS drives dispatch including POCKET_TUI_KEYS remapping, and F1 does not close unrelated overlays", async () => {
    const overrides = parseKeyOverrides('{"openModelPicker":["alt+m"]}');

    assert.deepEqual(overrides, { openModelPicker: ["alt+m"] });

    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Keys SSoT" }));
        await h.flush();

        // Open New session overlay (unrelated to Help), then press F1 -> must NOT close New session!
        h.feed("\x0e"); // Ctrl+N
        await h.flush();
        assert.equal(h.screen.overlays.open, true);

        h.feed("\x1bOP"); // F1
        const afterF1 = await h.flush();

        assert.equal(h.screen.overlays.open, true, "F1 must not close an unrelated overlay");
        assert.match(afterF1.text, /New session/);

        // Close New session with Esc, then F1 opens Help and F1 again closes Help!
        h.feed("\x1b");
        await h.flush();
        h.feed("\x1bOP"); // F1 opens Help
        const helpOpen = await h.flush();

        assert.match(helpOpen.text, /Keyboard shortcuts/);
        h.feed("\x1bOP"); // F1 closes Help
        await h.flush();
        assert.equal(h.screen.overlays.open, false);
    } finally {
        h.stop();
    }
});
