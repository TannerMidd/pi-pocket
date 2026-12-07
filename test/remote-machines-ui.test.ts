// End-to-end Chromium UI test for the Machines sheet at 390x844 (mobile) and 1440x900 (desktop)
// against a throwaway sshd: add machine, check & accept host key, test connection, start session,
// and verify mobile touch targets (>= 40 px) and zero horizontal overflow.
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

let app: App | undefined;
let server: Server | undefined;
let browsers: Browsers | undefined;
let page: BrowserPage | undefined;
let base = "";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page!.evaluate(script)) as T;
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

    app = await openApp(scriptedModel(), join(root, "ui-data"));
    await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
    const first = await newSession(app);

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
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
    "mobile 390x844 and desktop 1440x900: add SSH machine, check and accept key, test, and start a remote session",
    { skip: skipReason },
    async () => {
        const sshd = fixture!;

        // Open Menu -> Machines sheet at 390x844.
        await page!.evaluate(`document.querySelector('[aria-label="Menu"]').click()`);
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

        // Verify mobile layout metrics at 390x844: no horizontal overflow and >= 40 px controls.
        const mobileMetrics = await inPage<{
            docScrollWidth: number;
            sheetWidth: number;
            minControlHeight: number;
            controlCount: number;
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
                controlCount: controls.length,
            });
        `);

        assert.ok(
            mobileMetrics.docScrollWidth <= 390,
            `mobile docScrollWidth ${mobileMetrics.docScrollWidth} exceeded 390 px`,
        );
        assert.ok(
            mobileMetrics.sheetWidth <= 390,
            `mobile sheetWidth ${mobileMetrics.sheetWidth} exceeded 390 px`,
        );
        assert.ok(
            mobileMetrics.minControlHeight >= 39.5,
            `expected controls >= 40 px tall, smallest was ${mobileMetrics.minControlHeight} px`,
        );

        // Verify Escape closes the inline Add form first while keeping the Machines sheet open.
        await clickButtonByText("Add machine");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Add SSH machine") === true)`,
                ),
            "Add SSH machine form",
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
            "Escape to close Add form while sheet stays open",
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

        // Ensure fingerprint screen stays <= 390 px wide too.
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

        // 4. Start a session via the folder picker.
        await clickButtonByText("Start a session");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("demo-project") === true)`,
                ),
            "folder picker listing demo-project",
            15_000,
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
        await clickButtonByText("Start here");

        // Verify sheet closed and new session opened!
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".rm-sheet") === null && /^\\/s\\/\\d+$/.test(location.pathname))`,
                ),
            "new remote session to open and sheet to close",
            15_000,
        );

        // 5. Switch to desktop 1440x900, reopen Machines sheet, verify clean layout & session count.
        await page!.setViewport(DESKTOP);
        await page!.evaluate(`document.querySelector('[aria-label="Menu"]').click()`);
        await until(
            async () =>
                await inPage<boolean>(`
                    return JSON.stringify(
                        [...document.querySelectorAll("button")].some((b) =>
                            b.textContent.includes("Machines"),
                        ),
                    );
                `),
            "Machines menu row on desktop",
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
