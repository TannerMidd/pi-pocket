/** One real provider, two devices, one independent guest. No credentials or state from a live install. */
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const phone = { width: 390, height: 844, scale: 1, mobile: true };
const wide = { width: 1280, height: 880, scale: 1, mobile: false };

function client(page: BrowserPage) {
    const run = (script: string) =>
        page.evaluate(`return await (async () => {
        const { store, openSheet, closeSheet, api } = await import('/store.js');
        const { prefs, setPrefs } = await import('/theme.js');
        const { layoutStatus } = await import('/layout-profiles.js');
        const { viewChoice } = await import('/view-choices.js');
        const status = layoutStatus();
        const box = document.querySelector('.sheet-host:not(.leaving) .saved-layouts');
        ${script}
    })()`);
    const see = (expression: string) =>
        until(
            async () =>
                (await run(`return Boolean(${expression})`).catch(() => "false")) === "true",
            expression,
            8_000,
        ).catch(async (failure) => {
            console.error(
                page
                    .logs()
                    .filter((log) => ["error", "warn", "exception"].includes(log.level))
                    .slice(-5),
            );
            console.error(
                await run(
                    `return JSON.stringify([status.error, status.size, status.dirty, box?.innerText])`,
                ).catch(String),
            );

            throw failure;
        });
    const button = (name: string) =>
        `Array.from(box.querySelectorAll('button')).find(b => b.innerText.trim() === '${name}')`;

    const click = async (name: string) => {
        await see(`box && ${button(name)} && !${button(name)}.disabled`);
        await run(`${button(name)}.click()`);
    };

    const pick = (selector: string, text: string) =>
        run(`
        const menu = box.querySelector('${selector}');
        menu.value = Array.from(menu.options).find(option => option.text.includes('${text}')).value;
        menu.dispatchEvent(new Event('change', { bubbles: true }));
    `);

    const appearance = async () => {
        await run(`openSheet({type: 'appearance', tab: 'layout'})`);
        await see("box && status.available");
        await run(`box.querySelector('[aria-expanded=false]')?.click()`);
        await see("box.querySelector('[aria-expanded=true]')");
    };

    const shot = async (name: string) => {
        if (process.env.POCKET_SHOTS) {
            await page.waitFor({ ms: 350 });
            const { data } = await page.screenshot();

            writeFileSync(
                join(process.env.POCKET_SHOTS, `${name}.jpg`),
                Buffer.from(data, "base64"),
            );
        }
    };

    return { run, see, page, click, pick, appearance, shot };
}

test(
    "responsive presets, private live profiles and revision-safe drafts",
    {
        skip: !findBrowser() && "no Chromium-based browser on this machine",
    },
    async (t) => {
        const dir = join(root, "data", "extensions");

        mkdirSync(dir, { recursive: true });

        for (const file of ["reading-room.ts", "reading-room.js", "trace.ts", "trace.js"]) {
            copyFileSync(new URL(`../docs/examples/${file}`, import.meta.url), join(dir, file));
        }

        const app = await openApp(scriptedModel());
        const handle = createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart() {} });
        let resumeHome: (() => void) | undefined;
        const server = createServer((request, response) => {
            if (request.url === "/?slow-home") {
                resumeHome = () => handle(request, response);

                return;
            }

            return handle(request, response);
        });
        const browsers = new Browsers({
            dataDir: join(root, "layouts"),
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
        await app.setExtensionEnabled(owner(app), "reading-room.ts", true);
        await app.setExtensionEnabled(owner(app), "trace.ts", true);
        const session = await newSession(app);

        await say(app, session, "Private session body");
        const recent = await newSession(app);

        await say(app, recent, "Latest session");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const guest = app.config.addUser("Guest", "guest");

        const signIn = async (index: number, token: string) => {
            const c = client(await browsers.open(index));

            await c.page.setViewport(index === 2 ? phone : wide);
            await c.page.navigate(`${base}/manifest.webmanifest`);
            await c.page.evaluate(
                `await fetch('/login', { method: 'POST', body: new URLSearchParams({ token: ${JSON.stringify(token)} }) })`,
            );
            await c.page.navigate(`${base}/`);
            await c.see("store.state.me && store.state.sessionsLoaded");

            return c;
        };

        const a = await signIn(1, app.config.ownerToken);
        const b = await signIn(2, app.config.ownerToken);
        const g = await signIn(3, guest.token);
        const selector = 'select[aria-label="Saved layout"]';
        const preset = 'select[aria-label="Extension presets"]';

        await a.run(`
            setPrefs({theme:'nord', motion:'reduced', layout:{topbar:{hidden:{'core:people':false}}}});
            const {setViewChoice} = await import('/view-choices.js');
            setViewChoice('custom.slot/private/path','ext:mine:private');
            setViewChoice('core:composer-editor','ext:mine:editor');
            setViewChoice('layer:core:sheet:find/ext:demo:hint','ext:demo:hint');
    `);
        await a.appearance();
        await a.see(`box.querySelector('${preset}')`);
        await a.pick(preset, "Review ·");
        await a.click("Try preset");
        await a.see(
            `prefs().theme === 'gruvbox' && prefs().split.ratio === 0.6 && document.body.innerText.includes('Review next')`,
        );
        await a.click("Save as…");
        await a.click("Save layout");
        await a.see(`!status.busy && status.base?.name === 'Review'`);
        await a.shot("saved-wide");
        const profile = owner(app).savedLayouts!.items[0]!;

        assert.doesNotMatch(
            JSON.stringify(profile),
            /private|path|motion|session body|token|themeCache|composer-editor/i,
        );
        assert.equal(await g.run(`return (await api('layouts')).items.length`), "0");
        assert.equal(
            await g.run(`
        try { await api('layouts', ${JSON.stringify({ ...profile, person: owner(app).id })}, {method: 'PUT'}); }
        catch (error) { return error.status; }
    `),
            "403",
        );
        await g.appearance();
        await g.see(`!box.querySelector('${preset}') && !box.innerText.includes('Review')`);
        await b.appearance();
        await b.see(`!status.base && status.size === 'phone' && status.items.length === 1`);
        await b.pick(selector, "Review");
        await b.see(`prefs().theme === 'gruvbox' && viewChoice('home') === 'ext:reading-room:review' &&
        prefs().railPins[0] === 'core:extensions' && prefs().layout.topbar.order[0] === 'core:people'`);
        await b.see(
            `!viewChoice('core:composer-editor') && viewChoice('layer:core:sheet:find/ext:demo:hint') === 'ext:demo:hint'`,
        );
        await b.shot("saved-phone");
        await b.see(`box.scrollWidth <= box.clientWidth`);
        await b.run("closeSheet()");
        await b.page.setViewport(wide);
        await b.see(`status.size === 'wide' && !status.base && prefs().theme !== 'gruvbox'`);
        await b.page.setViewport(phone);
        await b.see(`status.size === 'phone' && prefs().theme === 'gruvbox'`);

        // Live changes and Undo reach a follower with Appearance closed. The original choices stay local.
        await a.run(`setPrefs({ density: 'compact' })`);
        await a.click("Save");
        await b.see(`!box && prefs().density === 'compact'`);
        await a.click("Undo save");
        await b.see(`prefs().density === 'comfortable'`);
        await a.run(`closeSheet()`);
        await a.see(
            `!box && Array.from(document.querySelectorAll('button')).some(b => b.innerText.includes('Review next'))`,
        );
        await a.run(
            `Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Review next')).click()`,
        );
        await a.see(
            `store.state.conversationId === ${session} && document.querySelector('.workspace-divider.across')?.ariaValueNow === '60'`,
        );
        await a.run(`
            const control = document.querySelector('[aria-label="Pane 2 options"]');
            control.value = '${recent}';
            control.dispatchEvent(new Event('change',{bubbles:true}));
        `);
        await a.see(
            `document.querySelector('.workspace-reader-scroll')?.innerText.includes('Latest session')`,
        );
        await a.shot("review-reader");

        // Keep a local edit during a network failure. A new remote version races the old draft.
        await b.appearance();
        await b.run(`
        window.onlineFetch = window.fetch;
        window.fetch = (url, options) => url === '/api/layouts' ? Promise.reject(new TypeError('Failed to fetch')) : window.onlineFetch(url,options);
        setPrefs({ density: 'tight' });
    `);
        await b.click("Save");
        await b.see("status.error && status.dirty");
        await a.appearance();
        await a.run(`setPrefs({ density: 'compact' })`);
        await a.click("Save");
        await a.see("status.canUndo");
        await b.run(`window.fetch = window.onlineFetch`);
        await b.page.navigate(`${base}/`);
        await b.see(`status.stale && prefs().density === 'tight'`);
        await b.appearance();
        await b.shot("stale-phone");
        await b.click("Use latest");
        await b.see(`prefs().density === 'compact' && !status.dirty`);
        await b.run(`setPrefs({ text: 17 })`);
        await b.click("Save");
        await a.see(`prefs().text === 17 && !status.canUndo`);
        assert.equal(
            await a.run(`
        try { await api('layouts', ${JSON.stringify({ ...profile, person: owner(app).id, values: null })}, {method:'PUT'}); }
        catch (error) { return error.status; }
    `),
            "409",
        );
        assert.equal(
            await a.run(`
        const current = await api('layouts');
        const item = current.items[0];
        item.values.split.first.sessionId = 12;
        try { await api('layouts', { ...item, person: current.person }, {method:'PUT'}); }
        catch (error) { return error.status; }
    `),
            "400",
        );

        // Reset all is a local change until Save. Undo restores the same named layout.
        await a.run(
            `Array.from(document.querySelectorAll('.layout-label button')).find(b => b.innerText === 'Reset all').click()`,
        );
        await a.see(`status.dirty && !viewChoice('home') && !prefs().split`);
        await b.see(`!status.dirty && viewChoice('home') === 'ext:reading-room:review'`);
        await a.run(
            `Array.from(document.querySelectorAll('.layout-label button')).find(b => b.innerText === 'Undo').click()`,
        );
        await a.see(
            `!status.dirty && viewChoice('home') === 'ext:reading-room:review' && prefs().split.ratio === 0.6`,
        );

        // Focus supplies a second real Home action. The person's explicit override wins.
        await a.run(`closeSheet()`);
        await a.see(`!box && history.state?.pocket?.layers === 0`);
        assert.equal((await a.page.navigate(`${base}/`)).error, undefined);
        await a.see(`document.body.innerText.includes('Review next')`);
        await a.appearance();
        await a.pick(preset, "Focus");
        await a.click("Try preset");
        await a.see(
            `prefs().layout.topbar.hidden['core:people'] === false && !viewChoice('workspace') && document.body.innerText.includes('Resume latest · Latest session')`,
        );
        await a.click("Save as…");
        await a.click("Save layout");
        await a.see(`!status.busy && status.items.length === 2 && status.base?.name === 'Focus'`);
        await b.see(`status.items.length === 2 && status.base?.name === 'Review'`);
        await a.click("Remove");
        await a.see(
            `!status.busy && status.items.length === 1 && !status.base && prefs().theme === 'nord'`,
        );
        await a.pick(selector, "Review");
        await a.see(`document.body.innerText.includes('Review next')`);

        // Losing a preset in preview restores the prior layout. The saved id survives but cannot run.
        await a.pick(preset, "Focus");
        await a.click("Try preset");
        await a.see(
            `prefs().sidebar === 'rail' && viewChoice('home') === 'ext:reading-room:resume'`,
        );
        await app.setExtensionEnabled(owner(app), "reading-room.ts", false);
        await a.see(
            `!status.preview && prefs().theme === 'gruvbox' && !(await import('/views.js')).hasView('home')`,
        );
        await a.see(
            `document.body.innerText.includes('Jump back in') && viewChoice('home') === 'ext:reading-room:review'`,
        );
        // A trusted local grant can survive reload here. No profile can transfer that grant.
        await a.run(
            `document.querySelector('[data-area="conversation"] .layout-area-head').click()`,
        );
        const input = `[data-area="conversation"] .layout-choice:last-of-type input`;
        const authorized = `(await import('/views.js')).viewAccess('conversation', 'transcript')`;

        await a.see(
            `document.querySelector('${input}')?.parentElement.innerText.includes('Reads session history')`,
        );
        await a.run(`document.querySelector('${input}').focus()`);
        await a.page.press("Space");
        await a.see(authorized);
        await a.click("Save");
        await b.see(`viewChoice('conversation') === 'ext:trace:events' && !${authorized}`);
        await a.page.navigate(`${base}/`);
        await a.see(authorized);
        await a.appearance();
        await a.pick(selector, "This browser");
        await a.see(`!${authorized}`);
        await a.see(
            `prefs().theme === 'nord' && !status.base && viewChoice('custom.slot/private/path') === 'ext:mine:private'`,
        );
        await b.see(`localStorage.getItem('pocket.person.${owner(app).id}:layout.phone')`);
        const beforeSignOut = b.page.logSeq;

        // Sign out ends with a new document. An evaluation that runs while it replaces the old one
        // fails, so read the cache only in the new document, once it has loaded.
        await b.run(`void (await import('/store.js')).signOut()`);
        await until(
            () =>
                b.page.logs(beforeSignOut).some(({ level }) => level === "nav") &&
                !browsers.state(2).loading,
            "the new document after sign-out",
        );
        assert.equal(
            await b.page.evaluate(
                `localStorage.getItem('pocket.person.${owner(app).id}:layout.phone')`,
            ),
            "null",
            "sign out clears the private cache",
        );
        await g.see(`!status.items.length && !status.base && !viewChoice('home')`);

        // The guest closes Appearance with a real click while the request for a new document waits.
        // The step back for the closed sheet must not abort that navigation. The step is due 40 ms
        // after the close, before the sheet's exit ends, so the old document reports that exit.
        // Evaluations can wait for the new document, so they cannot observe the old one here.
        await g.see(`box && history.state?.pocket?.layers === 1`);
        await g.run(`
            setPrefs({motion:'full'});
            const host = box.closest('.sheet-host');
            const removed = new MutationObserver(() => {
                if (!host.isConnected) {
                    removed.disconnect();
                    console.info('Appearance closed');
                }
            });
            removed.observe(host.parentNode, {childList:true});
        `);
        const { x, y } = await g.page.locate({ selector: '.sheet-head [aria-label="Close"]' });
        const home = g.page.navigate(`${base}/?slow-home`);

        await until(() => !!resumeHome, "the request for Home");
        await g.page.input([{ type: "click", x, y }]);
        await until(
            () => g.page.logs().some((log) => log.text === "Appearance closed"),
            "sheet exit",
        );
        resumeHome!();
        assert.equal((await home).error, undefined);
        await g.see(`location.search === '?slow-home' && store.state.sessionsLoaded && !box`);
    },
);
