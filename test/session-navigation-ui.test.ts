import { cleanUp, context, loopback, openApp, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

test("phone tabs own their edges and searches and sidebar folds keep the list's place", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "navigation-ui"),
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
    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        for (let i = 1; i <= 60; i++) {
            items[String(1000 + i)] = {
                title: "Print " + i,
                cwd: "/proofs",
                createdAt: i,
                updatedAt: i,
                archived: false,
                ...(i === 59 ? { linkedFrom: { id: 1060 } } : {}),
            };
        }
    }, context);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/`);
    assert.ok(await page.waitFor({ selector: ".home-list .session" }));
    const edges = await page.evaluate(`
        const tabs = [...document.querySelectorAll('.home-list [role=tab]')];
        return JSON.stringify(tabs.map(tab => {
            const b = tab.getBoundingClientRect();
            return document.elementFromPoint(b.right - 4, b.top + b.height / 2)
                ?.closest('[role=tab]')?.dataset.tab;
        }));
    `);

    assert.deepEqual(JSON.parse(edges), ["priority", "recent", "folders", "archived"]);
    const folds = await page.evaluate(`
        const { setPrefs } = await import('/theme.js');
        const frame = () => new Promise(requestAnimationFrame);
        const button = document.querySelector('.home-list [data-family-toggle="1060"]');
        const next = document.querySelector('.home-list .session-row[data-id="1058"]');
        const moving = () => next.getAnimations().some(a => a.effect.getKeyframes().some(k => k.translate));
        const result = [];
        button.focus();
        for (const motion of ['full', 'reduced']) {
            setPrefs({ motion });
            await frame();
            button.click();
            await frame();
            const opening = moving();
            setPrefs({ motion: 'reduced' });
            await frame();
            const afterOptOut = moving();
            button.click();
            await frame();
            result.push([opening, afterOptOut, button.getAttribute('aria-expanded'),
                document.activeElement === button]);
        }
        return JSON.stringify(result);
    `);

    assert.deepEqual(JSON.parse(folds), [
        [true, false, "false", true],
        [false, false, "false", true],
    ]);
    await page.evaluate(`document.querySelector('.home-list [data-tab=recent]').focus()`);
    await page.press("ArrowRight");
    assert.equal(await page.evaluate(`return document.activeElement.dataset.tab`), "folders");
    await page.evaluate(`document.querySelector('.home-list .search input').focus()`);
    await page.press("ArrowDown");
    await page.press("ArrowDown");
    assert.equal(
        await page.evaluate(`
            const rows = document.querySelectorAll('.home-list .session');
            return String(document.activeElement === rows[1]);
        `),
        "true",
    );
    // At this width the three shortcuts fit on one line. Reusing the filter hint's measurements
    // for even one frame can wrap that line and move the scroll anchor after restoration.
    await page.setViewport({ ...VIEWPORTS.mobile, width: 360 });
    const positions = await page.evaluate(`
        const { store } = await import('/store.js');
        store.set({ sessions: store.state.sessions.map(s =>
            s.id === 1057 ? { ...s, waiting: true } : s.id === 1056 ? { ...s, busy: true } : s
        ) });
        const list = document.querySelector('.home-list .session-items');
        const input = document.querySelector('.home-list .search input');
        const frame = () => new Promise(requestAnimationFrame);
        const search = async value => {
            input.value = value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await frame();
            await frame();
        };
        await frame();
        list.scrollTop = 600;
        await frame();
        await search('Print 54');
        const matches = list.scrollTop;
        await search('');
        const restored = list.scrollTop;
        const shortcuts = list.querySelectorAll('.family-index-link').length;
        document.querySelector('[data-tab=archived]').click();
        await frame();
        document.querySelector('[data-tab=recent]').click();
        await frame();
        return JSON.stringify([matches, restored, list.scrollTop, shortcuts]);
    `);

    assert.deepEqual(JSON.parse(positions), [0, 600, 600, 3]);

    await page.setViewport(VIEWPORTS.desktop);
    assert.ok(await page.waitFor({ selector: ".sidebar .session-items" }));
    const reversal = await page.evaluate(`
        const { setPrefs } = await import('/theme.js');
        const frame = () => new Promise(requestAnimationFrame);
        const list = document.querySelector('.sidebar .session-items');
        const button = document.querySelector('.sidebar [data-nav=sessions]');
        setPrefs({ motion: 'full' });
        list.scrollTop = 480;
        await frame();
        button.click();
        await frame();
        const held = list.isConnected && !!list.closest('[inert]');
        button.click();
        await frame();
        return JSON.stringify([held, list.isConnected, !!list.closest('[inert]'), list.scrollTop]);
    `);

    assert.deepEqual(JSON.parse(reversal), [true, true, false, 480]);

    // Only the default of the saved version migrates. A later drag to that width must stick.
    const reloadWidth = async () => {
        await page.navigate(`${base}/`);
        assert.ok(await page.waitFor({ selector: ".sidebar .session-items" }));

        return Number(
            await page.evaluate(`return String(document.querySelector('.sidebar').offsetWidth)`),
        );
    };

    for (const [version, width, expected] of [
        [1, 432, 376],
        [1, 344, 344],
        [2, 432, 432],
        [2, 344, 376],
    ] as const) {
        await page.evaluate(`
            localStorage.setItem('pocket.softTiles', '${version}');
            localStorage.setItem('pocket.appearance', JSON.stringify({sidebarWidth: ${width}, motion: 'reduced'}));
        `);
        assert.equal(await reloadWidth(), expected);
    }

    await page.evaluate(`(await import('/theme.js')).setPrefs({sidebarWidth: 344})`);
    assert.equal(await reloadWidth(), 344);
    await page.evaluate(
        `document.querySelector('.sidebar > .resize-handle').dispatchEvent(new MouseEvent('dblclick'))`,
    );
    assert.equal(await reloadWidth(), 376);
    assert.equal(
        await page.evaluate(`
            (await import('/theme.js')).setPrefs({motion: 'full'});
            return String('sidebarWidth' in JSON.parse(localStorage.getItem('pocket.appearance')));
        `),
        "false",
    );
});
