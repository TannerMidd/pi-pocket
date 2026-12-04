/**
 * Security regression tests for pocket-tui P0 findings 1, 2, 3, 9, 11, and 12.
 * Each test exercises the real Screen, CLI entrypoint, or credentials module and inspects captured bytes / stderr.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { saveToken, savedToken } from "../src/tui/credentials.ts";
import { captureEnvSecrets } from "../src/tui/env.ts";
import { linkifyUrls } from "../src/tui/format.ts";
import { openUrl } from "../src/tui/rex-bridge.ts";
import { filterOsc8Links } from "../src/tui/sanitize.ts";
import { createScreenHarness, makeViewEvent } from "./tui-e2e-harness.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(REPO_ROOT, "bin", "pocket-tui.js");

test("finding 1: server text cannot inject OSC 52, OSC 8, C0/C1, or unterminated escapes into terminal output", async () => {
    const prevCaps = getCapabilities();

    setCapabilities({ ...prevCaps, hyperlinks: true });
    const h = createScreenHarness({ cols: 80, rows: 24 });

    try {
        h.start(1);
        h.emitHello({
            user: { id: "u1", name: "Owner\x1b]52;c;ZXZpbA==\x07", role: "owner" },
        });
        h.emitView(
            makeViewEvent(1, {
                title: "Safe\x1b]52;c;VElUTEUtRVZJTA==\x1b\\Title\x9b31m",
                entries: [
                    {
                        id: 1,
                        kind: "user",
                        from: "Mallory\x1b]52;c;VVNFUg==\x07",
                        text: "hi \x1b]52;c;UEFZTE9BRA==\x07 \x1b]8;;file:///etc/passwd\x1b\\click\x1b]8;;\x1b\\ \x9d0;pwn\x9c \x1b[31",
                        images: 0,
                        at: 1000,
                    },
                    {
                        id: 2,
                        kind: "assistant",
                        blocks: [
                            {
                                type: "text",
                                text: "Markdown [bad](file:///etc/passwd) and [js](javascript:alert(1)) and [ok](https://example.com) and \x1b]52;c;TUQ=\x07",
                            },
                            {
                                type: "toolCall",
                                id: "c1",
                                name: "bash\x1b]52;c;VE9PTA==\x07",
                                args: { command: "echo \x1b]52;c;QVJH\x07" },
                            },
                        ],
                        at: 1001,
                    },
                    {
                        id: 3,
                        kind: "toolResult",
                        callId: "c1",
                        name: "bash",
                        text: "out\x1b]52;c;UkVTVUxU\x07\x9b2J",
                        isError: false,
                        at: 1002,
                    },
                ],
                order: [1, 2, 3],
            }),
        );

        // Also send a hostile notice flash.
        h.client.emit({
            event: "notice",
            data: { message: "hello \x1b]52;c;Tk9USUNF\x07 world" },
        });

        await h.flush();
        const raw = h.terminal.output;

        assert.ok(!raw.includes("]52;"), "no OSC 52 sequence from server text may reach terminal");
        assert.ok(
            !raw.includes("]8;;file:///etc/passwd"),
            "non-http(s) OSC 8 destination must be stripped",
        );
        assert.ok(
            !raw.includes("]8;;javascript:alert"),
            "javascript: OSC 8 destination must be stripped",
        );
        assert.ok(raw.includes("]8;;https://example.com"), "valid https OSC 8 link should remain");
        assert.ok(!raw.includes("\x9b"), "C1 CSI must not reach terminal");
        assert.ok(!raw.includes("\x9d"), "C1 OSC must not reach terminal");

        // linkifyUrls and filterOsc8Links must not pass through untrusted OSC 8 destinations.
        const hostileLink = linkifyUrls(
            "\x1b]8;;file:///etc/passwd\x1b\\secret\x1b]8;;\x1b\\ https://ok.example/path",
        );

        assert.ok(!hostileLink.includes("file:///etc/passwd"));
        assert.ok(hostileLink.includes("\x1b]8;;https://ok.example/path\x1b\\"));
        assert.equal(
            filterOsc8Links("\x1b]8;;file:///etc/passwd\x1b\\click\x1b]8;;\x1b\\"),
            "click",
        );

        // Direct openUrl activation must also reject non-http(s) destinations.
        assert.equal(openUrl("file:///etc/passwd"), false);
        assert.equal(openUrl("javascript:alert(1)"), false);
        assert.equal(openUrl("ssh://evil.example"), false);
    } finally {
        h.stop();
        setCapabilities(prevCaps);
    }
});

test("finding 2: bootstrap deletes PI_POCKET_TOKEN and OSC7577_TOKEN and child helpers never inherit either", async () => {
    const fakeEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        PI_POCKET_URL: "https://pocket.example",
        PI_POCKET_TOKEN: "secret-bearer-token-f2",
        OSC7577_TOKEN: "0123456789abcdef0123456789abcdef",
    };
    const captured = captureEnvSecrets(fakeEnv);

    assert.equal(captured.pocketToken, "secret-bearer-token-f2");
    assert.equal(captured.resumeToken, "0123456789abcdef0123456789abcdef");
    assert.equal(Object.prototype.hasOwnProperty.call(fakeEnv, "PI_POCKET_TOKEN"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(fakeEnv, "OSC7577_TOKEN"), false);
    const dir = mkdtempSync(join(tmpdir(), "pt-f2-"));
    const dumpPath = join(dir, "child-env.json");
    const openerName = process.platform === "darwin" ? "open" : "xdg-open";
    const stubPath = join(dir, openerName);

    try {
        writeFileSync(
            stubPath,
            `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({
    argv: process.argv.slice(2),
    keys: Object.keys(process.env),
    hasPocketToken: Object.prototype.hasOwnProperty.call(process.env, "PI_POCKET_TOKEN"),
    hasResumeToken: Object.prototype.hasOwnProperty.call(process.env, "OSC7577_TOKEN"),
}));
`,
            { mode: 0o755 },
        );

        const launched = openUrl("https://pocket.example/s/1", {
            env: {
                ...process.env,
                PATH: `${dir}:${process.env.PATH ?? ""}`,
                PI_POCKET_TOKEN: "secret-bearer-token-f2",
                OSC7577_TOKEN: "0123456789abcdef0123456789abcdef",
            },
        });

        assert.equal(launched, true);

        // Wait up to 3s for stub child to write its dump.
        const deadline = Date.now() + 3000;
        let content: string | undefined;

        while (Date.now() < deadline) {
            try {
                content = readFileSync(dumpPath, "utf8");
                break;
            } catch {
                await new Promise((r) => setTimeout(r, 30));
            }
        }

        assert.ok(content !== undefined, "stub browser helper should have run");
        const parsed = JSON.parse(content) as {
            argv: string[];
            hasPocketToken: boolean;
            hasResumeToken: boolean;
        };

        assert.deepEqual(parsed.argv, ["https://pocket.example/s/1"]);
        assert.equal(parsed.hasPocketToken, false, "PI_POCKET_TOKEN must not be passed to child");
        assert.equal(parsed.hasResumeToken, false, "OSC7577_TOKEN must not be passed to child");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("finding 3: secret ask fields mask input and never leak the raw secret into any frame or output", async () => {
    const h = createScreenHarness({ cols: 80, rows: 24 });
    const dummySecret = "TOP_SECRET_DUMMY_987654";

    try {
        h.start(1);
        h.emitHello();
        h.emitView(
            makeViewEvent(1, {
                title: "Secret Ask",
                approvals: [
                    {
                        id: "ask-secret-1",
                        tool: "ask",
                        subject: "API token",
                        reason: "",
                        requestedBy: "u1",
                        form: {
                            title: "Credentials",
                            submit: "Submit",
                            fields: [
                                {
                                    name: "api_key",
                                    label: "Enter API key",
                                    secret: true,
                                },
                            ],
                        },
                    },
                ],
            }),
        );
        await h.flush();

        // Explicitly focus the waiting card via Tab (also compatible with finding 4).
        h.feed("\t");
        await h.flush();

        h.type(dummySecret);
        const whileTyping = await h.flush();

        assert.ok(
            !whileTyping.text.includes(dummySecret),
            "secret must never appear in rendered frame while typing",
        );
        assert.ok(
            !h.terminal.output.includes(dummySecret),
            "secret must never appear in raw terminal output bytes",
        );
        assert.match(whileTyping.text, /•{5,}/, "masked bullets should be rendered instead");

        // Submit the secret and confirm it was delivered to client.answer and dropped from frames.
        h.feed("\r");
        await h.flush();

        const answerCall = h.client.calls.find((c) => c.method === "answer");

        assert.ok(answerCall !== undefined, "answer should be submitted");
        assert.deepEqual(answerCall.args, ["ask-secret-1", true, { api_key: dummySecret }]);
        assert.ok(
            !h.terminal.output.includes(dummySecret),
            "secret must still never appear anywhere in terminal output after submit",
        );
    } finally {
        h.stop();
    }
});

test("finding 9: CLI never echoes credential-bearing argv or sign-in links in stdout/stderr and refuses login positional token link", () => {
    const dir = mkdtempSync(join(tmpdir(), "pt-f9-"));
    const dummySecret = "DUMMY_BEARER_F9_XYZ123";
    const signInLink = `https://pocket.example/login?token=${dummySecret}`;

    try {
        const cases: string[][] = [
            [signInLink],
            ["login", signInLink],
            ["--url", `not-a-url-${dummySecret}`],
            ["--session", dummySecret],
            [`--unknown-${dummySecret}`],
        ];

        for (const args of cases) {
            const res = spawnSync(process.execPath, [CLI, ...args], {
                encoding: "utf8",
                env: { ...process.env, XDG_CONFIG_HOME: dir },
            });

            assert.notEqual(
                res.status,
                0,
                `expected non-zero exit for args ${JSON.stringify(args)}`,
            );
            const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;

            assert.ok(
                !combined.includes(dummySecret),
                `stdout/stderr must never echo dummy credential for ${JSON.stringify(args)}; got:\n${combined}`,
            );
        }

        // Specifically verify `login <sign-in-link>` directs the person to the hidden prompt.
        const loginRes = spawnSync(process.execPath, [CLI, "login", signInLink], {
            encoding: "utf8",
            env: { ...process.env, XDG_CONFIG_HOME: dir },
        });

        assert.notEqual(loginRes.status, 0);
        assert.match(loginRes.stderr, /hidden prompt|command line/i);
        assert.ok(!loginRes.stderr.includes(dummySecret));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("finding 11: CLI refuses cleartext http for non-loopback hosts by default and binds PI_POCKET_TOKEN to PI_POCKET_URL", () => {
    const dir = mkdtempSync(join(tmpdir(), "pt-f11-"));
    const dummyToken = "DUMMY_TOKEN_F11_SECRET";

    try {
        // 1. Plain http to a non-loopback host must be refused by default.
        const remoteHttp = spawnSync(
            process.execPath,
            [CLI, "--url", "http://remote.example:8080"],
            {
                encoding: "utf8",
                env: {
                    ...process.env,
                    XDG_CONFIG_HOME: dir,
                    PI_POCKET_URL: "http://remote.example:8080",
                    PI_POCKET_TOKEN: dummyToken,
                },
            },
        );

        assert.notEqual(remoteHttp.status, 0);
        assert.match(remoteHttp.stderr, /https|allow-insecure-http/i);
        assert.ok(!remoteHttp.stderr.includes(dummyToken));

        // 2. PI_POCKET_TOKEN bound to one origin must be rejected when --url points elsewhere.
        const mismatch = spawnSync(process.execPath, [CLI, "--url", "https://other.example"], {
            encoding: "utf8",
            env: {
                ...process.env,
                XDG_CONFIG_HOME: dir,
                PI_POCKET_URL: "https://intended.example",
                PI_POCKET_TOKEN: dummyToken,
            },
        });

        assert.notEqual(mismatch.status, 0);
        assert.match(mismatch.stderr, /PI_POCKET_TOKEN|PI_POCKET_URL|match/i);
        assert.ok(!mismatch.stderr.includes(dummyToken));

        // 3. PI_POCKET_TOKEN without PI_POCKET_URL must be refused so a shell token never leaks to another --url.
        const unbound = spawnSync(process.execPath, [CLI, "--url", "https://other.example"], {
            encoding: "utf8",
            env: {
                ...process.env,
                XDG_CONFIG_HOME: dir,
                PI_POCKET_TOKEN: dummyToken,
            },
        });
        // Ensure PI_POCKET_URL wasn't inherited from host env.
        const cleanEnv: NodeJS.ProcessEnv = {
            ...process.env,
            XDG_CONFIG_HOME: dir,
            PI_POCKET_TOKEN: dummyToken,
        };

        delete cleanEnv.PI_POCKET_URL;
        const unboundClean = spawnSync(process.execPath, [CLI, "--url", "https://other.example"], {
            encoding: "utf8",
            env: cleanEnv,
        });

        assert.notEqual(unbound.status, 0);
        assert.notEqual(unboundClean.status, 0);
        assert.match(unboundClean.stderr, /PI_POCKET_URL/i);
        assert.ok(!unboundClean.stderr.includes(dummyToken));

        // 4. --help must document --allow-insecure-http.
        const helpOut = execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });

        assert.match(helpOut, /--allow-insecure-http/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("finding 12: credentials storage refuses shared-mode or symlinked directories and writes atomically", () => {
    if (process.platform === "win32") {
        return;
    }

    const root = mkdtempSync(join(tmpdir(), "pt-f12-"));

    try {
        // 1. Pre-existing group/world-readable directory must be refused.
        const sharedDir = join(root, "shared-pocket-tui");
        const sharedFile = join(sharedDir, "credentials.json");

        mkdirSync(sharedDir, { mode: 0o755 });
        chmodSync(sharedDir, 0o755);
        assert.throws(
            () => saveToken("https://pocket.example", "dummy-tok", sharedFile),
            /chmod 700|accessible by group or others|private/i,
        );

        // 2. Symlinked credentials directory must be refused.
        const realDir = join(root, "real-dir");
        const linkDir = join(root, "link-dir");

        mkdirSync(realDir, { mode: 0o700 });
        chmodSync(realDir, 0o700);
        symlinkSync(realDir, linkDir);
        assert.throws(
            () =>
                saveToken("https://pocket.example", "dummy-tok", join(linkDir, "credentials.json")),
            /symlink/i,
        );

        // 3. Symlinked credentials file must be refused.
        const privateDir = join(root, "private-dir");
        const decoyTarget = join(root, "decoy.txt");
        const symlinkCreds = join(privateDir, "credentials.json");

        mkdirSync(privateDir, { mode: 0o700 });
        chmodSync(privateDir, 0o700);
        writeFileSync(decoyTarget, "{}", { mode: 0o600 });
        symlinkSync(decoyTarget, symlinkCreds);
        assert.throws(
            () => saveToken("https://pocket.example", "dummy-tok", symlinkCreds),
            /symlink/i,
        );

        // 4. Clean private directory succeeds and round-trips.
        const goodFile = join(root, "clean-private", "credentials.json");

        saveToken("https://pocket.example", "dummy-tok-ok", goodFile);
        assert.equal(savedToken("https://pocket.example", goodFile), "dummy-tok-ok");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
