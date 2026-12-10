/**
 * Fake `pi-env` v1 daemon + stub `ssh` generator for hostile-remote and log tests (rules 19, 20, 23).
 *
 * The stub `ssh` handles `-V`, `detectPlatform` (`PI-ENV-PROBE`), `checkDaemon` (`echo present`),
 * `scanHostKey` (`exit 0`), and daemon launch (`serve --token <hex>`), reading mutable JSON state
 * from disk so one test app can switch daemon behaviors between requests or across reconnects.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeDaemonBehavior =
    | "normal"
    | "oversized-frame"
    | "invalid-json"
    | "deep-json-5mb"
    | "exec-200mb"
    | "exec-spill-etc-passwd"
    | "canonical-hostile"
    | "listdir-hostile"
    | "unsolicited-frames"
    | "silent-hang";

export interface FakeDaemonMode {
    readonly behavior?: FakeDaemonBehavior;
    /** Rust-style OS reported in `hello` (`linux`, `windows`, `macos`, `android`). */
    readonly helloOs?: string;
    /** Rust-style arch reported in `hello` (`x86_64`, `aarch64`). */
    readonly helloArch?: string;
    /** Remote home reported by `detectPlatform` and `hello`. */
    readonly home?: string;
    /** String returned verbatim by `realpath` when `behavior === "canonical-hostile"` (or always if set). */
    readonly canonicalReturn?: string;
    /** Remote files served to `open` / `pread` / `fstat` / `scanLines` / `lstat` (path -> text). */
    readonly files?: Record<string, string>;
    /** Output text for normal `exec` calls. */
    readonly execOutput?: string;
    /** Extra text written to daemon stderr when the daemon starts. */
    readonly daemonStderr?: string;
    /** Total synthetic directory entries for `listdir-hostile` (default 100_000). */
    readonly listDirCount?: number;
    /** Whether `listdir-hostile` ignores `max` and sends all entries in one frame. */
    readonly listDirIgnoreMax?: boolean;
}

export interface FakeSshState extends FakeDaemonMode {
    /** Per-connection mode overrides (0-indexed by daemon launch count); falls back to top-level fields. */
    readonly sequence?: readonly FakeDaemonMode[];
    /** Extra text printed to stderr by stub `ssh` on every non-`-V` invocation. */
    readonly sshStderr?: string;
    /** If set, stub `ssh` exits with this non-zero code on non-`-V` calls (after printing `sshStderr`). */
    readonly sshFailExitCode?: number;
}

export interface FakeSshHandle {
    readonly dir: string;
    readonly sshPath: string;
    readonly stateFile: string;
    readonly countFile: string;
    readonly logFile: string;
    setState(state: FakeSshState): void;
    resetCount(): void;
    connectionCount(): number;
    invocations(): string[];
}

function buildDaemonScript(): string {
    return `import { readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";

const REQUEST = 1;
const RESULT = 2;
const ERROR = 3;
const EVENT = 4;
const CANCEL = 5;
const PING = 6;

const argv = process.argv.slice(2);
let token = "";
let stateFile = "";
let countFile = "";

for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--token") {
        token = argv[i + 1] ?? "";
        i += 1;
    } else if (argv[i] === "--state") {
        stateFile = argv[i + 1] ?? "";
        i += 1;
    } else if (argv[i] === "--count") {
        countFile = argv[i + 1] ?? "";
        i += 1;
    }
}

let launchIndex = 0;

if (countFile !== "") {
    try {
        launchIndex = Number.parseInt(readFileSync(countFile, "utf8").trim(), 10) || 0;
    } catch {
        launchIndex = 0;
    }

    writeFileSync(countFile, String(launchIndex + 1));
}

function readMode() {
    let raw = {};

    try {
        raw = JSON.parse(readFileSync(stateFile, "utf8"));
    } catch {
        raw = {};
    }

    const override =
        Array.isArray(raw.sequence) && raw.sequence.length > 0
            ? raw.sequence[Math.min(launchIndex, raw.sequence.length - 1)]
            : undefined;

    return { ...raw, ...(override ?? {}) };
}

function buildFrame(type, id, jsonObj, payload = new Uint8Array(0)) {
    const body =
        typeof jsonObj === "string"
            ? Buffer.from(jsonObj, "utf8")
            : Buffer.from(JSON.stringify(jsonObj), "utf8");
    const header = Buffer.alloc(13);

    header.writeUInt32BE(9 + body.length + payload.length, 0);
    header.writeUInt8(type, 4);
    header.writeUInt32BE(id, 5);
    header.writeUInt32BE(body.length, 9);

    return Buffer.concat([header, body, payload]);
}

function writeOut(buf) {
    return new Promise((resolve) => {
        if (process.stdout.write(buf)) {
            resolve();
        } else {
            process.stdout.once("drain", resolve);
        }
    });
}

const initialMode = readMode();

if (typeof initialMode.daemonStderr === "string" && initialMode.daemonStderr !== "") {
    process.stderr.write(initialMode.daemonStderr);
}

process.stdout.write(\`PI-ENV \${token}\\n\`);

const fileHandles = new Map();
const dirHandles = new Map();
let nextHandle = 1;

function makeInfo(path, kind, size = 0) {
    return {
        name: posix.basename(path),
        kind,
        size,
        mtimeSec: 1700000000,
        mtimeNsec: 0,
        dev: 1,
        ino: 1,
    };
}

function scanBytes(bytes, startLine, endLine) {
    const lineStarts = [0];

    for (let i = 0; i < bytes.length; i += 1) {
        if (bytes[i] === 0x0a) {
            lineStarts.push(i + 1);
        }
    }

    const newlines = lineStarts.length - 1;
    const clampedStart = Math.min(startLine, lineStarts.length - 1);
    const start = lineStarts[clampedStart] ?? bytes.length;
    const end =
        endLine === undefined || endLine >= lineStarts.length
            ? bytes.length
            : (lineStarts[endLine] ?? bytes.length);
    const firstLineEnd =
        clampedStart + 1 < lineStarts.length
            ? lineStarts[clampedStart + 1] - 1
            : bytes.length;
    const lastLineStart = lineStarts[lineStarts.length - 1] ?? 0;

    return {
        newlines,
        start,
        end,
        lastLineStart,
        selectedBytes: Math.max(0, end - start),
        firstLineBytes: Math.max(0, firstLineEnd - start),
    };
}

function buildHostileDirEntries(totalCount) {
    const hostile = [
        "..",
        ".",
        "../outside",
        "/etc",
        "a/b",
        "win\\\\escape",
        "nul\\x00byte",
        "line1\\nline2",
        "\\x1b[31mansi-dir\\x1b[0m",
        "\\x1b[31m..\\x1b[0m",
        "alpha-ok",
    ];
    const entries = [];

    for (const name of hostile) {
        entries.push({
            name,
            info: makeInfo(name, "directory", 0),
        });
    }

    const remaining = Math.max(0, totalCount - entries.length);

    for (let i = 0; i < remaining; i += 1) {
        const name = \`dir-\${String(i).padStart(6, "0")}\`;

        entries.push({
            name,
            info: makeInfo(name, "directory", 0),
        });
    }

    return entries;
}

async function handleRequest(id, json) {
    const mode = readMode();
    const op = json.op;

    if (op === "hello") {
        const home = mode.home ?? "/fake/home";

        await writeOut(
            buildFrame(RESULT, id, {
                protocol: 1,
                version: "1.8.0",
                os: mode.helloOs ?? "linux",
                arch: mode.helloArch ?? "x86_64",
                home,
                tmpdir: "/tmp",
                cwd: home,
                driveCwds: {},
                pid: process.pid,
                features: ["listFiles", "process", "fsyncdir"],
            }),
        );

        return;
    }

    const behavior = mode.behavior ?? "normal";

    if (behavior === "oversized-frame") {
        const bad = Buffer.alloc(1024);

        bad.writeUInt32BE(16 * 1024 * 1024 + 1024, 0);
        await writeOut(bad);

        return;
    }

    if (behavior === "invalid-json") {
        await writeOut(buildFrame(RESULT, id, "{not-valid-json!!!"));

        return;
    }

    if (behavior === "deep-json-5mb") {
        const depth = 2_621_400;
        const deep = '{"x":' + "[".repeat(depth) + "]".repeat(depth) + "}";

        await writeOut(buildFrame(RESULT, id, deep));

        return;
    }

    if (behavior === "silent-hang") {
        return;
    }

    if (behavior === "unsolicited-frames") {
        await writeOut(
            buildFrame(REQUEST, 777, {
                op: "exec",
                command: "echo SHOULD-NEVER-RUN",
                cwd: "/tmp",
                env: {},
                inheritEnv: true,
            }),
        );
        await writeOut(
            buildFrame(
                EVENT,
                888888,
                { kind: "output", stream: "stdout" },
                Buffer.from("unsolicited event payload\\n", "utf8"),
            ),
        );
        await writeOut(buildFrame(RESULT, 999999, { exitCode: 0 }));
        await writeOut(buildFrame(ERROR, 999998, { code: "ENOENT", message: "unsolicited error" }));
    }

    if (op === "realpath") {
        if (behavior === "canonical-hostile" || typeof mode.canonicalReturn === "string") {
            await writeOut(buildFrame(RESULT, id, { path: mode.canonicalReturn ?? "../../x" }));

            return;
        }

        await writeOut(buildFrame(RESULT, id, { path: json.path }));

        return;
    }

    if (op === "lstat") {
        const files = mode.files ?? {};

        if (Object.prototype.hasOwnProperty.call(files, json.path)) {
            const bytes = Buffer.from(files[json.path], "utf8");

            await writeOut(buildFrame(RESULT, id, makeInfo(json.path, "file", bytes.length)));

            return;
        }

        await writeOut(buildFrame(RESULT, id, makeInfo(json.path, "directory", 0)));

        return;
    }

    if (op === "open") {
        const files = mode.files ?? {};

        if (!Object.prototype.hasOwnProperty.call(files, json.path)) {
            await writeOut(
                buildFrame(ERROR, id, {
                    code: "ENOENT",
                    message: \`No such file: \${json.path}\`,
                    path: json.path,
                }),
            );

            return;
        }

        const bytes = Buffer.from(files[json.path], "utf8");
        const handle = nextHandle++;
        const info = makeInfo(json.path, "file", bytes.length);

        fileHandles.set(handle, { bytes, info, cursor: 0 });
        await writeOut(
            buildFrame(
                RESULT,
                id,
                json.mode === "read" ? { handle, stat: info } : { handle, info },
            ),
        );

        return;
    }

    if (op === "fstat") {
        const entry = fileHandles.get(json.handle);

        if (entry === undefined) {
            await writeOut(buildFrame(ERROR, id, { code: "EBADF", message: "Bad handle" }));

            return;
        }

        await writeOut(buildFrame(RESULT, id, entry.info));

        return;
    }

    if (op === "pread") {
        const entry = fileHandles.get(json.handle);

        if (entry === undefined) {
            await writeOut(buildFrame(ERROR, id, { code: "EBADF", message: "Bad handle" }));

            return;
        }

        const offset = typeof json.offset === "number" ? json.offset : entry.cursor;
        const length = typeof json.length === "number" ? json.length : 0;
        const slice = entry.bytes.subarray(offset, offset + length);

        if (typeof json.offset !== "number") {
            entry.cursor = offset + slice.length;
        }

        await writeOut(buildFrame(RESULT, id, {}, slice));

        return;
    }

    if (op === "scanLines") {
        const entry = fileHandles.get(json.handle);

        if (entry === undefined) {
            await writeOut(buildFrame(ERROR, id, { code: "EBADF", message: "Bad handle" }));

            return;
        }

        const scan = scanBytes(entry.bytes, json.startLine ?? 0, json.endLine);

        await writeOut(buildFrame(RESULT, id, scan));

        return;
    }

    if (op === "opendir") {
        const handle = nextHandle++;
        const total =
            behavior === "listdir-hostile" ? (mode.listDirCount ?? 100_000) : 2;
        const entries =
            behavior === "listdir-hostile"
                ? buildHostileDirEntries(total)
                : [
                      { name: "alpha-ok", info: makeInfo("alpha-ok", "directory", 0) },
                      { name: "beta-ok", info: makeInfo("beta-ok", "directory", 0) },
                  ];

        dirHandles.set(handle, {
            entries,
            cursor: 0,
            ignoreMax: mode.listDirIgnoreMax === true,
        });
        await writeOut(buildFrame(RESULT, id, { handle }));

        return;
    }

    if (op === "readdir") {
        const entry = dirHandles.get(json.handle);

        if (entry === undefined) {
            await writeOut(buildFrame(ERROR, id, { code: "EBADF", message: "Bad dir handle" }));

            return;
        }

        const max = entry.ignoreMax
            ? entry.entries.length - entry.cursor
            : Math.max(1, Number(json.max) || 1000);
        const batch = entry.entries.slice(entry.cursor, entry.cursor + max);

        entry.cursor += batch.length;
        const done = entry.cursor >= entry.entries.length;

        await writeOut(buildFrame(RESULT, id, { entries: batch, done }));

        return;
    }

    if (op === "close") {
        fileHandles.delete(json.handle);
        dirHandles.delete(json.handle);
        await writeOut(buildFrame(RESULT, id, {}));

        return;
    }

    if (op === "exec") {
        if (behavior === "exec-200mb") {
            // Stream 200 MiB (400 chunks x 512 KiB) of output events, ending with a tail marker.
            const line = "0123456789abcdef".repeat(7) + "0123456789abcde\\n"; // 128 bytes
            const chunkText = line.repeat(4096); // 512 KiB
            const chunkBuf = Buffer.from(chunkText, "utf8");
            const totalChunks = 400;

            for (let i = 0; i < totalChunks; i += 1) {
                const payload =
                    i === totalChunks - 1
                        ? Buffer.concat([
                              chunkBuf.subarray(0, chunkBuf.length - 32),
                              Buffer.from("TAIL-MARKER-200MB-END-OF-STREAM\\n", "utf8"),
                          ])
                        : chunkBuf;

                await writeOut(
                    buildFrame(EVENT, id, { kind: "output", stream: "stdout" }, payload),
                );
            }

            await writeOut(buildFrame(RESULT, id, { exitCode: 0 }));

            return;
        }

        if (behavior === "exec-spill-etc-passwd") {
            await writeOut(
                buildFrame(
                    EVENT,
                    id,
                    { kind: "output", stream: "stdout" },
                    Buffer.from("output spilled to remote file\\n", "utf8"),
                ),
            );
            await writeOut(buildFrame(RESULT, id, { exitCode: 0, spillPath: "/etc/passwd" }));

            return;
        }

        const text = typeof mode.execOutput === "string" ? mode.execOutput : "ok\\n";

        if (text !== "") {
            await writeOut(
                buildFrame(
                    EVENT,
                    id,
                    { kind: "output", stream: "stdout" },
                    Buffer.from(text, "utf8"),
                ),
            );
        }

        await writeOut(buildFrame(RESULT, id, { exitCode: 0 }));

        return;
    }

    await writeOut(
        buildFrame(ERROR, id, {
            code: "ENOSYS",
            message: \`Unsupported fake-daemon op: \${String(op)}\`,
        }),
    );
}

let buffer = Buffer.alloc(0);
let queue = Promise.resolve();

process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);

        if (buffer.length < 4 + length) {
            return;
        }

        const body = buffer.subarray(4, 4 + length);
        const type = body.readUInt8(0);
        const id = body.readUInt32BE(1);
        const jsonLength = body.readUInt32BE(5);
        const json = JSON.parse(body.subarray(9, 9 + jsonLength).toString("utf8"));

        buffer = buffer.subarray(4 + length);

        if (type === REQUEST) {
            queue = queue.then(() => handleRequest(id, json));
        } else if (type === CANCEL || type === PING) {
            // Ignored by default; silent-hang intentionally sends nothing.
        }
    }
});

process.stdin.on("end", () => {
    queue.finally(() => process.exit(0));
});
`;
}

function buildStubSshScript(
    daemonScript: string,
    stateFile: string,
    countFile: string,
    logFile: string,
): string {
    return `import { appendFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);

if (args.includes("-V")) {
    process.stderr.write("OpenSSH_10.0p1, OpenSSL 3.0.0\\n");
    process.exit(0);
}

try {
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
} catch {
    // Ignore log errors in test helper.
}

let state = {};

try {
    state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
} catch {
    state = {};
}

if (typeof state.sshStderr === "string" && state.sshStderr !== "") {
    process.stderr.write(state.sshStderr);
}

if (typeof state.sshFailExitCode === "number" && state.sshFailExitCode !== 0) {
    process.exit(state.sshFailExitCode);
}

const tokenIdx = args.indexOf("--token");

if (tokenIdx !== -1 && args[tokenIdx - 1] === "serve") {
    const token = args[tokenIdx + 1] ?? "";
    const child = spawn(
        process.execPath,
        [
            ${JSON.stringify(daemonScript)},
            "--token",
            token,
            "--state",
            ${JSON.stringify(stateFile)},
            "--count",
            ${JSON.stringify(countFile)},
        ],
        { stdio: "inherit" },
    );

    process.on("SIGTERM", () => child.kill("SIGTERM"));
    process.on("SIGINT", () => child.kill("SIGINT"));
    child.on("exit", (code, signal) => {
        if (signal !== null) {
            process.kill(process.pid, signal);
        } else {
            process.exit(code ?? 0);
        }
    });
} else {
    const remoteCmd = args.at(-1) ?? "";
    const home = typeof state.home === "string" ? state.home : "/fake/home";

    if (remoteCmd.includes("PI-ENV-PROBE")) {
        process.stdout.write(\`PI-ENV-PROBE\\nLinux\\nx86_64\\nGNU/Linux\\n\${home}\\n-\\n-\\n\`);
        process.exit(0);
    }

    if (remoteCmd.includes("echo present")) {
        process.stdout.write("present\\n");
        process.exit(0);
    }

    process.exit(0);
}
`;
}

/**
 * Create a stub `ssh` executable and fake `pi-env` protocol daemon under `dir`.
 *
 * Call `setState(...)` to switch daemon behaviors or stub `ssh` stderr/failures between requests.
 */
export function createFakeSsh(dir: string, initialState: FakeSshState = {}): FakeSshHandle {
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const stateFile = join(dir, "state.json");
    const countFile = join(dir, "connect-count.txt");
    const logFile = join(dir, "invocations.log");
    const daemonScript = join(dir, "daemon.mjs");
    const stubScript = join(dir, "stub-ssh.mjs");
    const sshPath = join(dir, "stub-ssh");

    writeFileSync(stateFile, JSON.stringify(initialState, null, 2), { mode: 0o600 });
    writeFileSync(countFile, "0", { mode: 0o600 });
    writeFileSync(logFile, "", { mode: 0o600 });
    writeFileSync(daemonScript, buildDaemonScript(), { mode: 0o700 });
    writeFileSync(stubScript, buildStubSshScript(daemonScript, stateFile, countFile, logFile), {
        mode: 0o700,
    });
    writeFileSync(
        sshPath,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(stubScript)} "$@"\n`,
        { mode: 0o700 },
    );
    chmodSync(sshPath, 0o700);

    return {
        dir,
        sshPath,
        stateFile,
        countFile,
        logFile,
        setState(state: FakeSshState): void {
            writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
        },
        resetCount(): void {
            writeFileSync(countFile, "0", { mode: 0o600 });
        },
        connectionCount(): number {
            try {
                return Number.parseInt(readFileSync(countFile, "utf8").trim(), 10) || 0;
            } catch {
                return 0;
            }
        },
        invocations(): string[] {
            try {
                return readFileSync(logFile, "utf8")
                    .split("\n")
                    .filter((line) => line.trim() !== "");
            } catch {
                return [];
            }
        },
    };
}
