// What pocket-tui builds from the server's events (`src/tui/state.ts`, `src/tui/client.ts`, `src/tui/screen.ts`): the
// event stream parsed, views merged, the transcript's rows, the program status a run leads to, and the session list.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClientEntry } from "../src/server/projection.ts";
import { EventParser } from "../src/tui/sse.ts";
import { filterSessions } from "../src/tui/picker-model.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";
import {
    applyView,
    loadedFrom,
    mergeEarlierEntries,
    mergeLiveMessage,
    type SessionView,
    type ViewEvent,
} from "../src/tui/state.ts";
import { StatusTracker } from "../src/tui/status-tracker.ts";
import { transcript } from "../src/tui/transcript-rows.ts";

const BASE = "http://127.0.0.1:8080";

function view(change: Partial<ViewEvent> & { entries?: ClientEntry[] }): ViewEvent {
    return {
        full: false,
        conversation: { id: 7, title: "Fix the build", cwd: "/work" },
        entries: [],
        live: { busy: false },
        approvals: [],
        ...change,
    };
}

const user = (id: number, text: string): ClientEntry => ({ id, kind: "user", text, images: 0 });
const said = (id: number, text: string, extra: object = {}): ClientEntry => ({
    id,
    kind: "assistant",
    blocks: [{ type: "text", text }],
    stopReason: "stop",
    ...extra,
});

test("the event stream parser gives whole events, across chunks, and skips what is not JSON", () => {
    const parser = new EventParser();

    assert.deepEqual(parser.push('retry: 1500\n\nevent: ping\ndata: {"every"'), []);
    assert.deepEqual(parser.push(":15000}\n\nevent: view\r\ndata: [1,\ndata: 2]\r\n\r\n"), [
        { event: "ping", data: { every: 15000 } },
        { event: "view", data: [1, 2] },
    ]);
    assert.deepEqual(parser.push(": a comment\n\nevent: x\ndata: not json\n\n"), []);
});

test("a full view starts afresh; an update adds entries and keeps what it leaves out", () => {
    const first = applyView(
        undefined,
        view({
            full: true,
            entries: [user(1, "hi"), said(2, "hello")],
            order: [1, 2],
            inbox: [{ id: 9, text: "later" }],
            viewers: ["Ann"],
        }),
    )!;

    assert.deepEqual(first.order, [1, 2]);
    assert.equal(first.entries.size, 2);

    const next = applyView(first, view({ entries: [user(3, "more")], order: [1, 2, 3] }))!;

    assert.deepEqual(next.order, [1, 2, 3]);
    assert.deepEqual(
        next.inbox,
        [{ id: 9, text: "later" }],
        "an update without the queue keeps it",
    );
    assert.deepEqual(next.viewers, ["Ann"]);

    // A compaction: the order drops entries, and they go.
    const compacted = applyView(next, view({ order: [3] }))!;

    assert.deepEqual([...compacted.entries.keys()], [3]);

    // Another session's full view does not mix with this one.
    const other = applyView(
        compacted,
        view({ full: true, conversation: { id: 8, title: "Other", cwd: "/" } }),
    )!;

    assert.equal(other.entries.size, 0);
});

test("the live message grows from what changed, and one that does not fit asks for a new connection", () => {
    const had = { blocks: [{ type: "text" as const, text: "Hel" }] };

    assert.deepEqual(
        mergeLiveMessage(had, { keep: 0, blocks: [{ type: "text", from: 3, text: "lo" }] }),
        {
            blocks: [{ type: "text", text: "Hello" }],
        },
    );
    assert.deepEqual(
        mergeLiveMessage(had, {
            keep: 1,
            blocks: [{ type: "toolCall", id: "c1", name: "bash", args: { command: "ls" } }],
        })!.blocks.length,
        2,
    );
    assert.equal(
        mergeLiveMessage(had, { keep: 0, blocks: [{ type: "text", from: 9, text: "x" }] }),
        null,
    );
    assert.equal(mergeLiveMessage(had, { keep: 4, blocks: [] }), null);
    assert.deepEqual(
        mergeLiveMessage(had, { blocks: [] }),
        { blocks: [] },
        "a whole message replaces it",
    );

    const first = applyView(
        undefined,
        view({
            full: true,
            order: [],
            live: {
                busy: true,
                generation: { attempt: 1, message: { blocks: [{ type: "text", text: "Hel" }] } },
            },
        }),
    )!;
    const grown = applyView(
        first,
        view({
            live: {
                busy: true,
                generation: {
                    attempt: 1,
                    message: { keep: 0, blocks: [{ type: "text", from: 3, text: "lo" }] },
                },
            },
        }),
    )!;

    assert.deepEqual(transcript(grown, BASE).at(-1), {
        kind: "assistant",
        key: "rtop:0",
        text: "Hello",
        live: true,
    });
    assert.equal(
        applyView(
            first,
            view({
                live: { busy: true, generation: { attempt: 1, message: { keep: 3, blocks: [] } } },
            }),
        ),
        null,
    );
});

test("the transcript shows each call as one line with its state, and links what a terminal cannot show", () => {
    const entries: ClientEntry[] = [
        user(1, "go"),
        {
            id: 2,
            kind: "assistant",
            blocks: [
                { type: "thinking", text: "hmm" },
                { type: "text", text: "Looking." },
                { type: "toolCall", id: "a", name: "bash", args: { command: "npm   test" } },
                { type: "toolCall", id: "b", name: "read", args: { path: "/x.ts" } },
                { type: "toolCall", id: "c", name: "artifact", args: { title: "Chart" } },
                { type: "toolCall", id: "d", name: "edit", args: { path: "/y.ts" } },
                { type: "toolCall", id: "e", name: "bash", args: { command: "rm -rf /" } },
                {
                    type: "toolCall",
                    id: "f",
                    name: "ask",
                    args: { questions: [{ question: "Which one?", header: "Pick", options: [] }] },
                },
            ],
            stopReason: "toolUse",
        },
        { id: 3, kind: "toolResult", callId: "a", name: "bash", text: "ok", isError: false },
        { id: 4, kind: "toolResult", callId: "b", name: "read", text: "no", isError: true },
        { id: 5, kind: "toolResult", callId: "c", name: "artifact", text: "done", isError: false },
        { id: 6, kind: "user", text: "see", images: 2 },
    ];
    const shown = applyView(
        undefined,
        view({
            full: true,
            entries,
            order: entries.map((entry) => entry.id),
            live: { busy: true, tools: [{ callId: "d", name: "edit", status: "running" }] },
            approvals: [
                { id: "p1", callId: "e", tool: "bash", subject: "rm -rf /", reason: "risky" },
                {
                    id: "p2",
                    callId: "f",
                    tool: "ask",
                    subject: "",
                    reason: "",
                    form: {
                        title: "Pi asks",
                        fields: [{ name: "q1", label: "Which one?" }],
                        submit: "Send",
                    },
                },
            ],
        }),
    )!;
    const rows = transcript(shown, BASE);
    const groups = rows.filter((row) => row.kind === "activity");
    const calls = groups.flatMap((group) =>
        group.steps.flatMap((step) =>
            step.kind === "call" ? [[step.name, step.summary, step.state, step.link]] : [],
        ),
    );

    assert.equal(groups.length, 2, "thought before prose and calls after prose form two groups");
    assert.deepEqual(calls, [
        ["bash", "npm test", "done", undefined],
        ["read", "/x.ts", "failed", undefined],
        ["artifact", "Chart", "done", `${BASE}/s/7`],
        ["edit", "/y.ts", "running", undefined],
        ["bash", "rm -rf /", "approval", undefined],
        ["ask", "Which one?", "question", undefined],
    ]);
    assert.deepEqual(
        groups.flatMap((group) => group.steps.filter((step) => step.kind === "thinking")),
        [
            {
                kind: "thinking",
                key: "a1:0:t:start:0",
                groupKey: "a1:0",
                entryId: 2,
                text: "hmm",
                live: false,
            },
        ],
        "a finished thought with text stays in its activity group and can be opened",
    );
    assert.deepEqual(rows.at(-1), {
        kind: "user",
        key: "6",
        entryId: 6,
        text: "see",
        extra: `2 images (open in the web app: ${BASE}/s/7)`,
    });

    // The run ended without results: the open calls stopped.
    const ended = applyView(shown, view({ live: { busy: false }, approvals: [] }))!;

    assert.deepEqual(
        transcript(ended, BASE).flatMap((row) =>
            row.kind === "activity"
                ? row.steps.flatMap((step) =>
                      step.kind === "call" && step.state === "stopped" ? [step.summary] : [],
                  )
                : [],
        ),
        ["/y.ts", "rm -rf /", "Which one?"],
    );
});

test("the status says working, blocked, then done until the person looks, and idle after", () => {
    const tracker = new StatusTracker();
    let shown: SessionView = applyView(
        undefined,
        view({ full: true, entries: [user(1, "hi")], order: [1] }),
    )!;

    assert.deepEqual(tracker.status(undefined), { state: "idle", msg: "Pick a session" });
    assert.deepEqual(tracker.status(shown), { state: "idle", msg: "Fix the build" });

    shown = applyView(
        shown,
        view({ live: { busy: true, tools: [{ callId: "a", name: "bash", status: "running" }] } }),
    )!;
    assert.deepEqual(tracker.status(shown), {
        state: "working",
        msg: "Pi runs bash: Fix the build",
    });

    shown = applyView(
        shown,
        view({
            live: { busy: true },
            approvals: [{ id: "p", tool: "bash", subject: "make deploy", reason: "" }],
        }),
    )!;
    assert.deepEqual(tracker.status(shown), {
        state: "blocked",
        kind: "permission",
        msg: "Allow bash: make deploy",
    });

    shown = applyView(
        shown,
        view({
            live: { busy: true },
            approvals: [
                {
                    id: "q",
                    tool: "ask",
                    subject: "",
                    reason: "",
                    form: {
                        title: "Pi asks",
                        fields: [{ name: "q1", label: "Which database?" }],
                        submit: "Send",
                    },
                },
            ],
        }),
    )!;
    assert.deepEqual(tracker.status(shown), {
        state: "blocked",
        kind: "question",
        msg: "Pi asks: Which database?",
    });

    shown = applyView(
        shown,
        view({ entries: [said(2, "\n\nAll tests pass.\nMore.")], order: [1, 2] }),
    )!;
    assert.deepEqual(tracker.status(shown), { state: "done", msg: "All tests pass." });
    assert.deepEqual(tracker.status(shown), { state: "done", msg: "All tests pass." }, "it stays");
    assert.equal(tracker.ended, true);
    tracker.seen();
    assert.deepEqual(tracker.status(shown), { state: "idle", msg: "Fix the build" });

    // A failed run ends in error; a stopped one in idle, as the spec asks for a cancel.
    shown = applyView(shown, view({ live: { busy: true } }))!;
    tracker.status(shown);
    shown = applyView(
        shown,
        view({
            entries: [said(3, "", { stopReason: "error", error: "Rate limited" })],
            order: [1, 2, 3],
        }),
    )!;
    assert.deepEqual(tracker.status(shown), { state: "error", msg: "Rate limited" });

    shown = applyView(shown, view({ live: { busy: true } }))!;
    tracker.status(shown);
    shown = applyView(
        shown,
        view({ entries: [said(4, "par", { stopReason: "aborted" })], order: [1, 2, 3, 4] }),
    )!;
    assert.deepEqual(tracker.status(shown), { state: "idle", msg: "Fix the build" });

    // A run that ended before pocket-tui opened the session is not news.
    const fresh = new StatusTracker();

    assert.equal(fresh.status(shown).state, "idle");
    assert.deepEqual(fresh.status(shown, true), {
        state: "blocked",
        kind: "auth",
        msg: "Pi Pocket refused the sign-in: run pocket-tui login",
    });

    // Subagent waiting for approval reports blocked; provider limit and retry report working.
    const subWaiting = applyView(
        shown,
        view({
            subagents: [
                {
                    name: "worker",
                    conversationId: 99,
                    busy: false,
                    waiting: true,
                    approval: { tool: "bash", subject: "rm -rf tmp" },
                },
            ],
        }),
    )!;

    assert.deepEqual(fresh.status(subWaiting), {
        state: "blocked",
        kind: "permission",
        msg: "Subagent worker: Allow bash: rm -rf tmp",
    });

    const limited = applyView(
        shown,
        view({
            subagents: [],
            live: {
                busy: true,
                limit: {
                    provider: "anthropic",
                    scope: "account",
                    kind: "reset",
                    until: Date.now() + 60_000,
                    reason: "rate limit",
                    tries: 1,
                    probing: false,
                },
            },
        }),
    )!;

    assert.deepEqual(fresh.status(limited), {
        state: "working",
        msg: "Waiting for anthropic's limit: Fix the build",
    });
});

test("the session list is newest first, filtered by every word typed, without archived sessions unless asked", () => {
    const sessions = [
        { id: 1, title: "Old work", cwd: "/home/a/api", createdAt: 1, updatedAt: 10 },
        { id: 2, title: "Fix login", cwd: "/home/a/web", createdAt: 2, updatedAt: 30 },
        { id: 3, title: "Release notes", cwd: "/home/a/web", createdAt: 3, updatedAt: 20 },
        {
            id: 4,
            title: "Login archive",
            cwd: "/home/a/web",
            createdAt: 4,
            updatedAt: 40,
            archived: true,
        },
    ];
    const ids = (filter: string) => filterSessions(sessions, filter).map((each) => each.id);

    assert.deepEqual(ids(""), [2, 3, 1]);
    assert.deepEqual(ids("web"), [4, 2, 3]);
    assert.deepEqual(ids("LOGIN web"), [4, 2]);
    assert.deepEqual(ids("#3"), [3]);
    assert.deepEqual(ids("nothing"), []);
});

test("long sessions load newest entries first, page earlier entries in parts, and keep them across reconnect", () => {
    // Protocol 4/5 full view sends the whole order [1, 2, 3, 4], with only the newest entries [3, 4].
    const initial = applyView(
        undefined,
        view({
            full: true,
            order: [1, 2, 3, 4],
            entries: [user(3, "recent"), said(4, "reply")],
        }),
    )!;

    assert.equal(loadedFrom(initial), 2);
    const initialRows = transcript(initial, BASE);

    assert.equal(initialRows[0]?.kind, "note");
    assert.ok(initialRows[0]?.text.includes("2 earlier entries"));

    const paged = mergeEarlierEntries(initial, [user(1, "old"), said(2, "old reply")]);

    assert.equal(loadedFrom(paged), 0);
    assert.equal(transcript(paged, BASE)[0]?.kind, "user");

    // Reconnect sends a full view with only [3, 4] again: earlier entries [1, 2] stay cached.
    const reconnected = applyView(
        paged,
        view({
            full: true,
            order: [1, 2, 3, 4],
            entries: [user(3, "recent"), said(4, "reply")],
        }),
    )!;

    assert.equal(loadedFrom(reconnected), 0);
    assert.equal(reconnected.entries.size, 4);
});

test("protocol 6 orderFrom merge: append, replace from middle, shrink, full order after reconnect, and mismatch guard", () => {
    const initial = applyView(
        undefined,
        view({
            full: true,
            order: [1, 2, 3, 4],
            entries: [user(1, "u1"), said(2, "a2"), user(3, "u3"), said(4, "a4")],
        }),
    )!;

    // Append via orderFrom === current.order.length.
    const appended = applyView(
        initial,
        view({
            full: false,
            orderFrom: 4,
            order: [5, 6],
            entries: [user(5, "u5"), said(6, "a6")],
        }),
    )!;

    assert.deepEqual(appended.order, [1, 2, 3, 4, 5, 6]);
    assert.equal(appended.entries.size, 6);

    // Replace from the middle: drops old tail entries [4, 5, 6] and installs [40, 50].
    const replaced = applyView(
        appended,
        view({
            full: false,
            orderFrom: 3,
            order: [40, 50],
            entries: [user(40, "branch-u"), said(50, "branch-a")],
        }),
    )!;

    assert.deepEqual(replaced.order, [1, 2, 3, 40, 50]);
    assert.deepEqual(
        [...replaced.entries.keys()].sort((a, b) => a - b),
        [1, 2, 3, 40, 50],
    );

    // Shrink via orderFrom + empty order: drops [40, 50].
    const shrunk = applyView(
        replaced,
        view({
            full: false,
            orderFrom: 3,
            order: [],
            entries: [],
        }),
    )!;

    assert.deepEqual(shrunk.order, [1, 2, 3]);
    assert.deepEqual(
        [...shrunk.entries.keys()].sort((a, b) => a - b),
        [1, 2, 3],
    );

    // Full order after reconnect replaces order cleanly while keeping previously loaded full entries.
    const reconnected = applyView(
        shrunk,
        view({
            full: true,
            order: [1, 2, 3, 7],
            entries: [said(7, "after-reconnect")],
        }),
    )!;

    assert.deepEqual(reconnected.order, [1, 2, 3, 7]);
    assert.deepEqual(
        [...reconnected.entries.keys()].sort((a, b) => a - b),
        [1, 2, 3, 7],
    );

    // Out-of-bounds orderFrom or mismatched session asks Live to reconnect for a full view.
    assert.equal(applyView(reconnected, view({ full: false, orderFrom: 99, order: [100] })), null);
    assert.equal(
        applyView(
            reconnected,
            view({
                full: false,
                conversation: { id: 999, title: "Other", cwd: "/work" },
                orderFrom: 2,
                order: [8],
            }),
        ),
        null,
    );
});

test("protocol 6 real-screen long session: uses p=6, appends via orderFrom, and recovers full order on reconnect", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });

    try {
        const order = Array.from({ length: 200 }, (_, i) => i + 1);
        const tail = order.slice(180).map((id) => user(id, `entry-${id}`));

        h.start(1);
        h.emitHello();
        const listenCall = h.client.calls.find((c) => c.method === "listen");

        assert.equal(listenCall?.args[1], 6, "Live must connect on protocol 6");

        h.emitView(makeViewEvent(1, { title: "Long P6", order, entries: tail }));
        const initial = await h.flush();

        assert.match(initial.text, /entry-200/);
        assert.equal(h.live.state.view?.order.length, 200);

        // Incremental protocol-6 update sends only orderFrom + new entry ID, not all 201 IDs.
        h.emitView(
            makeViewEvent(1, {
                full: false,
                title: "Long P6",
                orderFrom: 200,
                order: [201],
                entries: [said(201, "p6-delta-reply")],
            }),
        );
        const afterDelta = await h.flush();

        assert.equal(h.live.state.view?.order.length, 201);
        assert.equal(h.live.state.view?.order.at(-1), 201);
        assert.match(afterDelta.text, /p6-delta-reply/);

        // Reconnect delivers a full order again without dropping the view.
        h.client.endStream();
        await h.flush();
        h.clock.advance(600);
        await h.flush();
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                full: true,
                title: "Long P6",
                order: [...order, 201, 202],
                entries: [...tail, said(201, "p6-delta-reply"), user(202, "p6-after-reconnect")],
            }),
        );
        const afterReconnect = await h.flush();

        assert.equal(h.live.state.view?.order.length, 202);
        assert.match(afterReconnect.text, /p6-after-reconnect/);
    } finally {
        h.stop();
    }
});
