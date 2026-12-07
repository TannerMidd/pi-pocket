// End-to-end Chromium UI test for the Machines sheet at 390x844 (mobile) and 1440x900 (desktop)
// against a throwaway sshd: covers U1-U8 (row height, long folder wrapping, zero workspace /trust
// and /files console errors, Activity rows, subview focus, phone history.back() via pocket.useBack,
// and full add -> scan -> accept -> test -> folder picker -> start session -> `!` command flow).
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const chromium = findBrowser();
const { fixture, skip: sshdSkip } = await startSshdOrSkip({ baseDir: root });
const skipReason =
    chromium === undefined
        ? "no Chromium-based browser on this machine"
        : typeof sshdSkip === "string"
          ? sshdSkip
          : false;

const currentUser = userInfo().username;
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const DESKTOP = VIEWPORTS.desktop;
const LONG_FOLDER = "a-very-long-folder-name-that-needs-to-wrap-on-a-phone-screen-0123456789";

let app: App | undefined;
let server: Server | undefined;
let browsers: Browsers | undefined;
let page: BrowserPage | undefined;
let base = "";
const httpFailures: { url: string; status: number }[] = [];

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page!.evaluate(script)) as T;
}

async function openMachinesSheet(): Promise<void> {
    await page!.click({ selector: '[aria-label="Menu"]' });
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify(
                    [...document.querySelectorAll("button")].some((b) =>
                        b.textContent.includes("Machines"),
                    ),
                );
            `),
        "Machines menu row",
        10_000,
    );
    await page!.evaluate(`
        const btn = [...document.querySelectorAll("button")].find((b) =>
            b.textContent.includes("Machines"),
        );
        btn.click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("SSH machines"))`,
            ),
        "Machines sheet SSH machines section",
        10_000,
    );
}

async function clickButtonByText(label: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(`
                const buttons = [...document.querySelectorAll(".rm-sheet button")];
                return JSON.stringify(buttons.some((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled));
            `),
        `button "${label}"`,
        15_000,
    );
    await page!.evaluate(`
        const btn = [...document.querySelectorAll(".rm-sheet button")].find(
            (b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled,
        );
        btn.click();
    `);
}

async function fillInputByLabel(labelText: string, value: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(`
                const labels = [...document.querySelectorAll(".rm-sheet label.rm-field")];
                return JSON.stringify(labels.some((l) => l.textContent.includes(${JSON.stringify(labelText)})));
            `),
        `input "${labelText}"`,
        10_000,
    );
    await page!.evaluate(`
        const label = [...document.querySelectorAll(".rm-sheet label.rm-field")].find(
            (l) => l.textContent.includes(${JSON.stringify(labelText)}),
        );
        const input = label.querySelector("input");
        input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
}

before(async () => {
    if (skipReason !== false) {
        return;
    }

    mkdirSync(join(fixture!.home, "demo-project"), { recursive: true });
    mkdirSync(join(fixture!.home, LONG_FOLDER), { recursive: true });

    app = await openApp(scriptedModel(), join(root, "ui-data"));
    await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
    const first = await newSession(app);

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((req, res) => {
        res.on("finish", () => {
            if (res.statusCode >= 400 && req.url?.startsWith("/api/c/")) {
                httpFailures.push({ url: req.url, status: res.statusCode });
            }
        });
        handler(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "rm-ui-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(MOBILE);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${first}`)}`,
    );
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
            ),
        "app Menu button to load",
        20_000,
    );
    await page.evaluate(`
        window.__rmUiErrors = [];
        window.addEventListener("error", (e) => window.__rmUiErrors.push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window.__rmUiErrors.push(String(e.reason)));
    `);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    await fixture?.stop();
    cleanUp();
});

test(
    "mobile 390x844 and desktop 1440x900: U1-U8 layout, history.back(), folder wrap, remote ! command with zero console errors, and Activity",
    { skip: skipReason },
    async () => {
        const sshd = fixture!;

        await openMachinesSheet();

        // Verify mobile layout metrics at 390x844: no horizontal overflow and >= 40 px controls.
        const mobileMetrics = await inPage<{
            docScrollWidth: number;
            sheetWidth: number;
            minControlHeight: number;
        }>(`
            const sheet = document.querySelector(".rm-sheet");
            const controls = [...sheet.querySelectorAll("button, input, select")].filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            });
            const heights = controls.map((el) => el.getBoundingClientRect().height);
            return JSON.stringify({
                docScrollWidth: document.documentElement.scrollWidth,
                sheetWidth: Math.round(sheet.getBoundingClientRect().width),
                minControlHeight: heights.length > 0 ? Math.min(...heights) : 0,
            });
        `);

        assert.ok(
            mobileMetrics.docScrollWidth <= 390,
            `docScrollWidth ${mobileMetrics.docScrollWidth}`,
        );
        assert.ok(mobileMetrics.sheetWidth <= 390, `sheetWidth ${mobileMetrics.sheetWidth}`);
        assert.ok(
            mobileMetrics.minControlHeight >= 39.5,
            `minControlHeight ${mobileMetrics.minControlHeight}`,
        );

        // Wait for Menu (layer 1) + Machines sheet (layer 2) to reconcile onto history.state.
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 2)`,
                ),
            "Machines sheet layer (2) to settle",
            5_000,
        );

        // U5 + U6: Open Add form -> hides Other Pi Pockets; first history.back() closes only the form,
        // second history.back() closes the Machines sheet.
        await clickButtonByText("Add machine");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Add SSH machine") === true)`,
                ),
            "Add SSH machine form",
            10_000,
        );

        const pocketsHiddenInSubview = await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Other Pi Pockets") === false)`,
        );

        assert.equal(pocketsHiddenInSubview, true, "U5: subview must hide Other Pi Pockets");

        // Wait for back.js to reconcile the subview layer (layer 3) onto history.state.
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 3)`,
                ),
            "U6: history.state layers to reach 3 for subview",
            5_000,
        );

        await page!.evaluate(`history.back()`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("Add SSH machine") === false && document.querySelector(".rm-sheet").textContent.includes("Other Pi Pockets") === true && (history.state?.pocket?.layers ?? 0) === 2)`,
                ),
            "U6: first history.back() closes form while sheet stays open",
            10_000,
        );

        await page!.evaluate(`history.back()`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet") === null && (history.state?.pocket?.layers ?? 0) === 1)`,
                ),
            "U6: second history.back() closes Machines sheet",
            10_000,
        );

        // Close any underlying Menu sheet so openMachinesSheet starts cleanly.
        await page!.evaluate(`(await import("/store.js")).closeSheet()`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 0)`,
                ),
            "layers to close cleanly",
            5_000,
        );

        // Wait past back.js SETTLING_MS (280 ms) so the next trusted Menu click is not ignored.
        await new Promise((resolve) => setTimeout(resolve, 350));

        // Reopen Machines sheet and verify Escape also closes the Add form first.
        await openMachinesSheet();
        await clickButtonByText("Add machine");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Add SSH machine") === true)`,
                ),
            "Add SSH machine form for Escape check",
            10_000,
        );
        await page!.evaluate(`
            const target = document.querySelector(".rm-sheet input") || document.querySelector(".rm-sheet");
            target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("Add SSH machine") === false)`,
                ),
            "Escape closes Add form while sheet stays open",
            10_000,
        );

        // 1. Add a machine.
        await clickButtonByText("Add machine");
        await fillInputByLabel("Name", "Dev Box");
        await fillInputByLabel("Host", "127.0.0.1");
        await fillInputByLabel("User (optional)", currentUser);
        await fillInputByLabel("Port (optional)", String(sshd.port));
        await fillInputByLabel("Identity file (optional)", sshd.userKeyFile);
        await clickButtonByText("Add machine");

        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Dev Box") === true)`,
                ),
            "added machine row",
            10_000,
        );

        // U1: Assert compact machine row height at 390 px (< 220 px, no 120 px flex-basis gap).
        const notAcceptedHeight = await inPage<number>(
            `return JSON.stringify(Math.round(document.querySelector(".rm-ssh-item").getBoundingClientRect().height))`,
        );

        assert.ok(
            notAcceptedHeight < 220,
            `U1: expected machine row height < 220 px at 390 px, got ${notAcceptedHeight} px`,
        );

        // 2. Check and accept host key.
        await clickButtonByText("Check host key");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("SHA256:") === true)`,
                ),
            "scanned SHA256 fingerprint",
            15_000,
        );

        const keyWidth = await inPage<number>(
            `return JSON.stringify(Math.round(document.documentElement.scrollWidth))`,
        );

        assert.ok(keyWidth <= 390, `fingerprint review overflowed 390 px: ${keyWidth}`);

        await clickButtonByText("Accept this key");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Ready") === true)`,
                ),
            "machine ready after accepting key",
            10_000,
        );

        // 3. Test connection.
        await clickButtonByText("Test");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Connected") === true)`,
                ),
            "successful connection test",
            20_000,
        );
        await clickButtonByText("Done");

        // U1 again when Ready with two rows of action buttons.
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-ssh-item") !== null)`,
                ),
            "ready machine row",
            10_000,
        );
        const readyHeight = await inPage<number>(
            `return JSON.stringify(Math.round(document.querySelector(".rm-ssh-item").getBoundingClientRect().height))`,
        );

        assert.ok(
            readyHeight < 220,
            `U1: expected Ready machine row height < 220 px at 390 px, got ${readyHeight} px`,
        );

        // 4. Start a session via the folder picker & verify U2 (long folder wraps with zero overflow).
        await clickButtonByText("Start a session");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes(${JSON.stringify(LONG_FOLDER)}) === true)`,
                ),
            "folder picker listing long folder",
            15_000,
        );

        const folderOverflow = await inPage<{
            listOverflow: boolean;
            rowOverflows: number;
            overflowingElements: string[];
        }>(`
            const sheet = document.querySelector(".rm-sheet");
            const list = sheet.querySelector(".rm-folder-list");
            const rows = [...list.querySelectorAll("li, button")];
            const rowOverflows = rows.filter((el) => el.scrollWidth > el.clientWidth + 1).length;
            const overflowingElements = [...sheet.querySelectorAll("*")]
                .filter((el) => el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")
                .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
                .map((el) => el.tagName.toLowerCase() + "." + el.className + " (" + el.scrollWidth + ">" + el.clientWidth + ")");
            return JSON.stringify({
                listOverflow: list.scrollWidth > list.clientWidth + 1,
                rowOverflows,
                overflowingElements,
            });
        `);

        assert.equal(
            folderOverflow.listOverflow,
            false,
            "U2: folder list must not scroll sideways",
        );
        assert.equal(
            folderOverflow.rowOverflows,
            0,
            "U2: every folder row/button must wrap cleanly",
        );
        assert.deepEqual(
            folderOverflow.overflowingElements,
            [],
            "U2: no non-input element in sheet may overflow horizontally at 390 px",
        );

        await clickButtonByText("demo-project");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes(${JSON.stringify(join(sshd.home, "demo-project"))}) === true)`,
                ),
            "navigation into demo-project folder",
            10_000,
        );

        // Clear console logs & HTTP failure tracker right before opening the remote session (U3).
        page!.clearLogs();
        httpFailures.length = 0;

        await clickButtonByText("Start here");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet") === null && /^\\/s\\/\\d+$/.test(location.pathname))`,
                ),
            "new remote session to open and sheet to close",
            15_000,
        );

        // Wait for the composer on the new remote session, focus it, and run a `!` command on the machine.
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector("textarea") !== null)`,
                ),
            "remote session composer textarea",
            10_000,
        );
        await page!.evaluate(`
            const ta = document.querySelector("textarea");
            ta.focus();
            ta.value = "!echo UI_BANG_OK";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".send-button:not([disabled])") !== null)`,
                ),
            "enabled send button",
            5_000,
        );
        await page!.evaluate(`document.querySelector(".send-button").click()`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.body.textContent.includes("UI_BANG_OK"))`,
                ),
            "remote ! command output",
            15_000,
        );

        // U3: Assert zero console errors and zero /trust or /files 400s on the workspace session!
        const consoleErrors = page!
            .logs()
            .filter((entry) => entry.level === "error")
            .map((entry) => entry.text);

        assert.deepEqual(
            httpFailures,
            [],
            `U3: expected zero /api/c/ 4xx requests on remote session, got ${JSON.stringify(httpFailures)}`,
        );
        assert.deepEqual(
            consoleErrors,
            [],
            `U3: expected zero browser console errors after opening remote session and running ! command, got ${JSON.stringify(consoleErrors)}`,
        );

        // 5. Switch to desktop 1440x900, reopen Machines sheet, check 1 session and Activity rows (U4).
        await page!.setViewport(DESKTOP);
        await openMachinesSheet();
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("1 session") === true)`,
                ),
            "desktop Machines sheet showing 1 session",
            10_000,
        );

        const desktopOverflow = await inPage<boolean>(
            `return JSON.stringify(document.documentElement.scrollWidth > window.innerWidth)`,
        );

        assert.equal(
            desktopOverflow,
            false,
            "desktop Machines sheet must not overflow horizontally",
        );

        // U4: Open Activity and confirm audit rows display time with title, actor, kind/subject, and result.
        await clickButtonByText("Activity");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll(".rm-audit-row").length > 0)`,
                ),
            "Activity audit rows",
            10_000,
        );

        const auditCheck = await inPage<{ hasTime: boolean; hasTitle: boolean; hasText: boolean }>(`
            const firstRow = document.querySelector(".rm-audit-row");
            const timeSpan = firstRow?.querySelector(".rm-audit-meta span[title]");
            return JSON.stringify({
                hasTime: Boolean(timeSpan && timeSpan.textContent.trim() !== ""),
                hasTitle: Boolean(timeSpan && timeSpan.getAttribute("title").trim() !== ""),
                hasText: Boolean(firstRow && firstRow.textContent.trim() !== ""),
            });
        `);

        assert.equal(auditCheck.hasTime, true, "U4: audit row must display relative time");
        assert.equal(auditCheck.hasTitle, true, "U4: audit row time must carry full-time title");
        assert.equal(auditCheck.hasText, true, "U4: audit row must have content");

        const pageErrors = await inPage<string[]>(
            `return JSON.stringify(window.__rmUiErrors ?? [])`,
        );

        assert.deepEqual(
            pageErrors,
            [],
            `unexpected browser errors: ${JSON.stringify(pageErrors)}`,
        );
    },
);
