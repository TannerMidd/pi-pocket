// Pure Chromium page, login, navigation, and instrumentation helpers for UI tests.
// Side-effect free on import: exports pure functions only, with no module-level state.
import assert from "node:assert/strict";
import { Browsers } from "../src/server/browser.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import type { Viewport } from "../src/server/browser/viewport.ts";

async function until(
    check: () => Promise<boolean> | boolean,
    what: string,
    timeoutMs = 10_000,
): Promise<void> {
    const started = Date.now();

    while (!(await check())) {
        if (Date.now() - started > timeoutMs) {
            throw new Error(`Timed out waiting for ${what}`);
        }

        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

export interface OpenAuthedPageOptions {
    readonly id?: number;
    readonly base: string;
    readonly token: string;
    readonly next?: string;
    readonly viewport?: Viewport;
    /**
     * Ready check after navigating to `/login`:
     * - `"menu"` (default): waits for `[aria-label="Menu"]`
     * - `"app"`: waits for `[aria-label="Menu"]` or `[data-nav="account"]`
     * - `"none"`: skips waiting so caller can run a bespoke readiness assertion
     */
    readonly waitFor?: "menu" | "app" | "none";
    readonly waitLabel?: string;
    readonly timeoutMs?: number;
}

export interface OpenMachinesViaMenuOptions {
    /** Selector to wait for once the Machines sheet opens. Defaults to `'[data-part="peers-section"]'`. */
    readonly waitForSelector?: string;
    /** Label used in `until()` timeout errors. */
    readonly waitForLabel?: string;
    /** Fall back to `[data-nav="account"]` when `[aria-label="Menu"]` is absent (desktop layout). Defaults to `true`. */
    readonly allowAccountNavFallback?: boolean;
    readonly timeoutMs?: number;
}

export interface ClickButtonInOptions {
    /**
     * When `true` (default), matches `b.textContent.trim() === label`.
     * When `false`, matches `b.textContent.includes(label)`.
     */
    readonly exact?: boolean;
    readonly timeoutMs?: number;
}

export async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

export function createDisposableBrowsers(dataDir: string): Browsers {
    return new Browsers({
        dataDir,
        load: async () => undefined,
        save: () => {},
    });
}

export async function waitForAppLoaded(
    page: BrowserPage,
    label = "app loaded",
    timeoutMs = 15_000,
): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(
                    document.querySelector('[aria-label="Menu"]') !== null ||
                    document.querySelector('[data-nav="account"]') !== null
                )`,
            ),
        label,
        timeoutMs,
    );
}

export async function waitForMenuButton(
    page: BrowserPage,
    label = "app Menu button to load",
    timeoutMs = 20_000,
): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
            ),
        label,
        timeoutMs,
    );
}

export async function openAuthedPage(
    browsers: Browsers,
    options: OpenAuthedPageOptions,
): Promise<BrowserPage> {
    const page = await browsers.open(options.id ?? 1);

    if (options.viewport !== undefined) {
        await page.setViewport(options.viewport);
    }

    const next = options.next ?? "/";

    await page.navigate(
        `${options.base}/login?token=${encodeURIComponent(options.token)}&next=${encodeURIComponent(next)}`,
    );

    const waitFor = options.waitFor ?? "menu";

    if (waitFor === "app") {
        await waitForAppLoaded(page, options.waitLabel, options.timeoutMs);
    } else if (waitFor === "menu") {
        await waitForMenuButton(page, options.waitLabel, options.timeoutMs);
    }

    return page;
}

export async function openMachinesViaMenu(
    page: BrowserPage,
    options: OpenMachinesViaMenuOptions = {},
): Promise<void> {
    const waitForSelector = options.waitForSelector ?? '[data-part="peers-section"]';
    const waitForLabel =
        options.waitForLabel ??
        (waitForSelector === ".machines-sheet"
            ? "Machines sheet visible"
            : "Machines sheet Peers section");
    const timeoutMs = options.timeoutMs ?? 10_000;

    if (options.allowAccountNavFallback !== false) {
        const hasMenuBtn = await inPage<boolean>(
            page,
            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
        );

        if (hasMenuBtn) {
            await page.click({ selector: '[aria-label="Menu"]' });
        } else {
            await page.click({ selector: '[data-nav="account"]' });
        }
    } else {
        await page.click({ selector: '[aria-label="Menu"]' });
    }

    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify([...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines")))`,
            ),
        "Machines menu row",
        timeoutMs,
    );
    await page.evaluate(`
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Machines"));
        btn.click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(${JSON.stringify(waitForSelector)}) !== null)`,
            ),
        waitForLabel,
        timeoutMs,
    );
}

export async function openMachinesSheet(page: BrowserPage, timeoutMs = 10_000): Promise<void> {
    await page.click({ selector: '[aria-label="Menu"]' });
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify([...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines")))`,
            ),
        "Machines menu row",
        timeoutMs,
    );
    await page.evaluate(`
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Machines"));
        btn.click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("SSH machines"))`,
            ),
        "Machines sheet SSH machines section",
        timeoutMs,
    );
}

export async function clickButtonIn(
    page: BrowserPage,
    rootSelector: string,
    label: string,
    options: ClickButtonInOptions = {},
): Promise<void> {
    const exact = options.exact ?? true;
    const timeoutMs = options.timeoutMs ?? (exact ? 15_000 : 10_000);
    const matchExpr = exact
        ? `b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled`
        : `b.textContent.includes(${JSON.stringify(label)}) && !b.disabled`;

    await until(
        async () =>
            await inPage<boolean>(
                page,
                `const host = document.querySelector(${JSON.stringify(rootSelector)});
                 if (!host) return JSON.stringify(false);
                 return JSON.stringify([...host.querySelectorAll("button")].some((b) => ${matchExpr}));`,
            ),
        `enabled button "${label}" inside ${rootSelector}`,
        timeoutMs,
    );

    const clicked = await inPage<boolean>(
        page,
        `const host = document.querySelector(${JSON.stringify(rootSelector)});
         if (!host) return JSON.stringify(false);
         const btn = [...host.querySelectorAll("button")].find((b) => ${matchExpr});
         if (!btn) return JSON.stringify(false);
         btn.click();
         return JSON.stringify(true);`,
    );

    assert.equal(clicked, true, `Expected enabled button "${label}" inside ${rootSelector}`);
}

export async function assertNoOverflow(
    page: BrowserPage,
    maxWidth: number,
    stepLabel: string,
): Promise<void> {
    const width = await inPage<number>(
        page,
        `return JSON.stringify(document.documentElement.scrollWidth)`,
    );

    assert.ok(width <= maxWidth, `${stepLabel} overflowed ${maxWidth}px: ${width}px`);
}

export async function installPageErrorWatch(
    page: BrowserPage,
    errorsKey = "__uiErrors",
): Promise<void> {
    await page.evaluate(`
        window[${JSON.stringify(errorsKey)}] = [];
        window.addEventListener("error", (e) => window[${JSON.stringify(errorsKey)}].push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window[${JSON.stringify(errorsKey)}].push(String(e.reason)));
    `);
}

export async function installSingleOriginGuard(
    page: BrowserPage,
    errorsKey: string,
    foreignFetchesKey: string,
): Promise<void> {
    await page.evaluate(`
        window[${JSON.stringify(errorsKey)}] = [];
        window[${JSON.stringify(foreignFetchesKey)}] = [];
        window.addEventListener("error", (e) => window[${JSON.stringify(errorsKey)}].push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window[${JSON.stringify(errorsKey)}].push(String(e.reason)));
        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input?.url ?? "";
            try {
                const resolved = new URL(url, location.origin);
                if (resolved.origin !== location.origin) {
                    window[${JSON.stringify(foreignFetchesKey)}].push(resolved.href);
                }
            } catch {}
            return origFetch(input, init);
        };
    `);
}

/** Wait past `web/back.js`'s 280 ms mobile layer-settling window before a real click. */
export async function settleMobileLayer(page: BrowserPage, ms = 330): Promise<void> {
    await page.evaluate(`await new Promise((done) => setTimeout(done, ${ms}));`);
}
