/**
 * End-to-end regression tests for Round 4 Part B (closing every partly-fixed Round-1 finding from REVIEW_R2.md):
 * findings 1, 3, 4, 5, 6, 13, 14, 17, 18, and 28 (real-process PTY exit check).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ApiError, PocketClient, type UploadedAttachment } from "../src/tui/client.ts";
import { createScreenHarness, kittyKey, makeViewEvent } from "./tui-e2e-harness.ts";

test("finding 1 (Part B): rename input, autocomplete menu, recalled history, and queued edit sanitize terminal escapes", async () => {
    const h = createScreenHarness({ cols: 48, rows: 20 });
    const INERT_SGR = "\x1b[38;5;196m";
    const EVIL_OSC52 = "\x1b]52;c;cHduZWQ=\x07";

    try {
        // 1. Rename dialog in picker must strip escapes from raw server title before entering Input buffer.
        h.start(undefined);
        h.emitHello({
            server: {
                home: "/home/owner",
                extensionCommands: [
                    {
                        id: "ext:evil",
                        name: `ping${INERT_SGR}`,
                        args: `<arg${EVIL_OSC52}>`,
                        description: `Desc ${INERT_SGR} ${EVIL_OSC52}`,
                    },
                ],
            },
        });
        h.emitSessions([
            {
                id: 1,
                title: `Safe${INERT_SGR}Title${EVIL_OSC52}`,
                cwd: "/home/owner/dev",
                createdAt: 100,
                updatedAt: 200,
            },
        ]);
        await h.flush();

        h.terminal.clearOutput();
        h.feed("\x12"); // Ctrl+R opens Rename InputOverlay
        const renameFrame = await h.flush();

        assert.match(renameFrame.text, /SafeTitle/);
        assert.ok(
            !h.terminal.output.includes(INERT_SGR) && !h.terminal.output.includes("]52;"),
            "rename dialog must never emit unsanitized escape sequences from server title",
        );
        h.feed("\x1b");
        await h.flush();

        // 2. Session completion menu (`/` and `@`), recalled history (`↑`), and queued edit must sanitize escapes.
        h.screen.openSession(1);
        h.client.on("files", async () => ({
            files: [`src/${INERT_SGR}evil${EVIL_OSC52}.ts`],
            version: "v1",
        }));
        h.client.on("editQueued", async () => ({
            text: `queued${INERT_SGR}text${EVIL_OSC52}`,
            attachments: [],
        }));
        h.emitView(
            makeViewEvent(1, {
                title: "Clean Session",
                order: [1],
                entries: [
                    {
                        id: 1,
                        kind: "user",
                        at: 100,
                        from: "Owner",
                        text: `hist${INERT_SGR}line${EVIL_OSC52}`,
                        images: 0,
                    },
                ],
                inbox: [{ id: 9, text: "queued", mode: "steer" }],
            }),
        );
        await h.flush();

        // Recall history with Up arrow.
        h.terminal.clearOutput();
        h.feed("\x1b[A");
        const recalled = await h.flush();

        assert.match(recalled.text, /histline/);
        assert.ok(
            !h.terminal.output.includes(INERT_SGR) && !h.terminal.output.includes("]52;"),
            "recalled history must never write raw escapes to terminal",
        );
        h.feed("\x03"); // clear composer
        await h.flush();

        // Trigger `/` autocomplete menu with malicious extension command.
        h.terminal.clearOutput();
        h.type("/pi");
        await h.flush();
        assert.ok(
            !h.terminal.output.includes(INERT_SGR) && !h.terminal.output.includes("]52;"),
            "slash autocomplete menu must sanitize command labels/descriptions",
        );
        h.feed("\x1b");
        h.feed("\x03");
        await h.flush();

        // Trigger queue edit with malicious queued text.
        h.terminal.clearOutput();
        h.feed("\x11"); // Ctrl+Q open queue overlay
        await h.flush();
        h.feed("e"); // Edit queued item
        const afterEdit = await h.flush();

        assert.match(afterEdit.text, /queuedtext/);
        assert.ok(
            !h.terminal.output.includes(INERT_SGR) && !h.terminal.output.includes("]52;"),
            "edited queued text must never write raw escapes to terminal",
        );
    } finally {
        h.stop();
    }
});

test("finding 3 (Part B): Esc from non-secret field 2 and leaving for picker both drop earlier secret field 1", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });
    const SECRET_1 = "TOP_SECRET_ALPHA_3";
    const SECRET_2 = "FRESH_SECRET_BETA_3";

    try {
        h.start(1);
        h.emitHello();
        const twoFieldAsk = {
            id: "ask-2f",
            tool: "ask",
            subject: "Credentials",
            reason: "",
            requestedBy: "u1",
            form: {
                title: "Sign-in",
                submit: "Send",
                fields: [
                    { name: "token", label: "API token", secret: true },
                    { name: "region", label: "Region", secret: false },
                ],
            },
        };

        h.emitView(makeViewEvent(1, { title: "Secrets", approvals: [twoFieldAsk] }));
        await h.flush();

        // Tab into card, enter secret in field 1, advance to non-secret field 2.
        h.feed("\t");
        await h.flush();
        h.type(SECRET_1);
        h.feed("\r");
        const onField2 = await h.flush();

        assert.match(onField2.text, /Region/);
        assert.ok(!h.terminal.output.includes(SECRET_1));

        // Leave with Esc on non-secret field 2 -> MUST drop field 1's secret and reset to field 1!
        h.feed("\x1b");
        await h.flush();

        // Return with Tab: must be back on field 1 (API token), NOT field 2 with old secret buffered!
        h.feed("\t");
        const returned = await h.flush();

        assert.match(returned.text, /API token/);
        h.type("us-east-1");
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "after Esc reset, first Enter must fill field 1 rather than submitting old secret from field 2",
        );

        // Now leave for picker (`Ctrl+O`) after typing a secret in field 1 -> returning must also drop the secret!
        h.feed("\x1b"); // back to composer
        await h.flush();
        h.feed("\t"); // back to card (field 1)
        await h.flush();
        h.type(SECRET_2);
        h.feed("\r"); // advance to field 2
        await h.flush();

        h.feed("\x0f"); // Ctrl+O -> open picker!
        await h.flush();
        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Secrets", approvals: [twoFieldAsk] }));
        await h.flush();

        h.feed("\t"); // re-enter card
        const afterPicker = await h.flush();

        assert.match(afterPicker.text, /API token/, "returning from picker must reset secret form");
        h.type("clean-token");
        h.feed("\r");
        await h.flush();
        h.type("eu-west-1");
        h.feed("\r");
        await h.flush();

        const answerCall = h.client.calls.find((c) => c.method === "answer");

        assert.ok(answerCall !== undefined);
        const submitted = answerCall.args[2] as Record<string, string>;

        assert.equal(submitted.token, "clean-token");
        assert.equal(submitted.region, "eu-west-1");
        assert.notEqual(submitted.token, SECRET_1);
        assert.notEqual(submitted.token, SECRET_2);
    } finally {
        h.stop();
    }
});

test("finding 4 (Part B): replacement approval in one view update revokes focus and refuses y meant for predecessor", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Consent",
                approvals: [
                    {
                        id: "appr-A",
                        tool: "read",
                        subject: "README.md",
                        reason: "Safe read",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();

        // User explicitly Tabs into approval A to review it.
        h.feed("\t");
        const reviewingA = await h.flush();

        assert.match(reviewingA.text, /Allow read\?/);

        // In ONE view update (no intervening empty list), another person answers A and approval B arrives!
        h.emitView(
            makeViewEvent(1, {
                title: "Consent",
                approvals: [
                    {
                        id: "appr-B",
                        tool: "bash",
                        subject: "rm -rf /tmp/x",
                        reason: "Dangerous",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        const replaced = await h.flush();

        assert.match(replaced.text, /Approval changed to bash/i);

        // User presses `y` (meant for A): MUST NOT allow B!
        h.feed("y");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "y meant for approval A must NEVER allow replacement approval B without a second review",
        );

        // Clear the 'y' that safely landed in the composer, then explicitly Tab to review B and press y.
        h.feed("\x03");
        await h.flush();
        h.feed("\t");
        await h.flush();
        h.feed("y");
        await h.flush();

        const answers = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(answers.length, 1);
        assert.equal(answers[0]!.args[0], "appr-B");
        assert.equal(answers[0]!.args[1], true);
    } finally {
        h.stop();
    }
});

test("finding 5 (Part B): queue edit preserves existing non-empty draft/attachments separately and delayed upload stays isolated", async () => {
    const h = createScreenHarness({ cols: 90, rows: 24 });
    const dir = mkdtempSync(join(tmpdir(), "pt-f5-"));
    const fileA = join(dir, "orig.txt");
    const fileB = join(dir, "late.txt");

    try {
        writeFileSync(fileA, "orig", "utf8");
        writeFileSync(fileB, "late", "utf8");

        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Draft Isolation",
                inbox: [{ id: 101, text: "queued item text", mode: "steer" }],
            }),
        );
        await h.flush();

        // Attach orig.txt and type an existing draft BEFORE opening Queue Overlay.
        h.type(`/attach ${fileA}`);
        h.feed("\r");
        await h.flush();
        h.feed("\r");

        for (let i = 0; i < 40 && !h.client.calls.some((c) => c.method === "uploadFile"); i++) {
            await new Promise((r) => setTimeout(r, 5));
        }

        await h.flush();
        h.type("existing unfinished draft");
        await h.flush();

        // Edit queued message #101 with its own attachment.
        const queuedAtt: UploadedAttachment = {
            id: "att-q",
            name: "queued.txt",
            mime: "text/plain",
            size: 10,
            path: "/uploads/queued.txt",
        };
        const deferredEdit = h.client.defer<{ text: string; attachments: UploadedAttachment[] }>(
            "editQueued",
        );

        h.feed("\x11"); // Ctrl+Q
        await h.flush();
        h.feed("e"); // Edit queued #101
        await h.flush();

        deferredEdit.resolve({ text: "queued item text", attachments: [queuedAtt] });
        const afterEdit = await h.flush();

        // Queued message loads into editor with ONLY queued.txt, while previous draft is preserved aside!
        assert.match(afterEdit.text, /queued item text/);
        assert.match(afterEdit.text, /queued\.txt/);
        assert.match(
            afterEdit.text,
            /existing unfinished draft/,
            "existing non-empty draft must be preserved aside, never silently replaced",
        );

        // Sending the edited queued message sends ONLY queued.txt (not orig.txt).
        h.feed("\r");
        await h.flush();
        const firstSubmit = h.client.calls.filter((c) => c.method === "submit")[0]!;

        assert.equal(firstSubmit.args[1], "queued item text");
        assert.deepEqual(
            (firstSubmit.args[3] as { attachments?: UploadedAttachment[] })?.attachments?.map(
                (a) => a.name,
            ),
            ["queued.txt"],
        );

        // `/restore-draft` brings back the original draft AND its original orig.txt attachment!
        h.type("/restore-draft");
        h.feed("\r");
        const restored = await h.flush();

        assert.match(restored.text, /existing unfinished draft/);
        assert.match(restored.text, /orig\.txt/);

        // Delayed upload started in session 1 completes after switching to session 2 -> must stay in session 1!
        const deferredUpload = h.client.defer<UploadedAttachment>("uploadFile");

        h.feed("\x03"); // clear text
        await h.flush();
        h.type(`/attach ${fileB}`);
        h.feed("\r");
        await h.flush();
        h.feed("\r"); // start upload

        for (
            let i = 0;
            i < 40 && h.client.calls.filter((c) => c.method === "uploadFile").length < 2;
            i++
        ) {
            await new Promise((r) => setTimeout(r, 5));
        }

        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Session 2" }));
        await h.flush();

        deferredUpload.resolve({
            id: "att-late",
            name: "late.txt",
            mime: "text/plain",
            size: 4,
            path: "/uploads/late.txt",
        });
        const onSession2 = await h.flush();

        assert.ok(
            !onSession2.text.includes("📎 late.txt"),
            "delayed upload from session 1 must not show as a chip in session 2",
        );

        // Sending in session 2 must NOT carry session 1's late attachment!
        h.type("hello session 2");
        h.feed("\r");
        await h.flush();
        const s2Submit = h.client.calls.filter((c) => c.method === "submit").at(-1)!;

        assert.equal(s2Submit.args[0], 2);
        assert.equal(
            (s2Submit.args[3] as { attachments?: UploadedAttachment[] } | undefined)?.attachments,
            undefined,
            "session 2 submit must not include session 1's delayed upload",
        );

        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Draft Isolation" }));
        const backOn1 = await h.flush();

        assert.match(
            backOn1.text,
            /📎 late\.txt/,
            "delayed upload must attach to originating session 1",
        );
    } finally {
        h.stop();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("finding 6 (Part B): bare !! or ! with an attached chip never falls through to model submit", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });
    const dir = mkdtempSync(join(tmpdir(), "pt-f6b-"));
    const filePath = join(dir, "chip.txt");

    try {
        writeFileSync(filePath, "chip data", "utf8");
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Bare Shell" }));
        await h.flush();

        h.type(`/attach ${filePath}`);
        h.feed("\r");
        await h.flush();
        h.feed("\r");

        for (let i = 0; i < 40 && !h.client.calls.some((c) => c.method === "uploadFile"); i++) {
            await new Promise((r) => setTimeout(r, 5));
        }

        await h.flush();

        h.type("!!");
        h.feed("\r");
        const afterBare = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "bare !! with a chip must NEVER submit to Pi",
        );
        assert.equal(
            h.client.calls.filter((c) => c.method === "runShell").length,
            0,
            "bare !! must not dispatch an empty shell command",
        );
        assert.match(afterBare.text, /chip\.txt/, "attachment chip must be preserved");
        assert.match(afterBare.text, /Enter a shell command/i, "validation hint should be shown");
    } finally {
        h.stop();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("finding 13 (Part B): Kitty repeat events (type 2) never double-toggle Picker Tab grouping", async () => {
    const h = createScreenHarness({ cols: 60, rows: 20 });

    try {
        h.start(undefined);
        h.emitHello();
        h.emitSessions([
            { id: 1, title: "Alpha", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 2, title: "Beta", cwd: "/home/owner/b", createdAt: 100, updatedAt: 200 },
        ]);
        await h.flush();

        // Open full list first (`s`), then send one Kitty Tab press (eventType=1) + one Kitty Tab repeat (eventType=2).
        h.feed("s");
        await h.flush();
        h.feed(kittyKey(9, 1, 1));
        h.feed(kittyKey(9, 1, 2));
        const afterTab = await h.flush();

        // Grouping must have toggled ONCE (Recent -> Folders), showing folder headings and NOT "Today"!
        assert.ok(
            !afterTab.text.includes("Today"),
            "Kitty Tab press + repeat must stay in Folders view rather than toggling back to Recent",
        );
        assert.match(afterTab.text, /~\/a\s+\(1\)/);
    } finally {
        h.stop();
    }
});

test("finding 14 (Part B): body read failure wraps as ApiError(0), null receipts fail, and busy->idle retry keeps original mode & requestId", async () => {
    // 1. PocketClient: body read failure after HTTP 200 headers becomes ApiError(0), and {submissionId:null} fails.
    const origFetch = globalThis.fetch;

    try {
        const client = new PocketClient("https://pocket.example", "tok");

        globalThis.fetch = (async () =>
            ({
                ok: true,
                status: 200,
                text: async () => {
                    throw new TypeError("terminated");
                },
            }) as unknown as Response) as typeof fetch;

        await assert.rejects(
            () => client.submit(1, "hello", "req-body-err"),
            (err: unknown) => err instanceof ApiError && err.status === 0,
            "response.text() failure after headers must throw ApiError(0), not bare TypeError",
        );

        globalThis.fetch = (async () =>
            ({
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ submissionId: null }),
            }) as unknown as Response) as typeof fetch;

        await assert.rejects(
            () => client.submit(1, "hello", "req-null-receipt"),
            (err: unknown) => err instanceof ApiError && err.status === 0,
            "{submissionId:null} must be rejected as ApiError(0)",
        );
    } finally {
        globalThis.fetch = origFetch;
    }

    // 2. E2E: busy-mode send fails with ApiError(0) -> Pi becomes idle -> Enter retry keeps original mode & requestId!
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Busy Retry", busy: true }));
        await h.flush();

        const firstReq = h.client.defer<{ submissionId: number }>("submit");

        h.type("steer this run");
        h.feed("\r");
        await h.flush();

        const firstCall = h.client.calls.find((c) => c.method === "submit")!;
        const origId = firstCall.args[2] as string;

        assert.equal((firstCall.args[3] as { mode?: string })?.mode, "steer");

        firstReq.reject(new ApiError(0, "stream interrupted"));
        await h.flush();

        // Pi transitions to idle BEFORE user retries!
        h.emitView(makeViewEvent(1, { title: "Busy Retry", busy: false }));
        await h.flush();

        h.feed("\r"); // Retry unchanged
        await h.flush();

        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits.length, 2);
        assert.equal(
            submits[1]!.args[2],
            origId,
            "retry after busy->idle must preserve original requestId",
        );
        assert.equal(
            (submits[1]!.args[3] as { mode?: string })?.mode,
            "steer",
            "retry after busy->idle must preserve original immutable mode",
        );
    } finally {
        h.stop();
    }
});

test("finding 17 (Part B): persisted shell entry outside tail pages back on return and budget expiry surfaces explicit notice", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        const order = Array.from({ length: 40 }, (_, i) => i + 1);
        const makeShell = (id: number) => ({
            id,
            kind: "shell" as const,
            at: 1000 + id,
            by: "u1",
            name: "Owner",
            taskId: id,
            command: `cmd-marker-${id}`,
            output: `output-${id}`,
            status: "done" as const,
            code: 0,
            context: true,
        });
        const fullEntries = order.map(makeShell);
        const tailEntries = fullEntries.slice(25); // 26..40

        h.client.on("loadEarlier", async (_session, before) => {
            const b = before as number;

            return fullEntries.filter((e) => e.id < b && e.id >= b - 15);
        });

        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Shell Anchor", order, entries: tailEntries }));
        await h.flush();

        // Page up to load earlier shell entries and scroll to the top (anchored on persisted shell entry!).
        h.feed("\x1b[1;5H"); // Ctrl+Home -> top
        await h.flush();
        await h.flush();

        // Switch away to session 2, then return to session 1 (which sends only tail 26..40 initially).
        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Other" }));
        await h.flush();

        const loadsBeforeReturn = h.client.calls.filter((c) => c.method === "loadEarlier").length;

        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Shell Anchor", order, entries: tailEntries }));
        await h.flush();
        await h.flush();

        const loadsAfterReturn = h.client.calls.filter((c) => c.method === "loadEarlier").length;

        assert.ok(
            loadsAfterReturn > loadsBeforeReturn,
            "returning to a persisted shell entry outside the tail must page backward to restore it",
        );

        // Now test explicit recoverable notice when target cannot be reached (empty page response).
        h.client.on("loadEarlier", async () => []);
        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Other" }));
        await h.flush();

        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Shell Anchor", order, entries: tailEntries }));
        const afterUnreachable = await h.flush();

        assert.match(
            afterUnreachable.text,
            /reading position/i,
            "unreachable saved reading position must surface an explicit recoverable notice",
        );
    } finally {
        h.stop();
    }
});

test("finding 18 (Part B): 401 disposes open BackgroundOverlay snapshot and r key triggers reloadToken", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });
    let reloadCount = 0;

    h.client.reloadToken = () => {
        reloadCount++;

        return true;
    };

    h.client.on("backgroundTasks", async () => ({
        tasks: [
            {
                id: "bg-1",
                command: "CACHE_TASK_18 --watch",
                cwd: "/home/owner/dev",
                status: "running",
                code: null,
                startedAt: 1000,
                endedAt: null,
            },
        ],
    }));

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "BG Auth" }));
        await h.flush();

        // Open BackgroundOverlay (Alt+G) and confirm CACHE_TASK_18 is shown.
        h.feed("\x1bg");
        const withBg = await h.flush();

        assert.match(withBg.text, /CACHE_TASK_18/);

        // Stream receives 401 -> BackgroundOverlay MUST close immediately so cached task vanishes!
        h.client.failStream(new ApiError(401, "Sign in again."));
        const after401 = await h.flush();

        assert.ok(
            !after401.text.includes("CACHE_TASK_18"),
            "401 must immediately dispose auxiliary BackgroundOverlay and clear cached task output",
        );

        // Press real `r` key binding to reload credentials and reconnect.
        h.feed("r");
        await h.flush();
        assert.equal(reloadCount, 1, "r key must call reloadToken()");
    } finally {
        h.stop();
    }
});

test("finding 28 (Part B): real-process PTY exit on Ctrl+C does not print unsent draft into primary scrollback", () => {
    const cliPath = resolve("bin/pocket-tui.js");
    const script = `
import os, pty, select, signal, subprocess, sys, time, fcntl, termios, struct

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 18, 42, 0, 0))
env = dict(os.environ)
env["PI_POCKET_URL"] = "http://127.0.0.1:18849"
env["PI_POCKET_TOKEN"] = "dummy-pty-token"
env["XDG_CONFIG_HOME"] = "/tmp/pt-pty-empty-cfg"
env["POCKET_TUI_HERDR"] = "0"
env.pop("OSC7577_TOKEN", None)
for key in ("HERDR_ENV", "HERDR_PANE_ID", "HERDR_BIN_PATH", "HERDR_SOCKET_PATH"):
    env.pop(key, None)

proc = subprocess.Popen(
    ["node", sys.argv[1], "--url", "http://127.0.0.1:18849", "--session", "1"],
    stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True
)
os.close(slave)

buf = bytearray()
def drain(timeout):
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if not r:
            continue
        try:
            chunk = os.read(master, 65536)
            if not chunk:
                break
            buf.extend(chunk)
        except OSError:
            break

def send(data):
    # The child can be gone already (EIO on macOS): the assertions below then report what it printed.
    try:
        os.write(master, data)
    except OSError:
        pass

# Wait until the TUI owns the terminal (alternate screen, raw mode); a fixed sleep is too short on a slow machine.
deadline = time.time() + 10.0
while time.time() < deadline and b"\\x1b[?1049h" not in buf:
    drain(0.1)
drain(0.6)
send(b"PTY_SECRET_DRAFT_MARKER")
drain(0.4)
# Ctrl+C once clears non-empty draft, Ctrl+C twice quits cleanly.
send(b"\\x03")
drain(0.3)
send(b"\\x03")
drain(1.0)
if proc.poll() is None:
    proc.terminate()
    drain(0.5)
os.close(master)
sys.stdout.buffer.write(buf)
`;
    const run = spawnSync("python3", ["-c", script, cliPath], {
        encoding: "utf8",
        timeout: 30_000,
    });

    assert.equal(run.status, 0, `PTY probe failed: ${run.stderr}`);
    const out = run.stdout;
    const altLeave = out.lastIndexOf("\x1b[?1049l");

    assert.ok(altLeave >= 0, "real CLI must leave alternate screen on quit");
    const suffix = out.slice(altLeave + "\x1b[?1049l".length);

    assert.ok(
        !suffix.includes("PTY_SECRET_DRAFT_MARKER"),
        "exit suffix after leaving alt-screen must never contain unsent composer draft",
    );
});
