// Private Chromium E2E and unit tests for the inert plain-text Tailscale SSH check-mode card.
// Runs strictly against 127.0.0.1 and a disposable local stub ssh script — never any external host.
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
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { delimiter, join } from "node:path";
import { after, before, describe, test } from "node:test";
import htm from "htm";
import { h, type VNode } from "preact";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import { createHandler } from "../src/server/http.ts";
import { posixShellSkipReason } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const VALID_CHECK_URL = "https://login.tailscale.com/a/0123456789abcdef";
const VALID_CHECK_TOKEN = "0123456789abcdef";
const DUMMY_ED25519_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const DESKTOP = VIEWPORTS.desktop;

const html = (
    htm as unknown as {
        bind: (
            fn: typeof h,
        ) => (strings: TemplateStringsArray, ...values: unknown[]) => VNode | VNode[];
    }
).bind(h);

const tailscaleCardModuleUrl = new URL(
    "../src/server/extensions/remote-machines/tailscale-card.js",
    import.meta.url,
).href;

interface TailscaleCardModule {
    readonly isSafeTailscaleCheckUrl: (raw: unknown) => boolean;
    readonly TailscaleCheckCard: (props: Record<string, unknown>) => VNode;
}

interface TreeNode {
    readonly type: string;
    readonly props: Record<string, unknown>;
    readonly children: (TreeNode | string)[];
}

function normalizeNode(node: unknown): (TreeNode | string)[] {
    if (node === null || node === undefined || typeof node === "boolean") {
        return [];
    }

    if (Array.isArray(node)) {
        return node.flatMap((child) => normalizeNode(child));
    }

    if (typeof node === "string" || typeof node === "number") {
        return [String(node)];
    }

    const vnode = node as { type?: unknown; props?: Record<string, unknown> };

    if (typeof vnode.type !== "string") {
        return [];
    }

    const props = { ...(vnode.props ?? {}) };
    const rawChildren = props.children;

    delete props.children;

    return [
        {
            type: vnode.type,
            props,
            children: normalizeNode(rawChildren),
        },
    ];
}

function walkTree(nodes: readonly (TreeNode | string)[], visitor: (node: TreeNode) => void): void {
    for (const item of nodes) {
        if (typeof item === "string") {
            continue;
        }

        visitor(item);
        walkTree(item.children, visitor);
    }
}

function treeText(nodes: readonly (TreeNode | string)[]): string {
    let out = "";

    for (const item of nodes) {
        if (typeof item === "string") {
            out += item;
        } else {
            out += treeText(item.children);
        }
    }

    return out;
}

function renderCardOnce(
    TailscaleCheckCard: TailscaleCardModule["TailscaleCheckCard"],
    props: Record<string, unknown>,
) {
    const cleanups: (() => void)[] = [];
    const pocket = {
        html,
        useState: (initial: unknown) => [initial, () => {}],
        useRef: (initial: unknown) => ({ current: initial }),
        useEffect: (fn: () => void | (() => void)) => {
            const cleanup = fn();

            if (typeof cleanup === "function") {
                cleanups.push(cleanup);
            }
        },
    };
    const tree = normalizeNode(TailscaleCheckCard({ ...props, pocket }));

    return {
        tree,
        dispose: () => {
            for (const cleanup of cleanups) {
                cleanup();
            }
        },
    };
}

test(
    "Scenario 3: isSafeTailscaleCheckUrl allowlist and fail-closed TailscaleCheckCard rendering",
    { timeout: 60_000 },
    async () => {
        const { isSafeTailscaleCheckUrl, TailscaleCheckCard } = (await import(
            tailscaleCardModuleUrl
        )) as TailscaleCardModule;

        // Valid canonical Tailscale check URLs.
        const validUrls = [
            VALID_CHECK_URL,
            "https://login.tailscale.com/a/abcd",
            "https://login.tailscale.com/a/A1_b2-c3D4",
            `https://login.tailscale.com/a/${"a".repeat(128)}`,
        ];

        for (const candidate of validUrls) {
            assert.equal(
                isSafeTailscaleCheckUrl(candidate),
                true,
                `expected valid URL to be accepted: ${candidate}`,
            );
        }

        // Malformed, non-canonical, wrong-origin, or control/bidi-polluted values must fail closed.
        const rejectedUrls: unknown[] = [
            "http://login.tailscale.com/a/0123456789abcdef",
            "https://login.tailscale.com/a/0123456789abcdef?next=https://evil.example",
            "https://login.tailscale.com/a/0123456789abcdef#frag",
            "https://user@login.tailscale.com/a/0123456789abcdef",
            "https://user:pass@login.tailscale.com/a/0123456789abcdef",
            "https://login.tailscale.com:443/a/0123456789abcdef",
            "https://evil.example/a/0123456789abcdef",
            "https://login.tailscale.com.evil.example/a/0123456789abcdef",
            "https://login.tailscale.com/a/../admin",
            "https://login.tailscale.com/a/0123%2f4567",
            "https://login.tailscale.com/a/0123\\4567",
            "https://login.tailscale.com/a/0123 4567",
            "https://login.tailscale.com/a/0123456789abcdef\n",
            "https://login.tailscale.com/a/0123456789abcdef\u202e",
            "https://login.tailscale.com/a/0123456789abcdef\u200b",
            "https://login.tailscale.com/a/abc",
            "https://login.tailscale.com/a/-abcdef",
            "https://login.tailscale.com/a/0123456789abcdef/",
            `https://login.tailscale.com/a/${"a".repeat(129)}`,
            `https://login.tailscale.com/a/${"a".repeat(500)}`,
            "javascript:alert(1)",
            "",
            null,
            undefined,
            42,
            {},
        ];

        for (const candidate of rejectedUrls) {
            assert.equal(
                isSafeTailscaleCheckUrl(candidate),
                false,
                `expected invalid URL to be rejected: ${JSON.stringify(candidate)}`,
            );
        }

        // Fail-closed unavailable rendering when authUrl is absent or invalid.
        const unavailableCases: { label: string; authUrl: unknown; reason?: string }[] = [
            { label: "absent authUrl", authUrl: undefined },
            { label: "empty authUrl", authUrl: "", reason: "Custom fallback check guidance." },
            {
                label: "wrong-origin authUrl",
                authUrl: "https://evil.example/a/secret-token-9999",
            },
            {
                label: "query-injected authUrl",
                authUrl: "https://login.tailscale.com/a/0123456789abcdef?evil=1",
            },
            { label: "javascript scheme", authUrl: "javascript:alert(1)" },
        ];

        for (const testCase of unavailableCases) {
            let retried = 0;
            let backed = 0;
            const rendered = renderCardOnce(TailscaleCheckCard, {
                authUrl: testCase.authUrl,
                reason: testCase.reason,
                onRetry: () => {
                    retried += 1;
                },
                onBack: () => {
                    backed += 1;
                },
            });

            try {
                const text = treeText(rendered.tree);
                const anchors: TreeNode[] = [];
                const hrefNodes: TreeNode[] = [];
                const urlNodes: TreeNode[] = [];
                const buttons: TreeNode[] = [];

                walkTree(rendered.tree, (node) => {
                    if (node.type === "a") {
                        anchors.push(node);
                    }

                    if ("href" in node.props) {
                        hrefNodes.push(node);
                    }

                    if (node.props["data-testid"] === "tailscale-check-url") {
                        urlNodes.push(node);
                    }

                    if (node.type === "button") {
                        buttons.push(node);
                    }
                });

                assert.ok(
                    text.includes("Tailscale SSH check required"),
                    `${testCase.label}: expected card heading`,
                );

                if (testCase.reason !== undefined) {
                    assert.ok(
                        text.includes(testCase.reason),
                        `${testCase.label}: expected custom reason text`,
                    );
                } else {
                    assert.ok(
                        text.includes("no valid check URL was returned"),
                        `${testCase.label}: expected default unavailable guidance`,
                    );
                }

                if (typeof testCase.authUrl === "string" && testCase.authUrl !== "") {
                    assert.equal(
                        text.includes(testCase.authUrl),
                        false,
                        `${testCase.label}: invalid authUrl must never be rendered`,
                    );
                    assert.equal(
                        text.includes("secret-token-9999"),
                        false,
                        `${testCase.label}: invalid token must never leak`,
                    );
                }

                assert.equal(anchors.length, 0, `${testCase.label}: zero <a> elements`);
                assert.equal(hrefNodes.length, 0, `${testCase.label}: zero href attributes`);
                assert.equal(urlNodes.length, 0, `${testCase.label}: zero check-url <pre>`);

                const buttonLabels = buttons.map((btn) => treeText(btn.children).trim());

                assert.equal(
                    buttonLabels.includes("Copy URL"),
                    false,
                    `${testCase.label}: Copy URL must not render without a valid URL`,
                );
                assert.deepEqual(buttonLabels, ["Test again", "Back"]);
                assert.equal(retried, 0, "no automatic retry on render");
                assert.equal(backed, 0, "no automatic back on render");

                (buttons[0]!.props.onClick as () => void)();
                (buttons[1]!.props.onClick as () => void)();
                assert.equal(retried, 1);
                assert.equal(backed, 1);
            } finally {
                rendered.dispose();
            }
        }

        // Valid authUrl renders strictly inert plain text with explicit controls.
        let validRetried = 0;
        let validBacked = 0;
        const validRendered = renderCardOnce(TailscaleCheckCard, {
            authUrl: VALID_CHECK_URL,
            context: "Additional Tailscale check needed for this host.",
            onRetry: () => {
                validRetried += 1;
            },
            onBack: () => {
                validBacked += 1;
            },
        });

        try {
            const anchors: TreeNode[] = [];
            const hrefNodes: TreeNode[] = [];
            const urlNodes: TreeNode[] = [];
            const buttons: TreeNode[] = [];

            walkTree(validRendered.tree, (node) => {
                if (node.type === "a") {
                    anchors.push(node);
                }

                if ("href" in node.props) {
                    hrefNodes.push(node);
                }

                if (node.props["data-testid"] === "tailscale-check-url") {
                    urlNodes.push(node);
                }

                if (node.type === "button") {
                    buttons.push(node);
                }
            });

            assert.equal(anchors.length, 0, "valid card: zero <a> elements");
            assert.equal(hrefNodes.length, 0, "valid card: zero href attributes");
            assert.equal(urlNodes.length, 1, "valid card: exactly one inert check URL element");
            assert.equal(urlNodes[0]!.type, "pre");
            assert.equal(treeText(urlNodes[0]!.children), VALID_CHECK_URL);
            assert.equal(
                "onClick" in urlNodes[0]!.props,
                false,
                "check URL <pre> must have no click handler",
            );

            const buttonLabels = buttons.map((btn) => treeText(btn.children).trim());

            assert.deepEqual(buttonLabels, ["Copy URL", "Test again", "Back"]);
            assert.equal(validRetried, 0);
            assert.equal(validBacked, 0);
        } finally {
            validRendered.dispose();
        }
    },
);

const chromium = findBrowser();
const posixSkip = posixShellSkipReason();
const browserSkip =
    chromium === undefined
        ? "no Chromium-based browser on this machine"
        : posixSkip !== undefined
          ? posixSkip
          : false;

function quoteSh(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

let app: App | undefined;
let server: Server | undefined;
let browsers: Browsers | undefined;
let page: BrowserPage | undefined;
let base = "";
let originalPath: string | undefined;
let stubModeFile = "";
let stubCallsFile = "";
const serverRequests: { method: string; url: string; status: number }[] = [];

function setStubMode(mode: "check" | "host-key-changed-and-check" | "ok"): void {
    writeFileSync(stubModeFile, mode, "utf8");
}

function readStubCalls(): string[] {
    if (!existsSync(stubCallsFile)) {
        return [];
    }

    return readFileSync(stubCallsFile, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
}

function countTestRequests(machineId: string): number {
    const target = `/api/x/remote-machines/machines/${machineId}/test`;

    return serverRequests.filter((entry) => entry.method === "POST" && entry.url === target).length;
}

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

async function clickMachineButton(machineName: string, buttonLabel: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(`
                const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
                    li.textContent.includes(${JSON.stringify(machineName)}),
                );
                if (!row) {
                    return JSON.stringify(false);
                }
                const btn = [...row.querySelectorAll("button")].find(
                    (b) => b.textContent.trim() === ${JSON.stringify(buttonLabel)} && !b.disabled,
                );
                return JSON.stringify(Boolean(btn));
            `),
        `machine "${machineName}" button "${buttonLabel}"`,
        15_000,
    );
    await page!.evaluate(`
        const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
            li.textContent.includes(${JSON.stringify(machineName)}),
        );
        const btn = [...row.querySelectorAll("button")].find(
            (b) => b.textContent.trim() === ${JSON.stringify(buttonLabel)} && !b.disabled,
        );
        btn.click();
    `);
}

async function clickScopedButton(scopeSelector: string, label: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(`
                const rootEl = document.querySelector(${JSON.stringify(scopeSelector)});
                if (!rootEl) {
                    return JSON.stringify(false);
                }
                const buttons = [...rootEl.querySelectorAll("button")];
                return JSON.stringify(
                    buttons.some((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled),
                );
            `),
        `button "${label}" inside ${scopeSelector}`,
        15_000,
    );
    await page!.evaluate(`
        const rootEl = document.querySelector(${JSON.stringify(scopeSelector)});
        const btn = [...rootEl.querySelectorAll("button")].find(
            (b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled,
        );
        btn.click();
    `);
}

async function assertZeroExternalNetworkAndPopups(): Promise<{
    errors: string[];
    clipboardWrites: string[];
}> {
    const report = await inPage<{
        errors: string[];
        fetches: string[];
        xhrs: string[];
        windowOpens: unknown[];
        clipboardWrites: string[];
        resources: string[];
    }>(`
        const resources = performance.getEntriesByType("resource").map((entry) => String(entry.name || ""));
        return JSON.stringify({
            errors: window.__tsSpy.errors,
            fetches: window.__tsSpy.fetches,
            xhrs: window.__tsSpy.xhrs,
            windowOpens: window.__tsSpy.windowOpens,
            clipboardWrites: window.__tsSpy.clipboardWrites,
            resources,
        });
    `);

    assert.deepEqual(report.windowOpens, [], "zero window.open calls permitted");

    for (const url of [...report.resources, ...report.fetches, ...report.xhrs]) {
        assert.equal(
            url.includes("tailscale.com"),
            false,
            `external tailscale.com request forbidden: ${url}`,
        );
        assert.ok(
            url.startsWith(`${base}/`) || url === base || url.startsWith("/"),
            `every browser request must stay on local 127.0.0.1 test origin (${base}), saw: ${url}`,
        );
    }

    return { errors: report.errors, clipboardWrites: report.clipboardWrites };
}

describe("Tailscale SSH check-mode Chromium E2E", { skip: browserSkip }, () => {
    before(async () => {
        const stubDir = join(root, "ts-stub");
        const stubBinDir = join(stubDir, "bin");
        const stubHome = join(stubDir, "home");

        stubModeFile = join(stubDir, "mode");
        stubCallsFile = join(stubDir, "calls.log");
        mkdirSync(stubBinDir, { recursive: true });
        mkdirSync(stubHome, { recursive: true });
        setStubMode("check");

        const stubSshPath = join(stubBinDir, "ssh");
        const stubScript = [
            "#!/bin/sh",
            'if [ "$1" = "-V" ]; then',
            "    printf 'OpenSSH_9.9p2, OpenSSL 3.0.15\\n' >&2",
            "    exit 0",
            "fi",
            `MODE_FILE=${quoteSh(stubModeFile)}`,
            `CALLS_FILE=${quoteSh(stubCallsFile)}`,
            `STUB_HOME=${quoteSh(stubHome)}`,
            'MODE=""',
            'if [ -f "$MODE_FILE" ]; then',
            '    MODE=$(cat "$MODE_FILE")',
            "fi",
            'case "$MODE" in',
            "    check)",
            '        printf "check\\n" >> "$CALLS_FILE"',
            '        printf "# Tailscale SSH requires an additional check.\\n" >&2',
            `        printf "# To authenticate, visit: ${VALID_CHECK_URL}\\n" >&2`,
            "        exit 255",
            "        ;;",
            "    host-key-changed-and-check)",
            '        printf "host-key-changed-and-check\\n" >> "$CALLS_FILE"',
            '        printf "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\\n" >&2',
            '        printf "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\\n" >&2',
            '        printf "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\\n" >&2',
            '        printf "# Tailscale SSH requires an additional check.\\n" >&2',
            `        printf "# To authenticate, visit: ${VALID_CHECK_URL}\\n" >&2`,
            "        exit 255",
            "        ;;",
            "    ok)",
            '        while [ "$#" -gt 0 ]; do',
            '            if [ "$1" = "--" ]; then',
            "                shift",
            "                break",
            "            fi",
            "            shift",
            "        done",
            '        if [ "$#" -gt 0 ]; then',
            "            shift",
            "        fi",
            "        IFS=' '",
            '        CMD="$*"',
            '        case "$CMD" in',
            "            *PI-ENV-PROBE*)",
            '                printf "ok-probe\\n" >> "$CALLS_FILE"',
            "                ;;",
            "        esac",
            '        export HOME="$STUB_HOME"',
            '        exec /bin/sh -c "$CMD"',
            "        ;;",
            "    *)",
            '        printf "unexpected stub ssh mode: %s\\n" "$MODE" >&2',
            "        exit 255",
            "        ;;",
            "esac",
            "",
        ].join("\n");

        writeFileSync(stubSshPath, stubScript, { mode: 0o755 });
        chmodSync(stubSshPath, 0o755);

        originalPath = process.env.PATH;
        process.env.PATH = `${stubBinDir}${delimiter}${originalPath ?? ""}`;

        const dataDir = join(root, "ts-ui-data");
        const remoteDir = join(dataDir, "x.pocket-remote");

        mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
        writeFileSync(
            join(remoteDir, "known_hosts"),
            [
                `${hostKeyAlias("tsbox")} ssh-ed25519 ${DUMMY_ED25519_KEY}`,
                `${hostKeyAlias("tsbox2")} ssh-ed25519 ${DUMMY_ED25519_KEY}`,
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        app = await openApp(scriptedModel(), dataDir);
        await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
        const first = await newSession(app);

        const handler = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });

        server = createServer((req, res) => {
            res.on("finish", () => {
                serverRequests.push({
                    method: req.method ?? "GET",
                    url: req.url ?? "",
                    status: res.statusCode,
                });
            });
            handler(req, res);
        });
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        // Pre-create both managed machines via the owner API so their dummy known_hosts entries apply.
        for (const machine of [
            { id: "tsbox", name: "Tailscale Box", mode: "managed", host: "127.0.0.1", port: 2222 },
            {
                id: "tsbox2",
                name: "Tailscale Box Changed",
                mode: "managed",
                host: "127.0.0.1",
                port: 2223,
            },
        ]) {
            const response: Response = await fetch(`${base}/api/x/remote-machines/machines`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify(machine),
            });

            assert.ok(response.ok, `failed to add machine ${machine.id}: HTTP ${response.status}`);
        }

        browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "ts-ui-browser-")),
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

        // Instrument browser globals to enforce zero external requests, zero popups, and explicit copy.
        await page.evaluate(`
        window.__tsSpy = {
            errors: [],
            fetches: [],
            xhrs: [],
            windowOpens: [],
            clipboardWrites: [],
        };
        window.addEventListener("error", (e) => window.__tsSpy.errors.push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window.__tsSpy.errors.push(String(e.reason)));

        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
            const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
            const resolved = new URL(raw, window.location.href).href;
            window.__tsSpy.fetches.push(resolved);
            if (new URL(resolved).origin !== window.location.origin) {
                return Promise.reject(new Error("Blocked external fetch: " + resolved));
            }
            return origFetch(input, init);
        };

        const origXhrOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function (method, url, ...rest) {
            const resolved = new URL(String(url), window.location.href).href;
            window.__tsSpy.xhrs.push(resolved);
            if (new URL(resolved).origin !== window.location.origin) {
                throw new Error("Blocked external XHR: " + resolved);
            }
            return origXhrOpen.call(this, method, url, ...rest);
        };

        window.open = (...args) => {
            window.__tsSpy.windowOpens.push(args.map((a) => String(a)));
            return null;
        };

        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
                writeText: async (text) => {
                    window.__tsSpy.clipboardWrites.push(String(text));
                },
            },
        });
    `);
    });

    after(async () => {
        await browsers?.closeAll({ final: true });
        server?.closeAllConnections();
        server?.close();
        await app?.close();

        if (originalPath !== undefined) {
            process.env.PATH = originalPath;
        }

        cleanUp();
    });

    test(
        "Scenario 1: mobile 390x844 and desktop 1440x900 inert Tailscale check card, explicit copy, transient Back, and owner-initiated retry",
        { timeout: 60_000 },
        async () => {
            setStubMode("check");
            writeFileSync(stubCallsFile, "", "utf8");

            await openMachinesSheet();
            await clickMachineButton("Tailscale Box", "Test");

            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") !== null)`,
                    ),
                "Tailscale SSH check card (.rm-ts-card)",
                15_000,
            );

            const mobileSnapshot = await inPage<{
                heading: string;
                urlText: string;
                cardAnchors: number;
                cardHrefCount: number;
                docTailscaleLinks: number;
                docScrollWidth: number;
                minControlHeight: number;
                urlOverflow: boolean;
                storageLeak: boolean;
                locationLeak: boolean;
                titleLeak: boolean;
            }>(`
            const card = document.querySelector(".rm-ts-card");
            const titleEl = card.querySelector(".rm-card-title");
            const urlEl = card.querySelector('[data-testid="tailscale-check-url"]');
            const sheet = document.querySelector(".rm-sheet");
            const controls = [...sheet.querySelectorAll("button, input, select")].filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            });
            const heights = controls.map((el) => el.getBoundingClientRect().height);
            const allStorage = [
                ...Object.keys(localStorage),
                ...Object.values(localStorage),
                ...Object.keys(sessionStorage),
                ...Object.values(sessionStorage),
            ].join("\\n");
            const token = ${JSON.stringify(VALID_CHECK_TOKEN)};
            const host = "login.tailscale.com";
            const docTailscaleLinks = [...document.querySelectorAll("a, [href]")].filter((el) =>
                String(el.getAttribute("href") || "").includes("tailscale.com"),
            ).length;
            return JSON.stringify({
                heading: titleEl ? titleEl.textContent.trim() : "",
                urlText: urlEl ? urlEl.textContent : "",
                cardAnchors: card.querySelectorAll("a").length,
                cardHrefCount: card.querySelectorAll("[href]").length,
                docTailscaleLinks,
                docScrollWidth: document.documentElement.scrollWidth,
                minControlHeight: heights.length > 0 ? Math.min(...heights) : 0,
                urlOverflow: urlEl ? urlEl.scrollWidth > urlEl.clientWidth + 1 : true,
                storageLeak: allStorage.includes(token) || allStorage.includes(host),
                locationLeak: location.href.includes(token) || location.href.includes(host),
                titleLeak: document.title.includes(token) || document.title.includes(host),
            });
        `);

            assert.equal(mobileSnapshot.heading, "Tailscale SSH check required");
            assert.equal(mobileSnapshot.urlText, VALID_CHECK_URL);
            assert.equal(mobileSnapshot.cardAnchors, 0, "zero <a> elements inside .rm-ts-card");
            assert.equal(
                mobileSnapshot.cardHrefCount,
                0,
                "zero [href] elements inside .rm-ts-card",
            );
            assert.equal(
                mobileSnapshot.docTailscaleLinks,
                0,
                "zero tailscale.com links anywhere in document",
            );
            assert.ok(
                mobileSnapshot.docScrollWidth <= 390,
                `mobile docScrollWidth overflowed 390 px: ${mobileSnapshot.docScrollWidth}`,
            );
            assert.ok(
                mobileSnapshot.minControlHeight >= 39.5,
                `mobile minControlHeight < 39.5 px: ${mobileSnapshot.minControlHeight}`,
            );
            assert.equal(
                mobileSnapshot.urlOverflow,
                false,
                "plain-text URL must wrap cleanly at 390",
            );
            assert.equal(
                mobileSnapshot.storageLeak,
                false,
                "zero localStorage/sessionStorage leaks",
            );
            assert.equal(mobileSnapshot.locationLeak, false, "zero location.href leaks");
            assert.equal(mobileSnapshot.titleLeak, false, "zero document.title leaks");

            // Zero external requests, zero popups, zero automatic clipboard write on render.
            const initialGuard = await assertZeroExternalNetworkAndPopups();

            assert.deepEqual(initialGuard.errors, [], "zero page errors on mobile check card");
            assert.deepEqual(
                initialGuard.clipboardWrites,
                [],
                "zero automatic clipboard writes on card render",
            );

            // Zero automatic retries after waiting > 500 ms.
            const requestsAfterFirstTest = countTestRequests("tsbox");
            const stubCallsAfterFirstTest = readStubCalls().length;

            assert.equal(requestsAfterFirstTest, 1, "expected exactly 1 initial test request");
            assert.ok(stubCallsAfterFirstTest >= 1, "expected stub ssh to run at least once");

            await new Promise((resolve) => setTimeout(resolve, 550));

            assert.equal(
                countTestRequests("tsbox"),
                requestsAfterFirstTest,
                "zero automatic retry HTTP requests permitted",
            );
            assert.equal(
                readStubCalls().length,
                stubCallsAfterFirstTest,
                "zero automatic stub ssh retries permitted",
            );

            // Explicit Copy URL writes exact URL once and updates aria-live status.
            await clickScopedButton(".rm-ts-card", "Copy URL");
            await until(
                async () =>
                    await inPage<boolean>(`
                    const live = document.querySelector('.rm-ts-card [aria-live="polite"]');
                    return JSON.stringify(live !== null && live.textContent.includes("Copied URL"));
                `),
                "Copied URL live-region status",
                5_000,
            );

            const afterCopyGuard = await assertZeroExternalNetworkAndPopups();

            assert.deepEqual(
                afterCopyGuard.clipboardWrites,
                [VALID_CHECK_URL],
                "explicit Copy URL must write exact check URL once",
            );

            // Clicking Back removes the transient card and URL from DOM completely.
            await clickScopedButton(".rm-ts-card", "Back");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") === null && document.querySelector('[data-testid="tailscale-check-url"]') === null && !document.body.textContent.includes(${JSON.stringify(VALID_CHECK_TOKEN)}))`,
                    ),
                "transient card and check URL removed after Back",
                10_000,
            );

            // Switch to desktop 1440x900, re-open Test, verify inert card, then owner-initiated retry succeeds.
            await page!.setViewport(DESKTOP);
            await clickMachineButton("Tailscale Box", "Test");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") !== null)`,
                    ),
                "desktop Tailscale SSH check card",
                15_000,
            );

            const desktopSnapshot = await inPage<{
                urlText: string;
                cardAnchors: number;
                cardHrefCount: number;
            }>(`
            const card = document.querySelector(".rm-ts-card");
            const urlEl = card.querySelector('[data-testid="tailscale-check-url"]');
            return JSON.stringify({
                urlText: urlEl ? urlEl.textContent : "",
                cardAnchors: card.querySelectorAll("a").length,
                cardHrefCount: card.querySelectorAll("[href]").length,
            });
        `);

            assert.equal(desktopSnapshot.urlText, VALID_CHECK_URL);
            assert.equal(desktopSnapshot.cardAnchors, 0);
            assert.equal(desktopSnapshot.cardHrefCount, 0);

            const beforeRetryGuard = await assertZeroExternalNetworkAndPopups();

            assert.equal(
                beforeRetryGuard.clipboardWrites.length,
                1,
                "re-opening card must not trigger an automatic clipboard write",
            );

            const requestsBeforeRetry = countTestRequests("tsbox");
            const stubCallsBeforeRetry = readStubCalls().length;

            // Owner completes check externally; stub transitions to ok, but nothing retries until clicked.
            setStubMode("ok");
            await new Promise((resolve) => setTimeout(resolve, 550));
            assert.equal(
                countTestRequests("tsbox"),
                requestsBeforeRetry,
                "switching stub to ok must not trigger automatic retry",
            );

            await clickScopedButton(".rm-ts-card", "Test again");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") === null && document.querySelector(".rm-sheet")?.textContent.includes("Connected") === true)`,
                    ),
                "owner-initiated Test again succeeds with Connected",
                20_000,
            );

            assert.equal(
                countTestRequests("tsbox"),
                requestsBeforeRetry + 1,
                "owner-initiated Test again must increment test request count by exactly 1",
            );
            assert.ok(
                readStubCalls().length > stubCallsBeforeRetry,
                "owner-initiated Test again must invoke stub ssh",
            );

            const endGuard = await assertZeroExternalNetworkAndPopups();

            assert.deepEqual(endGuard.errors, [], "zero page errors through retry completion");

            await clickScopedButton(".rm-sheet", "Done");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-sheet .rm-ssh-item") !== null)`,
                    ),
                "return to machine list after Done",
                10_000,
            );
        },
    );

    test(
        "Scenario 2: host-key-changed takes precedence over Tailscale check banner in UI",
        { timeout: 60_000 },
        async () => {
            setStubMode("host-key-changed-and-check");

            await clickMachineButton("Tailscale Box Changed", "Test");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-sheet .error-box")?.textContent.includes("Host key changed") === true)`,
                    ),
                "Host key changed alert in TestConnectionView",
                15_000,
            );

            const precedenceSnapshot = await inPage<{
                hasTsCard: boolean;
                hasCheckUrl: boolean;
                errorText: string;
                hasReviewButton: boolean;
            }>(`
            const sheet = document.querySelector(".rm-sheet");
            const errorBox = sheet.querySelector(".error-box");
            const buttons = [...sheet.querySelectorAll("button")].map((b) => b.textContent.trim());
            return JSON.stringify({
                hasTsCard: document.querySelector(".rm-ts-card") !== null,
                hasCheckUrl: document.querySelector('[data-testid="tailscale-check-url"]') !== null,
                errorText: errorBox ? errorBox.textContent : "",
                hasReviewButton: buttons.includes("Review changed key"),
            });
        `);

            assert.equal(
                precedenceSnapshot.hasTsCard,
                false,
                ".rm-ts-card must NOT render when host key changed",
            );
            assert.equal(
                precedenceSnapshot.hasCheckUrl,
                false,
                "check URL must NOT render when host key changed",
            );
            assert.ok(
                precedenceSnapshot.errorText.includes("Host key changed"),
                `expected Host key changed alert, got: ${precedenceSnapshot.errorText}`,
            );
            assert.equal(
                precedenceSnapshot.hasReviewButton,
                true,
                "Review changed key button must be shown",
            );

            const guard = await assertZeroExternalNetworkAndPopups();

            assert.deepEqual(
                guard.errors,
                [],
                "zero page errors in host-key-changed precedence flow",
            );
        },
    );

    test(
        "Scenario 4: delayed tailscale-check results stay inert after leaving sheet or machine/trust changes, and active cards clear immediately",
        { timeout: 60_000 },
        async () => {
            const ownerApi = async (path: string, method: string, body?: unknown) => {
                const response = await fetch(`${base}/api/x/remote-machines/${path}`, {
                    method,
                    headers: {
                        authorization: `Bearer ${app!.config.ownerToken}`,
                        "x-pocket": "1",
                        ...(body === undefined ? {} : { "content-type": "application/json" }),
                    },
                    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                });

                assert.ok(
                    response.ok,
                    `ownerApi ${method} ${path} failed: HTTP ${response.status}`,
                );
            };

            const installDelayedTestFetch = async () => {
                await page!.evaluate(`
                    const prevFetch = window.fetch.bind(window);
                    let armed = true;
                    let releaseFn = null;
                    window.__delayTestFetch = {
                        started: false,
                        aborted: false,
                        restore() {
                            if (window.fetch === wrappedFetch) {
                                window.fetch = prevFetch;
                            }
                            if (releaseFn) {
                                const fn = releaseFn;
                                releaseFn = null;
                                fn(new Response(JSON.stringify({
                                    ok: false,
                                    kind: "tailscale-check",
                                    reason: "Stale check",
                                    tailscaleCheck: {
                                        authUrl: ${JSON.stringify(VALID_CHECK_URL)},
                                        context: "Stale delayed Tailscale check",
                                    },
                                }), {
                                    status: 200,
                                    headers: { "content-type": "application/json" },
                                }));
                            }
                        },
                        releaseStale() {
                            if (releaseFn) {
                                const fn = releaseFn;
                                releaseFn = null;
                                fn(new Response(JSON.stringify({
                                    ok: false,
                                    kind: "tailscale-check",
                                    reason: "Stale check",
                                    tailscaleCheck: {
                                        authUrl: ${JSON.stringify(VALID_CHECK_URL)},
                                        context: "Stale delayed Tailscale check",
                                    },
                                }), {
                                    status: 200,
                                    headers: { "content-type": "application/json" },
                                }));
                            }
                        },
                    };
                    const wrappedFetch = (input, init) => {
                        const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
                        if (armed && raw.includes("/api/x/remote-machines/machines/tsbox/test")) {
                            armed = false;
                            window.__delayTestFetch.started = true;
                            if (init?.signal) {
                                if (init.signal.aborted) {
                                    window.__delayTestFetch.aborted = true;
                                } else {
                                    init.signal.addEventListener("abort", () => {
                                        window.__delayTestFetch.aborted = true;
                                    }, { once: true });
                                }
                            }
                            return new Promise((resolve) => {
                                releaseFn = resolve;
                            });
                        }
                        return prevFetch(input, init);
                    };
                    window.fetch = wrappedFetch;
                `);
            };

            const cleanupDelayedTestFetch = async () => {
                await page!.evaluate(
                    `window.__delayTestFetch?.restore(); delete window.__delayTestFetch;`,
                );
            };

            setStubMode("check");
            await clickScopedButton(".rm-sheet", "Back");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-sheet .rm-ssh-item") !== null)`,
                    ),
                "return to machine list before Scenario 4",
                10_000,
            );

            // Part A: Leaving the Machines sheet while a test is in-flight aborts it and keeps delayed results inert.
            await installDelayedTestFetch();

            try {
                await clickMachineButton("Tailscale Box", "Test");
                await until(
                    async () =>
                        await inPage<boolean>(
                            `return JSON.stringify(window.__delayTestFetch?.started === true)`,
                        ),
                    "in-flight test fetch started",
                    10_000,
                );

                await page!.evaluate(`
                    const closeBtn = [...document.querySelectorAll('button[aria-label="Close"], .sheet-head button, .sheet-close')].find((b) =>
                        b.getAttribute("aria-label") === "Close" || b.textContent.trim() === "×" || b.textContent.trim() === "Close",
                    );
                    if (closeBtn) {
                        closeBtn.click();
                    }
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            `return JSON.stringify(document.querySelector(".rm-sheet") === null)`,
                        ),
                    "Machines sheet closed",
                    10_000,
                );

                const abortedOnLeave = await inPage<boolean>(
                    `return JSON.stringify(window.__delayTestFetch?.aborted === true)`,
                );

                assert.equal(
                    abortedOnLeave,
                    true,
                    "closing Machines sheet must abort in-flight test fetch synchronously on unmount",
                );

                await page!.evaluate(`window.__delayTestFetch.releaseStale();`);
                await new Promise((resolve) => setTimeout(resolve, 100));

                const afterLeave = await inPage<{
                    hasTsCard: boolean;
                    hasCheckUrl: boolean;
                    bodyHasToken: boolean;
                }>(`
                    return JSON.stringify({
                        hasTsCard: document.querySelector(".rm-ts-card") !== null,
                        hasCheckUrl: document.querySelector('[data-testid="tailscale-check-url"]') !== null,
                        bodyHasToken: document.body.textContent.includes(${JSON.stringify(VALID_CHECK_TOKEN)}),
                    });
                `);

                assert.equal(afterLeave.hasTsCard, false, "delayed result must not render card");
                assert.equal(afterLeave.hasCheckUrl, false, "delayed result must not render URL");
                assert.equal(afterLeave.bodyHasToken, false, "delayed token must not appear");
            } finally {
                await cleanupDelayedTestFetch();
            }

            // Part B: Existing TailscaleCheckCard clears immediately when the machine is disabled.
            await openMachinesSheet();
            await clickMachineButton("Tailscale Box", "Test");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") !== null)`,
                    ),
                "TailscaleCheckCard shown before disable",
                15_000,
            );

            await ownerApi("machines/tsbox/enabled", "POST", { on: false });
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") === null && !document.body.textContent.includes(${JSON.stringify(VALID_CHECK_TOKEN)}) && document.querySelector(".rm-sheet .error-box")?.textContent.includes("turned off") === true)`,
                    ),
                "TailscaleCheckCard cleared when machine disabled",
                15_000,
            );

            const retryVisibleWhenDisabled = await inPage<boolean>(`
                const sheet = document.querySelector(".rm-sheet");
                return JSON.stringify([...sheet.querySelectorAll("button")].some((b) => b.textContent.trim() === "Test again"));
            `);

            assert.equal(
                retryVisibleWhenDisabled,
                false,
                "Test again must be hidden when machine is turned off",
            );

            // Part C: In-flight delayed tailscale-check stays inert when host-key trust is forgotten mid-test.
            await ownerApi("machines/tsbox/enabled", "POST", { on: true });
            await clickScopedButton(".rm-sheet", "Back");
            await installDelayedTestFetch();

            try {
                await clickMachineButton("Tailscale Box", "Test");
                await until(
                    async () =>
                        await inPage<boolean>(
                            `return JSON.stringify(window.__delayTestFetch?.started === true)`,
                        ),
                    "second in-flight test fetch started",
                    10_000,
                );

                await ownerApi("machines/tsbox/forget", "POST", {});
                await until(
                    async () =>
                        await inPage<boolean>(
                            `return JSON.stringify(window.__delayTestFetch?.aborted === true && document.querySelector(".rm-sheet .error-box") !== null)`,
                        ),
                    "in-flight test aborted on host-key forget",
                    15_000,
                );

                await page!.evaluate(`window.__delayTestFetch.releaseStale();`);
                await new Promise((resolve) => setTimeout(resolve, 100));

                const afterTrustForget = await inPage<{
                    hasTsCard: boolean;
                    hasCheckUrl: boolean;
                    bodyHasToken: boolean;
                }>(`
                    return JSON.stringify({
                        hasTsCard: document.querySelector(".rm-ts-card") !== null,
                        hasCheckUrl: document.querySelector('[data-testid="tailscale-check-url"]') !== null,
                        bodyHasToken: document.body.textContent.includes(${JSON.stringify(VALID_CHECK_TOKEN)}),
                    });
                `);

                assert.equal(
                    afterTrustForget.hasTsCard,
                    false,
                    "stale delayed result after trust forget must not render card",
                );
                assert.equal(
                    afterTrustForget.hasCheckUrl,
                    false,
                    "stale delayed result after trust forget must not render URL",
                );
                assert.equal(
                    afterTrustForget.bodyHasToken,
                    false,
                    "stale delayed token after trust forget must not appear",
                );
            } finally {
                await cleanupDelayedTestFetch();
            }

            // Part D: Deleting a machine while TestConnectionView is open exits the view and clears any active check card.
            await clickScopedButton(".rm-sheet", "Back");
            await ownerApi("machines", "POST", {
                id: "tsdel",
                name: "Tailscale Delete Box",
                mode: "managed",
                host: "127.0.0.1",
                port: 2224,
            });
            const khPath = join(app!.dataDir, "x.pocket-remote", "known_hosts");
            const existingKh = existsSync(khPath) ? readFileSync(khPath, "utf8") : "";

            writeFileSync(
                khPath,
                `${existingKh}${hostKeyAlias("tsdel")} ssh-ed25519 ${DUMMY_ED25519_KEY}\n`,
                { mode: 0o600 },
            );

            await clickMachineButton("Tailscale Delete Box", "Test");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") !== null)`,
                    ),
                "TailscaleCheckCard shown before delete",
                15_000,
            );

            await ownerApi("machines/tsdel", "DELETE");
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".rm-ts-card") === null && !document.body.textContent.includes(${JSON.stringify(VALID_CHECK_TOKEN)}) && document.querySelector(".rm-sheet .rm-ssh-item") !== null)`,
                    ),
                "TestConnectionView closed and check card removed after machine deletion",
                15_000,
            );

            const guard = await assertZeroExternalNetworkAndPopups();

            assert.deepEqual(
                guard.errors,
                [],
                "zero page errors across delayed/cancelled UI boundary scenarios",
            );
        },
    );
});
