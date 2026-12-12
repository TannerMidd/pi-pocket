import {
    cleanUp,
    loopback,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

test("Edit and send again keeps an unfinished edit only for its message", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "message"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    });
    const first = await newSession(app);
    const other = await newSession(app);

    await say(app, first, "Show the changes");
    await say(app, other, "Show the changes");
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const ready = (condition: string) =>
        until(
            async () => (await page.evaluate(`return String(${condition})`)) === "true",
            condition,
        );

    const open = async (id: number) => {
        await page.evaluate(`(await import("/store.js")).navigate(${id})`);
        await ready(`location.pathname === "/s/${id}" && !!document.querySelector(".prompt")`);
        await page.evaluate(`document.querySelector(".prompt").click()`);
        await ready(`!!document.querySelector(".message-actions button")`);
        await page.evaluate(`document.querySelector(".message-actions button").click()`);
        await ready(`document.activeElement.matches(".sheet textarea")`);

        return page.evaluate(`return document.activeElement.value`);
    };

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await ready(`!!document.querySelector(".session-row")`);
    assert.equal(await open(Number(first)), "Show the changes");
    await page.press(".");
    await page.press("Escape");
    await ready(`document.activeElement.matches(".message-actions button")`);
    assert.match(await page.evaluate(`return document.activeElement.innerText`), /Resume editing/);
    await page.press("Enter");
    await ready(`document.activeElement.matches(".sheet textarea")`);
    assert.equal(await page.evaluate(`return document.activeElement.value`), "Show the changes.");
    assert.equal(await open(Number(other)), "Show the changes");
    assert.equal(await open(Number(first)), "Show the changes.");
    await page.press("Backspace");
    await page.press("Escape");
    await ready(`document.activeElement.matches(".message-actions button")`);
    assert.match(
        await page.evaluate(`return document.activeElement.innerText`),
        /Edit and send again/,
    );
});
