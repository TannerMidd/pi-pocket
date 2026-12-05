/**
 * End-to-end tests for the pocket-tui start screen: startup view, "Needs you" + "Recent" sections and limits,
 * calm live updates, presented-frame safety for digit keys 1–9, navigation/transitions (Enter, s, /, Tab, g, Esc,
 * Ctrl+D, Ctrl+O, --session), preview tail-path shortening, 400-session scale, widths 40..200, hostile titles,
 * and NO_COLOR.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { shortenPathTail } from "../src/tui/format.ts";
import type { SessionSummary } from "../src/tui/live-types.ts";
import { Picker } from "../src/tui/picker.ts";
import { formatFooter } from "../src/tui/status-bar.ts";
import { createTheme } from "../src/tui/theme.ts";
import { createScreenHarness, makeViewEvent, stripAnsi } from "./tui-e2e-harness.ts";

const COLOR_ESCAPE = /\x1b\[(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]+)?m/;
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function assertAllLinesFit(lines: readonly string[], width: number, label: string): void {
    for (let i = 0; i < lines.length; i++) {
        const w = visibleWidth(lines[i]!);

        assert.ok(
            w <= width,
            `${label} row ${i} overflows ${width} cols (got ${w}): ${JSON.stringify(stripAnsi(lines[i]!))}`,
        );
    }
}

function makeRichSessions(now: number): SessionSummary[] {
    return [
        // 3 waiting + 2 failed = 5 total in Needs you (must cap at 4, waiting first then failed, newest first inside each)
        {
            id: 101,
            title: "Wait Older",
            cwd: "/srv/code/Development/pi-pocket",
            createdAt: now - 600_000,
            updatedAt: now - 120_000,
            waiting: true,
        },
        {
            id: 102,
            title: "Wait Newest",
            cwd: "/srv/code/Development/pi-pocket",
            createdAt: now - 600_000,
            updatedAt: now - 10_000,
            waiting: true,
            worktree: {
                path: "/srv/code/Development/pi-pocket/tools/worktrees/pocket-tui",
                branch: "feat/rex-tui",
                source: "/srv/code/Development/pi-pocket",
            },
            approval: {
                id: "a1",
                conversationId: 102,
                tool: "bash",
                subject: "git push origin feat/rex-tui",
                reason: "Remote push requires approval",
                requestedBy: "u1",
                at: now - 5_000,
                count: 1,
            },
        },
        {
            id: 103,
            title: "Wait Middle",
            cwd: "/home/owner/dev/api-core",
            createdAt: now - 600_000,
            updatedAt: now - 60_000,
            waiting: true,
        },
        {
            id: 104,
            title: "Fail Newest",
            cwd: "/home/owner/dev/api-core",
            createdAt: now - 600_000,
            updatedAt: now - 30_000,
            failed: true,
            failure: "Model 400 error",
        },
        {
            id: 105,
            title: "Fail Older (overflow 5th)",
            cwd: "/home/owner/dev/api-core",
            createdAt: now - 600_000,
            updatedAt: now - 200_000,
            failed: true,
        },
        // 7 recent sessions (including 1 working) -> 5 fit to bring total to 9
        {
            id: 201,
            title: "Working Build",
            cwd: "/home/owner/dev/shop-web",
            createdAt: now - 900_000,
            updatedAt: now - 5_000,
            busy: true,
        },
        ...Array.from({ length: 6 }, (_, i) => ({
            id: 202 + i,
            title: `Recent Task ${i + 1}`,
            cwd: "/home/owner/dev/shop-web",
            createdAt: now - 1_000_000,
            updatedAt: now - (i + 2) * 60_000,
        })),
        // Archived session must never appear
        {
            id: 999,
            title: "Archived Wait",
            cwd: "/home/owner/dev/old",
            createdAt: now - 1_000_000,
            updatedAt: now - 1_000,
            waiting: true,
            archived: true,
        },
    ];
}

test("startup shows start screen with Needs you (max 4, waiting before failed) and Recent (max 9 total), never scrolling", async () => {
    for (const [cols, rows] of [
        [44, 30],
        [80, 24],
        [120, 40],
    ] as const) {
        const h = createScreenHarness({ cols, rows, base: "https://pocket.example" });

        try {
            h.start(undefined);
            h.emitHello({
                user: { id: "u1", name: "Tanner", role: "owner" },
                server: { home: "/home/owner", pocketVersion: "0.32.0", now: h.clock.now() },
            });
            h.emitSessions(makeRichSessions(h.clock.now()));
            const frame = await h.flush();

            // Must be start screen, NOT full list.
            assert.doesNotMatch(frame.text, /Recent \/ Folders/, "startup must show start screen");
            assert.doesNotMatch(frame.text, /\/ filter/, "start screen has no filter bar");

            // Sections and ordering: Wait Newest (1), Wait Middle (2), Wait Older (3), Fail Newest (4), then Recent 5..9.
            const needsIdx = frame.text.indexOf("Needs you");
            const recentIdx = frame.text.indexOf("Recent");

            assert.ok(needsIdx >= 0 && recentIdx > needsIdx, `sections ordered at ${cols}x${rows}`);
            const i1 = frame.text.indexOf("1 ! Wait Newest");
            const i2 = frame.text.indexOf("2 ! Wait Middle");
            const i3 = frame.text.indexOf("3 ! Wait Older");
            const i4 = frame.text.indexOf("4 ✗ Fail Newest");
            const i5 = frame.text.indexOf("5 ● Working Build");
            const i9 = frame.text.indexOf("9 · Recent Task 4");

            assert.ok(
                i1 >= 0 && i2 > i1 && i3 > i2 && i4 > i3 && i5 > i4 && i9 > i5,
                `numbered rows 1..9 ordered at ${cols}x${rows}:\n${frame.text}`,
            );
            assert.ok(
                !frame.text.includes("Fail Older"),
                "Needs you must cap at 4 rows (5th urgent item omitted)",
            );
            assert.ok(
                !frame.text.includes("Recent Task 5"),
                "start screen must cap at 9 numbered rows total",
            );
            assert.ok(!frame.text.includes("Archived Wait"), "archived sessions excluded");
            assert.match(frame.text, /working/, "working session shows its state label");
            assertAllLinesFit(frame.rawLines, cols, `start@${cols}x${rows}`);

            // Rex status & resume match picker (idle, no --session).
            assert.equal(h.resumeCommands.at(-1), undefined);
            assert.match(h.statusWrites.at(-1) ?? "", /state=idle/);

            // On wide 120x40 pane, preview shows tail-shortened folder and worktree paths!
            if (cols >= 110) {
                assert.match(
                    frame.text,
                    /…\/.*Development\/pi-pocket/,
                    "preview keeps trailing folder segments instead of cutting the end",
                );
                assert.match(
                    frame.text,
                    /worktrees\/pocket-tui/,
                    "preview keeps trailing worktree segments",
                );
            }
        } finally {
            h.stop();
        }
    }

    // Short pane (80x14): trims row count so it NEVER scrolls.
    const tiny = createScreenHarness({ cols: 80, rows: 14 });

    try {
        tiny.start(undefined);
        tiny.emitHello({ server: { home: "/home/owner", now: tiny.clock.now() } });
        tiny.emitSessions(makeRichSessions(tiny.clock.now()));
        const tinyFrame = await tiny.flush();

        assert.equal(tinyFrame.rawLines.length, 14);
        assert.match(tinyFrame.text, /1 ! Wait Newest/);
        assert.ok(
            !tinyFrame.text.includes("9 · Recent Task 4"),
            "short pane shows fewer than 9 rows",
        );
        assertAllLinesFit(tinyFrame.rawLines, 80, "start@80x14");
    } finally {
        tiny.stop();
    }

    // All quiet: no "Needs you" heading and no filler text — just "Recent".
    const quiet = createScreenHarness({ cols: 80, rows: 24 });

    try {
        quiet.start(undefined);
        quiet.emitHello({ server: { home: "/home/owner", now: quiet.clock.now() } });
        quiet.emitSessions([
            {
                id: 1,
                title: "Calm One",
                cwd: "/home/owner/dev/a",
                createdAt: 1000,
                updatedAt: quiet.clock.now() - 60_000,
            },
            {
                id: 2,
                title: "Calm Two",
                cwd: "/home/owner/dev/b",
                createdAt: 1000,
                updatedAt: quiet.clock.now() - 120_000,
            },
        ]);
        const quietFrame = await quiet.flush();

        assert.doesNotMatch(quietFrame.text, /Needs you/, "empty Needs you section is omitted");
        assert.doesNotMatch(quietFrame.text, /All quiet/, "start screen has no filler text");
        assert.match(quietFrame.text, /Recent/);
        assert.match(quietFrame.text, /1 · Calm One/);
    } finally {
        quiet.stop();
    }
});

test("digit keys 1-9 open painted row even after live reorder, and live Recent updates stay calm in place", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(undefined);
        h.emitHello({ server: { home: "/home/owner", now: h.clock.now() } });
        const now = h.clock.now();

        h.emitSessions([
            {
                id: 10,
                title: "Alpha Need",
                cwd: "/w",
                createdAt: 1,
                updatedAt: now - 10_000,
                waiting: true,
            },
            { id: 20, title: "Beta Recent", cwd: "/w", createdAt: 1, updatedAt: now - 20_000 },
            { id: 30, title: "Gamma Recent", cwd: "/w", createdAt: 1, updatedAt: now - 30_000 },
        ]);
        const f1 = await h.flush();

        assert.match(f1.text, /1 ! Alpha Need/);
        assert.match(f1.text, /2 · Beta Recent/);
        assert.match(f1.text, /3 · Gamma Recent/);

        // Live update changes Gamma's updatedAt (newer than Beta) and marks it working, while Needs you set is unchanged.
        // Rows must stay calm in place (Beta stays #2, Gamma stays #3 and updates its mark/label in place!).
        h.emitSessions([
            {
                id: 10,
                title: "Alpha Need",
                cwd: "/w",
                createdAt: 1,
                updatedAt: now - 10_000,
                waiting: true,
            },
            { id: 20, title: "Beta Recent", cwd: "/w", createdAt: 1, updatedAt: now - 20_000 },
            {
                id: 30,
                title: "Gamma Recent",
                cwd: "/w",
                createdAt: 1,
                updatedAt: now - 1_000,
                busy: true,
            },
        ]);
        const f2 = await h.flush();

        assert.match(f2.text, /2 · Beta Recent/, "calm order keeps Beta at slot 2");
        assert.match(
            f2.text,
            /3 ● Gamma Recent.*working/,
            "Gamma updates mark & label in place at slot 3",
        );

        // Now a NEW urgent session #40 arrives (changing the Needs you set!), pushing #10 down before repaint!
        // Emit sessions WITHOUT flushing a repaint yet, then immediately press `1` (which was Alpha Need #10 on screen!).
        h.emitSessions([
            {
                id: 40,
                title: "Brand New Urgent",
                cwd: "/w",
                createdAt: 1,
                updatedAt: now,
                waiting: true,
            },
            {
                id: 10,
                title: "Alpha Need",
                cwd: "/w",
                createdAt: 1,
                updatedAt: now - 10_000,
                waiting: true,
            },
            { id: 20, title: "Beta Recent", cwd: "/w", createdAt: 1, updatedAt: now - 20_000 },
            {
                id: 30,
                title: "Gamma Recent",
                cwd: "/w",
                createdAt: 1,
                updatedAt: now - 1_000,
                busy: true,
            },
        ]);
        // Do NOT render before pressing `1`: user saw `1 ! Alpha Need` (#10)!
        h.feed("1");
        await h.flush();
        assert.equal(
            h.live.state.session,
            10,
            "digit 1 pressed after live reorder before repaint must open painted session #10, not #40",
        );
    } finally {
        h.stop();
    }
});

test("start screen keys: Enter, s, /, Esc from full list, Ctrl+D quit, --session skip, and Ctrl+O opens full list", async () => {
    // 1. Navigation, Enter, Ctrl+O -> full list, Esc -> start screen, / -> filter focused, Ctrl+D quit.
    const h = createScreenHarness({ cols: 100, rows: 32 });

    try {
        h.start(undefined);
        h.emitHello({ server: { home: "/home/owner", now: h.clock.now() } });
        const now = h.clock.now();

        h.emitSessions([
            {
                id: 11,
                title: "First Session",
                cwd: "/home/owner/dev/a",
                createdAt: 1,
                updatedAt: now - 1000,
            },
            {
                id: 22,
                title: "Second Zebra",
                cwd: "/home/owner/dev/b",
                createdAt: 1,
                updatedAt: now - 2000,
            },
        ]);
        await h.flush();

        // `s` opens the full list; with no previous session, Esc (empty filter) returns to the start screen.
        h.feed("s");
        const listAtStartup = await h.flush();

        assert.match(listAtStartup.text, /Recent \/ Folders/, "s opens the full list");
        h.feed("\x1b");
        const backStart = await h.flush();

        assert.doesNotMatch(
            backStart.text,
            /Recent \/ Folders/,
            "Esc from full list returns to start screen when no session was open",
        );
        assert.match(backStart.text, /1 · First Session/);

        // `/` from start screen opens full list with filter focused so typed chars filter immediately.
        h.feed("/");
        h.type("Zebra");
        const filtered = await h.flush();

        assert.match(
            filtered.text,
            /Filter: Zebra/,
            "/ from start screen focuses filter immediately",
        );
        assert.match(filtered.text, /Second Zebra/);
        assert.ok(
            !filtered.text.includes("First Session"),
            "typed filter hides non-matching sessions",
        );

        // Esc clears the filter and stays on the full list; a second Esc returns to the start screen.
        h.feed("\x1b");
        const cleared = await h.flush();

        assert.match(cleared.text, /Recent \/ Folders/, "first Esc clears the filter only");
        h.feed("\x1b");
        const startAgain = await h.flush();

        assert.doesNotMatch(startAgain.text, /Recent \/ Folders/, "second Esc returns to start");

        // Down + Enter opens session #22.
        h.feed("\x1b[B");
        h.feed("\r");
        await h.flush();
        assert.equal(h.live.state.session, 22, "Down + Enter on start screen opens second session");

        // Ctrl+O from inside a session opens the FULL LIST (not the start screen!).
        h.emitView(makeViewEvent(22, { title: "Second Zebra" }));
        await h.flush();
        h.feed("\x0f"); // Ctrl+O
        const fullList = await h.flush();

        assert.match(fullList.text, /Recent \/ Folders/, "Ctrl+O from session opens full list");
        assert.match(
            fullList.plainLines.at(-1) ?? "",
            /Esc back/,
            "full list footer advertises Esc back",
        );

        // Esc with empty filter returns to the session the person came from, so Ctrl+O, Esc is a safe round trip.
        h.feed("\x1b");
        await h.flush();
        assert.equal(
            h.live.state.session,
            22,
            "Esc from full list returns to the previous session",
        );

        // Ctrl+O again, then filter on the full list.
        h.feed("\x0f");
        await h.flush();
        h.feed("/");
        h.type("Zebra");
        await h.flush();

        // Ctrl+D must NOT quit while filter is non-empty!
        h.feed("\x04");
        await h.flush();
        assert.equal(h.quitCount, 0, "Ctrl+D must not quit while filter is active");

        // Clear filter with Esc -> still on full list -> Ctrl+D quits!
        h.feed("\x1b");
        await h.flush();
        h.feed("\x04");
        await h.flush();
        assert.equal(h.quitCount, 1, "Ctrl+D quits on full list when filter is empty");
    } finally {
        h.stop();
    }

    // 2. Ctrl+D quits on start screen directly.
    const q = createScreenHarness({ cols: 80, rows: 24 });

    try {
        q.start(undefined);
        q.emitHello();
        q.emitSessions([{ id: 1, title: "Solo", cwd: "/w", createdAt: 1, updatedAt: 1000 }]);
        await q.flush();
        q.feed("\x04");
        await q.flush();
        assert.equal(q.quitCount, 1, "Ctrl+D must quit on the start screen");
    } finally {
        q.stop();
    }

    // 3. --session ID skips the start screen completely.
    const direct = createScreenHarness({ cols: 80, rows: 24 });

    try {
        direct.start(55);
        direct.emitHello();
        direct.emitView(makeViewEvent(55, { title: "Direct Session" }));
        const frame = await direct.flush();

        assert.equal(direct.live.state.session, 55);
        assert.match(frame.text, /Direct Session/);
        assert.doesNotMatch(frame.text, /all sessions/);
    } finally {
        direct.stop();
    }
});

test("start screen handles 400 sessions (9 rows + total count), widths 40..200, hostile text, and NO_COLOR", async () => {
    const now = 1_700_000_000_000;
    const fourHundred: SessionSummary[] = Array.from({ length: 400 }, (_, i) => ({
        id: 500 - i,
        title: i === 0 ? "Urgent Deploy" : `Session #${500 - i}`,
        cwd: "/srv/code/Development/pi-pocket",
        createdAt: now - 10_000_000,
        updatedAt: now - i * 1000,
        ...(i === 0 ? { waiting: true } : {}),
    }));

    // 400 sessions across every width 40, 44, 60, 80, 110, 120, 200.
    for (const cols of [40, 44, 60, 80, 110, 120, 200]) {
        const rows = cols <= 44 ? 30 : cols === 80 ? 24 : cols === 200 ? 60 : 40;
        const h = createScreenHarness({ cols, rows, clockStartMs: now });

        try {
            h.start(undefined);
            h.emitHello({
                user: { id: "u1", name: "Tanner", role: "owner" },
                server: { home: "/home/owner", pocketVersion: "0.32.0", now },
            });
            h.emitSessions(fourHundred);
            const frame = await h.flush();
            const footer = frame.plainLines.at(-1) ?? "";

            assertAllLinesFit(frame.rawLines, cols, `start400@${cols}x${rows}`);
            assert.match(footer, /\(400\)/, `footer shows total (400) at ${cols} cols`);
            assert.doesNotMatch(footer, /…/, `start footer never cuts a word at ${cols} cols`);
            assert.match(frame.text, /9 · Session/, `shows 9 numbered rows at ${cols}x${rows}`);
            assert.ok(!frame.text.includes("10 · "), "never shows more than 9 numbered rows");
        } finally {
            h.stop();
        }
    }

    // Hostile title/folder on start screen.
    const hostile = createScreenHarness({ cols: 120, rows: 40, clockStartMs: now });

    try {
        hostile.start(undefined);
        hostile.emitHello({ server: { home: "/home/owner", pocketVersion: "0.32.0", now } });
        hostile.emitSessions([
            {
                id: 7,
                title:
                    "\x1b[31m\x1b]8;;javascript:alert(1)\x07\x1b[2J\u202e日本語🚀" +
                    "長いタイトル".repeat(15),
                cwd: "/srv/code/Development/\x1b[32m日本語プロジェクト\x1b[0m/pi-pocket",
                createdAt: now - 10_000,
                updatedAt: now - 1000,
                waiting: true,
            },
        ]);
        const frame = await hostile.flush();
        const raw = frame.rawLines.join("\n");

        assert.ok(!raw.includes("javascript:"));
        assert.ok(!raw.includes("\x1b[2J"));
        assert.ok(!raw.includes("\u202e"));
        assertAllLinesFit(frame.rawLines, 120, "hostile start@120x40");
    } finally {
        hostile.stop();
    }

    // shortenPathTail keeps trailing path segments and uses `~` for home.
    assert.equal(
        shortenPathTail("/srv/code/Development/pi-pocket", 26, "/home/owner"),
        "…/Development/pi-pocket",
    );
    assert.equal(
        shortenPathTail("/home/owner/work/org/Development/pi-pocket", 28, "/home/owner"),
        "~/…/Development/pi-pocket",
    );

    // NO_COLOR start screen has zero ANSI color escapes (both unit and real env process).
    const none = createTheme("none");
    const picker = new Picker();

    picker.activeTheme = none;
    picker.view = "start";
    picker.loaded = true;
    picker.sessions = fourHundred.slice(0, 12);
    picker.serverBase = "https://pocket.example";
    picker.me = { id: "u1", name: "Tanner", role: "owner" };
    picker.pocketVersion = "0.32.0";
    picker.height = () => 39;
    picker.paneRows = () => 40;
    const lines = [
        ...picker.render(120),
        formatFooter("start", {
            width: 120,
            activeTheme: none,
            startInfo: { totalActive: 12, shownCount: 9 },
        }),
    ];

    for (const line of lines) {
        assert.doesNotMatch(line, COLOR_ESCAPE, "NO_COLOR start screen must emit no color escape");
    }

    const out = execFileSync(
        process.execPath,
        [
            "-e",
            `import { Picker } from "./src/tui/picker.ts";
const p = new Picker();
p.view = "start";
p.loaded = true;
p.me = { id: "u1", name: "Tanner", role: "owner" };
p.pocketVersion = "0.32.0";
p.sessions = [{ id: 1, title: "Deploy", cwd: "/tmp/app", createdAt: 1000, updatedAt: Date.now(), waiting: true }];
p.height = () => 39;
p.paneRows = () => 40;
process.stdout.write(p.render(120).join("\\n"));`,
        ],
        {
            cwd: REPO_ROOT,
            env: { ...process.env, NO_COLOR: "1", COLORTERM: "truecolor" },
            encoding: "utf8",
        },
    );

    assert.doesNotMatch(
        out,
        COLOR_ESCAPE,
        "real NO_COLOR=1 start process emits zero color escapes",
    );
    assert.match(out, /Needs you/);
});

test("Needs you respects approvalRights: ineligible waits stay in Recent with waits label", async () => {
    const h = createScreenHarness({ cols: 120, rows: 30, base: "https://pocket.example" });

    try {
        const now = h.clock.now();

        h.start(undefined);
        h.emitHello({
            user: { id: "guest-1", name: "Maya", role: "guest" },
            users: [
                { id: "owner-1", name: "Tanner", role: "owner" },
                { id: "guest-1", name: "Maya", role: "guest" },
            ],
            server: {
                home: "/home/owner",
                pocketVersion: "0.33.0",
                approvalRule: "others",
                now,
            },
        });
        h.emitSessions([
            // Guest's own call under approvalRule="others" -> guest CANNOT allow -> must stay in Recent with `waits`!
            {
                id: 301,
                title: "My Own Tool Call",
                cwd: "/home/owner/dev/a",
                createdAt: now - 50_000,
                updatedAt: now - 10_000,
                waiting: true,
                approval: {
                    id: "ap-own",
                    conversationId: 301,
                    tool: "bash",
                    subject: "npm test",
                    reason: "shell",
                    requestedBy: "guest-1",
                    at: now - 10_000,
                    count: 1,
                },
            },
            // Another person's personal ask form -> guest CANNOT answer -> must stay in Recent with `waits`!
            {
                id: 302,
                title: "Owner Personal Ask",
                cwd: "/home/owner/dev/b",
                createdAt: now - 50_000,
                updatedAt: now - 20_000,
                waiting: true,
                approval: {
                    id: "ap-ask",
                    conversationId: 302,
                    tool: "ask",
                    subject: "Pick deploy target",
                    reason: "question",
                    requestedBy: "owner-1",
                    form: true,
                    at: now - 20_000,
                    count: 1,
                },
            },
            // Someone else's tool call under approvalRule="others" -> guest CAN allow -> MUST be in Needs you!
            {
                id: 303,
                title: "Owner Tool Call",
                cwd: "/home/owner/dev/c",
                createdAt: now - 50_000,
                updatedAt: now - 30_000,
                waiting: true,
                approval: {
                    id: "ap-other",
                    conversationId: 303,
                    tool: "bash",
                    subject: "git status",
                    reason: "shell",
                    requestedBy: "owner-1",
                    at: now - 30_000,
                    count: 1,
                },
            },
        ]);
        const frame = await h.flush();
        const needsIdx = frame.text.indexOf("Needs you");
        const recentIdx = frame.text.indexOf("Recent");
        const ownerCallIdx = frame.text.indexOf("Owner Tool Call");
        const ownCallIdx = frame.text.indexOf("My Own Tool Call");
        const ownerAskIdx = frame.text.indexOf("Owner Personal Ask");

        assert.ok(needsIdx >= 0 && recentIdx > needsIdx);
        assert.ok(
            ownerCallIdx > needsIdx && ownerCallIdx < recentIdx,
            "answerable tool approval must appear under Needs you",
        );
        assert.ok(
            ownCallIdx > recentIdx,
            "guest's own approval under approvalRule=others must stay in Recent",
        );
        assert.ok(ownerAskIdx > recentIdx, "another person's ask question must stay in Recent");
        assert.match(frame.text, /My Own Tool Call.*waits/);
        assert.match(frame.text, /Owner Personal Ask.*waits/);
    } finally {
        h.stop();
    }
});

test("Enter on loading or empty start screen never opens an unpainted session", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });

    try {
        // Start screen is still loading (sessions have not arrived or been painted yet).
        h.start(undefined);
        h.emitHello();
        const loadingFrame = await h.flush();

        assert.match(loadingFrame.text, /Loading sessions/);

        // Sessions arrive, and BEFORE repaint, the user presses Enter -> must NOT open session #77!
        h.emitSessions([
            {
                id: 77,
                title: "Unpainted Session",
                cwd: "/home/owner/dev",
                createdAt: 1000,
                updatedAt: 2000,
            },
        ]);
        h.feed("\r");
        await h.flush();

        assert.equal(
            h.live.state.session,
            undefined,
            "Enter before repaint must not open an unpainted session",
        );

        // Once painted on screen, Enter opens session #77 cleanly.
        h.feed("\r");
        await h.flush();
        assert.equal(h.live.state.session, 77);
    } finally {
        h.stop();
    }
});
