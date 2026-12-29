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

    // The app's own keys, as it starts: each does its action, and once more undoes it.
    const state = (what: string) =>
        page.evaluate(
            `const { store } = await import("/store.js"); return JSON.stringify(${what} ?? null)`,
        );

    for (const [key, what] of [
        ["Alt+E", "store.state.filesOpen"],
        ["Alt+T", "store.state.appearance.showThinking"],
        [
            `${process.platform === "darwin" ? "Meta" : "Control"}+B`,
            "store.state.appearance.sidebar",
        ],
    ] as const) {
        const before = await state(what);

        await page.press(key);
        await until(async () => (await state(what)) !== before, `${key} to work`);
        await page.evaluate("document.activeElement?.blur()");
        await page.press(key);
        await until(async () => (await state(what)) === before, `${key} to undo it`);
        await page.evaluate("document.activeElement?.blur()");
    }

    await page.press("Alt+ArrowDown");
    await see(`!location.pathname.endsWith("/${id}")`);
    await page.evaluate("document.activeElement?.blur()");
    await page.press("Alt+ArrowUp");
    await see(`location.pathname.endsWith("/${id}")`);
    await page.evaluate("document.activeElement?.blur()");
    await page.press(`${process.platform === "darwin" ? "Meta" : "Control"}+F`);
    await see(`document.querySelector(".sheet-host")`);
    await page.evaluate(`(await import("/store.js")).closeSheet()`);
    await see(`!document.querySelector(".sheet-host")`);
    await page.evaluate("document.activeElement?.blur()");

    await page.press("Alt+Shift+D");
    assert.equal(await notes(), 1, "the key its module asked for");

    await openKeys();
    assert.equal(await chips(THINKING), "Alt T");
    assert.equal(await chips(NOTE), "Alt Shift D");
    await page.press("Alt+Shift+D");
    assert.equal(await notes(), 1, "not under a sheet");

    // Esc cancels, and leaves the sheet.
    await page.click({ selector: THINKING });
    await see(`document.querySelector('${THINKING}').dataset.recording === "true"`);
    await page.press("Escape");
    await see(`document.querySelector('${THINKING}').dataset.recording === "false"`);
    assert.equal(await chips(THINKING), "Alt T");

    // A key that is not one, then one that is.
    await page.click({ selector: THINKING });
    await page.press("j");
    await see(`document.querySelector(".shortcut-note.refused")`);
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
    assert.match(await refusal("KeyE"), /Files & Changes/);
    assert.doesNotMatch(await refusal("KeyT"), /thinking/);

    // It stays over a reload, and the launcher shows it.
    await page.reload();
    await ready();
    await page.press("Alt+J");
    assert.equal(await notes(), 1);
    await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
    await see(`document.querySelector(".launcher input")`);
    await page.type({ selector: ".launcher input" }, ">new note");
    await see(
        `[...document.querySelectorAll(".launcher-item")].some((each) => each.ariaLabel.includes("New note") && each.ariaLabel.endsWith("Alt J"))`,
    );
    await page.press("Escape");
    await see(`!document.querySelector(".launcher")`);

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

    // A phone: the open row fits.
    await page.setViewport(VIEWPORTS.mobile);
    // Once the sheet settled in its new place.
    await clickNavigation(page, { selector: THINKING });
    await see(`document.querySelector(".shortcut-row .shortcut-actions")`);
    assert.equal(await read("document.documentElement.scrollWidth <= innerWidth"), true);

    if (process.env.SHOTS) {
        writeFileSync(
            join(process.env.SHOTS, "keys-phone.jpg"),
            (await page.screenshot()).data,
            "base64",
        );
        await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 900 });
        await page.press("Alt+A");
        writeFileSync(
            join(process.env.SHOTS, "keys-wide.jpg"),
            (await page.screenshot()).data,
            "base64",
        );
    }
});
