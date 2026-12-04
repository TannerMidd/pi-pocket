/**
 * End-to-end regression tests for Round 2 Review P1 & P2 findings 40, 41, 42, 43, 44, and 45.
 * Drives the real `Screen` via `test/tui-e2e-harness.ts` and the real CLI binary for finding 45.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
    allowInsecureHttpForOrigin,
    credentialsFile,
    isInsecureHttpAllowedForOrigin,
    profileFile,
    saveToken,
} from "../src/tui/credentials.ts";
import { WaitingCard } from "../src/tui/waiting-card.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

test("finding 40: secret form stays editable after Esc and resets to field 1 after a rejected submit", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        const singleSecret = {
            id: "ask-single-secret",
            tool: "ask",
            subject: "API Key",
            reason: "",
            requestedBy: "u1",
            form: {
                title: "API Key",
                submit: "Save",
                fields: [{ name: "key", label: "Secret key", secret: true }],
            },
        };

        h.emitView(makeViewEvent(1, { title: "Secret Retry", approvals: [singleSecret] }));
        await h.flush();

        // 1. Focus single secret field, type partial secret, press Esc, Tab back, type replacement, press Enter!
        h.feed("\t");
        await h.flush();
        h.type("ABORTED_SECRET_40");
        h.feed("\x1b"); // Esc cancels
        await h.flush();

        h.feed("\t"); // Tab back into the SAME approval ID
        await h.flush();
        h.type("REPLACEMENT_SECRET_40");
        h.feed("\r");
        await h.flush();

        const firstAnswers = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(
            firstAnswers.length,
            1,
            "returning via Tab after Esc on a single secret field must still be editable and submittable",
        );
        assert.deepEqual(firstAnswers[0]!.args[2], { key: "REPLACEMENT_SECRET_40" });
        assert.ok(
            !h.terminal.output.includes("ABORTED_SECRET_40") &&
                !h.terminal.output.includes("REPLACEMENT_SECRET_40"),
            "neither secret may appear in terminal output",
        );

        // 2. Multi-field secret form: rejected submit must reset to an editable field 1 (not strand on field 2!).
        const multiField = {
            id: "ask-multi-secret",
            tool: "ask",
            subject: "Deploy creds",
            reason: "",
            requestedBy: "u1",
            form: {
                title: "Deploy creds",
                submit: "Send",
                fields: [
                    { name: "secret", label: "Deploy token", secret: true },
                    { name: "env", label: "Target env", secret: false },
                ],
            },
        };

        h.emitView(makeViewEvent(1, { title: "Secret Retry", approvals: [multiField] }));
        await h.flush();

        const failFirst = h.client.defer("answer");

        h.feed("\t"); // focus card
        await h.flush();
        h.type("OLD_BAD_SECRET_40");
        h.feed("\r");
        await h.flush();
        h.type("staging");
        h.feed("\r");
        await h.flush();

        assert.equal(h.client.calls.filter((c) => c.method === "answer").length, 2);

        // Server rejects the answer!
        failFirst.reject(new Error("Invalid deploy token"));
        const afterReject = await h.flush();

        assert.match(
            afterReject.text,
            /Deploy token/,
            "rejected multi-field secret form must reset to field 1 rather than stranding on field 2",
        );

        // Enter fresh secret + env on the reset card -> must submit fresh values cleanly!
        h.type("GOOD_NEW_SECRET_40");
        h.feed("\r");
        await h.flush();
        h.type("production");
        h.feed("\r");
        await h.flush();

        const answers = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(answers.length, 3, "fresh attempt after rejected submit must succeed");
        assert.deepEqual(answers[2]!.args[2], {
            secret: "GOOD_NEW_SECRET_40",
            env: "production",
        });
    } finally {
        h.stop();
    }
});

test("finding 41: bracketed paste into secret field is masked and submitted cleanly, and empty paste is rejected", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });
    const PASTED_SECRET = "PASTE_DUMMY_41_XYZ";

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Secret Paste",
                approvals: [
                    {
                        id: "ask-paste-41",
                        tool: "ask",
                        subject: "Password",
                        reason: "",
                        requestedBy: "u1",
                        form: {
                            title: "Unlock",
                            submit: "Unlock",
                            fields: [{ name: "value", label: "Passphrase", secret: true }],
                        },
                    },
                ],
            }),
        );
        await h.flush();

        h.feed("\t"); // focus secret card
        await h.flush();

        // 1. Empty / newline-only bracketed paste + Enter must be rejected (never submit {value:""}).
        h.feed("\x1b[200~\r\n\x1b[201~");
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "empty bracketed paste must not submit an empty secret",
        );

        // 2. Real bracketed paste (split across two chunks with trailing newline, like phone/password managers).
        h.terminal.clearOutput();
        h.feed("\x1b[200~PASTE_DUMMY_");
        h.feed("41_XYZ\r\n\x1b[201~");
        const maskedFrame = await h.flush();

        assert.match(maskedFrame.text, /•{10,}/, "pasted secret should display as masked bullets");
        assert.ok(
            !h.terminal.output.includes(PASTED_SECRET),
            "pasted secret must NEVER leak into terminal output",
        );

        h.feed("\r");
        await h.flush();

        const answers = h.client.calls.filter((c) => c.method === "answer");

        assert.equal(answers.length, 1);
        assert.deepEqual(answers[0]!.args[2], { value: PASTED_SECRET });
    } finally {
        h.stop();
    }
});

test("finding 42: late approval success never steals focus from picker, and pending tokens stay scoped", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitSessions([
            { id: 1, title: "Alpha Work", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 2, title: "Zebra Ops", cwd: "/home/owner/z", createdAt: 100, updatedAt: 200 },
        ]);
        h.emitView(
            makeViewEvent(1, {
                title: "Alpha Work",
                approvals: [
                    {
                        id: "appr-42",
                        tool: "bash",
                        subject: "ls",
                        reason: "",
                        requestedBy: "u1",
                    },
                ],
            }),
        );
        await h.flush();

        // Focus approval card, press `y`, hold the response!
        const pendingAnswer = h.client.defer("answer");

        h.feed("\t");
        await h.flush();
        h.feed("y");
        await h.flush();

        // Open the session picker while the approval response is still in flight.
        h.feed("\x0f"); // Ctrl+O -> Picker
        await h.flush();
        h.emitSessions([
            { id: 1, title: "Alpha Work", cwd: "/home/owner/a", createdAt: 100, updatedAt: 300 },
            { id: 2, title: "Zebra Ops", cwd: "/home/owner/z", createdAt: 100, updatedAt: 200 },
        ]);
        await h.flush();

        // Now the late approval response resolves while Picker is visible!
        pendingAnswer.resolve({ ok: true });
        await h.flush();

        // Picker MUST STILL have keyboard focus: typing `/zebra` must filter the visible list!
        h.type("/zebra");
        const filtered = await h.flush();

        assert.match(
            filtered.text,
            /Filter:.*zebra/,
            "Picker must keep keyboard focus after late approval resolution",
        );
        assert.match(filtered.text, /Zebra Ops/);
        assert.ok(
            !filtered.text.includes("Alpha Work"),
            "filtering in Picker must hide non-matching sessions",
        );
    } finally {
        h.stop();
    }

    // Also verify scoped pending-token cleanup on WaitingCard directly.
    const card = new WaitingCard();

    card.showAll([{ id: "a1", tool: "bash", subject: "pwd", reason: "", requestedBy: "u1" }], {
        me: { id: "u1", name: "Owner", role: "owner" },
    });
    const older = card.beginPending("a1");
    const newer = card.beginPending("a1");

    card.endPending("a1", older);
    assert.equal(
        card.isPending,
        true,
        "older token cleanup must not clear newer pending indicator",
    );
    card.endPending("a1", newer);
    assert.equal(card.isPending, false, "releasing all tokens clears pending indicator");
});

test("finding 43: paging failure and empty pages latch until new user input rather than retrying on layout passes", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        const order = Array.from({ length: 60 }, (_, i) => i + 1);
        const tailEntries = order.slice(40).map((id) => ({
            id,
            kind: "user" as const,
            at: 1000 + id,
            from: "Owner",
            text: `msg-${id}`,
            images: 0,
        }));

        h.client.on("loadEarlier", async () => {
            throw new Error("temporary 503");
        });

        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Paging Latch", order, entries: tailEntries }));
        await h.flush();

        // One Ctrl+Home jumps to top and triggers ONE loadEarlier request that fails.
        h.feed("\x1b[1;5H"); // Ctrl+Home
        await h.flush();

        // Trigger multiple layout passes (resizes / full renders) WITHOUT any new user scroll input!
        for (let i = 0; i < 5; i++) {
            h.terminal.resize(80 + (i % 2), 24);
            await h.flush();
        }

        const callsAfterLayouts = h.client.calls.filter((c) => c.method === "loadEarlier");

        assert.equal(
            callsAfterLayouts.length,
            1,
            `failed page must latch across layout passes (got ${callsAfterLayouts.length} requests)`,
        );

        // Explicit new user PgUp unlatches and retries once!
        h.client.on("loadEarlier", async () => []); // empty / no-progress page!
        h.feed("\x1b[5~"); // PgUp
        await h.flush();

        for (let i = 0; i < 4; i++) {
            h.terminal.resize(80 + (i % 2), 24);
            await h.flush();
        }

        const callsAfterEmpty = h.client.calls.filter((c) => c.method === "loadEarlier");

        assert.equal(
            callsAfterEmpty.length,
            2,
            `empty/no-progress page must also latch across layout passes (got ${callsAfterEmpty.length} requests)`,
        );
    } finally {
        h.stop();
    }
});

test("finding 44: initial-session typing indicators keep firing after pre-hello rekey and reset on session switch", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        // Direct initial session -> triggers pre-hello slot creation, then hello rekeys it!
        h.start(1);
        await h.flush();
        h.emitHello({ user: { id: "u1", name: "Owner", role: "owner" } });
        h.emitView(makeViewEvent(1, { title: "Direct Session" }));
        await h.flush();

        // Typing in the rekeyed initial session MUST call setTyping(1, "pi")!
        h.type("hello after rekey");
        await h.flush();

        const typingCalls1 = h.client.calls.filter((c) => c.method === "setTyping");

        assert.ok(
            typingCalls1.some((c) => c.args[0] === 1 && c.args[1] === "pi"),
            "typing in direct initial session after hello rekey must emit setTyping(1, 'pi')",
        );

        // Switching to session 2 must clear typing on session 1, and typing in session 2 calls setTyping(2, "pi").
        h.screen.openSession(2);
        h.emitView(makeViewEvent(2, { title: "Second Session" }));
        await h.flush();

        const typingAfterSwitch = h.client.calls.filter((c) => c.method === "setTyping");

        assert.ok(
            typingAfterSwitch.some((c) => c.args[0] === 1 && c.args[1] === null),
            "switching sessions must clear prior session typing indicator",
        );

        h.type("typing in two");
        await h.flush();
        const typingCalls2 = h.client.calls.filter((c) => c.method === "setTyping");

        assert.ok(
            typingCalls2.some((c) => c.args[0] === 2 && c.args[1] === "pi"),
            "typing in second session must emit setTyping(2, 'pi')",
        );
    } finally {
        h.stop();
    }
});

test("finding 45: non-secret profile stores per-origin --allow-insecure-http consent for Rex resume without weakening other origins", () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "pt-f45-"));
    const cliPath = resolve("bin/pocket-tui.js");

    try {
        const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: cfgDir };

        delete env.PI_POCKET_URL;
        delete env.PI_POCKET_TOKEN;
        delete env.PI_POCKET_ALLOW_INSECURE_HTTP;
        delete env.OSC7577_TOKEN;

        const credPath = credentialsFile(env);
        const profPath = profileFile(env);

        saveToken("http://lan.example:8899", "SECRET_TOKEN_45", credPath);
        allowInsecureHttpForOrigin("http://lan.example:8899", profPath);

        assert.equal(isInsecureHttpAllowedForOrigin("http://lan.example:8899", profPath), true);
        assert.equal(isInsecureHttpAllowedForOrigin("http://other.example:8899", profPath), false);

        // Non-secret profile must never contain the bearer token!
        const profileRaw = readFileSync(profPath, "utf8");

        assert.ok(
            !profileRaw.includes("SECRET_TOKEN_45"),
            "non-secret profile.json must never store bearer tokens",
        );

        // Resuming the consented origin in a fresh shell (NO --allow-insecure-http, NO env override) passes HTTP check!
        const resumed = spawnSync(
            "node",
            [cliPath, "--url", "http://lan.example:8899", "--session", "5"],
            { env, encoding: "utf8" },
        );

        assert.ok(
            !resumed.stderr.includes("Refusing plain http://"),
            `consented origin should pass HTTP policy on resume, got: ${resumed.stderr}`,
        );
        assert.match(
            resumed.stderr,
            /interactive terminal/i,
            "resumed consented origin should advance past URL/auth checks to TTY check",
        );

        // A different non-loopback HTTP origin MUST STILL be strictly refused!
        const other = spawnSync("node", [cliPath, "--url", "http://other.example:8899"], {
            env,
            encoding: "utf8",
        });

        assert.equal(other.status, 1);
        assert.match(other.stderr, /Refusing plain http:\/\//);

        // Logout removes the per-origin consent so the origin is refused again afterward.
        const logout = spawnSync("node", [cliPath, "logout", "--url", "http://lan.example:8899"], {
            env,
            encoding: "utf8",
        });

        assert.equal(logout.status, 0);
        assert.equal(isInsecureHttpAllowedForOrigin("http://lan.example:8899", profPath), false);

        const afterLogout = spawnSync("node", [cliPath, "--url", "http://lan.example:8899"], {
            env,
            encoding: "utf8",
        });

        assert.equal(afterLogout.status, 1);
        assert.match(afterLogout.stderr, /Refusing plain http:\/\//);
    } finally {
        rmSync(cfgDir, { recursive: true, force: true });
    }
});
