import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import { SessionsDoc, type SessionMeta } from "../src/server/docs.ts";
import {
    type ManagedWorktreeRootRecord,
    profileTagForDataDir,
    WORKTREE_ROOT_MARKER,
    type WorktreeRootRegistry,
    type WorktreeStorageFsOps,
} from "../src/server/worktree-storage.ts";

export const loopback = process.platform === "darwin" ? "127.0.0.1" : "127.0.0.2";

export const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

export const gitIn = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export function makeTempDir(t: TestContext, prefix: string, base = tmpdir()): string {
    const dir = realpathSync.native(mkdtempSync(join(base, prefix)));

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    return dir;
}

export function initWorktreeRepo(
    dir: string,
    files: Record<string, string | Buffer> = { "app.ts": "export const v = 1;\n" },
    options: { separateGitDir?: string } = {},
): string {
    mkdirSync(dir, { recursive: true });
    gitIn(
        dir,
        "init",
        "-q",
        ...(options.separateGitDir ? [`--separate-git-dir=${options.separateGitDir}`] : []),
    );
    gitIn(dir, "config", "core.autocrlf", "false");
    gitIn(dir, "config", "user.email", "test@example.com");
    gitIn(dir, "config", "user.name", "Tester");

    for (const [rel, content] of Object.entries(files)) {
        const full = join(dir, rel);

        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
    }

    gitIn(dir, "add", "-A");
    gitIn(dir, "-c", "maintenance.auto=false", "commit", "-qm", "init");

    return realpathSync.native(dir);
}

export function findSeparateDeviceParent(): string | undefined {
    const primary = realpathSync.native(tmpdir());
    const primaryDev = lstatSync(primary, { bigint: true }).dev;

    for (const candidate of ["/var/tmp", "/tmp"]) {
        if (!existsSync(candidate)) {
            continue;
        }

        const real = realpathSync.native(candidate);

        if (lstatSync(real, { bigint: true }).dev !== primaryDev) {
            return real;
        }
    }

    return undefined;
}

export function canEnforcePosixPermissions(): boolean {
    return (
        process.platform !== "win32" &&
        typeof process.getuid === "function" &&
        process.getuid() !== 0
    );
}

export const rawLstat = (target: string) =>
    lstatSync(target, { bigint: true, throwIfNoEntry: false });

export function makeFakeDevLstat(
    devForPath: (target: string) => bigint,
): NonNullable<WorktreeStorageFsOps["lstatSync"]> {
    return (target) => {
        const stat = rawLstat(target);

        if (stat === undefined) {
            return undefined;
        }

        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
            dev: devForPath(target),
        });
    };
}

export function makeFakeSpaceFs(availableBytes: number): WorktreeStorageFsOps {
    const bsize = 4096n;
    const bavail = BigInt(Math.max(0, Math.floor(availableBytes / 4096)));

    return { statfsSync: () => ({ bsize, bavail, blocks: bavail + 1024n }) };
}

export function createRegisteredRootFixture(
    dataDir: string,
    rootPath: string,
    kind: ManagedWorktreeRootRecord["kind"],
    devOverride?: bigint,
) {
    mkdirSync(rootPath, { recursive: true, mode: 0o700 });
    const token = randomBytes(32).toString("hex");
    const marker = {
        version: 1 as const,
        profileId: profileTagForDataDir(dataDir),
        dataPath: dataDir,
        token,
        kind,
        createdAt: Date.now(),
    };

    writeFileSync(join(rootPath, WORKTREE_ROOT_MARKER), JSON.stringify(marker), { mode: 0o600 });
    const stat = rawLstat(rootPath)!;
    const record: ManagedWorktreeRootRecord = {
        path: rootPath,
        rootId: `${devOverride ?? stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
        token,
        kind,
        createdAt: marker.createdAt,
    };
    const registry: WorktreeRootRegistry = {
        version: 1,
        profileId: marker.profileId,
        roots: [record],
    };

    return { marker, record, registry };
}

export async function openWorktreeApp(
    t: TestContext | undefined,
    options: {
        dataDir: string;
        defaultCwd: string;
        provider: unknown;
        worktreesDir?: string;
        worktreeCompletionGraceMs?: number;
        worktreeFsOps?: WorktreeStorageFsOps;
        now?: () => number;
        clockCheckMs?: number;
        /** Whether finished workers go by themselves too. */
        finishedGo?: boolean;
    },
): Promise<PocketApp> {
    const { oldProfile } = await import("./helpers.ts");
    const { PocketApp } = await import("../src/server/app.ts");
    const { setFinishedGoForTest } = await import("../src/server/worktree-auto-cleanup.ts");

    setFinishedGoForTest(options.finishedGo === true);

    await oldProfile(options.dataDir);
    const app = await PocketApp.open({
        dataDir: options.dataDir,
        defaultCwd: options.defaultCwd,
        supervised: false,
        browser: null,
        ...(options.worktreesDir === undefined ? {} : { worktreesDir: options.worktreesDir }),
        ...(options.worktreeCompletionGraceMs === undefined
            ? {}
            : { worktreeCompletionGraceMs: options.worktreeCompletionGraceMs }),
        ...(options.worktreeFsOps === undefined ? {} : { worktreeFsOps: options.worktreeFsOps }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.clockCheckMs === undefined ? {} : { clockCheckMs: options.clockCheckMs }),
        configureModels: (models) => models.registerNativeProvider(options.provider as never),
        log: () => {},
    });

    t?.after(() => app.close());
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

    return app;
}

export async function startPrivateHttp(
    t: TestContext | undefined,
    app: PocketApp,
): Promise<{ base: string; server: Server }> {
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: loopback, port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
    t?.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();

    assert.ok(address && typeof address === "object");

    return { base: `http://${loopback}:${address.port}`, server };
}

export function authHeaders(token: string, post = false): Record<string, string> {
    return {
        authorization: `Bearer ${token}`,
        ...(post ? { "x-pocket": "1", "content-type": "application/json" } : {}),
    };
}

export const apiGet = (base: string, path: string, token?: string): Promise<Response> =>
    fetch(`${base}${path}`, token === undefined ? undefined : { headers: authHeaders(token) });

export const apiPost = (
    base: string,
    path: string,
    token: string,
    body: unknown,
): Promise<Response> =>
    fetch(`${base}${path}`, {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify(body),
    });

export function expectHttpStatus(status: number, messageMatch?: RegExp | string) {
    return (error: unknown): boolean => {
        const err = error as { status?: number; message?: string };

        if (err.status !== status) {
            return false;
        }

        if (messageMatch === undefined) {
            return true;
        }

        const text = err.message ?? "";

        return typeof messageMatch === "string"
            ? text.includes(messageMatch)
            : messageMatch.test(text);
    };
}

export function createGate() {
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
    });
    const waitRelease = new Promise<void>((resolve) => {
        release = resolve;
    });

    return {
        entered,
        release,
        async hold() {
            markEntered();
            await waitRelease;
        },
    };
}

export async function commitSessionMeta(
    app: PocketApp,
    ctx: Parameters<PocketApp["harness"]["commit"]>[1],
    id: ConversationId,
    mutate: (meta: SessionMeta) => void,
): Promise<void> {
    await app.harness.commit(async (tx) => {
        mutate((await tx.doc(SessionsDoc)).items[String(id)]!);
    }, ctx);
}
