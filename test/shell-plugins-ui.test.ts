// The installed shell parts in one session. A switch in one part must not strand the user in another.
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { clickNavigation } from "./navigation-click.ts";

test(
    "a session on Home reaches the Files dock through Navigation, with independent recovery controls",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async (t) => {
        const folder = join(root, "data", "extensions");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, "arrange.ts"),
            `/** Arrange. */\nexport default (_, web) => { web.client("arrange.js", {access:"view"}); };`,
        );
        writeFileSync(
            join(folder, "arrange.js"),
            `
            globalThis.arrangeLoaded = true;
            export default function setup(pocket) {
                const { h } = pocket;
                pocket.contribute('workspace', { id: 'windows', title: 'My windows', component: ({ parts, model, BuiltIn }) =>
                    model.wide ? [h(parts.Main), h(parts.Sidebar), h(parts.Panel)] : h(BuiltIn) });
                pocket.contribute('topbar', { id: 'header', title: 'My header', component: ({ parts }) =>
                    [h(parts.Title), h(parts.Items)] });
                pocket.contribute('pocket-transcript.text', { id: 'words', title: 'My words', component: ({ BuiltIn }) =>
                    h('span', { class: 'my-words' }, h(BuiltIn)) });
                pocket.contribute('pocket-composer.model', { id: 'model', title: 'My model', component: ({ actions, model }) =>
                    h('button', { class: 'my-model', onClick: actions.chooseModel }, model.shortModel) });
            }`,
        );
        const app = await openApp(scriptedModel(), undefined, undefined, undefined, {
            newProfile: true,
        });
        const id = await newSession(app);
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const tabs = new Browsers({
            dataDir: join(root, "shell"),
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
        await app.setOnboarding(owner(app), "done");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await tabs.open(1);
        const count = async (selector: string) =>
            Number(
                await page.evaluate(
                    `document.querySelectorAll(${JSON.stringify(selector)}).length`,
                ),
            );

        const one = async (selector: string) => {
            try {
                await until(async () => (await count(selector)) === 1, `one ${selector}`);
            } catch (error) {
                t.diagnostic(
                    await page.evaluate(`return JSON.stringify({
                    body: document.body.innerText.slice(-900),
                    places: [...document.querySelectorAll('[data-place]')].map(b => b.dataset.place),
                    sheet: (await import('/store.js')).store.state.sheet?.type,
                    hits: document.querySelectorAll(${JSON.stringify(selector)}).length
                })`),
                );

                throw error;
            }
        };

        const click = async (selector: string) => {
            await one(selector);
            await clickNavigation(page, { selector });
        };

        const toggle = (file: string, enabled: boolean) =>
            app.setExtensionEnabled(owner(app), file, enabled);

        const editor = ".pane .composer textarea";
        const draft = "Not sent when the windows change";
        const history = "Keep these words from the earlier turn";
        const nested = {
            topbar: "ext:arrange:header",
            "pocket-transcript.text": "ext:arrange:words",
            "pocket-composer.model": "ext:arrange:model",
        };

        const protectedInput = async () => {
            await one(editor);
            await one('.composer [data-part="send-button"]');
            await one(".pane main.scroller");
            await one('[data-part="transcript"]');
            await one(".transcript .user-row .prompt");
            await one(".transcript .reply .md");

            for (const row of [".user-row .prompt", ".reply .md"]) {
                assert.equal(
                    await page.evaluate(
                        `document.querySelector('.transcript ${row}').textContent.includes(${JSON.stringify(history)})`,
                    ),
                    "true",
                );
            }

            await one(".topbar .navigation-trigger");
            assert.equal(await page.evaluate(`document.querySelector('${editor}').value`), draft);
        };

        const choose = (views: Record<string, string>) =>
            page.evaluate(
                `(await import('/view-choices.js')).setViewChoices(${JSON.stringify(views)})`,
            );

        await toggle("arrange.ts", true);
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/`);
        await one(".splash-row");
        await one(".rail-brand");
        await one(".sidebar .session-tabs");
        await one(".sessions");
        await toggle("pocket-navigation.ts", false);
        await one('[data-recovery="navigation"] [data-nav="account"]');
        await click(".splash-row");
        await until(
            async () =>
                (await page.evaluate(`(await import('/store.js')).store.state.conversationId`)) ===
                String(id),
            "the session picked on Home",
        );
        await toggle("pocket-navigation.ts", true);
        await one(".topbar .navigation-trigger");
        await one(".layout > .sidebar > .resize-handle");
        await one(".pane > .topbar .title-sub");
        await one(".composer-row .model-caret");
        await say(app, id, history);
        await one(".transcript .user-row .prompt[title]");
        await one(".transcript .reply .answer-actions");
        await one(editor);
        await page.type({ selector: editor }, draft);
        await page.evaluate(
            `document.querySelector('${editor}').setSelectionRange(2, 9, 'backward')`,
        );
        await choose({ workspace: "ext:arrange:windows", ...nested });
        await one(".composer-row .my-model");
        await one(".transcript .my-words");
        await one(".layout > .pane + .sidebar > .resize-handle");
        await one(".pane .topbar-view .title-sub");
        await one(".sidebar .session-tabs");
        await one(".sessions");
        await protectedInput();
        assert.deepEqual(
            JSON.parse(
                await page.evaluate(
                    `const box = document.querySelector('${editor}'); return JSON.stringify([document.activeElement === box, box.selectionStart, box.selectionEnd, box.selectionDirection])`,
                ),
            ),
            [true, 2, 9, "backward"],
        );
        await click(".desktop-rail:not([data-recovery]) .rail-tools");
        await click('.sheet-host [data-place="files"]');
        await one(".files-tile");
        await until(
            async () => (await count('.sheet-host [data-place="files"]')) === 0,
            "Tools to close",
        );
        await protectedInput();
        // Restore the installed workspace under the chosen header, without closing the dock.
        await choose(nested);
        await one(".layout > .sidebar + .pane .topbar-view .title-sub");
        await one(".files-tile");
        await protectedInput();
        await one(".composer-row .my-model");
        await one(".transcript .my-words");
        await click(".rail-brand");
        await one(".splash-row");
        await until(
            async () => (await count(".files-tile")) === 0,
            "the Files panel to leave Home",
        );
        await toggle("pocket-home.ts", false);
        await one(".pane .empty .button.primary");
        await one(".desktop-rail .rail-tools");
        await toggle("pocket-home.ts", true);
        await one(".splash-row");
        await page.setViewport(VIEWPORTS.mobile);
        await one(".home-list .sessions");
        await one(".mobile-rail .rail-account");
        await one(".home-list .session-tabs");
        await one(".sessions");
        await click('.home-list [data-tab="priority"]');
        await one('.home-list [data-group="quiet"]');
        await toggle("pocket-sessions.ts", false);
        await until(async () => (await count(".session-tabs")) === 0, "the plain Home list");
        await one(".home-list .new-button");
        await one(".sessions");
        await click(`.home-list .session-row[data-id="${id}"] .session`);
        await protectedInput();
        await one(".pane .topbar-view .title-sub");
        await page.setViewport(VIEWPORTS.desktop);
        await one(".sidebar .sessions .new-button");
        await one(".sessions");
        assert.equal(await count(".session-tabs"), 0);
        await toggle("pocket-sessions.ts", true);
        await one(".sidebar .session-tabs");
        await one(".sessions");
        await protectedInput();

        // The same selected children survive a reload. Each parent can leave and return independently.
        await page.navigate(`${base}/s/${id}`);
        await one(".composer-row .my-model");
        await one(".transcript .my-words");
        await protectedInput();
        await toggle("pocket-transcript.ts", false);
        await until(
            async () => (await count(".transcript .my-words, .transcript .prompt[title]")) === 0,
            "plain transcript",
        );
        await one(".composer-row .my-model");
        await protectedInput();
        await toggle("pocket-transcript.ts", true);
        await one(".transcript .my-words");
        await toggle("pocket-composer.ts", false);
        await one(".composer-row .model-chip");
        assert.equal(await count(".composer .model-caret, .my-model"), 0);
        await one(".transcript .my-words");
        await protectedInput();
        await toggle("pocket-composer.ts", true);
        await one(".composer-row .my-model");
        await protectedInput();

        // A fresh document must not evaluate even the selected drop-in. Core keeps the exits and input.
        await page.navigate(`${base}/s/${id}?noext=1`);
        await one(".sidebar .sessions .new-button");
        await one(".sessions");
        assert.equal(await count(".session-tabs"), 0);
        await one('[data-recovery="navigation"] [data-nav="account"]');
        await protectedInput();
        assert.equal(
            await page.evaluate(
                `(await import('/safe-mode.js')).safeMode() && !globalThis.arrangeLoaded`,
            ),
            "true",
        );
        assert.equal(await count(".topbar-view, .workspace-view, .resize-handle, .files-tile"), 0);
        await click(".topbar .navigation-trigger");
        await one(".sheet-host .nav-menu");
        await page.press("Escape");
        await until(async () => (await count(".sheet-host")) === 0, "safe mode menu to close");
        await page.type({ selector: editor }, "Still editable");
        assert.equal(
            await page.evaluate(
                `document.querySelector('${editor}').value.endsWith('Still editable')`,
            ),
            "true",
        );
        await page.evaluate(`(await import('/safe-mode.js')).leaveSafeMode()`);
        await one(".layout > .sidebar > .resize-handle");
        await one(".pane .topbar-view .title-sub");
        await one(".composer-row .my-model");
        await one(".transcript .my-words");
        await one(editor);
    },
);
