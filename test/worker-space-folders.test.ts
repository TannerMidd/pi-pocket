// The clean-up of finished workers and the helpers for project folders together: the server itself never waits for the
// disk of a project or of the worktrees, also when a worker's folder goes and comes back.
import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { ConversationId } from "@earendil-works/pi-durable";
import { FOLDER_LIMITS } from "../src/server/folders.ts";
import { echo, owner, say, scriptedModel, until } from "./helpers.ts";
import { gitIn, initWorktreeRepo, openWorktreeApp } from "./worktree-helpers.ts";

const HOUR = 60 * 60 * 1000;
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "pp-wsf-")));
/** The disk of the project and of the worktrees. */
const far = join(base, "far");
const flag = join(base, "hangs");
const slowFs = pathToFileURL(join(import.meta.dirname, "load", "slow-fs.mjs")).href;

mkdirSync(join(far, "trees"), { recursive: true });
process.env.SLOW_FOLDER = far;
process.env.SLOW_FLAG = flag;
process.env.NODE_OPTIONS = `--import=${slowFs}`;
await import(slowFs);
const { calls } = (globalThis as never as { slowFs: { calls: Map<string, number> } }).slowFs;

after(() => {
    rmSync(flag, { force: true });
    rmSync(base, { recursive: true, force: true });
});

test("a worker's folder on another disk goes and comes back with no wait of the server for that disk", async (t) => {
    const repo = initWorktreeRepo(join(far, "repo"), {
        ".gitignore": "local.env\n",
        ".worktreeinclude": "local.env\n",
        "app.ts": "export const v = 1;\n",
    });

    writeFileSync(join(repo, "local.env"), "KEY=1\n");
    const dataDir = join(base, "data");
    let ahead = 0;

    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "worktree-finished-since"), "1");
    const app = await openWorktreeApp(t, {
        dataDir,
        defaultCwd: base,
        worktreesDir: join(far, "trees"),
        provider: scriptedModel(echo).provider,
        now: () => Date.now() + ahead,
        finishedGo: true,
    });

    app.classifyRunOutcome = () => Promise.resolve("Completed");
    const cleanup = app.sessionCleanup.autoWorktreeCleanup;
    const metaOf = (id: ConversationId) => app.sessionMeta(id);

    const wait = (hours: number) => {
        ahead += hours * HOUR;
        cleanup.rescheduleCompletionReleases();
    };

    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead" },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "ready");
    calls.clear();
    const { session, address } = await app.linkedSessions.start(
        lead.id,
        { title: "far", message: "do it", worktree: true },
        "far",
    );
    const reported = () =>
        until(
            () => metaOf(session)?.worktreeReleaseHandoff?.trigger === "report",
            "its time started",
            60_000,
        );

    await reported();
    const { path } = metaOf(session)!.worktree!;

    assert.ok(path.startsWith(join(far, "trees")), path);
    assert.deepEqual([...calls], [], "start");

    // The test's own calls count too.
    writeFileSync(join(path, "left.ts"), "left\n");
    await app.workerSpace.env({ conversationId: Number(session), command: "", cwd: path });
    const scratch = app.workerSpace.folder(session);

    calls.clear();
    // Its disk does not answer when its time ends: it stays, and the server goes on.
    FOLDER_LIMITS.readMs = 400;
    writeFileSync(flag, "");
    wait(2.1);
    await until(() => metaOf(session)?.worktreeReleaseHandoff?.kept !== undefined, "kept", 60_000);
    assert.deepEqual([...calls], [], "a disk that hangs");
    rmSync(flag, { force: true });
    FOLDER_LIMITS.readMs = 10_000;
    await delay(FOLDER_LIMITS.restMs / 10);
    assert.ok(existsSync(path), "it stays");

    calls.clear();
    await until(
        async () => {
            const handoff = metaOf(session)?.worktreeReleaseHandoff;

            if (handoff !== undefined) {
                cleanup.scheduleCompletionRelease(session, handoff.token, { reschedule: true });
                await delay(2000);
            }

            return metaOf(session)?.worktreeReleased?.branchWork !== undefined;
        },
        "gone",
        90_000,
    );
    assert.deepEqual([...calls], [], "clean-up");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(scratch), false, "its scratch folder went in the same go");

    // Longer than a look at a disk counts, as when new work comes the next day.
    await delay(10_500);
    calls.clear();
    await app.linkedSessions.send(lead.id, { to: address, message: "more" }, "more-1");
    await reported();
    assert.deepEqual([...calls], [], "back");
    assert.equal(metaOf(session)?.worktree?.path, path);
    assert.equal(readFileSync(join(path, "left.ts"), "utf8"), "left\n");
    assert.equal(readFileSync(join(path, "local.env"), "utf8"), "KEY=1\n", ".worktreeinclude");
    assert.equal(gitIn(path, "status", "--porcelain"), "");

    calls.clear();
    await app.workerSpace.notice(owner(app).id);
    assert.ok((await app.workerSpace.heldBy([Number(session)])) > 0, "it is measured");
    assert.deepEqual([...calls], [], "sizes");
});
