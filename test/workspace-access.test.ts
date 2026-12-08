import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    err,
    type ExecutionEnv,
    ExecutionError,
    FileError,
    type FileInfo,
    ok,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { HttpError } from "../src/server/errors.ts";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import {
    EnvWorkspaceAccess,
    isInsidePosixRoot,
    isPortableSecretPath,
    parseRemoteDriverConfigKeys,
    SAFE_REMOTE_GIT_DIFF_FLAGS,
    SAFE_REMOTE_GIT_ENV,
    SAFE_REMOTE_GIT_FLAGS,
    WorkspaceAccessError,
} from "../src/server/workspace-access.ts";
import {
    cleanUp,
    newSession,
    openApp,
    owner,
    root as helpersRoot,
    scriptedModel,
} from "./helpers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pocket-wa-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
}

after(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

function gitInit(dir: string): void {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
}

function gitCommitAll(dir: string, message: string): string {
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });

    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

interface RecordedExec {
    readonly command: string | readonly string[];
    readonly cwd: string | undefined;
    readonly env: Record<string, string> | undefined;
    readonly timeout: number | undefined;
}

function wrapRecordingEnv(base: ExecutionEnv): {
    readonly env: ExecutionEnv;
    readonly execCalls: RecordedExec[];
    readonly binaryOpenCalls: { path: string; noFollow?: boolean }[];
    readonly readWholeCalls: string[];
    readonly listDirCalls: string[];
} {
    const execCalls: RecordedExec[] = [];
    const binaryOpenCalls: { path: string; noFollow?: boolean }[] = [];
    const readWholeCalls: string[] = [];
    const listDirCalls: string[] = [];

    const env = new Proxy(base, {
        get(target, prop) {
            if (prop === "exec") {
                return (
                    command: string | readonly string[],
                    options: Parameters<ExecutionEnv["exec"]>[1],
                    ctx: Parameters<ExecutionEnv["exec"]>[2],
                ) => {
                    execCalls.push({
                        command: Array.isArray(command) ? [...command] : command,
                        cwd: options?.cwd,
                        env: options?.env ? { ...options.env } : undefined,
                        timeout: options?.timeout,
                    });

                    return target.exec(command, options, ctx);
                };
            }

            if (prop === "openBinaryReader") {
                return (
                    path: string,
                    options: { noFollow?: boolean } | undefined,
                    ctx: Parameters<ExecutionEnv["openBinaryReader"]>[2],
                ) => {
                    binaryOpenCalls.push({ path, noFollow: options?.noFollow });

                    return target.openBinaryReader(path, options, ctx);
                };
            }

            if (prop === "readTextFile" || prop === "readBinaryFile") {
                return (path: string, ctx: Parameters<ExecutionEnv["readTextFile"]>[1]) => {
                    readWholeCalls.push(`${String(prop)}:${path}`);

                    return target[prop](path, ctx);
                };
            }

            if (prop === "listDir") {
                return (path: string, ctx: Parameters<ExecutionEnv["listDir"]>[1]) => {
                    listDirCalls.push(path);

                    return target.listDir(path, ctx);
                };
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });

    return { env, execCalls, binaryOpenCalls, readWholeCalls, listDirCalls };
}

function makeUntouchedStubEnv(): { readonly env: ExecutionEnv; calls(): number } {
    let count = 0;

    const bump = () => {
        count += 1;

        throw new Error("Stub ExecutionEnv must not be invoked");
    };

    const env = new Proxy({ id: "stub", cwd: "/" } as unknown as ExecutionEnv, {
        get(target, prop) {
            if (prop === "id" || prop === "cwd") {
                return Reflect.get(target, prop);
            }

            return bump;
        },
    });

    return { env, calls: () => count };
}

function writeAcceptedKeys(knownHostsFile: string, machineIds: readonly string[]): void {
    mkdirSync(join(knownHostsFile, ".."), { recursive: true, mode: 0o700 });
    const lines = machineIds.map(
        (machineId) =>
            `${hostKeyAlias(machineId)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestOnly12345678901234567890`,
    );

    writeFileSync(knownHostsFile, `${lines.join("\n")}\n`, { mode: 0o600 });
}

test("pure helpers: POSIX containment, portable secrets, and driver config key parser", () => {
    assert.equal(isInsidePosixRoot("/srv/app", "/srv/app"), true);
    assert.equal(isInsidePosixRoot("/srv/app", "/srv/app/src/index.ts"), true);
    assert.equal(isInsidePosixRoot("/srv/app", "/srv/app-other/file.ts"), false);
    assert.equal(isInsidePosixRoot("/srv/app", "/etc/passwd"), false);
    assert.equal(isInsidePosixRoot("/", "/etc/passwd"), true);
    assert.equal(isInsidePosixRoot("C:/repo", "C:/repo/file.ts"), false);

    assert.equal(isPortableSecretPath("/srv/app/.env"), true);
    assert.equal(isPortableSecretPath("/srv/app/.env.local"), true);
    assert.equal(isPortableSecretPath("/srv/app/sub/prod.env"), true);
    assert.equal(isPortableSecretPath("/srv/app/.env/hidden.txt"), true);
    assert.equal(isPortableSecretPath("/srv/app/.env.example"), false);
    assert.equal(isPortableSecretPath("/srv/app/.env.sample"), false);
    assert.equal(isPortableSecretPath("/srv/app/.env.template"), false);
    assert.equal(isPortableSecretPath("/srv/app/.pi/agent/auth.json"), true);
    assert.equal(isPortableSecretPath("/srv/app/.PI/Agent/AUTH.JSON"), true);
    assert.equal(isPortableSecretPath("/srv/app/src/auth.json"), false);

    const parsed = parseRemoteDriverConfigKeys(
        "filter.lfs.clean\0filter.lfs.smudge\0diff.pdf.textconv\0diff.custom.command\0",
    );

    assert.deepEqual(parsed.filters, ["lfs"]);
    assert.deepEqual(parsed.diffs, ["pdf", "custom"]);

    assert.throws(
        () => parseRemoteDriverConfigKeys("filter.bad=name.clean\0"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "git_unsafe",
    );
    assert.throws(
        () => parseRemoteDriverConfigKeys("filter.lfs.clean"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "git_unsafe",
    );
    assert.throws(
        () => parseRemoteDriverConfigKeys("core.fsmonitor\0"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "git_unsafe",
    );
});

test("unsupported platforms and Windows paths are explicitly denied without invoking ExecutionEnv", async () => {
    const cases: { rootPath: string; platform?: string }[] = [
        { rootPath: "/srv/app", platform: "win32" },
        { rootPath: "/srv/app", platform: "windows" },
        { rootPath: "/srv/app", platform: "solaris" },
        { rootPath: "C:/repo", platform: "win32" },
        { rootPath: "C:/repo" },
        { rootPath: "C:\\repo" },
        { rootPath: "\\\\server\\share" },
    ];

    for (const entry of cases) {
        const stub = makeUntouchedStubEnv();
        const access = new EnvWorkspaceAccess({
            env: stub.env,
            rootPath: entry.rootPath,
            ...(entry.platform === undefined ? {} : { platform: entry.platform }),
        });

        await assert.rejects(
            () => access.listDir("."),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        await assert.rejects(
            () => access.listFiles(),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        await assert.rejects(
            () => access.readFile("a.txt"),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        await assert.rejects(
            () => access.viewFile("a.txt"),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        await assert.rejects(
            () => access.gitHead(),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        await assert.rejects(
            () => access.gitChanges(),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        await assert.rejects(
            () => access.gitDiff("a.txt"),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        await assert.rejects(
            () => access.gitBranches(),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
        );
        assert.equal(stub.calls(), 0, `no env call for ${JSON.stringify(entry)}`);
    }

    // Also deny if platform was omitted and remote canonicalPath returns a Windows path.
    const fakeWinEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async () => ok("C:\\repo"),
    } as unknown as ExecutionEnv;
    const winCanonicalAccess = new EnvWorkspaceAccess({
        env: fakeWinEnv,
        rootPath: "/repo",
    });

    await assert.rejects(
        () => winCanonicalAccess.listDir("."),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
    );

    // Deny Windows-shaped target paths even on a POSIX workspace.
    const dir = makeTempDir("win-target");
    const access = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: dir }),
        rootPath: dir,
        platform: "linux",
    });

    await assert.rejects(
        () => access.readFile("C:\\Windows\\win.ini"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
    );
    await assert.rejects(
        () => access.gitDiff("C:\\Windows\\win.ini"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
    );
});

test("canonical confinement, symlink escape refusal, noFollow, and portable secret exclusion", async () => {
    const outer = makeTempDir("confinement");
    const workspace = join(outer, "workspace");
    const outside = join(outer, "outside");

    mkdirSync(join(workspace, "sub"), { recursive: true });
    mkdirSync(join(workspace, ".pi", "agent"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    writeFileSync(join(outside, "secret-outside.txt"), "OUTSIDE_SECRET\n");
    writeFileSync(join(workspace, "sub", "ok.txt"), "hello world\n");
    writeFileSync(join(workspace, ".env"), "API_KEY=secret123\n");
    writeFileSync(join(workspace, ".env.local"), "LOCAL_KEY=secret456\n");
    writeFileSync(join(workspace, ".env.example"), "API_KEY=placeholder\n");
    writeFileSync(join(workspace, "prod.env"), "PROD_KEY=secret789\n");
    writeFileSync(join(workspace, ".pi", "agent", "auth.json"), '{"token":"secret"}\n');

    symlinkSync(join(outside, "secret-outside.txt"), join(workspace, "escape.txt"));
    symlinkSync(outside, join(workspace, "escape-dir"));
    symlinkSync(join(workspace, ".env"), join(workspace, "link-to-env.txt"));
    symlinkSync(join(workspace, "sub", "ok.txt"), join(workspace, "inside-link.txt"));
    symlinkSync(join(outside, "missing.txt"), join(workspace, "dangling.txt"));

    const recorded = wrapRecordingEnv(new NodeExecutionEnv({ cwd: workspace }));
    const access = new EnvWorkspaceAccess({
        env: recorded.env,
        rootPath: workspace,
        platform: "linux",
    });

    // Listing omits portable secret files while keeping templates and ordinary files.
    const rootListing = await access.listDir(".");
    const names = rootListing.entries.map((entry) => entry.name);

    assert.equal(names.includes(".env"), false);
    assert.equal(names.includes(".env.local"), false);
    assert.equal(names.includes("prod.env"), false);
    assert.equal(names.includes(".env.example"), true);
    assert.equal(names.includes("sub"), true);
    assert.equal(
        recorded.listDirCalls.length,
        0,
        "must use openDirReader, never unbounded listDir",
    );

    const agentDirListing = await access.listDir(".pi/agent");

    assert.equal(
        agentDirListing.entries.some((entry) => entry.name === "auth.json"),
        false,
    );

    const fileList = await access.listFiles();

    assert.equal(fileList.files.includes("sub/ok.txt"), true);
    assert.equal(fileList.files.includes(".env.example"), true);
    assert.equal(fileList.files.includes(".env"), false);
    assert.equal(fileList.files.includes(".env.local"), false);
    assert.equal(fileList.files.includes("prod.env"), false);
    assert.equal(fileList.files.includes(".pi/agent/auth.json"), false);
    assert.equal(fileList.files.includes("escape.txt"), false);
    assert.equal(fileList.files.includes("escape-dir/secret-outside.txt"), false);

    // Lexical traversal & outside absolute paths denied.
    for (const badPath of ["../outside/secret-outside.txt", "/etc/passwd", "sub/../../outside"]) {
        await assert.rejects(
            () => access.readFile(badPath),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "invalid_path",
        );
        await assert.rejects(
            () => access.viewFile(badPath),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "invalid_path",
        );
    }

    // Symlink escapes (file and parent directory) denied.
    await assert.rejects(
        () => access.readFile("escape.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );
    await assert.rejects(
        () => access.viewFile("escape.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );
    await assert.rejects(
        () => access.listDir("escape-dir"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );
    await assert.rejects(
        () => access.readFile("escape-dir/secret-outside.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );
    await assert.rejects(
        () => access.readFile("dangling.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "not_found",
    );

    // Portable secrets refused directly and through inside symlinks.
    for (const secretPath of [
        ".env",
        ".env.local",
        "prod.env",
        ".pi/agent/auth.json",
        "link-to-env.txt",
    ]) {
        await assert.rejects(
            () => access.readFile(secretPath),
            (error: unknown) => error instanceof WorkspaceAccessError && error.code === "forbidden",
        );
        await assert.rejects(
            () => access.viewFile(secretPath),
            (error: unknown) => error instanceof WorkspaceAccessError && error.code === "forbidden",
        );
    }

    // Template and inside symlink work, and openBinaryReader receives canonical path with noFollow: true.
    const template = await access.viewFile(".env.example");

    assert.equal(template.kind, "text");

    if (template.kind === "text") {
        assert.equal(template.text, "API_KEY=placeholder\n");
    }

    const insideLink = await access.readFile("inside-link.txt");

    assert.equal(new TextDecoder().decode(insideLink.bytes), "hello world\n");
    assert.equal(insideLink.path, join(workspace, "sub", "ok.txt"));
    assert.equal(insideLink.display, "sub/ok.txt");
    assert.equal(
        recorded.readWholeCalls.length,
        0,
        "must never call unbounded readTextFile/readBinaryFile",
    );
    assert.ok(recorded.binaryOpenCalls.length >= 2);

    for (const call of recorded.binaryOpenCalls) {
        assert.equal(call.noFollow, true, "openBinaryReader must always set noFollow: true");
    }

    // Tilde and file:// inputs stay confined lexically and never resolve remote home or host paths.
    await assert.rejects(
        () => access.readFile("~/anything"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "not_found",
    );
    await assert.rejects(
        () => access.readFile("file:///etc/passwd"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "not_found",
    );
});

test("benign tricky filenames work cleanly across list, read, view, gitChanges, and gitDiff via argv", async () => {
    const dir = makeTempDir("tricky");

    gitInit(dir);
    writeFileSync(join(dir, "base.txt"), "initial\n");
    gitCommitAll(dir, "initial");

    const trickyNames = ["$(touch pwned)'\"; x", "-rf", "-", "hello world (1).txt"];

    for (const name of trickyNames) {
        writeFileSync(join(dir, name), `content:${name}\n`);
    }

    const recorded = wrapRecordingEnv(new NodeExecutionEnv({ cwd: dir }));
    const access = new EnvWorkspaceAccess({
        env: recorded.env,
        rootPath: dir,
        platform: "linux",
    });

    const listing = await access.listDir(".");

    for (const name of trickyNames) {
        assert.equal(
            listing.entries.some((entry) => entry.name === name),
            true,
            `listDir includes ${name}`,
        );

        const view = await access.viewFile(name);

        assert.equal(view.kind, "text");

        if (view.kind === "text") {
            assert.equal(view.text, `content:${name}\n`);
        }
    }

    const changes = await access.gitChanges();

    for (const name of trickyNames) {
        const item = changes.files.find((each) => each.path === name);

        assert.ok(item, `gitChanges includes ${name}`);
        assert.equal(item.kind, "new");
        assert.equal(item.added, 1);

        const diff = await access.gitDiff(name);

        assert.ok(diff.includes(`+content:${name}`), `gitDiff includes content for ${name}`);
    }

    // Every single Git invocation used an argv array (never a shell string) and rule 33 flags.
    assert.ok(recorded.execCalls.length > 0);

    for (const call of recorded.execCalls) {
        assert.equal(Array.isArray(call.command), true, "exec must always use argv array");

        const argv = call.command as readonly string[];

        assert.equal(argv[0], "git");

        for (let i = 0; i < SAFE_REMOTE_GIT_FLAGS.length; i += 1) {
            assert.equal(argv[i + 1], SAFE_REMOTE_GIT_FLAGS[i]);
        }

        for (const [key, value] of Object.entries(SAFE_REMOTE_GIT_ENV)) {
            assert.equal(call.env?.[key], value, `env ${key} must be set`);
        }

        // Subcommand appears after all `-c key=val` pairs.
        let subIndex = 1;

        while (argv[subIndex] === "-c") {
            subIndex += 2;
        }

        const subcommand = argv[subIndex];

        assert.ok(
            ["rev-parse", "symbolic-ref", "for-each-ref", "config", "status", "diff"].includes(
                subcommand ?? "",
            ),
            `unexpected git subcommand: ${subcommand}`,
        );

        if (subcommand === "diff") {
            for (const flag of SAFE_REMOTE_GIT_DIFF_FLAGS) {
                assert.equal(argv.includes(flag), true, `diff must include ${flag}`);
            }
        } else {
            assert.equal(argv.includes("--no-ext-diff"), false);
            assert.equal(argv.includes("--no-textconv"), false);
        }
    }
});

test("rule 33: configured inert drivers are neutralized and unparseable driver configs fail closed", async () => {
    const dir = makeTempDir("drivers");

    gitInit(dir);
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=inert diff=inert\n");
    writeFileSync(join(dir, "a.txt"), "line1\n");
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    gitCommitAll(dir, "init");

    // Inert standard failing binary (`false`) and nonexistent helper name: no external programs created.
    execFileSync("git", ["config", "core.fsmonitor", "nonexistent-fsmonitor-helper"], { cwd: dir });
    execFileSync("git", ["config", "diff.external", "false"], { cwd: dir });
    execFileSync("git", ["config", "diff.inert.command", "false"], { cwd: dir });
    execFileSync("git", ["config", "diff.inert.textconv", "false"], { cwd: dir });
    execFileSync("git", ["config", "filter.inert.clean", "false"], { cwd: dir });
    execFileSync("git", ["config", "filter.inert.smudge", "false"], { cwd: dir });
    execFileSync("git", ["config", "filter.inert.process", "false"], { cwd: dir });
    execFileSync("git", ["config", "filter.inert.required", "true"], { cwd: dir });

    writeFileSync(join(dir, "a.txt"), "line1\nline2\n");
    writeFileSync(join(dir, ".env"), "SECRET=2\n");

    const recorded = wrapRecordingEnv(new NodeExecutionEnv({ cwd: dir }));
    const access = new EnvWorkspaceAccess({
        env: recorded.env,
        rootPath: dir,
        platform: "linux",
    });

    const head = await access.gitHead();

    assert.ok(head !== undefined && "branch" in head);

    const changes = await access.gitChanges();

    assert.equal(
        changes.files.some((each) => each.path === "a.txt"),
        true,
    );
    assert.equal(
        changes.files.some((each) => each.path === ".env"),
        false,
    );

    const diff = await access.gitDiff("a.txt");

    assert.ok(diff.includes("+line2"));

    await assert.rejects(
        () => access.gitDiff(".env"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "forbidden",
    );

    const branches = await access.gitBranches();

    assert.ok(branches.local.some((branch) => branch.current));
    assert.equal(branches.changed, 1);

    // Fail-closed: if effective driver config returns an unrepresentable driver name, refuse status/diff.
    const statusOrDiffCalls: string[] = [];
    const baseEnv = new NodeExecutionEnv({ cwd: dir });
    const poisonedConfigEnv = new Proxy(baseEnv, {
        get(target, prop) {
            if (prop === "exec") {
                return async (
                    command: string | readonly string[],
                    options: Parameters<ExecutionEnv["exec"]>[1],
                    ctx: Parameters<ExecutionEnv["exec"]>[2],
                ) => {
                    const argv = Array.isArray(command) ? command : [command];

                    if (argv.includes("config")) {
                        options?.onOutput?.("filter.bad=name.clean\0", ctx, { stream: "stdout" });

                        return ok({ exitCode: 0 });
                    }

                    if (argv.includes("status") || argv.includes("diff")) {
                        statusOrDiffCalls.push(argv.join(" "));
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

    const unsafeAccess = new EnvWorkspaceAccess({
        env: poisonedConfigEnv,
        rootPath: dir,
        platform: "linux",
    });

    await assert.rejects(
        () => unsafeAccess.gitChanges(),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "git_unsafe",
    );
    await assert.rejects(
        () => unsafeAccess.gitDiff("a.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "git_unsafe",
    );
    await assert.rejects(
        () => unsafeAccess.gitBranches(),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "git_unsafe",
    );
    assert.equal(
        statusOrDiffCalls.length,
        0,
        "status/diff must never execute after driver refusal",
    );
});

test("Git subdirectory confinement, symlink escape in diff, unborn repo, detached HEAD, and non-repo", async () => {
    const outer = makeTempDir("subrepo");
    const repoDir = join(outer, "monorepo");
    const appDir = join(repoDir, "packages", "app");
    const otherDir = join(repoDir, "packages", "other");
    const plainDir = join(outer, "plain");
    const unbornDir = join(outer, "unborn");

    mkdirSync(appDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(unbornDir, { recursive: true });
    writeFileSync(join(outer, "outside.txt"), "OUTSIDE\n");

    // Non-repo folder.
    const plainAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: plainDir }),
        rootPath: plainDir,
        platform: "linux",
    });

    assert.equal(await plainAccess.gitHead(), undefined);
    assert.deepEqual(await plainAccess.gitChanges(), { root: plainDir, files: [], more: 0 });
    await assert.rejects(
        () => plainAccess.gitDiff("a.txt"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "not_repository",
    );
    await assert.rejects(
        () => plainAccess.gitBranches(),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "not_repository",
    );

    // Unborn repository (no commits yet).
    gitInit(unbornDir);
    writeFileSync(join(unbornDir, "first.txt"), "one\n");

    const unbornAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: unbornDir }),
        rootPath: unbornDir,
        platform: "linux",
    });
    const unbornHead = await unbornAccess.gitHead();

    assert.ok(unbornHead !== undefined && "branch" in unbornHead);
    assert.equal((await unbornAccess.gitChanges()).files[0]?.path, "first.txt");
    assert.ok((await unbornAccess.gitDiff("first.txt")).includes("+one"));
    assert.equal((await unbornAccess.gitBranches()).local.length, 1);

    // Subdirectory confinement + escaping symlink in repo.
    gitInit(repoDir);
    writeFileSync(join(appDir, "ok.txt"), "v1\n");
    writeFileSync(join(otherDir, "sibling.txt"), "v1\n");

    const commitSha = gitCommitAll(repoDir, "init");

    writeFileSync(join(appDir, "ok.txt"), "v2\n");
    writeFileSync(join(otherDir, "sibling.txt"), "v2\n");
    symlinkSync(join(outer, "outside.txt"), join(appDir, "escape-link.txt"));

    const subAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: appDir }),
        rootPath: appDir,
        platform: "linux",
    });
    const subChanges = await subAccess.gitChanges();

    assert.equal(
        subChanges.files.some((each) => each.path === "packages/app/ok.txt"),
        true,
    );
    assert.equal(
        subChanges.files.some((each) => each.path === "packages/other/sibling.txt"),
        false,
    );
    assert.ok((await subAccess.gitDiff("packages/app/ok.txt")).includes("+v2"));
    await assert.rejects(
        () => subAccess.gitDiff("packages/other/sibling.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );
    await assert.rejects(
        () => subAccess.gitDiff("packages/app/escape-link.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );

    // Detached HEAD.
    execFileSync("git", ["checkout", "-q", "--detach", commitSha], { cwd: repoDir });

    const detached = await subAccess.gitHead();

    assert.deepEqual(detached, { detached: commitSha.slice(0, 7) });
});

test("real bounds: subprocess output kill, diff truncation, timeout, dir pages, listFiles fallback, and reader close", async () => {
    const dir = makeTempDir("bounds");

    writeFileSync(join(dir, "big.txt"), "A".repeat(4_096));

    // 1. Bounded readFile/viewFile & reader.close() verified.
    let binaryClosed = 0;
    const baseNodeEnv = new NodeExecutionEnv({ cwd: dir });
    const trackingReadEnv = new Proxy(baseNodeEnv, {
        get(target, prop) {
            if (prop === "openBinaryReader") {
                return async (
                    path: string,
                    options: { noFollow?: boolean } | undefined,
                    ctx: Parameters<ExecutionEnv["openBinaryReader"]>[2],
                ) => {
                    const res = await target.openBinaryReader(path, options, ctx);

                    if (!res.ok) {
                        return res;
                    }

                    const inner = res.value;

                    return ok({
                        info: (c: typeof ctx) => inner.info(c),
                        read: (o: number, l: number, c: typeof ctx) => inner.read(o, l, c),
                        scanLines: (opts: { startLine: number; endLine?: number }, c: typeof ctx) =>
                            inner.scanLines(opts, c),
                        close: async (c: typeof ctx) => {
                            binaryClosed += 1;
                            await inner.close(c);
                        },
                    });
                };
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
    const readAccess = new EnvWorkspaceAccess({
        env: trackingReadEnv,
        rootPath: dir,
        platform: "linux",
    });
    const readRes = await readAccess.readFile("big.txt", { maxBytes: 128 });

    assert.equal(readRes.bytes.byteLength, 128);
    assert.equal(readRes.size, 4_096);
    assert.equal(readRes.truncated, true);
    assert.equal(binaryClosed, 1);

    // 2. Real directory page bound & reader.close() verified.
    let dirPagesRead = 0;
    let dirClosed = 0;
    const pagedDirEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async (p: string) => ok(p),
        fileInfo: async (p: string) =>
            ok({ name: "dir", path: p, kind: "directory", size: 0, mtimeMs: 0 } satisfies FileInfo),
        openDirReader: async (p: string) =>
            ok({
                next: async (max: number) => {
                    dirPagesRead += 1;
                    const entries: FileInfo[] = Array.from({ length: max }, (_, idx) => ({
                        name: `file-${dirPagesRead}-${idx}.txt`,
                        path: `${p}/file-${dirPagesRead}-${idx}.txt`,
                        kind: "file",
                        size: 1,
                        mtimeMs: 0,
                    }));

                    return ok({ entries, done: false });
                },
                close: async () => {
                    dirClosed += 1;
                },
            }),
    } as unknown as ExecutionEnv;

    const pagedAccess = new EnvWorkspaceAccess({
        env: pagedDirEnv,
        rootPath: "/srv/huge",
        platform: "linux",
        limits: { dirPageSize: 10, maxDirPages: 2, maxDirEntries: 100 },
    });
    const pagedListing = await pagedAccess.listDir(".");

    assert.equal(dirPagesRead, 2);
    assert.equal(dirClosed, 1);
    assert.equal(pagedListing.truncated, true);
    assert.equal(pagedListing.entries.length, 20);

    // 3. listFiles filters hostile/secret/symlink remote entries and falls back on not_supported.
    const listFilesEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async (p: string) => ok(p),
        fileInfo: async (p: string) =>
            ok({ name: "app", path: p, kind: "directory", size: 0, mtimeMs: 0 } satisfies FileInfo),
        listFiles: async () =>
            ok({
                entries: [
                    { path: "src/ok.ts", kind: "file" as const },
                    { path: ".env", kind: "file" as const },
                    { path: ".pi/agent/auth.json", kind: "file" as const },
                    { path: "../escape.txt", kind: "file" as const },
                    { path: "/etc/passwd", kind: "file" as const },
                    { path: ".git/config", kind: "file" as const },
                    { path: "link.txt", kind: "symlink" as const },
                    { path: "src", kind: "directory" as const },
                ],
                truncated: false,
            }),
    } as unknown as ExecutionEnv;

    const listFilesAccess = new EnvWorkspaceAccess({
        env: listFilesEnv,
        rootPath: "/srv/app",
        platform: "linux",
    });

    assert.deepEqual(await listFilesAccess.listFiles(), {
        files: ["src/ok.ts"],
        truncated: false,
    });

    // Fallback when listFiles returns not_supported.
    const fallbackEnv = new Proxy(baseNodeEnv, {
        get(target, prop) {
            if (prop === "listFiles") {
                return async () => err(new FileError("not_supported", "old daemon"));
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
    const fallbackAccess = new EnvWorkspaceAccess({
        env: fallbackEnv,
        rootPath: dir,
        platform: "linux",
    });

    assert.deepEqual(await fallbackAccess.listFiles(), {
        files: ["big.txt"],
        truncated: false,
    });

    // 4. Real subprocess output bound kills subprocess immediately on abort/throw.
    let statusAborted = false;
    let statusChunksSent = 0;
    const floodExecEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async (p: string) => ok(p),
        fileInfo: async (p: string) =>
            ok({
                name: "repo",
                path: p,
                kind: "directory",
                size: 0,
                mtimeMs: 0,
            } satisfies FileInfo),
        exec: async (
            command: string | readonly string[],
            options: Parameters<ExecutionEnv["exec"]>[1],
            ctx: Parameters<ExecutionEnv["exec"]>[2],
        ) => {
            const argv = Array.isArray(command) ? command : [command];

            if (argv.includes("rev-parse")) {
                if (argv.includes("--show-toplevel")) {
                    options?.onOutput?.("/srv/repo\n", ctx, { stream: "stdout" });

                    return ok({ exitCode: 0 });
                }

                return ok({ exitCode: 1 });
            }

            if (argv.includes("config")) {
                return ok({ exitCode: 1 });
            }

            if (argv.includes("symbolic-ref")) {
                options?.onOutput?.("refs/heads/main\n", ctx, { stream: "stdout" });

                return ok({ exitCode: 0 });
            }

            if (argv.includes("status")) {
                for (let i = 0; i < 50; i += 1) {
                    if (ctx.abortSignal?.aborted) {
                        statusAborted = true;

                        return err(new ExecutionError("aborted", "aborted"));
                    }

                    statusChunksSent += 1;

                    try {
                        options?.onOutput?.(` M file-${i}-${"x".repeat(64)}.txt\0`, ctx, {
                            stream: "stdout",
                        });
                    } catch (error) {
                        statusAborted = ctx.abortSignal?.aborted === true;

                        return err(
                            new ExecutionError(
                                "callback_error",
                                error instanceof Error ? error.message : String(error),
                            ),
                        );
                    }
                }

                return ok({ exitCode: 0 });
            }

            return ok({ exitCode: 0 });
        },
    } as unknown as ExecutionEnv;

    const floodAccess = new EnvWorkspaceAccess({
        env: floodExecEnv,
        rootPath: "/srv/repo",
        platform: "linux",
        limits: { maxGitStatusBytes: 128 },
    });

    await assert.rejects(
        () => floodAccess.gitChanges(),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "limit_exceeded",
    );
    assert.equal(
        statusAborted,
        true,
        "subprocess must be aborted immediately when output exceeds cap",
    );
    assert.ok(statusChunksSent <= 3, `must stop streaming immediately (sent ${statusChunksSent})`);

    // 5. Real timeout bound aborts a hung exec promptly.
    let hangAborted = false;
    const hungExecEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async (p: string) => ok(p),
        fileInfo: async (p: string) =>
            ok({
                name: "repo",
                path: p,
                kind: "directory",
                size: 0,
                mtimeMs: 0,
            } satisfies FileInfo),
        exec: async (
            _command: string | readonly string[],
            _options: Parameters<ExecutionEnv["exec"]>[1],
            ctx: Parameters<ExecutionEnv["exec"]>[2],
        ) =>
            new Promise((resolve) => {
                ctx.abortSignal?.addEventListener(
                    "abort",
                    () => {
                        hangAborted = true;
                        resolve(err(new ExecutionError("aborted", "aborted")));
                    },
                    { once: true },
                );
            }),
    } as unknown as ExecutionEnv;
    const timeoutAccess = new EnvWorkspaceAccess({
        env: hungExecEnv,
        rootPath: "/srv/repo",
        platform: "linux",
    });

    await assert.rejects(
        () => timeoutAccess.gitHead({ timeoutMs: 80 }),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "timeout",
    );
    assert.equal(hangAborted, true);

    // 6. Diff truncation stops streaming and aborts subprocess immediately while appending suffix.
    let diffAborted = false;
    let diffChunksSent = 0;
    const hugeDiffEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async (p: string) => ok(p),
        fileInfo: async (p: string) =>
            ok({
                name: p.endsWith(".txt") ? "a.txt" : "repo",
                path: p,
                kind: p.endsWith(".txt") ? "file" : "directory",
                size: 100,
                mtimeMs: 0,
            } satisfies FileInfo),
        exec: async (
            command: string | readonly string[],
            options: Parameters<ExecutionEnv["exec"]>[1],
            ctx: Parameters<ExecutionEnv["exec"]>[2],
        ) => {
            const argv = Array.isArray(command) ? command : [command];

            if (argv.includes("--show-toplevel")) {
                options?.onOutput?.("/srv/repo\n", ctx, { stream: "stdout" });

                return ok({ exitCode: 0 });
            }

            if (argv.includes("--verify")) {
                options?.onOutput?.(`${"a".repeat(40)}\n`, ctx, { stream: "stdout" });

                return ok({ exitCode: 0 });
            }

            if (argv.includes("config")) {
                return ok({ exitCode: 1 });
            }

            if (argv.includes("status")) {
                options?.onOutput?.(" M a.txt\0", ctx, { stream: "stdout" });

                return ok({ exitCode: 0 });
            }

            if (argv.includes("diff")) {
                for (let i = 0; i < 40; i += 1) {
                    if (ctx.abortSignal?.aborted) {
                        diffAborted = true;

                        return err(new ExecutionError("aborted", "aborted"));
                    }

                    diffChunksSent += 1;

                    try {
                        options?.onOutput?.(`+line-${i}-${"z".repeat(40)}\n`, ctx, {
                            stream: "stdout",
                        });
                    } catch (error) {
                        diffAborted = ctx.abortSignal?.aborted === true;

                        return err(
                            new ExecutionError(
                                "callback_error",
                                error instanceof Error ? error.message : String(error),
                            ),
                        );
                    }
                }

                return ok({ exitCode: 0 });
            }

            return ok({ exitCode: 0 });
        },
    } as unknown as ExecutionEnv;
    const diffCapAccess = new EnvWorkspaceAccess({
        env: hugeDiffEnv,
        rootPath: "/srv/repo",
        platform: "linux",
        limits: { maxDiffBytes: 120 },
    });
    const truncatedDiff = await diffCapAccess.gitDiff("a.txt");

    assert.equal(diffAborted, true);
    assert.ok(diffChunksSent <= 4, `diff streaming must stop immediately (sent ${diffChunksSent})`);
    assert.ok(truncatedDiff.includes("the rest of the diff is left out"));

    // 7. TOCTOU O_NOFOLLOW refusal (`FileError("invalid")`) fails closed on readFile.
    const toctouEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async (p: string) => ok(p),
        fileInfo: async (p: string) =>
            ok({
                name: p.endsWith(".txt") ? "swap.txt" : "app",
                path: p,
                kind: p.endsWith(".txt") ? "file" : "directory",
                size: 10,
                mtimeMs: 0,
            } satisfies FileInfo),
        openBinaryReader: async (p: string, opts?: { noFollow?: boolean }) => {
            assert.equal(opts?.noFollow, true);

            return err(new FileError("invalid", "Refused symbolic link", p));
        },
    } as unknown as ExecutionEnv;
    const toctouAccess = new EnvWorkspaceAccess({
        env: toctouEnv,
        rootPath: "/srv/app",
        platform: "linux",
    });

    await assert.rejects(
        () => toctouAccess.readFile("swap.txt"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "invalid_path",
    );
});

test("SSH provider workspaceAccess wiring: on-demand, zero on-list network, Windows denial, fail-closed on disable/close, no audit spam, local/other providers unchanged", async () => {
    const dataDir = join(helpersRoot, "wa-ssh-wiring");
    const remoteDir = makeTempDir("ssh-remote");

    gitInit(remoteDir);
    writeFileSync(join(remoteDir, "hello.txt"), "remote hello\n");
    writeFileSync(join(remoteDir, ".env"), "REMOTE_SECRET=nope\n");
    gitCommitAll(remoteDir, "init");

    const app = await openApp(scriptedModel(), dataDir);

    try {
        // Invalid workspaceAccess registration is rejected.
        assert.throws(() => {
            app.registerWorkspaceProvider("bad", {
                env: () => makeUntouchedStubEnv().env,
                resolveCwd: async (cwd) => cwd,
                workspaceAccess: "not-a-function" as unknown as undefined,
            });
        });

        // Local paths and providers without workspaceAccess return undefined.
        assert.equal(app.workspaceAccess(remoteDir), undefined);
        const unregisterGondolin = app.registerWorkspaceProvider("gondolin", {
            env: () => makeUntouchedStubEnv().env,
            resolveCwd: async (cwd) => cwd,
        });

        assert.equal(app.workspaceAccess("gondolin://sb-1/workspace"), undefined);
        unregisterGondolin();

        let envCreatedCount = 0;
        const runtime = createRemoteMachinesRuntime(
            { dataDir: app.dataDir },
            {
                envOverride: (_id, path) => {
                    envCreatedCount += 1;

                    return new NodeExecutionEnv({ cwd: path });
                },
            },
        );
        const unregisterSsh = app.registerWorkspaceProvider("ssh", runtime.provider);

        try {
            // Unknown machine -> undefined, zero env creation, no host path fallback.
            assert.equal(app.workspaceAccess(`ssh://missing${remoteDir}`), undefined);
            assert.equal(app.workspaceAccess("ssh://bad host/srv/app"), undefined);
            assert.equal(envCreatedCount, 0);

            // Add POSIX and Windows machines with accepted host keys.
            await runtime.registry.add({
                id: "dev",
                name: "Dev Linux",
                mode: "managed",
                host: "127.0.0.1",
            });
            await runtime.registry.setPlatform("dev", {
                platform: "linux",
                arch: "x64",
                home: "/home/dev",
            });
            await runtime.registry.add({
                id: "win",
                name: "Dev Windows",
                mode: "managed",
                host: "127.0.0.1",
            });
            await runtime.registry.setPlatform("win", {
                platform: "win32",
                arch: "x64",
                home: "C:\\Users\\dev",
            });

            // Untrusted host key -> fail closed (undefined), zero env creation.
            runtime.sync();
            assert.equal(app.workspaceAccess(`ssh://dev${remoteDir}`), undefined);
            assert.equal(envCreatedCount, 0);

            writeAcceptedKeys(runtime.knownHostsFile, ["dev", "win"]);
            runtime.invalidateKnownHosts();
            runtime.sync();

            // Listing sessions causes zero workspaceAccess/env network calls.
            app.sessions();
            assert.equal(envCreatedCount, 0);

            // Windows machine: returns explicit unsupported_platform denial with zero env calls.
            const winAccess = app.workspaceAccess("ssh://win/C:/repo");

            assert.ok(winAccess !== undefined);
            assert.equal(envCreatedCount, 0);
            await assert.rejects(
                () => winAccess.listDir("."),
                (error: unknown) =>
                    error instanceof WorkspaceAccessError && error.code === "unsupported_platform",
            );
            assert.equal(envCreatedCount, 0);

            // POSIX machine: on-demand read-only access works cleanly.
            const sshCwd = `ssh://dev${remoteDir}`;
            const access = app.workspaceAccess(sshCwd);

            assert.ok(access !== undefined);
            assert.equal(envCreatedCount, 1);

            const view = await access.viewFile("hello.txt");

            assert.equal(view.kind, "text");

            if (view.kind === "text") {
                assert.equal(view.text, "remote hello\n");
            }

            await assert.rejects(
                () => access.readFile(".env"),
                (error: unknown) =>
                    error instanceof WorkspaceAccessError && error.code === "forbidden",
            );

            const head = await access.gitHead();

            assert.ok(head !== undefined && "branch" in head);

            // Read-only workspaceAccess operations must not create mutating exec audit entries.
            await runtime.audit.drain();
            assert.equal(existsSync(runtime.audit.file), false);

            // Slice 1b enables read-only Files/Changes/branch routes for the live account owner while
            // keeping remote mutations and local-only routes blocked (400).
            const me = owner(app);
            const remoteSession = await newSession(app, sshCwd);

            const listed = await app.workspace.fileList(remoteSession, me);

            assert.ok(listed.files.includes("hello.txt"));
            assert.equal(listed.files.includes(".env"), false);

            const viewed = await app.workspace.viewFile(remoteSession, me, "hello.txt");

            assert.equal(viewed.kind, "text");

            const remoteChanges = await app.workspace.changes(remoteSession, me);

            assert.ok(remoteChanges.repo !== undefined);

            const remoteBranches = await app.workspace.branches(remoteSession, me);

            assert.ok(remoteBranches.head !== undefined && "branch" in remoteBranches.head);

            // Mutations and local-only endpoints remain refused (400).
            for (const call of [
                () => app.workspace.switchBranch(remoteSession, me, { name: "other" }),
                () => app.workspace.revertChange(remoteSession, me, "hello.txt"),
                async () => app.workspace.conversationPath(remoteSession, "hello.txt"),
                async () => app.workspace.conversationFile(me, remoteSession, "hello.txt"),
                async () => app.workspace.readableFile(me, remoteSession, "hello.txt"),
            ]) {
                await assert.rejects(
                    call,
                    (error: unknown) => error instanceof HttpError && error.status === 400,
                );
            }

            // Synchronous local head() still performs zero I/O and returns undefined for remote URIs.
            assert.equal(app.workspace.head(remoteSession), undefined);

            // Disabling the machine fails closed on BOTH new lookups AND existing handles.
            await runtime.registry.setEnabled("dev", false);
            runtime.sync();
            assert.equal(app.workspaceAccess(sshCwd), undefined);
            await assert.rejects(
                () => access.viewFile("hello.txt"),
                (error: unknown) =>
                    error instanceof WorkspaceAccessError && error.code === "unavailable",
            );

            // Re-enable, then close runtime -> existing handle fails closed.
            await runtime.registry.setEnabled("dev", true);
            runtime.sync();
            assert.equal((await access.viewFile("hello.txt")).kind, "text");
            runtime.close();
            assert.equal(app.workspaceAccess(sshCwd), undefined);
            await assert.rejects(
                () => access.viewFile("hello.txt"),
                (error: unknown) =>
                    error instanceof WorkspaceAccessError && error.code === "unavailable",
            );
        } finally {
            unregisterSsh();
            runtime.close();
        }
    } finally {
        await app.close();
    }
});

test("error redaction: every public failure path returns static messages without leaking markers", async () => {
    const assertRedacted = async (
        fn: () => Promise<unknown>,
        expectedCode: string,
        marker: string,
        label: string,
    ): Promise<void> => {
        await assert.rejects(
            fn,
            (error: unknown) => {
                assert.ok(error instanceof WorkspaceAccessError, `${label}: WorkspaceAccessError`);
                assert.equal(error.code, expectedCode, `${label}: expected code ${expectedCode}`);
                assert.equal(
                    error.message.includes(marker),
                    false,
                    `${label}: error.message leaked marker "${marker}": ${error.message}`,
                );

                return true;
            },
            label,
        );
    };

    // 1. Unsupported platform marker must not be echoed.
    const platformMarker = "MARKER_PLAT_71a9c2";
    const platformAccess = new EnvWorkspaceAccess({
        env: makeUntouchedStubEnv().env,
        rootPath: "/srv/app",
        platform: platformMarker,
    });

    await assertRedacted(
        () => platformAccess.listDir("."),
        "unsupported_platform",
        platformMarker,
        "unsupported platform",
    );

    // 2. checkAvailable marker must not be echoed.
    const availMarker = "MARKER_AVAIL_82b4d1";
    const availAccess = new EnvWorkspaceAccess({
        env: makeUntouchedStubEnv().env,
        rootPath: "/srv/app",
        platform: "linux",
        checkAvailable: () => `host /secret/path ${availMarker}`,
    });

    await assertRedacted(
        () => availAccess.viewFile("a.txt"),
        "unavailable",
        availMarker,
        "checkAvailable",
    );

    // 3. Non-Git FileError("invalid") and FileError("unknown") across listDir, listFiles, readFile, viewFile.
    const fileInvalidMarker = "MARKER_FILE_INVALID_93c5e0";
    const fileUnknownMarker = "MARKER_FILE_UNKNOWN_14d6f9";
    const dirFileErrorEnv = (code: "invalid" | "unknown", marker: string) =>
        ({
            ...makeUntouchedStubEnv().env,
            canonicalPath: async (p: string) => ok(p),
            fileInfo: async (p: string) =>
                ok({
                    name: p.endsWith(".txt") ? "a.txt" : "app",
                    path: p,
                    kind: p.endsWith(".txt") ? "file" : "directory",
                    size: 10,
                    mtimeMs: 0,
                } satisfies FileInfo),
            openDirReader: async () =>
                err(new FileError(code, `raw fs diagnostic /private/root ${marker}`)),
            listFiles: async () =>
                err(new FileError(code, `raw listFiles diagnostic /private/root ${marker}`)),
            openBinaryReader: async () =>
                err(new FileError(code, `raw openBinary diagnostic /private/root ${marker}`)),
        }) as unknown as ExecutionEnv;

    const invalidFileAccess = new EnvWorkspaceAccess({
        env: dirFileErrorEnv("invalid", fileInvalidMarker),
        rootPath: "/srv/app",
        platform: "linux",
    });

    await assertRedacted(
        () => invalidFileAccess.listDir("."),
        "invalid_path",
        fileInvalidMarker,
        "listDir FileError invalid",
    );
    await assertRedacted(
        () => invalidFileAccess.listFiles(),
        "invalid_path",
        fileInvalidMarker,
        "listFiles FileError invalid",
    );
    await assertRedacted(
        () => invalidFileAccess.readFile("a.txt"),
        "invalid_path",
        fileInvalidMarker,
        "readFile FileError invalid",
    );
    await assertRedacted(
        () => invalidFileAccess.viewFile("a.txt"),
        "invalid_path",
        fileInvalidMarker,
        "viewFile FileError invalid",
    );

    const unknownFileAccess = new EnvWorkspaceAccess({
        env: dirFileErrorEnv("unknown", fileUnknownMarker),
        rootPath: "/srv/app",
        platform: "linux",
    });

    await assertRedacted(
        () => unknownFileAccess.listDir("."),
        "unavailable",
        fileUnknownMarker,
        "listDir FileError unknown",
    );
    await assertRedacted(
        () => unknownFileAccess.listFiles(),
        "unavailable",
        fileUnknownMarker,
        "listFiles FileError unknown",
    );
    await assertRedacted(
        () => unknownFileAccess.readFile("a.txt"),
        "unavailable",
        fileUnknownMarker,
        "readFile FileError unknown",
    );
    await assertRedacted(
        () => unknownFileAccess.viewFile("a.txt"),
        "unavailable",
        fileUnknownMarker,
        "viewFile FileError unknown",
    );

    // 4. Raw thrown Error from non-Git and Git env calls must not leak.
    const throwMarker = "MARKER_RAW_THROW_25e7a8";
    const throwingEnv = {
        ...makeUntouchedStubEnv().env,
        canonicalPath: async () => {
            throw new Error(`unexpected internal error ${throwMarker}`);
        },
    } as unknown as ExecutionEnv;
    const throwingAccess = new EnvWorkspaceAccess({
        env: throwingEnv,
        rootPath: "/srv/app",
        platform: "linux",
    });

    await assertRedacted(
        () => throwingAccess.readFile("a.txt"),
        "unavailable",
        throwMarker,
        "raw throw in canonicalPath",
    );
    await assertRedacted(
        () => throwingAccess.gitHead(),
        "unavailable",
        throwMarker,
        "raw throw in gitHead",
    );

    // 5. Git config failure (stderr + unparseable stdout) must not leak markers.
    const gitConfigStderrMarker = "MARKER_GIT_CFG_STDERR_36f8b7";
    const gitConfigStdoutMarker = "MARKER_GIT_CFG_STDOUT_47a9c6";
    const makeGitEnv = (
        handler: (
            argv: readonly string[],
            options: Parameters<ExecutionEnv["exec"]>[1],
            ctx: Parameters<ExecutionEnv["exec"]>[2],
        ) => Promise<Awaited<ReturnType<ExecutionEnv["exec"]>>>,
    ) =>
        ({
            ...makeUntouchedStubEnv().env,
            canonicalPath: async (p: string) => ok(p),
            fileInfo: async (p: string) =>
                ok({
                    name: p.endsWith(".txt") ? "a.txt" : "repo",
                    path: p,
                    kind: p.endsWith(".txt") ? "file" : "directory",
                    size: 10,
                    mtimeMs: 0,
                } satisfies FileInfo),
            exec: async (
                command: string | readonly string[],
                options: Parameters<ExecutionEnv["exec"]>[1],
                ctx: Parameters<ExecutionEnv["exec"]>[2],
            ) => {
                const argv = Array.isArray(command) ? command : [command];

                if (argv.includes("--show-toplevel")) {
                    options?.onOutput?.("/srv/repo\n", ctx, { stream: "stdout" });

                    return ok({ exitCode: 0 });
                }

                return handler(argv, options, ctx);
            },
        }) as unknown as ExecutionEnv;

    const cfgStderrAccess = new EnvWorkspaceAccess({
        env: makeGitEnv(async (argv, options, ctx) => {
            if (argv.includes("config")) {
                options?.onOutput?.(`fatal: bad config line ${gitConfigStderrMarker}\n`, ctx, {
                    stream: "stderr",
                });

                return ok({ exitCode: 128 });
            }

            return ok({ exitCode: 0 });
        }),
        rootPath: "/srv/repo",
        platform: "linux",
    });

    await assertRedacted(
        () => cfgStderrAccess.gitChanges(),
        "git_unsafe",
        gitConfigStderrMarker,
        "git config stderr in gitChanges",
    );

    const cfgStdoutAccess = new EnvWorkspaceAccess({
        env: makeGitEnv(async (argv, options, ctx) => {
            if (argv.includes("config")) {
                options?.onOutput?.(`core.secret=${gitConfigStdoutMarker}\0`, ctx, {
                    stream: "stdout",
                });

                return ok({ exitCode: 0 });
            }

            return ok({ exitCode: 0 });
        }),
        rootPath: "/srv/repo",
        platform: "linux",
    });

    await assertRedacted(
        () => cfgStdoutAccess.gitBranches(),
        "git_unsafe",
        gitConfigStdoutMarker,
        "git config unparseable stdout in gitBranches",
    );

    // 6. Git exec ExecutionError and non-zero exit stderr across gitChanges, gitDiff, gitBranches, gitHead.
    const gitExecErrMarker = "MARKER_GIT_EXEC_ERR_58b0d5";
    const gitExitStderrMarker = "MARKER_GIT_STDERR_69c1e4";
    const gitExecErrAccess = new EnvWorkspaceAccess({
        env: makeGitEnv(async (argv) => {
            if (argv.includes("config")) {
                return ok({ exitCode: 1 });
            }

            return err(new ExecutionError("spawn_error", `ssh failure ${gitExecErrMarker}`));
        }),
        rootPath: "/srv/repo",
        platform: "linux",
    });

    await assertRedacted(
        () => gitExecErrAccess.gitHead(),
        "unavailable",
        gitExecErrMarker,
        "git exec ExecutionError in gitHead",
    );
    await assertRedacted(
        () => gitExecErrAccess.gitChanges(),
        "unavailable",
        gitExecErrMarker,
        "git exec ExecutionError in gitChanges",
    );
    await assertRedacted(
        () => gitExecErrAccess.gitDiff("a.txt"),
        "unavailable",
        gitExecErrMarker,
        "git exec ExecutionError in gitDiff",
    );
    await assertRedacted(
        () => gitExecErrAccess.gitBranches(),
        "unavailable",
        gitExecErrMarker,
        "git exec ExecutionError in gitBranches",
    );

    const gitExitStderrAccess = new EnvWorkspaceAccess({
        env: makeGitEnv(async (argv, options, ctx) => {
            if (argv.includes("config")) {
                return ok({ exitCode: 1 });
            }

            if (argv.includes("symbolic-ref") || argv.includes("--verify")) {
                return ok({ exitCode: 1 });
            }

            options?.onOutput?.(`fatal: repo stderr secret ${gitExitStderrMarker}\n`, ctx, {
                stream: "stderr",
            });

            return ok({ exitCode: 128 });
        }),
        rootPath: "/srv/repo",
        platform: "linux",
    });

    await assertRedacted(
        () => gitExitStderrAccess.gitChanges(),
        "unavailable",
        gitExitStderrMarker,
        "git exit stderr in gitChanges",
    );
    await assertRedacted(
        () => gitExitStderrAccess.gitDiff("a.txt"),
        "unavailable",
        gitExitStderrMarker,
        "git exit stderr in gitDiff",
    );
    await assertRedacted(
        () => gitExitStderrAccess.gitBranches(),
        "unavailable",
        gitExitStderrMarker,
        "git exit stderr in gitBranches",
    );
});

test("gitChanges excludes working-tree symlinks pointing to secrets or outside the workspace", async () => {
    const outer = makeTempDir("changes-symlink");
    const repo = join(outer, "repo");
    const outside = join(outer, "outside");

    mkdirSync(repo, { recursive: true });
    mkdirSync(outside, { recursive: true });
    gitInit(repo);
    writeFileSync(join(repo, "ok.txt"), "one\n");
    gitCommitAll(repo, "init");

    writeFileSync(join(repo, "ok.txt"), "two\n");
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    writeFileSync(join(outside, "outside.txt"), "OUTSIDE\n");
    symlinkSync(join(repo, ".env"), join(repo, "link-env.txt"));
    symlinkSync(join(outside, "outside.txt"), join(repo, "link-outside.txt"));

    const access = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: repo }),
        rootPath: repo,
        platform: "linux",
    });
    const changes = await access.gitChanges();
    const paths = changes.files.map((each) => each.path);

    assert.equal(changes.root, repo);
    assert.ok(paths.includes("ok.txt"));
    assert.equal(paths.includes(".env"), false);
    assert.equal(paths.includes("link-env.txt"), false);
    assert.equal(paths.includes("link-outside.txt"), false);
});
