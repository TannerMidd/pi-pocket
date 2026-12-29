// A drop-in draws a complete dock through the public panel contract, including its controls and command.
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const CLIENT = `export default function (pocket) {
    const { h } = pocket;
    const open = () => pocket.openPanel("notes");
    const available = () => !globalThis.hideNotes;

    pocket.panel({
        id: "notes", title: "Notes", frame: "own", available,
        button: ({open}) => h("button", {class:"notes-toggle", onClick:open}, "Notes"),
        place: ({open}) => h("button", {class:"notes-place", onClick:open}, "Notes"),
        component({beside, leaving, close}) {
            pocket.useBack(!beside && !leaving, close);
            if (globalThis.failNotes) throw new Error("notes failed");
            return h("section", {"data-dock":"", class:"notes" + (leaving ? " leaving" : ""), tabIndex:-1},
                h("button", {onClick: close}, beside ? "beside" : "over"));
        },
    });
    pocket.launcher({
        id: "notes", label: "Open notes", keys: "Alt+J", run: open, available,
        slash: {name:"notes", description:"Open notes", run: open},
    });
    pocket.onDispose(() => { globalThis.notesGone = true; });
    globalThis.notes = pocket;
}`;

test(
    "a plugin dock mounts, restores, recovers its close button and unloads with its actions",
    {
        skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
    },
    async (t) => {
        const dir = join(root, "data", "extensions");

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, "notes.ts"),
            `export default (_host, web) => web.client("notes.js");`,
        );
        writeFileSync(join(dir, "notes.js"), CLIENT);
        const app = await openApp(scriptedModel());
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "dock-")),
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
        await app.setExtensionEnabled(owner(app), "notes.ts", true);
        const session = await newSession(app);

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const run = async (script: string) => JSON.parse(await page.evaluate(script)) as unknown;
        const shows = (selector: string) =>
            until(
                async () =>
                    (await run(
                        `return JSON.stringify(!!document.querySelector(${JSON.stringify(selector)}))`,
                    )) === true,
                selector,
            );

        await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${session}`);
        await shows(".notes-toggle");
        await run(`document.querySelector('.notes-toggle').click(); return 'null'`);
        await shows(".notes:not(.leaving)");
        assert.deepEqual(
            await run(
                `return JSON.stringify([document.querySelector('.notes').textContent, notes.isPanelOpen('notes'),notes.keyHint('notes')])`,
            ),
            ["beside", true, " (Alt+J)"],
        );
        await page.navigate(`${base}/s/${session}`);
        await shows(".notes:not(.leaving)");
        await run(`notes.closePanel(); return 'null'`);
        await until(
            async () =>
                (await run(`return JSON.stringify(!document.querySelector('.notes'))`)) === true,
            "dock dismissed",
        );
        await run(
            `globalThis.failNotes=true; (await import('/commands.js')).parseCommand('/notes').command.run(''); return 'null'`,
        );
        await shows(".ext-panel .error-box");
        await run(
            `document.querySelector('.ext-panel button').click(); globalThis.failNotes=false; return 'null'`,
        );
        await until(
            async () =>
                (await run(`return JSON.stringify(!document.querySelector('.ext-panel'))`)) ===
                true,
            "dismissed failed dock",
        );
        await run(`notes.openPanel('notes'); return 'null'`);
        await shows(".notes:not(.leaving)");
        await app.setExtensionEnabled(owner(app), "notes.ts", false);
        await until(
            async () =>
                (await run(
                    `return JSON.stringify(!!globalThis.notesGone && !document.querySelector('.notes-toggle, .notes, .ext-panel'))`,
                )) === true,
            "dock and controls removed",
        );
        assert.deepEqual(
            await run(
                `notes.openPanel('notes'); return JSON.stringify([notes.isPanelOpen('notes'), (await import('/commands.js')).parseCommand('/notes'), (await import('/keys.js')).actionText('ext:notes:notes')])`,
            ),
            [false, null, ""],
        );
    },
);
