// Unit tests for remote MCP view helpers plus private Chromium E2E tests for the owner-only
// Remote MCP server configuration UI at mobile (390x844) and desktop (1440x900) viewports.
// Uses an unreachable loopback port with zero sshd/host-key acceptance to prove MCP listing and
// configuration never spawn SSH processes or contact remote machines.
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
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import {
    MCP_SERVER_ID,
    REMOTE_MCP_OWNER_WARNING,
    type StoredMcpServer,
} from "../src/server/extensions/remote-machines/registry.ts";
import { createHandler } from "../src/server/http.ts";

delete process.env.SSH_AUTH_SOCK;

interface McpViewModule {
    readonly DEFAULT_MCP_OWNER_WARNING: string;
    readonly suggestMcpServerId: (name: unknown) => string;
    readonly parseMcpArgsLines: (text: unknown) => string[];
    readonly formatMcpArgsLines: (args: unknown) => string;
    readonly formatMcpServerCount: (servers: unknown) => string;
}

const mcpViewUrl = new URL("../src/server/extensions/remote-machines/mcp-view.js", import.meta.url)
    .href;
const mcpView = (await import(mcpViewUrl)) as McpViewModule;

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const DESKTOP = VIEWPORTS.desktop;

let app: App | undefined;
let server: Server | undefined;
let ownerBrowsers: Browsers | undefined;
let guestBrowsers: Browsers | undefined;

async function reserveUnusedPort(): Promise<number> {
    const probe = createServer();

    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;

    await new Promise<void>((resolve) => probe.close(() => resolve()));

    return port;
}

async function apiJson(
    base: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    return { status: res.status, data };
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function openMachinesSheet(page: BrowserPage): Promise<void> {
    await page.click({ selector: '[aria-label="Menu"]' });
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `
                    return JSON.stringify(
                        [...document.querySelectorAll("button")].some((b) =>
                            b.textContent.includes("Machines"),
                        ),
                    );
                `,
            ),
        "Machines menu row",
        10_000,
    );
    await page.evaluate(`
        const btn = [...document.querySelectorAll("button")].find((b) =>
            b.textContent.includes("Machines"),
        );
        btn.click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("SSH machines"))`,
            ),
        "Machines sheet SSH machines section",
        10_000,
    );
}

async function clickSheetButton(page: BrowserPage, label: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `
                    const buttons = [...document.querySelectorAll(".rm-sheet button")];
                    return JSON.stringify(buttons.some((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled));
                `,
            ),
        `sheet button "${label}"`,
        15_000,
    );
    await page.evaluate(`
        const btn = [...document.querySelectorAll(".rm-sheet button")].find(
            (b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled,
        );
        btn.click();
    `);
}

async function fillFieldByLabel(
    page: BrowserPage,
    labelText: string,
    value: string,
): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `
                    const labels = [...document.querySelectorAll(".rm-sheet label.rm-field")];
                    return JSON.stringify(labels.some((l) => l.querySelector("span")?.textContent.trim() === ${JSON.stringify(labelText)}));
                `,
            ),
        `field "${labelText}"`,
        10_000,
    );
    await page.evaluate(`
        const label = [...document.querySelectorAll(".rm-sheet label.rm-field")].find(
            (l) => l.querySelector("span")?.textContent.trim() === ${JSON.stringify(labelText)},
        );
        const field = label.querySelector("input, textarea");
        field.value = ${JSON.stringify(value)};
        field.dispatchEvent(new Event("input", { bubbles: true }));
    `);
}

after(async () => {
    await ownerBrowsers?.closeAll({ final: true });
    await guestBrowsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "pure helpers: warning text, suggestMcpServerId, literal parseMcpArgsLines, formatMcpArgsLines, and formatMcpServerCount",
    { timeout: 60_000 },
    () => {
        assert.equal(mcpView.DEFAULT_MCP_OWNER_WARNING, REMOTE_MCP_OWNER_WARNING);

        // suggestMcpServerId produces valid lowercase slugs within 1..32 chars.
        assert.equal(mcpView.suggestMcpServerId("Filesystem Tools"), "filesystem-tools");
        assert.equal(mcpView.suggestMcpServerId("  My_MCP!! Server #1  "), "my-mcp-server-1");
        assert.equal(mcpView.suggestMcpServerId("!!!"), "");
        assert.equal(mcpView.suggestMcpServerId(null), "");
        assert.equal(mcpView.suggestMcpServerId(undefined), "");

        const xssSlug = mcpView.suggestMcpServerId("<b>demo</b><img src=x onerror=window.__xss=1>");

        assert.ok(xssSlug.length >= 1 && xssSlug.length <= 32);
        assert.match(xssSlug, MCP_SERVER_ID);

        const longSlug = mcpView.suggestMcpServerId("a".repeat(31) + " extra-tail-beyond-limit");

        assert.ok(longSlug.length <= 32);
        assert.equal(longSlug.endsWith("-"), false);
        assert.match(longSlug, MCP_SERVER_ID);

        // parseMcpArgsLines splits strictly on newlines, drops only empty lines, and never trims or shell-splits.
        assert.deepEqual(mcpView.parseMcpArgsLines(""), []);
        assert.deepEqual(mcpView.parseMcpArgsLines(null), []);
        assert.deepEqual(mcpView.parseMcpArgsLines(undefined), []);
        assert.deepEqual(mcpView.parseMcpArgsLines("\n\r\n\n"), []);
        assert.deepEqual(
            mcpView.parseMcpArgsLines(
                [
                    "--flag",
                    "",
                    'hello world "quoted"',
                    "  leading and trailing spaces  ",
                    " ",
                    "$HOME/bin:${PATH}",
                    "; rm -rf /",
                    "a; echo hi && $(whoami) | cat",
                    "col1\tcol2\t'single'",
                    "",
                ].join("\r\n"),
            ),
            [
                "--flag",
                'hello world "quoted"',
                "  leading and trailing spaces  ",
                " ",
                "$HOME/bin:${PATH}",
                "; rm -rf /",
                "a; echo hi && $(whoami) | cat",
                "col1\tcol2\t'single'",
            ],
        );

        // formatMcpArgsLines joins literal args with \n and round-trips with parseMcpArgsLines.
        assert.equal(mcpView.formatMcpArgsLines([]), "");
        assert.equal(mcpView.formatMcpArgsLines(null), "");
        const sampleArgs = ["--flag", 'hello world "quoted"', "a; echo hi", "  spaced  "];
        const formatted = mcpView.formatMcpArgsLines(sampleArgs);

        assert.equal(formatted, '--flag\nhello world "quoted"\na; echo hi\n  spaced  ');
        assert.deepEqual(mcpView.parseMcpArgsLines(formatted), sampleArgs);

        // formatMcpServerCount renders concise plain-text counts.
        assert.equal(mcpView.formatMcpServerCount([]), "0 MCP servers");
        assert.equal(mcpView.formatMcpServerCount(null), "0 MCP servers");
        assert.equal(mcpView.formatMcpServerCount([{ enabled: true }]), "1 MCP server");
        assert.equal(
            mcpView.formatMcpServerCount([{ enabled: true }, { enabled: true }]),
            "2 MCP servers",
        );
        assert.equal(
            mcpView.formatMcpServerCount([{ enabled: true }, { enabled: false }]),
            "2 MCP servers (1 on)",
        );
        assert.equal(mcpView.formatMcpServerCount([{ enabled: false }]), "1 MCP server (0 on)");
    },
);

test(
    "private Chromium E2E (no sshd): owner-only MCP routes/UI, mobile 390x844 + desktop 1440x900 CRUD, XSS plain-text, literal args, validation, two-step remove, zero storage/console/external leaks, and Escape/history.back()",
    { skip: skipReason, timeout: 60_000 },
    async () => {
        const unusedPort = await reserveUnusedPort();

        app = await openApp(scriptedModel(), join(root, "mcp-ui-data"));
        await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
        const firstSession = await newSession(app);

        const handler = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });

        server = createServer((req, res) => {
            handler(req, res);
        });
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        // Add a machine pointing at an unreachable loopback port with NO host key accepted and NO sshd.
        const addMachineRes = await apiJson(
            base,
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines",
            {
                id: "mcp-box",
                name: "MCP Test Box",
                mode: "managed",
                host: "127.0.0.1",
                port: unusedPort,
            },
        );

        assert.equal(addMachineRes.status, 200);

        // 1. Owner-only control: guest is refused on GET/POST/PUT/DELETE /mcp and never loads remote-machines UI.
        const guest = app.config.addUser("Guest", "guest");
        const guestChecks = [
            [
                "GET",
                await apiJson(
                    base,
                    guest.token,
                    "GET",
                    "/api/x/remote-machines/machines/mcp-box/mcp",
                ),
            ],
            [
                "POST",
                await apiJson(
                    base,
                    guest.token,
                    "POST",
                    "/api/x/remote-machines/machines/mcp-box/mcp",
                    {
                        id: "guest-try",
                        command: "/usr/bin/node",
                    },
                ),
            ],
            [
                "PUT",
                await apiJson(
                    base,
                    guest.token,
                    "PUT",
                    "/api/x/remote-machines/machines/mcp-box/mcp/demo-mcp",
                    { enabled: false },
                ),
            ],
            [
                "DELETE",
                await apiJson(
                    base,
                    guest.token,
                    "DELETE",
                    "/api/x/remote-machines/machines/mcp-box/mcp/demo-mcp",
                ),
            ],
        ] as const;

        for (const [verb, res] of guestChecks) {
            assert.ok(
                res.status === 403 || res.status === 404,
                `guest ${verb} /mcp must be denied (403/404), got ${res.status}`,
            );
        }

        guestBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "mcp-ui-guest-browser-")),
            load: async () => undefined,
            save: () => {},
        });
        const guestPage = await guestBrowsers.open(1);

        await guestPage.setViewport(MOBILE);
        await guestPage.navigate(
            `${base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent(`/s/${firstSession}`)}`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    guestPage,
                    `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                ),
            "guest Menu button",
            20_000,
        );
        await guestPage.click({ selector: '[aria-label="Menu"]' });
        await until(
            async () =>
                await inPage<boolean>(
                    guestPage,
                    `return JSON.stringify([...document.querySelectorAll("button")].length > 3)`,
                ),
            "guest menu sheet items",
            10_000,
        );

        const guestCheck = await inPage<{ hasMachinesButton: boolean; remoteBundles: string[] }>(
            guestPage,
            `
                const hasMachinesButton = [...document.querySelectorAll("button")].some((b) =>
                    b.textContent.includes("Machines"),
                );
                const remoteBundles = performance
                    .getEntriesByType("resource")
                    .map((entry) => entry.name)
                    .filter((url) => url.includes("/x/remote-machines/"));
                return JSON.stringify({ hasMachinesButton, remoteBundles });
            `,
        );

        assert.equal(guestCheck.hasMachinesButton, false, "guest must not see Machines sheet");
        assert.deepEqual(
            guestCheck.remoteBundles,
            [],
            "guest must not load remote-machines client bundle",
        );
        await guestBrowsers.closeAll({ final: true });
        guestBrowsers = undefined;

        // 2. Owner private Chromium session at mobile 390x844.
        ownerBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "mcp-ui-owner-browser-")),
            load: async () => undefined,
            save: () => {},
        });
        const page = await ownerBrowsers.open(1);

        await page.setViewport(MOBILE);
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${firstSession}`)}`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                ),
            "owner Menu button",
            20_000,
        );
        await page.evaluate(`
            window.__mcpUiErrors = [];
            window.addEventListener("error", (e) => window.__mcpUiErrors.push(String(e.message || e.error)));
            window.addEventListener("unhandledrejection", (e) => window.__mcpUiErrors.push(String(e.reason)));
        `);

        await openMachinesSheet(page);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("MCP Test Box") === true)`,
                ),
            "MCP Test Box row in Machines sheet",
            10_000,
        );

        // Mobile layout check on Machines sheet.
        const sheetMetrics = await inPage<{ docScrollWidth: number; minControlHeight: number }>(
            page,
            `
                const sheet = document.querySelector(".rm-sheet");
                const controls = [...sheet.querySelectorAll("button:not(.switch), input, select, textarea")].filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                });
                const heights = controls.map((el) => el.getBoundingClientRect().height);
                return JSON.stringify({
                    docScrollWidth: document.documentElement.scrollWidth,
                    minControlHeight: heights.length > 0 ? Math.min(...heights) : 0,
                });
            `,
        );

        assert.ok(
            sheetMetrics.docScrollWidth <= 390,
            `Machines sheet docScrollWidth ${sheetMetrics.docScrollWidth} > 390`,
        );
        assert.ok(
            sheetMetrics.minControlHeight >= 39.5,
            `Machines sheet minControlHeight ${sheetMetrics.minControlHeight} < 39.5`,
        );

        // Open MCP servers subview on machine with NO host key and NO sshd -> zero SSH processes spawned.
        await clickSheetButton(page, "MCP servers");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("0 MCP servers") === true)`,
                ),
            "MCP servers subview empty list",
            10_000,
        );

        // Assert persistent owner warning box is visible with exact REMOTE_MCP_OWNER_WARNING text.
        const warnCheck = await inPage<{ visible: boolean; text: string }>(
            page,
            `
                const box = document.querySelector('.rm-sheet .rm-warn-box[role="note"]');
                const r = box ? box.getBoundingClientRect() : null;
                return JSON.stringify({
                    visible: Boolean(box && r && r.width > 0 && r.height > 0),
                    text: box ? box.textContent.trim() : "",
                });
            `,
        );

        assert.equal(warnCheck.visible, true, "persistent owner warning box must be visible");
        assert.equal(warnCheck.text, REMOTE_MCP_OWNER_WARNING);

        // Open Add form and check mobile layout + accessibility basics.
        await clickSheetButton(page, "Add MCP server");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet form.rm-form textarea") !== null)`,
                ),
            "Add MCP server form",
            10_000,
        );

        const formCheck = await inPage<{
            docScrollWidth: number;
            minControlHeight: number;
            unlabeledFields: number;
            unnamedButtons: number;
        }>(
            page,
            `
                const sheet = document.querySelector(".rm-sheet");
                const controls = [...sheet.querySelectorAll("button:not(.switch), input, select, textarea")].filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                });
                const heights = controls.map((el) => el.getBoundingClientRect().height);
                const fields = [...sheet.querySelectorAll("input, textarea")];
                const unlabeledFields = fields.filter(
                    (el) => !el.labels || el.labels.length === 0 || el.labels[0].textContent.trim() === "",
                ).length;
                const buttons = [...sheet.querySelectorAll("button")];
                const unnamedButtons = buttons.filter(
                    (el) => ((el.getAttribute("aria-label") || el.textContent || "").trim() === ""),
                ).length;
                return JSON.stringify({
                    docScrollWidth: document.documentElement.scrollWidth,
                    minControlHeight: heights.length > 0 ? Math.min(...heights) : 0,
                    unlabeledFields,
                    unnamedButtons,
                });
            `,
        );

        assert.ok(
            formCheck.docScrollWidth <= 390,
            `MCP Add form docScrollWidth ${formCheck.docScrollWidth} > 390`,
        );
        assert.ok(
            formCheck.minControlHeight >= 39.5,
            `MCP Add form minControlHeight ${formCheck.minControlHeight} < 39.5`,
        );
        assert.equal(formCheck.unlabeledFields, 0, "every input/textarea must have a label");
        assert.equal(formCheck.unnamedButtons, 0, "every button must have an accessible name");

        // Zero browser console errors prior to intentional 400 validation check.
        assert.deepEqual(
            page
                .logs()
                .filter((entry) => entry.level === "error")
                .map((entry) => entry.text),
            [],
            "expected zero console errors before validation check",
        );

        // 3. Validation error: command with space displays in [role="alert"] without saving.
        const hostileName = "<b>demo</b><img src=x onerror=window.__xss=1>";
        const literalArgsInput = ["--flag", "", 'hello world "quoted"', "a; echo hi", ""].join(
            "\n",
        );

        await fillFieldByLabel(page, "Name", hostileName);
        await fillFieldByLabel(page, "Server id", "demo-mcp");
        await fillFieldByLabel(page, "Command", "node /tmp/foo.js");
        await fillFieldByLabel(page, "Arguments (one per line)", literalArgsInput);
        await clickSheetButton(page, "Add MCP server");

        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.rm-sheet .error-box[role="alert"]') !== null)`,
                ),
            "validation error alert box",
            10_000,
        );
        const alertText = await inPage<string>(
            page,
            `return JSON.stringify(document.querySelector('.rm-sheet .error-box[role="alert"]').textContent.trim())`,
        );

        assert.match(alertText, /without spaces/i);

        const afterInvalidRes = await apiJson(
            base,
            app.config.ownerToken,
            "GET",
            "/api/x/remote-machines/machines/mcp-box/mcp",
        );

        assert.equal(afterInvalidRes.status, 200);
        assert.deepEqual(afterInvalidRes.data.servers, []);

        // Clear the expected Chromium network 400 log from the intentional validation failure above.
        page.clearLogs();

        // 4. Fix command to /usr/bin/node and save with hostile HTML/XSS name + literal multi-line args.
        await fillFieldByLabel(page, "Command", "/usr/bin/node");
        await clickSheetButton(page, "Add MCP server");

        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet .rm-list .rm-name") !== null && document.querySelector(".rm-sheet").textContent.includes("1 MCP server"))`,
                ),
            "saved MCP server row",
            10_000,
        );

        const xssCheck = await inPage<{
            xssGlobal: unknown;
            injectedElements: number;
            renderedName: string;
            statusText: string;
        }>(
            page,
            `
                const list = document.querySelector(".rm-sheet .rm-list");
                const nameEl = list.querySelector(".rm-name");
                return JSON.stringify({
                    xssGlobal: window.__xss ?? null,
                    injectedElements: list.querySelectorAll("b, img, script").length,
                    renderedName: nameEl ? nameEl.textContent : "",
                    statusText: list.textContent,
                });
            `,
        );

        assert.equal(xssCheck.xssGlobal, null, "window.__xss must remain undefined");
        assert.equal(
            xssCheck.injectedElements,
            0,
            "HTML in server fields must render as plain text",
        );
        assert.equal(xssCheck.renderedName, hostileName);
        assert.ok(xssCheck.statusText.includes("Enabled"));

        const afterAddRes = await apiJson(
            base,
            app.config.ownerToken,
            "GET",
            "/api/x/remote-machines/machines/mcp-box/mcp",
        );
        const addedServers = afterAddRes.data.servers as StoredMcpServer[];

        assert.equal(afterAddRes.status, 200);
        assert.equal(addedServers.length, 1);
        assert.deepEqual(addedServers[0], {
            id: "demo-mcp",
            name: hostileName,
            command: "/usr/bin/node",
            args: ["--flag", 'hello world "quoted"', "a; echo hi"],
            enabled: true,
        });

        // 5. Edit server: update name & literal args and verify persistence.
        await clickSheetButton(page, "Edit");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet form.rm-form") !== null)`,
                ),
            "Edit MCP server form",
            10_000,
        );

        const editPrefill = await inPage<{ idDisabled: boolean; argsValue: string }>(
            page,
            `
                const labels = [...document.querySelectorAll(".rm-sheet label.rm-field")];
                const idInput = labels.find((l) => l.querySelector("span")?.textContent.trim() === "Server id")?.querySelector("input");
                const argsTa = labels.find((l) => l.querySelector("span")?.textContent.trim() === "Arguments (one per line)")?.querySelector("textarea");
                return JSON.stringify({
                    idDisabled: Boolean(idInput && idInput.disabled),
                    argsValue: argsTa ? argsTa.value : "",
                });
            `,
        );

        assert.equal(editPrefill.idDisabled, true, "Server id must be disabled while editing");
        assert.equal(editPrefill.argsValue, '--flag\nhello world "quoted"\na; echo hi');

        const updatedArgsLines = ["  keep spaces  ", "$HOME; rm -rf /", "'single quoted'"].join(
            "\n",
        );

        await fillFieldByLabel(page, "Name", "Updated Demo");
        await fillFieldByLabel(page, "Arguments (one per line)", updatedArgsLines);
        await clickSheetButton(page, "Save changes");

        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet .rm-list .rm-name")?.textContent === "Updated Demo")`,
                ),
            "updated MCP server name in list",
            10_000,
        );

        const afterEditRes = await apiJson(
            base,
            app.config.ownerToken,
            "GET",
            "/api/x/remote-machines/machines/mcp-box/mcp",
        );
        const editedServers = afterEditRes.data.servers as StoredMcpServer[];

        assert.equal(editedServers.length, 1);
        assert.equal(editedServers[0]!.name, "Updated Demo");
        assert.deepEqual(editedServers[0]!.args, [
            "  keep spaces  ",
            "$HOME; rm -rf /",
            "'single quoted'",
        ]);

        // 6. Toggle Turn off -> Disabled -> Turn on -> Enabled.
        await clickSheetButton(page, "Turn off");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Disabled") === true && document.querySelector(".rm-sheet")?.textContent.includes("1 MCP server (0 on)") === true)`,
                ),
            "MCP server toggled off",
            10_000,
        );

        const afterOffRes = await apiJson(
            base,
            app.config.ownerToken,
            "GET",
            "/api/x/remote-machines/machines/mcp-box/mcp",
        );

        assert.equal((afterOffRes.data.servers as StoredMcpServer[])[0]!.enabled, false);

        await clickSheetButton(page, "Turn on");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("Enabled") === true && document.querySelector(".rm-sheet")?.textContent.includes("(0 on)") === false)`,
                ),
            "MCP server toggled back on",
            10_000,
        );

        const afterOnRes = await apiJson(
            base,
            app.config.ownerToken,
            "GET",
            "/api/x/remote-machines/machines/mcp-box/mcp",
        );

        assert.equal((afterOnRes.data.servers as StoredMcpServer[])[0]!.enabled, true);

        // 7. Desktop 1440x900 layout check.
        await page.setViewport(DESKTOP);
        const desktopCheck = await inPage<{
            docScrollWidth: number;
            viewportWidth: number;
            warningVisible: boolean;
        }>(
            page,
            `
                const box = document.querySelector('.rm-sheet .rm-warn-box[role="note"]');
                const r = box ? box.getBoundingClientRect() : null;
                return JSON.stringify({
                    docScrollWidth: document.documentElement.scrollWidth,
                    viewportWidth: window.innerWidth,
                    warningVisible: Boolean(box && r && r.width > 0 && r.height > 0),
                });
            `,
        );

        assert.ok(
            desktopCheck.docScrollWidth <= desktopCheck.viewportWidth,
            `desktop overflow: ${desktopCheck.docScrollWidth} > ${desktopCheck.viewportWidth}`,
        );
        assert.equal(desktopCheck.warningVisible, true);

        // 8. Two-step Remove confirmation: first Remove reveals confirmation without deleting; Cancel preserves it.
        await clickSheetButton(page, "Remove");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify([...document.querySelectorAll(".rm-sheet button")].some((b) => b.textContent.trim() === "Confirm remove"))`,
                ),
            "Confirm remove button",
            10_000,
        );

        const afterFirstRemoveRes = await apiJson(
            base,
            app.config.ownerToken,
            "GET",
            "/api/x/remote-machines/machines/mcp-box/mcp",
        );

        assert.equal(
            (afterFirstRemoveRes.data.servers as StoredMcpServer[]).length,
            1,
            "first click on Remove must not delete server before confirmation",
        );

        await clickSheetButton(page, "Cancel");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify([...document.querySelectorAll(".rm-sheet button")].every((b) => b.textContent.trim() !== "Confirm remove") && document.querySelector(".rm-sheet .rm-list .rm-name")?.textContent === "Updated Demo")`,
                ),
            "cancelled remove confirmation",
            10_000,
        );

        await clickSheetButton(page, "Remove");
        await clickSheetButton(page, "Confirm remove");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("0 MCP servers") === true)`,
                ),
            "MCP server deleted after Confirm remove",
            10_000,
        );

        const afterConfirmRemoveRes = await apiJson(
            base,
            app.config.ownerToken,
            "GET",
            "/api/x/remote-machines/machines/mcp-box/mcp",
        );

        assert.deepEqual(afterConfirmRemoveRes.data.servers, []);

        // 9. Escape closes MCP subview cleanly while keeping Machines sheet open.
        await page.evaluate(`
            const target = document.querySelector(".rm-sheet button") || document.querySelector(".rm-sheet");
            target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("SSH machines") === true && document.querySelector(".rm-sheet").textContent.includes("MCP servers —") === false)`,
                ),
            "Escape closes MCP subview cleanly",
            10_000,
        );

        // 10. history.back() closes MCP subview cleanly while keeping Machines sheet open.
        await clickSheetButton(page, "MCP servers");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet")?.textContent.includes("MCP servers —") === true && (history.state?.pocket?.layers ?? 0) === 3)`,
                ),
            "MCP subview reopened at history layer 3",
            10_000,
        );
        await page.evaluate(`history.back()`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("SSH machines") === true && document.querySelector(".rm-sheet").textContent.includes("MCP servers —") === false && (history.state?.pocket?.layers ?? 0) === 2)`,
                ),
            "history.back() closes MCP subview cleanly",
            10_000,
        );

        // 11. Zero browser storage / URL / title leaks, zero console/page errors, zero external requests.
        const leakCheck = await inPage<{
            localStorageText: string;
            sessionStorageText: string;
            href: string;
            title: string;
            externalResources: string[];
            pageErrors: string[];
        }>(
            page,
            `
                const dump = (store) => {
                    const parts = [];
                    for (let i = 0; i < store.length; i += 1) {
                        const key = store.key(i);
                        parts.push(key + "=" + store.getItem(key));
                    }
                    return parts.join("\\n");
                };
                const externalResources = performance
                    .getEntriesByType("resource")
                    .map((entry) => entry.name)
                    .filter((url) => !url.startsWith(${JSON.stringify(base)}));
                return JSON.stringify({
                    localStorageText: dump(window.localStorage),
                    sessionStorageText: dump(window.sessionStorage),
                    href: window.location.href,
                    title: document.title,
                    externalResources,
                    pageErrors: window.__mcpUiErrors ?? [],
                });
            `,
        );

        for (const sensitive of [
            "/usr/bin/node",
            "hello world",
            "a; echo hi",
            "keep spaces",
            "rm -rf",
            "demo-mcp",
            "Updated Demo",
        ]) {
            assert.equal(
                leakCheck.localStorageText.includes(sensitive),
                false,
                `localStorage must not contain "${sensitive}"`,
            );
            assert.equal(
                leakCheck.sessionStorageText.includes(sensitive),
                false,
                `sessionStorage must not contain "${sensitive}"`,
            );
            assert.equal(
                leakCheck.href.includes(sensitive),
                false,
                `location.href must not contain "${sensitive}"`,
            );
            assert.equal(
                leakCheck.title.includes(sensitive),
                false,
                `document.title must not contain "${sensitive}"`,
            );
        }

        assert.deepEqual(
            leakCheck.externalResources,
            [],
            `unexpected external requests: ${JSON.stringify(leakCheck.externalResources)}`,
        );
        assert.deepEqual(
            leakCheck.pageErrors,
            [],
            `unexpected browser page errors: ${JSON.stringify(leakCheck.pageErrors)}`,
        );
        assert.deepEqual(
            page
                .logs()
                .filter((entry) => entry.level === "error")
                .map((entry) => entry.text),
            [],
            "expected zero browser console errors during MCP UI flow",
        );
    },
);
