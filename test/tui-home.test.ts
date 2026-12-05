/**
 * End-to-end and layout invariant tests for the pocket-tui home screen (brand block, summary line, preview pane,
 * empty/no-match states, width sweep 40..200, NO_COLOR, and hostile server strings).
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatHeader } from "../src/tui/header.ts";
import { renderBrandBlock } from "../src/tui/home-brand.ts";
import { renderEmptyState } from "../src/tui/home-empty.ts";
import { renderSessionPreview } from "../src/tui/home-preview.ts";
import { formatHomeSummary, summarizeSessions } from "../src/tui/home-summary.ts";
import type { SessionSummary } from "../src/tui/live-types.ts";
import { Picker } from "../src/tui/picker.ts";
import { formatFooter } from "../src/tui/status-bar.ts";
import { createTheme } from "../src/tui/theme.ts";
import { createScreenHarness, stripAnsi } from "./tui-e2e-harness.ts";

const COLOR_ESCAPE = /\x1b\[(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]+)?m/;
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function makeSessions(now: number): SessionSummary[] {
    return [
        {
            id: 9,
            title: "Deploy v2.4 (approval)",
            cwd: "/home/owner/dev/pocket-ops",
            createdAt: now - 3_600_000,
            updatedAt: now - 15_000,
            waiting: true,
            model: "claude-sonnet-4-5",
            worktree: {
                path: "/home/owner/dev/pocket-ops-wt",
                branch: "ops/canary",
                source: "/home/owner/dev/pocket-ops",
            },
            approval: {
                id: "app-1",
                conversationId: 9,
                tool: "bash",
                subject: "git push origin release/v2.4",
                reason: "Remote push requires owner approval",
                requestedBy: "u1",
                at: now - 10_000,
                count: 1,
            },
            people: [
                { id: "u1", name: "Owner" },
                { id: "u2", name: "Maya" },
            ],
            queued: 2,
        },
        {
            id: 8,
            title: "Rollout strategy (ask)",
            cwd: "/home/owner/dev/api-core",
            createdAt: now - 3_500_000,
            updatedAt: now - 40_000,
            waiting: true,
            approval: {
                id: "app-2",
                conversationId: 8,
                tool: "ask",
                subject: "Rollout strategy",
                reason: "Choose canary percentage",
                requestedBy: "u1",
                form: true,
                at: now - 30_000,
                count: 2,
            },
        },
        {
            id: 7,
            title: "Model error (400)",
            cwd: "/home/owner/dev/api-core",
            createdAt: now - 7_200_000,
            updatedAt: now - 120_000,
            failed: true,
            failure: "Invalid request (400): context length exceeded maximum window.",
            model: "gpt-5",
        },
        {
            id: 6,
            title: "Active refactor",
            cwd: "/home/owner/dev/shop-web",
            createdAt: now - 7_200_000,
            updatedAt: now - 180_000,
            busy: true,
            background: 2,
            subagents: { busy: 1, done: 2 },
        },
        {
            id: 5,
            title: "Checkout v2 architecture",
            cwd: "/home/owner/dev/shop-web",
            createdAt: now - 10_000_000,
            updatedAt: now - 300_000,
        },
        {
            id: 4,
            title: "Archived old spike",
            cwd: "/home/owner/dev/old",
            createdAt: now - 20_000_000,
            updatedAt: now - 10_000_000,
            archived: true,
            failed: true,
        },
    ];
}

function assertAllLinesFit(lines: readonly string[], width: number, label: string): void {
    for (let i = 0; i < lines.length; i++) {
        const w = visibleWidth(lines[i]!);

        assert.ok(
            w <= width,
            `${label} row ${i} overflows ${width} cols (got ${w}): ${JSON.stringify(stripAnsi(lines[i]!))}`,
        );
    }
}

test("home brand block follows tall-pane & full-list-height rule at 120x40, 44x30, and never shows at 80x24", async () => {
    // 1. 120x40 with 5 active sessions: brand block shows host, name/role, and version.
    const wide = createScreenHarness({
        cols: 120,
        rows: 40,
        base: "https://pocket.example:8443",
    });

    try {
        wide.start(undefined);
        wide.emitHello({
            user: { id: "u1", name: "Tanner", role: "owner" },
            server: { home: "/home/owner", pocketVersion: "0.32.0", now: wide.clock.now() },
        });
        wide.emitSessions(makeSessions(wide.clock.now()));
        await wide.flush();
        wide.feed("s");
        const frame = await wide.flush();

        assert.match(frame.text, /╭───╮/, "120x40 with short list must show brand mark");
        assert.match(frame.text, /│ π │\s+Pi Pocket/, "brand block must show wordmark");
        assert.match(frame.text, /pocket\.example:8443/, "brand meta must show server host");
        assert.match(
            frame.text,
            /Tanner · owner/,
            "brand meta must show Name · role when distinct",
        );
        assert.doesNotMatch(frame.text, /Tanner \(owner\)/, "must not use parenthesized role");
        assert.match(frame.text, /v0\.32\.0/, "brand meta must show Pi Pocket version when known");
        assertAllLinesFit(frame.rawLines, 120, "120x40 brand");

        // A long list (40 sessions) keeps the brand block on a pane of 36 rows or more: the list scrolls anyway.
        const many = Array.from({ length: 40 }, (_, i) => ({
            id: 100 + i,
            title: `Long list session ${i + 1}`,
            cwd: "/home/owner/dev/app",
            createdAt: wide.clock.now() - 10_000,
            updatedAt: wide.clock.now() - i * 1000,
        }));

        wide.emitSessions(many);
        const crowded = await wide.flush();

        assert.match(crowded.text, /╭───╮/, "120x40 must keep the brand block with a long list");
        assertAllLinesFit(crowded.rawLines, 120, "120x40 brand with a long list");

        // Under 36 rows a long list takes the space back: the one-line header replaces the brand block.
        wide.terminal.resize(120, 34);
        const shorter = await wide.flush();

        assert.doesNotMatch(
            shorter.text,
            /╭───╮/,
            "120x34 must drop the brand block when the list would lose height",
        );
        assert.match(shorter.plainLines[0] ?? "", /π Pi Pocket/, "compact header replaces brand");
    } finally {
        wide.stop();
    }

    // 2. 44x30 (iPhone): brand block shows when list fits, drops when list is long.
    const phone = createScreenHarness({ cols: 44, rows: 30, base: "http://127.0.0.2:18800" });

    try {
        phone.start(undefined);
        phone.emitHello({
            user: { id: "u1", name: "Owner", role: "owner" },
            server: { home: "/home/owner", pocketVersion: "0.32.0", now: phone.clock.now() },
        });
        phone.emitSessions(makeSessions(phone.clock.now()));
        await phone.flush();
        phone.feed("s");
        const phoneShort = await phone.flush();

        assert.match(phoneShort.text, /╭───╮/, "44x30 with short list must show brand block");
        assert.match(phoneShort.text, /127\.0\.0\.2:18800/, "44x30 brand meta shows host");
        assert.doesNotMatch(phoneShort.text, /undefined/, "never renders undefined");
        assertAllLinesFit(phoneShort.rawLines, 44, "44x30 brand");

        const manyPhone = Array.from({ length: 24 }, (_, i) => ({
            id: 200 + i,
            title: `Session ${i + 1}`,
            cwd: "/home/owner/dev/app",
            createdAt: phone.clock.now() - 10_000,
            updatedAt: phone.clock.now() - i * 1000,
        }));

        phone.emitSessions(manyPhone);
        const phoneCrowded = await phone.flush();

        assert.doesNotMatch(
            phoneCrowded.text,
            /╭───╮/,
            "44x30 must drop brand block when 24 sessions need the vertical space",
        );
        assertAllLinesFit(phoneCrowded.rawLines, 44, "44x30 crowded");
    } finally {
        phone.stop();
    }

    // 3. 80x24: brand block NEVER shows (even with 1 session or empty), and resizing to 120x40 reveals it cleanly.
    const classic = createScreenHarness({ cols: 80, rows: 24 });

    try {
        classic.start(undefined);
        classic.emitHello({
            server: { home: "/home/owner", now: classic.clock.now() },
        });
        classic.emitSessions(makeSessions(classic.clock.now()).slice(0, 2));
        const frame24 = await classic.flush();

        assert.doesNotMatch(frame24.text, /╭───╮/, "80x24 must never show brand block");
        assert.match(frame24.plainLines[0] ?? "", /π Pi Pocket/, "80x24 keeps one-line header");
        assert.doesNotMatch(frame24.text, /vundefined/, "missing version leaves no placeholder");

        // Resize to 120x40: brand block and preview appear without artifacts.
        classic.terminal.resize(120, 40);
        const resized = await classic.flush();

        assert.match(resized.text, /╭───╮/, "resizing 80x24 -> 120x40 shows brand block");
        assert.match(resized.text, /│\s+#9/, "resizing 80x24 -> 120x40 shows preview pane");
        assertAllLinesFit(resized.rawLines, 120, "resized 120x40");
    } finally {
        classic.stop();
    }
});

test("home summary line counts match active list, update on state change, and fit one line at 44 cols", async () => {
    const h = createScreenHarness({ cols: 120, rows: 40 });

    try {
        h.start(undefined);
        h.emitHello({ server: { home: "/home/owner", now: h.clock.now() } });
        h.feed("s");
        const now = h.clock.now();
        const sessions = makeSessions(now);

        // Add one limited and one unread-done session.
        sessions.push(
            {
                id: 3,
                title: "Rate limited task",
                cwd: "/home/owner/dev/api-core",
                createdAt: now - 500_000,
                updatedAt: now - 50_000,
                limited: now + 90_000,
            },
            {
                id: 2,
                title: "Freshly finished",
                cwd: "/home/owner/dev/shop-web",
                createdAt: now - 500_000,
                updatedAt: now - 10_000,
                endedAt: now + 1000,
            },
        );
        h.emitSessions(sessions);
        const busyFrame = await h.flush();

        // Archived failed session #4 must NOT be counted in active failure summary.
        assert.match(
            busyFrame.text,
            /2 waiting · 1 failed · 1 limited · 1 working · 1 done/,
            "summary line must show exact non-zero counts in priority order",
        );

        // Resize to 44x30: summary must fit on one line without mid-word truncation.
        h.terminal.resize(44, 30);
        const narrowBusy = await h.flush();
        const summaryRow = narrowBusy.plainLines.find((line) => line.includes("2 waiting"));

        assert.ok(summaryRow !== undefined, "44-col summary line must be present");
        assert.ok(visibleWidth(summaryRow) <= 44, "44-col summary fits on one line");
        assert.doesNotMatch(summaryRow, /\w…/, "summary must not truncate mid-word");

        // Transition all sessions to calm idle -> summary updates live to "All quiet".
        h.terminal.resize(120, 40);
        h.emitSessions([
            {
                id: 5,
                title: "Checkout v2 architecture",
                cwd: "/home/owner/dev/shop-web",
                createdAt: now - 10_000_000,
                updatedAt: now - 300_000,
            },
            {
                id: 1,
                title: "API latency notes",
                cwd: "/home/owner/dev/api-core",
                createdAt: now - 20_000_000,
                updatedAt: now - 600_000,
            },
        ]);
        const quietFrame = await h.flush();

        assert.match(quietFrame.text, /All quiet/, "calm line shows when nothing needs attention");
        assert.doesNotMatch(quietFrame.text, /0 waiting|0 failed|0 working/);
    } finally {
        h.stop();
    }
});

test("preview pane follows selection with zero extra requests, omits unknown fields, and hides below 110 cols", async () => {
    const h = createScreenHarness({ cols: 120, rows: 40 });

    try {
        h.start(undefined);
        h.emitHello({
            models: [
                {
                    provider: "anthropic",
                    id: "claude-sonnet-4-5",
                    name: "Claude Sonnet 4.5",
                    contextWindow: 200_000,
                    reasoning: true,
                    images: true,
                    levels: ["off", "high"],
                },
            ],
            server: { home: "/home/owner", now: h.clock.now() },
        });
        h.emitSessions(makeSessions(h.clock.now()));
        const first = await h.flush();

        // Session #9 is selected first: has branch, worktree, model, queued, approval, and people.
        assert.match(first.text, /│\s+#9 · ! Waiting/);
        assert.match(first.text, /Waits for your approval/, "preview explains approval wait");
        assert.match(first.text, /⎇ ops\/canary/, "preview shows worktree branch when known");
        assert.match(first.text, /Worktree\s+~\/dev\/pocket-ops-wt/, "preview shows worktree path");
        assert.match(first.text, /Sonnet 4\.5/, "preview resolves friendly model name");
        assert.match(first.text, /Queued\s+2 messages/, "preview shows queued count when present");
        assert.match(first.text, /People\s+Owner, Maya/, "preview shows people present");
        assert.match(
            first.text,
            /git push origin release\/v2\.4/,
            "preview shows approval subject",
        );
        assert.match(first.text, /Remote push requires owner/, "preview shows approval reason");

        const callsBeforeMove = h.client.calls.length;

        // Move down to #8 (ask), #7 (failed), #6 (working + subagents + bg), #5 (plain idle without branch/model).
        h.feed("\x1b[B"); // #8
        const onAsk = await h.flush();

        assert.match(onAsk.text, /Pi asks a question/, "preview explains ask-card wait");

        h.feed("\x1b[B"); // #7
        const onFailed = await h.flush();

        assert.match(onFailed.text, /│\s+#7 · ✗ Failed/);
        assert.match(onFailed.text, /Last run failed/);
        assert.match(onFailed.text, /context length/);
        assert.match(onFailed.text, /exceeded maximum window/);
        assert.doesNotMatch(onFailed.text, /Branch/, "session without branch omits Branch row");

        h.feed("\x1b[B"); // #6
        const onWorking = await h.flush();

        assert.match(onWorking.text, /│\s+#6 · ● Working/);
        assert.match(onWorking.text, /1 working, 2 done/, "preview shows subagent counts");
        assert.match(onWorking.text, /2 running/, "preview shows running background tasks");

        h.feed("\x1b[B"); // #5 (minimal fields only)
        const onPlain = await h.flush();

        assert.match(
            onPlain.text,
            /│\s+#5 · Idle/,
            "idle preview must show '#5 · Idle' with no duplicate dot",
        );
        assert.doesNotMatch(
            onPlain.text,
            /·\s*·/,
            "no joined home line may leave an empty separator",
        );
        assert.doesNotMatch(onPlain.text, /│\s+Branch/, "plain session omits Branch");
        assert.doesNotMatch(onPlain.text, /│\s+Model/, "plain session omits Model");
        assert.doesNotMatch(onPlain.text, /undefined|—/, "never shows placeholders");
        assert.equal(
            h.client.calls.length,
            callsBeforeMove,
            "moving selection must trigger zero extra server requests",
        );

        // Shrink below 110 cols (109x40): preview disappears completely.
        h.terminal.resize(109, 40);
        const underLimit = await h.flush();

        assert.doesNotMatch(underLimit.text, /│\s+#5/, "preview pane must be absent at 109 cols");
        assert.doesNotMatch(underLimit.text, /Updated\s+5m ago/);
        assertAllLinesFit(underLimit.rawLines, 109, "109x40 no preview");
    } finally {
        h.stop();
    }
});

test("empty state and filter no-match state render centered instructions and recover cleanly", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(undefined);
        h.emitHello({ server: { home: "/home/owner", now: h.clock.now() } });
        h.emitSessions([]);
        await h.flush();
        h.feed("s");
        const empty = await h.flush();

        assert.match(empty.text, /No sessions yet/);
        assert.match(empty.text, /n \/ Ctrl\+N/);
        assert.doesNotMatch(
            empty.plainLines.slice(4, -1).join("\n"),
            /\/\s+filter/,
            "empty state must not advertise / filter when there is nothing to filter",
        );
        assert.match(empty.text, /\?\s+help/);
        assertAllLinesFit(empty.rawLines, 80, "80x24 empty");

        // Also check narrow 44x30 empty state: brand block + centered stacked keys fit cleanly.
        h.terminal.resize(44, 30);
        const narrowEmpty = await h.flush();

        assert.match(narrowEmpty.text, /╭───╮/);
        assert.match(narrowEmpty.text, /No sessions yet/);
        assert.match(narrowEmpty.text, /n \/ Ctrl\+N/);
        assertAllLinesFit(narrowEmpty.rawLines, 44, "44x30 empty");

        // Populate sessions and type a filter that matches nothing.
        h.emitSessions(makeSessions(h.clock.now()));
        await h.flush();
        h.feed("/");
        h.type("zzzz-no-match");
        const noMatch = await h.flush();

        assert.match(noMatch.text, /No sessions match/);
        assert.match(noMatch.text, /Esc\s+clear filter/);
        assertAllLinesFit(noMatch.rawLines, 44, "44x30 no-match");

        // Esc clears filter and restores sessions.
        h.feed("\x1b");
        const restored = await h.flush();

        assert.match(restored.text, /Deploy v2\.4/);
    } finally {
        h.stop();
    }
});

test("no line overflows pane width at 40, 44, 60, 80, 110, 120, and 200 columns", async () => {
    const widths = [40, 44, 60, 80, 110, 120, 200];

    for (const cols of widths) {
        const rows = cols <= 44 ? 30 : cols === 80 ? 24 : cols === 200 ? 60 : 40;
        const h = createScreenHarness({ cols, rows, base: "https://pocket.example" });

        try {
            h.start(undefined);
            h.emitHello({
                user: { id: "u1", name: "Owner", role: "owner" },
                server: { home: "/home/owner", pocketVersion: "0.32.0", now: h.clock.now() },
            });

            // 1. Empty state on full list
            h.feed("s");
            h.emitSessions([]);
            const emptyFrame = await h.flush();

            assertAllLinesFit(emptyFrame.rawLines, cols, `empty@${cols}x${rows}`);

            // 2. Populated Recent
            h.emitSessions(makeSessions(h.clock.now()));
            const recentFrame = await h.flush();

            assertAllLinesFit(recentFrame.rawLines, cols, `recent@${cols}x${rows}`);

            const footer = recentFrame.plainLines.at(-1) ?? "";

            assert.match(footer, /m menu/, `footer keeps m menu at ${cols} cols`);
            assert.match(footer, /\? help/, `footer keeps ? help at ${cols} cols`);
            assert.doesNotMatch(footer, /…/, `footer never truncates mid-word at ${cols} cols`);

            // 3. Populated Folders
            h.feed("\t");
            const folderFrame = await h.flush();

            assertAllLinesFit(folderFrame.rawLines, cols, `folders@${cols}x${rows}`);
        } finally {
            h.stop();
        }
    }
});

test("NO_COLOR mode emits zero ANSI color escapes across home screen components and process env", () => {
    const none = createTheme("none");
    const now = 1_700_000_000_000;
    const sessions = makeSessions(now);
    const seen = new Map<number, number>();
    const counts = summarizeSessions(sessions, seen, now);

    const picker = new Picker();

    picker.activeTheme = none;
    picker.sessions = sessions;
    picker.loaded = true;
    picker.serverBase = "https://pocket.example";
    picker.serverHome = "/home/owner";
    picker.me = { id: "u1", name: "Owner", role: "owner" };
    picker.pocketVersion = "0.32.0";
    picker.sinceServer = now;

    for (const [cols, rows] of [
        [44, 30],
        [80, 24],
        [120, 40],
    ] as const) {
        picker.height = () => rows - 1;
        picker.paneRows = () => rows;
        const lines = [
            ...picker.render(cols),
            formatFooter("picker", { width: cols, activeTheme: none }),
        ];

        assertAllLinesFit(lines, cols, `NO_COLOR@${cols}x${rows}`);

        for (const line of lines) {
            assert.doesNotMatch(
                line,
                COLOR_ESCAPE,
                `NO_COLOR must emit no color escape at ${cols}x${rows}: ${JSON.stringify(line)}`,
            );
        }

        const joined = lines.map(stripAnsi).join("\n");

        assert.match(joined, /Pi Pocket/);
        assert.match(joined, /2 waiting/);
    }

    // Check individual pure helpers under NO_COLOR too.
    const helperLines = [
        ...renderBrandBlock(
            120,
            {
                serverBase: "https://pocket.example",
                me: { id: "u1", name: "Owner", role: "owner" },
                pocketVersion: "0.32.0",
                connection: "open",
                signIn: false,
            },
            none,
        ),
        formatHomeSummary(counts, 120, { activeTheme: none }),
        ...renderSessionPreview(sessions[0]!, 40, 20, {
            now,
            serverHome: "/home/owner",
            unread: false,
            activeTheme: none,
        }),
        ...renderEmptyState({
            width: 80,
            height: 15,
            filter: "",
            archivedCount: 0,
            activeTheme: none,
        }),
        formatHeader(
            "picker",
            {
                connection: "open",
                signIn: false,
                error: undefined,
                me: { id: "u1", name: "Owner", role: "owner" },
                session: undefined,
                missing: undefined,
                view: undefined,
            },
            80,
            none,
        ),
    ];

    for (const line of helperLines) {
        assert.doesNotMatch(line, COLOR_ESCAPE, `helper emitted color escape under NO_COLOR`);
    }

    // Subprocess check with real NO_COLOR=1 in environment.
    const out = execFileSync(
        process.execPath,
        [
            "-e",
            `import { Picker } from "./src/tui/picker.ts";
const p = new Picker();
p.loaded = true;
p.serverBase = "https://pocket.example";
p.me = { id: "u1", name: "Owner", role: "owner" };
p.pocketVersion = "0.32.0";
p.sessions = [{ id: 1, title: "Hello", cwd: "/tmp/app", createdAt: 1000, updatedAt: Date.now(), waiting: true }];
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

    assert.doesNotMatch(out, COLOR_ESCAPE, "real NO_COLOR=1 process must emit zero color escapes");
    assert.match(out, /Pi Pocket/);
    assert.match(out, /1 waiting/);
});

test("hostile server titles, folders, branches, and metadata never leak escapes or break layout", async () => {
    const hostileTitle =
        "\x1b[31m\x1b]8;;javascript:alert(1)\x07\x1b[2J\u202e日本語セッションタイトル🚀e\u0301 " +
        "超長いタイトルテスト".repeat(12);
    const hostileFolder = "/home/owner/dev/\x1b[32m日本語フォルダ名テストプロジェクト\x1b[0m/サブ";
    const hostileBranch = "feat/\x1b[35m日本語ブランチ🚀\x1b[0m-" + "x".repeat(80);
    const hostileError = "\x1b]2;pwned\x07Boom\r\n\t" + "エラー詳細テスト".repeat(20);

    for (const cols of [40, 44, 80, 110, 120, 200]) {
        const rows = cols <= 44 ? 30 : cols === 80 ? 24 : 40;
        const h = createScreenHarness({ cols, rows, base: "https://pocket.example" });

        try {
            h.start(undefined);
            h.emitHello({
                user: { id: "u1", name: "Evil\x1b[2J日本語🚀", role: "owner\x1b[31m" },
                server: {
                    home: "/home/owner",
                    pocketVersion: "0.32.0\x1b]0;evil\x07",
                    now: h.clock.now(),
                },
            });
            h.emitSessions([
                {
                    id: 77,
                    title: hostileTitle,
                    cwd: hostileFolder,
                    createdAt: h.clock.now() - 10_000,
                    updatedAt: h.clock.now() - 1000,
                    failed: true,
                    failure: hostileError,
                    model: "claude-\x1b[31m日本語モデル",
                    worktree: {
                        path: hostileFolder,
                        branch: hostileBranch,
                        source: hostileFolder,
                    },
                },
            ]);
            const frame = await h.flush();
            const rawAll = frame.rawLines.join("\n");

            assert.ok(!rawAll.includes("javascript:"), "OSC 8 attack URL must be stripped");
            assert.ok(!rawAll.includes("\x1b[2J"), "screen-clear CSI must be stripped");
            assert.ok(!rawAll.includes("\x1b]2;pwned"), "OSC 2 title spoof must be stripped");
            assert.ok(!rawAll.includes("\u202e"), "BiDi override must be stripped");
            assertAllLinesFit(frame.rawLines, cols, `hostile@${cols}x${rows}`);
        } finally {
            h.stop();
        }
    }
});

test("polish 1-6: no duplicate separators, identity dedup, 200-col cap, full-height panel, balanced 44-col empty, and working empty footer", async () => {
    // 1 & 2: Identity dedup (`Owner` once when name===role, `Name · role` when distinct) and no `· ·` separators.
    const wide = createScreenHarness({
        cols: 200,
        rows: 60,
        base: "http://127.0.0.2:18800",
    });

    try {
        wide.start(undefined);
        wide.emitHello({
            user: { id: "u1", name: "Owner", role: "owner" },
            server: { home: "/home/owner", pocketVersion: "0.32.0", now: wide.clock.now() },
        });
        wide.emitSessions(makeSessions(wide.clock.now()));
        await wide.flush();
        wide.feed("s");
        const frame200 = await wide.flush();

        assert.match(
            frame200.text,
            /127\.0\.0\.2:18800 · Owner · v0\.32\.0/,
            "when name equals role ignoring case, identity shows once",
        );
        assert.doesNotMatch(frame200.text, /Owner \(owner\)|Owner · owner/i);
        assert.doesNotMatch(frame200.text, /·\s*·/, "no double separator anywhere on home screen");

        // 3: At 200x60, list is capped at <= 100 cols, preview up to 72 cols, and rule/summary/tabs match total width (175).
        const ruleRow = frame200.plainLines.find((line) => line.includes("───┬───"));

        assert.ok(ruleRow !== undefined, "wide home hairline must join preview divider with ┬");
        const teeCol = ruleRow.indexOf("┬");

        assert.ok(
            teeCol <= 102,
            `list column must stay capped around 100 cols at 200-col pane (┬ at ${teeCol})`,
        );
        const ruleRightEdge = ruleRow.trimEnd().length;

        assert.ok(
            ruleRightEdge <= 176 && ruleRightEdge >= 170,
            `top rule must match capped content block (~175 cols, got ${ruleRightEdge})`,
        );

        const summaryRow = frame200.plainLines.find((line) => line.includes("5 sessions"));
        const tabsRow = frame200.plainLines.find((line) => line.includes("Recent / Folders"));

        assert.ok(summaryRow !== undefined && tabsRow !== undefined);
        assert.equal(
            summaryRow.trimEnd().length,
            ruleRightEdge,
            "summary right edge must align with top rule",
        );
        assert.equal(
            tabsRow.trimEnd().length,
            ruleRightEdge,
            "tabs right edge must align with top rule",
        );

        // 4: Vertical preview border runs the FULL height of the list region down to the hint line.
        const ruleIdx = frame200.plainLines.indexOf(ruleRow);
        const footerIdx = frame200.plainLines.length - 1;
        const bodyRows = frame200.plainLines.slice(ruleIdx + 1, footerIdx);

        assert.ok(bodyRows.length >= 40, "200x60 body must span full pane height");

        for (let i = 0; i < bodyRows.length; i++) {
            assert.equal(
                bodyRows[i]![teeCol],
                "│",
                `preview border │ must run down row ${i} directly under ┬`,
            );
        }

        // 7: Consistent 2-space left margin across brand, summary, filter, rule, heading, and footer.
        const brandTop = frame200.plainLines.find((line) => line.includes("╭───╮")) ?? "";
        const footer200 = frame200.plainLines[footerIdx] ?? "";

        assert.equal(brandTop.indexOf("╭"), 2, "brand starts at col 2");
        assert.equal(summaryRow.indexOf("2"), 2, "summary starts at col 2");
        assert.equal(tabsRow.indexOf("/"), 2, "filter starts at col 2");
        assert.equal(ruleRow.indexOf("─"), 2, "hairline starts at col 2");
        assert.equal(footer200.indexOf("Enter"), 2, "footer starts at col 2");
    } finally {
        wide.stop();
    }

    // 5 & 6: Empty state at 44x30 wraps with no orphan word, and empty/no-match footer hides `Enter open`.
    const phone = createScreenHarness({ cols: 44, rows: 30, base: "http://127.0.0.2:18800" });

    try {
        phone.start(undefined);
        phone.emitHello({
            user: { id: "u1", name: "Owner", role: "owner" },
            server: { home: "/home/owner", pocketVersion: "0.32.0", now: phone.clock.now() },
        });
        phone.emitSessions([]);
        await phone.flush();
        phone.feed("s");
        const empty44 = await phone.flush();
        const emptyFooter = empty44.plainLines.at(-1) ?? "";

        assert.doesNotMatch(
            emptyFooter,
            /Enter open/,
            "empty home footer must not offer Enter open",
        );
        assert.match(emptyFooter, /n \/ Ctrl\+N new/, "empty home footer offers new session");
        assert.match(emptyFooter, /\? help/, "empty home footer offers help");
        assert.equal(emptyFooter.indexOf("n"), 2, "empty footer starts at col 2");

        // No single orphan word (such as "folder.") on its own line in the empty state message.
        const ruleIdx = empty44.plainLines.findIndex((line) => line.includes("──────"));
        const emptyBody = empty44.plainLines.slice(ruleIdx + 1, -1);
        const messageLines = emptyBody.filter(
            (line) =>
                line.trim() !== "" &&
                !line.includes("new session") &&
                !line.includes("filter") &&
                !line.includes("help"),
        );

        assert.ok(messageLines.length >= 1, "empty state message must render");

        for (const line of messageLines) {
            assert.ok(
                line.trim().split(/\s+/).length >= 2,
                `empty state line must not be a single orphan word: ${JSON.stringify(line)}`,
            );
        }

        // Now populate sessions, filter to no match -> footer hides Enter open and offers Esc clear!
        phone.emitSessions(makeSessions(phone.clock.now()));
        await phone.flush();
        phone.feed("/");
        phone.type("zzzz-no-match");
        const noMatch44 = await phone.flush();
        const noMatchFooter = noMatch44.plainLines.at(-1) ?? "";

        assert.doesNotMatch(
            noMatchFooter,
            /Enter open/,
            "no-match footer must not offer Enter open",
        );
        assert.match(noMatchFooter, /Esc clear/, "no-match footer offers Esc clear");
        assert.match(noMatchFooter, /\? help/, "no-match footer offers help");

        // Clearing filter restores populated footer with Enter open!
        phone.feed("\x1b");
        const restored44 = await phone.flush();

        assert.match(
            restored44.plainLines.at(-1) ?? "",
            /Enter open/,
            "clearing filter restores Enter open in footer",
        );
    } finally {
        phone.stop();
    }
});
