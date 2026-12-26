import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import { owner, say, scriptedModel, until } from "./helpers.ts";
import { gitIn, initWorktreeRepo, makeTempDir, openWorktreeApp } from "./worktree-helpers.ts";

const HOUR = 60 * 60 * 1000;
const MODEL = { model: { provider: "faux", modelId: "faux-1" } };

async function setup(t: TestContext, worktree = true) {
    const base = makeTempDir(t, "pp-ws-");
    const repo = initWorktreeRepo(join(base, "repo"), {
        ".gitignore": "ignored/\n",
        "app.ts": "export const v = 1;\n",
    });
    const clock = { ahead: 0 };
    const app = await openWorktreeApp(t, {
        dataDir: join(base, "data"),
        defaultCwd: repo,
        provider: scriptedModel().provider,
        now: () => Date.now() + clock.ahead,
    });
    const lead = await app.commands.createSession(owner(app), { cwd: repo, title: "Lead" }, MODEL);

    await say(app, lead.id, "ready");
    const { session, address } = await app.linkedSessions.start(
        lead.id,
        { title: "Worker", message: "do it", worktree },
        "start",
    );
    const idle = () =>
        until(
            () => !app.isBusy(session) && !app.linkedSessions.hasPendingReport(session),
            "worker idle",
        );

    await idle();
    const { path, branch } = app.sessionMeta(session)?.worktree ?? { path: repo, branch: "" };

    await envOf(app, session, path);

    return {
        repo,
        app,
        lead: lead.id,
        session,
        address,
        path,
        branch,
        scratch: app.workerSpace.folder(session),
        idle,
        accept: (request: string) => app.linkedSessions.accept(lead.id, { to: address }, request),
        /** Let hours go by, for the timers too. */
        wait: async (hours: number) => {
            clock.ahead += hours * HOUR;
            app.sessionCleanup.autoWorktreeCleanup.rescheduleCompletionReleases();
            await new Promise((resolve) => setTimeout(resolve, 300));
        },
    };
}

const envOf = (app: PocketApp, id: ConversationId, cwd: string) =>
    app.workerSpace.env({ conversationId: Number(id), command: "", cwd });

test("a worker gets a scratch folder and its lead does not, and without an acceptance its folders stay", async (t) => {
    const { app, lead, session, path, repo, scratch, wait } = await setup(t);
    const env = await envOf(app, session, path);

    assert.equal(env?.["PI_POCKET_SCRATCH"], scratch);
    assert.ok(existsSync(join(scratch, "t")));
    assert.equal(await envOf(app, lead, repo), undefined);

    await wait(1000);
    assert.ok(existsSync(path));
    assert.ok(existsSync(scratch));
});

test("2 hours after the acceptance the worktree and the scratch folder go, and unsaved work is on the branch", async (t) => {
    const { app, session, path, branch, repo, scratch, accept, wait } = await setup(t);

    writeFileSync(join(path, "left.ts"), "left\n");
    writeFileSync(join(scratch, "t", "big"), "x");
    // Its remote is the worktree.
    gitIn(path, "clone", "-q", ".", join(scratch, "copy"));
    await accept("accept");
    await wait(1.9);
    assert.ok(existsSync(path) && existsSync(scratch), "it has 2 hours");

    await wait(0.2);
    await until(() => app.sessionMeta(session)?.worktreeReleased?.branchWork === "kept", "gone");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(scratch), false);
    assert.equal(gitIn(repo, "show", `${branch}:left.ts`), "left");
});

test("new work after the acceptance keeps the folders until the next one", async (t) => {
    const { app, lead, session, address, path, scratch, idle, accept, wait } = await setup(t);

    await accept("accept-1");
    await app.linkedSessions.send(lead, { to: address, message: "more" }, "more");
    await idle();
    await wait(1000);
    assert.ok(existsSync(path) && existsSync(scratch));

    await accept("accept-2");
    await wait(2.1);
    await until(() => app.sessionMeta(session)?.worktreeReleased?.state === "released", "gone");
    assert.equal(existsSync(scratch), false);
});

test("a clone with work that is on no remote goes too, and a folder that Pi Pocket did not make stays", async (t) => {
    const { app, repo, session, path, scratch, accept, wait } = await setup(t);

    gitIn(scratch, "clone", "-q", repo, "clone");
    writeFileSync(join(scratch, "clone", "new.ts"), "only here\n");
    await accept("accept");
    await wait(2.1);
    await until(() => app.sessionMeta(session)?.worktreeReleased?.state === "released", "gone");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(scratch), false);

    const other = 987_654 as unknown as ConversationId;

    mkdirSync(app.workerSpace.folder(other));
    await assert.rejects(app.workerSpace.remove(other), /did not make/);
    assert.ok(existsSync(app.workerSpace.folder(other)));
});

test("the work of another Git worktree in the scratch folder is saved on its branch first", async (t) => {
    const { app, repo, session, scratch, accept, wait } = await setup(t);

    gitIn(repo, "worktree", "add", "-q", "-b", "inner", join(scratch, "inner"));
    writeFileSync(join(scratch, "inner", "new.ts"), "only here\n");
    await accept("accept");
    await wait(2.1);
    await until(() => app.sessionMeta(session)?.worktreeReleased?.state === "released", "gone");
    assert.equal(existsSync(scratch), false);
    assert.equal(gitIn(repo, "show", "inner:new.ts"), "only here");
    assert.ok(!gitIn(repo, "worktree", "list").includes("inner"));
});

test("Remove worktree keeps a clone with work that is on no remote, unless it is forced", async (t) => {
    for (const force of [false, true]) {
        const { app, repo, session, path, scratch } = await setup(t);

        gitIn(scratch, "clone", "-q", repo, "clone");
        writeFileSync(join(scratch, "clone", "new.ts"), "only here\n");
        await app.commands.removeWorktree(session, owner(app), force);
        assert.equal(existsSync(path), false);
        assert.equal(existsSync(join(scratch, "clone", "new.ts")), !force);
    }
});

test("a worker without a worktree: only its scratch folder goes, and only after the acceptance", async (t) => {
    const { app, session, path, repo, scratch, accept, wait } = await setup(t, false);

    assert.equal(path, repo);
    writeFileSync(join(scratch, "t", "big"), "x");
    writeFileSync(join(repo, "new.ts"), "uncommitted\n");
    await wait(1000);
    assert.ok(existsSync(scratch), "nobody accepted it");

    await accept("accept");
    await wait(1.9);
    assert.ok(existsSync(scratch), "it has 2 hours");
    await wait(0.2);
    await until(() => !existsSync(scratch), "gone");
    await until(() => app.sessionMeta(session)?.worktreeReleaseHandoff === undefined, "done");
    assert.equal(readFileSync(join(repo, "new.ts"), "utf8"), "uncommitted\n");
    assert.equal(readFileSync(join(repo, "app.ts"), "utf8"), "export const v = 1;\n");

    // It can go on, with a new folder.
    await say(app, session, "more");
    await envOf(app, session, path);
    assert.ok(existsSync(scratch));
});

test("Remove worktree takes the scratch folder too", async (t) => {
    const { app, session, path, scratch } = await setup(t);

    await app.commands.removeWorktree(session, owner(app), false);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(scratch), false);
});
