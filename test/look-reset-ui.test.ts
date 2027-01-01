// The look of an app (beta 5 design §2.4 rule 5, `chooseAppLook`): chosen in the tab at once, taken back by Undo, and
// put back later by Reset in Appearance, with a choice made since left as it is.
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
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = { skip: chromium === undefined ? "no Chromium-based browser" : false } as const;

/** A module with a whole-window view and a message box view. The desk also has a preset: a layout and a theme. */
const viewsOf = (name: string) => `export const pocketApi = 2;
export default function setup(pocket) {
    const { h } = pocket;
    pocket.view({ slot: "workspace", id: "${name}-window", title: "${name} window", component: ({ BuiltIn }) => h(BuiltIn) });
    pocket.view({ slot: "composer", id: "${name}-box", title: "${name} box", component: ({ BuiltIn }) => h(BuiltIn) });
    if ("${name}" === "desk") {
        pocket.contribute("core:layout", { id: "quiet", title: "Quiet", data: { preset: {
            wide: { theme: "nord", density: "compact", layout: { topbar: { hidden: { "core:people": true } } } },
        } } });
    }
}`;

after(cleanUp);

test(
    "an app's look: choose, Undo, choose again, then Reset keeps a later choice",
    real,
    async (t) => {
        const app = await openApp(scriptedModel());
        const id = await newSession(app);
        const folder = join(root, "data", "extensions");

        mkdirSync(folder, { recursive: true });

        for (const name of ["desk", "other"]) {
            writeFileSync(
                join(folder, `${name}.ts`),
                `/** ${name}. */\nexport default (_, web) => { web.client("${name}.js", { access: "view" }); };`,
            );
            writeFileSync(join(folder, `${name}.js`), viewsOf(name));
            await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
        }

        const listen = { host: loopback, port: 0 };
        const server = createServer(createHandler({ app, listen, restart: () => {} }));
        const browsers = new Browsers({
            dataDir: join(root, "app-look"),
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
        const choices = async () =>
            JSON.parse(
                await read(`JSON.stringify(await (async () => {
                const { viewChoice } = await import('/view-choices.js');
                return { workspace: viewChoice('workspace'), composer: viewChoice('composer') };
            })())`),
            ) as { workspace: string | null; composer: string | null };
        /** The preset's fields of this person's appearance. */
        const looks = async () =>
            JSON.parse(
                await read(`JSON.stringify(await (async () => {
                const { prefs } = await import('/theme.js');
                const { theme, density, layout } = prefs();
                return { theme: theme ?? null, density: density ?? null,
                    people: layout?.topbar?.hidden?.['core:people'] ?? null };
            })())`),
            ) as { theme: string | null; density: string | null; people: boolean | null };
        const choose = (slot: string, view: string | null) =>
            page.evaluate(
                `(await import('/view-choices.js')).setViewChoice(${JSON.stringify(slot)}, ${JSON.stringify(view)})`,
            );

        await page.setViewport({ ...VIEWPORTS.desktop, width: 1360, height: 900 });
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await until(
            async () =>
                (await read(
                    `await (async () => { const ui = await import('/extension-ui.js'); return ['desk', 'other'].every((name) => ui.browserModuleState(name)?.status === 'ready'); })()`,
                ).catch(() => "false")) === "true",
            "both modules",
            20_000,
        );

        // The person's own choice from before the look.
        await choose("composer", "ext:other:other-box");
        assert.deepEqual(await choices(), { workspace: null, composer: "ext:other:other-box" });

        const before = await looks();

        assert.notEqual(before.theme, "nord");
        assert.notEqual(before.density, "compact");
        assert.notEqual(before.people, true);

        // Choose, then Undo: the earlier choices come back.
        assert.equal(
            await read(
                `typeof (window.restore = (await import('/view-choices.js')).chooseAppLook(['desk']))`,
            ),
            "function",
        );
        assert.deepEqual(await choices(), {
            workspace: "ext:desk:desk-window",
            composer: "ext:desk:desk-box",
        });
        // The preset's layout and theme come with the look, and go with its Undo.
        assert.deepEqual(await looks(), { theme: "nord", density: "compact", people: true });
        assert.equal(await read(`window.restore()`), "true");
        assert.deepEqual(await choices(), { workspace: null, composer: "ext:other:other-box" });
        assert.deepEqual(await looks(), before);
        assert.equal(
            await read(`(await import('/view-choices.js')).chooseAppLook(['nothing-here'])`),
            "null",
        );

        // Choose again, then the person chooses another window. Reset in Appearance puts back the box only.
        await read(`(await import('/view-choices.js')).chooseAppLook(['desk'])`);
        await choose("workspace", "ext:other:other-window");
        await page.evaluate(
            `(await import('/store.js')).openSheet({ type: 'appearance', tab: 'layout' })`,
        );

        const reset = '[aria-label="App looks"] .setting-row button';

        await until(
            async () =>
                (await read(
                    `[...document.querySelectorAll('[aria-label="App looks"] .setting-row')].some((row) => row.textContent.includes('Use the desk look') && row.querySelector('button')?.textContent.trim() === 'Reset')`,
                )) === "true",
            "the desk look with Reset",
        );
        await page.evaluate(`
        [...document.querySelectorAll('${reset}')].find((button) =>
            button.closest('.setting-row').textContent.includes('Use the desk look')).dataset.test = 'reset';
    `);
        await page.click({ selector: '[data-test="reset"]' });
        await until(
            async () => (await choices()).composer === "ext:other:other-box",
            "the box from before the look",
        );
        assert.deepEqual(await choices(), {
            workspace: "ext:other:other-window",
            composer: "ext:other:other-box",
        });
    },
);
