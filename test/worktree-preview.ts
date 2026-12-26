/**
 * Shows what an update does with old worktrees, on made-up records in a temporary folder: 31 linked workers that an
 * older version kept, then the first start of this version, the owner's OK, a restart in the 2 hours, and the
 * time after them. It prints what the Worktrees screen says of each, and fails when something else happens.
 *
 *   node test/worktree-preview.ts [image.jpg]     (with a path: also pictures of the notice and that screen, by a Chromium)
 */
// helpers.ts first: it points Pi's folder at a temporary one before anything from src/ loads.
import { cleanUp, context, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import type { WorktreeReleaseStatus } from "../src/server/worktree-auto-cleanup.ts";
import { scanWorktreeInventory } from "../src/server/worktree-inventory.ts";
import { initWorktreeRepo, openWorktreeApp, startPrivateHttp } from "./worktree-helpers.ts";

const TWO_HOURS = 2 * 60 * 60 * 1000;
const MODEL = { model: { provider: "faux", modelId: "faux-1" } };
const dataDir = join(root, "preview-data");
const repo = initWorktreeRepo(join(root, "preview-repo"), {
    ".gitignore": "__pycache__/\n",
    "app.py": "print(1)\n",
});
const open = (now?: () => number) =>
    openWorktreeApp(undefined, {
        dataDir,
        defaultCwd: repo,
        provider: scriptedModel().provider,
        now,
    });

let app: PocketApp = await open();
const lead = await app.commands.createSession(owner(app), { cwd: repo, title: "Lead" }, MODEL);

await say(app, lead.id, "ready");

type Worker = Awaited<ReturnType<typeof app.linkedSessions.start>> & { path: string };
const archive = (worker: Worker, archived = true) =>
    app.linkedSessions.archive(
        lead.id,
        { to: worker.address, archived },
        `${worker.address}-${String(archived)}`,
    );
const accept = (worker: Worker) =>
    app.linkedSessions.accept(lead.id, { to: worker.address }, `${worker.address}-accept`);
const byHand = (worker: Worker, archived = true) =>
    app.commands.updateSession(worker.session, owner(app), { archived });

const cache = ({ path }: Worker) => {
    mkdirSync(join(path, "__pycache__"));
    writeFileSync(join(path, "__pycache__", "app.pyc"), "x");
};

const visitor = async (worker: Worker, title: string, ofLead: boolean) => {
    const { id } = await app.commands.createSession(owner(app), { cwd: worker.path, title }, MODEL);

    if (ofLead) {
        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(id)]!.linkedFrom = { id: Number(lead.id) };
        }, context);
    }
};

const kinds: [name: string, count: number, goes: boolean, make: (w: Worker) => Promise<unknown>][] =
    [
        ["Archived by the lead", 8, true, archive],
        ["Accepted", 4, true, accept],
        ["Archived, ignored files", 5, true, (w) => (cache(w), archive(w))],
        ["Accepted, ignored files", 3, true, (w) => (cache(w), accept(w))],
        [
            "Archived, uncommitted work",
            2,
            true,
            (w) => (writeFileSync(join(w.path, "left.py"), "left\n"), archive(w)),
        ],
        [
            "Archived, idle reviewer",
            3,
            false,
            async (w) => {
                await visitor(w, "Reviewer", true);
                await archive(w);
            },
        ],
        [
            "Archived, other person's session",
            1,
            false,
            async (w) => {
                await visitor(w, "Other work", false);
                await archive(w);
            },
        ],
        ["Archived by a person", 3, false, (w) => byHand(w)],
        [
            "Archived, restored, used again",
            2,
            false,
            async (w) => {
                await archive(w);
                await byHand(w, false);
                await say(app, w.session, "more work");
                await byHand(w);
            },
        ],
    ];
const workers: { worker: Worker; kind: string; goes: boolean }[] = [];

for (const [kind, count, goes, make] of kinds) {
    for (let n = 1; n <= count; n++) {
        const title = `${kind} ${String(n)}`;
        const started = await app.linkedSessions.start(
            lead.id,
            { title, message: "work", worktree: true },
            title,
        );

        await until(
            () =>
                !app.isBusy(started.session) &&
                !app.linkedSessions.hasPendingReport(started.session),
            title,
            60_000,
        );
        const worker = { ...started, path: app.sessionMeta(started.session)!.worktree!.path };

        await make(worker);
        workers.push({ worker, kind, goes });
    }
}

assert.equal(workers.length, 31);
// As an older version left them: it took no release from a lead's archive, or took it away.
await app.harness.commit(async (tx) => {
    for (const meta of Object.values((await tx.doc(SessionsDoc)).items)) {
        delete meta.worktreeReleaseHandoff;
    }
}, context);
await app.close();
rmSync(join(dataDir, "worktree-releases-adopted"), { force: true });

/** What the Worktrees screen says, as soon as the start took over the old ones. */
async function listed(): Promise<Map<string, WorktreeReleaseStatus | undefined>> {
    await until(() => existsSync(join(dataDir, "worktree-releases-adopted")), "take-over", 60_000);
    const { folders } = await scanWorktreeInventory(app);

    return new Map(folders.map((folder) => [folder.path, folder.release]));
}

const times = () =>
    workers.map(({ worker }) => app.sessionMeta(worker.session)?.worktreeReleaseHandoff?.at);

app = await open();
const lookAtNotice = () => app.sessionCleanup.oldReleasesNotice(owner(app).id);

// Also the 4 that another session holds.
assert.deepEqual((await lookAtNotice())?.asks, { folders: 26, branches: 0 });
const updatedAt = Date.now();

await app.sessionCleanup.startOldReleases(owner(app).id);
const first = await listed();
const counts = new Map<string, number>();

for (const { worker, kind, goes } of workers) {
    const says = first.get(worker.path);
    const line = `${goes ? "goes " : "stays"} | ${kind} | ${says === undefined ? "" : "goesAt" in says ? `goes in ${String(Math.round((says.goesAt - Date.now()) / 60_000))} min` : "stays" in says ? `stays: ${says.stays}` : `not released: ${says.notReleased}`}`;

    counts.set(line, (counts.get(line) ?? 0) + 1);
    assert.equal(existsSync(worker.path), true, "nothing goes at the start");
    assert.equal(says !== undefined && "goesAt" in says, goes, line);
}

for (const [line, count] of counts) {
    console.log(`${String(count).padStart(2)} | ${line}`);
}

const notice = await lookAtNotice();

assert.deepEqual([notice?.goes, notice?.stays], [22, 9]);

if (process.argv[2] === undefined) {
    app.sessionCleanup.closeOldReleasesNotice(owner(app).id);
} else {
    await picture(process.argv[2]);
}

assert.equal(await lookAtNotice(), undefined, "once closed, it never comes again");

const started = times();

assert.ok(started.every((at) => at === undefined || at >= updatedAt));
await app.close();

app = await open();
await listed();
assert.deepEqual(times(), started, "a restart does not start the time again");
await app.close();

app = await open(() => Date.now() + TWO_HOURS);
await until(
    () => workers.every(({ worker, goes }) => !goes || !existsSync(worker.path)),
    "those that go are gone",
    300_000,
);

for (const { worker, kind, goes } of workers) {
    assert.equal(existsSync(worker.path), !goes, kind);
}

const gone = workers.filter(({ goes }) => goes).length;

console.log(
    `After 2 hours: ${String(gone)} went, ${String(workers.length - gone)} stay, as listed.`,
);
await app.close();
cleanUp();
process.exit(0);

async function picture(file: string): Promise<void> {
    const { base, server } = await startPrivateHttp(undefined, app);
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "browser-")),
        load: async () => undefined,
        save: () => {},
    });
    const page = await browsers.open(1);
    const shows = (script: string, what: string) =>
        until(async () => (await page.evaluate(script)) === "true", what, 60_000);

    await page.setViewport({ width: 1100, height: 1000, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    // The bar of the first start, also after a reload, then the list that it opens.
    const bar = `document.querySelector(".old-worktrees-bar")`;
    const says = `return String(/22 finished worktrees will be removed at .+\\. 9 stay\\./.test(${bar}?.textContent ?? ""));`;

    await shows(says, "bar");
    await page.evaluate("location.reload();");
    await shows(says, "bar after a reload");
    const save = async (to: string) =>
        writeFileSync(to, Buffer.from((await page.screenshot()).data, "base64"));

    await save(file.replace(/(\.\w+)?$/, "-notice$1"));
    assert.match(
        await page.evaluate(`return ${bar}.textContent;`),
        /deleted for good, with ignored files, \.env files, and copies of projects.*turn this off in the setting/s,
    );
    await page.evaluate(
        `[...${bar}.querySelectorAll(".button")].find((each) => each.textContent.trim() === "Setting").click();`,
    );
    await shows(
        `return String(document.querySelector('[data-section="worktree-settings"]') !== null);`,
        "the button opens the setting",
    );
    await page.evaluate(`(await import("/store.js")).closeSheet();`);
    // The clean-up runs with the list's module off too, so the bar stays.
    const hasList = `/Show list/.test(${bar}?.textContent ?? "Show list")`;

    await app.setExtensionEnabled(owner(app), "session-cleanup.ts", false);
    await shows(`return String(!${hasList});`, "the bar without its list");
    await page.evaluate("location.reload();");
    await shows(`return String(!${hasList});`, "the bar after a reload, with the module off");
    await app.setExtensionEnabled(owner(app), "session-cleanup.ts", true);
    await shows(`return String(${bar} !== null && ${hasList});`, "the list is back");
    await page.evaluate(`${bar}.querySelector(".button").click();`);
    await shows(
        `return String(document.querySelectorAll(".cleanup-inv-release").length > 3);`,
        "list of worktrees",
    );
    await page.evaluate(
        `[...document.querySelectorAll(".cleanup-inv-release")].find((each) => /^\\s*Stays: /.test(each.textContent))?.scrollIntoView({ block: "center" });`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await save(file);
    await browsers.closeAll();
    server.closeAllConnections();
    server.close();
}
