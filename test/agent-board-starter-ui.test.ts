import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

test(
    "Agent Board opens in Tools, updates live and accepts a plain text reply on a phone",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async (t) => {
        const model = scriptedModel((request) => {
            const { role } = lastText(request as never);

            return role === "toolResult"
                ? fauxAssistantMessage([fauxText("Posted")])
                : fauxAssistantMessage(
                      [fauxToolCall("agent_board", { action: "post", text: "Compare notes" })],
                      { stopReason: "toolUse" },
                  );
        });
        const app = await openApp(model, undefined, undefined, undefined, { newProfile: true });
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const tabs = new Browsers({
            dataDir: join(root, "tabs"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await tabs.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
            cleanUp();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        await app.setOnboarding(owner(app), "done");
        await app.setExtensionEnabled(owner(app), "agent-board-starter.ts", true);

        const id = await newSession(app);
        const page = await tabs.open(1);
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const board = ".agent-board-starter";
        const see = (expression: string) =>
            until(async () => (await page.evaluate(expression)) === "true", expression);
        const fits = () =>
            see(`(() => {
            const el = document.querySelector('${board}');
            return el.clientWidth > 0 && el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth;
        })()`);

        await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await waitForModules(page, "pocket-navigation", "agent-board-starter");
        await clickNavigation(page, { selector: '.desktop-rail [data-nav="tools"]' });
        await clickNavigation(page, { selector: '.nav-menu .rail-ext[title="Agent Board"]' });
        await see(`document.querySelector('${board}')?.textContent.includes('No posts yet')`);
        await fits();
        await page.select({ selector: '[aria-label="Post type"]' }, "idea");
        await see(`!!document.querySelector('${board} input[name="title"]')`);
        // Let the sheet finish opening before typing into the newly revealed fields.
        await clickNavigation(page, { selector: `${board} input[name="title"]` });
        await page.type({ selector: `${board} input[name="title"]` }, "Keyboard shortcuts");
        await page.type({ selector: `${board} textarea` }, "Add a shortcut");
        assert.equal(
            await page.evaluate(`document.querySelector('${board} textarea').value`),
            "Add a shortcut",
        );
        await clickNavigation(page, { selector: `${board} button.primary` });
        await see(
            `document.querySelector('${board} summary')?.textContent.includes('Keyboard shortcuts')`,
        );
        await say(app, id, "Post a note");
        await see(
            `document.querySelector('${board} summary')?.textContent.includes('Compare notes')`,
        );
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await clickNavigation(page, { selector: `${board} summary` });
        await page.type({ selector: `${board} details textarea` }, "<b>Are you free?</b>");
        await clickNavigation(page, { selector: `${board} details button.primary` });
        await see(
            `document.querySelector('${board} .ab-body')?.textContent === '<b>Are you free?</b>'`,
        );
        await see(`!document.querySelector('${board} b')`);
        await fits();
        await app.setExtensionEnabled(owner(app), "agent-board-starter.ts", false);
        await see(`!document.querySelector('${board}')`);
        assert.equal(page.logs().filter((line) => line.level === "error").length, 0);
    },
);
