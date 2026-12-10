// M6 slice 2: Bounded inert human-owner SSH terminal manager unit + real user-mode sshd tests.
// Uses only mocked openTerminal handles and a disposable 127.0.0.1 user-mode sshd fixture.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { HttpError } from "../src/server/errors.ts";
import { HiddenValues, MAX_HIDDEN } from "../src/server/hidden.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    RemoteError,
    type RemoteTerminalHandle,
    type RemoteTerminalOpenOptions,
} from "../src/server/extensions/remote-machines/connections.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesRuntime,
} from "../src/server/extensions/remote-machines/runtime.ts";
import { MAX_TAILSCALE_STREAM_CARRY } from "../src/server/extensions/remote-machines/tailscale-check.ts";
import {
    DEFAULT_TERMINAL_COLS,
    DEFAULT_TERMINAL_MAX_INPUT_BYTES,
    DEFAULT_TERMINAL_ROWS,
    RemoteTerminalManager,
    type RemoteTerminalRuntime,
    sanitizeTerminalOutput,
    TERMINAL_FIXED_ENV,
    type TerminalOpenRequest,
    type TerminalOpenResult,
    type TerminalSessionAuth,
} from "../src/server/extensions/remote-machines/terminal.ts";
import {
    cleanRemoteText,
    createRedactor,
    createRedactorSafe,
} from "../src/server/extensions/remote-machines/text.ts";
import { type SshdFixture, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-remote-terminal-")));
const currentUser = userInfo().username;
const hostArch = process.arch === "arm64" ? "arm64" : "x64";
const sshdResult = await startSshdOrSkip({ baseDir: tempRoot });
const sshdSkip = sshdResult.skip;
const sshd = sshdResult.fixture;

after(async () => {
    await sshd?.stop();

    try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        // Best-effort temp cleanup.
    }
});

interface FakeTerminalController {
    readonly handle: RemoteTerminalHandle;
    readonly writes: string[];
    readonly resizes: { readonly cols: number; readonly rows: number }[];
    closed: boolean;
    emit(text: string | Uint8Array): void;
    exit(code?: number): void;
}

function createFakeTerminal(onData: (bytes: Uint8Array) => void): FakeTerminalController {
    const writes: string[] = [];
    const resizes: { readonly cols: number; readonly rows: number }[] = [];
    let resolveExit!: (code: number) => void;
    let settled = false;
    const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
    });

    const controller: FakeTerminalController = {
        writes,
        resizes,
        closed: false,
        emit(text) {
            onData(typeof text === "string" ? Buffer.from(text, "utf8") : text);
        },
        exit(code = 0) {
            if (!settled) {
                settled = true;
                resolveExit(code);
            }
        },
        handle: {
            pid: 4242,
            exited,
            write(data) {
                writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
            },
            resize(cols, rows) {
                resizes.push({ cols, rows });
            },
            close() {
                controller.closed = true;
                controller.exit(0);
            },
        },
    };

    return controller;
}

function makeMockRuntime(
    openTerminal?: (
        id: string,
        options: RemoteTerminalOpenOptions,
    ) => Promise<RemoteTerminalHandle>,
    redact: (text: string) => string = (text) => text,
    redactSafe?: (text: string) => number,
): RemoteTerminalRuntime {
    const connections =
        openTerminal === undefined
            ? undefined
            : ({ openTerminal } as unknown as ReturnType<RemoteMachinesRuntime["connections"]>);

    return {
        connections: () => connections,
        redact,
        ...(redactSafe === undefined ? {} : { redactSafe }),
        cleanText: (text) => cleanRemoteText(text, redact),
    };
}

function makeHiddenRuntime(
    openTerminal: (id: string, options: RemoteTerminalOpenOptions) => Promise<RemoteTerminalHandle>,
    hidden: HiddenValues,
): RemoteTerminalRuntime {
    const host = {
        redactHidden: (text: string, id: Parameters<HiddenValues["replace"]>[1]) =>
            hidden.replace(text, id),
        redactHiddenSafe: (text: string, id: Parameters<HiddenValues["safe"]>[1]) =>
            hidden.safe(text, id),
    };

    return makeMockRuntime(openTerminal, createRedactor(host), createRedactorSafe(host));
}

async function drainReadable(
    manager: RemoteTerminalManager,
    auth: TerminalSessionAuth,
    startSeq: number,
): Promise<{
    readonly output: string;
    readonly nextSeq: number;
    readonly closed: boolean;
}> {
    let seq = startSeq;
    let output = "";
    let closed = false;

    for (let i = 0; i < 64; i += 1) {
        const res = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

        output += res.output;
        closed = res.closed;

        if (res.nextSeq === seq) {
            break;
        }

        seq = res.nextSeq;
    }

    return { output, nextSeq: seq, closed };
}

function openReq(overrides: Partial<TerminalOpenRequest> = {}): TerminalOpenRequest {
    return {
        machineId: "box",
        ownerId: "owner-1",
        pinKey: "pin-1",
        cwd: "/tmp",
        platform: "linux",
        cols: DEFAULT_TERMINAL_COLS,
        rows: DEFAULT_TERMINAL_ROWS,
        assertAuthorized: () => {},
        ...overrides,
    };
}

function authOf(
    opened: Extract<TerminalOpenResult, { readonly ok: true }>,
    overrides: Partial<TerminalSessionAuth> = {},
): TerminalSessionAuth {
    return {
        machineId: opened.machineId,
        ownerId: "owner-1",
        pinKey: "pin-1",
        sessionId: opened.sessionId,
        capability: opened.capability,
        assertAuthorized: () => {},
        ...overrides,
    };
}

function httpStatus(status: number): (error: unknown) => boolean {
    return (error: unknown) => error instanceof HttpError && error.status === status;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function seedSshMachine(dataDir: string, id: string, fixture: SshdFixture): Promise<void> {
    const remoteDir = join(dataDir, "x.pocket-remote");
    const registry = new MachineRegistry(remoteDir);

    await registry.add({
        id,
        name: `Machine ${id}`,
        host: "127.0.0.1",
        port: fixture.port,
        user: currentUser,
        identityFile: fixture.userKeyFile,
    });
    await registry.setPlatform(id, { platform: "linux", arch: hostArch, home: fixture.home });

    const pub = readFileSync(`${fixture.hostKeyFile}.pub`, "utf8").trim();

    writeFileSync(join(remoteDir, "known_hosts"), `${hostKeyAlias(id)} ${pub}\n`, { mode: 0o600 });
}

describe("remote terminal sanitizer and manager unit tests", () => {
    test("sanitizeTerminalOutput strips escapes, controls, bidi, Tailscale URLs, and redacts hidden values", () => {
        const redact = (value: string): string => value.replaceAll("TOP_SECRET_99", "[redacted]");
        const raw = [
            "\x1b[31mred\x1b[0m",
            "\x1b]0;Evil Title\x07",
            "\x1b]52;c;SGVsbG8=\x1b\\",
            "\x1bP1$r0m\x1b\\",
            "\x9b1;32mC1\x9b0m",
            "\x1b(B\x1b7plain\x1b8",
            " \tcol2\r\nline2\rline3",
            " \u202ebidi\u2066\u2028\u2029\x00\x07\x08\x7f ",
            "TOP_\x1b[31mSECRET_99 ",
            "https://login.tailscale.com/a/abc\x1b[0mdef1234",
        ].join("");
        const out = sanitizeTerminalOutput(raw, redact);

        assert.equal(
            out,
            "redC1plain \tcol2\nline2\nline3 bidi [redacted] [tailscale-check-url-redacted]",
        );
        assert.ok(!out.includes("\x1b"));
        assert.ok(!out.includes("TOP_SECRET_99"));
        assert.ok(!out.includes("login.tailscale.com"));
    });

    test("streaming chunks carry split escape sequences cleanly across boundaries", async () => {
        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
        );
        const opened = await manager.open(openReq());

        assert.equal(opened.ok, true);
        ctrl.emit("hi \x1b[");
        ctrl.emit("31mworld\x1b[0m \x1b]0;title\x1b");
        ctrl.emit("\\done\x1b(");
        ctrl.emit("B!\r\n");

        const read = await manager.read({ ...authOf(opened), afterSeq: opened.nextSeq, waitMs: 0 });

        assert.equal(read.output, "hi world done!\n");
        assert.ok(!read.output.includes("31m"));
        assert.ok(!read.output.includes("title"));
        manager.terminateAll();
    });

    test("createRedactorSafe returns undefined when absent and delegates to conversation 0 when present", () => {
        assert.equal(createRedactorSafe(undefined), undefined);
        assert.equal(createRedactorSafe({}), undefined);

        const hidden = new HiddenValues();

        hidden.add({ value: "ALPHA_SECRET_99", label: "alpha" });

        let seenId: unknown;
        const safe = createRedactorSafe({
            redactHiddenSafe: (text, id) => {
                seenId = id;

                return hidden.safe(text, id);
            },
        });

        assert.equal(typeof safe, "function");
        assert.equal(safe!("ok ALPHA_SEC"), 3);
        assert.equal(seenId, 0);
    });

    test("streaming hidden-value redaction handles short and near-MAX_HIDDEN markers split byte-by-byte without stalling prompts", async () => {
        const hidden = new HiddenValues();
        const shortSecret = "TOK_SHORT_9981";
        const longSecret = `LONG_START_${"k9x2".repeat(1000)}_LONG_END`;

        assert.ok(longSecret.length > 512 && longSecret.length < MAX_HIDDEN);
        hidden.add({ value: shortSecret, label: "short-tok" });
        hidden.add({ value: longSecret, label: "long-tok" });

        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeHiddenRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }, hidden),
        );

        try {
            const opened = await manager.open(openReq());

            assert.equal(opened.ok, true);

            const auth = authOf(opened);
            let seq = opened.nextSeq;

            // Normal interactive prompt appears immediately without waiting for newline or EOF.
            ctrl.emit("user@box:~$ ");
            const promptRead = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

            assert.equal(promptRead.output, "user@box:~$ ");
            seq = promptRead.nextSeq;

            // Short secret emitted 1 byte at a time never leaks partial fragments before completion.
            const shortBytes = Buffer.from(`before ${shortSecret} after\n`, "utf8");
            let shortOut = "";

            for (let i = 0; i < shortBytes.length; i += 1) {
                ctrl.emit(shortBytes.subarray(i, i + 1));

                const step = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

                shortOut += step.output;
                seq = step.nextSeq;
                assert.ok(!shortOut.includes("TOK_SHORT"));
                assert.ok(!shortOut.includes(shortSecret));
            }

            assert.equal(shortOut, "before [short-tok] after\n");

            // Long secret (> 4000 chars, near MAX_HIDDEN) split across small arbitrary chunks.
            const longBytes = Buffer.from(`L:${longSecret}:R\n`, "utf8");
            let longOut = "";

            for (let i = 0; i < longBytes.length; i += 37) {
                ctrl.emit(longBytes.subarray(i, Math.min(i + 37, longBytes.length)));

                const step = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

                longOut += step.output;
                seq = step.nextSeq;
                assert.ok(!longOut.includes("LONG_START_"));
                assert.ok(!longOut.includes("k9x2k9x2"));
                assert.ok(!longOut.includes("_LONG_END"));
            }

            assert.equal(longOut, "L:[long-tok]:R\n");
        } finally {
            manager.terminateAll();
        }
    });

    test("streaming hidden-value redaction handles ANSI escapes, stripped controls, UTF-8 splits, and raw-control secrets", async () => {
        const hidden = new HiddenValues();
        const plainSecret = "TOP_SECRET_99";
        const utf8Secret = "sëcr€t_🔑_val";
        const rawCrLfSecret = "RAW_CR\r\nSECRET_1";
        const lfSecret = "PTY_LF\nSECRET_2";
        const rawEscSecret = "ESC_\x1b[31m_SECRET_3";

        hidden.add({ value: plainSecret, label: "plain" });
        hidden.add({ value: utf8Secret, label: "utf8" });
        hidden.add({ value: rawCrLfSecret, label: "raw-crlf" });
        hidden.add({ value: lfSecret, label: "pty-lf" });
        hidden.add({ value: rawEscSecret, label: "raw-esc" });

        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeHiddenRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }, hidden),
        );

        try {
            const opened = await manager.open(openReq());

            assert.equal(opened.ok, true);

            const auth = authOf(opened);
            let seq = opened.nextSeq;

            // Plain secret split by split ANSI escapes + NUL control across chunks.
            ctrl.emit("a TOP_\x1b[");
            ctrl.emit("31mSEC\x1b]0;title\x1b");
            ctrl.emit("\\RET_\x0099 b\n");

            const r1 = await drainReadable(manager, auth, seq);

            seq = r1.nextSeq;
            assert.equal(r1.output, "a [plain] b\n");
            assert.ok(!r1.output.includes("TOP_"));
            assert.ok(!r1.output.includes("SECRET_99"));

            // Multi-byte UTF-8 secret split 1 byte at a time.
            const utf8Bytes = Buffer.from(`u:${utf8Secret}:v\n`, "utf8");
            let utf8Out = "";

            for (let i = 0; i < utf8Bytes.length; i += 1) {
                ctrl.emit(utf8Bytes.subarray(i, i + 1));

                const step = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

                utf8Out += step.output;
                seq = step.nextSeq;
                assert.ok(!utf8Out.includes("sëcr"));
                assert.ok(!utf8Out.includes("🔑"));
            }

            assert.equal(utf8Out, "u:[utf8]:v\n");

            // Secret containing raw CRLF split between \r and \n.
            ctrl.emit("c RAW_CR\r");
            ctrl.emit("\nSECRET_1 d\n");

            const r3 = await drainReadable(manager, auth, seq);

            seq = r3.nextSeq;
            assert.equal(r3.output, "c [raw-crlf] d\n");

            // Secret containing \n emitted over PTY as split \r + \n.
            ctrl.emit("e PTY_LF\r");
            ctrl.emit("\nSECRET_2 f\n");

            const r4 = await drainReadable(manager, auth, seq);

            seq = r4.nextSeq;
            assert.equal(r4.output, "e [pty-lf] f\n");

            // Secret containing an ANSI escape itself, split mid-escape.
            ctrl.emit("g ESC_\x1b[");
            ctrl.emit("31m_SECRET_3 h\n");

            const r5 = await drainReadable(manager, auth, seq);

            seq = r5.nextSeq;
            assert.equal(r5.output, "g [raw-esc] h\n");
        } finally {
            manager.terminateAll();
        }
    });

    test("streaming redaction spans pre-open onData to steady state, flushes EOF tails, and wipes on destroy", async () => {
        const hidden = new HiddenValues();
        const preOpenSecret = "PREOPEN_SPLIT_SECRET_55";
        const eofOverlapSecret = "ZZZZ";

        hidden.add({ value: preOpenSecret, label: "preopen" });
        hidden.add({ value: eofOverlapSecret, label: "eof-z" });

        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeHiddenRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);
                // Emit first half of secret and Tailscale check URL BEFORE openTerminal resolves.
                ctrl.emit("banner PREOPEN_SPLIT_");

                return ctrl.handle;
            }, hidden),
        );

        try {
            const opened = await manager.open(openReq());

            assert.equal(opened.ok, true);
            assert.equal(opened.output, "banner ");
            assert.ok(!opened.output.includes("PREOPEN"));

            const auth = authOf(opened);
            let seq = opened.nextSeq;

            // Complete the pre-open secret in steady state.
            ctrl.emit("SECRET_55 ok ");

            const r1 = await drainReadable(manager, auth, seq);

            seq = r1.nextSeq;
            assert.equal(r1.output, "[preopen] ok ");

            // Non-matching prefix sitting in buffered tail flushes cleanly at EOF.
            ctrl.emit("PREOPEN_");

            const beforeEof = await drainReadable(manager, auth, seq);

            seq = beforeEof.nextSeq;
            assert.equal(beforeEof.output, "");

            ctrl.exit(0);
            await delay(10);

            const atEof = await drainReadable(manager, auth, seq);

            assert.equal(atEof.closed, true);
            assert.equal(atEof.output, "PREOPEN_");
        } finally {
            manager.terminateAll();
        }

        // Verify a complete self-overlapping secret still held in buffered tail is redacted at EOF.
        let ctrlEof!: FakeTerminalController;
        const managerEof = new RemoteTerminalManager(
            makeHiddenRuntime(async (_id, options) => {
                ctrlEof = createFakeTerminal(options.onData);

                return ctrlEof.handle;
            }, hidden),
        );

        try {
            const openedEof = await managerEof.open(openReq());

            assert.equal(openedEof.ok, true);

            const authEof = authOf(openedEof);
            let seqEof = openedEof.nextSeq;

            ctrlEof.emit("tail: ZZZ");
            ctrlEof.emit("Z");

            const heldBeforeEof = await drainReadable(managerEof, authEof, seqEof);

            seqEof = heldBeforeEof.nextSeq;
            assert.equal(heldBeforeEof.output, "tail: ");

            ctrlEof.exit(0);
            await delay(10);

            const flushedAtEof = await drainReadable(managerEof, authEof, seqEof);

            assert.equal(flushedAtEof.closed, true);
            assert.equal(flushedAtEof.output, "[eof-z]");
            assert.ok(!flushedAtEof.output.includes("ZZZZ"));
        } finally {
            managerEof.terminateAll();
        }

        // Verify self-overlapping adversarial repetition remains bounded and pin-mismatch wipes pending tail.
        const hidden2 = new HiddenValues();

        hidden2.add({ value: "ABAB", label: "abab" });
        hidden2.add({ value: "WIPED_SECRET_VALUE", label: "wiped" });

        let ctrl2!: FakeTerminalController;
        const manager2 = new RemoteTerminalManager(
            makeHiddenRuntime(async (_id, options) => {
                ctrl2 = createFakeTerminal(options.onData);

                return ctrl2.handle;
            }, hidden2),
        );

        try {
            const opened2 = await manager2.open(openReq({ pinKey: "pin-a" }));

            assert.equal(opened2.ok, true);

            const auth2 = authOf(opened2, { pinKey: "pin-a" });
            let seq2 = opened2.nextSeq;

            ctrl2.emit(`${"AB".repeat(MAX_HIDDEN)}!`);

            const runRead = await drainReadable(manager2, auth2, seq2);

            seq2 = runRead.nextSeq;
            assert.ok(runRead.output.includes("[abab]"));
            assert.ok(runRead.output.endsWith("!"));
            assert.ok(!runRead.output.includes("ABAB"));

            // Buffer a pending secret prefix, then trigger pin mismatch -> must wipe without leaking.
            ctrl2.emit("WIPED_SECRET_");

            const beforeKill = await manager2.read({ ...auth2, afterSeq: seq2, waitMs: 0 });

            assert.equal(beforeKill.output, "");
            await assert.rejects(
                () =>
                    manager2.read({
                        ...auth2,
                        pinKey: "pin-b",
                        afterSeq: seq2,
                        waitMs: 0,
                    }),
                httpStatus(409),
            );
            assert.equal(ctrl2.closed, true);
        } finally {
            manager2.terminateAll();
        }
    });

    test("streaming hidden-value redaction prevents reconstruction across PTY-echo chunk splits, mid-secret read polls, and ANSI-split markers", async () => {
        const hidden = new HiddenValues();
        const marker = "SYNTH_MARKER_TOKEN_8842";
        const shortMarker = "SYNTH_MARKER";

        hidden.add({ value: marker, label: "redacted" });
        hidden.add({ value: shortMarker, label: "short" });

        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeHiddenRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }, hidden),
        );

        try {
            const opened = await manager.open(openReq());

            assert.equal(opened.ok, true);

            const auth = authOf(opened);
            let seq = opened.nextSeq;
            let echoText = "";

            // PTY echo split mid-marker with a read() poll right at the split boundary.
            ctrl.emit("hello ^[[31mworld^[[0m SYNTH_MARK");

            const midPoll = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

            echoText += midPoll.output;
            seq = midPoll.nextSeq;
            assert.equal(midPoll.output, "hello ^[[31mworld^[[0m ");
            assert.ok(!echoText.includes("SYNTH_MARK"));

            ctrl.emit("ER_TOKEN_8842\r\n");
            ctrl.emit(`ECHO:hello \x1b[31mworld\x1b[0m ${marker}\r\n`);

            const afterEcho = await drainReadable(manager, auth, seq);

            echoText += afterEcho.output;
            seq = afterEcho.nextSeq;
            assert.equal(
                echoText,
                "hello ^[[31mworld^[[0m [redacted]\nECHO:hello world [redacted]\n",
            );
            assert.ok(!echoText.includes("\x1b"));
            assert.ok(!echoText.includes(marker));

            // Marker split by an ANSI escape itself split across chunks, with read() after each chunk.
            let ansiOut = "";

            for (const part of ["ECHO:SYNTH_\x1b[", "31mMARKER_", "TOKEN_8842\r\n"]) {
                ctrl.emit(part);

                const step = await drainReadable(manager, auth, seq);

                ansiOut += step.output;
                seq = step.nextSeq;
                assert.ok(!ansiOut.includes("SYNTH_"));
                assert.ok(!ansiOut.includes(marker));
                assert.ok(!ansiOut.includes(shortMarker));
            }

            assert.equal(ansiOut, "ECHO:[redacted]\n");

            // Prefix-overlapping shorter marker held at tail redacts cleanly on EOF flush.
            ctrl.emit("eof=");
            ctrl.emit("SYNTH_");
            ctrl.emit("MARKER");

            const beforeEof = await drainReadable(manager, auth, seq);

            seq = beforeEof.nextSeq;
            assert.equal(beforeEof.output, "eof=");

            ctrl.exit(0);
            await delay(10);

            const atEof = await drainReadable(manager, auth, seq);

            assert.equal(atEof.closed, true);
            assert.equal(atEof.output, "[short]");
            assert.ok(!atEof.output.includes(shortMarker));
        } finally {
            manager.terminateAll();
        }
    });

    test("streaming Tailscale check URL scrubbing spans pre-open, arbitrary splits, long tails fail-closed, and EOF flush", async () => {
        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);
                // Split URL scheme/host across pre-open -> steady state.
                ctrl.emit("Check: https://login.");

                return ctrl.handle;
            }),
        );

        try {
            const opened = await manager.open(openReq());

            assert.equal(opened.ok, true);
            assert.equal(opened.output, "Check: ");
            assert.ok(!opened.output.includes("https://"));
            assert.ok(!opened.output.includes("login."));

            const auth = authOf(opened);
            let seq = opened.nextSeq;

            // Complete pre-open URL with ANSI escapes and a huge token tail (> 5000 chars) split across chunks.
            ctrl.emit("\x1b[31mtailscale.com/a/");

            for (let i = 0; i < 60; i += 1) {
                ctrl.emit(`tokseg${String(i).padStart(2, "0")}_${"z".repeat(80)}`);
            }

            ctrl.emit(" done\n");

            const r1 = await drainReadable(manager, auth, seq);

            seq = r1.nextSeq;
            assert.equal(r1.output, "[tailscale-check-url-redacted] done\n");
            assert.ok(!r1.output.includes("tokseg"));
            assert.ok(!r1.output.includes("tailscale.com"));

            // 1-byte split HTTPS URL + bare login.tailscale.com URL + unrelated Tailscale URL preserved.
            const mixed =
                "Visit https://login.tailscale.com/a/abc123def456 or (login.tailscale.com:443/a/bare_tok) docs https://tailscale.com/kb/1234 ok\n";
            let mixedOut = "";

            for (let i = 0; i < mixed.length; i += 1) {
                ctrl.emit(mixed.slice(i, i + 1));

                const step = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

                mixedOut += step.output;
                seq = step.nextSeq;
                assert.ok(!mixedOut.includes("abc123def456"));
                assert.ok(!mixedOut.includes("bare_tok"));
            }

            assert.equal(
                mixedOut,
                "Visit [tailscale-check-url-redacted] or ([tailscale-check-url-redacted] docs https://tailscale.com/kb/1234 ok\n",
            );

            // Overlong unconfirmed tailscale.com URL exceeding MAX_TAILSCALE_STREAM_CARRY fails closed.
            const hugePort = "9".repeat(MAX_TAILSCALE_STREAM_CARRY + 200);

            ctrl.emit(`over https://login.tailscale.com:${hugePort}/a/secret_after_overflow end\n`);

            const r3 = await drainReadable(manager, auth, seq);

            seq = r3.nextSeq;
            assert.equal(r3.output, "over [tailscale-check-url-redacted] end\n");
            assert.ok(!r3.output.includes("secret_after_overflow"));

            // Overlong non-tailscale URL that later contains tailscale.com/a/ still scrubs fail-closed.
            const hugePrefix = "a".repeat(MAX_TAILSCALE_STREAM_CARRY + 200);

            ctrl.emit(`https://example.com/${hugePrefix}`);
            ctrl.emit(".tailscale.com/a/hidden_check_token after\n");

            const r4 = await drainReadable(manager, auth, seq);

            seq = r4.nextSeq;
            assert.ok(r4.output.includes("[tailscale-check-url-redacted] after\n"));
            assert.ok(!r4.output.includes("hidden_check_token"));

            // Interactive prompt still emits immediately after URL scrubbing.
            ctrl.emit("user@box:~$ ");

            const promptRead = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

            assert.equal(promptRead.output, "user@box:~$ ");
            seq = promptRead.nextSeq;

            // Non-matching URL prefix sitting in tail flushes cleanly at EOF.
            ctrl.emit("see https://login.tail");

            const beforeEof = await manager.read({ ...auth, afterSeq: seq, waitMs: 0 });

            assert.equal(beforeEof.output, "see ");
            seq = beforeEof.nextSeq;

            ctrl.exit(0);
            await delay(10);

            const atEof = await drainReadable(manager, auth, seq);

            assert.equal(atEof.closed, true);
            assert.equal(atEof.output, "https://login.tail");
        } finally {
            manager.terminateAll();
        }
    });

    test("non-POSIX platforms and daemon not_supported return unavailable; host-key errors rethrow", async () => {
        let openCalls = 0;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async () => {
                openCalls += 1;

                throw new RemoteError({
                    code: openCalls === 1 ? "not_supported" : "ENOTSUP",
                    message: "PTY \x1b[31mnot supported\x1b[0m",
                });
            }),
        );

        for (const platform of ["win32", "windows", "freebsd"]) {
            const res = await manager.open(openReq({ machineId: "win", cwd: "C:/work", platform }));

            assert.equal(res.ok, false);
            assert.equal(res.kind, "unavailable");
        }

        assert.equal(openCalls, 0);

        for (const expectedCalls of [1, 2]) {
            const unsupported = await manager.open(openReq());

            assert.equal(unsupported.ok, false);
            assert.equal(unsupported.kind, "unavailable");
            assert.equal(unsupported.reason, "PTY not supported");
            assert.equal(openCalls, expectedCalls);
            assert.equal(manager.activeCount(), 0);
        }

        const changedManager = new RemoteTerminalManager(
            makeMockRuntime(async () => {
                throw new HostKeyChangedError("host key changed");
            }),
        );

        await assert.rejects(() => changedManager.open(openReq()), HostKeyChangedError);

        const unknownManager = new RemoteTerminalManager(
            makeMockRuntime(async () => {
                throw new HostKeyUnknownError("host key unknown");
            }),
        );

        await assert.rejects(() => unknownManager.open(openReq()), HostKeyUnknownError);
    });

    test("production default passes argv: undefined and env: { TERM: 'dumb' }; post-open auth failure closes PTY", async () => {
        let captured: RemoteTerminalOpenOptions | undefined;
        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                captured = options;
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
        );
        const opened = await manager.open(openReq({ cwd: "/home/dev", cols: 90, rows: 30 }));

        assert.equal(opened.ok, true);
        assert.equal(captured?.argv, undefined);
        assert.deepEqual(captured?.env, TERMINAL_FIXED_ENV);
        assert.equal(captured?.cwd, "/home/dev");
        assert.equal(captured?.cols, 90);
        assert.equal(captured?.rows, 30);

        manager.close(authOf(opened));

        let authChecks = 0;

        await assert.rejects(
            () =>
                manager.open(
                    openReq({
                        assertAuthorized: () => {
                            authChecks += 1;

                            if (authChecks >= 2) {
                                throw new HttpError(403, "Owner auth revoked");
                            }
                        },
                    }),
                ),
            httpStatus(403),
        );

        assert.equal(ctrl.closed, true);
        assert.equal(manager.activeCount(), 0);
        assert.equal(manager.hasActiveMachine("box"), false);
    });

    test("capability binding enforces 404 on mismatch and kills session with 409 on pinKey change", async () => {
        let ctrl!: FakeTerminalController;
        const activeEvents: string[] = [];
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
            {
                onActiveChanged: (machineId) => {
                    activeEvents.push(`${machineId}:${manager.hasActiveMachine(machineId)}`);
                },
            },
        );
        const opened = await manager.open(openReq({ pinKey: "pin-v1" }));

        assert.equal(opened.ok, true);
        assert.deepEqual(activeEvents, ["box:true"]);

        const baseAuth = authOf(opened, { pinKey: "pin-v1" });

        for (const badAuth of [
            { ...baseAuth, capability: "0".repeat(64) },
            { ...baseAuth, capability: "short" },
            { ...baseAuth, ownerId: "owner-2" },
            { ...baseAuth, machineId: "other-box" },
            { ...baseAuth, sessionId: "deadbeef" },
        ]) {
            await assert.rejects(
                () => manager.read({ ...badAuth, afterSeq: 0, waitMs: 0 }),
                httpStatus(404),
            );
        }

        assert.equal(ctrl.closed, false);
        assert.equal(manager.activeCount(), 1);

        await assert.rejects(
            () => manager.read({ ...baseAuth, pinKey: "pin-v2", afterSeq: 0, waitMs: 0 }),
            httpStatus(409),
        );

        assert.equal(ctrl.closed, true);
        assert.equal(manager.activeCount(), 0);
        assert.equal(manager.hasActiveMachine("box"), false);
        assert.deepEqual(activeEvents, ["box:true", "box:false"]);

        await assert.rejects(
            () => manager.read({ ...baseAuth, afterSeq: 0, waitMs: 0 }),
            httpStatus(404),
        );
    });

    test("enforces input/dimension caps, rolling output truncation, chunk pagination, and concurrency caps", async () => {
        const ctrls = new Map<string, FakeTerminalController>();
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (id, options) => {
                const ctrl = createFakeTerminal(options.onData);

                ctrls.set(id, ctrl);

                return ctrl.handle;
            }),
            { maxOutputBytes: 32, maxChunkBytes: 12, maxPerMachine: 1, maxTotal: 2 },
        );

        await assert.rejects(() => manager.open(openReq({ cols: 19 })), httpStatus(400));
        await assert.rejects(() => manager.open(openReq({ rows: 61 })), httpStatus(400));

        const open1 = await manager.open(openReq({ machineId: "m1" }));

        assert.equal(open1.ok, true);

        const auth1 = authOf(open1);

        await assert.rejects(() => manager.open(openReq({ machineId: "m1" })), httpStatus(429));

        const open2 = await manager.open(openReq({ machineId: "m2" }));

        assert.equal(open2.ok, true);
        await assert.rejects(() => manager.open(openReq({ machineId: "m3" })), httpStatus(429));

        const maxInput = "a".repeat(DEFAULT_TERMINAL_MAX_INPUT_BYTES);

        assert.equal(
            manager.writeInput({ ...auth1, data: maxInput }).acceptedBytes,
            DEFAULT_TERMINAL_MAX_INPUT_BYTES,
        );
        assert.throws(
            () => manager.writeInput({ ...auth1, data: `${maxInput}x` }),
            httpStatus(413),
        );
        assert.throws(() => manager.writeInput({ ...auth1, data: "" }), httpStatus(400));
        assert.throws(() => manager.resize({ ...auth1, cols: 201, rows: 24 }), httpStatus(400));

        const ctrl1 = ctrls.get("m1")!;

        ctrl1.emit("0123456789abcdefghijklmnopqrstuvwxyz€€€€");

        const chunk1 = await manager.read({ ...auth1, afterSeq: 0, waitMs: 0 });
        const chunk2 = await manager.read({ ...auth1, afterSeq: chunk1.nextSeq, waitMs: 0 });
        const chunk3 = await manager.read({ ...auth1, afterSeq: chunk2.nextSeq, waitMs: 0 });
        const combined = `${chunk1.output}${chunk2.output}${chunk3.output}`;

        assert.equal(chunk1.truncated, true);
        assert.ok(Buffer.byteLength(chunk1.output, "utf8") <= 12);
        assert.equal(chunk2.truncated, false);
        assert.equal(chunk3.truncated, false);
        assert.ok(combined.endsWith("€€€€"));
        assert.ok(!combined.includes("\ufffd"));

        ctrl1.emit("BYE");
        ctrl1.exit(7);
        await delay(10);

        assert.equal(manager.hasActiveMachine("m1"), false);
        assert.equal(manager.activeCount(), 1);
        assert.throws(() => manager.writeInput({ ...auth1, data: "x" }), httpStatus(409));

        const finalRead = await manager.read({ ...auth1, afterSeq: chunk3.nextSeq, waitMs: 0 });

        assert.equal(finalRead.closed, true);
        assert.equal(finalRead.exitCode, 7);
        assert.equal(finalRead.output, "BYE");
        manager.terminateAll();
    });

    test("idle timeout fires despite read() polling, while writeInput() and resize() reset it", async () => {
        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
            { idleTimeoutMs: 80, maxLifetimeMs: 10_000 },
        );
        const opened = await manager.open(openReq());

        assert.equal(opened.ok, true);

        const auth = authOf(opened);

        await delay(45);
        manager.writeInput({ ...auth, data: "a" });
        await delay(45);
        manager.resize({ ...auth, cols: 100, rows: 30 });
        await delay(45);
        assert.equal(manager.activeCount(), 1);
        assert.equal(ctrl.closed, false);

        for (let i = 0; i < 4; i += 1) {
            await delay(25);

            if (manager.activeCount() === 0) {
                break;
            }

            try {
                await manager.read({ ...auth, afterSeq: 0, waitMs: 0 });
            } catch {
                break;
            }
        }

        assert.equal(ctrl.closed, true);
        assert.equal(manager.activeCount(), 0);
        await assert.rejects(
            () => manager.read({ ...auth, afterSeq: 0, waitMs: 0 }),
            httpStatus(404),
        );
    });

    test("terminateMachine, terminateActive, and terminateAll isolate and clean up sessions", async () => {
        const ctrls = new Map<string, FakeTerminalController>();
        const activeEvents: string[] = [];
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (id, options) => {
                const ctrl = createFakeTerminal(options.onData);

                ctrls.set(id, ctrl);

                return ctrl.handle;
            }),
            {
                maxTotal: 4,
                onActiveChanged: (machineId) => {
                    activeEvents.push(`${machineId}:${manager.hasActiveMachine(machineId)}`);
                },
            },
        );
        const openA = await manager.open(openReq({ machineId: "mA" }));
        const openB = await manager.open(openReq({ machineId: "mB" }));

        assert.equal(openA.ok, true);
        assert.equal(openB.ok, true);

        manager.terminateMachine("mA");
        assert.equal(ctrls.get("mA")?.closed, true);
        assert.equal(ctrls.get("mB")?.closed, false);
        assert.equal(manager.hasActiveMachine("mA"), false);
        assert.equal(manager.hasActiveMachine("mB"), true);

        manager.terminateActive();
        assert.equal(ctrls.get("mB")?.closed, true);
        assert.equal(manager.activeCount(), 0);

        const reopened = await manager.open(openReq({ machineId: "mA" }));

        assert.equal(reopened.ok, true);
        assert.equal(manager.activeCount(), 1);

        manager.terminateAll();
        assert.equal(manager.activeCount(), 0);
        assert.ok(activeEvents.includes("mA:true"));
        assert.ok(activeEvents.includes("mA:false"));

        await assert.rejects(
            () => manager.open(openReq({ machineId: "mA" })),
            (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
    });
});

describe("real user-level loopback sshd + pi-env terminal integration", () => {
    const echoFixtureArgv = [
        "/bin/sh",
        "-c",
        "printf READY\\n; while IFS= read -r line; do printf 'ECHO:%s\\n' \"$line\"; done",
    ];

    test("opens real PTY over pinned sshd, reads/writes inert redacted output, resizes, and closes cleanly", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const dataDir = join(tempRoot, "sshd-echo");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const secretValue = "SUPER_SECRET_TOKEN_7741";
        const hidden = new HiddenValues();

        hidden.add({ value: secretValue, label: "redacted" });

        const runtime = createRemoteMachinesRuntime({
            dataDir,
            redactHidden: (text, id) => hidden.replace(text, id),
            redactHiddenSafe: (text, id) => hidden.safe(text, id),
        });
        const activeTransitions: string[] = [];
        const manager = new RemoteTerminalManager(runtime, {
            fixedArgv: echoFixtureArgv,
            onActiveChanged: (machineId) => {
                activeTransitions.push(`${machineId}:${manager.hasActiveMachine(machineId)}`);
            },
        });

        try {
            const opened = await manager.open(openReq({ cwd: sshd.home, pinKey: "pin-real-1" }));

            assert.equal(opened.ok, true);
            assert.equal(manager.activeCount(), 1);
            assert.equal(manager.hasActiveMachine("box"), true);

            const auth = authOf(opened, { pinKey: "pin-real-1" });
            let seq = opened.nextSeq;
            let text = opened.output;
            const readyDeadline = Date.now() + 10_000;

            while (!text.includes("READY") && Date.now() < readyDeadline) {
                const chunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 500 });

                text += chunk.output;
                seq = chunk.nextSeq;
            }

            assert.ok(text.includes("READY"), `expected READY in ${JSON.stringify(text)}`);

            const payload = `hello \x1b[31mworld\x1b[0m ${secretValue}\n`;

            assert.equal(
                manager.writeInput({ ...auth, data: payload }).acceptedBytes,
                Buffer.byteLength(payload, "utf8"),
            );

            let echoText = "";
            const echoDeadline = Date.now() + 10_000;

            while (!echoText.includes("ECHO:hello world [redacted]") && Date.now() < echoDeadline) {
                const chunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 500 });

                echoText += chunk.output;
                seq = chunk.nextSeq;
            }

            assert.ok(
                echoText.includes("ECHO:hello world [redacted]"),
                `expected inert redacted echo in ${JSON.stringify(echoText)}`,
            );
            assert.ok(!echoText.includes("\x1b"));
            assert.ok(!echoText.includes(secretValue));

            assert.deepEqual(manager.resize({ ...auth, cols: 100, rows: 30 }), {
                ok: true,
                machineId: "box",
                sessionId: opened.sessionId,
                cols: 100,
                rows: 30,
            });
            assert.equal(manager.close(auth).closed, true);
            assert.equal(manager.activeCount(), 0);
            assert.equal(manager.hasActiveMachine("box"), false);
            assert.deepEqual(activeTransitions, ["box:true", "box:false"]);

            await assert.rejects(
                () => manager.read({ ...auth, afterSeq: seq, waitMs: 0 }),
                httpStatus(404),
            );
        } finally {
            manager.terminateAll();
            runtime.close();
        }
    });

    test("real PTY over pinned sshd redacts marker split across write/echo chunks, read polls, and ANSI escapes", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const dataDir = join(tempRoot, "sshd-split-redact");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const marker = "SYNTH_SPLIT_PTY_TOKEN_9913";
        const hidden = new HiddenValues();

        hidden.add({ value: marker, label: "redacted" });

        const runtime = createRemoteMachinesRuntime({
            dataDir,
            redactHidden: (text, id) => hidden.replace(text, id),
            redactHiddenSafe: (text, id) => hidden.safe(text, id),
        });
        const manager = new RemoteTerminalManager(runtime, { fixedArgv: echoFixtureArgv });

        try {
            const opened = await manager.open(
                openReq({ cwd: sshd.home, pinKey: "pin-real-split" }),
            );

            assert.equal(opened.ok, true);

            const auth = authOf(opened, { pinKey: "pin-real-split" });
            let seq = opened.nextSeq;
            let readyText = opened.output;
            const readyDeadline = Date.now() + 10_000;

            while (!readyText.includes("READY") && Date.now() < readyDeadline) {
                const chunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 500 });

                readyText += chunk.output;
                seq = chunk.nextSeq;
            }

            assert.ok(
                readyText.includes("READY"),
                `expected READY in ${JSON.stringify(readyText)}`,
            );

            // Deliberately split input mid-marker and poll read() between halves so kernel PTY echo
            // arrives in separate chunks across a client read boundary.
            manager.writeInput({
                ...auth,
                data: "hello \x1b[31mworld\x1b[0m before_split SYNTH_SPLIT_PTY_",
            });

            let echoText = "";
            const midDeadline = Date.now() + 5_000;

            while (!echoText.includes("before_split ") && Date.now() < midDeadline) {
                const midChunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 300 });

                echoText += midChunk.output;
                seq = midChunk.nextSeq;
                assert.ok(!echoText.includes("SYNTH_SPLIT_PTY_"));
                assert.ok(!echoText.includes(marker));
            }

            assert.ok(
                echoText.includes("before_split "),
                `expected pre-marker PTY echo before split in ${JSON.stringify(echoText)}`,
            );

            manager.writeInput({ ...auth, data: "TOKEN_9913\n" });

            const echoDeadline = Date.now() + 10_000;

            while (
                !echoText.includes("ECHO:hello world before_split [redacted]") &&
                Date.now() < echoDeadline
            ) {
                const chunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 500 });

                echoText += chunk.output;
                seq = chunk.nextSeq;
                assert.ok(!echoText.includes(marker));
            }

            assert.ok(
                echoText.includes("ECHO:hello world before_split [redacted]"),
                `expected redacted echo in ${JSON.stringify(echoText)}`,
            );
            assert.ok(!echoText.includes("\x1b"));
            assert.ok(!echoText.includes(marker));

            // Also verify an ANSI escape splitting the marker in shell output redacts cleanly.
            manager.writeInput({ ...auth, data: "ansi SYNTH_SPLIT_\x1b[31mPTY_TOKEN_9913\n" });

            let ansiEchoText = "";
            const ansiDeadline = Date.now() + 10_000;

            while (!ansiEchoText.includes("ECHO:ansi [redacted]") && Date.now() < ansiDeadline) {
                const chunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 500 });

                ansiEchoText += chunk.output;
                seq = chunk.nextSeq;
                assert.ok(!ansiEchoText.includes(marker));
            }

            assert.ok(
                ansiEchoText.includes("ECHO:ansi [redacted]"),
                `expected ANSI-split redacted echo in ${JSON.stringify(ansiEchoText)}`,
            );
            assert.ok(!ansiEchoText.includes("\x1b"));
            assert.ok(!ansiEchoText.includes(marker));
            assert.equal(manager.close(auth).closed, true);
        } finally {
            manager.terminateAll();
            runtime.close();
        }
    });

    test("terminateMachine cleans up live real PTY session on trust or config invalidation", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const dataDir = join(tempRoot, "sshd-invalidate");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const runtime = createRemoteMachinesRuntime({ dataDir });
        const manager = new RemoteTerminalManager(runtime, { fixedArgv: echoFixtureArgv });

        try {
            const opened = await manager.open(openReq({ cwd: sshd.home, pinKey: "pin-real-2" }));

            assert.equal(opened.ok, true);
            assert.equal(manager.activeCount(), 1);
            assert.equal(manager.hasActiveMachine("box"), true);

            manager.terminateMachine("box", "Host key trust changed.");

            assert.equal(manager.activeCount(), 0);
            assert.equal(manager.hasActiveMachine("box"), false);

            await assert.rejects(
                () =>
                    manager.read({
                        ...authOf(opened, { pinKey: "pin-real-2" }),
                        afterSeq: 0,
                        waitMs: 0,
                    }),
                httpStatus(404),
            );
        } finally {
            manager.terminateAll();
            runtime.close();
        }
    });
});
