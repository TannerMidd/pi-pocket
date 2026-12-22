import { cleanUp, newSession, openApp, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

after(cleanUp);

test("Markdown file links with fragments open the file", real, async () => {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "file-links-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        mkdirSync(join(work, "notes", "sub"), { recursive: true });
        writeFileSync(join(work, "notes", "sub", "messages.md"), "# Messages\n\nA file to read.\n");
        const id = await newSession(app, work);

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        await page.setViewport({ width: 844, height: 900, scale: 1, mobile: true });
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await until(
            async () =>
                (await page.evaluate(
                    `return String(!!document.querySelector(".composer textarea"))`,
                )) === "true",
            "the message box",
        );

        const links = JSON.parse(
            await page.evaluate(`
            const host = document.createElement("div");
            host.className = "file-links-probe";
            document.body.append(host);
            const { h, render } = await import("preact");
            const { Markdown } = await import("/ui.js");
            const text = [
                "[section](messages.md#messages)",
                "[line](messages.md:42#messages)",
                "[relative](../dir/file.md#section)",
                "[route](/a/example#part)",
                "[web](https://example.com/file.md#section)",
            ].join("\\n");
            render(h(Markdown, { text, base: "notes/sub/" }), host);
            for (let waited = 0; waited < 5000 && !host.querySelector("a[href]"); waited += 20) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            return JSON.stringify([...host.querySelectorAll("a[href]")].map((link) => ({
                href: link.getAttribute("href"),
                path: link.dataset.path ?? null,
            })));
        `),
        );

        assert.deepEqual(links, [
            { href: "messages.md#messages", path: "notes/sub/messages.md" },
            { href: "./messages.md:42#messages", path: "notes/sub/messages.md:42" },
            { href: "../dir/file.md#section", path: "notes/dir/file.md" },
            { href: "/a/example#part", path: null },
            { href: "https://example.com/file.md#section", path: null },
        ]);

        const opened = await page.evaluate(`
            document.querySelector(".file-links-probe a").click();
            await new Promise((resolve) => setTimeout(resolve, 0));
            const { store } = await import("/store.js");
            return JSON.stringify(store.state.sheet);
        `);

        assert.equal(JSON.parse(opened).id, "notes/sub/messages.md");
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});
