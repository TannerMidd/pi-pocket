/** A menu alone: a real owner request, approval and Undo, without choosing a replacement rail. */
import {
    cleanUp,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const client = `export default ({ contribute, h }) => {
    contribute("core:navigation-menu", {
        id: "short", title: "Short menu",
        component({ model }) {
            if (model.type === "tools") throw Error("Missing tools");
            return h("strong", { id: "short-menu" }, model.type);
        },
    });
};`;

after(cleanUp);

test("choose a navigation menu from a conversation and change it in Layout", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "short.ts"),
        `export default (_, web) => { web.client("short.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "short.js"), client);
    const model = scriptedModel((request) => {
        if (lastText(request).role !== "user") {
            return fauxAssistantMessage("Done.");
        }

        const apply = fauxToolCall("apply_customization", {
            kind: "extension",
            file: "short.ts",
            summary: "Shorten the menus",
        });

        return fauxAssistantMessage([apply], { stopReason: "toolUse" });
    });
    const app = await openApp(model, undefined, undefined, undefined, { newProfile: true });
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "live-menu"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await app.setOnboarding(owner(app), "done");
    const id = await newSession(app);

    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1, { viewport: VIEWPORTS.mobile });
    const see = (test: string) =>
        until(async () => (await page.evaluate(`Boolean(${test})`)) === "true", test);

    const click = async (selector: string, text = "") => {
        const button = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.getClientRects().length && node.innerText.includes(${JSON.stringify(text)}))`;

        await see(button);
        await page.evaluate(`const node = ${button}; node.focus(); node.click()`);
    };

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    const box = ".composer textarea";

    await see(`document.querySelector('${box}')`);
    await page.type({ selector: box }, "Give me shorter menus.");
    await click(".send-button.ready");
    await see(`document.querySelector('.approval')?.innerText.includes('Turn on short.ts?')`);
    assert.equal(app.loader.enabled("short.ts"), false);
    await page.type({ selector: box }, "Keep this draft");
    await click(".approval button", "Turn on");
    await see(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    await until(() => !app.isBusy(id), "the tool result");

    // The replacement has no controls. The app still supplies recovery and the sheet trail.
    await click(".rail-account");
    await see(`document.querySelector('.nav-menu #short-menu')?.innerText === 'account'`);
    assert.deepEqual(
        JSON.parse(
            await page.evaluate(
                `JSON.stringify([...document.querySelectorAll('.nav-menu .menu-name')].map(el => el.innerText))`,
            ),
        ),
        ["Appearance", "Extensions", "Sign out"],
    );
    await click(".nav-menu .menu-row", "Appearance");
    await click(".appearance-tabs button", "Layout");
    const area = '[data-area="core:navigation-menu"]';
    const choice = `document.querySelector('${area} input:checked')?.closest('label').innerText`;

    await click(`${area} .layout-area-head`, "Navigation menus");
    await see(`${choice}?.includes('Short menu')`);
    await click(`${area} label`, "Built-in");
    await see(`${choice} === 'Built-in'`);
    await click(".layout-label button", "Undo");
    await see(`${choice}?.includes('Short menu')`);
    await click(".appearance-sheet .sheet-back");
    await see(`document.querySelector('.nav-menu #short-menu')`);
    await page.press("Escape");
    await see(
        `!document.querySelector('.sheet-host') && document.activeElement.matches('.rail-account')`,
    );
    assert.equal(await page.evaluate(`document.querySelector('${box}').value`), "Keep this draft");

    // A bad drawing falls back to the shipped menu, not a blank sheet or only the rescue rows.
    await click(".rail-tools");
    await see(`document.querySelector('.nav-menu')?.innerText.includes('All places')`);
    assert.equal(await page.evaluate(`location.pathname`), `/s/${id}`);
});
