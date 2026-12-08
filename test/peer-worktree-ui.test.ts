// Private headless Chromium E2E acceptance test for M4 slice 4b: explicit B-owner worktree grant
// opt-in, discoverable P1 PeerStartSheet worktree toggle (enabled only for pinned repo roots,
// disabled for subfolders), isolated B-local worktree edits, branch badge in PeerSessionView,
// zero B-path/.git DOM leakage, and narrowing allowWorktree off via PeerNarrowView.
// Uses disposable loopback PocketApps, ephemeral local git repo, and scripted faux model only.
import { cleanUp, home, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { ceilingFromPreset } from "../src/server/peers/index.ts";

const chromium = findBrowser();
const skipReason =
    chromium === undefined
        ? "no Chromium-based browser on this machine"
        : process.platform === "win32"
          ? "peer.worktree.v1 is intentionally withheld on Windows without NTFS owner/ACL verification"
          : false;
const DESKTOP = VIEWPORTS.desktop;

function runGitSync(cwd: string, args: string[]): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
            LC_ALL: "C",
        },
    });
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function openMachinesViaMenu(page: BrowserPage): Promise<void> {
    await page.click({ selector: '[aria-label="Menu"]' });
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify([...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines")))`,
            ),
        "Machines menu row",
        10_000,
    );
    await page.evaluate(`
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Machines"));
        btn.click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(".machines-sheet") !== null)`,
            ),
        "Machines sheet visible",
        10_000,
    );
}

async function clickButtonIn(
    page: BrowserPage,
    containerSelector: string,
    textIncludes: string,
): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `const rootEl = document.querySelector(${JSON.stringify(containerSelector)});
                 if (!rootEl) return JSON.stringify(false);
                 const btn = [...rootEl.querySelectorAll("button")].find((b) => b.textContent.includes(${JSON.stringify(textIncludes)}) && !b.disabled);
                 return JSON.stringify(Boolean(btn));`,
            ),
        `enabled button "${textIncludes}" inside ${containerSelector}`,
        10_000,
    );
    const clicked = await inPage<boolean>(
        page,
        `const rootEl = document.querySelector(${JSON.stringify(containerSelector)});
         if (!rootEl) return JSON.stringify(false);
         const btn = [...rootEl.querySelectorAll("button")].find((b) => b.textContent.includes(${JSON.stringify(textIncludes)}) && !b.disabled);
         if (!btn) return JSON.stringify(false);
         btn.click();
         return JSON.stringify(true);`,
    );

    assert.equal(
        clicked,
        true,
        `Expected enabled button "${textIncludes}" inside ${containerSelector}`,
    );
}

after(() => {
    cleanUp();
});

test(
    "M4 slice 4b browser E2E: opt-in worktree offer, P1 start toggle gated to pinned repo root, isolated edit, branch badge, and narrowing off",
    { skip: skipReason, timeout: 60_000 },
    async () => {
        const sandbox = mkdtempSync(join(root, "peer-wt-ui-"));
        const repoDir = join(sandbox, "secret-host-repo-root");
        const subDir = join(repoDir, "nested-sub");
        const cwdA = join(sandbox, "cwd-a");
        const cwdB = join(sandbox, "cwd-b");
        const dataA = join(sandbox, "data-a");
        const dataB = join(sandbox, "data-b");

        mkdirSync(subDir, { recursive: true });
        mkdirSync(cwdA, { recursive: true });
        mkdirSync(cwdB, { recursive: true });
        mkdirSync(dataA, { recursive: true });
        mkdirSync(dataB, { recursive: true });

        runGitSync(repoDir, ["init", "-b", "main"]);
        writeFileSync(join(repoDir, "notes.txt"), "base-ui\n", "utf8");
        writeFileSync(join(subDir, "inside.txt"), "sub-file\n", "utf8");
        runGitSync(repoDir, ["add", "."]);
        runGitSync(repoDir, ["commit", "-m", "initial commit"]);

        const repoRoot = realpathSync.native(repoDir);
        const subRoot = realpathSync.native(subDir);

        let wroteOnce = false;
        const sharedModel = scriptedModel((ctx) => {
            const { role, text } = lastText(ctx as never);

            if (role === "toolResult") {
                return fauxAssistantMessage([fauxText("UI worktree edit complete.")]);
            }

            if (text.includes("WRITE_UI_WORKTREE") && !wroteOnce) {
                wroteOnce = true;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("write", {
                            path: "notes.txt",
                            content: "ui-worktree-edit\n",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("ui-ok")]);
        });

        let appA: PocketApp | undefined;
        let appB: PocketApp | undefined;
        let serverA: Server | undefined;
        let serverB: Server | undefined;
        let browsers: Browsers | undefined;

        try {
            appA = await PocketApp.open({
                dataDir: dataA,
                defaultCwd: cwdA,
                supervised: false,
                log: () => {},
                configureModels: (models) => models.registerNativeProvider(sharedModel.provider),
                home,
                peerDisplayName: "Home UI A",
            });
            appB = await PocketApp.open({
                dataDir: dataB,
                defaultCwd: cwdB,
                supervised: false,
                log: () => {},
                configureModels: (models) => models.registerNativeProvider(sharedModel.provider),
                home,
                peerDisplayName: "Worktree UI B",
                peerFolderBindings: {
                    Repo: repoRoot,
                    Sub: subRoot,
                },
            });
            appA.enablePeers();
            appB.enablePeers();
            await appB.setPeerFolderBindings({
                Repo: repoRoot,
                Sub: subRoot,
            });

            const localSession = await appA.commands.createSession(owner(appA), {
                cwd: cwdA,
                title: "Home Local",
            });

            serverA = createServer(
                createHandler({
                    app: appA,
                    listen: { host: "127.0.0.1", port: 0 },
                    restart: () => {},
                    peerIngress: { maxPerAddress: 200 },
                }),
            );
            serverB = createServer(
                createHandler({
                    app: appB,
                    listen: { host: "127.0.0.1", port: 0 },
                    restart: () => {},
                    peerIngress: { maxPerAddress: 200 },
                }),
            );
            await new Promise<void>((resolve) => serverA!.listen(0, "127.0.0.1", resolve));
            await new Promise<void>((resolve) => serverB!.listen(0, "127.0.0.1", resolve));

            const baseA = `http://127.0.0.1:${(serverA.address() as { port: number }).port}`;
            const baseB = `http://127.0.0.1:${(serverB.address() as { port: number }).port}`;

            browsers = new Browsers({
                dataDir: mkdtempSync(join(root, "peer-wt-ui-browser-")),
                load: async () => undefined,
                save: () => {},
            });
            const pageA = await browsers.open(1);
            const pageB = await browsers.open(2);

            await pageA.setViewport(DESKTOP);
            await pageB.setViewport(DESKTOP);

            await pageA.navigate(
                `${baseA}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${localSession.id}`)}`,
            );
            await pageB.navigate(
                `${baseB}/login?token=${encodeURIComponent(appB.config.ownerToken)}&next=${encodeURIComponent("/")}`,
            );

            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                    ),
                "pageA loaded",
                15_000,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                    ),
                "pageB loaded",
                15_000,
            );

            await pageA.evaluate(`
                window.__wtUiErrors = [];
                window.__wtForeignFetches = [];
                window.addEventListener("error", (e) => window.__wtUiErrors.push(String(e.message || e.error)));
                window.addEventListener("unhandledrejection", (e) => window.__wtUiErrors.push(String(e.reason)));
                const origFetch = window.fetch.bind(window);
                window.fetch = (input, init) => {
                    const url = typeof input === "string" ? input : input?.url ?? "";
                    try {
                        const resolved = new URL(url, location.origin);
                        if (resolved.origin !== location.origin) {
                            window.__wtForeignFetches.push(resolved.href);
                        }
                    } catch {}
                    return origFetch(input, init);
                };
            `);

            // 1. On B's Machines sheet, create an offer with Drive preset and explicit worktree opt-in.
            await openMachinesViaMenu(pageB);
            await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector('[data-peer-offer-advanced="true"]') !== null)`,
                    ),
                "offer form Advanced disclosure visible",
                10_000,
            );
            await pageB.evaluate(`
                const adv = document.querySelector('[data-peer-offer-advanced="true"]');
                if (adv && !adv.open) adv.open = true;
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector('[data-peer-worktree-opt-in="true"]') !== null)`,
                    ),
                "offer form worktree opt-in visible",
                10_000,
            );

            const defaultChecked = await inPage<boolean>(
                pageB,
                `return JSON.stringify(Boolean(document.querySelector('[data-peer-worktree-opt-in="true"]')?.checked))`,
            );

            assert.equal(defaultChecked, false, "allowWorktree must default to unchecked");

            // Fill B endpoint, check Repo + Sub folders + faux/faux-1, and explicitly opt into worktrees.
            await pageB.evaluate(`
                const ep = document.querySelector('.peer-subview input[inputmode="url"]');
                if (ep) {
                    ep.value = ${JSON.stringify(baseB)};
                    ep.dispatchEvent(new Event("input", { bubbles: true }));
                }
                for (const label of document.querySelectorAll(".peer-subview label")) {
                    const cb = label.querySelector("input[type='checkbox']");
                    if (!cb) continue;
                    const txt = label.textContent || "";
                    if ((txt.includes("Repo") || txt.includes("Sub") || txt.includes("faux/faux-1")) && !cb.checked) {
                        cb.click();
                    }
                }
                const wtCb = document.querySelector('[data-peer-worktree-opt-in="true"]');
                if (wtCb && !wtCb.checked) wtCb.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(Boolean(document.querySelector('[data-peer-worktree-opt-in="true"]')?.checked))`,
                    ),
                "worktree opt-in checked on B offer form",
                5_000,
            );
            await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `const out = document.querySelector(".peer-pairing-output");
                         return JSON.stringify(Boolean(out && out.value.startsWith("pocket-pair-v1:")));`,
                    ),
                "pairing string rendered on B",
                10_000,
            );

            const pairingString = await inPage<string>(
                pageB,
                `return JSON.stringify(document.querySelector(".peer-pairing-output")?.value || "")`,
            );

            assert.ok(pairingString.startsWith("pocket-pair-v1:"), "expected pairing string on B");

            // 2. On A's Machines sheet, pair using B's pairing string.
            await openMachinesViaMenu(pageA);
            await clickButtonIn(pageA, ".machines-sheet", "Connect to a Pi Pocket");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector(".peer-subview textarea") !== null)`,
                    ),
                "pair input visible on A",
                10_000,
            );
            await pageA.evaluate(`
                const ta = document.querySelector(".peer-subview textarea");
                ta.value = ${JSON.stringify(pairingString)};
                ta.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await clickButtonIn(pageA, ".peer-subview", "Connect");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[data-peer-waiting-ready="true"]') !== null)`,
                    ),
                "A post-pair fingerprint view",
                10_000,
            );

            // 3. On B's offer view, Pending confirmation appears automatically in place — confirm!
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                    ),
                "pending confirmation card on B",
                10_000,
            );
            await clickButtonIn(pageB, ".peer-pending-card", "Confirm fingerprint");

            // Verify B shows 1 pinned repo root (Repo only, NOT Sub) and Details shows [worktree root].
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `const t = document.querySelector("[data-incoming-link]")?.textContent || "";
                         return JSON.stringify(t.includes("1 pinned"));`,
                    ),
                "B incoming card shows 1 pinned repo root",
                10_000,
            );
            await clickButtonIn(pageB, "[data-incoming-link]", "Details");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `const t = document.querySelector("[data-incoming-link]")?.textContent || "";
                         return JSON.stringify(t.includes("[worktree root]"));`,
                    ),
                "B incoming card Details shows [worktree root]",
                5_000,
            );

            // 4. On A's Machines sheet, auto-verifies to Ready and opens PeerStartSheet.
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const card = document.querySelector(".machines-sheet [data-peer-link]");
                         return JSON.stringify(Boolean(card && card.textContent.includes("Git worktrees") && card.textContent.includes("Allowed")));`,
                    ),
                "A outgoing card shows Git worktrees Allowed",
                15_000,
            );

            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Start session");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[data-peer-start-worktree="true"]') !== null)`,
                    ),
                "PeerStartSheet shows discoverable worktree toggle",
                15_000,
            );

            // Select Sub -> checkbox MUST disable and uncheck!
            await pageA.evaluate(`
                const sel = document.querySelector(".peer-start-sheet select");
                sel.value = "Sub";
                sel.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const cb = document.querySelector('[data-peer-start-worktree="true"]');
                         return JSON.stringify(Boolean(cb && cb.disabled && !cb.checked));`,
                    ),
                "worktree toggle disabled and unchecked on non-repo-root subfolder Sub",
                5_000,
            );

            // Switch back to Repo -> enabled -> check it -> submit!
            await pageA.evaluate(`
                const sel = document.querySelector(".peer-start-sheet select");
                sel.value = "Repo";
                sel.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const cb = document.querySelector('[data-peer-start-worktree="true"]');
                         return JSON.stringify(Boolean(cb && !cb.disabled));`,
                    ),
                "worktree checkbox enabled for Repo",
                5_000,
            );
            await pageA.evaluate(`
                const cb = document.querySelector('[data-peer-start-worktree="true"]');
                if (!cb.checked) cb.click();
                const ta = document.querySelector(".peer-start-sheet textarea");
                ta.value = "WRITE_UI_WORKTREE";
                ta.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await clickButtonIn(pageA, ".peer-start-sheet", "Start session");

            // 5. Verify PeerSessionView opens with safe branch badge and zero B path / .git leaks.
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const pill = document.querySelector('[data-peer-worktree-branch]');
                         const view = document.querySelector('[data-part="peer-session-view"]');
                         return JSON.stringify(Boolean(pill && pill.textContent.includes("pocket/peer-") && view && view.textContent.includes("UI worktree edit complete.")));`,
                    ),
                "PeerSessionView shows worktree branch pill and completion text",
                20_000,
            );

            const domAudit = await inPage<{
                branch: string;
                leakedRepoRoot: boolean;
                leakedDotGit: boolean;
                errors: string[];
                foreignFetches: string[];
            }>(
                pageA,
                `const bodyText = document.body.textContent || "";
                 return JSON.stringify({
                     branch: document.querySelector('[data-peer-worktree-branch]')?.textContent?.trim() || "",
                     leakedRepoRoot: bodyText.includes("secret-host-repo-root"),
                     leakedDotGit: bodyText.includes(".git"),
                     errors: window.__wtUiErrors || [],
                     foreignFetches: window.__wtForeignFetches || [],
                 });`,
            );

            assert.match(domAudit.branch, /pocket\/peer-/);
            assert.equal(
                domAudit.leakedRepoRoot,
                false,
                "B absolute path must never appear in A DOM",
            );
            assert.equal(domAudit.leakedDotGit, false, ".git path must never appear in A DOM");
            assert.deepEqual(domAudit.errors, [], "no unhandled browser errors");
            assert.deepEqual(domAudit.foreignFetches, [], "no direct browser fetches to peer B");

            // 6. Verify B filesystem isolation and private 0700 mode.
            assert.equal(appB.sessions().length, 1);
            const bSessionId = appB.sessions()[0]!.id as unknown as ConversationId;
            const bMeta = appB.sessionMeta(bSessionId)!;

            assert.ok(bMeta.worktree, "B session must have a worktree");
            assert.equal(
                readFileSync(join(bMeta.worktree.path, "notes.txt"), "utf8"),
                "ui-worktree-edit\n",
            );
            assert.equal(readFileSync(join(repoRoot, "notes.txt"), "utf8"), "base-ui\n");

            if (process.platform !== "win32") {
                assert.equal(statSync(bMeta.worktree.path).mode & 0o777, 0o700);
            }

            // 7. On B's Machines sheet, narrow allowWorktree OFF via PeerNarrowView.
            await clickButtonIn(pageB, "[data-incoming-link]", "Narrow permissions");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector('[data-narrow-worktree="true"]') !== null)`,
                    ),
                "PeerNarrowView worktree checkbox visible",
                10_000,
            );
            await pageB.evaluate(`
                const cb = document.querySelector('[data-narrow-worktree="true"]');
                if (cb.checked) cb.click();
            `);
            await clickButtonIn(pageB, ".peer-subview", "Apply narrowed ceiling");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `const card = document.querySelector("[data-incoming-link]");
                         return JSON.stringify(Boolean(card && !(card.textContent || "").includes("Git worktrees")));`,
                    ),
                "B card no longer shows Git worktrees enabled after narrow",
                10_000,
            );

            // 8. On A, return from PeerSessionView, reopen Machines, probe link, open PeerStartSheet and refresh -> worktree toggle must be disabled & unchecked!
            await pageA.navigate(`${baseA}/s/${localSession.id}`);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                    ),
                "pageA Menu visible after leaving peer session view",
                10_000,
            );
            await openMachinesViaMenu(pageA);
            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Details");
            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Check connection");
            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Start session");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const sheet = document.querySelector(".peer-start-sheet");
                         return JSON.stringify(Boolean(sheet && sheet.textContent.includes("Repo")));`,
                    ),
                "PeerStartSheet loaded after narrowing",
                10_000,
            );
            await clickButtonIn(pageA, ".peer-start-sheet", "Refresh");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const cb = document.querySelector('[data-peer-start-worktree="true"]');
                         return JSON.stringify(cb === null || (cb.disabled && !cb.checked));`,
                    ),
                "worktree toggle disabled/absent after narrowing off on B",
                10_000,
            );

            // 9. A separate link paired WITHOUT worktree opt-in must NOT show the worktree toggle at all.
            const offerNoWt = appB.peerService()!.createPairingOffer({
                endpoint: baseB,
                ceiling: ceilingFromPreset("drive", {
                    folders: ["Repo"],
                    models: ["faux/faux-1"],
                }),
                folderBindings: { Repo: repoRoot },
            });
            const pairedNoWt = await appA.peerClient().pair({
                pairingString: offerNoWt.pairingString,
            });
            const pendingNoWt = appB
                .peerService()!
                .listPendingConfirmations()
                .find((p) => p.linkId === pairedNoWt.link.linkId)!;

            appB.peerService()!.confirmPendingPairing(
                pendingNoWt.linkId,
                pendingNoWt.callerFingerprint,
            );
            await appA.peerClient().probe(pairedNoWt.link.linkId);

            await pageA.navigate(`${baseA}/s/${localSession.id}`);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                    ),
                "pageA Menu visible for non-worktree link check",
                10_000,
            );
            await openMachinesViaMenu(pageA);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelectorAll('.machines-sheet [data-peer-link]').length >= 2)`,
                    ),
                "second outgoing link card visible",
                10_000,
            );
            await pageA.evaluate(`
                const card = document.querySelector(${JSON.stringify(`.machines-sheet [data-peer-link="${pairedNoWt.link.linkId}"]`)});
                const btn = [...(card?.querySelectorAll("button") ?? [])].find((b) => b.textContent.includes("Start session"));
                if (btn) btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const sheet = document.querySelector(".peer-start-sheet");
                         return JSON.stringify(Boolean(sheet && sheet.textContent.includes("Repo")));`,
                    ),
                "PeerStartSheet loaded for non-worktree link",
                10_000,
            );
            const hasToggleOnNonWtLink = await inPage<boolean>(
                pageA,
                `return JSON.stringify(document.querySelector('[data-peer-start-worktree="true"]') !== null)`,
            );

            assert.equal(
                hasToggleOnNonWtLink,
                false,
                "PeerStartSheet must NOT render worktree toggle when link ceiling omits allowWorktree",
            );
        } finally {
            await browsers?.closeAll({ final: true });

            if (serverA !== undefined) {
                serverA.closeAllConnections?.();
                await new Promise<void>((resolve) => serverA!.close(() => resolve()));
            }

            if (serverB !== undefined) {
                serverB.closeAllConnections?.();
                await new Promise<void>((resolve) => serverB!.close(() => resolve()));
            }

            if (appA !== undefined) {
                try {
                    appA.models.unregisterProvider(sharedModel.provider.id);
                } catch {
                    // already unregistered
                }

                await appA.close().catch(() => {});
            }

            if (appB !== undefined) {
                try {
                    appB.models.unregisterProvider(sharedModel.provider.id);
                } catch {
                    // already unregistered
                }

                await appB.close().catch(() => {});
            }
        }
    },
);
