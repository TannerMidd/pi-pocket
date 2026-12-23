// The first-run walkthrough in a real browser: when it opens, the place it keeps, switches that fail or need another,
// and how it ends.
import { type App, cleanUp, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

type Copy = { app: App; server: Server; base: string };

const copies: Copy[] = [];
const profiles = new Set<Browsers>();

let fresh: Copy;
let page: BrowserPage;

/** A Pi Pocket of its own: with the profile a new install gets, or one from before the walkthrough. */
async function start(folder: string, newProfile: boolean): Promise<Copy> {
    const app = await openApp(scriptedModel(), join(root, folder), undefined, undefined, {
        newProfile,
    });
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const copy = {
        app,
        server,
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    };

    copies.push(copy);

    return copy;
}

/** A browser of its own, as cookies do not tell ports apart, signed in with `token`. A test's (`t`) ends with it. */
async function signIn(copy: Copy, token: string, t?: TestContext): Promise<BrowserPage> {
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "onboarding-")),
        load: async () => undefined,
        save: () => {},
    });

    profiles.add(browsers);
    t?.after(async () => {
        profiles.delete(browsers);
        await browsers.closeAll({ final: true });
    });

    const tab = await browsers.open(1);

    await tab.setViewport(VIEWPORTS.mobile);
    await tab.navigate(`${copy.base}/login?token=${encodeURIComponent(token)}`);
    await ready(`(await import("/store.js")).store.state.server`, tab);

    return tab;
}

const evaluate = async <T>(expression: string, tab = page): Promise<T> =>
    JSON.parse(await tab.evaluate(`JSON.stringify((await (async () => ${expression})()) ?? null)`));

const ready = (expression: string, tab = page) =>
    until(async () => {
        try {
            return (await evaluate<boolean>(`Boolean(${expression})`, tab)) === true;
        } catch {
            // The page is loading again.
            return false;
        }
    }, expression);

const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

const click = async (selector: string, tab = page) => {
    await ready(query(selector), tab);
    await tab.evaluate(`${query(selector)}.click()`);
};

const heading = (title: string, tab = page) =>
    ready(`${query("#setup-title")}?.textContent.trim() === ${JSON.stringify(title)}`, tab);
const next = () => click(".setup-foot .button:not(.ghost)");
const row = (file: string, rest = "") => `[data-file="${file}"] ${rest}`;
const isOn = (file: string, tab = page) =>
    evaluate<boolean>(`${query(row(file, ".switch"))}.ariaChecked === "true"`, tab);
const enabled = (file: string, { app } = fresh) =>
    app.loader.list().find((module) => module.file === file)?.enabled;

/** Go on until the screen named `title`. */
async function goTo(title: string): Promise<void> {
    for (let step = 0; step < 15; step++) {
        const now = await evaluate<string>(`${query("#setup-title")}.textContent.trim()`);

        if (now === title) {
            return;
        }

        await next();
        await ready(`${query("#setup-title")}.textContent.trim() !== ${JSON.stringify(now)}`);
    }

    assert.fail(`no screen named ${title}`);
}

/** Requests to `path` fail as they do with no server there, until the page loads again or `answerAgain`. */
const refuse = (path: string) =>
    page.evaluate(`
        window.realFetch ??= window.fetch;
        window.fetch = (url, init) =>
            init?.method === "POST" && String(url).endsWith(${JSON.stringify(path)})
                ? Promise.reject(new TypeError("Failed to fetch"))
                : window.realFetch(url, init);
    `);
const answerAgain = () => page.evaluate(`window.fetch = window.realFetch`);

before(async () => {
    if (real.skip) {
        return;
    }

    fresh = await start("fresh", true);
    page = await signIn(fresh, fresh.app.config.ownerToken);
});

after(async () => {
    try {
        await Promise.all([...profiles].map((browsers) => browsers.closeAll({ final: true })));
    } finally {
        for (const { app, server } of copies) {
            server.closeAllConnections();
            server.close();
            await app.close();
        }

        cleanUp();
    }
});

test("it opens for the owner of a new profile, and never for a guest", real, async (t) => {
    await heading("Welcome to Pi Pocket");

    const guest = await signIn(fresh, fresh.app.config.addUser("Guest", "guest").token, t);

    await ready(query(".home-list"), guest);
    assert.equal(await evaluate(`${query(".setup")} === null`, guest), true);
    // Asked for by hand, it is still the owner's alone.
    await guest.evaluate(`(await import("/onboarding.js")).openWalkthrough()`);
    assert.equal(await evaluate(`${query(".setup")} === null`, guest), true);
});

test("it never opens by itself on a profile from before it", real, async (t) => {
    const old = await start("old", false);
    const tab = await signIn(old, old.app.config.ownerToken, t);

    await ready(query(".home-list"), tab);
    assert.equal(await evaluate(`${query(".setup")} === null`, tab), true);
});

test("everything starts off but the update check, and a reload keeps the place", real, async () => {
    await goTo("Tools & system");
    await ready(query(row("updates.ts")));
    assert.equal(await isOn("updates.ts"), true);
    assert.equal(await evaluate(`${query(row("prompt.ts"))} === null`), true);
    assert.equal(
        await evaluate(`document.querySelectorAll('.setup [aria-checked="true"]').length`),
        1,
    );

    await page.reload();
    await heading("Tools & system");
    // Back, the browser's own, goes one screen back in the walkthrough.
    await page.evaluate(`document.querySelector(".setup-head .icon-button").click()`);
    await heading("Creation & display");
});

test("a switch acts at once, and one that fails goes back and says why", real, async () => {
    await page.evaluate(`document.querySelector(".setup-head .icon-button").click()`);
    await heading("Workspace");
    await click(row("memory.ts", ".switch"));
    await until(() => enabled("memory.ts") === true, "Memory on");

    await refuse("/extensions/plan.ts");
    await click(row("plan.ts", ".switch"));
    await ready(query(row("plan.ts", '[role="alert"]')));
    assert.match(
        await evaluate<string>(`${query(row("plan.ts", '[role="alert"]'))}.textContent`),
        /Plan mode is still off\. Cannot reach the server/,
    );
    assert.equal(await isOn("plan.ts"), false);
    assert.equal(enabled("plan.ts"), false);

    await answerAgain();
    await click(row("plan.ts", ".switch"));
    await until(() => enabled("plan.ts") === true, "Plan mode on");
    await ready(`!${query(row("plan.ts", '[role="alert"]'))}`);
});

test("a feature says what it needs, and never turns that on by itself", real, async () => {
    await page.evaluate(`document.querySelector(".setup-head .icon-button").click()`);
    await heading("Communication");
    await ready(query(row("relay-triage.ts", ".setup-feature-need")));

    await click(row("relay-triage.ts", ".switch"));
    await until(() => enabled("relay-triage.ts") === true, "Relay triage on");
    await ready(query(row("relay-triage.ts", ".setup-need")));
    assert.match(
        await evaluate<string>(`${query(row("relay-triage.ts", ".setup-need"))}.textContent`),
        /does nothing without Relay/,
    );
    assert.equal(enabled("pocket-relay.ts"), false);

    await click(row("relay-triage.ts", ".setup-need .button"));
    await until(() => enabled("pocket-relay.ts") === true, "Relay on");
    await ready(`!${query(row("relay-triage.ts", ".setup-need"))}`);
    assert.equal(await isOn("pocket-relay.ts"), true);
});

test("Claude subscription billing asks before it turns on", real, async () => {
    const file = "anthropic-subscription.ts";

    await goTo("Tools & system");
    await click(row(file, ".switch"));
    await ready(query(row(file, '[role="alertdialog"]')));
    assert.equal(await evaluate(`document.activeElement.textContent.trim()`), "Not now");
    assert.equal(enabled(file), false);
    await page.evaluate(`document.activeElement.click()`);
    await ready(`!${query(row(file, '[role="alertdialog"]'))}`);
    assert.equal(enabled(file), false);
});

test(
    "finishing saves it, says so when it cannot, and closes it in the owner's other tabs",
    real,
    async (t) => {
        const other = await signIn(fresh, fresh.app.config.ownerToken, t);

        await heading("Welcome to Pi Pocket", other);
        await goTo("All set");
        assert.match(await evaluate<string>(`${query(".setup-summary")}.textContent`), /Memory/);

        await refuse("/onboarding");
        await next();
        await ready(query('.setup-foot [role="alert"]'));
        assert.equal(fresh.app.config.onboarding, "pending");

        await answerAgain();
        await next();
        await ready(`!${query(".setup")} && ${query(".home-list")}`);
        assert.equal(fresh.app.config.onboarding, "done");
        await ready(`!${query(".setup")}`, other);

        await page.reload();
        await ready(query(".home-list"));
        assert.equal(await evaluate(`${query(".setup")} === null`), true);
    },
);

test(
    "the menu opens it again, with the choices made, and a reload keeps it open",
    real,
    async () => {
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "menu" })`);
        await ready(query(".menu-row"));
        await page.evaluate(
            `[...document.querySelectorAll(".menu-row")].find((each) => each.textContent.includes("Set up features")).click()`,
        );
        await heading("Set up features");
        await goTo("Workspace");
        await ready(query(row("memory.ts")));
        assert.equal(await isOn("memory.ts"), true);

        await page.reload();
        await heading("Workspace");
        await click(".setup-skip");
        await ready(`!${query(".setup")} && ${query(".home-list")}`);
        await page.reload();
        await ready(query(".home-list"));
        assert.equal(await evaluate(`${query(".setup")} === null`), true);
    },
);

test("skipping at the start leaves it bare, for good", real, async (t) => {
    const bare = await start("bare", true);
    const tab = await signIn(bare, bare.app.config.ownerToken, t);

    await click(".setup-foot .button.ghost", tab);
    await ready(`!${query(".setup")} && ${query(".home-list")}`, tab);
    assert.equal(bare.app.config.onboarding, "done");
    assert.deepEqual(
        bare.app.loader
            .list()
            .filter((module) => module.enabled && !module.required)
            .map((module) => module.file),
        ["updates.ts"],
    );
});
