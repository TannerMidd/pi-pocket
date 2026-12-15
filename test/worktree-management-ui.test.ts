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

async function openCleanupSheet(): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(`
                const { moduleSheetReady } = await import("/extension-ui.js");
                return JSON.stringify(moduleSheetReady("session-cleanup", "cleanup"));
            `)) === true,
        "session-cleanup browser module ready",
        15_000,
    );
    await page.evaluate(`
        const { openModuleSheet } = await import("/extension-ui.js");
        openModuleSheet("session-cleanup", "cleanup");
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

        await openCleanupSheet();

        await click('[data-action="scan-worktree-inventory"]');
        await waitForSelector(".cleanup-inv-list", "inventory list rendered");

        const invCheck = await inPage<{
            hasEligibleRemove: boolean;
            orphanHasDelete: boolean;
            hasStaleReg: boolean;
            hasBranches: boolean;
            staleHasButton: boolean;
            branchHasButton: boolean;
        }>(`
        const orphan = document.querySelector('.cleanup-inv-item[data-kind="orphan"]');
        const stale = document.querySelector('[data-section="stale-registrations"]');
        const branches = document.querySelector('[data-section="retained-branches"]');

        return JSON.stringify({
            hasEligibleRemove: document.querySelector('[data-action="remove-worktree"][data-session-id="${eligibleId}"]') !== null,
            orphanHasDelete: orphan ? orphan.querySelector('button[data-action="remove-worktree"]') !== null : true,
            hasStaleReg: stale !== null,
            hasBranches: branches !== null,
            staleHasButton: stale ? stale.querySelector("button") !== null : false,
            branchHasButton: branches ? branches.querySelector("button") !== null : false,
        });
    `);

        assert.equal(
            invCheck.hasEligibleRemove,
            true,
            "eligible archived worktree offers Remove worktree",
        );
        assert.equal(invCheck.orphanHasDelete, false, "orphan folder has NO delete button");
        assert.equal(invCheck.hasStaleReg, true, "stale Git registration section shown");
        assert.equal(invCheck.hasBranches, true, "retained Pocket branches section shown");
        assert.equal(
            invCheck.staleHasButton,
            false,
            "stale Git registration is strictly read-only",
        );
        assert.equal(invCheck.branchHasButton, false, "retained branches are strictly read-only");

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

            assert.match(incompleteText, /1 of 3 archived worktrees/i);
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

        await click('[data-section="retained-branches"] summary');
        await waitForSelector(
            '[data-section="retained-branches"][open] ul li',
            "retained branches expanded",
        );

        for (const [label, viewport] of [
            ["desktop 1280x800", { width: 1280, height: 800, scale: 1, mobile: false }],
            ["phone 390x844", { width: 390, height: 844, scale: 2, mobile: true }],
            ["short landscape 667x375", { width: 667, height: 375, scale: 2, mobile: true }],
        ] as const) {
            await page.setViewport(viewport);
            const metrics = await inPage<{
                docOverflow: number;
                sheetOverflow: number;
                minButtonHeight: number;
                branchRows: number;
                branchOverlaps: number;
                branchCrushed: number;
                branchScrollable: boolean;
            }>(`
            const sheet = document.querySelector(".cleanup-sheet");
            const buttons = [...document.querySelectorAll(".cleanup-sheet .button")]
                .map((b) => b.getBoundingClientRect().height)
                .filter((h) => h > 0);
            const branchList = document.querySelector('[data-section="retained-branches"] ul');
            const rows = branchList
                ? [...branchList.querySelectorAll("li")].map((el) => {
                      const rect = el.getBoundingClientRect();
                      const children = [...el.children].map((c) => c.getBoundingClientRect());

                      return {
                          height: rect.height,
                          scrollHeight: el.scrollHeight,
                          firstLine: Math.min(...children.map((c) => c.top)),
                          contentBottom: Math.max(...children.map((c) => c.bottom)),
                      };
                  })
                : [];
            let branchOverlaps = 0;
            let branchCrushed = 0;

            for (let i = 0; i < rows.length; i++) {
                if (rows[i].scrollHeight - rows[i].height > 2) {
                    branchCrushed++;
                }

                if (i + 1 < rows.length && rows[i].contentBottom > rows[i + 1].firstLine + 1) {
                    branchOverlaps++;
                }
            }

            return JSON.stringify({
                docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                sheetOverflow: sheet ? sheet.scrollWidth - sheet.clientWidth : 0,
                minButtonHeight: buttons.length ? Math.min(...buttons) : 0,
                branchRows: rows.length,
                branchOverlaps,
                branchCrushed,
                branchScrollable: Boolean(branchList && branchList.scrollHeight > branchList.clientHeight),
            });
        `);

            assert.ok(
                metrics.docOverflow <= 1,
                `${label}: page must not overflow horizontally (overflow=${metrics.docOverflow})`,
            );
            assert.ok(
                metrics.sheetOverflow <= 1,
                `${label}: cleanup sheet must not overflow horizontally (overflow=${metrics.sheetOverflow})`,
            );
            assert.ok(
                metrics.branchRows >= 8,
                `${label}: expected at least 8 retained branch rows (got ${metrics.branchRows})`,
            );
            assert.equal(
                metrics.branchOverlaps,
                0,
                `${label}: retained branch rows must not overlap`,
            );
            assert.equal(
                metrics.branchCrushed,
                0,
                `${label}: retained branch rows must keep intrinsic height`,
            );
            assert.equal(
                metrics.branchScrollable,
                true,
                `${label}: retained branch list must scroll inside its capped container`,
            );

            if (viewport.mobile) {
                assert.ok(
                    metrics.minButtonHeight >= 38,
                    `${label}: touch buttons should be >= 38px (got ${metrics.minButtonHeight})`,
                );
            }
        }

        await click(`[data-action="remove-worktree"][data-session-id="${eligibleId}"]`);
        await until(
            () => !existsSync(eligibleTree.path),
            "eligible worktree removed via UI",
            10_000,
        );
        assert.ok(
            app.sessionMeta(eligibleId) !== undefined,
            "session stays after UI worktree removal",
        );
        assert.equal(
            gitIn(repo, "branch", "--list", eligibleTree.branch),
            eligibleTree.branch,
            "branch stays after UI worktree removal",
        );
        assert.equal(existsSync(orphanDir), true, "orphan folder untouched");

        const pageErrors = await inPage<string[]>(`return JSON.stringify(window.__ppErrors)`);

        errors.push(...pageErrors);
        assert.deepEqual(errors, [], "no browser console/runtime errors");
    },
);
