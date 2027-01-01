// The whole-window view of the public showcase patterns (`fixtures/showcase-patterns/`), as Wickshade Studio's shell
// does it: Kiln's browser-only shell draws the whole window with what Kiln's core offers in the browser
// (`pocket.provide` and `pocket.use`), with the host's essentials and no transcript. With the view chosen, the window is
// Kiln's; with it off, the app's own is back.
import {
    cleanUp,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { setFlags } from "./fixtures/depth-kit.ts";
import { cpSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = { skip: chromium === undefined ? "no Chromium-based browser" : false } as const;

after(cleanUp);

test("Kiln's shell draws the whole window from Kiln's core, and gives it back", real, async (t) => {
    setFlags(["recordsV2", "ownedStores", "agentFacets", "depBuilder", "universalKnots"]);

    const data = join(root, "patterns-ui");

    cpSync(join(import.meta.dirname, "fixtures/showcase-patterns"), join(data, "extensions"), {
        recursive: true,
        filter: (path) => !path.endsWith("README.md"),
    });

    const app = await openApp(scriptedModel(), data);

    for (const file of ["kiln.ts", "kiln-shell.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }

    const id = await newSession(app);

    await say(app, id, "Hello");

    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "patterns-ui-browser"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(listen, resolve));

    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const read = (expression: string) => page.evaluate(`return (${expression})`);
    const see = (expression: string, what = expression) =>
        until(async () => (await read(`Boolean(${expression})`)) === "true", what, 20_000);
    const choose = (id: string | null) =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoice('workspace', ${JSON.stringify(id)})`,
        );

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1360, height: 900 });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('.composer textarea')`, "the app's own workspace");
    await choose("ext:kiln-shell:kiln");
    await see(
        `document.querySelector('main.kiln')?.textContent === 'Kiln' && !document.querySelector('main.scroller') && document.querySelector('.composer textarea')`,
        "Kiln's whole window, from the core's browser service",
    );
    await choose(null);
    await see(
        `!document.querySelector('main.kiln') && document.querySelector('main.scroller')`,
        "the app's own workspace again",
    );
});
