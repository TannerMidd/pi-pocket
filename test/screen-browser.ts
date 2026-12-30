/** Real app and owner tab for the two in-place screen tests. Use a separate profile per test. */
import { loopback, newSession, openApp, owner, root, until } from "./helpers.ts";
import { createServer } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

export async function screenBrowser(
    t: TestContext,
    model: Parameters<typeof openApp>[0],
    others: Parameters<typeof openApp>[0][] = [],
) {
    const file = "session-tags.ts";
    const app = await openApp(model, undefined, undefined, undefined, { newProfile: true, others });
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const requests: string[] = [];

    server.on("request", ({ url }) => {
        if (url?.startsWith("/x/session-tags/")) {
            requests.push(url);
        }
    });
    const browsers = new Browsers({
        dataDir: join(root, "edit-ui"),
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
    await app.setExtensionEnabled(owner(app), file, true);
    app.loader.watch();
    const id = await newSession(app);

    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1, { viewport: VIEWPORTS.mobile });
    const see = (condition: string) =>
        until(
            async () => (await page.evaluate(`Boolean(${condition})`)) === "true",
            condition,
        ).catch(async (error) => {
            t.diagnostic(await page.evaluate("document.body.innerText.slice(-1200)"));
            t.diagnostic(JSON.stringify(page.logs().slice(-5)));
            t.diagnostic(JSON.stringify(requests));

            throw error;
        });

    // Phone dialogs do not focus an editor on open. Do not tap a field as it slides into position.
    const type = async (selector: string, text: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await see(`document.activeElement.matches('${selector}')`);
        await page.type(undefined, text);
        await see(`document.querySelector('${selector}').value === ${JSON.stringify(text)}`);
    };

    const open = async (action: string) => {
        const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(".launcher input", `>${action}`);
        await see(
            `document.querySelector('.launcher-item.on')?.ariaLabel.includes(${JSON.stringify(action)})`,
        );
        await page.press("Enter");
    };

    return { app, id, page, browsers, base, requests, see, type, open, server };
}
