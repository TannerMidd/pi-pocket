import {
    type App,
    cleanUp,
    context,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { repositoryId } from "../src/server/worktrees.ts";
import { createHandler } from "../src/server/http.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const dataDir = join(root, "ui-data");
const repo = join(root, "ui-repo");
const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function waitForSelector(selector: string, what = selector): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        what,
        10_000,
    );
}

async function click(selector: string): Promise<void> {
    await waitForSelector(selector);
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function openCleanupSheet(sheet = "cleanup"): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(`
                const { moduleSheetReady } = await import("/extension-ui.js");
                return JSON.stringify(moduleSheetReady("session-cleanup", "${sheet}"));
            `)) === true,
        "session-cleanup browser module ready",
        15_000,
    );
    await page.evaluate(`
        const { openModuleSheet } = await import("/extension-ui.js");
        openModuleSheet("session-cleanup", "${sheet}");
    `);
    await waitForSelector(".cleanup-sheet", "cleanup sheet open");
}

async function createWorktreeSession(title: string): Promise<ConversationId> {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: repo,
        title,
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return id;
}

async function archiveAndAge(id: ConversationId, ageDays: number): Promise<void> {
    await app.commands.updateSession(id, owner(app), { archived: true });
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.updatedAt = Date.now() - ageDays * DAY_MS;
    }, context);
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(repo, { recursive: true });
    gitIn(repo, "init", "-q");
    gitIn(repo, "config", "core.autocrlf", "false");
    gitIn(repo, "config", "user.email", "t@example.com");
    gitIn(repo, "config", "user.name", "T");
    writeFileSync(join(repo, "main.ts"), "export const ui = 1;\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", "init");

    app = await openApp(scriptedModel(), dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "browser-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await waitForSelector(".layout", "app shell loaded");
});

after(async () => {
    app?.sessionCleanup.autoWorktreeCleanup.setBudgetForTest();
    await browsers?.closeAll().catch(() => undefined);
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("Worker folders shows each worker in one row, with the rest in its detail", real, async () => {
    const goes = await createWorktreeSession("UI goes");
    const kept = await createWorktreeSession("UI stays");

    writeFileSync(
        join(app.sessionMeta(kept)!.worktree!.path, "large.bin"),
        Buffer.alloc(2_000_000, 1),
    );
    await app.harness.commit(async (tx) => {
        for (const id of [goes, kept]) {
            (await tx.doc(SessionsDoc)).items[String(id)]!.linkedFrom = { id: 999_999 };
        }
    }, context);
    const { id: finished } = await app.commands.createSession(owner(app), {
        cwd: repo,
        title: "UI finished",
    });

    gitIn(repo, "branch", "pocket/ui-kept");
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(finished)]!.worktreeReleased = {
            branch: "pocket/ui-kept",
            source: repo,
            at: Date.now(),
            state: "released",
            branchWork: "kept",
            envLeft: true,
            gitDir: join(repo, ".git"),
            repoId: await repositoryId(join(repo, ".git")),
        };
    }, context);
    const cleanup = app.sessionCleanup.autoWorktreeCleanup;
    const releaseStatus = cleanup.releaseStatus.bind(cleanup);

    cleanup.releaseStatus = async (id, ...rest) =>
        id === Number(goes)
            ? { goesAt: Date.now() + 60_000 }
            : id === Number(kept)
              ? { stays: 'The session "Other work" uses it.' }
              : releaseStatus(id, ...rest);

    try {
        await openCleanupSheet("workers");
        await waitForSelector('[data-section="worker-folders"] .wf-item', "workers listed");
        const rows = await inPage<string[][]>(`
            return JSON.stringify([...document.querySelectorAll('[aria-label="Worker folders"] > .wf-item')]
                .map((row) => [...row.querySelectorAll(".wf-open > span")].map((each) => each.textContent.trim())));
        `);

        assert.deepEqual(
            rows.map(([title]) => title),
            ["UI stays", "UI goes"],
            "the largest first",
        );
        assert.equal(rows[0]![2], "Kept");
        assert.match(rows[1]![2]!, /^Goes at .*\d+:\d\d/);
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".wf-detail") !== null);`,
            ),
            false,
        );
        await click('[data-action="details"]');
        await waitForSelector(".wf-detail", "the detail of the first");
        const detail = await inPage<string>(
            `return JSON.stringify(document.querySelector(".wf-detail").textContent);`,
        );

        assert.match(detail, /The session "Other work" uses it\./);
        assert.ok(detail.includes(app.sessionMeta(kept)!.worktree!.branch));

        // A finished worker whose work is nowhere else: only its branch is left, with a button to delete it.
        const branchLine = await inPage<string>(
            `return JSON.stringify(document.querySelector('[data-section="kept-branches"]').textContent.replace(/\\s+/g, " "));`,
        );

        assert.match(branchLine, /1 branch with unmerged work.*UI finished.*pocket\/ui-kept/);
        assert.match(branchLine, /Its \.env files are not on the branch\./);
        await click('[data-action="delete-branch"]');
        await waitForSelector('[data-action="confirm-delete-branch"]', "asks first");
        assert.notEqual(gitIn(repo, "branch", "--list", "pocket/ui-kept"), "");
        await click('[data-action="confirm-delete-branch"]');
        await until(
            () => app.sessionMeta(finished)?.worktreeReleased?.branchWork === "gone",
            "branch deleted",
        );
        assert.equal(gitIn(repo, "branch", "--list", "pocket/ui-kept"), "");
    } finally {
        cleanup.releaseStatus = releaseStatus;
        await page.navigate(base);
        await waitForSelector(".layout", "app shell loaded");
    }
});

test(
    "worktree inventory and opt-in auto-cleanup UI work cleanly across desktop, phone, and short landscape",
    real,
    async () => {
        const eligibleId = await createWorktreeSession("UI eligible idle");
        const dirtyId = await createWorktreeSession("UI dirty worktree");
        const missingId = await createWorktreeSession("UI stale reg");

        await archiveAndAge(eligibleId, 45);
        await archiveAndAge(dirtyId, 45);
        await archiveAndAge(missingId, 45);

        const eligibleTree = app.sessionMeta(eligibleId)!.worktree!;
        const dirtyTree = app.sessionMeta(dirtyId)!.worktree!;
        const missingTree = app.sessionMeta(missingId)!.worktree!;

        writeFileSync(join(dirtyTree.path, "dirty.txt"), "changes\n");
        rmSync(missingTree.path, { recursive: true, force: true });
        gitIn(repo, "branch", "pocket/ui-orphan-branch");

        for (let i = 1; i <= 6; i++) {
            gitIn(repo, "branch", `pocket/ui-retained-branch-${i}`);
        }

        const orphanDir = join(app.managedStorage.root("worktrees"), "ui-orphan-folder");

        mkdirSync(orphanDir, { recursive: true });
        writeFileSync(join(orphanDir, "note.txt"), "keep\n");

        const errors: string[] = [];

        await page.evaluate(`
        window.__ppErrors = [];
        window.addEventListener("error", (e) => window.__ppErrors.push(e.message || String(e)));
        window.addEventListener("unhandledrejection", (e) => window.__ppErrors.push(String(e.reason)));
    `);

        await openCleanupSheet("workers");
        await waitForSelector('[data-section="other-folders"]', "folders of no worker");
        const others = await inPage<{ removes: number; orphan: boolean }>(`
            const rows = [...document.querySelectorAll('[data-section="other-folders"] .wf-item')];

            document.querySelector('[data-section="other-folders"]').open = true;

            return JSON.stringify({
                orphan: rows.some((row) => row.dataset.kind === "orphan"),
                removes: document.querySelectorAll('[data-action="remove-worktree"]').length,
            });
        `);

        assert.deepEqual(others, { orphan: true, removes: 0 });

        /** Open the detail of the row with this title. */
        const detailOf = async (title: string) => {
            await page.evaluate(`
                [...document.querySelectorAll(".wf-item")]
                    .find((row) => row.querySelector(".cleanup-title").textContent === ${JSON.stringify(title)})
                    .querySelector('[data-action="details"]').click();
            `);
            await waitForSelector(".wf-detail", `detail of ${title}`);
        };

        await detailOf("ui-orphan-folder");
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector(".wf-detail").textContent);`,
                    )
                ).includes("Unowned folder"),
            "why it stays",
        );
        await waitForSelector(
            `.wf-item[data-kind="orphan"] .wf-detail:not(:has([data-action="remove-worktree"]))`,
            "an orphan has no button",
        );

        for (const [label, viewport] of [
            ["desktop", { width: 1280, height: 800, scale: 1, mobile: false }],
            ["phone", { width: 390, height: 844, scale: 2, mobile: true }],
            ["short landscape", { width: 667, height: 375, scale: 2, mobile: true }],
        ] as const) {
            await page.setViewport(viewport);
            const { over, low } = await inPage<{ over: number; low: number }>(`
                const body = document.querySelector(".cleanup-sheet").closest(".sheet-body");

                return JSON.stringify({
                    over: body.scrollWidth - body.clientWidth,
                    low: Math.min(...[...document.querySelectorAll(".wf-open")]
                        .map((row) => row.getBoundingClientRect().height)
                        .filter((height) => height > 0)),
                });
            `);

            assert.ok(over <= 1, `${label}: the list must not overflow (${over})`);
            assert.ok(low >= 38, `${label}: a row is easy to tap (${low})`);
        }

        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await detailOf("UI eligible idle");
        await click(`[data-action="remove-worktree"][data-session-id="${eligibleId}"]`);
        await until(() => !existsSync(eligibleTree.path), "worktree removed via UI", 10_000);
        assert.ok(app.sessionMeta(eligibleId) !== undefined, "session stays");
        assert.equal(
            gitIn(repo, "branch", "--list", eligibleTree.branch),
            eligibleTree.branch,
            "branch stays",
        );
        assert.equal(existsSync(orphanDir), true, "orphan folder untouched");
        await page.navigate(base);
        await waitForSelector(".layout", "app shell loaded");
        await page.evaluate(`
        window.__ppErrors = [];
        window.addEventListener("error", (e) => window.__ppErrors.push(e.message || String(e)));
        window.addEventListener("unhandledrejection", (e) => window.__ppErrors.push(String(e.reason)));
    `);
        await openCleanupSheet();
        await waitForSelector("[data-auto-state]", "the setting for archived sessions");

        const autoInitial = await inPage<string>(
            `return JSON.stringify(document.querySelector('[data-auto-state]')?.dataset.autoState ?? "")`,
        );

        assert.equal(autoInitial, "off", "auto-cleanup starts disabled");

        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
            maxEvaluations: 1,
            maxRunMs: 60_000,
        });

        try {
            await click('[data-action="preview-auto-cleanup"]');
            await waitForSelector(
                '[data-preview-incomplete="true"]',
                "truncated preview notice shown",
            );
            const incompleteText = await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-preview-incomplete="true"]')?.textContent ?? "")`,
            );

            assert.match(incompleteText, /1 of 2 archived worktrees/i);
        } finally {
            app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest();
        }

        await click('[data-action="start-enable-auto-cleanup"]');
        await waitForSelector('[data-section="auto-enable-confirm"]', "enable confirmation shown");
        await waitForSelector(
            '[data-section="auto-cleanup-preview"]',
            "preview shown before opt-in",
        );

        await click('[data-action="confirm-enable-auto-cleanup"]');
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('[data-auto-state]')?.dataset.autoState ?? "")`,
                )) === "on",
            "auto-cleanup enabled in UI",
            10_000,
        );
        assert.equal(app.config.worktreeAutoCleanup.enabled, true);

        await click('[data-action="disable-auto-cleanup"]');
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('[data-auto-state]')?.dataset.autoState ?? "")`,
                )) === "off",
            "auto-cleanup disabled in UI",
            10_000,
        );
        assert.equal(app.config.worktreeAutoCleanup.enabled, false);

        const pageErrors = await inPage<string[]>(`return JSON.stringify(window.__ppErrors)`);

        errors.push(...pageErrors);
        assert.deepEqual(errors, [], "no browser console/runtime errors");
    },
);
