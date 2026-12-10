import { cleanUp, openApp, owner, root, say, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { localDaemon } from "@earendil-works/pi-env";
import {
    hostKeyAlias,
    type MachineConnectionsDeps,
} from "../src/server/extensions/remote-machines/connections.ts";
import { registerMachineRoutes } from "../src/server/extensions/remote-machines/routes.ts";
import type { RemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import type { ExtensionWeb, WebHandler } from "../src/server/host.ts";
import {
    hasHostKeyErrorMarker,
    MAX_TAILSCALE_CONTEXT_CHARS,
    MAX_TAILSCALE_STDERR_SCAN_BYTES,
    MAX_TAILSCALE_URL_LENGTH,
    parseTailscaleCheckStderr,
    scrubTailscaleCheckUrls,
    TAILSCALE_CHECK_DEFAULT_CONTEXT,
    TAILSCALE_CHECK_SAFE_MESSAGE,
    TAILSCALE_CHECK_TEST_REASON,
    TAILSCALE_CHECK_UNAVAILABLE_REASON,
    TailscaleCheckRequiredError,
    validateTailscaleCheckUrl,
} from "../src/server/extensions/remote-machines/tailscale-check.ts";
import { createHandler } from "../src/server/http.ts";

const BENIGN_TOKEN = "0123456789abcdef";
const BENIGN_URL = `https://login.tailscale.com/a/${BENIGN_TOKEN}`;
const CANONICAL_BANNER = [
    "# Tailscale SSH requires an additional check.",
    `# To authenticate, visit: ${BENIGN_URL}`,
].join("\n");

let dummyPubKeyLine = "";

interface StubSshConfig {
    readonly mode: "pass" | "fail-detect" | "fail-deploy" | "fail-serve";
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly localDaemon: string;
    readonly probeHome: string;
}

interface StubSshHarness {
    readonly sshPath: string;
    readonly callsFile: string;
    setConfig(next: Partial<StubSshConfig>): void;
    callCount(): number;
    clearCalls(): void;
}

function createStubSsh(name: string, initial: Partial<StubSshConfig>): StubSshHarness {
    const dir = join(root, `stub-ssh-${name}`);

    mkdirSync(dir, { recursive: true });

    const configFile = join(dir, "config.json");
    const callsFile = join(dir, "calls.jsonl");
    const sshPath = join(dir, "ssh-stub");

    let current: StubSshConfig = {
        mode: initial.mode ?? "fail-detect",
        stderr: initial.stderr ?? "",
        exitCode: initial.exitCode ?? 255,
        localDaemon: initial.localDaemon ?? localDaemon(),
        probeHome: initial.probeHome ?? work,
    };

    writeFileSync(configFile, JSON.stringify(current), "utf8");

    const script = `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);

if (args[0] === "-V") {
    process.stderr.write("OpenSSH_9.6p1, OpenSSL 3.0.13 30 Jan 2024\\n");
    process.exit(0);
}

const config = JSON.parse(readFileSync(${JSON.stringify(configFile)}, "utf8"));

appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ argv: args }) + "\\n", "utf8");

const joined = args.join(" ");
const isServe = args.includes("serve") && args.includes("--token");
const isDeploy = joined.includes("echo present") || joined.includes("Get-FileHash");
const isDetect = joined.includes("PI-ENV-PROBE") || joined.includes("powershell");

function writeProbe(forLocal) {
    if (forLocal) {
        const system = process.platform === "darwin" ? "Darwin" : "Linux";
        const machine = process.arch === "arm64" ? "aarch64" : "x86_64";

        process.stdout.write(
            ["PI-ENV-PROBE", system, machine, "GNU/Linux", config.probeHome, "-", "-"].join("\\n") + "\\n",
        );
    } else {
        process.stdout.write(
            ["PI-ENV-PROBE", "Linux", "x86_64", "GNU/Linux", config.probeHome, "-", "-"].join("\\n") + "\\n",
        );
    }

    process.exit(0);
}

function fail() {
    if (config.stderr) {
        process.stderr.write(config.stderr);
    }

    process.exit(config.exitCode ?? 255);
}

if (config.mode === "fail-detect") {
    fail();
}

if (config.mode === "fail-deploy") {
    if (isDetect) {
        writeProbe(false);
    }

    fail();
}

if (config.mode === "fail-serve") {
    if (isDetect) {
        writeProbe(false);
    }

    if (isDeploy) {
        process.stdout.write("present\\n");
        process.exit(0);
    }

    fail();
}

if (config.mode === "pass") {
    if (isDetect) {
        writeProbe(true);
    }

    if (isDeploy) {
        process.stdout.write("present\\n");
        process.exit(0);
    }

    if (isServe) {
        const tokenIndex = args.indexOf("--token");
        const token = tokenIndex >= 0 ? args[tokenIndex + 1] : "";
        const child = spawn(config.localDaemon, ["serve", "--token", token], {
            stdio: "inherit",
        });
        const stop = () => {
            child.kill();
        };

        process.on("SIGTERM", stop);
        process.on("SIGINT", stop);
        child.on("exit", (code, signal) => {
            if (signal) {
                process.kill(process.pid, signal);
            } else {
                process.exit(code ?? 0);
            }
        });
    } else {
        fail();
    }
}
`;

    writeFileSync(sshPath, script, { mode: 0o755 });
    chmodSync(sshPath, 0o755);

    return {
        sshPath,
        callsFile,
        setConfig(next) {
            current = { ...current, ...next };
            writeFileSync(configFile, JSON.stringify(current), "utf8");
        },
        callCount() {
            if (!existsSync(callsFile)) {
                return 0;
            }

            return readFileSync(callsFile, "utf8")
                .split(/\r?\n/)
                .filter((line) => line.trim() !== "").length;
        },
        clearCalls() {
            writeFileSync(callsFile, "", "utf8");
        },
    };
}

async function openSeamApp(
    name: string,
    sshPath: string,
    options?: {
        readonly model?: ReturnType<typeof scriptedModel>;
        readonly connectionDeps?: Partial<MachineConnectionsDeps>;
    },
) {
    const dir = join(root, `ts-seam-${name}`);
    const seamApp = await openApp(options?.model ?? scriptedModel(), dir);
    const seamKey = `__tsSeam_${name.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    const scope = globalThis as Record<string, unknown>;

    scope[seamKey] = {
        ssh: sshPath,
        client: false,
        extensionName: `ts-seam-${name.replace(/[^a-zA-Z0-9-]/g, "-")}`,
        ...(options?.connectionDeps === undefined
            ? {}
            : { connectionDeps: options.connectionDeps }),
    };

    const modUrl = pathToFileURL(
        join(process.cwd(), "src/server/extensions/remote-machines.ts"),
    ).href;
    const dropInDir = join(dir, "extensions");

    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(
        join(dropInDir, "ts-seam.ts"),
        `/** Seam loader for Tailscale SSH check tests. */
import createRemoteMachines from ${JSON.stringify(modUrl)};
export const pocketApi = 2;
export default function (host, web) {
    return createRemoteMachines(host, web, globalThis[${JSON.stringify(seamKey)}]);
}
`,
    );

    await seamApp.setExtensionEnabled(owner(seamApp), "ts-seam.ts", true);

    const seamServer: Server = createServer(
        createHandler({ app: seamApp, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => seamServer.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(seamServer.address() as { port: number }).port}`;
    const ownerToken = seamApp.config.ownerToken;
    const guestAdded = seamApp.config.addUser("GuestUser", "guest");
    const remoteDir = join(dir, "x.pocket-remote");

    async function call(
        path: string,
        reqOpts: {
            method?: string;
            body?: unknown;
            token?: string;
            signal?: AbortSignal;
        } = {},
    ) {
        const method = reqOpts.method ?? (reqOpts.body === undefined ? "GET" : "POST");
        const response = await fetch(`${base}/api/x/ts-seam/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${reqOpts.token ?? ownerToken}`,
                "x-pocket": "1",
                ...(reqOpts.body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(reqOpts.body === undefined ? {} : { body: JSON.stringify(reqOpts.body) }),
            ...(reqOpts.signal === undefined ? {} : { signal: reqOpts.signal }),
        });
        const text = await response.text();
        let data: unknown = text;

        try {
            data = JSON.parse(text);
        } catch {
            // Non-JSON response body.
        }

        return { status: response.status, text, data };
    }

    function acceptStubHostKey(machineId: string, { append = false } = {}): void {
        const knownHostsFile = join(remoteDir, "known_hosts");
        const alias = hostKeyAlias(machineId);
        const existing =
            append && existsSync(knownHostsFile) ? readFileSync(knownHostsFile, "utf8") : "";

        mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
        writeFileSync(knownHostsFile, `${existing}${alias} ${dummyPubKeyLine}\n`, { mode: 0o600 });
        chmodSync(knownHostsFile, 0o600);
    }

    return {
        app: seamApp,
        dir,
        remoteDir,
        ownerToken,
        guestToken: guestAdded.token,
        call,
        acceptStubHostKey,
        close: async () => {
            seamServer.closeAllConnections();
            seamServer.close();
            await seamApp.close();
            delete scope[seamKey];
        },
    };
}

before(() => {
    const keyDir = join(root, "dummy-host-key");
    const keyFile = join(keyDir, "id_ed25519");

    mkdirSync(keyDir, { recursive: true });

    const res = spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyFile, "-q"], {
        encoding: "utf8",
    });

    if (res.status === 0 && existsSync(`${keyFile}.pub`)) {
        const parts = readFileSync(`${keyFile}.pub`, "utf8").trim().split(/\s+/);

        dummyPubKeyLine = `${parts[0]!} ${parts[1]!}`;
    } else {
        dummyPubKeyLine = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForTailscaleCheckTest";
    }
});

after(() => {
    cleanUp();
});

// ---------------------------------------------------------------------------
// Unit tests: parser, allowlist, host-key precedence, bounds, redaction, error
// ---------------------------------------------------------------------------

test(
    "unit: parseTailscaleCheckStderr accepts canonical, ANSI-wrapped, and single-line Tailscale check banners",
    { timeout: 30_000 },
    () => {
        const canonical = parseTailscaleCheckStderr(CANONICAL_BANNER);

        assert.deepEqual(canonical, {
            authUrl: BENIGN_URL,
            context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
        });
        assert.ok(canonical.context.length <= MAX_TAILSCALE_CONTEXT_CHARS);

        const ansiWrapped = parseTailscaleCheckStderr(
            `\x1b[1;33m# Tailscale SSH requires an additional check.\x1b[0m\r\n` +
                `\x1b[1;33m# To authenticate, visit: \x1b[4m${BENIGN_URL}\x1b[0m\r\n` +
                `ssh: connection closed by remote host\r\n`,
        );

        assert.deepEqual(ansiWrapped, {
            authUrl: BENIGN_URL,
            context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
        });

        const osc8Wrapped = parseTailscaleCheckStderr(
            `# Tailscale SSH requires an additional check.\n` +
                `# To authenticate, visit: \x1b]8;;${BENIGN_URL}\x07${BENIGN_URL}\x1b]8;;\x07\n`,
        );

        assert.deepEqual(osc8Wrapped, {
            authUrl: BENIGN_URL,
            context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
        });

        const singleLine = parseTailscaleCheckStderr(
            `Tailscale SSH requires an additional check. To authenticate, visit: ${BENIGN_URL}`,
        );

        assert.deepEqual(singleLine, {
            authUrl: BENIGN_URL,
            context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
        });

        const checkModeVariant = parseTailscaleCheckStderr(
            `Tailscale SSH check mode: authenticate at ${BENIGN_URL}`,
        );

        assert.deepEqual(checkModeVariant, {
            authUrl: BENIGN_URL,
            context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
        });

        // Raw stderr secrets must never leak into context.
        const withExtraStderr = parseTailscaleCheckStderr(
            `${CANONICAL_BANNER}\nSECRET_STDERR_MARKER_SHOULD_NOT_ECHO\n`,
        );

        assert.ok(withExtraStderr !== null);
        assert.equal(withExtraStderr.context, TAILSCALE_CHECK_DEFAULT_CONTEXT);
        assert.equal(withExtraStderr.context.includes("SECRET_STDERR_MARKER"), false);
        assert.equal(withExtraStderr.context.includes(BENIGN_TOKEN), false);
    },
);

test(
    "unit: parseTailscaleCheckStderr rejects bare URLs without Tailscale SSH check-mode context",
    { timeout: 30_000 },
    () => {
        const cases = [
            "",
            BENIGN_URL,
            `To authenticate, visit: ${BENIGN_URL}`,
            `Visit ${BENIGN_URL} to continue`,
            `Tailscale: visit ${BENIGN_URL}`,
            `Tailscale SSH connected: ${BENIGN_URL}`,
            `Permission denied (publickey). See ${BENIGN_URL}`,
        ];

        for (const stderr of cases) {
            assert.equal(
                parseTailscaleCheckStderr(stderr),
                null,
                `expected null for non-check stderr: ${JSON.stringify(stderr)}`,
            );
        }
    },
);

test(
    "unit: validateTailscaleCheckUrl and parseTailscaleCheckStderr reject every disallowed URL shape",
    { timeout: 30_000 },
    () => {
        assert.equal(validateTailscaleCheckUrl(BENIGN_URL), BENIGN_URL);
        assert.equal(
            validateTailscaleCheckUrl("https://login.tailscale.com/a/AbCd_0123-ef"),
            "https://login.tailscale.com/a/AbCd_0123-ef",
        );

        const nonStrings: unknown[] = [null, undefined, 42, {}, [BENIGN_URL], true];

        for (const value of nonStrings) {
            assert.equal(validateTailscaleCheckUrl(value), null);
        }

        const whitespaceWrappedUrls: readonly string[] = [
            `${BENIGN_URL} `,
            ` ${BENIGN_URL}`,
            `${BENIGN_URL}\n`,
            "https://login.tailscale.com/a/0123 4567",
            "https://login.tailscale.com/a/0123\t4567",
        ];

        for (const badWhitespaceUrl of whitespaceWrappedUrls) {
            assert.equal(
                validateTailscaleCheckUrl(badWhitespaceUrl),
                null,
                `expected validateTailscaleCheckUrl to reject whitespace URL: ${JSON.stringify(badWhitespaceUrl)}`,
            );
        }

        const disallowedUrls: readonly string[] = [
            "",
            `http://login.tailscale.com/a/${BENIGN_TOKEN}`,
            `HTTPS://login.tailscale.com/a/${BENIGN_TOKEN}`,
            `https://LOGIN.TAILSCALE.COM/a/${BENIGN_TOKEN}`,
            `https://evil.com/a/${BENIGN_TOKEN}`,
            `https://evil.login.tailscale.com/a/${BENIGN_TOKEN}`,
            `https://login.tailscale.com.evil.com/a/${BENIGN_TOKEN}`,
            `https://100.64.0.1/a/${BENIGN_TOKEN}`,
            `https://user@login.tailscale.com/a/${BENIGN_TOKEN}`,
            `https://user:pass@login.tailscale.com/a/${BENIGN_TOKEN}`,
            `https://login.tailscale.com:443/a/${BENIGN_TOKEN}`,
            `https://login.tailscale.com:8443/a/${BENIGN_TOKEN}`,
            `${BENIGN_URL}?next=https://evil.com`,
            `${BENIGN_URL}?foo=bar`,
            `${BENIGN_URL}#frag`,
            `${BENIGN_URL}/extra`,
            "https://login.tailscale.com/a/../other",
            "https://login.tailscale.com/a/0123%2f5678",
            "https://login.tailscale.com/a/0123%3fnext=evil",
            "https://login.tailscale.com/a/0123\\5678",
            "https://login.tailscale.com/admin",
            "https://login.tailscale.com/f/certificates",
            "https://login.tailscale.com/a/",
            "https://login.tailscale.com/a/ab",
            "https://login.tailscale.com/a/abc",
            "https://login.tailscale.com/a/_abcd",
            "https://login.tailscale.com/a/-abcd",
            `https://login.tailscale.com/a/${"a".repeat(129)}`,
            `https://login.tailscale.com/a/${"a".repeat(MAX_TAILSCALE_URL_LENGTH)}`,
            `https://login.tailscale.com/a/0123\x004567`,
            `https://login.tailscale.com/a/0123\x074567`,
            `https://login.tailscale.com/a/0123\u202e4567`,
            `https://login.tailscale.com/a/0123\u200b4567`,
            `https://login.tailscale.com/a/0123\u20284567`,
            "javascript:alert(1)",
            "file:///etc/passwd",
            "tailscale://auth/0123456789abcdef",
        ];

        for (const badUrl of disallowedUrls) {
            assert.equal(
                validateTailscaleCheckUrl(badUrl),
                null,
                `expected validateTailscaleCheckUrl to reject: ${JSON.stringify(badUrl)}`,
            );

            const stderr =
                `# Tailscale SSH requires an additional check.\n` +
                `# To authenticate, visit: ${badUrl}\n`;

            assert.equal(
                parseTailscaleCheckStderr(stderr),
                null,
                `expected parseTailscaleCheckStderr to reject: ${JSON.stringify(badUrl)}`,
            );
        }

        // Multiple conflicting URLs must fail closed.
        const conflicting = [
            "# Tailscale SSH requires an additional check.",
            `# To authenticate, visit: ${BENIGN_URL}`,
            "# Or visit: https://login.tailscale.com/a/fedcba9876543210",
        ].join("\n");

        assert.equal(parseTailscaleCheckStderr(conflicting), null);

        // One valid URL plus an unrelated second URL must fail closed.
        const extraUrl = [
            "# Tailscale SSH requires an additional check.",
            `# To authenticate, visit: ${BENIGN_URL}`,
            "# Docs: https://tailscale.com/kb/1193/tailscale-ssh",
        ].join("\n");

        assert.equal(parseTailscaleCheckStderr(extraUrl), null);

        // Banner with zero URLs must fail closed.
        assert.equal(
            parseTailscaleCheckStderr("# Tailscale SSH requires an additional check.\n"),
            null,
        );
    },
);

test(
    "unit: host-key error markers always take precedence over Tailscale check banners",
    { timeout: 30_000 },
    () => {
        const hostKeyLines = [
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
            "Host key verification failed.",
            "No ED25519 host key is known for 127.0.0.1 and you have requested strict checking.",
            "Offending ED25519 key in /tmp/known_hosts:1",
            "WARNING: POSSIBLE DNS SPOOFING DETECTED!",
            "\x1b[31mREMOTE HOST\x00 IDENTIFICATION HAS CHANGED\x1b[0m",
        ];

        for (const markerLine of hostKeyLines.slice(1)) {
            assert.equal(
                hasHostKeyErrorMarker(markerLine),
                true,
                `expected host-key marker detection for: ${JSON.stringify(markerLine)}`,
            );

            const combinedBefore = `${markerLine}\n${CANONICAL_BANNER}\n`;
            const combinedAfter = `${CANONICAL_BANNER}\n${markerLine}\n`;

            assert.equal(
                parseTailscaleCheckStderr(combinedBefore),
                null,
                `host-key marker before banner must force null: ${JSON.stringify(markerLine)}`,
            );
            assert.equal(
                parseTailscaleCheckStderr(combinedAfter),
                null,
                `host-key marker after banner must force null: ${JSON.stringify(markerLine)}`,
            );
        }

        assert.equal(hasHostKeyErrorMarker(CANONICAL_BANNER), false);
    },
);

test(
    "unit: oversized stderr past 16 KiB scan cap returns null quickly and handles UTF-8 boundaries",
    { timeout: 30_000 },
    () => {
        const padding = "x".repeat(MAX_TAILSCALE_STDERR_SCAN_BYTES + 256);
        const huge = `${padding}\n${CANONICAL_BANNER}\n`;
        const started = Date.now();
        const result = parseTailscaleCheckStderr(huge);
        const elapsed = Date.now() - started;

        assert.equal(result, null);
        assert.ok(elapsed < 500, `expected bounded scan < 500 ms, took ${elapsed} ms`);

        // Multi-byte UTF-8 characters crossing the 16 KiB boundary must not throw or corrupt.
        const multiBytePadding = "€".repeat(Math.ceil(MAX_TAILSCALE_STDERR_SCAN_BYTES / 3) + 10);

        assert.equal(parseTailscaleCheckStderr(`${multiBytePadding}\n${CANONICAL_BANNER}`), null);
        assert.equal(
            hasHostKeyErrorMarker(`${multiBytePadding}\nREMOTE HOST IDENTIFICATION HAS CHANGED`),
            false,
        );
    },
);

test(
    "unit: scrubTailscaleCheckUrls redacts valid and malformed auth URLs while preserving non-auth URLs",
    { timeout: 30_000 },
    () => {
        assert.equal(
            scrubTailscaleCheckUrls(`visit: ${BENIGN_URL}`),
            "visit: [tailscale-check-url-redacted]",
        );
        assert.equal(
            scrubTailscaleCheckUrls(
                `bad http://login.tailscale.com/a/${BENIGN_TOKEN}?redirect=https://evil.example#x done`,
            ),
            "bad [tailscale-check-url-redacted] done",
        );
        assert.equal(
            scrubTailscaleCheckUrls(
                `port https://login.tailscale.com:8443/a/${BENIGN_TOKEN} and sub https://evil.tailscale.com/a/${BENIGN_TOKEN}`,
            ),
            "port [tailscale-check-url-redacted] and sub [tailscale-check-url-redacted]",
        );
        assert.equal(
            scrubTailscaleCheckUrls(`bare login.tailscale.com/a/${BENIGN_TOKEN} end`),
            "bare [tailscale-check-url-redacted] end",
        );
        assert.equal(
            scrubTailscaleCheckUrls(`"login.tailscale.com/a/${BENIGN_TOKEN}"`),
            '"[tailscale-check-url-redacted]"',
        );

        // Non-auth Tailscale URLs and ordinary text must remain untouched.
        const preserved =
            "Check https://login.tailscale.com/f/certificates and https://login.tailscale.com/admin for certs.";

        assert.equal(scrubTailscaleCheckUrls(preserved), preserved);
    },
);

test(
    "unit: TailscaleCheckRequiredError never exposes authUrl or raw stderr in message or JSON",
    { timeout: 30_000 },
    () => {
        const err = new TailscaleCheckRequiredError({
            authUrl: BENIGN_URL,
            context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
        });

        assert.ok(err instanceof Error);
        assert.ok(err instanceof TailscaleCheckRequiredError);
        assert.equal(err.name, "TailscaleCheckRequiredError");
        assert.equal(err.message, TAILSCALE_CHECK_SAFE_MESSAGE);
        assert.equal(err.authUrl, BENIGN_URL);
        assert.equal(err.context, TAILSCALE_CHECK_DEFAULT_CONTEXT);
        assert.equal(err.message.includes(BENIGN_URL), false);
        assert.equal(err.message.includes(BENIGN_TOKEN), false);
        assert.ok(TAILSCALE_CHECK_UNAVAILABLE_REASON.length > 0);
        assert.ok(TAILSCALE_CHECK_TEST_REASON.length > 0);

        const serialized = JSON.stringify(err);

        assert.deepEqual(JSON.parse(serialized), {
            name: "TailscaleCheckRequiredError",
            message: TAILSCALE_CHECK_SAFE_MESSAGE,
        });
        assert.equal(serialized.includes(BENIGN_URL), false);
        assert.equal(serialized.includes(BENIGN_TOKEN), false);
    },
);

// ---------------------------------------------------------------------------
// Integration tests (stub ssh loopback wiring contract)
// ---------------------------------------------------------------------------

test(
    "integration: POST /machines/:id/test returns tailscale-check across detectPlatform, deployDaemon, and pre-ready serve failures with zero leakage",
    { timeout: 30_000 },
    async () => {
        const stages = [
            { mode: "fail-detect" as const, sentinel: "RAW_STDERR_SENTINEL_DETECT_101" },
            { mode: "fail-deploy" as const, sentinel: "RAW_STDERR_SENTINEL_DEPLOY_202" },
            { mode: "fail-serve" as const, sentinel: "RAW_STDERR_SENTINEL_SERVE_303" },
        ];

        for (const stage of stages) {
            const stub = createStubSsh(`stage-${stage.mode}`, {
                mode: stage.mode,
                stderr: `${CANONICAL_BANNER}\n${stage.sentinel}\n`,
            });
            const seam = await openSeamApp(`stage-${stage.mode}`, stub.sshPath);

            try {
                const added = await seam.call("machines", {
                    method: "POST",
                    body: { id: "tsbox", name: "Tailscale Box", host: "127.0.0.1" },
                });

                assert.equal(added.status, 200);
                seam.acceptStubHostKey("tsbox");

                const testRes = await seam.call("machines/tsbox/test", {
                    method: "POST",
                    body: {},
                });

                assert.equal(testRes.status, 200);
                assert.deepEqual(testRes.data, {
                    ok: false,
                    kind: "tailscale-check",
                    reason: TAILSCALE_CHECK_TEST_REASON,
                    tailscaleCheck: {
                        authUrl: BENIGN_URL,
                        context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
                    },
                });
                assert.equal(testRes.text.includes(stage.sentinel), false);

                // Sink 1: GET /machines must contain zero auth URL and zero raw stderr sentinel.
                const listRes = await seam.call("machines");

                assert.equal(listRes.status, 200);
                assert.equal(listRes.text.includes(BENIGN_URL), false);
                assert.equal(listRes.text.includes(BENIGN_TOKEN), false);
                assert.equal(listRes.text.includes(stage.sentinel), false);

                // Sink 2: GET /audit and audit.jsonl on disk record kind="test", detail="tailscale-check", zero URL/sentinel.
                const auditRes = await seam.call("audit?machine=tsbox");

                assert.equal(auditRes.status, 200);
                assert.equal(auditRes.text.includes(BENIGN_URL), false);
                assert.equal(auditRes.text.includes(BENIGN_TOKEN), false);
                assert.equal(auditRes.text.includes(stage.sentinel), false);

                const auditBody = auditRes.data as {
                    records: { kind: string; detail?: string; error?: string }[];
                };
                const testAudit = auditBody.records.find(
                    (record) => record.kind === "test" && record.detail === "tailscale-check",
                );

                assert.ok(
                    testAudit !== undefined,
                    `expected audit record with kind="test" and detail="tailscale-check" for ${stage.mode}`,
                );

                const auditFileText = readFileSync(join(seam.remoteDir, "audit.jsonl"), "utf8");

                assert.equal(auditFileText.includes(BENIGN_URL), false);
                assert.equal(auditFileText.includes(BENIGN_TOKEN), false);
                assert.equal(auditFileText.includes(stage.sentinel), false);

                // Sink 3: machines.json on disk contains zero auth URL and zero sentinel.
                const machinesFileText = readFileSync(
                    join(seam.remoteDir, "machines.json"),
                    "utf8",
                );

                assert.equal(machinesFileText.includes(BENIGN_URL), false);
                assert.equal(machinesFileText.includes(BENIGN_TOKEN), false);
                assert.equal(machinesFileText.includes(stage.sentinel), false);

                // Sink 4: Guest user calling test or machines is denied with zero auth URL.
                const guestTest = await seam.call("machines/tsbox/test", {
                    method: "POST",
                    body: {},
                    token: seam.guestToken,
                });
                const guestList = await seam.call("machines", {
                    token: seam.guestToken,
                });

                assert.ok(
                    guestTest.status === 403 || guestTest.status === 404,
                    `expected guest POST /test to be denied (403/404), got ${guestTest.status}`,
                );
                assert.ok(
                    guestList.status === 403 || guestList.status === 404,
                    `expected guest GET /machines to be denied (403/404), got ${guestList.status}`,
                );
                assert.equal(guestTest.text.includes(BENIGN_URL), false);
                assert.equal(guestTest.text.includes(BENIGN_TOKEN), false);
                assert.equal(guestList.text.includes(BENIGN_URL), false);
                assert.equal(guestList.text.includes(BENIGN_TOKEN), false);
            } finally {
                await seam.close();
            }
        }
    },
);

test(
    "integration: host-key precedence blocks unknown keys before ssh and latches changed keys over Tailscale check banners",
    { timeout: 30_000 },
    async () => {
        const mixedStderr = [
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "Host key verification failed.",
            CANONICAL_BANNER,
            "RAW_STDERR_SENTINEL_HOSTKEY_404",
        ].join("\n");
        const stub = createStubSsh("hostkey-precedence", {
            mode: "fail-detect",
            stderr: `${mixedStderr}\n`,
        });
        const seam = await openSeamApp("hostkey-precedence", stub.sshPath);

        try {
            const added = await seam.call("machines", {
                method: "POST",
                body: { id: "hkbox", name: "Host Key Box", host: "127.0.0.1" },
            });

            assert.equal(added.status, 200);

            // 1. Before host key is accepted: returns host-key-unknown without spawning SSH.
            const unknownRes = await seam.call("machines/hkbox/test", {
                method: "POST",
                body: {},
            });

            assert.equal(unknownRes.status, 200);
            assert.equal((unknownRes.data as { ok: boolean }).ok, false);
            assert.equal((unknownRes.data as { kind: string }).kind, "host-key-unknown");
            assert.equal("tailscaleCheck" in (unknownRes.data as Record<string, unknown>), false);
            assert.equal(stub.callCount(), 0, "unknown host key must fail before spawning ssh");

            // 2. Accept host key, then test when ssh outputs BOTH host-key-changed AND Tailscale check.
            seam.acceptStubHostKey("hkbox");

            const changedRes = await seam.call("machines/hkbox/test", {
                method: "POST",
                body: {},
            });

            assert.equal(changedRes.status, 200);
            assert.equal((changedRes.data as { ok: boolean }).ok, false);
            assert.equal((changedRes.data as { kind: string }).kind, "host-key-changed");
            assert.equal("tailscaleCheck" in (changedRes.data as Record<string, unknown>), false);
            assert.equal(changedRes.text.includes(BENIGN_URL), false);
            assert.equal(changedRes.text.includes(BENIGN_TOKEN), false);

            // 3. Latch verification: second test returns host-key-changed with zero new SSH spawns.
            const callsAfterLatch = stub.callCount();

            assert.ok(callsAfterLatch > 0);

            const retryRes = await seam.call("machines/hkbox/test", {
                method: "POST",
                body: {},
            });

            assert.equal(retryRes.status, 200);
            assert.equal((retryRes.data as { ok: boolean }).ok, false);
            assert.equal((retryRes.data as { kind: string }).kind, "host-key-changed");
            assert.equal("tailscaleCheck" in (retryRes.data as Record<string, unknown>), false);
            assert.equal(
                stub.callCount(),
                callsAfterLatch,
                "latched changed host key must not spawn ssh again",
            );
        } finally {
            await seam.close();
        }
    },
);

test(
    "integration: malformed Tailscale check URLs fail closed and are scrubbed from reason, machine log, and audit",
    { timeout: 30_000 },
    async () => {
        const malformedCases = [
            {
                name: "query-redirect",
                badUrl: `${BENIGN_URL}?redirect=https://evil.example`,
            },
            {
                name: "http-scheme",
                badUrl: `http://login.tailscale.com/a/${BENIGN_TOKEN}`,
            },
        ];

        for (const item of malformedCases) {
            const stderr =
                `# Tailscale SSH requires an additional check.\n` +
                `# To authenticate, visit: ${item.badUrl}\n`;
            const stub = createStubSsh(`malformed-${item.name}`, {
                mode: "fail-detect",
                stderr,
            });
            const seam = await openSeamApp(`malformed-${item.name}`, stub.sshPath);

            try {
                const added = await seam.call("machines", {
                    method: "POST",
                    body: { id: "badbox", name: "Malformed Box", host: "127.0.0.1" },
                });

                assert.equal(added.status, 200);
                seam.acceptStubHostKey("badbox");

                const testRes = await seam.call("machines/badbox/test", {
                    method: "POST",
                    body: {},
                });

                assert.equal(testRes.status, 200);

                const body = testRes.data as {
                    ok: boolean;
                    kind: string;
                    reason: string;
                    tailscaleCheck?: unknown;
                };

                assert.equal(body.ok, false);
                assert.notEqual(body.kind, "tailscale-check");
                assert.equal(body.tailscaleCheck, undefined);
                assert.equal(body.reason.includes(BENIGN_TOKEN), false);
                assert.equal(body.reason.includes("login.tailscale.com/a/"), false);
                assert.equal(testRes.text.includes(BENIGN_TOKEN), false);

                const listRes = await seam.call("machines");

                assert.equal(listRes.status, 200);
                assert.equal(listRes.text.includes(BENIGN_TOKEN), false);
                assert.equal(listRes.text.includes("login.tailscale.com/a/"), false);

                const auditRes = await seam.call("audit?machine=badbox");

                assert.equal(auditRes.status, 200);
                assert.equal(auditRes.text.includes(BENIGN_TOKEN), false);
                assert.equal(auditRes.text.includes("login.tailscale.com/a/"), false);

                const auditFileText = readFileSync(join(seam.remoteDir, "audit.jsonl"), "utf8");

                assert.equal(auditFileText.includes(BENIGN_TOKEN), false);
                assert.equal(auditFileText.includes("login.tailscale.com/a/"), false);
            } finally {
                await seam.close();
            }
        }
    },
);

test(
    "integration: folder browsing and session tool execution fail closed with safe non-URL error and zero transcript leakage",
    { timeout: 30_000 },
    async () => {
        const sentinel = "RAW_STDERR_SENTINEL_SESSION_505";
        const toolResults: string[] = [];
        const model = scriptedModel((request) => {
            const { messages } = request as {
                messages: { role: string; content: unknown }[];
            };
            const last = messages.findLast((message) => message.role !== "system");

            if (last?.role === "toolResult") {
                toolResults.push(JSON.stringify(last.content));

                return fauxAssistantMessage([fauxText("tool-finished")]);
            }

            const userText = JSON.stringify(last?.content ?? "");

            if (userText.includes("RUN_TS_CHECK")) {
                return fauxAssistantMessage(
                    [fauxToolCall("bash", { command: "echo should-not-run" })],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("ok")]);
        });

        const stub = createStubSsh("session-and-folders", {
            mode: "pass",
            stderr: `${CANONICAL_BANNER}\n${sentinel}\n`,
            probeHome: work,
        });
        const seam = await openSeamApp("session-and-folders", stub.sshPath, { model });

        try {
            // 1. Folder browsing path fails closed with safe non-URL message when Tailscale check triggers.
            const addedFolderBox = await seam.call("machines", {
                method: "POST",
                body: { id: "folderbox", name: "Folder Box", host: "127.0.0.1" },
            });

            assert.equal(addedFolderBox.status, 200);
            seam.acceptStubHostKey("folderbox");
            stub.setConfig({
                mode: "fail-detect",
                stderr: `${CANONICAL_BANNER}\n${sentinel}\n`,
            });

            const foldersRes = await seam.call(
                `machines/folderbox/folders?path=${encodeURIComponent(work)}`,
            );

            assert.notEqual(foldersRes.status, 200);
            assert.equal(foldersRes.text.includes(BENIGN_URL), false);
            assert.equal(foldersRes.text.includes(BENIGN_TOKEN), false);
            assert.equal(foldersRes.text.includes(sentinel), false);
            assert.ok(
                foldersRes.text.includes("Tailscale SSH"),
                `expected safe Tailscale SSH message in folders error, got: ${foldersRes.text}`,
            );

            // 2. Session env.exec and model bash tool call fail closed with safe non-URL message.
            stub.setConfig({ mode: "pass", stderr: `${CANONICAL_BANNER}\n${sentinel}\n` });

            const addedSessBox = await seam.call("machines", {
                method: "POST",
                body: { id: "sessbox", name: "Session Box", host: "127.0.0.1" },
            });

            assert.equal(addedSessBox.status, 200);

            const knownHostsFile = join(seam.remoteDir, "known_hosts");
            const existingKh = existsSync(knownHostsFile)
                ? readFileSync(knownHostsFile, "utf8")
                : "";

            writeFileSync(
                knownHostsFile,
                `${existingKh}${hostKeyAlias("sessbox")} ${dummyPubKeyLine}\n`,
                { mode: 0o600 },
            );

            const passTest = await seam.call("machines/sessbox/test", {
                method: "POST",
                body: {},
            });

            assert.equal(passTest.status, 200);
            assert.equal((passTest.data as { ok: boolean }).ok, true);

            const createdSession = await seam.call("machines/sessbox/sessions", {
                method: "POST",
                body: { path: work },
            });

            assert.equal(createdSession.status, 200);

            const sessionId = (createdSession.data as { id: number })
                .id as unknown as ConversationId;

            await seam.app.commands.configure(sessionId, owner(seam.app), {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            // Close live connection by toggling enabled off -> switch stub to fail-serve -> re-enable.
            assert.equal(
                (
                    await seam.call("machines/sessbox/enabled", {
                        method: "POST",
                        body: { on: false },
                    })
                ).status,
                200,
            );

            stub.setConfig({
                mode: "fail-serve",
                stderr: `${CANONICAL_BANNER}\n${sentinel}\n`,
            });

            assert.equal(
                (
                    await seam.call("machines/sessbox/enabled", {
                        method: "POST",
                        body: { on: true },
                    })
                ).status,
                200,
            );

            // Direct ExecutionEnv exec fails closed with safe non-URL message.
            const env = seam.app.envFor(sessionId);
            const execRes = await env.exec("echo direct-exec", undefined, BACKGROUND_CONTEXT);

            assert.equal(execRes.ok, false);
            assert.equal(execRes.error.message.includes(BENIGN_URL), false);
            assert.equal(execRes.error.message.includes(BENIGN_TOKEN), false);
            assert.equal(execRes.error.message.includes(sentinel), false);
            assert.ok(
                execRes.error.message.includes("Tailscale SSH"),
                `expected safe Tailscale SSH message from env.exec, got: ${execRes.error.message}`,
            );

            // Full agent turn invoking bash tool leaks zero authUrl into tool results / transcript.
            await say(seam.app, sessionId, "RUN_TS_CHECK");
            await until(() => toolResults.length > 0, "tool result recorded", 15_000);

            const joinedToolResults = toolResults.join("\n");

            assert.equal(joinedToolResults.includes(BENIGN_URL), false);
            assert.equal(joinedToolResults.includes(BENIGN_TOKEN), false);
            assert.equal(joinedToolResults.includes(sentinel), false);

            const listRes = await seam.call("machines");

            assert.equal(listRes.status, 200);
            assert.equal(listRes.text.includes(BENIGN_URL), false);
            assert.equal(listRes.text.includes(BENIGN_TOKEN), false);
            assert.equal(listRes.text.includes(sentinel), false);
        } finally {
            await seam.close();
        }
    },
);

// ---------------------------------------------------------------------------
// Delivery boundary tests: paused TailscaleCheckRequiredError under races
// ---------------------------------------------------------------------------

function makeDeferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

test(
    "integration: delivery boundary refuses superseded Tailscale authUrl on disable, edit, delete, replace, jump-hop forget, and owner token rotation",
    { timeout: 30_000 },
    async () => {
        interface RaceCase {
            readonly name: string;
            readonly targetId: string;
            readonly expectedStatus: 401 | 409;
            readonly setup?: (seam: Awaited<ReturnType<typeof openSeamApp>>) => Promise<void>;
            readonly mutateWhileInFlight: (
                seam: Awaited<ReturnType<typeof openSeamApp>>,
            ) => Promise<void>;
        }

        const cases: readonly RaceCase[] = [
            {
                name: "disabled",
                targetId: "tsbox",
                expectedStatus: 409,
                mutateWhileInFlight: async (seam) => {
                    const res = await seam.call("machines/tsbox/enabled", {
                        method: "POST",
                        body: { on: false },
                    });

                    assert.equal(res.status, 200);
                },
            },
            {
                name: "edited-host",
                targetId: "tsbox",
                expectedStatus: 409,
                mutateWhileInFlight: async (seam) => {
                    const res = await seam.call("machines/tsbox", {
                        method: "PUT",
                        body: { host: "127.0.0.2" },
                    });

                    assert.equal(res.status, 200);
                },
            },
            {
                name: "deleted",
                targetId: "tsbox",
                expectedStatus: 409,
                mutateWhileInFlight: async (seam) => {
                    const res = await seam.call("machines/tsbox", {
                        method: "DELETE",
                    });

                    assert.equal(res.status, 200);
                },
            },
            {
                name: "replaced",
                targetId: "tsbox",
                expectedStatus: 409,
                mutateWhileInFlight: async (seam) => {
                    const removed = await seam.call("machines/tsbox", {
                        method: "DELETE",
                    });

                    assert.equal(removed.status, 200);

                    const recreated = await seam.call("machines", {
                        method: "POST",
                        body: { id: "tsbox", name: "Replaced Box", host: "127.0.0.1" },
                    });

                    assert.equal(recreated.status, 200);
                    seam.acceptStubHostKey("tsbox");
                },
            },
            {
                name: "jump-hop-forgotten",
                targetId: "destbox",
                expectedStatus: 409,
                setup: async (seam) => {
                    const jumpAdded = await seam.call("machines", {
                        method: "POST",
                        body: { id: "jumpbox", name: "Jump Box", host: "127.0.0.1" },
                    });

                    assert.equal(jumpAdded.status, 200);

                    const destAdded = await seam.call("machines", {
                        method: "POST",
                        body: {
                            id: "destbox",
                            name: "Dest Box",
                            host: "127.0.0.1",
                            proxyJump: "jumpbox",
                        },
                    });

                    assert.equal(destAdded.status, 200);
                    seam.acceptStubHostKey("jumpbox");
                    seam.acceptStubHostKey("destbox", { append: true });
                },
                mutateWhileInFlight: async (seam) => {
                    const forgotten = await seam.call("machines/jumpbox/forget", {
                        method: "POST",
                        body: {},
                    });

                    assert.equal(forgotten.status, 200);
                },
            },
            {
                name: "owner-token-rotated",
                targetId: "tsbox",
                expectedStatus: 401,
                mutateWhileInFlight: async (seam) => {
                    seam.app.config.rotateOwnerToken();
                },
            },
        ];

        for (const scenario of cases) {
            const stub = createStubSsh(`race-${scenario.name}`, { mode: "fail-detect" });
            let gate = makeDeferred<void>();
            let started = makeDeferred<void>();
            let detectCalls = 0;

            const seam = await openSeamApp(`race-${scenario.name}`, stub.sshPath, {
                connectionDeps: {
                    detectPlatform: async () => {
                        detectCalls += 1;
                        started.resolve();
                        await gate.promise;

                        throw new TailscaleCheckRequiredError({
                            authUrl: BENIGN_URL,
                            context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
                        });
                    },
                },
            });

            try {
                if (scenario.setup !== undefined) {
                    await scenario.setup(seam);
                } else {
                    const added = await seam.call("machines", {
                        method: "POST",
                        body: { id: "tsbox", name: "Tailscale Box", host: "127.0.0.1" },
                    });

                    assert.equal(added.status, 200);
                    seam.acceptStubHostKey("tsbox");
                }

                const testPromise = seam.call(`machines/${scenario.targetId}/test`, {
                    method: "POST",
                    body: {},
                });

                await started.promise;
                await scenario.mutateWhileInFlight(seam);
                gate.resolve();

                const res = await testPromise;

                assert.equal(
                    res.status,
                    scenario.expectedStatus,
                    `${scenario.name}: expected HTTP ${scenario.expectedStatus}, got ${res.status} (${res.text})`,
                );
                assert.equal(
                    res.text.includes(BENIGN_URL),
                    false,
                    `${scenario.name}: superseded authUrl must never be delivered`,
                );
                assert.equal(
                    res.text.includes(BENIGN_TOKEN),
                    false,
                    `${scenario.name}: superseded token must never be delivered`,
                );
                assert.equal(
                    typeof res.data === "object" &&
                        res.data !== null &&
                        "tailscaleCheck" in res.data,
                    false,
                    `${scenario.name}: response must not carry tailscaleCheck`,
                );

                // After owner token rotation, a fresh request with the new token still works and caches nothing.
                if (scenario.name === "owner-token-rotated") {
                    gate = makeDeferred<void>();
                    started = makeDeferred<void>();
                    gate.resolve();

                    const fresh = await seam.call("machines/tsbox/test", {
                        method: "POST",
                        body: {},
                        token: seam.app.config.ownerToken,
                    });

                    assert.equal(fresh.status, 200);
                    assert.equal(
                        (fresh.data as { tailscaleCheck?: { authUrl?: string } }).tailscaleCheck
                            ?.authUrl,
                        BENIGN_URL,
                    );
                    assert.equal(detectCalls, 2);
                }
            } finally {
                gate.resolve();
                await seam.close();
            }
        }
    },
);

test(
    "unit: POST /machines/:id/test re-checks authority, pinned trust, and request.signal after audit.record before delivering authUrl",
    { timeout: 30_000 },
    async () => {
        const scenarios = [
            "rotate-during-audit",
            "trust-changed-during-audit",
            "abort-during-audit",
        ] as const;

        for (const mode of scenarios) {
            const routes = new Map<string, WebHandler>();
            const web = {
                route(method: string, path: string, handle: WebHandler) {
                    routes.set(`${method} ${path}`, handle);
                },
                send() {},
                error(status: number, message: string) {
                    return Object.assign(new Error(message), { status });
                },
            } as unknown as ExtensionWeb;

            let ownerAuthGen = 1;
            let trustToken: string | undefined = "trust-pin-v1";
            let auditCalled = false;
            const auditStarted = makeDeferred<void>();
            const auditRelease = makeDeferred<void>();

            const machine = {
                id: "tsbox",
                name: "Tailscale Box",
                mode: "managed" as const,
                host: "127.0.0.1",
                enabled: true,
                addedAt: 1_700_000_000_000,
            };
            const stubConnections = {
                hasMachine: () => true,
                lastHostKeyError: () => undefined,
                missingAcceptedKeyHop: () => undefined,
                testConnection: async () => {
                    throw new TailscaleCheckRequiredError({
                        authUrl: BENIGN_URL,
                        context: TAILSCALE_CHECK_DEFAULT_CONTEXT,
                    });
                },
            };
            const stubRuntime = {
                sshVersion: async () => ({ state: "ok", version: "OpenSSH_9.6p1" }),
                ownerAuthGeneration: () => ownerAuthGen,
                onOwnerAuthChanged: () => () => {},
                rememberUser: () => {},
                syncSessions: () => {},
                registry: {
                    get: async (id: string) => (id === "tsbox" ? machine : undefined),
                },
                connections: () => stubConnections,
                machinesSnapshot: () => new Map([["tsbox", machine]]),
                testTrustToken: () => trustToken,
                audit: {
                    record: async () => {
                        auditCalled = true;
                        auditStarted.resolve();
                        await auditRelease.promise;
                    },
                },
                cleanText: (text: string) => text,
            } as unknown as RemoteMachinesRuntime;

            const dispose = registerMachineRoutes(web, stubRuntime);
            const testHandler = routes.get("POST machines/:id/test");

            assert.ok(testHandler !== undefined, "expected POST machines/:id/test route");

            const abortController = new AbortController();

            try {
                const pending = Promise.resolve(
                    testHandler({
                        method: "POST",
                        params: { id: "tsbox" },
                        query: new URLSearchParams(),
                        body: {},
                        user: { id: "owner-1", name: "Owner", role: "owner" },
                        signal: abortController.signal,
                        sessions: () => [],
                    } as unknown as Parameters<WebHandler>[0]),
                );

                await auditStarted.promise;
                assert.equal(auditCalled, true);

                if (mode === "rotate-during-audit") {
                    ownerAuthGen += 1;
                } else if (mode === "trust-changed-during-audit") {
                    trustToken = undefined;
                } else {
                    abortController.abort(new Error("client disconnected"));
                }

                auditRelease.resolve();

                await assert.rejects(
                    () => pending,
                    (error: unknown) => {
                        const serialized =
                            error instanceof Error
                                ? `${error.name}:${error.message}:${JSON.stringify(error)}`
                                : String(error);

                        assert.equal(serialized.includes(BENIGN_URL), false);
                        assert.equal(serialized.includes(BENIGN_TOKEN), false);

                        if (mode === "rotate-during-audit") {
                            assert.equal((error as { status?: number }).status, 401);
                        } else if (mode === "trust-changed-during-audit") {
                            assert.equal((error as { status?: number }).status, 409);
                        }

                        return true;
                    },
                );
            } finally {
                auditRelease.resolve();
                dispose();
            }
        }
    },
);
