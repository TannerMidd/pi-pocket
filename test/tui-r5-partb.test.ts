import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ClientEntry } from "../src/server/projection.ts";
import { DetailOverlay } from "../src/tui/detail-overlay.ts";
import { parseKeyOverrides } from "../src/tui/keys.ts";
import { replayProbeLeftover } from "../src/tui/main.ts";
import { renderMarkdown } from "../src/tui/markdown.ts";
import { approvalRights } from "../src/tui/masked-input.ts";
import { resumeArgv } from "../src/tui/rex.ts";
import type { Row } from "../src/tui/state.ts";
import { SubagentTranscriptOverlay } from "../src/tui/subagents-overlay.ts";
import { createTheme } from "../src/tui/theme.ts";
import { TranscriptView } from "../src/tui/transcript.ts";
import { createScreenHarness, makeViewEvent, stripAnsi } from "./tui-e2e-harness.ts";

test("finding 53: cold virtualized Find jump displays the actual matched row and NEEDLE on screen", async () => {
    const h = createScreenHarness({ cols: 42, rows: 18 });

    try {
        h.start(1);
        h.emitHello();

        const entries: ClientEntry[] = [];
        const order: number[] = [];

        for (let i = 1; i <= 500; i++) {
            order.push(i);
            const suffix = i === 25 ? " — NEEDLE" : "";

            entries.push({
                id: i,
                kind: "user",
                text: `ENTRY_${i}: ${"wrapped paragraph prose across narrow columns ".repeat(6)}end${suffix}`,
                images: 0,
            });
        }

        h.emitView(makeViewEvent(1, { title: "Long Find", entries, order }));
        await h.flush();

        // Open /find via Alt+F, search for NEEDLE, press Enter to jump cold into virtualized row 25.
        h.feed("\x1bf");
        await h.flush();
        h.type("NEEDLE");
        await h.flush();
        h.feed("\r");

        const f1 = await h.flush();
        const f2 = await h.flush();
        const f3 = await h.flush();

        for (const [idx, frame] of [f1, f2, f3].entries()) {
            assert.match(
                frame.text,
                /ENTRY_25/,
                `frame ${idx + 1} after cold jump must show ENTRY_25, got:\n${frame.text}`,
            );
            assert.match(
                frame.text,
                /NEEDLE/,
                `frame ${idx + 1} after cold jump must show NEEDLE, got:\n${frame.text}`,
            );
        }
    } finally {
        h.stop();
    }
});

test("finding 54: approvalRights and waiting footer refuse Allow when requester is unknown, missing identity, or lost steering rights", async () => {
    const owner = { id: "u1", name: "Owner", role: "owner" };
    const demoted = { id: "u2", name: "ExGuest", role: "viewer" };

    // 1) Missing `me` must never default to canAllow: true.
    assert.deepEqual(
        approvalRights(
            { id: "a0", tool: "bash", subject: "ls", reason: "", requestedBy: "u1" },
            {},
        ),
        {
            canAllow: false,
            canDecline: false,
            notice: "Waiting for session identity before acting on approvals.",
        },
    );

    // 2) Unattributed ask for owner -> canAllow: false, canDecline: true (matches server app.ts:3662).
    const unattributed = approvalRights(
        {
            id: "a1",
            tool: "ask",
            subject: "Question",
            reason: "",
            form: { title: "Question", submit: "Send", fields: [{ name: "x", label: "X" }] },
        },
        { me: owner, users: [owner] },
    );

    assert.equal(unattributed.canAllow, false);
    assert.equal(unattributed.canDecline, true);

    // 3) Requester who lost steering rights (viewer or absent from users) -> canAllow: false, canDecline: true.
    const lostSteer = approvalRights(
        { id: "a2", tool: "bash", subject: "ls", reason: "", requestedBy: "u2" },
        { me: owner, users: [owner, demoted] },
    );

    assert.equal(lostSteer.canAllow, false);
    assert.equal(lostSteer.canDecline, true);

    // 4) E2E screen check: unattributed ask never offers Allow/Answer in card or footer, but `n` declines.
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello({ user: owner, users: [owner] });
        h.emitView(
            makeViewEvent(1, {
                title: "Rights Check",
                approvals: [
                    {
                        id: "unattr-ask",
                        tool: "ask",
                        subject: "Secret",
                        reason: "",
                        form: {
                            title: "Secret",
                            submit: "Send",
                            fields: [{ name: "v", label: "Val" }],
                        },
                    },
                ],
            }),
        );
        await h.flush();

        h.feed("\t"); // focus waiting card
        const cardFrame = await h.flush();
        const footerLine = cardFrame.plainLines[cardFrame.plainLines.length - 1] ?? "";

        assert.doesNotMatch(footerLine, /y\/n|Enter send/i, "footer must not advertise allow/send");
        assert.match(footerLine, /n decline/i, "footer should advertise n decline");

        h.feed("y");
        h.feed("\r");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "answer").length, 0);

        h.feed("n");
        await h.flush();
        const answers = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(answers.length, 1);
        assert.deepEqual(answers[0]!.args.slice(0, 2), ["unattr-ask", false]);
    } finally {
        h.stop();
    }
});

test("finding 56: shell tracking uses consistent local clock and ignores receipts already completed by a committed shell entry", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24, clockStartMs: 1_700_000_000_000 });

    try {
        h.start(1);
        // Server clock is 12 minutes behind local clock!
        h.emitHello({
            server: {
                home: "/home/owner",
                defaultCwd: "/home/owner/dev",
                now: h.clock.now() - 12 * 60_000,
            },
        });
        h.emitView(makeViewEvent(1, { title: "Clock Skew" }));
        await h.flush();

        // Start shell task 501: must stay in runningShellsFor(1) despite 12-min server skew!
        h.client.on("runShell", async () => ({ taskId: 501 }));
        h.type("!sleep 30");
        h.feed("\r");
        await h.flush();

        assert.equal(
            h.live.runningShellsFor(1).some((s) => s.taskId === 501),
            true,
            "newly started shell must stay stoppable even when server clock is 12m behind local clock",
        );

        // Now defer shell task 502 and deliver its committed `done` shell entry BEFORE runShell resolves!
        const deferredStart = h.client.defer<{ taskId: number }>("runShell");

        h.type("!echo fast");
        h.feed("\r");
        await h.flush();

        h.emitView(
            makeViewEvent(1, {
                full: false,
                entries: [
                    {
                        id: 90,
                        kind: "shell",
                        by: "u1",
                        name: "Owner",
                        status: "done",
                        command: "echo fast",
                        taskId: 502,
                        code: 0,
                        output: "fast",
                        context: true,
                    },
                ],
                order: [90],
            }),
        );
        await h.flush();

        // Now resolve the delayed runShell receipt for task 502.
        deferredStart.resolve({ taskId: 502 });
        await h.flush();

        assert.equal(
            h.live.runningShellsFor(1).some((s) => s.taskId === 502),
            false,
            "late start receipt for an already-completed shell must NOT re-add it to runningShells",
        );
    } finally {
        h.stop();
    }
});

test("finding 57: Rex resume preserves explicit --clipboard policy including off", () => {
    const argvOff = resumeArgv({
        onPath: "/usr/local/bin/pocket-tui",
        script: "/usr/local/bin/pocket-tui",
        node: "/usr/bin/node",
        url: "https://pocket.example",
        session: 7,
        clipboardPolicy: "off",
    });

    assert.deepEqual(argvOff, [
        "pocket-tui",
        "--url",
        "https://pocket.example",
        "--session",
        "7",
        "--clipboard",
        "off",
    ]);

    const argvDefault = resumeArgv({
        onPath: "/usr/local/bin/pocket-tui",
        script: "/usr/local/bin/pocket-tui",
        node: "/usr/bin/node",
        url: "https://pocket.example",
        session: undefined,
    });

    assert.ok(!argvDefault.includes("--clipboard"));
});

test("finding 58: Markdown task lists preserve [x] and [ ] completion markers across tight, loose, and wrapped items", () => {
    const md = [
        "- [x] tested",
        "- [ ] not tested",
        "",
        "Loose list:",
        "",
        "- [x] loose completed task with long description that wraps across multiple narrow lines",
        "",
        "- [ ] loose incomplete task",
    ].join("\n");
    const lines = renderMarkdown(md, 34, createTheme("none")).map(stripAnsi);
    const joined = lines.join("\n");

    assert.match(joined, /\[x\] tested/);
    assert.match(joined, /\[ \] not tested/);
    assert.match(joined, /\[x\] loose completed/);
    assert.match(joined, /\[ \] loose incomplete/);

    // First visible line of wrapped item must carry [x], continuation lines must not duplicate it.
    const looseIdx = lines.findIndex((l) => l.includes("[x] loose completed"));

    assert.ok(looseIdx >= 0);
    assert.ok(
        lines[looseIdx + 1] !== undefined && !lines[looseIdx + 1]!.includes("[x]"),
        "wrapped continuation line must indent cleanly without repeating checkbox",
    );
});

test("finding 59: Markdown URL labels and bare autolinks emit a single non-nested OSC 8 anchor", () => {
    const md = "See [https://label.example](https://target.example) and https://bare.example now.";
    const lines = renderMarkdown(md, 100, createTheme("truecolor"));
    const joined = lines.join("\n");
    const opens = [...joined.matchAll(/\x1b\]8;;([^\x07\x1b]+)(?:\x07|\x1b\\)/g)].map((m) => m[1]);
    const closes = [...joined.matchAll(/\x1b\]8;;(?:\x07|\x1b\\)/g)];

    assert.deepEqual(
        opens,
        ["https://target.example/", "https://bare.example/"],
        `expected exactly one OSC 8 open per link with no nested label URL, got: ${JSON.stringify(opens)}`,
    );
    assert.equal(closes.length, 2, "each OSC 8 open must have a matching close");
});

test("finding 60: header-only tables stay visible at 44 cols and 20 nested CJK blockquotes never exceed width", () => {
    const headerOnly = [
        "| Service Name | P99 Latency | Error Rate | Error Budget |",
        "| --- | --- | --- | --- |",
    ].join("\n");
    const tableLines = renderMarkdown(headerOnly, 44, createTheme("none")).map(stripAnsi);

    assert.ok(tableLines.length > 0, "header-only table at 44 cols must not render zero lines");
    assert.match(tableLines.join("\n"), /Service Name/);
    assert.match(tableLines.join("\n"), /Error Budget/);

    for (const line of tableLines) {
        assert.ok(visibleWidth(line) <= 44, `table line exceeded 44 cols: ${line}`);
    }

    const nestedQuotes = `${"> ".repeat(20)}这是一个非常长的中文引用段落测试🚀✨用于验证宽度限制`;
    const quoteLines = renderMarkdown(nestedQuotes, 42, createTheme("none"));

    assert.ok(quoteLines.length > 0);

    for (const line of quoteLines) {
        assert.ok(
            visibleWidth(line) <= 42,
            `nested CJK quote exceeded 42 cols (${visibleWidth(line)}): ${stripAnsi(line)}`,
        );
    }
});

test("finding 61: DetailOverlay caches wrapped body lines so scrolling a 50,000-line log stays sub-millisecond", () => {
    const bigText = Array.from({ length: 50_000 }, (_, i) => `log line ${i + 1}: ok`).join("\n");
    const row: Row = {
        kind: "note",
        key: "big-log",
        text: "Large output",
        output: bigText,
    };
    const overlay = new DetailOverlay({
        row,
        getRow: () => row,
        fetchFull: async () => ({ fetched: false }),
        onCopy: () => {},
        onClose: () => {},
        onRender: () => {},
        maxHeight: () => 20,
    });

    // Initial render builds and caches wrapped lines.
    overlay.render(44);

    const t0 = performance.now();

    for (let i = 0; i < 40; i++) {
        overlay.handleInput("j");
        const lines = overlay.render(44);

        assert.ok(lines.length > 0);
    }

    const avgMs = (performance.now() - t0) / 40;

    console.log(
        `[finding 61 DetailOverlay 50k-line scroll @ 44 cols] ${avgMs.toFixed(3)}ms/render`,
    );
    assert.ok(
        avgMs < 2.0,
        `scrolling cached 50,000-line DetailOverlay must be <2ms/render, got ${avgMs.toFixed(3)}ms`,
    );
});

test("finding 62 & 36: remapped POCKET_TUI_KEYS shortcut opens dialog, old chord does not, and footer/help/menu reflect the remap", async () => {
    const keyOverrides = parseKeyOverrides(JSON.stringify({ openModelPicker: ["alt+m"] }));
    const h = createScreenHarness({ cols: 100, rows: 24, keyOverrides });

    try {
        h.start(1);
        h.emitHello({
            models: [
                {
                    provider: "anthropic",
                    id: "claude-sonnet-4-5",
                    name: "Claude Sonnet 4.5",
                    contextWindow: 200_000,
                    reasoning: true,
                    images: true,
                    levels: ["off", "medium"],
                },
            ],
        });
        h.emitView(makeViewEvent(1, { title: "Remap Test" }));
        const idle = await h.flush();

        // Footer shows Alt+M instead of Ctrl+L!
        const footerLine = idle.plainLines[idle.plainLines.length - 1] ?? "";

        assert.match(footerLine, /Alt\+M model/, "footer must advertise remapped Alt+M");
        assert.doesNotMatch(footerLine, /Ctrl\+L/, "footer must not advertise replaced Ctrl+L");

        // Pressing old Ctrl+L does NOT open model picker.
        h.feed("\x0c");
        const afterOld = await h.flush();

        assert.doesNotMatch(afterOld.text, /Model & thinking|filter models/i);

        // Pressing new Alt+M DOES open model picker!
        h.feed("\x1bm");
        const afterNew = await h.flush();

        assert.match(afterNew.text, /filter models/i, "remapped Alt+M must open model picker");

        // Close model picker, check Help overlay (F1) shows Alt+M and not Ctrl+L.
        h.feed("\x1b");
        await h.flush();
        h.feed("\x1bOP"); // F1
        const helpFrame = await h.flush();

        assert.match(helpFrame.text, /Alt\+M/);
        assert.doesNotMatch(helpFrame.text, /Ctrl\+L/);

        // Close help, check Session Action Menu (/menu) shows Alt+M hint for Model & thinking.
        h.feed("\x1b");
        await h.flush();
        h.type("/menu");
        h.feed("\r");
        const menuFrame = await h.flush();

        assert.match(menuFrame.text, /Model & thinking.*Alt\+M/);
    } finally {
        h.stop();
    }
});

test("finding 21 & 27: 44-col idle footer pins /menu, AttachOverlay wraps basename, and printable actions decline ask / cancel upload", async () => {
    const localDir = mkdtempSync(join(tmpdir(), "pt-f27-very-long-directory-name-for-phone-"));
    const fileName = "distinguishing-report-basename.txt";

    writeFileSync(join(localDir, fileName), "hello", "utf8");
    const h = createScreenHarness({ cols: 44, rows: 22, localCwd: localDir });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Phone" }));
        const idle = await h.flush();
        const footer = idle.plainLines[idle.plainLines.length - 1] ?? "";

        assert.match(footer, /\/menu/, "44-col idle session footer must pin /menu");
        assert.match(footer, /\? help/, "44-col idle session footer must pin ? help");

        // AttachOverlay at 44 cols must wrap resolved path so the basename stays visible!
        const deferredUpload = h.client.defer<{
            id: string;
            name: string;
            mime: string;
            size: number;
            path: string;
        }>("uploadFile");

        h.type(`/attach ${fileName}`);
        h.feed("\r");
        const attachFrame = await h.flush();
        const unwrappedUpload = attachFrame.plainLines
            .map((line) => {
                const m = /│\s*(.*?)\s*│/.exec(line);

                return m ? m[1]!.trim() : "";
            })
            .join("");

        assert.ok(
            unwrappedUpload.includes(fileName),
            `44-col AttachOverlay must wrap path so basename "${fileName}" stays visible:\n${attachFrame.text}`,
        );

        // Start upload and cancel via printable `/cancel-upload` (no Ctrl+K required).
        h.feed("\r");
        await h.flush();

        for (
            let i = 0;
            i < 20 && h.client.calls.filter((c) => c.method === "uploadFile").length < 1;
            i++
        ) {
            await h.flush();
        }

        h.type("/cancel-upload");
        h.feed("\r");
        const afterCancel = await h.flush();

        deferredUpload.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        await h.flush();
        assert.match(afterCancel.text, /Cancelled/i);

        // Printable decline on own ask: `d` on choice field without Ctrl+D!
        h.emitView(
            makeViewEvent(1, {
                title: "Phone",
                approvals: [
                    {
                        id: "ask-choice-27",
                        tool: "ask",
                        subject: "Choose env",
                        reason: "",
                        requestedBy: "u1",
                        form: {
                            title: "Choose env",
                            submit: "Send",
                            fields: [
                                {
                                    name: "env",
                                    label: "Env",
                                    choices: [{ label: "staging" }, { label: "prod" }],
                                },
                            ],
                        },
                    },
                ],
            }),
        );
        await h.flush();

        h.feed("\t"); // focus ask card
        await h.flush();
        h.feed("d"); // printable decline
        await h.flush();

        const answers = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(answers.length, 1);
        assert.deepEqual(answers[0]!.args.slice(0, 2), ["ask-choice-27", false]);
    } finally {
        h.stop();
        rmSync(localDir, { recursive: true, force: true });
    }
});

test("finding 33 & 34 mutation boundaries: 160k-line full materialization + subagent path and production probe replay", () => {
    // Finding 33: force full materialization of a 160k-line committed entry (not just virtual indexing!).
    const hugeText = Array.from({ length: 160_000 }, (_, i) => `L${i}`).join("\n");
    const tv = new TranscriptView();

    tv.setParts([{ kind: "user", key: "huge-1", entryId: 1, text: hugeText }], []);
    const lines = tv.render(80);
    const materialized = lines.filter(() => true);

    assert.ok(materialized.length >= 160_000);

    // SubagentTranscriptOverlay path with a huge entry (no spread overflow).
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        const subOverlay = new SubagentTranscriptOverlay({
            client: h.client,
            agent: { conversationId: 99, name: "Worker", busy: false },
            onClose: () => {},
            onRender: () => {},
            maxHeight: () => 12,
        });
        const rendered = subOverlay.render(76);

        assert.ok(rendered.length > 0);
        subOverlay.dispose();
    } finally {
        h.stop();
    }

    // Finding 34: exercise production `replayProbeLeftover` helper directly.
    const fakeStdin = new EventEmitter();
    const received: string[] = [];

    fakeStdin.on("data", (buf: Buffer) => received.push(buf.toString("latin1")));
    assert.equal(replayProbeLeftover(fakeStdin, ""), false);
    assert.equal(replayProbeLeftover(fakeStdin, "hello"), true);
    assert.deepEqual(received, ["hello"]);
});
