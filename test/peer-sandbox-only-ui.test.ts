/**
 * Private headless Chromium E2E acceptance test for M5 P3 slice 4b:
 * - B-side Gondolin sandbox availability status and offer opt-in (`sandboxOnly`, `peer.sandbox.only.v1`)
 * - Pairing, probing, sandbox-only badges, and A-side `PeerStartSheet` without host folder/worktree/sandboxId inputs
 * - Execution inside a B-managed fake Gondolin VM (not host) with `[data-peer-sandboxed="true"]` badge and zero internal sandboxId or B host path leaks
 * - Guest browser auth isolation (owner-only Peers UI and `/api/peers` 403 preserved)
 * - Normal host-folder grant unaffected, monotonic narrowing `normal -> sandboxOnly` (locked on reopen, pre-narrowing host session removed from A's relayed list), and fail-closed unavailable notice on A when Gondolin becomes unavailable on B
 *
 * Fixture disclosure:
 * - Uses disposable two-app loopback `PocketApp` instances (`127.0.0.1:0`), scripted faux models
 *   (`faux/faux-1`), and an in-memory/tempdir fake Gondolin `SandboxDriver` (`FakeGondolinDriver` / `FakeVm`).
 * - NO real micro-VM, hypervisor (KVM/QEMU/libkrun), real host, live sign-in, external listener,
 *   or software installation is created, invoked, or claimed.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { after, describe, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import type {
    GuestChunk,
    GuestFs,
    GuestProcess,
    GuestVm,
    HostCheck,
    SandboxDriver,
    VmSpec,
} from "../src/server/extensions/gondolin/guest.ts";
import {
    SANDBOX_SCHEME,
    SandboxManager,
    type SandboxSettings,
} from "../src/server/extensions/gondolin/manager.ts";
import { PeerGondolinSandboxAdapter } from "../src/server/extensions/gondolin/peer-sandbox.ts";
import { createHandler } from "../src/server/http.ts";
import { ceilingFromPreset } from "../src/server/peers/index.ts";
import { cleanUp, home, lastText, owner, root, scriptedModel, until } from "./helpers.ts";

const ALLOWED_MODEL = "faux/faux-1";
const DESKTOP = VIEWPORTS.desktop;
const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;

interface ResourceBag {
    browsers: Browsers[];
    servers: Server[];
    apps: PocketApp[];
    providers: { app: PocketApp; providerId: string }[];
    managers: SandboxManager[];
    tempDirs: string[];
    cleanups: (() => void)[];
}

function makeBag(): ResourceBag {
    return {
        browsers: [],
        servers: [],
        apps: [],
        providers: [],
        managers: [],
        tempDirs: [],
        cleanups: [],
    };
}

async function releaseBag(bag: ResourceBag): Promise<void> {
    for (const browserPool of bag.browsers.splice(0).reverse()) {
        try {
            await browserPool.closeAll({ final: true });
        } catch {
            // best effort
        }
    }

    for (const fn of bag.cleanups.splice(0).reverse()) {
        try {
            fn();
        } catch {
            // best effort
        }
    }

    for (const srv of bag.servers.splice(0).reverse()) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    for (const { app, providerId } of bag.providers.splice(0).reverse()) {
        try {
            app.models.unregisterProvider(providerId);
        } catch {
            // already unregistered
        }
    }

    for (const manager of bag.managers.splice(0).reverse()) {
        try {
            await manager.closeAll();
        } catch {
            // best effort
        }
    }

    for (const app of bag.apps.splice(0).reverse()) {
        try {
            await app.close();
        } catch {
            // already closed
        }
    }

    for (const dir of bag.tempDirs.splice(0).reverse()) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // best effort
        }
    }
}

class FakeVm implements GuestVm {
    readonly id: string;
    readonly rootDir: string;
    readonly fs: GuestFs;
    readonly executedCommands: string[] = [];
    closed = false;

    constructor(id: string, bag: ResourceBag) {
        this.id = id;
        this.rootDir = mkdtempSync(join(tmpdir(), `fake-peer-ui-vm-${id}-`));
        bag.tempDirs.push(this.rootDir);
        mkdirSync(join(this.rootDir, "workspace"), { recursive: true });
        mkdirSync(join(this.rootDir, "tmp"), { recursive: true });

        const map = (guestPath: string): string => {
            const norm = posix.normalize(guestPath.startsWith("/") ? guestPath : `/${guestPath}`);

            return join(this.rootDir, norm.replace(/^\/+/, ""));
        };

        this.fs = {
            readFile: async (path: string) => readFileSync(map(path)),
            writeFile: async (path: string, data: Uint8Array) => {
                const target = map(path);

                mkdirSync(join(target, ".."), { recursive: true });
                writeFileSync(target, data);
            },
            mkdir: async (path: string) => {
                mkdirSync(map(path), { recursive: true });
            },
            stat: async (path: string) => {
                const target = map(path);

                if (!existsSync(target)) {
                    const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;

                    err.code = "ENOENT";

                    throw err;
                }

                return {
                    kind: "directory" as const,
                    size: 0,
                    mtimeMs: Date.now(),
                };
            },
            list: async () => [],
            remove: async (path: string) => {
                rmSync(map(path), { recursive: true, force: true });
            },
            rename: async () => {},
        };
    }

    hostPid(): number | null {
        return null;
    }

    onExit(): void {}

    exec(argv: string[]): GuestProcess {
        const cmd = argv.join(" ");

        this.executedCommands.push(cmd);

        const out = `fake-gondolin-vm:${this.id}\n`;

        return {
            output: async function* (): AsyncIterable<GuestChunk> {
                yield { stream: "stdout", data: Buffer.from(out, "utf8") };
            },
            result: Promise.resolve({ exitCode: 0 }),
            write: () => {},
            end: () => {},
        };
    }

    async close(): Promise<void> {
        this.closed = true;
    }
}

class FakeGondolinDriver implements SandboxDriver {
    installedFlag = true;
    availableFlag = true;
    unavailableReason = "Simulated Gondolin backend unavailable.";
    readonly startedSpecs: VmSpec[] = [];
    readonly vms = new Map<string, FakeVm>();
    readonly #bag: ResourceBag;

    constructor(bag: ResourceBag) {
        this.#bag = bag;
    }

    installed(): boolean {
        return this.installedFlag;
    }

    async check(): Promise<HostCheck> {
        if (!this.availableFlag) {
            return {
                ok: false,
                lines: [{ name: "backend", ok: false, detail: this.unavailableReason }],
                images: [],
            };
        }

        return {
            ok: true,
            lines: [{ name: "backend", ok: true, detail: "qemu (fake)" }],
            backend: "qemu",
            images: [{ name: "alpine-base:latest" }],
        };
    }

    async setup(): Promise<void> {}

    async start(spec: VmSpec): Promise<GuestVm> {
        this.startedSpecs.push(spec);

        const vm = new FakeVm(spec.sandboxId, this.#bag);

        this.vms.set(spec.sandboxId, vm);

        return vm;
    }
}

function attachFakeGondolin(
    app: PocketApp,
    bag: ResourceBag,
    dataDir: string,
): {
    driver: FakeGondolinDriver;
    manager: SandboxManager;
    adapter: PeerGondolinSandboxAdapter;
    unregister: () => void;
} {
    const dir = join(dataDir, "gondolin");
    const driver = new FakeGondolinDriver(bag);
    const readSettings = (): SandboxSettings => ({
        backend: "auto",
        image: "alpine-base:latest",
        networkMode: "allowlist",
        allowedHosts: ["github.com"],
        memoryMb: 512,
        cpus: 1,
        diskMb: 1024,
        idleMinutes: 30,
    });
    const manager = new SandboxManager({
        dir,
        dataDir,
        driver,
        settings: readSettings,
    });

    bag.managers.push(manager);

    const adapter = new PeerGondolinSandboxAdapter({
        manager,
        dir,
        settings: readSettings,
    });
    const unregisterProvider = app.registerWorkspaceProvider(SANDBOX_SCHEME, {
        isolated: true,
        env: (cwd) => manager.env(cwd),
        resolveCwd: (cwd, signal) => manager.resolveCwd(cwd, signal),
        disposeWorkspace: (cwd) => manager.disposeWorkspace(cwd),
        unavailable: (cwd) => manager.unavailable(cwd),
    });
    const unregisterPeer = app.registerPeerSandboxProvisioner(adapter);

    const unregister = () => {
        unregisterPeer();
        adapter.dispose();
        unregisterProvider();
    };

    bag.cleanups.push(unregister);

    return { driver, manager, adapter, unregister };
}

async function openNode(
    bag: ResourceBag,
    options: {
        dataDir: string;
        cwd: string;
        displayName: string;
        script?: Parameters<typeof scriptedModel>[0];
        peerFolderBindings?: Record<string, string>;
    },
): Promise<{ app: PocketApp; server: Server; base: string }> {
    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.cwd, { recursive: true });

    const model = scriptedModel(
        options.script ?? (() => fauxAssistantMessage([fauxText("ui-ok")])),
    );
    const app = await PocketApp.open({
        dataDir: options.dataDir,
        defaultCwd: options.cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerDisplayName: options.displayName,
        ...(options.peerFolderBindings === undefined
            ? {}
            : { peerFolderBindings: options.peerFolderBindings }),
    });

    bag.apps.push(app);
    bag.providers.push({ app, providerId: model.provider.id });

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
        peerIngress: { maxPerAddress: 200 },
    });
    const server = createServer(handler);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    bag.servers.push(server);

    const port = (server.address() as { port: number }).port;

    return { app, server, base: `http://127.0.0.1:${port}` };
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

async function installSingleOriginGuard(page: BrowserPage): Promise<void> {
    await page.evaluate(`
        window.__sboxUiErrors = [];
        window.__sboxForeignFetches = [];
        window.addEventListener("error", (e) => window.__sboxUiErrors.push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window.__sboxUiErrors.push(String(e.reason)));
        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input?.url ?? "";
            try {
                const resolved = new URL(url, location.origin);
                if (resolved.origin !== location.origin) {
                    window.__sboxForeignFetches.push(resolved.href);
                }
            } catch {}
            return origFetch(input, init);
        };
    `);
}

after(() => {
    cleanUp();
});

describe("M5 P3 slice 4b — Private headless Chromium E2E UI tests (fake Gondolin driver + loopback)", () => {
    test(
        "sandbox-only offer gating, pairing, A sandbox-only start & labels, fake VM execution, zero leaks, and guest browser isolation",
        { skip: skipReason, timeout: 60_000 },
        async () => {
            const bag = makeBag();

            try {
                const sandboxDir = mkdtempSync(join(root, "peer-sbox-ui-1-"));

                bag.tempDirs.push(sandboxDir);

                const secretHostDir = join(sandboxDir, "secret-host-workspace");

                mkdirSync(secretHostDir, { recursive: true });

                let toolRanOnce = false;
                const nodeA = await openNode(bag, {
                    dataDir: join(sandboxDir, "a-data"),
                    cwd: join(sandboxDir, "a-cwd"),
                    displayName: "Home Sandbox UI A",
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandboxDir, "b-data"),
                    cwd: join(sandboxDir, "b-cwd"),
                    displayName: "Peer Sandbox UI B",
                    peerFolderBindings: { SecretHost: secretHostDir },
                    script: (ctx) => {
                        const { role, text } = lastText(ctx as never);

                        if (role === "toolResult") {
                            return fauxAssistantMessage([fauxText("Sandbox UI run complete.")]);
                        }

                        if (text.includes("RUN_SANDBOX_TOOL") && !toolRanOnce) {
                            toolRanOnce = true;

                            return fauxAssistantMessage(
                                [fauxToolCall("bash", { command: "echo hello-from-fake-vm" })],
                                { stopReason: "toolUse" },
                            );
                        }

                        return fauxAssistantMessage([fauxText("sandbox-ui-ok")]);
                    },
                });

                nodeA.app.enablePeers();
                nodeB.app.enablePeers();
                await nodeB.app.setPeerFolderBindings({ SecretHost: secretHostDir });

                // Attach fake Gondolin on B, starting unavailable (`installedFlag = false`).
                const gondolin = attachFakeGondolin(nodeB.app, bag, join(sandboxDir, "b-data"));

                gondolin.driver.installedFlag = false;

                const localSessionA = await nodeA.app.commands.createSession(owner(nodeA.app), {
                    cwd: join(sandboxDir, "a-cwd"),
                    title: "Local Home Session",
                });

                const browserDir = mkdtempSync(join(root, "peer-sbox-ui-browser-1-"));

                bag.tempDirs.push(browserDir);

                const browsers = new Browsers({
                    dataDir: browserDir,
                    load: async () => undefined,
                    save: () => {},
                });

                bag.browsers.push(browsers);

                const pageA = await browsers.open(1);
                const pageB = await browsers.open(2);

                await pageA.setViewport(DESKTOP);
                await pageB.setViewport(DESKTOP);

                await pageA.navigate(
                    `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent(`/s/${localSessionA.id}`)}`,
                );
                await pageB.navigate(
                    `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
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

                await installSingleOriginGuard(pageA);

                // 1. With Gondolin unavailable on B, B owner sees unavailable status and disabled offer checkbox.
                await openMachinesViaMenu(pageB);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-sandbox-availability="unavailable"]') !== null)`,
                        ),
                    "B Machines shows sandbox availability unavailable",
                    10_000,
                );

                await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-offer-advanced="true"]') !== null)`,
                        ),
                    "B offer form Advanced disclosure visible",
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
                            `return JSON.stringify(document.querySelector('[data-peer-sandbox-only-control="true"]') !== null && document.querySelector('[data-peer-offer-sandbox-only="true"]') !== null)`,
                        ),
                    "B offer form sandbox-only control visible",
                    10_000,
                );

                const unavailCheckbox = await inPage<{ disabled: boolean; checked: boolean }>(
                    pageB,
                    `const cb = document.querySelector('[data-peer-offer-sandbox-only="true"]');
                     return JSON.stringify({ disabled: Boolean(cb?.disabled), checked: Boolean(cb?.checked) });`,
                );

                assert.equal(
                    unavailCheckbox.disabled,
                    true,
                    "sandbox-only offer checkbox must be disabled when Gondolin is unavailable",
                );
                assert.equal(
                    unavailCheckbox.checked,
                    false,
                    "sandbox-only offer checkbox must default unchecked",
                );

                await clickButtonIn(pageB, ".peer-subview", "Back");

                // 2. Enable fake Gondolin on B, refresh, create Orchestrate sandbox-only pairing offer.
                gondolin.driver.installedFlag = true;
                await pageB.evaluate(`
                    const adv = document.querySelector('[data-peer-machines-advanced="true"]');
                    if (adv && !adv.open) adv.open = true;
                `);
                await clickButtonIn(pageB, ".machines-sheet", "Refresh");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-sandbox-availability="available"]') !== null)`,
                        ),
                    "B Machines shows sandbox availability available after enabling fake Gondolin",
                    10_000,
                );

                await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-offer-advanced="true"]') !== null)`,
                        ),
                    "B offer form reopened",
                    10_000,
                );
                await pageB.evaluate(`
                    const adv = document.querySelector('[data-peer-offer-advanced="true"]');
                    if (adv && !adv.open) adv.open = true;
                `);

                // Select Orchestrate preset and enable sandbox-only mode.
                await clickButtonIn(pageB, ".peer-preset-grid", "Orchestrate");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const cb = document.querySelector('[data-peer-offer-sandbox-only="true"]');
                             return JSON.stringify(Boolean(cb && !cb.disabled));`,
                        ),
                    "sandbox-only checkbox enabled on B offer form",
                    5_000,
                );

                await pageB.evaluate(`
                    const ep = document.querySelector('.peer-subview input[inputmode="url"]');
                    if (ep) {
                        ep.value = ${JSON.stringify(nodeB.base)};
                        ep.dispatchEvent(new Event("input", { bubbles: true }));
                    }
                    const sboxCb = document.querySelector('[data-peer-offer-sandbox-only="true"]');
                    if (sboxCb && !sboxCb.checked) {
                        sboxCb.click();
                    }
                    for (const label of document.querySelectorAll(".peer-subview label")) {
                        const cb = label.querySelector("input[type='checkbox']");
                        if (!cb || cb.disabled) continue;
                        if ((label.textContent || "").includes(${JSON.stringify(ALLOWED_MODEL)}) && !cb.checked) {
                            cb.click();
                        }
                    }
                `);

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(Boolean(document.querySelector('[data-peer-offer-sandbox-only="true"]')?.checked))`,
                        ),
                    "sandbox-only checkbox checked on B offer form",
                    5_000,
                );

                // Verify NO host folder picker and NO sandboxId input appear in sandbox-only offer form.
                const offerFormAudit = await inPage<{
                    hasFolderPicker: boolean;
                    hasSandboxIdInput: boolean;
                }>(
                    pageB,
                    `const form = document.querySelector(".peer-subview form");
                     const text = form?.textContent || "";
                     const hasInlinePathInput = Boolean(form?.querySelector('input[placeholder*="/absolute/local/path"]'));
                     const hasSecretFolderRow = [...(form?.querySelectorAll("label") ?? [])].some((l) => (l.textContent || "").includes("SecretHost"));
                     const hasSandboxIdInput = [...(form?.querySelectorAll("input, select") ?? [])].some((el) => {
                         const sig = [el.getAttribute("name"), el.getAttribute("placeholder"), el.getAttribute("aria-label")].filter(Boolean).join(" ").toLowerCase();
                         return sig.includes("sandboxid") || sig.includes("sandbox id");
                     });
                     return JSON.stringify({
                         hasFolderPicker: hasInlinePathInput || hasSecretFolderRow || text.includes("Starting folders"),
                         hasSandboxIdInput,
                     });`,
                );

                assert.equal(
                    offerFormAudit.hasFolderPicker,
                    false,
                    "sandbox-only offer form must not show host folder picker",
                );
                assert.equal(
                    offerFormAudit.hasSandboxIdInput,
                    false,
                    "sandbox-only offer form must not allow picking a sandbox ID",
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

                assert.ok(pairingString.startsWith("pocket-pair-v1:"));

                // 3. A connects via Machines -> B confirms fingerprint in place -> A auto-verifies Ready + sandbox-only badge.
                await openMachinesViaMenu(pageA);
                await clickButtonIn(pageA, ".machines-sheet", "Connect to a Pi Pocket");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector(".peer-subview textarea") !== null)`,
                        ),
                    "pair textarea visible on A",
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
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const card = document.querySelector("[data-incoming-link]");
                             return JSON.stringify(Boolean(card && card.querySelector('[data-peer-sandbox-only="true"]')));`,
                        ),
                    "B incoming card shows sandbox-only pill after confirmation",
                    10_000,
                );

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const card = document.querySelector(".machines-sheet [data-peer-link]");
                             const ready = card?.querySelector(".state-ready") !== null || (card?.textContent || "").includes("Ready");
                             const badge = card?.querySelector('[data-peer-sandbox-only="true"]') !== null;
                             return JSON.stringify(Boolean(card && ready && badge));`,
                        ),
                    "A outgoing card shows sandbox-only pill and Ready state",
                    15_000,
                );

                const linkId = await inPage<string>(
                    pageA,
                    `return JSON.stringify(document.querySelector(".machines-sheet [data-peer-link]")?.getAttribute("data-peer-link") || "")`,
                );

                assert.ok(linkId.length > 0, "expected outgoing linkId on A");

                // 4. A opens Start session sheet -> verifies sandbox-only banner, zero folder/worktree/sandboxId controls -> submits.
                await clickButtonIn(
                    pageA,
                    `.machines-sheet [data-peer-link="${linkId}"]`,
                    "Start session",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(
                                document.querySelector(".peer-start-sheet [data-peer-start-sandbox-only='true']") !== null &&
                                document.querySelector(".peer-start-sheet textarea") !== null
                            )`,
                        ),
                    "PeerStartSheet displays sandbox-only banner and loaded message form",
                    15_000,
                );

                const startSheetAudit = await inPage<{
                    hasSandboxBanner: boolean;
                    hasUnavailableBanner: boolean;
                    hasFolderSelect: boolean;
                    hasWorktreeCheckbox: boolean;
                    hasSandboxIdInput: boolean;
                }>(
                    pageA,
                    `const sheet = document.querySelector(".peer-start-sheet");
                     const selects = [...(sheet?.querySelectorAll("select") ?? [])];
                     const hasFolderSelect = selects.some((sel) => {
                         const labelText = (sel.closest("label")?.textContent || "").toLowerCase();
                         const hasSecretOption = [...sel.options].some((o) => o.value === "SecretHost" || o.textContent.includes("SecretHost"));
                         return labelText.includes("folder") || hasSecretOption;
                     });
                     const hasSandboxIdInput = [...(sheet?.querySelectorAll("input, select") ?? [])].some((el) => {
                         const sig = [el.getAttribute("name"), el.getAttribute("placeholder"), el.getAttribute("aria-label")].filter(Boolean).join(" ").toLowerCase();
                         return sig.includes("sandboxid") || sig.includes("sandbox id");
                     });
                     return JSON.stringify({
                         hasSandboxBanner: Boolean(sheet?.querySelector('[data-peer-start-sandbox-only="true"]')),
                         hasUnavailableBanner: Boolean(sheet?.querySelector('[data-peer-start-sandbox-unavailable="true"]')),
                         hasFolderSelect,
                         hasWorktreeCheckbox: Boolean(sheet?.querySelector('[data-peer-start-worktree="true"]')),
                         hasSandboxIdInput,
                     });`,
                );

                assert.equal(startSheetAudit.hasSandboxBanner, true);
                assert.equal(startSheetAudit.hasUnavailableBanner, false);
                assert.equal(
                    startSheetAudit.hasFolderSelect,
                    false,
                    "sandbox-only PeerStartSheet must NOT render a folder label <select>",
                );
                assert.equal(
                    startSheetAudit.hasWorktreeCheckbox,
                    false,
                    "sandbox-only PeerStartSheet must NOT render a worktree checkbox",
                );
                assert.equal(
                    startSheetAudit.hasSandboxIdInput,
                    false,
                    "sandbox-only PeerStartSheet must NOT render a sandbox ID input",
                );

                await pageA.evaluate(`
                    const ta = document.querySelector(".peer-start-sheet textarea");
                    ta.value = "RUN_SANDBOX_TOOL";
                    ta.dispatchEvent(new Event("input", { bubbles: true }));
                `);
                await clickButtonIn(pageA, ".peer-start-sheet", "Start session");

                // 5. Verify relayed PeerSessionView shows [data-peer-sandboxed="true"] and assistant output.
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const view = document.querySelector('[data-part="peer-session-view"]');
                             const badge = view?.querySelector('[data-peer-sandboxed="true"]') || view?.matches('[data-peer-sandboxed="true"]');
                             return JSON.stringify(Boolean(view && badge && (view.textContent || "").includes("Sandbox UI run complete.")));`,
                        ),
                    "PeerSessionView renders sandboxed badge and assistant completion output",
                    20_000,
                );

                // Verify execution ran inside fake Gondolin VM (NOT host) and sandbox stays hidden from B's owner list.
                const bindings = gondolin.adapter.listForLink(linkId);

                assert.equal(bindings.length, 1, "expected exactly 1 peer sandbox binding on B");
                assert.equal(bindings[0]!.state, "bound");
                assert.equal(bindings[0]!.networkMode, "off");

                const internalSandboxId = bindings[0]!.sandboxId;
                const fakeVm = gondolin.driver.vms.get(internalSandboxId);

                assert.ok(fakeVm, "expected fake Gondolin VM to start for tool execution");
                assert.ok(
                    fakeVm.executedCommands.some((cmd) => cmd.includes("echo hello-from-fake-vm")),
                    "expected bash command to run inside fake Gondolin VM, not host",
                );
                assert.equal(
                    gondolin.manager.list().some((entry) => entry.id === internalSandboxId),
                    false,
                    "peer-managed sandbox must stay hidden from B owner sandbox list",
                );

                // Verify A's sidebar relayed session row also carries [data-peer-sandboxed="true"].
                const remoteSessionId = bindings[0]!.sessionId!;

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const row = document.querySelector(${JSON.stringify(`[data-peer-session="${remoteSessionId}"]`)});
                             if (!row) return JSON.stringify(false);
                             return JSON.stringify(row.matches('[data-peer-sandboxed="true"]') || row.querySelector('[data-peer-sandboxed="true"]') !== null);`,
                        ),
                    "relayed session row shows sandboxed badge",
                    10_000,
                );

                // Verify ZERO internal sandboxId leaks and ZERO B host path leaks in A's DOM.
                const domAudit = await inPage<{
                    leakedSandboxId: boolean;
                    leakedHostDir: boolean;
                    leakedDataB: boolean;
                    leakedSandboxScheme: boolean;
                    errors: string[];
                    foreignFetches: string[];
                }>(
                    pageA,
                    `const fullDom = (document.documentElement.innerHTML || "") + "\\n" + (document.body.textContent || "");
                     return JSON.stringify({
                         leakedSandboxId: fullDom.includes(${JSON.stringify(internalSandboxId)}),
                         leakedHostDir: fullDom.includes("secret-host-workspace"),
                         leakedDataB: fullDom.includes(${JSON.stringify(join(sandboxDir, "b-data"))}),
                         leakedSandboxScheme: fullDom.includes("gondolin://"),
                         errors: window.__sboxUiErrors || [],
                         foreignFetches: window.__sboxForeignFetches || [],
                     });`,
                );

                assert.equal(
                    domAudit.leakedSandboxId,
                    false,
                    "internal B sandboxId must never appear in A DOM",
                );
                assert.equal(
                    domAudit.leakedHostDir,
                    false,
                    "B host workspace path must never appear in A DOM",
                );
                assert.equal(
                    domAudit.leakedDataB,
                    false,
                    "B dataDir path must never appear in A DOM",
                );
                assert.equal(
                    domAudit.leakedSandboxScheme,
                    false,
                    "gondolin:// URI must never leak into A DOM",
                );
                assert.deepEqual(domAudit.errors, [], "no unhandled browser errors on A");
                assert.deepEqual(
                    domAudit.foreignFetches,
                    [],
                    "no direct browser fetches to peer B",
                );

                // 6. Scenario 2 — Guest browser workflow: owner-only Peers isolation preserved in Chromium.
                const guest = nodeA.app.config.addUser("Guest Sandbox Checker", "guest");
                const pageGuest = await browsers.open(3);

                await pageGuest.setViewport(DESKTOP);
                await pageGuest.navigate(
                    `${nodeA.base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent("/")}`,
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageGuest,
                            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                        ),
                    "guest browser page loaded",
                    15_000,
                );
                await pageGuest.click({ selector: '[aria-label="Menu"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageGuest,
                            `return JSON.stringify(document.querySelector(".nav-menu") !== null)`,
                        ),
                    "guest navigation menu opened",
                    10_000,
                );

                const guestCheck = await inPage<{
                    hasMachinesMenu: boolean;
                    hasPeerGroups: boolean;
                    hasPeerSessions: boolean;
                    hasSandboxedBadges: boolean;
                    leakedSandboxId: boolean;
                    peersApiStatus: number;
                    relayStartStatus: number;
                }>(
                    pageGuest,
                    `const hasMachinesMenu = [...document.querySelectorAll(".nav-menu button")].some((b) => (b.textContent || "").includes("Machines"));
                     const hasPeerGroups = document.querySelector('[data-peer-group]') !== null;
                     const hasPeerSessions = document.querySelector('[data-peer-session]') !== null;
                     const hasSandboxedBadges = document.querySelector('[data-peer-sandboxed="true"], [data-peer-sandbox-only="true"]') !== null;
                     const leakedSandboxId = (document.body.textContent || "").includes(${JSON.stringify(internalSandboxId)});
                     const overviewRes = await fetch("/api/peers", { headers: { "X-Pocket": "1" } });
                     const startRes = await fetch(${JSON.stringify(`/api/peers/outgoing/${linkId}/sessions`)}, {
                         method: "POST",
                         headers: { "X-Pocket": "1", "Content-Type": "application/json" },
                         body: JSON.stringify({
                             operationKey: "guest-browser-start-0001",
                             sandbox: true,
                             model: ${JSON.stringify(ALLOWED_MODEL)},
                             message: "guest cannot start sandbox session",
                         }),
                     });
                     return JSON.stringify({
                         hasMachinesMenu,
                         hasPeerGroups,
                         hasPeerSessions,
                         hasSandboxedBadges,
                         leakedSandboxId,
                         peersApiStatus: overviewRes.status,
                         relayStartStatus: startRes.status,
                     });`,
                );

                assert.equal(guestCheck.hasMachinesMenu, false, "Guest must NOT see Machines menu");
                assert.equal(guestCheck.hasPeerGroups, false, "Guest must NOT see peer groups");
                assert.equal(
                    guestCheck.hasPeerSessions,
                    false,
                    "Guest must NOT see relayed peer sandbox sessions",
                );
                assert.equal(
                    guestCheck.hasSandboxedBadges,
                    false,
                    "Guest must NOT see peer sandbox badges",
                );
                assert.equal(
                    guestCheck.leakedSandboxId,
                    false,
                    "Guest DOM must NOT contain internal sandboxId",
                );
                assert.equal(guestCheck.peersApiStatus, 403, "Guest /api/peers must return 403");
                assert.equal(
                    guestCheck.relayStartStatus,
                    403,
                    "Guest relay session start must return 403",
                );
            } finally {
                await releaseBag(bag);
            }
        },
    );

    test(
        "normal host-folder grant unaffected, monotonic narrowing normal -> sandboxOnly (locked & hides pre-narrowing host session), and unavailable peer UI when Gondolin turns off",
        { skip: skipReason, timeout: 60_000 },
        async () => {
            const bag = makeBag();

            try {
                const sandboxDir = mkdtempSync(join(root, "peer-sbox-ui-2-"));

                bag.tempDirs.push(sandboxDir);

                const hostRepoDir = join(sandboxDir, "normal-host-folder");

                mkdirSync(hostRepoDir, { recursive: true });

                const nodeA = await openNode(bag, {
                    dataDir: join(sandboxDir, "a-data"),
                    cwd: join(sandboxDir, "a-cwd"),
                    displayName: "Home Narrow UI A",
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandboxDir, "b-data"),
                    cwd: join(sandboxDir, "b-cwd"),
                    displayName: "Peer Narrow UI B",
                    peerFolderBindings: { HostRepo: hostRepoDir },
                    script: (ctx) => {
                        const { text } = lastText(ctx as never);

                        if (text.includes("RUN_NORMAL_HOST")) {
                            return fauxAssistantMessage([fauxText("Normal host run complete.")]);
                        }

                        return fauxAssistantMessage([fauxText("narrow-ui-ok")]);
                    },
                });

                nodeA.app.enablePeers();
                nodeB.app.enablePeers();
                await nodeB.app.setPeerFolderBindings({ HostRepo: hostRepoDir });

                const gondolin = attachFakeGondolin(nodeB.app, bag, join(sandboxDir, "b-data"));

                gondolin.driver.installedFlag = true;
                await nodeB.app.refreshPeerSandboxAvailability();

                // Pair a normal (non-sandboxOnly) Drive link between A and B.
                const offer = nodeB.app.peerService()!.createPairingOffer({
                    endpoint: nodeB.base,
                    ceiling: ceilingFromPreset("drive", {
                        folders: ["HostRepo"],
                        models: [ALLOWED_MODEL],
                    }),
                    folderBindings: { HostRepo: hostRepoDir },
                });
                const paired = await nodeA.app.peerClient().pair({
                    pairingString: offer.pairingString,
                });
                const pending = nodeB.app
                    .peerService()!
                    .listPendingConfirmations()
                    .find((entry) => entry.linkId === paired.link.linkId);

                assert.ok(pending, "expected pending confirmation on B");
                nodeB.app
                    .peerService()!
                    .confirmPendingPairing(pending.linkId, pending.callerFingerprint);
                await nodeA.app.peerClient().probe(paired.link.linkId);

                const linkId = paired.link.linkId;
                const localSessionA = await nodeA.app.commands.createSession(owner(nodeA.app), {
                    cwd: join(sandboxDir, "a-cwd"),
                    title: "Local Narrow Home",
                });

                const browserDir = mkdtempSync(join(root, "peer-sbox-ui-browser-2-"));

                bag.tempDirs.push(browserDir);

                const browsers = new Browsers({
                    dataDir: browserDir,
                    load: async () => undefined,
                    save: () => {},
                });

                bag.browsers.push(browsers);

                const pageA = await browsers.open(1);
                const pageB = await browsers.open(2);

                await pageA.setViewport(DESKTOP);
                await pageB.setViewport(DESKTOP);

                await pageA.navigate(
                    `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent(`/s/${localSessionA.id}`)}`,
                );
                await pageB.navigate(
                    `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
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

                // 1. Normal host-folder start via PeerStartSheet works unaffected.
                await openMachinesViaMenu(pageA);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector(${JSON.stringify(`.machines-sheet [data-peer-link="${linkId}"]`)}) !== null)`,
                        ),
                    "normal outgoing link card visible on A",
                    10_000,
                );
                await clickButtonIn(
                    pageA,
                    `.machines-sheet [data-peer-link="${linkId}"]`,
                    "Start session",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const sheet = document.querySelector(".peer-start-sheet");
                             const defaults = sheet?.querySelector('[data-peer-start-defaults="true"]');
                             return JSON.stringify(Boolean(sheet && defaults && (defaults.textContent || "").includes("HostRepo")));`,
                        ),
                    "normal PeerStartSheet shows HostRepo default folder",
                    15_000,
                );

                const normalSheetHasSandboxBanner = await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('.peer-start-sheet [data-peer-start-sandbox-only="true"]') !== null)`,
                );

                assert.equal(
                    normalSheetHasSandboxBanner,
                    false,
                    "normal link PeerStartSheet must NOT show sandbox-only banner",
                );

                await pageA.evaluate(`
                    const ta = document.querySelector(".peer-start-sheet textarea");
                    ta.value = "RUN_NORMAL_HOST";
                    ta.dispatchEvent(new Event("input", { bubbles: true }));
                `);
                await clickButtonIn(pageA, ".peer-start-sheet", "Start session");

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const view = document.querySelector('[data-part="peer-session-view"]');
                             return JSON.stringify(Boolean(view && (view.textContent || "").includes("Normal host run complete.")));`,
                        ),
                    "normal host session completed in PeerSessionView",
                    20_000,
                );

                assert.equal(
                    gondolin.driver.startedSpecs.length,
                    0,
                    "normal host-folder session must NOT invoke Gondolin VM",
                );
                assert.equal(nodeB.app.sessions().length, 1);

                const hostSessionId = nodeB.app.sessions()[0]!.id;

                assert.equal(
                    nodeB.app.sessionMeta(hostSessionId as unknown as ConversationId)?.peerSandbox,
                    undefined,
                );

                // Verify the pre-narrowing host session is visible in A's relayed sidebar before narrowing.
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector(${JSON.stringify(`[data-peer-session="${hostSessionId}"]`)}) !== null)`,
                        ),
                    "pre-narrowing host session visible in A sidebar",
                    10_000,
                );

                // 2. B owner narrows normal -> sandboxOnly via PeerNarrowView.
                await openMachinesViaMenu(pageB);
                await clickButtonIn(
                    pageB,
                    `[data-incoming-link="${linkId}"]`,
                    "Narrow permissions",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-narrow-sandbox-control="true"]') !== null && document.querySelector('[data-peer-narrow-sandbox-only="true"]') !== null)`,
                        ),
                    "PeerNarrowView sandbox-only checkbox visible",
                    10_000,
                );
                await pageB.evaluate(`
                    const cb = document.querySelector('[data-peer-narrow-sandbox-only="true"]');
                    if (cb && !cb.checked) cb.click();
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(Boolean(document.querySelector('[data-peer-narrow-sandbox-only="true"]')?.checked))`,
                        ),
                    "PeerNarrowView sandbox-only checkbox checked",
                    5_000,
                );
                await clickButtonIn(pageB, ".peer-subview", "Apply narrowed ceiling");

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const card = document.querySelector(${JSON.stringify(`[data-incoming-link="${linkId}"]`)});
                             return JSON.stringify(Boolean(card && card.querySelector('[data-peer-sandbox-only="true"]')));`,
                        ),
                    "B incoming card shows sandbox-only badge after narrowing",
                    10_000,
                );

                assert.equal(
                    nodeB.app.peerService()!.getIncomingLink(linkId)?.ceiling.sandboxOnly,
                    true,
                    "B ceiling must be narrowed to sandboxOnly: true",
                );

                // Reopen Narrow permissions and verify sandbox-only is locked (cannot widen back).
                await clickButtonIn(
                    pageB,
                    `[data-incoming-link="${linkId}"]`,
                    "Narrow permissions",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-narrow-sandbox-locked="true"]') !== null)`,
                        ),
                    "PeerNarrowView shows sandbox-only locked notice on reopen",
                    10_000,
                );

                const lockedState = await inPage<{ hasCheckbox: boolean; disabled: boolean }>(
                    pageB,
                    `const cb = document.querySelector('[data-peer-narrow-sandbox-only="true"]');
                     return JSON.stringify({ hasCheckbox: cb !== null, disabled: Boolean(cb?.disabled) });`,
                );

                assert.ok(
                    !lockedState.hasCheckbox || lockedState.disabled,
                    "sandbox-only link must not offer an enabled toggle to widen back to host folders",
                );

                // 3. After narrowing, A no longer sees the pre-narrowing host session in relayed list,
                //    while B's local owner retains local access.
                await pageA.navigate(`${nodeA.base}/s/${localSessionA.id}`);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                        ),
                    "pageA reloaded to local session",
                    10_000,
                );
                await openMachinesViaMenu(pageA);
                await clickButtonIn(
                    pageA,
                    `.machines-sheet [data-peer-link="${linkId}"]`,
                    "Details",
                );
                await clickButtonIn(
                    pageA,
                    `.machines-sheet [data-peer-link="${linkId}"]`,
                    "Check connection",
                );

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector(${JSON.stringify(`[data-peer-session="${hostSessionId}"]`)}) === null)`,
                        ),
                    "pre-narrowing host session hidden from A relayed session list",
                    15_000,
                );

                const listedAfterNarrow = await nodeA.app.peerClient().listSessions(linkId);

                assert.equal(
                    listedAfterNarrow.sessions.some((s) => s.id === hostSessionId),
                    false,
                    "pre-narrowing host session must be filtered out of peer session list",
                );
                assert.equal(
                    nodeB.app.sessions().some((s) => s.id === hostSessionId),
                    true,
                    "B local owner must retain access to pre-narrowing host session",
                );

                // 4. Pair a sandbox-only link while Gondolin is ready, then flip Gondolin unavailable
                //    on B and re-probe on A -> unavailable notice & Start session disabled/unavailable.
                const sandboxOffer = nodeB.app.peerService()!.createPairingOffer({
                    endpoint: nodeB.base,
                    ceiling: ceilingFromPreset("orchestrate", {
                        folders: [],
                        models: [ALLOWED_MODEL],
                        sandboxOnly: true,
                    }),
                });
                const pairedSandbox = await nodeA.app.peerClient().pair({
                    pairingString: sandboxOffer.pairingString,
                });
                const pendingSandbox = nodeB.app
                    .peerService()!
                    .listPendingConfirmations()
                    .find((entry) => entry.linkId === pairedSandbox.link.linkId);

                assert.ok(pendingSandbox, "expected pending sandbox-only confirmation on B");
                nodeB.app
                    .peerService()!
                    .confirmPendingPairing(pendingSandbox.linkId, pendingSandbox.callerFingerprint);
                await nodeA.app.peerClient().probe(pairedSandbox.link.linkId);

                const sandboxLinkId = pairedSandbox.link.linkId;

                await pageA.evaluate(`
                    const adv = document.querySelector('[data-peer-machines-advanced="true"]');
                    if (adv && !adv.open) adv.open = true;
                `);
                await clickButtonIn(pageA, '[data-peer-machines-advanced="true"]', "Refresh");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const card = document.querySelector(${JSON.stringify(`.machines-sheet [data-peer-link="${sandboxLinkId}"]`)});
                             return JSON.stringify(Boolean(card && card.querySelector('[data-peer-sandbox-only="true"]')));`,
                        ),
                    "A Machines card shows sandbox-only badge before Gondolin becomes unavailable",
                    10_000,
                );

                gondolin.driver.installedFlag = false;
                await clickButtonIn(
                    pageA,
                    `.machines-sheet [data-peer-link="${sandboxLinkId}"]`,
                    "Details",
                );
                await clickButtonIn(
                    pageA,
                    `.machines-sheet [data-peer-link="${sandboxLinkId}"]`,
                    "Check connection",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const card = document.querySelector(${JSON.stringify(`.machines-sheet [data-peer-link="${sandboxLinkId}"]`)});
                             return JSON.stringify(Boolean(card && card.querySelector('[data-peer-sandbox-unavailable="true"]')));`,
                        ),
                    "A Machines card shows sandbox-unavailable notice after Gondolin turns off on B",
                    15_000,
                );

                const startDisabledState = await inPage<{
                    hasStartButton: boolean;
                    startButtonDisabled: boolean;
                }>(
                    pageA,
                    `const card = document.querySelector(${JSON.stringify(`.machines-sheet [data-peer-link="${sandboxLinkId}"]`)});
                     const btn = [...(card?.querySelectorAll("button") ?? [])].find((b) => (b.textContent || "").includes("Start session"));
                     return JSON.stringify({
                         hasStartButton: Boolean(btn),
                         startButtonDisabled: Boolean(btn?.disabled),
                     });`,
                );

                assert.ok(
                    !startDisabledState.hasStartButton || startDisabledState.startButtonDisabled,
                    "Start session must be disabled or hidden when sandbox-only peer lacks Gondolin availability",
                );
            } finally {
                await releaseBag(bag);
            }
        },
    );
});
