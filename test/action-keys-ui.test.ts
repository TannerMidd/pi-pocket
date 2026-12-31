// Keys of actions in a real browser: a person changes one in Keyboard shortcuts with real presses, an extension's action
// has one too, and each person who signs in to a browser keeps their own.
import {
    cleanUp,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const serverModule = `/** Notes. */
export const pocketApi = 2;
export default (_host, web) => web.client("notes.js", { access: "view" });`;
const clientModule = `export const pocketApi = 2;
export default function (pocket) {
    pocket.launcher({
        id: "new", label: "New note", keys: "Alt+Shift+D",
        run: () => { document.body.dataset.notes = Number(document.body.dataset.notes ?? 0) + 1; },
    });
}`;

const NOTE = '[data-action="ext:notes:new"]';
const THINKING = '[data-action="core:thinking"]';

after(cleanUp);

test("a person changes keys, takes one from another action, and resets them", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.ts"), serverModule);
    writeFileSync(join(folder, "notes.js"), clientModule);
    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "action-keys-ui"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    const id = await newSession(app);

    await newSession(app);
    const guest = app.config.addUser("Guest", "guest");

    await app.setExtensionEnabled(owner(app), "notes.ts", true);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const read = async <T>(script: string): Promise<T> =>
        JSON.parse(await page.evaluate(`JSON.stringify((${script}) ?? null)`)) as T;
    const see = (script: string) =>
        until(() => read<boolean>(`Boolean(${script})`), script, 10_000);
    const notes = () => read<number>("Number(document.body.dataset.notes ?? 0)");
    const chips = (action: string) =>
        read<string>(
            `[...document.querySelectorAll('${action} kbd')].map((each) => each.textContent).join(" ")`,
        );

    const ready = async () => {
        await see(`document.querySelector(".composer textarea")`);
        await until(
            async () =>
                (await page.evaluate(
                    `return (await import("/extension-ui.js")).browserModuleState("notes")?.status`,
                )) === "ready",
            "the module to load",
        );
        // Option types in the message box of a Mac: the keys here go to the page.
        await page.evaluate("document.activeElement?.blur()");
    };

    const signIn = async (token: string) => {
        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);

        // Another account's link asks first.
        if (
            await read<boolean>(`document.querySelector('form[action="/login"] button') !== null`)
        ) {
            await clickNavigation(page, { selector: 'form[action="/login"] button' });
        }

        await ready();
    };

    const openKeys = async () => {
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "shortcuts" })`);
        await see(`document.querySelector('${THINKING}')`);
    };

    const closeKeys = async () => {
        await page.press("Escape");
        await see(`!document.querySelector(".sheet-host")`);
        await page.evaluate("document.activeElement?.blur()");
    };

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 900 });
    await signIn(app.config.ownerToken);

    await page.press("Alt+ArrowDown");
    await see(`!location.pathname.endsWith("/${id}")`);
    await page.evaluate("document.activeElement?.blur()");
    await page.press("Alt+ArrowUp");
    await see(`location.pathname.endsWith("/${id}")`);
    await page.evaluate("document.activeElement?.blur()");
    await page.press("Alt+Shift+D");
    assert.equal(await notes(), 1, "the key its module asked for");

    await openKeys();
    await page.press("Alt+Shift+D");
    assert.equal(await notes(), 1, "not under a sheet");

    await page.click({ selector: THINKING });
    await page.press("Alt+J");
    await see(`document.querySelector('${THINKING}').textContent.includes("J")`);

    // Another action takes it.
    await page.click({ selector: NOTE });
    await page.press("Alt+J");
    await see(
        `document.querySelector(".shortcut-note.refused")?.textContent.includes("Show thinking")`,
    );
    assert.equal(await notes(), 1, "recording runs nothing");
    await page.click({ label: "Use it here" });
    await until(async () => (await chips(NOTE)) === "Alt J", "the note to have the key");
    assert.equal(await chips(THINKING), "");
    await closeKeys();
    await page.press("Alt+J");
    assert.equal(await notes(), 2);
    await page.press("Alt+Shift+D");
    assert.equal(await notes(), 2, "the old key is free");

    // Assistant mode's own recorder reads the same table.
    const refusal = (code: string) =>
        page.evaluate(
            `return (await import("/assistant-shortcut.js")).refusal({ code: "${code}", alt: true })`,
        );

    assert.match(await refusal("KeyJ"), /New note/);
    assert.doesNotMatch(await refusal("KeyT"), /thinking/);

    // Another person in this browser has their own.
    await signIn(guest.token);
    await openKeys();
    assert.equal(await chips(THINKING), "Alt T");
    assert.equal(await chips(NOTE), "Alt Shift D");
    await signIn(app.config.ownerToken);
    await openKeys();
    assert.equal(await chips(NOTE), "Alt J");

    // One row, then all.
    await page.click({ selector: NOTE });
    await page.click({ label: "Reset" });
    await until(async () => (await chips(NOTE)) === "Alt Shift D", "the note's own key again");
    await page.click({ label: "Reset all" });
    await until(async () => (await chips(THINKING)) === "Alt T", "the app's own key again");
});
