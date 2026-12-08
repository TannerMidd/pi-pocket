// Explicit owner-only remote session file upload tests (M5 slice 2b).
// Covers:
// 1. Pure helpers, POSIX argv selection (Linux/Android/Darwin/unsupported), label sanitization,
//    server-generated filenames, and non-dereferencing stat output parsing.
// 2. EnvWorkspaceAccess.uploadSessionFile: capability/platform/older-daemon withholding, 0700/0600
//    modes, exact byte length + SHA-256 verification, existing-destination no-clobber (file, dir,
//    symlink-to-dir, dangling symlink), concurrent uploads, directory identity/mode rejection,
//    unrelated-file preservation on cleanup, size/chunk/abort bounds, and unknown-outcome drop.
// 3. Real loopback `127.0.0.1` `sshd` end-to-end HTTP tests: positive upload, nonsecret audit,
//    no IssuedUploadsDoc/model-input/local-fallback widening, zero-touch denial matrix (guest,
//    viewer, scoped, peer-origin, non-driver, busy, Windows, read-only provider, local session,
//    missing confirm), size/chunk/generation/cwd/owner-loss/cancellation/replay behavior, and
//    M2 model-only image + local upload preservation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import {
    err,
    type ExecutionEnv,
    ExecutionError,
    FileError,
    ok,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { IssuedUploadsDoc, SessionsDoc, TurnsDoc } from "../src/server/docs.ts";
import { HttpError } from "../src/server/errors.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import { createCancellableRequestBody } from "../src/server/http/conversation-routes.ts";
import {
    EnvWorkspaceAccess,
    generateRemoteUploadFilename,
    noClobberLinkArgv,
    parsePhysicalEntryStatOutput,
    physicalEntryStatArgv,
    posixChmodPrivateFileArgv,
    posixMkdirPrivateArgv,
    posixRmdirArgv,
    posixUidArgv,
    REMOTE_UPLOAD_BASE_DIR,
    REMOTE_UPLOAD_MAX_BYTES,
    remoteUploadSessionFolder,
    safeUploadExtension,
    sanitizeUploadLabel,
    type WorkspaceAccess,
    WorkspaceAccessError,
    type WorkspaceWriteAuditEvent,
} from "../src/server/workspace-access.ts";
import {
    cleanUp,
    context,
    fakeTab,
    lastText,
    newSession,
    openApp,
    owner,
    root as helpersRoot,
    scriptedModel,
    until,
} from "./helpers.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);
const VISION_MODEL = { provider: "faux", modelId: "faux-1" };
const HOST_POSIX_PLATFORM =
    process.platform === "darwin" || process.platform === "android" ? process.platform : "linux";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pocket-rwu-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
}

const currentUser = userInfo().username;
const { fixture, skip: sshdSkip } = await startSshdOrSkip({ baseDir: helpersRoot });

after(async () => {
    await fixture?.stop();

    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

async function startHttpServer(app: Awaited<ReturnType<typeof openApp>>): Promise<{
    readonly server: Server;
    readonly baseUrl: string;
    close(): Promise<void>;
}> {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise<void>((resolve, reject) => {
                server.closeAllConnections?.();
                server.close((error) => (error ? reject(error) : resolve()));
            }),
    };
}

function sha256Hex(bytes: Uint8Array | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function makeLatch(): {
    readonly entered: Promise<void>;
    enter(): void;
    wait(): Promise<void>;
    release(): void;
} {
    let markEntered!: () => void;
    let releaseWait!: () => void;
    const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        releaseWait = resolve;
    });

    return {
        entered,
        enter: () => markEntered(),
        wait: () => gate,
        release: () => releaseWait(),
    };
}

test("pure remote upload helpers: stat parsing, POSIX argv selection, label sanitization, and server-generated filenames", () => {
    // 1. Physical entry stat parsing.
    const parsed = parsePhysicalEntryStatOutput(
        "55:100:41c0:1000:4096:2\n55:200:8180:1000:12:1\n",
        2,
    );

    assert.ok(parsed);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.isDir, true);
    assert.equal(parsed[0]!.isFile, false);
    assert.equal(parsed[0]!.perm, 0o0700);
    assert.equal(parsed[0]!.uid, 1000);
    assert.equal(parsed[1]!.isFile, true);
    assert.equal(parsed[1]!.isDir, false);
    assert.equal(parsed[1]!.perm, 0o0600);
    assert.equal(parsed[1]!.size, 12);
    assert.equal(parsed[1]!.nlink, 1);

    // Also parse macOS BSD `stat -f "%d:%i:%Xp:%u:%z:%l"` uppercase hex mode and signed st_dev.
    const parsedBsd = parsePhysicalEntryStatOutput(
        "16777234:100:41C0:501:64:2\n-1:200:8180:501:12:1\n",
        2,
    );

    assert.ok(parsedBsd);
    assert.equal(parsedBsd[0]!.dev, "16777234");
    assert.equal(parsedBsd[0]!.isDir, true);
    assert.equal(parsedBsd[0]!.perm, 0o0700);
    assert.equal(parsedBsd[0]!.uid, 501);
    assert.equal(parsedBsd[1]!.dev, "-1");
    assert.equal(parsedBsd[1]!.isFile, true);
    assert.equal(parsedBsd[1]!.perm, 0o0600);
    assert.equal(parsedBsd[1]!.size, 12);
    assert.equal(parsedBsd[1]!.nlink, 1);

    // Rejects wrong count, CR, NUL, non-numeric fields.
    assert.equal(parsePhysicalEntryStatOutput("55:100:41c0:1000:4096:2\n", 2), undefined);
    assert.equal(parsePhysicalEntryStatOutput("55:100:41c0:1000:4096:2\r\n", 1), undefined);
    assert.equal(parsePhysicalEntryStatOutput("55:100:41c0:1000:4096:2\0", 1), undefined);
    assert.equal(parsePhysicalEntryStatOutput("bad:line", 1), undefined);

    // 2. Fixed POSIX argv per platform (Linux/Android vs Darwin vs unsupported).
    assert.deepEqual(physicalEntryStatArgv("linux", ["/a", "/b"]), [
        "stat",
        "-c",
        "%d:%i:%f:%u:%s:%h",
        "--",
        "/a",
        "/b",
    ]);
    assert.deepEqual(physicalEntryStatArgv("darwin", ["/a", "/b"]), [
        "/usr/bin/stat",
        "-f",
        "%d:%i:%Xp:%u:%z:%l",
        "--",
        "/a",
        "/b",
    ]);
    assert.equal(physicalEntryStatArgv("win32", ["/a"]), undefined);
    assert.equal(physicalEntryStatArgv(undefined, ["/a"]), undefined);

    assert.deepEqual(noClobberLinkArgv("linux", "/s", "/d"), ["ln", "-P", "-T", "--", "/s", "/d"]);
    assert.deepEqual(noClobberLinkArgv("android", "/s", "/d"), [
        "ln",
        "-P",
        "-T",
        "--",
        "/s",
        "/d",
    ]);
    assert.deepEqual(noClobberLinkArgv("darwin", "/s", "/d"), ["/bin/link", "/s", "/d"]);
    assert.equal(noClobberLinkArgv("win32", "/s", "/d"), undefined);

    assert.deepEqual(posixMkdirPrivateArgv("linux", "/d"), ["mkdir", "-m", "0700", "--", "/d"]);
    assert.deepEqual(posixMkdirPrivateArgv("darwin", "/d"), [
        "/bin/mkdir",
        "-m",
        "0700",
        "--",
        "/d",
    ]);
    assert.deepEqual(posixChmodPrivateFileArgv("linux", "/f"), ["chmod", "--", "0600", "/f"]);
    assert.deepEqual(posixChmodPrivateFileArgv("darwin", "/f"), ["/bin/chmod", "--", "0600", "/f"]);
    assert.deepEqual(posixRmdirArgv("linux", "/d"), ["rmdir", "--", "/d"]);
    assert.deepEqual(posixRmdirArgv("darwin", "/d"), ["/bin/rmdir", "--", "/d"]);
    assert.deepEqual(posixUidArgv("linux"), ["id", "-u"]);
    assert.deepEqual(posixUidArgv("darwin"), ["/usr/bin/id", "-u"]);

    // 3. Session folder & untrusted filename sanitization.
    assert.equal(remoteUploadSessionFolder(42), `${REMOTE_UPLOAD_BASE_DIR}/session-42`);
    assert.throws(
        () => remoteUploadSessionFolder(0),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );

    assert.equal(sanitizeUploadLabel("../../etc/passwd"), "passwd");
    assert.equal(sanitizeUploadLabel("C:\\Users\\alice\\notes.txt"), "notes.txt");
    assert.equal(sanitizeUploadLabel("bad\u202e\x07\n\tfile.txt"), "badfile.txt");
    assert.equal(sanitizeUploadLabel(".."), "upload");
    assert.equal(sanitizeUploadLabel(""), "upload");

    assert.equal(safeUploadExtension(".env"), "");
    assert.equal(safeUploadExtension(".env.local"), "");
    assert.equal(safeUploadExtension("secret.env"), "");
    assert.equal(safeUploadExtension("notes.TXT"), ".txt");
    assert.equal(safeUploadExtension("../../$(touch pwned); rm -rf /.json"), "");
    assert.equal(safeUploadExtension("../../$(touch pwned); file.json"), ".json");
    assert.equal(safeUploadExtension("archive.tar.gz"), ".gz");
    assert.equal(safeUploadExtension("weird.ext$1"), "");

    const generatedEnv = generateRemoteUploadFilename(
        ".env",
        1_700_000_000_000,
        "0123456789abcdef",
    );
    const generatedHostile = generateRemoteUploadFilename(
        "../../$(touch pwned); ' \" -rf.txt",
        1_700_000_000_000,
        "fedcba9876543210",
    );

    assert.match(generatedEnv, /^upload-[a-z0-9]+-0123456789abcdef$/);
    assert.match(generatedHostile, /^upload-[a-z0-9]+-fedcba9876543210\.txt$/);
    assert.ok(!generatedHostile.includes("$"));
    assert.ok(!generatedHostile.includes(".."));
    assert.ok(!generatedHostile.startsWith("."));
    assert.ok(!generatedHostile.startsWith("-"));
});

test("EnvWorkspaceAccess.uploadSessionFile: capability/platform/older-daemon gating, POSIX modes, no-clobber, concurrency, directory verification, cleanup, bounds, unknown outcome, and darwin argv", async () => {
    const outer = makeTempDir("adapter");
    const workspaceDir = join(outer, "ws");

    mkdirSync(workspaceDir, { recursive: true });

    let envTouchCount = 0;
    const baseEnv = new NodeExecutionEnv({ cwd: workspaceDir });
    const countingEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown;

            if (typeof value === "function") {
                return (...args: unknown[]) => {
                    envTouchCount += 1;

                    return (value as (...a: unknown[]) => unknown).apply(target, args);
                };
            }

            return value;
        },
    });

    // 1. Withheld when uploadFile capability is disabled -> ZERO ExecutionEnv calls.
    const disabledAccess = new EnvWorkspaceAccess({
        env: countingEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });

    await assert.rejects(
        () =>
            disabledAccess.uploadSessionFile({
                sessionId: 1,
                originalName: "note.txt",
                bytes: Buffer.from("inert\n"),
            }),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
    );
    assert.equal(envTouchCount, 0);

    // 2. Withheld on Windows and unknown platform -> ZERO ExecutionEnv calls.
    for (const bad of [
        { platform: "win32", rootPath: "C:/repo" },
        { platform: undefined, rootPath: workspaceDir },
    ]) {
        const access = new EnvWorkspaceAccess({
            env: countingEnv,
            rootPath: bad.rootPath,
            ...(bad.platform === undefined ? {} : { platform: bad.platform }),
            allowWrites: { uploadFile: true },
        });

        await assert.rejects(
            () =>
                access.uploadSessionFile({
                    sessionId: 1,
                    originalName: "note.txt",
                    bytes: Buffer.from("inert\n"),
                }),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
    }

    assert.equal(envTouchCount, 0);

    // 3. Withheld on older pi-env daemon lacking `fsyncdir` -> ZERO directories created.
    const oldDaemonEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            if (prop === "flushDir") {
                return (path: string) =>
                    Promise.resolve(
                        err(
                            new FileError(
                                "not_supported",
                                "The pi-env daemon does not flush directories; update it",
                                path,
                            ),
                        ),
                    );
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
    const oldDaemonAccess = new EnvWorkspaceAccess({
        env: oldDaemonEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
    });

    await assert.rejects(
        () =>
            oldDaemonAccess.uploadSessionFile({
                sessionId: 5,
                originalName: "hello.txt",
                bytes: Buffer.from("hello\n"),
            }),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
    );
    assert.equal(existsSync(join(workspaceDir, REMOTE_UPLOAD_BASE_DIR)), false);

    // 4. Positive inert uploads (text, binary, 0-byte) + hostile filenames + nonsecret audit.
    const auditEvents: WorkspaceWriteAuditEvent[] = [];
    const access = new EnvWorkspaceAccess({
        env: baseEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
        onWriteAudit: (event) => auditEvents.push(event),
    });

    const syntheticText = Buffer.from("inert-payload-SECRET_SHOULD_NOT_AUDIT-line1\n");
    const uploadedText = await access.uploadSessionFile({
        sessionId: 7,
        originalName: "../../$(touch pwned); .env\x1b[31m\u202eSECRET_NAME.txt",
        bytes: syntheticText,
    });

    assert.equal(uploadedText.folder, `${REMOTE_UPLOAD_BASE_DIR}/session-7`);
    assert.match(uploadedText.fileName, /^upload-[a-z0-9]+-[a-f0-9]+\.txt$/);
    assert.equal(uploadedText.relativePath, `${uploadedText.folder}/${uploadedText.fileName}`);
    assert.equal(uploadedText.size, syntheticText.byteLength);
    assert.equal(uploadedText.sha256, sha256Hex(syntheticText));
    assert.ok(!uploadedText.originalLabel.includes("\u202e"));
    assert.ok(!uploadedText.originalLabel.includes("\x1b"));
    assert.ok(!existsSync(join(workspaceDir, "pwned")));

    const baseStat = lstatSync(join(workspaceDir, REMOTE_UPLOAD_BASE_DIR));
    const sessionDirPath = join(workspaceDir, REMOTE_UPLOAD_BASE_DIR, "session-7");
    const sessionStat = lstatSync(sessionDirPath);
    const publishedPath = join(workspaceDir, uploadedText.relativePath);
    const publishedStat = lstatSync(publishedPath);

    assert.equal(baseStat.mode & 0o7777, 0o0700);
    assert.equal(sessionStat.mode & 0o7777, 0o0700);
    assert.equal(publishedStat.mode & 0o7777, 0o0600);
    assert.equal(publishedStat.nlink, 1);
    assert.deepEqual(readFileSync(publishedPath), syntheticText);
    // Staging directory was cleaned up cleanly.
    assert.deepEqual(readdirSync(sessionDirPath), [uploadedText.fileName]);

    // Audit carries ONLY nonsecret summary metadata (no file bytes, no untrusted filename, no server paths).
    assert.equal(auditEvents.length, 1);
    assert.equal(auditEvents[0]!.operation, "upload-file");
    assert.equal(auditEvents[0]!.subject, uploadedText.relativePath);
    assert.equal(auditEvents[0]!.ok, true);
    assert.equal(auditEvents[0]!.detail, `bytes=${syntheticText.byteLength} outcome=published`);
    const auditJson = JSON.stringify(auditEvents[0]);

    assert.ok(!auditJson.includes("SECRET_SHOULD_NOT_AUDIT"));
    assert.ok(!auditJson.includes("SECRET_NAME"));
    assert.ok(!auditJson.includes(workspaceDir));

    // Empty (0-byte) inert file also succeeds cleanly with SHA-256 of empty buffer.
    const uploadedEmpty = await access.uploadSessionFile({
        sessionId: 7,
        originalName: ".env",
        bytes: new Uint8Array(0),
    });

    assert.equal(uploadedEmpty.size, 0);
    assert.equal(uploadedEmpty.sha256, sha256Hex(""));
    assert.match(uploadedEmpty.fileName, /^upload-[a-z0-9]+-[a-f0-9]+$/);
    assert.equal(lstatSync(join(workspaceDir, uploadedEmpty.relativePath)).mode & 0o7777, 0o0600);

    // 5. Existing-destination no-clobber (regular file, dir, symlink to dir, dangling symlink).
    const existingTargetDir = join(outer, "external-target");

    mkdirSync(existingTargetDir, { recursive: true });
    const siblingKeep = join(sessionDirPath, "unrelated-keep.txt");

    writeFileSync(siblingKeep, "keep me intact\n", { mode: 0o600 });

    const collisionCases: {
        name: string;
        setup: (target: string) => void;
        verify: (target: string) => void;
    }[] = [
        {
            name: "upload-collide-file.txt",
            setup: (target) => writeFileSync(target, "original-bytes\n", { mode: 0o600 }),
            verify: (target) => assert.equal(readFileSync(target, "utf8"), "original-bytes\n"),
        },
        {
            name: "upload-collide-dir",
            setup: (target) => mkdirSync(target, { mode: 0o700 }),
            verify: (target) => assert.deepEqual(readdirSync(target), []),
        },
        {
            name: "upload-collide-symdir",
            setup: (target) => symlinkSync(existingTargetDir, target),
            verify: () => assert.deepEqual(readdirSync(existingTargetDir), []),
        },
        {
            name: "upload-collide-dangling",
            setup: (target) => symlinkSync(join(outer, "never-created.txt"), target),
            verify: () => assert.equal(existsSync(join(outer, "never-created.txt")), false),
        },
    ];

    for (const testCase of collisionCases) {
        const targetPath = join(sessionDirPath, testCase.name);

        testCase.setup(targetPath);

        const fixedAccess = new EnvWorkspaceAccess({
            env: baseEnv,
            rootPath: workspaceDir,
            platform: HOST_POSIX_PLATFORM,
            allowWrites: { uploadFile: true },
            uploadNameGenerator: () => testCase.name,
        });

        await assert.rejects(
            () =>
                fixedAccess.uploadSessionFile({
                    sessionId: 7,
                    originalName: "overwrite.txt",
                    bytes: Buffer.from("should-not-overwrite\n"),
                }),
            (error: unknown) => error instanceof WorkspaceAccessError && error.code === "conflict",
        );
        testCase.verify(targetPath);
    }

    // Unrelated sibling file was never removed and no staging dirs remain.
    assert.equal(readFileSync(siblingKeep, "utf8"), "keep me intact\n");
    assert.equal(
        readdirSync(sessionDirPath).some((entry) => entry.startsWith(".staging-")),
        false,
    );

    // 6. Concurrent uploads: (a) distinct names both succeed; (b) colliding name -> 1 wins, 1 conflicts.
    const [concurrentA, concurrentB] = await Promise.all([
        access.uploadSessionFile({
            sessionId: 8,
            originalName: "a.txt",
            bytes: Buffer.from("payload-A\n"),
        }),
        access.uploadSessionFile({
            sessionId: 8,
            originalName: "b.txt",
            bytes: Buffer.from("payload-B\n"),
        }),
    ]);

    assert.notEqual(concurrentA.fileName, concurrentB.fileName);
    assert.equal(readFileSync(join(workspaceDir, concurrentA.relativePath), "utf8"), "payload-A\n");
    assert.equal(readFileSync(join(workspaceDir, concurrentB.relativePath), "utf8"), "payload-B\n");

    const raceAccess = new EnvWorkspaceAccess({
        env: baseEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
        uploadNameGenerator: () => "upload-race-same-0001.txt",
    });
    const raceResults = await Promise.allSettled([
        raceAccess.uploadSessionFile({
            sessionId: 8,
            originalName: "first.txt",
            bytes: Buffer.from("winner-1\n"),
        }),
        raceAccess.uploadSessionFile({
            sessionId: 8,
            originalName: "second.txt",
            bytes: Buffer.from("winner-2\n"),
        }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
    const rejected = raceResults.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(
        rejected[0]!.reason instanceof WorkspaceAccessError &&
            rejected[0]!.reason.code === "conflict",
    );
    const raceWinnerBytes = readFileSync(
        join(workspaceDir, REMOTE_UPLOAD_BASE_DIR, "session-8", "upload-race-same-0001.txt"),
        "utf8",
    );

    assert.ok(raceWinnerBytes === "winner-1\n" || raceWinnerBytes === "winner-2\n");
    assert.equal(
        readdirSync(join(workspaceDir, REMOTE_UPLOAD_BASE_DIR, "session-8")).some((entry) =>
            entry.startsWith(".staging-"),
        ),
        false,
    );

    // 7. Private directory identity & permission rejection (symlink / permissive 0755).
    const badBaseWs = join(outer, "bad-base-ws");

    mkdirSync(badBaseWs, { recursive: true });
    symlinkSync(existingTargetDir, join(badBaseWs, REMOTE_UPLOAD_BASE_DIR));
    const badBaseAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: badBaseWs }),
        rootPath: badBaseWs,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
    });

    await assert.rejects(
        () =>
            badBaseAccess.uploadSessionFile({
                sessionId: 1,
                originalName: "x.txt",
                bytes: Buffer.from("nope\n"),
            }),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "conflict",
    );
    assert.deepEqual(readdirSync(existingTargetDir), []);

    const permissiveWs = join(outer, "permissive-ws");

    mkdirSync(join(permissiveWs, REMOTE_UPLOAD_BASE_DIR), { recursive: true });
    chmodSync(join(permissiveWs, REMOTE_UPLOAD_BASE_DIR), 0o755);
    const permissiveAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: permissiveWs }),
        rootPath: permissiveWs,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
    });

    await assert.rejects(
        () =>
            permissiveAccess.uploadSessionFile({
                sessionId: 1,
                originalName: "x.txt",
                bytes: Buffer.from("nope\n"),
            }),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "conflict",
    );
    // Must not silently chmod a pre-existing permissive directory.
    assert.equal(lstatSync(join(permissiveWs, REMOTE_UPLOAD_BASE_DIR)).mode & 0o7777, 0o0755);

    // 8. Size limit, chunk-count limit, and abort cancellation.
    let sizeCheckTouchedEnv = false;
    const sizeCheckEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown;

            if (typeof value === "function") {
                return (...args: unknown[]) => {
                    sizeCheckTouchedEnv = true;

                    return (value as (...a: unknown[]) => unknown).apply(target, args);
                };
            }

            return value;
        },
    });
    const boundedAccess = new EnvWorkspaceAccess({
        env: sizeCheckEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
    });

    await assert.rejects(
        () =>
            boundedAccess.uploadSessionFile({
                sessionId: 9,
                originalName: "big.bin",
                maxBytes: 16,
                bytes: Buffer.alloc(17, 0x41),
            }),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "limit_exceeded",
    );
    await assert.rejects(
        () =>
            boundedAccess.uploadSessionFile({
                sessionId: 9,
                originalName: "many-chunks.bin",
                maxChunks: 3,
                bytes: (async function* () {
                    for (let i = 0; i < 4; i += 1) {
                        yield Buffer.from("a");
                    }
                })(),
            }),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "limit_exceeded",
    );
    assert.equal(sizeCheckTouchedEnv, false);

    // Abort mid-write cleans up staging directory and publishes nothing.
    const abortCtrl = new AbortController();
    const abortingEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            if (prop === "writeFile") {
                return async (
                    filePath: string,
                    content: string | Uint8Array,
                    ctx: Parameters<ExecutionEnv["writeFile"]>[2],
                ) => {
                    const partial = await target.writeFile(filePath, content, ctx);

                    abortCtrl.abort();

                    return partial;
                };
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
    const abortAccess = new EnvWorkspaceAccess({
        env: abortingEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
    });

    await assert.rejects(
        () =>
            abortAccess.uploadSessionFile(
                {
                    sessionId: 10,
                    originalName: "cancel.txt",
                    bytes: Buffer.from("cancel me\n"),
                },
                { signal: abortCtrl.signal },
            ),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "aborted",
    );
    assert.deepEqual(readdirSync(join(workspaceDir, REMOTE_UPLOAD_BASE_DIR, "session-10")), []);

    // 9. Transport drop during hard-link publication returns `unknown_outcome` with zero auto-retry.
    let linkCalls = 0;
    const expectedLinkBin = HOST_POSIX_PLATFORM === "darwin" ? "/bin/link" : "ln";
    const dropAudit: WorkspaceWriteAuditEvent[] = [];
    const droppingEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            if (prop === "exec") {
                return (
                    command: string | readonly string[],
                    options: Parameters<ExecutionEnv["exec"]>[1],
                    ctx: Parameters<ExecutionEnv["exec"]>[2],
                ) => {
                    if (Array.isArray(command) && command[0] === expectedLinkBin) {
                        linkCalls += 1;

                        return Promise.resolve(
                            err(new ExecutionError("unknown", "connection lost")),
                        );
                    }

                    return target.exec(command, options, ctx);
                };
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
    const dropAccess = new EnvWorkspaceAccess({
        env: droppingEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
        onWriteAudit: (event) => dropAudit.push(event),
    });

    await assert.rejects(
        () =>
            dropAccess.uploadSessionFile({
                sessionId: 11,
                originalName: "drop.txt",
                bytes: Buffer.from("drop payload\n"),
            }),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unknown_outcome",
    );
    assert.equal(linkCalls, 1);
    assert.equal(dropAudit.length, 1);
    assert.equal(dropAudit[0]!.ok, false);
    assert.match(dropAudit[0]!.detail ?? "", /outcome=unknown_outcome/);

    // 10. macOS (`darwin`) and Linux (`linux`) argv selection: native on matching host,
    //     strict test-double argv validation + translation on the opposite POSIX host.
    const translateStrictDarwinUploadArgv = (
        command: readonly string[],
    ): readonly string[] | undefined => {
        if (command[0] === "/usr/bin/id") {
            if (command.length !== 2 || command[1] !== "-u") {
                return undefined;
            }

            return ["id", "-u"];
        }

        if (command[0] === "/usr/bin/stat") {
            const paths = command.slice(4);

            if (
                command[1] !== "-f" ||
                command[2] !== "%d:%i:%Xp:%u:%z:%l" ||
                command[3] !== "--" ||
                paths.length === 0 ||
                !paths.every((p) => p.startsWith("/"))
            ) {
                return undefined;
            }

            return ["stat", "-c", "%d:%i:%f:%u:%s:%h", "--", ...paths];
        }

        if (command[0] === "/bin/mkdir") {
            if (
                command.length !== 5 ||
                command[1] !== "-m" ||
                command[2] !== "0700" ||
                command[3] !== "--" ||
                !command[4]!.startsWith("/")
            ) {
                return undefined;
            }

            return ["mkdir", "-m", "0700", "--", command[4]!];
        }

        if (command[0] === "/bin/chmod") {
            if (
                command.length !== 4 ||
                command[1] !== "--" ||
                command[2] !== "0600" ||
                !command[3]!.startsWith("/")
            ) {
                return undefined;
            }

            return ["chmod", "--", "0600", command[3]!];
        }

        if (command[0] === "/bin/link") {
            if (
                command.length !== 3 ||
                command[1]!.startsWith("-") ||
                command[2]!.startsWith("-") ||
                !command[1]!.startsWith("/") ||
                !command[2]!.startsWith("/")
            ) {
                return undefined;
            }

            return ["ln", "-P", "-T", "--", command[1]!, command[2]!];
        }

        if (command[0] === "/bin/rmdir") {
            if (command.length !== 3 || command[1] !== "--" || !command[2]!.startsWith("/")) {
                return undefined;
            }

            return ["rmdir", "--", command[2]!];
        }

        return undefined;
    };

    const translateStrictLinuxUploadArgv = (
        command: readonly string[],
    ): readonly string[] | undefined => {
        if (command[0] === "id") {
            if (command.length !== 2 || command[1] !== "-u") {
                return undefined;
            }

            return ["/usr/bin/id", "-u"];
        }

        if (command[0] === "stat") {
            const paths = command.slice(4);

            if (
                command[1] !== "-c" ||
                command[2] !== "%d:%i:%f:%u:%s:%h" ||
                command[3] !== "--" ||
                paths.length === 0 ||
                !paths.every((p) => p.startsWith("/"))
            ) {
                return undefined;
            }

            return ["/usr/bin/stat", "-f", "%d:%i:%Xp:%u:%z:%l", "--", ...paths];
        }

        if (command[0] === "mkdir") {
            if (
                command.length !== 5 ||
                command[1] !== "-m" ||
                command[2] !== "0700" ||
                command[3] !== "--" ||
                !command[4]!.startsWith("/")
            ) {
                return undefined;
            }

            return ["/bin/mkdir", "-m", "0700", "--", command[4]!];
        }

        if (command[0] === "chmod") {
            if (
                command.length !== 4 ||
                command[1] !== "--" ||
                command[2] !== "0600" ||
                !command[3]!.startsWith("/")
            ) {
                return undefined;
            }

            return ["/bin/chmod", "--", "0600", command[3]!];
        }

        if (command[0] === "ln") {
            if (
                command.length !== 6 ||
                command[1] !== "-P" ||
                command[2] !== "-T" ||
                command[3] !== "--" ||
                !command[4]!.startsWith("/") ||
                !command[5]!.startsWith("/")
            ) {
                return undefined;
            }

            return ["/bin/link", command[4]!, command[5]!];
        }

        if (command[0] === "rmdir") {
            if (command.length !== 3 || command[1] !== "--" || !command[2]!.startsWith("/")) {
                return undefined;
            }

            return ["/bin/rmdir", "--", command[2]!];
        }

        return undefined;
    };

    // Strict BSD test double rejects GNU-style `--` after mode (`chmod 0600 -- <path>`) and unsafe args.
    assert.equal(
        translateStrictDarwinUploadArgv(["/bin/chmod", "0600", "--", "/tmp/file"]),
        undefined,
    );
    assert.equal(
        translateStrictDarwinUploadArgv(["/bin/chmod", "--", "0600", "relative/file"]),
        undefined,
    );
    assert.equal(
        translateStrictDarwinUploadArgv(["/bin/link", "--", "/tmp/a", "/tmp/b"]),
        undefined,
    );
    assert.deepEqual(translateStrictDarwinUploadArgv(["/bin/chmod", "--", "0600", "/tmp/file"]), [
        "chmod",
        "--",
        "0600",
        "/tmp/file",
    ]);
    assert.deepEqual(translateStrictLinuxUploadArgv(["chmod", "--", "0600", "/tmp/file"]), [
        "/bin/chmod",
        "--",
        "0600",
        "/tmp/file",
    ]);

    const darwinArgvs: string[][] = [];
    const darwinProxyEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            if (prop === "exec") {
                return (
                    command: string | readonly string[],
                    options: Parameters<ExecutionEnv["exec"]>[1],
                    ctx: Parameters<ExecutionEnv["exec"]>[2],
                ) => {
                    if (Array.isArray(command)) {
                        darwinArgvs.push([...command]);

                        if (HOST_POSIX_PLATFORM !== "darwin") {
                            // Enforce strict BSD argv rules before translating to Linux equivalents.
                            const translated = translateStrictDarwinUploadArgv(command);

                            if (translated === undefined) {
                                return Promise.resolve(ok({ exitCode: 1 }));
                            }

                            return target.exec(translated, options, ctx);
                        }
                    }

                    return target.exec(command, options, ctx);
                };
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
    const darwinAccess = new EnvWorkspaceAccess({
        env: darwinProxyEnv,
        rootPath: workspaceDir,
        platform: "darwin",
        allowWrites: { uploadFile: true },
    });
    const darwinUploaded = await darwinAccess.uploadSessionFile({
        sessionId: 12,
        originalName: "mac.txt",
        bytes: Buffer.from("darwin ok\n"),
    });

    assert.equal(
        readFileSync(join(workspaceDir, darwinUploaded.relativePath), "utf8"),
        "darwin ok\n",
    );
    assert.ok(darwinArgvs.some((a) => a[0] === "/usr/bin/id" && a[1] === "-u"));
    assert.ok(
        darwinArgvs.some(
            (a) =>
                a[0] === "/usr/bin/stat" &&
                a[1] === "-f" &&
                a[2] === "%d:%i:%Xp:%u:%z:%l" &&
                a[3] === "--",
        ),
    );
    assert.ok(darwinArgvs.some((a) => a[0] === "/bin/mkdir" && a[1] === "-m" && a[2] === "0700"));
    assert.ok(
        darwinArgvs.some(
            (a) => a[0] === "/bin/chmod" && a[1] === "--" && a[2] === "0600" && a.length === 4,
        ),
    );
    assert.ok(darwinArgvs.some((a) => a[0] === "/bin/link" && a.length === 3));
    assert.ok(darwinArgvs.some((a) => a[0] === "/bin/rmdir" && a[1] === "--"));

    if (HOST_POSIX_PLATFORM !== "darwin") {
        const rejectedBsdChmod = await darwinProxyEnv.exec(
            ["/bin/chmod", "0600", "--", join(workspaceDir, darwinUploaded.relativePath)],
            { cwd: workspaceDir },
            BACKGROUND_CONTEXT,
        );

        if (!rejectedBsdChmod.ok) {
            assert.fail("expected non-zero exit result from strict BSD test double");
        }

        assert.notEqual(rejectedBsdChmod.value.exitCode, 0);
    }

    const linuxArgvs: string[][] = [];
    const linuxProxyEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            if (prop === "exec") {
                return (
                    command: string | readonly string[],
                    options: Parameters<ExecutionEnv["exec"]>[1],
                    ctx: Parameters<ExecutionEnv["exec"]>[2],
                ) => {
                    if (Array.isArray(command)) {
                        linuxArgvs.push([...command]);

                        if (HOST_POSIX_PLATFORM === "darwin") {
                            // Translate Linux GNU argv to native BSD equivalents for this test double on macOS.
                            const translated = translateStrictLinuxUploadArgv(command);

                            if (translated === undefined) {
                                return Promise.resolve(ok({ exitCode: 1 }));
                            }

                            return target.exec(translated, options, ctx);
                        }
                    }

                    return target.exec(command, options, ctx);
                };
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
    const linuxAccess = new EnvWorkspaceAccess({
        env: linuxProxyEnv,
        rootPath: workspaceDir,
        platform: "linux",
        allowWrites: { uploadFile: true },
    });
    const linuxUploaded = await linuxAccess.uploadSessionFile({
        sessionId: 13,
        originalName: "linux.txt",
        bytes: Buffer.from("linux ok\n"),
    });

    assert.equal(
        readFileSync(join(workspaceDir, linuxUploaded.relativePath), "utf8"),
        "linux ok\n",
    );
    assert.ok(linuxArgvs.some((a) => a[0] === "id" && a[1] === "-u"));
    assert.ok(
        linuxArgvs.some(
            (a) =>
                a[0] === "stat" && a[1] === "-c" && a[2] === "%d:%i:%f:%u:%s:%h" && a[3] === "--",
        ),
    );
    assert.ok(linuxArgvs.some((a) => a[0] === "mkdir" && a[1] === "-m" && a[2] === "0700"));
    assert.ok(
        linuxArgvs.some(
            (a) => a[0] === "chmod" && a[1] === "--" && a[2] === "0600" && a.length === 4,
        ),
    );
    assert.ok(
        linuxArgvs.some(
            (a) =>
                a[0] === "ln" && a[1] === "-P" && a[2] === "-T" && a[3] === "--" && a.length === 6,
        ),
    );
    assert.ok(linuxArgvs.some((a) => a[0] === "rmdir" && a[1] === "--"));
});

test("EnvWorkspaceAccess.uploadSessionFile & createCancellableRequestBody: deadline/cancel interrupt pending chunk reads without hanging teardown or remote I/O", async () => {
    const outer = makeTempDir("body-cancel");
    const workspaceDir = join(outer, "ws");

    mkdirSync(workspaceDir, { recursive: true });

    let envTouchCount = 0;
    const baseEnv = new NodeExecutionEnv({ cwd: workspaceDir });
    const countingEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown;

            if (typeof value === "function") {
                return (...args: unknown[]) => {
                    envTouchCount += 1;

                    return (value as (...a: unknown[]) => unknown).apply(target, args);
                };
            }

            return value;
        },
    });
    const access = new EnvWorkspaceAccess({
        env: countingEnv,
        rootPath: workspaceDir,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
    });

    // 1. Wall-clock timeout interrupts a paused harmless in-memory generator waiting for the next chunk.
    const timeoutLatch = makeLatch();

    try {
        const pausedGenerator = (async function* () {
            yield Buffer.from("first-chunk\n");
            timeoutLatch.enter();
            await timeoutLatch.wait();
            yield Buffer.from("never-arrives\n");
        })();
        const startedAt = Date.now();

        await assert.rejects(
            () =>
                access.uploadSessionFile(
                    {
                        sessionId: 21,
                        originalName: "stalled.txt",
                        bytes: pausedGenerator,
                    },
                    { timeoutMs: 80 },
                ),
            (error: unknown) => error instanceof WorkspaceAccessError && error.code === "timeout",
        );

        assert.ok(
            Date.now() - startedAt < 2_000,
            "stalled chunk read must time out promptly without hanging on generator cleanup",
        );
        assert.equal(envTouchCount, 0);
        assert.equal(existsSync(join(workspaceDir, REMOTE_UPLOAD_BASE_DIR)), false);
    } finally {
        timeoutLatch.release();
    }

    // 2. Abort signal interrupts a paused custom iterator whose `return()` never settles.
    const abortCtrl = new AbortController();
    const cancelLatch = makeLatch();
    const returnLatch = makeLatch();
    let returnCalled = false;

    try {
        let pulled = 0;
        const stallingCleanupIterable: AsyncIterable<Uint8Array> = {
            [Symbol.asyncIterator]() {
                return {
                    next() {
                        pulled += 1;

                        if (pulled === 1) {
                            return Promise.resolve({
                                value: Buffer.from("chunk-1\n"),
                                done: false,
                            });
                        }

                        cancelLatch.enter();

                        return cancelLatch.wait().then(() => ({
                            value: undefined,
                            done: true,
                        }));
                    },
                    return() {
                        returnCalled = true;

                        return returnLatch.wait().then(() => ({
                            value: undefined,
                            done: true,
                        }));
                    },
                };
            },
        };

        const uploadPromise = access.uploadSessionFile(
            {
                sessionId: 22,
                originalName: "cancelled.txt",
                bytes: stallingCleanupIterable,
            },
            { signal: abortCtrl.signal, timeoutMs: 10_000 },
        );

        await cancelLatch.entered;
        abortCtrl.abort();

        await assert.rejects(
            () => uploadPromise,
            (error: unknown) => error instanceof WorkspaceAccessError && error.code === "aborted",
        );
        assert.equal(returnCalled, true);
        assert.equal(envTouchCount, 0);
    } finally {
        cancelLatch.release();
        returnLatch.release();
    }

    // 3. `createCancellableRequestBody` attaches zero listeners before iteration and detaches/pauses
    //    synchronously on timeout/cancel so unread bytes are not consumed in the background.
    const stream = new PassThrough();
    const fakeRequest = stream as unknown as Parameters<typeof createCancellableRequestBody>[0];
    const body = createCancellableRequestBody(fakeRequest);

    assert.equal(stream.listenerCount("data"), 0);
    assert.equal(stream.listenerCount("end"), 0);

    stream.write(Buffer.from("inert-part-1"));

    await assert.rejects(
        () =>
            access.uploadSessionFile(
                {
                    sessionId: 23,
                    originalName: "stream-timeout.txt",
                    bytes: body,
                },
                { timeoutMs: 80 },
            ),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "timeout",
    );

    assert.equal(stream.listenerCount("data"), 0);
    assert.equal(stream.listenerCount("end"), 0);
    assert.equal(stream.listenerCount("close"), 0);
    assert.equal(stream.isPaused(), true);
    assert.equal(envTouchCount, 0);

    // Subsequent writes after detachment stay unconsumed (no background reading).
    stream.write(Buffer.from("unread-tail"));
    assert.equal(stream.readableLength, Buffer.byteLength("unread-tail"));
    stream.destroy();
});

test("Workspace.uploadRemoteFile: atomic global admission across paused driver gates, slot release on failure/timeout, and delivery-time live authority/generation gates", async () => {
    const outer = makeTempDir("workspace-gates");
    const ws1 = join(outer, "ws1");
    const ws2 = join(outer, "ws2");
    const ws3 = join(outer, "ws3");

    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });
    mkdirSync(ws3, { recursive: true });

    const faux = fauxProvider({
        tokensPerSecond: 2000,
        models: [{ id: "faux-1", input: ["text"] }],
    });

    faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText("ok")])));

    const app = await openApp(faux, join(helpersRoot, "data-rwu-gates"));
    const ownerUser = owner(app);

    const cwd1 = `stub://box${ws1}`;
    const cwd2 = `stub://box${ws2}`;
    const cwd3 = `stub://box${ws3}`;
    const cwdToRoot = new Map<string, string>([
        [cwd1, ws1],
        [cwd2, ws2],
        [cwd3, ws3],
    ]);

    let stubAvailable: string | undefined;
    let stubGeneration = "gen-1";
    let stubUploadEnabled = true;
    let stubRemoteCalls = 0;
    let stubCustomUpload:
        | ((
              cwd: string,
              request: Parameters<NonNullable<WorkspaceAccess["uploadSessionFile"]>>[0],
              options?: Parameters<NonNullable<WorkspaceAccess["uploadSessionFile"]>>[1],
          ) => ReturnType<NonNullable<WorkspaceAccess["uploadSessionFile"]>>)
        | undefined;
    const stubAuditEvents: WorkspaceWriteAuditEvent[] = [];

    const envByCwd = new Map<string, ExecutionEnv>();
    const accessByCwd = new Map<string, EnvWorkspaceAccess>();

    for (const [cwd, root] of cwdToRoot) {
        const nodeEnv = new NodeExecutionEnv({ cwd: root });
        const countingEnv: ExecutionEnv = new Proxy(nodeEnv, {
            get(target, prop) {
                const value = Reflect.get(target, prop, target) as unknown;

                if (typeof value === "function") {
                    return (...args: unknown[]) => {
                        stubRemoteCalls += 1;

                        return (value as (...a: unknown[]) => unknown).apply(target, args);
                    };
                }

                return value;
            },
        });

        envByCwd.set(cwd, countingEnv);
        accessByCwd.set(
            cwd,
            new EnvWorkspaceAccess({
                env: countingEnv,
                rootPath: root,
                platform: HOST_POSIX_PLATFORM,
                allowWrites: { uploadFile: true },
                onWriteAudit: (event) => stubAuditEvents.push(event),
            }),
        );
    }

    const removeStub = app.registerWorkspaceProvider("stub", {
        env: (cwd) => envByCwd.get(cwd) ?? new NodeExecutionEnv({ cwd: ws1 }),
        resolveCwd: async (cwd) => cwd,
        describe: (cwd) => ({
            platform: HOST_POSIX_PLATFORM,
            displayPath: cwdToRoot.get(cwd) ?? ws1,
        }),
        unavailable: () => stubAvailable,
        workspaceGeneration: () => stubGeneration,
        workspaceWriteCapabilities: () =>
            stubUploadEnabled ? { uploadFile: true } : { uploadFile: false },
        workspaceAccess: (cwd): WorkspaceAccess => {
            const real = accessByCwd.get(cwd)!;

            return {
                writeCapabilities: { uploadFile: stubUploadEnabled },
                listDir: (p, o) => real.listDir(p, o),
                listFiles: (o) => real.listFiles(o),
                viewFile: (p, o) => real.viewFile(p, o),
                readFile: (p, o) => real.readFile(p, o),
                gitHead: (o) => real.gitHead(o),
                gitChanges: (o) => real.gitChanges(o),
                gitDiff: (p, o) => real.gitDiff(p, o),
                gitBranches: (o) => real.gitBranches(o),
                uploadSessionFile: (req, opts) => {
                    if (stubCustomUpload !== undefined) {
                        return stubCustomUpload(cwd, req, opts);
                    }

                    return real.uploadSessionFile(req, opts);
                },
            };
        },
    });

    const originalRequireDriver = app.requireDriver.bind(app);
    const latchesToRelease: { release(): void }[] = [];
    const pendingUploads: Promise<unknown>[] = [];

    const trackUpload = <T>(promise: Promise<T>): Promise<T> => {
        pendingUploads.push(promise);

        return promise;
    };

    const trackedLatch = () => {
        const latch = makeLatch();

        latchesToRelease.push(latch);

        return latch;
    };

    try {
        const s1 = await newSession(app, ws1);
        const s2 = await newSession(app, ws2);
        const s3 = await newSession(app, ws3);

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(s1)]!.cwd = cwd1;
            sessions.items[String(s2)]!.cwd = cwd2;
            sessions.items[String(s3)]!.cwd = cwd3;
            (await tx.doc(AgentDoc, s1)).cwd = cwd1;
            (await tx.doc(AgentDoc, s2)).cwd = cwd2;
            (await tx.doc(AgentDoc, s3)).cwd = cwd3;
        }, context);

        // ── Part 1: Atomic global 2-upload admission around paused `await requireDriver` ─────────
        const driverLatch1 = trackedLatch();
        const driverLatch2 = trackedLatch();
        let driverCallsS3 = 0;
        let failDriverS1 = false;

        (
            app as unknown as {
                requireDriver: typeof app.requireDriver;
            }
        ).requireDriver = async (id, user, tx) => {
            if (id === s1) {
                driverLatch1.enter();
                await driverLatch1.wait();

                if (failDriverS1) {
                    throw new HttpError(409, "Take turns is on: take the wheel first.");
                }
            } else if (id === s2) {
                driverLatch2.enter();
                await driverLatch2.wait();
            } else if (id === s3) {
                driverCallsS3 += 1;
            }

            return originalRequireDriver(id, user, tx);
        };

        let s1BodyIterated = false;
        let s1DupBodyIterated = false;
        let s3RejectedBodyIterated = false;

        const bodyWithFlag = (text: string, mark: () => void): AsyncIterable<Uint8Array> => ({
            [Symbol.asyncIterator]() {
                mark();

                let done = false;

                return {
                    next() {
                        if (done) {
                            return Promise.resolve({ value: undefined, done: true });
                        }

                        done = true;

                        return Promise.resolve({ value: Buffer.from(text), done: false });
                    },
                };
            },
        });

        const currentGen = (id: typeof s1): string => {
            const caps = app.workspace.remoteWriteCapabilities(id, ownerUser);

            assert.ok(caps);

            return caps.generation;
        };

        // Start 2 concurrent uploads on distinct sessions/cwds; both pause inside `requireDriver`.
        const upload1 = trackUpload(
            app.workspace.uploadRemoteFile(s1, ownerUser, {
                confirm: true,
                expectedCwd: cwd1,
                expectedGeneration: currentGen(s1),
                originalName: "s1.txt",
                bytes: bodyWithFlag("inert-1\n", () => {
                    s1BodyIterated = true;
                }),
            }),
        );
        const upload2 = trackUpload(
            app.workspace.uploadRemoteFile(s2, ownerUser, {
                confirm: true,
                expectedCwd: cwd2,
                expectedGeneration: currentGen(s2),
                originalName: "s2.txt",
                bytes: Buffer.from("inert-2\n"),
            }),
        );

        await Promise.all([driverLatch1.entered, driverLatch2.entered]);
        assert.equal(app.workspace.hasRemoteMutationInFlight(s1), true);
        assert.equal(app.workspace.hasRemoteMutationInFlight(s2), true);
        assert.equal(stubRemoteCalls, 0);

        // Same session while paused -> 409 per-session exclusion before reading body or remote I/O.
        await assert.rejects(
            () =>
                app.workspace.uploadRemoteFile(s1, ownerUser, {
                    confirm: true,
                    expectedCwd: cwd1,
                    expectedGeneration: currentGen(s1),
                    originalName: "s1-dup.txt",
                    bytes: bodyWithFlag("dup\n", () => {
                        s1DupBodyIterated = true;
                    }),
                }),
            (error: unknown) => error instanceof HttpError && error.status === 409,
        );
        assert.equal(s1DupBodyIterated, false);

        // 3rd distinct session while 2 slots are held at `requireDriver` -> 503 IMMEDIATELY,
        // before calling `requireDriver`, before reading body, and before contacting remote!
        await assert.rejects(
            () =>
                app.workspace.uploadRemoteFile(s3, ownerUser, {
                    confirm: true,
                    expectedCwd: cwd3,
                    expectedGeneration: currentGen(s3),
                    originalName: "s3-overcap.txt",
                    bytes: bodyWithFlag("overcap\n", () => {
                        s3RejectedBodyIterated = true;
                    }),
                }),
            (error: unknown) => error instanceof HttpError && error.status === 503,
        );
        assert.equal(driverCallsS3, 0);
        assert.equal(s3RejectedBodyIterated, false);
        assert.equal(stubRemoteCalls, 0);

        // Fail s1's driver gate -> must release its global slot and session lock in `finally`!
        failDriverS1 = true;
        driverLatch1.release();

        await assert.rejects(
            () => upload1,
            (error: unknown) => error instanceof HttpError && error.status === 409,
        );
        assert.equal(s1BodyIterated, false);
        assert.equal(app.workspace.hasRemoteMutationInFlight(s1), false);

        // With s1 released (only s2 still paused holding 1/2 slots), s3 is now admitted and succeeds!
        const res3 = await app.workspace.uploadRemoteFile(s3, ownerUser, {
            confirm: true,
            expectedCwd: cwd3,
            expectedGeneration: currentGen(s3),
            originalName: "s3-ok.txt",
            bytes: Buffer.from("inert-3\n"),
        });

        assert.equal(res3.size, Buffer.byteLength("inert-3\n"));
        assert.equal(driverCallsS3, 1);

        // Release s2 -> completes cleanly and frees all slots/locks.
        driverLatch2.release();
        const res2 = await upload2;

        assert.equal(res2.size, Buffer.byteLength("inert-2\n"));
        assert.equal(app.workspace.hasRemoteMutationInFlight(s2), false);
        assert.equal(app.workspace.hasRemoteMutationInFlight(s3), false);

        // Restore real `requireDriver` for Parts 2 & 3.
        (
            app as unknown as {
                requireDriver: typeof app.requireDriver;
            }
        ).requireDriver = originalRequireDriver;

        // ── Part 2: Paused harmless in-memory iterator expires via deadline and releases lock/slot ─
        stubRemoteCalls = 0;
        const stalledIterLatch = trackedLatch();
        const stalledIter = (async function* () {
            yield Buffer.from("partial-inert\n");
            stalledIterLatch.enter();
            await stalledIterLatch.wait();
            yield Buffer.from("never\n");
        })();

        await assert.rejects(
            () =>
                app.workspace.uploadRemoteFile(s1, ownerUser, {
                    confirm: true,
                    expectedCwd: cwd1,
                    expectedGeneration: currentGen(s1),
                    originalName: "stalled-ws.txt",
                    bytes: stalledIter,
                    timeoutMs: 80,
                }),
            (error: unknown) => error instanceof HttpError && error.status === 504,
        );
        assert.equal(stubRemoteCalls, 0);
        assert.equal(app.workspace.hasRemoteMutationInFlight(s1), false);

        // Subsequent authorized upload on the same session succeeds cleanly.
        const afterTimeout = await app.workspace.uploadRemoteFile(s1, ownerUser, {
            confirm: true,
            expectedCwd: cwd1,
            expectedGeneration: currentGen(s1),
            originalName: "after-timeout.txt",
            bytes: Buffer.from("recovered\n"),
        });

        assert.equal(afterTimeout.size, Buffer.byteLength("recovered\n"));

        // ── Part 3: Delivery-time live authority/generation gates & unknown_outcome preservation ─
        // 3a. Machine disabled after dispatch before delivery -> 409, result withheld, nonsecret audit.
        stubAuditEvents.length = 0;
        const disableLatch = trackedLatch();

        stubCustomUpload = async (_cwd, req) => {
            req.beforePublish?.();
            stubAuditEvents.push({
                operation: "upload-file",
                subject: `.pi-pocket-uploads/session-${req.sessionId}/upload-stub-1.txt`,
                ok: true,
                detail: "bytes=12 outcome=published",
            });
            disableLatch.enter();
            await disableLatch.wait();

            return {
                relativePath: `.pi-pocket-uploads/session-${req.sessionId}/upload-stub-1.txt`,
                folder: `.pi-pocket-uploads/session-${req.sessionId}`,
                fileName: "upload-stub-1.txt",
                originalLabel: "secret-delivery.txt",
                size: 12,
                sha256: sha256Hex("SECRET_BODY\n"),
            };
        };

        const disabledDelivery = trackUpload(
            app.workspace.uploadRemoteFile(s1, ownerUser, {
                confirm: true,
                expectedCwd: cwd1,
                expectedGeneration: currentGen(s1),
                originalName: "SECRET_CLIENT_NAME.txt",
                bytes: Buffer.from("SECRET_BODY\n"),
            }),
        );

        await disableLatch.entered;
        stubAvailable = 'Remote machine "box" is turned off.';
        disableLatch.release();

        await assert.rejects(
            () => disabledDelivery,
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 409 &&
                !error.message.includes("upload-stub-1.txt") &&
                !error.message.includes("SECRET_BODY"),
        );
        assert.equal(stubAuditEvents.length, 1);
        assert.ok(!JSON.stringify(stubAuditEvents[0]).includes("SECRET_BODY"));
        assert.ok(!JSON.stringify(stubAuditEvents[0]).includes("SECRET_CLIENT_NAME"));
        assert.ok(!JSON.stringify(stubAuditEvents[0]).includes(ws1));

        // 3b. Generation change after dispatch before delivery -> 409, result withheld.
        stubAvailable = undefined;
        const genLatch = trackedLatch();

        stubCustomUpload = async (_cwd, req) => {
            req.beforePublish?.();
            genLatch.enter();
            await genLatch.wait();

            return {
                relativePath: `.pi-pocket-uploads/session-${req.sessionId}/upload-stub-2.txt`,
                folder: `.pi-pocket-uploads/session-${req.sessionId}`,
                fileName: "upload-stub-2.txt",
                originalLabel: "gen.txt",
                size: 5,
                sha256: sha256Hex("hello"),
            };
        };

        const genDelivery = trackUpload(
            app.workspace.uploadRemoteFile(s1, ownerUser, {
                confirm: true,
                expectedCwd: cwd1,
                expectedGeneration: currentGen(s1),
                originalName: "gen.txt",
                bytes: Buffer.from("hello"),
            }),
        );

        await genLatch.entered;
        stubGeneration = "gen-2";
        genLatch.release();

        await assert.rejects(
            () => genDelivery,
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 409 &&
                !error.message.includes("upload-stub-2.txt"),
        );

        // 3c. Owner demotion/removal after dispatch before delivery -> 403, result withheld.
        const tempOwner = app.config.addUser("TempDeliveryOwner", "owner");
        const demoteLatch = trackedLatch();

        stubCustomUpload = async (_cwd, req) => {
            req.beforePublish?.();
            demoteLatch.enter();
            await demoteLatch.wait();

            return {
                relativePath: `.pi-pocket-uploads/session-${req.sessionId}/upload-stub-3.txt`,
                folder: `.pi-pocket-uploads/session-${req.sessionId}`,
                fileName: "upload-stub-3.txt",
                originalLabel: "demote.txt",
                size: 5,
                sha256: sha256Hex("hello"),
            };
        };

        const demotedDelivery = trackUpload(
            app.workspace.uploadRemoteFile(s1, tempOwner.user, {
                confirm: true,
                expectedCwd: cwd1,
                expectedGeneration: currentGen(s1),
                originalName: "demote.txt",
                bytes: Buffer.from("hello"),
            }),
        );

        await demoteLatch.entered;
        (app.config.userById(tempOwner.user.id) as { role: string }).role = "guest";
        app.config.removeUser(tempOwner.user.id);
        demoteLatch.release();

        await assert.rejects(
            () => demotedDelivery,
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 403 &&
                !error.message.includes("upload-stub-3.txt"),
        );

        // 3d. Session cwd moved after dispatch before delivery -> 409, result withheld.
        const moveLatch = trackedLatch();

        stubCustomUpload = async (_cwd, req) => {
            req.beforePublish?.();
            moveLatch.enter();
            await moveLatch.wait();

            return {
                relativePath: `.pi-pocket-uploads/session-${req.sessionId}/upload-stub-4.txt`,
                folder: `.pi-pocket-uploads/session-${req.sessionId}`,
                fileName: "upload-stub-4.txt",
                originalLabel: "moved.txt",
                size: 5,
                sha256: sha256Hex("hello"),
            };
        };

        const movedDelivery = trackUpload(
            app.workspace.uploadRemoteFile(s1, ownerUser, {
                confirm: true,
                expectedCwd: cwd1,
                expectedGeneration: currentGen(s1),
                originalName: "moved.txt",
                bytes: Buffer.from("hello"),
            }),
        );

        await moveLatch.entered;
        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(s1)]!.cwd = cwd2;
            (await tx.doc(AgentDoc, s1)).cwd = cwd2;
        }, context);
        moveLatch.release();

        await assert.rejects(
            () => movedDelivery,
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 409 &&
                !error.message.includes("upload-stub-4.txt"),
        );

        // 3e. Still-authorized owner loses transport during/after publish -> 503 unknown_outcome,
        //     zero automatic retry, zero raw provider/path/content diagnostics, nonsecret audit.
        let unknownOutcomeCalls = 0;

        stubAuditEvents.length = 0;

        stubCustomUpload = async (_cwd, req) => {
            unknownOutcomeCalls += 1;
            req.beforePublish?.();
            stubAuditEvents.push({
                operation: "upload-file",
                subject: `.pi-pocket-uploads/session-${req.sessionId}/upload-stub-5.txt`,
                ok: false,
                detail: "bytes=9 outcome=unknown_outcome",
            });

            throw new WorkspaceAccessError(
                "unknown_outcome",
                `RAW_PROVIDER_DIAGNOSTIC ${ws2}/secret SECRET_CONTENT`,
            );
        };

        await assert.rejects(
            () =>
                app.workspace.uploadRemoteFile(s2, ownerUser, {
                    confirm: true,
                    expectedCwd: cwd2,
                    expectedGeneration: currentGen(s2),
                    originalName: "drop-stub.txt",
                    bytes: Buffer.from("inert-9b\n"),
                }),
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 503 &&
                /Outcome is unknown/i.test(error.message) &&
                !error.message.includes("RAW_PROVIDER_DIAGNOSTIC") &&
                !error.message.includes(ws2) &&
                !error.message.includes("SECRET_CONTENT"),
        );
        assert.equal(unknownOutcomeCalls, 1);
        assert.equal(stubAuditEvents.length, 1);
        assert.equal(stubAuditEvents[0]!.ok, false);
        assert.match(stubAuditEvents[0]!.detail ?? "", /outcome=unknown_outcome/);
        assert.ok(!JSON.stringify(stubAuditEvents[0]).includes("RAW_PROVIDER_DIAGNOSTIC"));
        assert.ok(!JSON.stringify(stubAuditEvents[0]).includes("SECRET_CONTENT"));
        assert.ok(!JSON.stringify(stubAuditEvents[0]).includes(ws2));
        assert.equal(app.workspace.hasRemoteMutationInFlight(s2), false);
    } finally {
        (
            app as unknown as {
                requireDriver: typeof app.requireDriver;
            }
        ).requireDriver = originalRequireDriver;

        for (const latch of latchesToRelease) {
            latch.release();
        }

        await Promise.allSettled(pendingUploads);
        removeStub();
        await app.close();
    }
});

test(
    "real loopback sshd: explicit owner remote upload, nonsecret audit, zero-touch denial matrix, size/generation/owner-loss/cancel/replay, and M2 model-only + local upload preservation",
    { skip: sshdSkip ?? false },
    async () => {
        assert.ok(fixture);

        const outer = makeTempDir("sshd-e2e");
        const remoteDir = join(outer, "remote-ws");
        const localDir = join(outer, "local-ws");

        mkdirSync(remoteDir, { recursive: true });
        mkdirSync(localDir, { recursive: true });

        const faux = fauxProvider({
            tokensPerSecond: 2000,
            models: [{ id: "faux-1", input: ["text", "image"] }],
        });

        faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage([fauxText("ok")])));

        const app = await openApp(faux, join(helpersRoot, "data-rwu-sshd"));
        const runtime = createRemoteMachinesRuntime({
            dataDir: app.dataDir,
            redactHidden: (text, conversationId) => app.hidden.replace(text, conversationId),
            cwdOf: (conversationId) => app.cwdOf(conversationId),
        });
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);

        let roAccessCalls = 0;
        const removeRo = app.registerWorkspaceProvider("ro", {
            env: () => new NodeExecutionEnv({ cwd: remoteDir }),
            resolveCwd: async (cwd) => cwd,
            describe: () => ({ platform: HOST_POSIX_PLATFORM, displayPath: remoteDir }),
            workspaceGeneration: () => "ro-gen-1",
            workspaceWriteCapabilities: () => ({ revertChange: true, uploadFile: false }),
            workspaceAccess: (): WorkspaceAccess => {
                roAccessCalls += 1;

                return new EnvWorkspaceAccess({
                    env: new NodeExecutionEnv({ cwd: remoteDir }),
                    rootPath: remoteDir,
                    platform: HOST_POSIX_PLATFORM,
                    allowWrites: { revertChange: true },
                });
            },
        });

        const http = await startHttpServer(app);

        try {
            // Register loopback POSIX machine + Windows machine.
            await runtime.registry.add({
                id: "box",
                name: "Loopback Box",
                mode: "managed",
                host: "127.0.0.1",
                port: fixture.port,
                user: currentUser,
                identityFile: fixture.userKeyFile,
            });
            await runtime.registry.add({
                id: "winbox",
                name: "Windows Box",
                mode: "managed",
                host: "127.0.0.1",
                port: fixture.port,
                user: currentUser,
                identityFile: fixture.userKeyFile,
            });
            runtime.sync();

            const conns = runtime.connections()!;
            const scannedBox = await conns.scanHostKey("box");

            await conns.acceptHostKey("box", scannedBox.lines);
            const scannedWin = await conns.scanHostKey("winbox");

            await conns.acceptHostKey("winbox", scannedWin.lines);
            runtime.invalidateKnownHosts();

            await runtime.registry.setPlatform("box", {
                platform: HOST_POSIX_PLATFORM,
                arch: process.arch === "arm64" ? "arm64" : "x64",
                home: fixture.home,
            });
            await runtime.registry.setPlatform("winbox", {
                platform: "win32",
                arch: "x64",
                home: "C:\\Users\\alice",
            });
            runtime.sync();

            const ownerUser = owner(app);
            const guest = app.config.addUser("Guest", "guest");
            const viewer = app.config.addUser("Viewer", "viewer");

            const sshId = await newSession(app, remoteDir);
            const sshCwd = `ssh://box${remoteDir}`;

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(sshId)]!.cwd = sshCwd;
                (await tx.doc(AgentDoc, sshId)).cwd = sshCwd;
                (await tx.doc(AgentDoc, sshId)).model = VISION_MODEL;
            }, context);
            const scoped = app.config.addUser("Scoped", "owner", [String(sshId)]);

            const peerId = await newSession(app, remoteDir);

            await app.harness.commit(async (tx) => {
                const doc = await tx.doc(SessionsDoc);

                doc.items[String(peerId)] = {
                    ...doc.items[String(peerId)]!,
                    cwd: sshCwd,
                    peerOrigin: { linkId: "link-1", principalId: "peer-1" },
                };
                (await tx.doc(AgentDoc, peerId)).cwd = sshCwd;
            }, context);

            const winId = await newSession(app, remoteDir);

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(winId)]!.cwd = "ssh://winbox/C:/repo";
                (await tx.doc(AgentDoc, winId)).cwd = "ssh://winbox/C:/repo";
            }, context);

            const roId = await newSession(app, remoteDir);

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(roId)]!.cwd = `ro://box${remoteDir}`;
                (await tx.doc(AgentDoc, roId)).cwd = `ro://box${remoteDir}`;
            }, context);

            const localId = await newSession(app, localDir);

            const postRemoteUpload = (
                id: typeof sshId,
                token: string,
                query: string,
                body: Buffer | string,
                extraHeaders: Record<string, string> = {},
            ) =>
                fetch(`${http.baseUrl}/api/c/${id}/remote-upload?${query}`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${token}`,
                        "x-pocket": "1",
                        "content-type": "application/octet-stream",
                        ...extraHeaders,
                    },
                    body: typeof body === "string" ? body : new Uint8Array(body),
                });

            // 1. Capabilities advertised ONLY to live unscoped owner on eligible POSIX SSH session.
            const ownerCaps = app.workspace.remoteWriteCapabilities(sshId, ownerUser);

            assert.ok(ownerCaps);
            assert.equal(ownerCaps.uploadFile, true);
            assert.equal(app.workspace.remoteWriteCapabilities(sshId, guest.user), undefined);
            assert.equal(app.workspace.remoteWriteCapabilities(sshId, viewer.user), undefined);
            assert.equal(app.workspace.remoteWriteCapabilities(sshId, scoped.user), undefined);
            assert.equal(app.workspace.remoteWriteCapabilities(peerId, ownerUser), undefined);
            assert.equal(app.workspace.remoteWriteCapabilities(winId, ownerUser), undefined);
            assert.equal(app.workspace.remoteWriteCapabilities(roId, ownerUser)?.uploadFile, false);

            // Also verify Room push delivers `workspaceWrite.uploadFile` only to owner.
            const ownerTab = fakeTab(sshId, ownerUser);
            const guestTab = fakeTab(sshId, guest.user);

            await app.attach(ownerTab.client);
            await app.attach(guestTab.client);

            try {
                await until(
                    () => ownerTab.field("workspaceWrite") !== null,
                    "owner receives workspaceWrite",
                    10_000,
                );
                const ownerWrite = ownerTab.field("workspaceWrite") as {
                    revertChange?: boolean;
                    switchLocalBranch?: boolean;
                    uploadFile?: boolean;
                } | null;

                assert.equal(ownerWrite?.uploadFile, true);
                assert.equal(guestTab.field("workspaceWrite") ?? null, null);
            } finally {
                app.detach(ownerTab.client);
                app.detach(guestTab.client);
            }

            // 2. Zero-touch denial matrix BEFORE any positive upload (confirming `.pi-pocket-uploads` is never created!).
            const validQuery = `confirm=1&cwd=${encodeURIComponent(sshCwd)}&generation=${encodeURIComponent(ownerCaps.generation)}&name=${encodeURIComponent("denied.txt")}`;

            assert.equal((await postRemoteUpload(sshId, guest.token, validQuery, "x")).status, 403);
            assert.equal(
                (await postRemoteUpload(sshId, viewer.token, validQuery, "x")).status,
                403,
            );
            assert.equal(
                (await postRemoteUpload(sshId, scoped.token, validQuery, "x")).status,
                403,
            );
            assert.equal(
                (await postRemoteUpload(peerId, app.config.ownerToken, validQuery, "x")).status,
                403,
            );
            assert.equal(
                (
                    await postRemoteUpload(
                        sshId,
                        app.config.ownerToken,
                        `cwd=${encodeURIComponent(sshCwd)}&generation=${encodeURIComponent(ownerCaps.generation)}&name=noconfirm.txt`,
                        "x",
                    )
                ).status,
                400,
            );
            assert.equal(
                (
                    await postRemoteUpload(
                        winId,
                        app.config.ownerToken,
                        `confirm=1&cwd=${encodeURIComponent("ssh://winbox/C:/repo")}&generation=x&name=win.txt`,
                        "x",
                    )
                ).status,
                400,
            );
            assert.equal(
                (
                    await postRemoteUpload(
                        roId,
                        app.config.ownerToken,
                        `confirm=1&cwd=${encodeURIComponent(`ro://box${remoteDir}`)}&generation=x&name=ro.txt`,
                        "x",
                    )
                ).status,
                400,
            );
            assert.equal(roAccessCalls, 0);
            assert.equal(
                (await postRemoteUpload(localId, app.config.ownerToken, validQuery, "x")).status,
                400,
            );

            // Wrong cwd & stale generation -> 409, zero remote touch.
            assert.equal(
                (
                    await postRemoteUpload(
                        sshId,
                        app.config.ownerToken,
                        `confirm=1&cwd=${encodeURIComponent("ssh://box/other")}&generation=${encodeURIComponent(ownerCaps.generation)}&name=x.txt`,
                        "x",
                    )
                ).status,
                409,
            );
            assert.equal(
                (
                    await postRemoteUpload(
                        sshId,
                        app.config.ownerToken,
                        `confirm=1&cwd=${encodeURIComponent(sshCwd)}&generation=stale-gen&name=x.txt`,
                        "x",
                    )
                ).status,
                409,
            );

            // Non-driver (take turns on, guest driving) -> 409, zero remote touch.
            await app.harness.commit(async (tx) => {
                const turns = await tx.doc(TurnsDoc, sshId);

                turns.on = true;
                turns.driver = guest.user.id;
            }, context);
            assert.equal(
                (await postRemoteUpload(sshId, app.config.ownerToken, validQuery, "x")).status,
                409,
            );
            await app.harness.commit(async (tx) => {
                const turns = await tx.doc(TurnsDoc, sshId);

                turns.on = false;
                turns.driver = undefined;
            }, context);

            // Busy session (running `!` shell command on remote) -> 409, zero remote upload touch.
            const startedShell = await app.shell.start(sshId, ownerUser, {
                command: "sleep 10",
                context: false,
                requestId: "req-busy-shell-upload-check",
            });

            try {
                await until(
                    () => app.shell.hasRunning(sshId),
                    "remote shell command is running",
                    10_000,
                );
                assert.equal(
                    (await postRemoteUpload(sshId, app.config.ownerToken, validQuery, "x")).status,
                    409,
                );
            } finally {
                await app.shell.stop(sshId, ownerUser, startedShell.taskId);
                await until(
                    () => !app.shell.hasRunning(sshId),
                    "remote shell command stopped",
                    10_000,
                );
            }

            // Agent isolation: no registered extension tool exposes remote-upload capability.
            const allTools = (await app.extensions(ownerUser)).modules.flatMap((mod) =>
                mod.extensions.flatMap((ext) => ext.tools),
            );

            assert.equal(
                allTools.some((name) => /remote.?upload|upload.?remote/i.test(name)),
                false,
            );

            // Early Content-Length > 10 MiB refusal BEFORE reading body, zero remote touch!
            const earlyBig = await new Promise<{ status: number; bodySent: boolean }>(
                (resolve, reject) => {
                    const req = httpRequest(
                        `${http.baseUrl}/api/c/${sshId}/remote-upload?${validQuery}`,
                        {
                            method: "POST",
                            headers: {
                                authorization: `Bearer ${app.config.ownerToken}`,
                                "x-pocket": "1",
                                "content-length": String(REMOTE_UPLOAD_MAX_BYTES + 1),
                            },
                        },
                        (res) => {
                            res.resume();
                            res.on("end", () => {
                                clearTimeout(timer);
                                req.destroy();
                                resolve({ status: res.statusCode ?? 0, bodySent: false });
                            });
                        },
                    );
                    const timer = setTimeout(() => {
                        req.destroy();
                        reject(new Error("early 413 timed out"));
                    }, 10_000);

                    timer.unref();
                    req.on("error", () => {});
                    // Send only headers / tiny chunk; server rejects 413 immediately from Content-Length.
                    req.write(Buffer.alloc(16));
                    req.on("close", () => {});
                },
            );

            assert.equal(earlyBig.status, 413);

            // Streaming body > 10 MiB without Content-Length -> 413, zero remote touch.
            const overStream = await postRemoteUpload(
                sshId,
                app.config.ownerToken,
                validQuery,
                Buffer.alloc(REMOTE_UPLOAD_MAX_BYTES + 1024, 0x61),
            );

            assert.equal(overStream.status, 413);

            // Nothing was created on remote during all denials!
            assert.equal(existsSync(join(remoteDir, REMOTE_UPLOAD_BASE_DIR)), false);

            // 3. M2 model-only image upload stays on server and NEVER touches remote folder!
            const m2ImageRes = await fetch(`${http.baseUrl}/api/c/${sshId}/upload?name=photo.png`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "image/png",
                },
                body: new Uint8Array(PNG_1X1),
            });

            assert.equal(m2ImageRes.status, 200);
            assert.equal(existsSync(join(remoteDir, REMOTE_UPLOAD_BASE_DIR)), false);

            // M2 rejects non-image on `/upload` with 400 and writes nothing remotely.
            const m2TextRes = await fetch(`${http.baseUrl}/api/c/${sshId}/upload?name=notes.txt`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "text/plain",
                },
                body: "not an image",
            });

            assert.equal(m2TextRes.status, 400);
            assert.equal(existsSync(join(remoteDir, REMOTE_UPLOAD_BASE_DIR)), false);

            // Local `/upload` remains completely preserved.
            const localUploadRes = await fetch(
                `${http.baseUrl}/api/c/${localId}/upload?name=local.txt`,
                {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${app.config.ownerToken}`,
                        "x-pocket": "1",
                        "content-type": "text/plain",
                    },
                    body: "local upload works",
                },
            );

            assert.equal(localUploadRes.status, 200);

            // Snapshot IssuedUploadsDoc & transcript entry count before explicit remote upload.
            const issuedBefore = Object.keys(
                (await app.harness.snapshot(IssuedUploadsDoc, sshId, context))?.files ?? {},
            );
            const entriesBefore = (await app.transcripts.history(sshId, Number.MAX_SAFE_INTEGER))
                .entries.length;

            // 4. Positive explicit owner remote upload over real loopback sshd!
            const secretMarker = "SUPER_SECRET_HIDDEN_VAL_998877";
            const unhide = app.hidden.add({
                label: "test-secret",
                value: secretMarker,
                conversationId: sshId,
            });

            try {
                const payload = Buffer.from(`inert remote data\n${secretMarker}\n`);
                const uploadRes = await postRemoteUpload(
                    sshId,
                    app.config.ownerToken,
                    `confirm=1&cwd=${encodeURIComponent(sshCwd)}&generation=${encodeURIComponent(ownerCaps.generation)}&name=${encodeURIComponent(`../../${secretMarker}-$(id).txt`)}`,
                    payload,
                );

                assert.equal(uploadRes.status, 200);
                const uploaded = (await uploadRes.json()) as {
                    relativePath: string;
                    folder: string;
                    fileName: string;
                    originalLabel: string;
                    size: number;
                    sha256: string;
                };

                assert.equal(uploaded.folder, `${REMOTE_UPLOAD_BASE_DIR}/session-${sshId}`);
                assert.match(uploaded.fileName, /^upload-[a-z0-9]+-[a-f0-9]+\.txt$/);
                assert.equal(uploaded.size, payload.byteLength);
                assert.equal(uploaded.sha256, sha256Hex(payload));

                const remoteFile = join(remoteDir, uploaded.relativePath);

                assert.deepEqual(readFileSync(remoteFile), payload);
                assert.equal(lstatSync(remoteFile).mode & 0o7777, 0o0600);
                assert.equal(
                    lstatSync(join(remoteDir, REMOTE_UPLOAD_BASE_DIR)).mode & 0o7777,
                    0o0700,
                );
                assert.equal(lstatSync(join(remoteDir, uploaded.folder)).mode & 0o7777, 0o0700);
                assert.equal(
                    readdirSync(join(remoteDir, uploaded.folder)).some((e) =>
                        e.startsWith(".staging-"),
                    ),
                    false,
                );

                // No IssuedUploadsDoc widening, no implicit model input / transcript entry!
                const issuedAfter = Object.keys(
                    (await app.harness.snapshot(IssuedUploadsDoc, sshId, context))?.files ?? {},
                );
                const entriesAfter = (await app.transcripts.history(sshId, Number.MAX_SAFE_INTEGER))
                    .entries.length;

                assert.deepEqual(issuedAfter, issuedBefore);
                assert.equal(entriesAfter, entriesBefore);

                // Audit log contains ONLY nonsecret summary metadata (no secret content, no raw untrusted filename, no server path).
                await runtime.audit.drain();
                const auditRecords = await runtime.audit.read({ machine: "box", limit: 20 });
                const uploadAudit = auditRecords.find((r) =>
                    r.subject?.startsWith("upload-file: "),
                );

                assert.ok(uploadAudit);
                assert.equal(uploadAudit.subject, `upload-file: ${uploaded.relativePath}`);
                assert.equal(uploadAudit.exitCode, 0);
                assert.equal(uploadAudit.detail, `bytes=${payload.byteLength} outcome=published`);
                const rawAuditFile = readFileSync(runtime.audit.file, "utf8");

                assert.ok(!rawAuditFile.includes(secretMarker));
                assert.ok(!rawAuditFile.includes(app.dataDir));

                // 5. Replay of the exact same confirmed request creates a NEW unique file and never overwrites the first.
                const replayRes = await postRemoteUpload(
                    sshId,
                    app.config.ownerToken,
                    `confirm=1&cwd=${encodeURIComponent(sshCwd)}&generation=${encodeURIComponent(ownerCaps.generation)}&name=replay.txt`,
                    Buffer.from("second inert payload\n"),
                );

                assert.equal(replayRes.status, 200);
                const replayed = (await replayRes.json()) as {
                    relativePath: string;
                    fileName: string;
                };

                assert.notEqual(replayed.fileName, uploaded.fileName);
                assert.deepEqual(readFileSync(remoteFile), payload);
                assert.equal(
                    readFileSync(join(remoteDir, replayed.relativePath), "utf8"),
                    "second inert payload\n",
                );

                // 6. Client disconnect mid-body publishes nothing.
                const beforeDisconnectFiles = readdirSync(join(remoteDir, uploaded.folder)).sort();

                await new Promise<void>((resolve) => {
                    const req = httpRequest(
                        `${http.baseUrl}/api/c/${sshId}/remote-upload?${validQuery}`,
                        {
                            method: "POST",
                            headers: {
                                authorization: `Bearer ${app.config.ownerToken}`,
                                "x-pocket": "1",
                                "content-length": "1024",
                            },
                        },
                    );

                    req.on("error", () => resolve());
                    req.on("close", () => resolve());
                    req.write("partial-bytes");
                    setTimeout(() => req.destroy(), 40);
                });
                await new Promise((r) => setTimeout(r, 150));
                assert.deepEqual(
                    readdirSync(join(remoteDir, uploaded.folder)).sort(),
                    beforeDisconnectFiles,
                );

                // 7. Machine generation change invalidates old generation cleanly (409).
                await runtime.registry.update("box", {
                    name: "Loopback Box Renamed",
                    enabled: false,
                });
                await runtime.registry.update("box", { enabled: true });
                runtime.sync();
                const newCaps = app.workspace.remoteWriteCapabilities(sshId, ownerUser);

                assert.ok(newCaps);
                assert.notEqual(newCaps.generation, ownerCaps.generation);
                assert.equal(
                    (await postRemoteUpload(sshId, app.config.ownerToken, validQuery, "stale"))
                        .status,
                    409,
                );

                // 8. Mid-request concurrency lock (2nd concurrent upload rejected 409) & mid-request owner/machine loss before publish.
                const filesBeforeMidLoss = readdirSync(join(remoteDir, uploaded.folder)).sort();
                const latch = makeLatch();

                try {
                    const slowChunks = (async function* () {
                        yield Buffer.from("part-1\n");
                        latch.enter();
                        await latch.wait();
                        yield Buffer.from("part-2\n");
                    })();

                    const inFlightUpload = app.workspace.uploadRemoteFile(sshId, ownerUser, {
                        confirm: true,
                        expectedCwd: sshCwd,
                        expectedGeneration: newCaps.generation,
                        originalName: "slow.txt",
                        bytes: slowChunks,
                    });

                    await latch.entered;
                    assert.equal(app.workspace.hasRemoteMutationInFlight(sshId), true);

                    // Simultaneous second upload on same session/cwd is rejected with 409 immediately.
                    await assert.rejects(
                        () =>
                            app.workspace.uploadRemoteFile(sshId, ownerUser, {
                                confirm: true,
                                expectedCwd: sshCwd,
                                expectedGeneration: newCaps.generation,
                                originalName: "second.txt",
                                bytes: Buffer.from("nope"),
                            }),
                        (error: unknown) =>
                            typeof error === "object" &&
                            error !== null &&
                            "status" in error &&
                            (error as { status: number }).status === 409,
                    );

                    // Disable machine before body finishes -> rejected 409 before publishing!
                    await runtime.registry.update("box", { enabled: false });
                    runtime.sync();
                    latch.release();

                    await assert.rejects(
                        () => inFlightUpload,
                        (error: unknown) =>
                            typeof error === "object" &&
                            error !== null &&
                            "status" in error &&
                            (error as { status: number }).status === 409,
                    );
                    assert.equal(app.workspace.hasRemoteMutationInFlight(sshId), false);
                    assert.deepEqual(
                        readdirSync(join(remoteDir, uploaded.folder)).sort(),
                        filesBeforeMidLoss,
                    );
                } finally {
                    latch.release();
                }

                // 9. Owner role loss mid-request before publish -> rejected 403, zero published file.
                await runtime.registry.update("box", { enabled: true });
                runtime.sync();
                const secondOwner = app.config.addUser("TempOwner", "owner");
                const capsForOwnerLoss = app.workspace.remoteWriteCapabilities(
                    sshId,
                    secondOwner.user,
                )!;
                const ownerLatch = makeLatch();

                try {
                    const ownerSlowChunks = (async function* () {
                        yield Buffer.from("owner-check\n");
                        ownerLatch.enter();
                        await ownerLatch.wait();
                    })();
                    const ownerLossUpload = app.workspace.uploadRemoteFile(
                        sshId,
                        secondOwner.user,
                        {
                            confirm: true,
                            expectedCwd: sshCwd,
                            expectedGeneration: capsForOwnerLoss.generation,
                            originalName: "owner-loss.txt",
                            bytes: ownerSlowChunks,
                        },
                    );

                    await ownerLatch.entered;
                    // Simulate live owner-role revocation while the upload stream is in flight.
                    (app.config.userById(secondOwner.user.id) as { role: string }).role = "guest";
                    app.config.removeUser(secondOwner.user.id);
                    ownerLatch.release();

                    await assert.rejects(
                        () => ownerLossUpload,
                        (error: unknown) =>
                            typeof error === "object" &&
                            error !== null &&
                            "status" in error &&
                            (error as { status: number }).status === 403,
                    );
                    assert.deepEqual(
                        readdirSync(join(remoteDir, uploaded.folder)).sort(),
                        filesBeforeMidLoss,
                    );
                } finally {
                    ownerLatch.release();
                }
            } finally {
                unhide();
            }
        } finally {
            removeRo();
            removeSsh();
            runtime.close();
            await http.close();
            await app.close();
        }
    },
);

test("Workspace.uploadRemoteFile: shared remote folder idle guard blocks sibling Pi/shell work (pre-dispatch, locked recheck, and normalized aliases) while preserving unrelated folders and machines", async () => {
    const outer = makeTempDir("shared-idle-upload");
    const wsMain = join(outer, "ws-main");
    const wsOther = join(outer, "ws-other");

    mkdirSync(wsMain, { recursive: true });
    mkdirSync(wsOther, { recursive: true });

    const latchesToRelease: { release(): void }[] = [];

    const trackedLatch = () => {
        const latch = makeLatch();

        latchesToRelease.push(latch);

        return latch;
    };

    const waitLatchOrAbort = (
        latch: ReturnType<typeof makeLatch>,
        signal?: AbortSignal,
    ): Promise<void> => {
        if (signal?.aborted) {
            return Promise.resolve();
        }

        return new Promise<void>((resolve) => {
            const done = () => resolve();

            signal?.addEventListener("abort", done, { once: true });
            void latch.wait().then(() => {
                signal?.removeEventListener("abort", done);
                resolve();
            });
        });
    };

    let activePiLatch: ReturnType<typeof makeLatch> | undefined;
    const faux = scriptedModel(async (reqCtx, options) => {
        const { text } = lastText(reqCtx as never);

        if (text.includes("hold-pi") && activePiLatch !== undefined) {
            const latch = activePiLatch;

            latch.enter();
            await waitLatchOrAbort(
                latch,
                (options as { signal?: AbortSignal } | undefined)?.signal,
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });

    const app = await openApp(faux, join(helpersRoot, "data-rwu-shared-idle"));
    const ownerUser = owner(app);

    let activeShellLatch: ReturnType<typeof makeLatch> | undefined;
    let uploadRemoteTouches = 0;

    const makeStubEnv = (rootDir: string, countTouches: boolean): ExecutionEnv => {
        const base = new NodeExecutionEnv({ cwd: rootDir });

        return new Proxy(base, {
            get(target, prop) {
                if (prop === "exec") {
                    return async (
                        command: string | readonly string[],
                        options: Parameters<ExecutionEnv["exec"]>[1],
                        ctx: Parameters<ExecutionEnv["exec"]>[2],
                    ) => {
                        if (
                            typeof command === "string" &&
                            command.includes("hold-shell") &&
                            activeShellLatch !== undefined
                        ) {
                            const latch = activeShellLatch;

                            latch.enter();
                            await waitLatchOrAbort(latch, ctx?.abortSignal);

                            if (ctx?.abortSignal?.aborted) {
                                return err(new ExecutionError("aborted", "aborted"));
                            }

                            return ok({ exitCode: 0 });
                        }

                        if (countTouches) {
                            uploadRemoteTouches += 1;
                        }

                        return target.exec(command, options, ctx);
                    };
                }

                const value = Reflect.get(target, prop, target) as unknown;

                if (typeof value === "function") {
                    return (...args: unknown[]) => {
                        if (countTouches) {
                            uploadRemoteTouches += 1;
                        }

                        return (value as (...a: unknown[]) => unknown).apply(target, args);
                    };
                }

                return value;
            },
        });
    };

    const mainUploadAccess = new EnvWorkspaceAccess({
        env: makeStubEnv(wsMain, true),
        rootPath: wsMain,
        platform: HOST_POSIX_PLATFORM,
        allowWrites: { uploadFile: true },
    });

    const removeStub = app.registerWorkspaceProvider("stub", {
        isolated: true,
        env: (cwd) => makeStubEnv(cwd.includes(wsOther) ? wsOther : wsMain, false),
        resolveCwd: async (cwd) => cwd,
        describe: (cwd) => ({
            platform: HOST_POSIX_PLATFORM,
            displayPath: cwd.includes(wsOther) ? wsOther : wsMain,
        }),
        workspaceGeneration: () => "stub-upload-gen-1",
        workspaceWriteCapabilities: () => ({ uploadFile: true }),
        workspaceAccess: () => mainUploadAccess,
    });

    const setCwd = async (id: Awaited<ReturnType<typeof newSession>>, cwd: string) => {
        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(id)]!.cwd = cwd;
            (await tx.doc(AgentDoc, id)).cwd = cwd;
        }, context);
    };

    const bodyWithFlag = (text: string, mark: () => void): AsyncIterable<Uint8Array> => ({
        [Symbol.asyncIterator]() {
            mark();

            let done = false;

            return {
                next() {
                    if (done) {
                        return Promise.resolve({ value: undefined, done: true });
                    }

                    done = true;

                    return Promise.resolve({ value: Buffer.from(text), done: false });
                },
            };
        },
    });

    try {
        const sTarget = await newSession(app, wsMain);
        const sSibling = await newSession(app, wsMain);
        const sAliasTrailing = await newSession(app, wsMain);
        const sAliasDot = await newSession(app, wsMain);
        const sOtherFolder = await newSession(app, wsOther);
        const sOtherMachine = await newSession(app, wsMain);
        const sLocal = await newSession(app, wsMain);

        const targetCwd = `stub://box${wsMain}`;

        await setCwd(sTarget, targetCwd);
        await setCwd(sSibling, targetCwd);
        await setCwd(sAliasTrailing, `${targetCwd}/`);
        await setCwd(sAliasDot, `${targetCwd}/.`);
        await setCwd(sOtherFolder, `stub://box${wsOther}`);
        await setCwd(sOtherMachine, `stub://box2${wsMain}`);

        const caps = app.workspace.remoteWriteCapabilities(sTarget, ownerUser);

        assert.ok(caps);

        // 1. Sibling Pi work blocks upload pre-dispatch before reading body or touching remote.
        const piLatch1 = trackedLatch();

        activePiLatch = piLatch1;

        try {
            await app.commands.submit(sSibling, ownerUser, {
                text: "hold-pi upload-sib-1",
                requestId: "req-up-pi-sib-1",
            });
            await until(() => app.isBusy(sSibling), "sibling Pi active for upload");

            let bodyRead = false;

            await assert.rejects(
                () =>
                    app.workspace.uploadRemoteFile(sTarget, ownerUser, {
                        confirm: true,
                        expectedCwd: targetCwd,
                        expectedGeneration: caps.generation,
                        originalName: "blocked-pi.txt",
                        bytes: bodyWithFlag("nope\n", () => {
                            bodyRead = true;
                        }),
                    }),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );
            assert.equal(bodyRead, false);
            assert.equal(uploadRemoteTouches, 0);
        } finally {
            piLatch1.release();
            await until(() => !app.isBusy(sSibling), "sibling Pi idle for upload");
        }

        // 2. Sibling `!` shell work blocks upload pre-dispatch before reading body or touching remote.
        const shellLatch1 = trackedLatch();

        activeShellLatch = shellLatch1;

        try {
            await app.shell.start(sSibling, ownerUser, {
                command: "hold-shell upload-sib-1",
                context: false,
                requestId: "req-up-sh-sib-1",
            });
            await until(() => app.shell.hasRunning(sSibling), "sibling shell active for upload");

            let bodyRead = false;

            await assert.rejects(
                () =>
                    app.workspace.uploadRemoteFile(sTarget, ownerUser, {
                        confirm: true,
                        expectedCwd: targetCwd,
                        expectedGeneration: caps.generation,
                        originalName: "blocked-shell.txt",
                        bytes: bodyWithFlag("nope\n", () => {
                            bodyRead = true;
                        }),
                    }),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /shell command.*another session/i.test(error.message),
            );
            assert.equal(bodyRead, false);
            assert.equal(uploadRemoteTouches, 0);
        } finally {
            shellLatch1.release();
            await until(() => !app.shell.hasRunning(sSibling), "sibling shell idle for upload");
        }

        // 3. Normalized folder aliases (trailing slash `/` and `/.`) block upload.
        const piLatchAlias = trackedLatch();

        activePiLatch = piLatchAlias;

        try {
            await app.commands.submit(sAliasTrailing, ownerUser, {
                text: "hold-pi upload-alias-trailing",
                requestId: "req-up-pi-alias-1",
            });
            await until(() => app.isBusy(sAliasTrailing), "alias trailing Pi active");

            await assert.rejects(
                () =>
                    app.workspace.uploadRemoteFile(sTarget, ownerUser, {
                        confirm: true,
                        expectedCwd: targetCwd,
                        expectedGeneration: caps.generation,
                        originalName: "blocked-alias-pi.txt",
                        bytes: Buffer.from("nope\n"),
                    }),
                (error: unknown) => error instanceof HttpError && error.status === 409,
            );
            assert.equal(uploadRemoteTouches, 0);
        } finally {
            piLatchAlias.release();
            await until(() => !app.isBusy(sAliasTrailing), "alias trailing Pi idle");
        }

        const shellLatchAlias = trackedLatch();

        activeShellLatch = shellLatchAlias;

        try {
            await app.shell.start(sAliasDot, ownerUser, {
                command: "hold-shell upload-alias-dot",
                context: false,
                requestId: "req-up-sh-alias-1",
            });
            await until(() => app.shell.hasRunning(sAliasDot), "alias dot shell active");

            await assert.rejects(
                () =>
                    app.workspace.uploadRemoteFile(sTarget, ownerUser, {
                        confirm: true,
                        expectedCwd: targetCwd,
                        expectedGeneration: caps.generation,
                        originalName: "blocked-alias-shell.txt",
                        bytes: Buffer.from("nope\n"),
                    }),
                (error: unknown) => error instanceof HttpError && error.status === 409,
            );
            assert.equal(uploadRemoteTouches, 0);
        } finally {
            shellLatchAlias.release();
            await until(() => !app.shell.hasRunning(sAliasDot), "alias dot shell idle");
        }

        // 4. Final locked recheck (`beforePublish`): sibling Pi becomes active while upload holds lock.
        const streamLatch = trackedLatch();
        const piLatchLocked = trackedLatch();
        let pendingUpload: Promise<unknown> | undefined;

        activePiLatch = piLatchLocked;

        try {
            const slowBody = (async function* () {
                yield Buffer.from("part-1\n");
                streamLatch.enter();
                await streamLatch.wait();
                yield Buffer.from("part-2\n");
            })();

            pendingUpload = app.workspace.uploadRemoteFile(sTarget, ownerUser, {
                confirm: true,
                expectedCwd: targetCwd,
                expectedGeneration: caps.generation,
                originalName: "blocked-before-publish.txt",
                bytes: slowBody,
            });

            await streamLatch.entered;
            assert.equal(app.workspace.hasRemoteMutationInFlight(sTarget), true);
            assert.equal(app.workspace.hasRemoteMutationInFlight(sAliasTrailing), true);

            const siblingConv = await app.conversation(sSibling);

            await siblingConv.submit(
                {
                    type: "input",
                    content: "hold-pi upload-locked-recheck",
                    whenBusy: "followUp",
                    requestId: "req-up-locked-sib",
                },
                context,
            );
            await until(() => app.isBusy(sSibling), "sibling Pi active before upload publish");

            streamLatch.release();

            await assert.rejects(
                () => pendingUpload!,
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );
            assert.equal(app.workspace.hasRemoteMutationInFlight(sTarget), false);
            assert.equal(uploadRemoteTouches, 0);
            assert.equal(existsSync(join(wsMain, REMOTE_UPLOAD_BASE_DIR)), false);
        } finally {
            streamLatch.release();
            await pendingUpload?.catch(() => {});
            piLatchLocked.release();
            await until(() => !app.isBusy(sSibling), "sibling Pi idle after locked upload check");
        }

        // 5. Unrelated folder on the SAME remote machine does NOT block upload.
        const piLatchOtherFolder = trackedLatch();
        const shellLatchOtherFolder = trackedLatch();

        activePiLatch = piLatchOtherFolder;
        activeShellLatch = shellLatchOtherFolder;

        try {
            await app.commands.submit(sOtherFolder, ownerUser, {
                text: "hold-pi upload-other-folder",
                requestId: "req-up-pi-other-folder",
            });
            await app.shell.start(sOtherFolder, ownerUser, {
                command: "hold-shell upload-other-folder",
                context: false,
                requestId: "req-up-sh-other-folder",
            });
            await until(
                () => app.isBusy(sOtherFolder) && app.shell.hasRunning(sOtherFolder),
                "other-folder Pi and shell active",
            );

            const resOtherFolder = await app.workspace.uploadRemoteFile(sTarget, ownerUser, {
                confirm: true,
                expectedCwd: targetCwd,
                expectedGeneration: caps.generation,
                originalName: "allowed-other-folder.txt",
                bytes: Buffer.from("allowed-1\n"),
            });

            assert.equal(
                readFileSync(join(wsMain, resOtherFolder.relativePath), "utf8"),
                "allowed-1\n",
            );
        } finally {
            piLatchOtherFolder.release();
            shellLatchOtherFolder.release();
            await until(
                () => !app.isBusy(sOtherFolder) && !app.shell.hasRunning(sOtherFolder),
                "other-folder work finished",
            );
        }

        // 6. Same path on a DIFFERENT remote machine (and local session) does NOT block upload.
        const piLatchOtherMachine = trackedLatch();
        const shellLatchOtherMachine = trackedLatch();

        activePiLatch = piLatchOtherMachine;
        activeShellLatch = shellLatchOtherMachine;

        try {
            await app.commands.submit(sOtherMachine, ownerUser, {
                text: "hold-pi upload-other-machine",
                requestId: "req-up-pi-other-machine",
            });
            await app.commands.submit(sLocal, ownerUser, {
                text: "hold-pi upload-local-same",
                requestId: "req-up-pi-local-same",
            });
            await app.shell.start(sOtherMachine, ownerUser, {
                command: "hold-shell upload-other-machine",
                context: false,
                requestId: "req-up-sh-other-machine",
            });
            await until(
                () =>
                    app.isBusy(sOtherMachine) &&
                    app.isBusy(sLocal) &&
                    app.shell.hasRunning(sOtherMachine),
                "other-machine and local work active",
            );

            const resOtherMachine = await app.workspace.uploadRemoteFile(sTarget, ownerUser, {
                confirm: true,
                expectedCwd: targetCwd,
                expectedGeneration: caps.generation,
                originalName: "allowed-other-machine.txt",
                bytes: Buffer.from("allowed-2\n"),
            });

            assert.equal(
                readFileSync(join(wsMain, resOtherMachine.relativePath), "utf8"),
                "allowed-2\n",
            );
        } finally {
            piLatchOtherMachine.release();
            shellLatchOtherMachine.release();
            await until(
                () =>
                    !app.isBusy(sOtherMachine) &&
                    !app.isBusy(sLocal) &&
                    !app.shell.hasRunning(sOtherMachine),
                "other-machine and local work finished",
            );
        }
    } finally {
        for (const latch of latchesToRelease) {
            latch.release();
        }

        removeStub();
        await app.close();
    }
});
