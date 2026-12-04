/**
 * End-to-end and CLI regression tests for Round 6 Part B (findings 66, 67, 69, 70, 73, 74, 75, 77, 78).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ApiError } from "../src/tui/client.ts";
import {
    allowInsecureHttpForOrigin,
    credentialsFile,
    forgetInsecureHttpForOrigin,
    isInsecureHttpAllowedForOrigin,
    profileFile,
    saveToken,
} from "../src/tui/credentials.ts";
import { buildResumeArgv } from "../src/tui/main.ts";
import { createScreenHarness, kittyKey, makeViewEvent } from "./tui-e2e-harness.ts";

test("finding 66: reconnect blocks sends and consent while closed, connecting, or after same-person hello before fresh view", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Reconnect Gate",
                approvals: [
                    { id: "a66", tool: "bash", subject: "ls", reason: "", requestedBy: "u1" },
                ],
            }),
        );
        await h.flush();

        // Tab to review approval, then end stream (connection -> closed).
        h.feed("\t");
        await h.flush();
        h.client.endStream();
        await h.flush();

        // While closed: consent must be refused.
        h.feed("y");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "answer").length, 0);

        // Return to composer and type a message while closed -> Enter must refuse.
        h.feed("\x1b");
        await h.flush();
        h.type("send after reconnect");
        h.feed("\r");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 0);

        // Advance backoff timer -> fresh stream starts (connection -> connecting, before hello).
        h.clock.advance(600);
        await h.flush();
        assert.equal(h.live.state.connection, "connecting");
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "must refuse send while reconnecting before hello",
        );

        // Deliver same-person hello on new stream, STILL before fresh view -> must still refuse!
        h.emitHello();
        await h.flush();
        h.feed("\r");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "submit").length,
            0,
            "must refuse send after same-person hello until the new stream delivers view",
        );

        // Deliver fresh view on the new stream -> now Enter submits cleanly!
        h.emitView(makeViewEvent(1, { title: "Reconnect Gate" }));
        await h.flush();
        h.feed("\r");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "submit").length, 1);
        assert.equal(
            h.client.calls.find((c) => c.method === "submit")!.args[1],
            "send after reconnect",
        );
    } finally {
        h.stop();
    }
});

test("finding 67: 401 resets picker filter and server metadata so r triggers reloadToken and next person sees no prior filter", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });
    let reloads = 0;

    h.client.reloadToken = () => {
        reloads++;

        return true;
    };

    try {
        h.start(undefined);
        h.emitHello({
            user: { id: "user-a", name: "Alice", role: "owner" },
            server: { home: "/home/alice-private", now: h.clock.now() },
        });
        h.emitSessions([
            { id: 1, title: "Alpha", cwd: "/home/alice-private/a", createdAt: 10, updatedAt: 20 },
        ]);
        await h.flush();

        // Enter filter mode and type a distinctive filter query.
        h.type("/ALICE_FILTER_67");
        const filtering = await h.flush();

        assert.match(filtering.text, /ALICE_FILTER_67/);

        // Stream fails with 401 -> filter and server metadata must clear immediately!
        h.client.failStream(new ApiError(401, "Sign in again."));
        const after401 = await h.flush();

        assert.equal(h.live.state.server, undefined, "401 must clear cached server metadata");
        assert.ok(
            !after401.text.includes("ALICE_FILTER_67"),
            "401 must clear picker filter immediately",
        );

        // Pressing `r` must trigger reloadToken(), NOT append 'r' to the filter!
        h.feed("r");
        await h.flush();
        assert.equal(reloads, 1, "r after 401 in picker filter mode must invoke reloadToken()");

        // Bob authenticates and sees a clean picker without Alice's filter.
        h.emitHello({ user: { id: "user-b", name: "Bob", role: "guest" } });
        h.emitSessions([
            { id: 2, title: "Bob Session", cwd: "/home/bob/work", createdAt: 10, updatedAt: 30 },
        ]);
        const bobPicker = await h.flush();

        assert.ok(!bobPicker.text.includes("ALICE_FILTER_67"));
        assert.match(bobPicker.text, /Bob Session/);
    } finally {
        h.stop();
    }
});

test("finding 69: HTTP 503/504 gateway failures preserve requestId on unchanged retry", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Gateway Retry" }));
        await h.flush();

        const gwFail = h.client.defer<{ submissionId: number }>("submit");

        h.type("apply migration once");
        h.feed("\r");
        await h.flush();
        const firstId = h.client.calls.filter((c) => c.method === "submit")[0]!.args[2];

        gwFail.reject(new ApiError(503, "Service Unavailable"));
        await h.flush();

        // Retry unchanged -> MUST reuse the exact same requestId!
        h.feed("\r");
        await h.flush();
        const submits = h.client.calls.filter((c) => c.method === "submit");

        assert.equal(submits.length, 2);
        assert.equal(
            submits[1]!.args[2],
            firstId,
            "HTTP 503 gateway failure must preserve requestId on unchanged retry",
        );
    } finally {
        h.stop();
    }
});

test("finding 70: Kitty Enter repeats never advance or submit multiple-choice ask forms without separate presses", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Multi Ask",
                approvals: [
                    {
                        id: "ask-70",
                        tool: "ask",
                        subject: "Deploy choices",
                        reason: "",
                        requestedBy: "u1",
                        form: {
                            title: "Deploy choices",
                            submit: "Apply",
                            fields: [
                                { name: "a", label: "Step 1", choices: [{ label: "Opt A" }] },
                                { name: "b", label: "Step 2", choices: [{ label: "Opt B" }] },
                                { name: "c", label: "Step 3", choices: [{ label: "Opt C" }] },
                            ],
                        },
                    },
                ],
            }),
        );
        await h.flush();

        h.feed("\t"); // explicitly review ask-70
        await h.flush();

        // One Kitty Enter press + two Kitty Enter repeats (held key).
        h.feed(kittyKey(13, 1, 1));
        h.feed(kittyKey(13, 1, 2));
        h.feed(kittyKey(13, 1, 2));
        const afterHold = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "answer").length,
            0,
            "one press + two Kitty repeats must NOT submit a 3-field ask form",
        );
        assert.match(afterHold.text, /Step 2/, "only the single press should advance to Step 2");

        // Two separate fresh Enter presses finish Step 2 and Step 3 cleanly.
        h.feed(kittyKey(13, 1, 1));
        await h.flush();
        h.feed(kittyKey(13, 1, 1));
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "answer").length, 1);
    } finally {
        h.stop();
    }
});

test("finding 73: first login migrates all anonymous drafts typed across sessions before hello", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        // Type in session 1 BEFORE hello, then switch to session 2 BEFORE hello and type there too.
        h.start(1);
        await h.flush();
        h.type("early draft one");
        await h.flush();

        h.screen.openSession(2);
        await h.flush();
        h.type("early draft two");
        await h.flush();

        // Now authenticate on session 2!
        h.emitHello({ user: { id: "u1", name: "Owner", role: "owner" } });
        h.emitView(makeViewEvent(2, { title: "Session 2" }));
        const onS2 = await h.flush();

        assert.match(onS2.text, /early draft two/);

        // Returning to session 1 must recover its pre-hello draft too!
        h.screen.openSession(1);
        h.emitView(makeViewEvent(1, { title: "Session 1" }));
        const onS1 = await h.flush();

        assert.match(
            onS1.text,
            /early draft one/,
            "first login must migrate every pre-hello anonymous draft, not only the active session",
        );
    } finally {
        h.stop();
    }
});

test("finding 74: malformed profile.json insecure-HTTP records fail closed in the real CLI", () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "pt-f74-"));
    const cliPath = resolve("bin/pocket-tui.js");

    try {
        const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: cfgDir };

        delete env.PI_POCKET_URL;
        delete env.PI_POCKET_TOKEN;
        delete env.PI_POCKET_ALLOW_INSECURE_HTTP;
        delete env.OSC7577_TOKEN;

        const credPath = credentialsFile(env);
        const profPath = profileFile(env);
        const origin = "http://lan.example:8899";

        saveToken(origin, "DUMMY_TOKEN_74", credPath);
        mkdirSync(join(cfgDir, "pocket-tui"), { recursive: true, mode: 0o700 });

        for (const badValue of [false, null, {}, "true", { allowedAt: 0 }, { allowedAt: -5 }]) {
            writeFileSync(
                profPath,
                JSON.stringify({ insecureHttpOrigins: { [origin]: badValue } }),
                { mode: 0o600 },
            );
            chmodSync(profPath, 0o600);

            assert.equal(
                isInsecureHttpAllowedForOrigin(origin, profPath),
                false,
                `helper must reject malformed grant ${JSON.stringify(badValue)}`,
            );

            const res = spawnSync("node", [cliPath, "--url", origin], { env, encoding: "utf8" });

            assert.equal(res.status, 1, `CLI must fail closed for ${JSON.stringify(badValue)}`);
            assert.match(res.stderr, /Refusing plain http:\/\//);
        }
    } finally {
        rmSync(cfgDir, { recursive: true, force: true });
    }
});

test("finding 75: invalid /retry arguments show usage and never replay the queued operation", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello();
        h.emitView(makeViewEvent(1, { title: "Retry Grammar" }));
        await h.flush();

        const failShell = h.client.defer<{ taskId: number }>("runShell");

        h.type("!!echo once-75");
        h.feed("\r");
        await h.flush();
        h.type("other text");
        await h.flush();

        failShell.reject(new ApiError(0, "dropped"));
        await h.flush();

        // Clear composer and type `/retry help` -> must NOT replay!
        h.feed("\x03");
        await h.flush();
        h.type("/retry help");
        h.feed("\r");
        const afterBadArg = await h.flush();

        assert.equal(
            h.client.calls.filter((c) => c.method === "runShell").length,
            1,
            "/retry help must NOT dispatch the queued shell operation",
        );
        assert.match(afterBadArg.text, /Usage: \/retry/i);

        // Plain `/retry` still replays the untouched queue item.
        h.type("/retry");
        h.feed("\r");
        await h.flush();
        assert.equal(h.client.calls.filter((c) => c.method === "runShell").length, 2);
    } finally {
        h.stop();
    }
});

test("finding 77: REST 401 retires local identity, typing is auth-gated, and stale 401 never invalidates newer login", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        // Typing BEFORE first hello must NOT call setTyping!
        h.start(1);
        await h.flush();
        h.type("before-auth");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "setTyping").length,
            0,
            "typing before hello/view must not issue setTyping",
        );

        // Authenticate Alice on session 1.
        h.emitHello({ user: { id: "user-a", name: "Alice", role: "owner" } });
        h.emitView(
            makeViewEvent(1, {
                title: "Auth 77",
                order: Array.from({ length: 60 }, (_, i) => i + 1),
                entries: Array.from({ length: 20 }, (_, i) => ({
                    id: 41 + i,
                    kind: "user" as const,
                    at: 1000 + i,
                    from: "Alice",
                    text: `msg-${41 + i}`,
                    images: 0,
                })),
            }),
        );
        await h.flush();

        // Start a deferred loadEarlier (for stale-401 test later) and a deferred submit that returns REST 401.
        const stalePage = h.client.defer<unknown[]>("loadEarlier");

        h.feed("\x1b[1;5H"); // loadEarlier(1)
        await h.flush();

        const submit401 = h.client.defer<{ submissionId: number }>("submit");

        h.feed("\x03");
        h.type("ALICE_SECRET_77");
        h.feed("\r");
        await h.flush();

        // REST 401 arrives while SSE is still open -> must retire Alice's local identity immediately!
        submit401.reject(new ApiError(401, "Bearer rejected"));
        const afterRest401 = await h.flush();

        assert.equal(h.live.state.signIn, true, "REST 401 must set signIn=true");
        assert.equal(
            h.live.isSessionAuthenticated(1),
            false,
            "REST 401 must invalidate session authentication",
        );
        assert.ok(
            !afterRest401.text.includes("ALICE_SECRET_77"),
            "REST 401 must clear Alice's draft instead of keeping it visible",
        );

        // Typing after 401 must NOT call setTyping!
        const typingCountAfter401 = h.client.calls.filter((c) => c.method === "setTyping").length;

        h.type("typed-while-signed-out");
        await h.flush();
        assert.equal(
            h.client.calls.filter((c) => c.method === "setTyping").length,
            typingCountAfter401,
            "typing while signed out must not issue setTyping",
        );

        // Bob signs in cleanly.
        h.live.reconnect({ reloadCredentials: true });
        h.emitHello({ user: { id: "user-b", name: "Bob", role: "guest" } });
        h.emitView(makeViewEvent(1, { title: "Bob 77" }));
        await h.flush();
        h.type("BOB_SAFE_77");
        await h.flush();

        // Now Alice's STALE deferred loadEarlier rejects with 401 -> must NEVER invalidate Bob!
        stalePage.reject(new ApiError(401, "Stale Alice 401"));
        const bobAfterStale401 = await h.flush();

        assert.equal(h.live.state.signIn, false, "stale 401 must never sign out newer login");
        assert.equal(h.live.isSessionAuthenticated(1), true);
        assert.match(bobAfterStale401.text, /BOB_SAFE_77/);
    } finally {
        h.stop();
    }
});

test("finding 78: resume argv omits --allow-insecure-http and cannot recreate revoked HTTP consent", () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "pt-f78-"));
    const cliPath = resolve("bin/pocket-tui.js");

    try {
        const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: cfgDir };

        delete env.PI_POCKET_URL;
        delete env.PI_POCKET_TOKEN;
        delete env.PI_POCKET_ALLOW_INSECURE_HTTP;
        delete env.OSC7577_TOKEN;

        const credPath = credentialsFile(env);
        const profPath = profileFile(env);
        const origin = "http://lan.example:8899";

        saveToken(origin, "DUMMY_TOKEN_78", credPath);
        allowInsecureHttpForOrigin(origin, profPath);

        const argv = buildResumeArgv({
            onPath: undefined,
            script: cliPath,
            node: process.execPath,
            url: origin,
            session: 5,
            allowInsecureHttp: true,
        });

        assert.ok(
            !argv.includes("--allow-insecure-http"),
            "resume argv for a saved profile must never embed --allow-insecure-http",
        );

        // Revoke the HTTP grant while credentials remain, then run the old resume argv.
        assert.equal(forgetInsecureHttpForOrigin(origin, profPath), true);
        const res = spawnSync(argv[0]!, argv.slice(1), { env, encoding: "utf8" });

        assert.equal(res.status, 1, "old resume argv must fail closed after consent is revoked");
        assert.match(res.stderr, /Refusing plain http:\/\//);
        assert.equal(
            isInsecureHttpAllowedForOrigin(origin, profPath),
            false,
            "running old resume argv must never recreate the revoked HTTP grant",
        );
    } finally {
        rmSync(cfgDir, { recursive: true, force: true });
    }
});
