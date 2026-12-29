// Exercise the real shell, a different navigation and an unmodified copy of the shipped module as a drop-in.
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const shipped = join(import.meta.dirname, "../src/server/extensions/pocket-navigation");
const wide = { width: 1280, height: 860, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 2, mobile: true };
const real = { skip: findBrowser() === undefined ? "no Chromium" : false };

after(cleanUp);

test("navigation ships only public client code and its own files", () => {
    const entry = readFileSync(`${shipped}.ts`, "utf8");

    assert.match(entry, /^import type .* from ["']pi-pocket["'];$/m);
    assert.doesNotMatch(entry, /from ["'](?!pi-pocket["'])/);

    for (const file of readdirSync(shipped).filter((each) => each.endsWith(".js"))) {
        const js = readFileSync(join(shipped, file), "utf8");

        assert.doesNotMatch(js, /(?:from\s+|import\s*\(?\s*)["'](?!\.\/[\w-]+\.js["'])/, file);
        assert.doesNotMatch(js, /\b(?:store|openSheet|signOut|fetch|localStorage)\b/, file);
    }
});

const client = (generation: number) => `export default (pocket) => {
    const { h } = pocket;
    pocket.page({ id: 'notes', title: 'Notes', component: () => h('p', { id: 'notes' }, 'Notes') });
    pocket.rail({ id: 'pad', title: 'Notebook', icon: 'chat', badge: ${generation}, page: 'notes' });
    pocket.view({ slot: 'navigation', id: 'short', title: 'Short', component({ model, actions, parts }) {
        globalThis.navModel = model;
        globalThis.navActions = actions;
        return h('div', { id: 'short', 'data-version': ${generation} }, h(parts.Sessions),
            h('button', { id: 'my-tools', onClick: () => actions.open('core:tools') }, 'My tools'),
            h(parts.Pins));
    } });
    pocket.view({ slot: 'navigation', id: 'wrapped', title: 'Wrapped', component: ({ BuiltIn }) =>
        h('div', { id: 'wrapped' }, h(BuiltIn)) });
    pocket.view({ slot: 'navigation', id: 'bad', title: 'Broken', component() { throw Error('Not today'); } });
    pocket.contribute('core:navigation-menu', { id: 'menu', title: 'My menu', component: ({ model, actions }) =>
        h('button', { id: 'custom-menu', onClick: () => actions.open('appearance') }, model.type) });
};`;

test(
    "navigation can change, fail, reload and recover without losing order, pins, focus or the editor",
    real,
    async (t) => {
        const drop = join(root, "data", "extensions");

        mkdirSync(drop, { recursive: true });
        writeFileSync(
            join(drop, "short.ts"),
            `export default (_, web) => { web.client("short.js"); };`,
        );
        writeFileSync(join(drop, "short.js"), client(1));
        copyFileSync(`${shipped}.ts`, join(drop, "copy.ts"));
        cpSync(shipped, join(drop, "pocket-navigation"), { recursive: true });

        const app = await openApp(scriptedModel());
        const first = await newSession(app);
        const second = await newSession(app);
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: join(root, "nav"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const read = async <T>(expression: string) =>
            JSON.parse(await page.evaluate(`return JSON.stringify(${expression})`)) as T;
        const see = (expression: string) =>
            until(
                () => read<boolean>(`Boolean(${expression})`).catch(() => false),
                expression,
                10_000,
            );
        const has = (selector: string) =>
            see(`document.querySelector(${JSON.stringify(selector)})`);
        const tap = (selector: string) =>
            page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
        const choose = (id: string | null, slot = "navigation") =>
            page.evaluate(
                `(await import('/view-choices.js')).setViewChoice(${JSON.stringify(slot)}, ${JSON.stringify(id)})`,
            );
        const enable = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
        const pin = '[data-pin="ext:short:pad"]';
        const stock = ".desktop-rail:not([data-recovery]) > .rail-brand";

        await page.setViewport(wide);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${first}`);
        await has(stock);
        await has(".composer textarea");
        assert.equal(await read(`(await import('/views.js')).hasView('navigation')`), false);
        assert.equal(await read(`document.querySelector('.navigation-view') === null`), true);
        await page.evaluate(
            `globalThis.originalEditor = document.querySelector('.composer textarea')`,
        );
        await enable("short.ts", true);
        await see(
            `(await import('/views.js')).viewOptions('navigation').some(each => each.module === 'short')`,
        );
        await has(stock);
        await page.evaluate(
            `const button = document.querySelector('.rail-tools'); button.focus(); button.click()`,
        );
        await has('[aria-label="Pin Notebook to rail"]');
        await page.evaluate(`document.querySelector('.nav-menu .menu-row').focus()`);
        await page.press("End");
        await see(`document.activeElement.matches('.nav-menu .rail-pin-toggle')`);
        await tap('[aria-label="Pin Notebook to rail"]');
        await has(pin);
        assert.equal(
            await read(`document.querySelector('${pin} .rail-label').textContent`),
            "Notebook",
        );
        await page.press("Escape");
        await see(`document.activeElement.matches('.rail-tools')`);
        await tap(pin);
        await has("#notes");
        await has(`${pin}.on[aria-pressed=true]`);
        assert.equal(
            await read(`document.querySelector('.rail-tools').classList.contains('on')`),
            false,
        );
        await tap(pin);
        await has(".composer textarea");
        await page.evaluate(`
            globalThis.originalEditor = document.querySelector('.composer textarea');
            const { layoutItems, move } = await import('/slots.js');
            // New and Tiles have places in Layout even while the list is open.
            const before = layoutItems('rail').filter(x => !x.hidden).findIndex(x => x.item.id === 'core:activity');
            for (let n = 0; n < before; n++) move('rail', 'core:activity', -1);
        `);
        await see(`document.querySelector('.rail [data-nav]').dataset.nav === 'activity'`);

        await choose("ext:short:short");
        await has(`#short ${pin}`);
        await has("#short .rail-sessions");
        await has(".essential-nav [data-nav=account]");
        assert.ok(
            await read(`Object.isFrozen(navModel.entries) && navModel.entries.every(Object.isFrozen) &&
        navModel.shortcuts.every(s => Object.isFrozen(s) && !('cwd' in s) && !('subagents' in s))`),
        );
        await page.evaluate(
            `globalThis.stale = navActions; navActions.open('core:settings'); navActions.session(-1)`,
        );
        assert.equal(await read(`document.querySelector('.sheet-host') === null`), true);
        await page.setViewport(phone);
        await has(".mobile-rail #short");
        await tap("#my-tools");
        await has(".nav-menu[aria-label=Tools]");
        await page.press("Escape");
        await see(`!document.querySelector('.sheet-host')`);
        await page.setViewport(wide);
        await has(".desktop-rail #short");
        await page.evaluate(`globalThis.stale = navActions`);
        writeFileSync(join(drop, "short.js"), client(2));
        await app.loader.reload("short.ts");
        await has('#short[data-version="2"]');
        await see(`document.querySelector('${pin} .rail-count')?.textContent === '2'`);
        await page.evaluate(`stale.open('core:tools')`);
        assert.equal(await read(`document.querySelector('.sheet-host') === null`), true);
        await choose("ext:short:wrapped");
        await has("#wrapped .rail-tools");
        assert.equal(await read(`document.querySelectorAll('.rail [data-nav=account]').length`), 1);
        await choose("ext:short:bad");
        await has(stock);
        assert.ok(await read(`originalEditor === document.querySelector('.composer textarea')`));
        await choose(null);
        await choose("ext:short:menu", "core:navigation-menu");
        await tap(".rail-account");
        await has("#custom-menu");
        await tap("#custom-menu");
        await see(`(await import('/store.js')).store.state.sheet?.type === 'appearance'`);
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await choose(null, "core:navigation-menu");

        // The exact shipping files also run as a drop-in and receive no privilege through their name.
        await enable("copy.ts", true);
        await see(
            `(await import('/views.js')).viewOptions('navigation').some(each => each.module === 'copy')`,
        );
        await has(stock);
        await choose("ext:short:wrapped");
        await has("#wrapped .rail-activity");
        await tap("#wrapped .rail-activity");
        await has(".nav-menu[aria-label=Activity] .menu-row");
        await page.evaluate(`document.querySelector('.nav-menu .menu-row').focus()`);
        await enable("pocket-navigation.ts", false);
        await see(`!document.querySelector('.rail-brand')`);
        await has("#wrapped .rail-sessions");
        assert.equal(await read(`document.querySelectorAll('.rail [data-nav=account]').length`), 1);
        await see(
            `document.activeElement.querySelector('.menu-name')?.textContent === 'Running now'`,
        );
        await page.press("Escape");
        await choose("ext:copy:rail");
        await has(".navigation-view .rail-brand");
        await has(".navigation-view .rail-sessions");
        await choose(null);
        await has('[data-recovery="navigation"]');
        await tap(".essential-nav [data-nav=account]");
        await see(`document.querySelector('.nav-menu')?.innerText.includes('Appearance')`);
        await page.press("Escape");
        await enable("pocket-navigation.ts", true);
        await has(stock);
        await has(pin);
        assert.equal(
            await read(`document.querySelector('.rail [data-nav]').dataset.nav`),
            "activity",
        );
        await tap(".rail-sessions");
        await has(".rail-new");
        await see(`document.querySelectorAll('.rail-items .ws').length === 2`);
        const order = await read<number[]>(
            `(await import('/store.js')).workspaceOrder().map(s => s.id)`,
        );
        const tile = order.indexOf(Number(second)) + 1;

        assert.ok(tile > 0);
        await page.evaluate(`document.querySelector('.rail-sessions').focus()`);
        await page.press(`Alt+${tile}`);
        await see(
            `document.querySelector('.rail-items .ws.active')?.textContent.trim() === '${tile}'`,
        );
        await page.setViewport(phone);
        await has(".mobile-rail .rail-tools");
        await tap(".mobile-rail .rail-sessions");
        await has(`.home-list ${pin}`);
        await page.navigate(`${base}/s/${first}?noext=1`);
        await has(".mobile-rail[data-recovery]");
        await tap(".rail-tools");
        await see(`document.querySelector('.nav-menu')?.innerText.includes('Extensions')`);
        await page.press("Escape");
        await page.setViewport(wide);
        await has(".desktop-rail[data-recovery]");
        await has(".composer textarea");
        await page.navigate(`${base}/s/${first}?noext=0`);
        await has(stock);
        await has(pin);

        // A one-session viewer sees the same provider, without the private drop-in, New, or the other session.
        const { token } = app.config.addUser("One session", "viewer", [String(first)]);
        const guests = new Browsers({
            dataDir: join(root, "guest"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(() => guests.closeAll({ final: true }));
        const guest = await guests.open(1);

        await guest.setViewport(wide);
        await guest.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
        await guest.navigate(`${base}/s/${first}`);
        assert.ok(await guest.waitFor({ selector: stock }));
        await guest.evaluate(`document.querySelector('.rail-sessions').click()`);
        assert.ok(await guest.waitFor({ selector: ".rail-items .ws" }));
        assert.equal(
            await guest.evaluate(
                `return String(document.querySelectorAll('.rail-items .ws').length)`,
            ),
            "1",
        );
        assert.equal(
            await guest.evaluate(`return String(!!document.querySelector('.rail-new'))`),
            "false",
        );
        await guest.setViewport(phone);
        assert.ok(await guest.waitFor({ selector: ".mobile-rail .rail-tools" }));
        await guest.evaluate(`document.querySelector('.rail-tools').click()`);
        assert.ok(await guest.waitFor({ selector: ".nav-menu[aria-label=Tools] .menu-row" }));
        assert.doesNotMatch(
            await guest.evaluate(`return document.querySelector('.nav-menu').innerText`),
            /Notebook|Set up features/,
        );
    },
);
