// The first-run walkthrough in a real browser: when it opens, the place it keeps, switches that fail or need another,
// and how it ends.
import { type App, cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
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
const browsers = new Browsers({
    dataDir: join(root, "browser"),
    load: async () => undefined,
    save: () => {},
});

let tabs = 0;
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

/** A tab with cookies of its own (each id has them), signed in with `token`. */
async function signIn(copy: Copy, token: string): Promise<BrowserPage> {
    const tab = await browsers.open(++tabs);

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

const text = (selector: string) => evaluate<string>(`${query(selector)}?.textContent ?? ""`);
const turn = (file: string, on: boolean) =>
    fresh.app.setExtensionEnabled(owner(fresh.app), file, on);

/** Loaded afresh, not by a reload: that would race with the history entries of what just closed (`back.js`). */
const loadAfresh = () => page.navigate(new URL("/", page.url).href);

/** The page loaded afresh at one step, which it keeps. */
async function startAt(step: string, title: string): Promise<void> {
    await page.evaluate(`(await import("/onboarding.js")).keepStep(${JSON.stringify(step)})`);
    await loadAfresh();
    await heading(title);
}

const startAtGroup = async (group: string, file: string) => {
    await startAt(`features:${group}`, group);
    await ready(query(row(file, ".switch")));
};

/** Requests to `path` fail as they do with no server there, until the page loads again or `answerAgain`. */
const refuse = (path: string, method = "POST") =>
    page.evaluate(`
        window.realFetch ??= window.fetch;
        window.fetch = (url, init) =>
            (init?.method ?? "GET") === ${JSON.stringify(method)} && String(url).endsWith(${JSON.stringify(path)})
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
        await browsers.closeAll({ final: true });
    } finally {
        for (const { app, server } of copies) {
            server.closeAllConnections();
            server.close();
            await app.close();
        }

        cleanUp();
    }
});

test("it opens for the owner of a new profile, and never for a guest", real, async () => {
    await heading("Welcome to Pi Pocket");
    assert.equal((await text(".setup-foot .ghost")).trim(), "Skip");

    const guest = await signIn(fresh, fresh.app.config.addUser("Guest", "guest").token);

    await ready(query(".home-list"), guest);
    assert.equal(await evaluate(`${query(".setup")} === null`, guest), true);
    // Asked for by hand, it is still the owner's alone.
    await guest.evaluate(`(await import("/onboarding.js")).openWalkthrough()`);
    assert.equal(await evaluate(`${query(".setup")} === null`, guest), true);
});

test("it never opens by itself on a profile from before it", real, async () => {
    const old = await start("old", false);
    const tab = await signIn(old, old.app.config.ownerToken);

    await ready(query(".home-list"), tab);
    assert.equal(await evaluate(`${query(".setup")} === null`, tab), true);
});

test("App changes and updates start on, and a reload keeps the place", real, async () => {
    await startAtGroup("Creation & display", "customization.ts");
    assert.equal(await isOn("customization.ts"), true);
    await startAtGroup("Tools & system", "updates.ts");
    await page.reload();
    await heading("Tools & system");
    await ready(query(row("updates.ts", ".switch")));
    assert.equal(await isOn("updates.ts"), true);
    assert.equal(await evaluate(`${query(row("prompt.ts"))} === null`), true);
    assert.equal(
        await evaluate(`document.querySelectorAll('.setup [aria-checked="true"]').length`),
        1,
    );
});

test(
    "the browser's Back closes an open question, and then goes one screen back",
    real,
    async () => {
        await startAt("look", "Choose a look");
        // A press of a real pointer: history takes entries only from then on.
        await page.click({ selector: '.setup-head [aria-label="Back"]' });
        await heading("Tools & system");
        await click(row("anthropic-subscription.ts", ".switch"));
        await ready(query('[role="alertdialog"]'));
        assert.equal(await evaluate(`document.activeElement.textContent.trim()`), "Not now");

        // One entry for each screen passed, and one for the question.
        const layers = await evaluate<number>(
            "document.querySelectorAll('.setup-progress .on').length",
        );

        await ready(`history.state?.pocket?.layers === ${layers}`);
        await page.go(-1);
        await ready(`!${query('[role="alertdialog"]')}`);
        await ready(
            `document.activeElement === ${query(row("anthropic-subscription.ts", ".switch"))}`,
        );
        await heading("Tools & system");
        await page.go(-1);
        await heading("Creation & display");
        assert.equal(enabled("anthropic-subscription.ts"), false);
    },
);

test("Back works after a reload kept a layer count without its entries", real, async () => {
    const tab = await signIn(fresh, fresh.app.config.ownerToken);

    await heading("Welcome to Pi Pocket", tab);
    // A push from the old page as Chromium commits the reload: the count survives, but the entry under it does not.
    await tab.evaluate(`
        (await import("/onboarding.js")).keepStep("provider");
        history.replaceState({ pocket: { ...history.state.pocket, layers: 1 } }, "");
    `);
    await tab.reload();
    await heading("Connect a model provider", tab);
    await tab.press("Tab");
    await ready("history.state?.pocket?.layers === 1", tab);
    await tab.go(-1);
    await heading("Welcome to Pi Pocket", tab);
});

test(
    "a switch acts at once, and one that fails says why and shows the real state",
    real,
    async () => {
        await startAtGroup("Work & safety", "plan.ts");
        await click(row("memory.ts", ".switch"));
        await until(() => enabled("memory.ts") === true, "Memory on");
        // The switch says it: no notice does. Other notices stay.
        await page.evaluate(
            `(await import("/store.js")).notify("warning", "The disk is almost full.")`,
        );
        await until(
            async () =>
                (await evaluate<string>(
                    `(await import("/store.js")).store.state.notices.map((each) => each.message).join()`,
                )) === "The disk is almost full.",
            "only the notice that is not about a switch",
        );

        await refuse("/extensions/plan.ts");
        await click(row("plan.ts", ".switch"));
        await ready(query(row("plan.ts", '[role="alert"]')));
        assert.match(
            await text(row("plan.ts", '[role="alert"]')),
            /Could not turn on Plan mode\. Cannot reach the server/,
        );
        assert.equal(await isOn("plan.ts"), false);
        assert.equal(enabled("plan.ts"), false);

        // Turned on in another tab, it is where the person wanted it: the old failure goes, for good.
        await turn("plan.ts", true);
        await ready(`!${query(row("plan.ts", '[role="alert"]'))}`);
        await turn("plan.ts", false);
        await ready(`${query(row("plan.ts", ".switch"))}.ariaChecked === "false"`);
        assert.equal(await text(row("plan.ts", '[role="alert"]')), "");

        // The request arrived and only its answer was lost: the switch shows what the server has.
        await page.evaluate(`
        window.fetch = async (url, init) => {
            const answer = await window.realFetch(url, init);

            if (String(url).endsWith("/extensions/plan.ts")) {
                throw new TypeError("Failed to fetch");
            }

            return answer;
        };
    `);
        await click(row("plan.ts", ".switch"));
        await until(() => enabled("plan.ts") === true, "Plan mode on");
        await ready(`!${query(row("plan.ts", '.switch[aria-disabled="true"]'))}`);
        assert.equal(await isOn("plan.ts"), true);
        assert.equal(await text(row("plan.ts", '[role="alert"]')), "");
    },
);

test("a list asked for before a switch does not undo it", real, async () => {
    await startAtGroup("Work & safety", "session-tags.ts");
    // The next list comes late, with what was true before.
    await page.evaluate(`
        window.realFetch = window.fetch;
        window.fetch = async (url, init) => {
            const answer = await window.realFetch(url, init);

            if (String(url).endsWith("/extensions") && window.late === undefined) {
                window.late = "held";
                await new Promise((resolve) => (window.release = resolve));
                window.late = "gone";
            }

            return answer;
        };
    `);
    await turn("hush.ts", true);
    await ready(`window.late === "held"`);
    // One request at a time: a second tap while it runs does nothing.
    await page.evaluate(`
        const each = ${query(row("session-tags.ts", ".switch"))};
        each.click();
        setTimeout(() => each.click(), 0);
    `);
    await until(() => enabled("session-tags.ts") === true, "Session tags on");
    await ready(`!${query(row("session-tags.ts", '.switch[aria-disabled="true"]'))}`);
    await page.evaluate("window.release()");
    await ready(`window.late === "gone"`);
    await page.evaluate(
        "await new Promise((done) => requestAnimationFrame(() => setTimeout(done)))",
    );
    assert.equal(await isOn("session-tags.ts"), true);
    assert.equal(enabled("session-tags.ts"), true);
});

test("a late answer to a switch does not undo what another tab did since", real, async () => {
    await startAtGroup("Work & safety", "gondolin.ts");
    await page.evaluate(`
        window.realFetch = window.fetch;
        window.fetch = async (url, init) => {
            const answer = await window.realFetch(url, init);

            if (String(url).endsWith("/extensions/gondolin.ts")) {
                await new Promise((resolve) => (window.release = resolve));
            } else if (String(url).endsWith("/api/extensions")) {
                const { modules } = await answer.clone().json();

                window.listed = modules.find((each) => each.file === "gondolin.ts").enabled;
            }

            return answer;
        };
    `);
    await click(row("gondolin.ts", ".switch"));
    await until(() => enabled("gondolin.ts") === true, "on, with its answer on the way");
    await ready("window.release");
    await ready("window.listed === true");
    await turn("gondolin.ts", false);
    // The newer list is here first.
    await ready("window.listed === false");
    await page.evaluate("await new Promise((done) => setTimeout(done, 50))");
    await page.evaluate("window.release()");
    await ready(`!${query(row("gondolin.ts", '.switch[aria-disabled="true"]'))}`);
    assert.equal(await isOn("gondolin.ts"), false);
});

test(
    "a list that could not be read again says so, and heals when the server is back",
    real,
    async () => {
        await startAtGroup("Work & safety", "session-cleanup.ts");
        // The change arrives, its answer is lost, and so is the list asked for after it.
        await page.evaluate(`
        window.realFetch = window.fetch;
        window.fetch = async (url, init) => {
            const path = String(url);

            if (path.includes("/api/extensions")) {
                await (init?.method === "POST" && window.realFetch(url, init));

                throw new TypeError("Failed to fetch");
            }

            return window.realFetch(url, init);
        };
    `);
        await click(row("session-cleanup.ts", ".switch"));
        await ready(query(row("session-cleanup.ts", '[role="alert"]')));
        await ready(query(".setup-list-error"));
        assert.match(
            await text(".setup-list-error"),
            /This list can be out of date\. Cannot reach/,
        );
        await answerAgain();
        fresh.server.closeAllConnections();
        await ready(`!${query(".setup-list-error")}`);
        assert.equal(await isOn("session-cleanup.ts"), true);
        assert.equal(await text(row("session-cleanup.ts", '[role="alert"]')), "");
    },
);

test("a change elsewhere shows, also for a module that did not load", real, async (t) => {
    const file = "run-outcomes.ts";
    const { loader } = fresh.app;
    const { list } = loader;
    const { apply } = loader;

    await startAtGroup("Agents & automation", file);
    assert.equal(await isOn(file), false);
    // While this tab was away: it learns of it as it connects again.
    fresh.server.closeAllConnections();
    await turn(file, true);
    await ready(`${query(row(file, ".switch"))}.ariaChecked === "true"`);
    await turn(file, false);
    await ready(`${query(row(file, ".switch"))}.ariaChecked === "false"`);

    t.mock.method(loader, "apply", async (each: string) => {
        await apply.call(loader, each);

        if (each === file && loader.enabled(file)) {
            throw new Error("No classifier here");
        }
    });
    t.mock.method(loader, "list", () =>
        list
            .call(loader)
            .map((each) =>
                each.file === file && each.enabled
                    ? { ...each, error: "No classifier here" }
                    : each,
            ),
    );
    await assert.rejects(turn(file, true), /on but failed to load/);
    await ready(query(row(file, '[role="alert"]')));
    assert.match(await text(row(file, '[role="alert"]')), /did not load: No classifier here/);

    // This tab's own switch says the same, once.
    await click(row(file, ".switch"));
    await until(() => enabled(file) === false, "off again");
    await ready(`!${query(row(file, '.switch[aria-disabled="true"]'))}`);
    await click(row(file, ".switch"));
    await ready(query(row(file, '[role="alert"]')));
    await ready(`!${query(row(file, '.switch[aria-disabled="true"]'))}`);
    assert.equal(await isOn(file), true);
    assert.equal(
        await evaluate(
            `document.querySelectorAll(${JSON.stringify(row(file, '[role="alert"]'))}).length`,
        ),
        1,
    );

    await startAt("finish", "All set");
    await ready(query(".setup-summary"));
    assert.match(await text(".setup-summary"), /did not load: No classifier here/);
    t.mock.restoreAll();
    await turn(file, false);
});

test("a feature says what it needs, and never turns that on by itself", real, async () => {
    await startAtGroup("Communication", "relay-triage.ts");
    await ready(query(row("relay-triage.ts", ".setup-feature-need")));

    await click(row("relay-triage.ts", ".switch"));
    await until(() => enabled("relay-triage.ts") === true, "Relay triage on");
    await ready(query(row("relay-triage.ts", ".setup-need")));
    assert.match(await text(row("relay-triage.ts", ".setup-need")), /does nothing without Relay/);
    assert.equal(enabled("pocket-relay.ts"), false);

    await click(row("relay-triage.ts", ".setup-need .button"));
    await until(() => enabled("pocket-relay.ts") === true, "Relay on");
    await ready(`!${query(row("relay-triage.ts", ".setup-need"))}`);
    assert.equal(await isOn("pocket-relay.ts"), true);
});

test("Claude subscription billing asks before it turns on", real, async () => {
    const file = "anthropic-subscription.ts";

    await startAtGroup("Tools & system", file);
    await click(row(file, ".switch"));
    await ready(query(row(file, '[role="alertdialog"]')));
    assert.equal(enabled(file), false);
    await page.evaluate(`document.activeElement.click()`);
    await ready(`!${query(row(file, '[role="alertdialog"]'))}`);
    assert.equal(enabled(file), false);
});

test("Lancet Guard on, but not checking, says so on its row and at the end", real, async (t) => {
    await startAtGroup("Work & safety", "guard.ts");
    await click(row("guard.ts", ".switch"));
    await ready(query(row("guard.ts", ".warn")));
    assert.match(await text(row("guard.ts", ".warn")), /tools run unguarded/);
    await startAt("finish", "All set");
    await ready(query(".setup-summary"));
    assert.match(await text(".setup-summary"), /Lancet Guard\s*Lancet Guard is off.*unguarded/);

    // While it is installed too: what the setup does is said besides.
    t.mock.method(fresh.app.guard, "status", async () => ({
        available: false,
        enabled: false,
        detail: "Not set up, so tools run unguarded.",
        model: { state: "downloading", detail: "Installing the guard…" },
    }));
    await startAtGroup("Work & safety", "guard.ts");
    await ready(query(row("guard.ts", ".warn")));
    assert.match(await text(row("guard.ts", ".warn")), /tools run unguarded/);
    assert.match(await text(row("guard.ts")), /Installing the guard…/);
    await startAt("finish", "All set");
    await ready(query(".setup-summary"));
    assert.match(await text(".setup-summary"), /Lancet Guard\s*Not set up, so tools run unguarded/);
    await turn("guard.ts", false);
});

test("Add another provider works as soon as it appears", real, async () => {
    await startAt("welcome", "Welcome to Pi Pocket");
    // Use the button before effects that run after paint can catch up.
    await page.evaluate(`
        new MutationObserver((_, observer) => {
            const more = ${query(".setup-more")};

            if (more) {
                observer.disconnect();
                more.focus();
                more.click();
                window.usedMore = true;
            }
        }).observe(${query(".setup")}, { childList: true, subtree: true });
    `);
    await next();
    await heading("Connect a model provider");
    await ready("window.usedMore");
    await ready(query(".providers-main"));
    assert.equal(await evaluate(`document.activeElement.id`), "setup-title");
});

test("the keys stay on the screen when the button just used goes", real, async () => {
    await startAt("provider", "Connect a model provider");
    await ready(query(".setup-more"));
    await page.evaluate(`
        const more = ${query(".setup-more")};
        more.focus();
        more.click();
    `);
    await ready(query(".providers-main"));
    assert.equal(await evaluate(`document.activeElement.closest(".setup-body") !== null`), true);

    await startAt("look", "Choose a look");
    await page.evaluate(`
        const more = ${query(".setup-more")};
        more.focus();
        more.click();
    `);
    await ready(`!${query(".setup-more")}`);
    assert.equal(await evaluate(`document.activeElement.matches(".theme-card.on")`), true);
});

test("notifications that could not be checked say so, and try again", real, async () => {
    await startAt("look", "Choose a look");
    await refuse("/api/push", "GET");
    await next();
    await heading("On this device");
    await ready(query('.setup-option [role="alert"]'));
    assert.match(await text('.setup-option [role="alert"]'), /Could not check notifications\./);
    await answerAgain();
    await click('.setup-option [role="alert"] .link');
    await ready(query(".setup-option .switch"));
    // The browser's offer was used by a tap just before.
    await page.evaluate(`await (await import("/install.js")).install()`);
});

test("the end waits for the list, and says when Pi cannot answer", real, async (t) => {
    const { extensions } = fresh.app;
    const broken = t.mock.method(fresh.app, "extensions", () => {
        throw new Error("No list today");
    });

    await startAt("finish", "All set");
    await ready(query('.setup-content [role="alert"]'));
    assert.match(await text(".setup-content"), /could not be loaded\. No list today/);
    assert.doesNotMatch(await text(".setup-content"), /Every feature is off|features? (is|are) on/);
    broken.mock.mockImplementation(extensions.bind(fresh.app));
    await click('.setup-content [role="alert"] .button');
    await ready(query(".setup-summary"));

    assert.doesNotMatch(await text(".setup-content"), /Pi cannot answer yet/);
    // Every sign-in there is has expired.
    await page.evaluate(`
        const { store } = await import("/store.js");
        store.set({ models: store.state.models.map((model) => ({ ...model, signIn: true })) });
    `);
    await ready(`${query(".setup-content")}.textContent.includes("Pi cannot answer yet")`);
});

test(
    "finishing saves it, says so when it cannot, and closes it in the owner's other tabs",
    real,
    async () => {
        const other = await signIn(fresh, fresh.app.config.ownerToken);

        await heading("Welcome to Pi Pocket", other);
        await turn("memory.ts", true);
        await startAt("device", "On this device");
        await next();
        await heading("All set");
        await ready(query(".setup-summary"));
        assert.match(await text(".setup-summary"), /Memory/);

        await refuse("/onboarding");
        await next();
        await ready(query('.setup-foot [role="alert"]'));
        assert.match(await text('.setup-foot [role="alert"]'), /This could not be saved\./);
        assert.equal(fresh.app.config.onboarding, "pending");
        // Connected again, the old failure goes, and the person still knows.
        fresh.server.closeAllConnections();
        await ready(
            `${query('.setup-foot [role="alert"]')}?.textContent.trim() === "Connected again. Setup is not saved yet."`,
        );

        await answerAgain();
        await next();
        await ready(`!${query(".setup")} && ${query(".home-list")}`);
        assert.equal(fresh.app.config.onboarding, "done");
        await ready(`!${query(".setup")}`, other);
        // The keys go on in the app: on a phone, at the top of the start screen.
        await ready(`document.activeElement.closest(".pane") !== null`);

        await loadAfresh();
        await ready(query(".home-list"));
        assert.equal(await evaluate(`${query(".setup")} === null`), true);
    },
);

/** Its own copy, finished already. */
async function reopen(folder: string): Promise<Copy> {
    const copy = await start(folder, true);

    await copy.app.setOnboarding(owner(copy.app), "done");
    page = await signIn(copy, copy.app.config.ownerToken);
    await ready(query(".home-list"));

    return copy;
}

test(
    "the menu opens it again, with the choices made, and a reload keeps it open",
    real,
    async () => {
        const copy = await reopen("again");

        await copy.app.setExtensionEnabled(owner(copy.app), "memory.ts", true);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "menu" })`);
        await ready(query(".menu-row"));
        await page.evaluate(
            `[...document.querySelectorAll(".menu-row")].find((each) => each.textContent.includes("Set up features")).click()`,
        );
        await heading("Set up features");
        await startAtGroup("Work & safety", "memory.ts");
        assert.equal(await isOn("memory.ts"), true);

        // Closing does not wait for a switch, and one that fails after it still says so.
        await page.evaluate(`
        window.realFetch = window.fetch;
            window.fetch = (url, init) =>
                String(url).endsWith("/extensions/browser.ts")
                ? new Promise((_, reject) => {
                      window.fail = () => reject(new TypeError("Failed to fetch"));
                  })
                : window.realFetch(url, init);
    `);
        await click(row("browser.ts", ".switch"));
        await ready("window.fail");
        await click(".setup-skip");
        await ready(`!${query(".setup")} && ${query(".home-list")}`);
        await page.evaluate("window.fail()");
        await ready(
            `(await import("/store.js")).store.state.notices.some(({ level, message }) => level === "error" && message.startsWith("Could not turn on Browser."))`,
        );

        await loadAfresh();
        await ready(query(".home-list"));
        assert.equal(await evaluate(`${query(".setup")} === null`), true);
    },
);

test(
    "skipping at the start keeps the shipped screen defaults, updates and app changes with Pi",
    real,
    async () => {
        const bare = await start("bare", true);
        const tab = await signIn(bare, bare.app.config.ownerToken);

        await click(".setup-foot .button.ghost", tab);
        await ready(`!${query(".setup")} && ${query(".home-list")}`, tab);
        assert.equal(bare.app.config.onboarding, "done");
        assert.deepEqual(
            bare.app.loader
                .list()
                .filter((module) => module.enabled && !module.required)
                .map((module) => module.file)
                .sort(),
            [
                "customization.ts",
                "pocket-artifact-views.ts",
                "pocket-automations.ts",
                "pocket-composer.ts",
                "pocket-diff-fences.ts",
                "pocket-files.ts",
                "pocket-home.ts",
                "pocket-navigation.ts",
                "pocket-peeks.ts",
                "pocket-progress.ts",
                "pocket-running.ts",
                "pocket-session-menu.ts",
                "pocket-sessions.ts",
                "pocket-topbar.ts",
                "pocket-transcript.ts",
                "pocket-widget-views.ts",
                "pocket-workspace.ts",
                "updates.ts",
            ],
        );
    },
);
