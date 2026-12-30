/** The public examples run unchanged. A later test provider lets us revoke a route during a press. */
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");
const shots = process.env.POCKET_SHOTS;
const choice = "behavior:core:panel:launcher";
const state = `(await import('/store.js')).store.state`;
const selected = `(await import('/view-choices.js')).viewChoice('${choice}')`;
const active = ".launcher-item.on";
// The stock row also announces the platform's shortcut after a comma.
const label = `document.querySelector('${active}')?.ariaLabel.split(', ')[0]`;
const find = "Find in this session";
const deep = `${find} → Review desk (review) · review/pending`;

// Same address, updated declarations. Only the test imports these handles.
const probe = `export let body, opener;
export default function setup(pocket) {
    const pieces = ['review/pending'];
    body = pocket.page({id: 'index', title: 'Second desk', address: true,
        commandPieces: pieces, component: () => pocket.h('p', {}, 'Second desk')});
    pieces[0] = 'not-declared';
    opener = pocket.launcher({id:'review', label:'Second desk', page:'index'});
}`;

after(cleanUp);

test("a declared page filter opens directly; a stale, private or unlisted one cannot", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser");

        return;
    }

    mkdirSync(folder, { recursive: true });

    for (const file of ["review.ts", "review.js", "review-links.ts", "review-links.js"]) {
        copyFileSync(
            new URL(`../docs/examples/versions/${file}`, import.meta.url),
            join(folder, file),
        );
    }

    const model = scriptedModel((request) =>
        lastText(request).role !== "user"
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: "review-links.ts",
                          summary: "Open the pending review queue from Find in Launcher",
                      }),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const { app, id, page, base, see, type } = await screenBrowser(t, model);
    const person = owner(app);
    const enable = (on: boolean) => app.setExtensionEnabled(person, "review.ts", on);

    await enable(true);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`${state}.me?.role === 'owner' && (await import('/store.js')).viewSynced(${id})`);
    const mod =
        (await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)")) === "true"
            ? "Meta"
            : "Control";
    const settle = () =>
        page.evaluate(
            `await Promise.allSettled([...document.querySelectorAll('.sheet-host, .launcher, .ext-page')].flatMap(el => el.getAnimations({subtree:true})).filter(a => a.effect.getTiming().iterations === 1).map(a => a.finished))`,
        );

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await settle();
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const shot = async (name: string) => {
        if (shots) {
            mkdirSync(shots, { recursive: true });
            await settle();
            writeFileSync(join(shots, `${name}.jpg`), (await page.screenshot()).data, "base64");
        }
    };

    const close = async () => {
        await page.press("Escape");
        await see(`!document.querySelector('.sheet-host, .launcher, .ext-page')`);
    };

    const search = async (expected: string) => {
        await page.press(`${mod}+k`);
        await type(".launcher-input input", `>${find}`);
        await see(`${label} === ${JSON.stringify(expected)}`);
    };

    const stock = async () => {
        await page.press("Enter");
        await see(`${state}.sheet?.type === 'find' && !${state}.page && !location.hash`);
        await close();
    };

    await search(find);
    await close();
    await type(".composer textarea", "Change the Find destination in Launcher");
    await click(".send-button.ready");
    await see(
        `document.querySelector('.approval')?.innerText.includes('Turn on review-links.ts?')`,
    );
    await click(".approval .primary");
    await until(() => !app.isBusy(id), "owner approval");
    await see(`${selected} === 'ext:review-links:pending'`);
    await search(deep);
    await shot("deep-launcher");
    await page.evaluate(`document.querySelector('${active}').click()`);
    await see(`${state}.launcher && !${state}.page`);
    await page.press("Enter");
    await see(
        `document.querySelector('#review-pending h2')?.textContent === 'Needs me' && location.pathname === '/s/${id}' && location.hash === '#x/review/index/review%2Fpending'`,
    );
    await shot("deep-page");
    await page.evaluate("history.back()");
    await see(`!${state}.page && !location.hash && ${state}.conversationId === ${id}`);
    await search(deep);
    await click('.launcher-item[aria-label^="Find in this session (original)"]');
    await see(`${state}.sheet?.type === 'find' && !${state}.page`);
    await close();
    await page.press(`${mod}+f`);
    await see(`${state}.sheet?.type === 'find' && !${state}.page`);
    await close();
    t.diagnostic(
        "Approved examples: real Enter opens Needs me in one step. Back, original and Find shortcut work. Script click refused.",
    );

    await enable(false);
    await see(`!${state}.server.ui.some(x => x.module === 'review')`);
    await search(find);
    await stock();
    await enable(true);
    await search(deep);
    await close();
    await page.evaluate(
        `(await import('/store.js')).openSheet({type:'appearance',tab:'layout',area:'${choice}'})`,
    );
    await click(`[data-area="${choice}"] .layout-actions .ghost`);
    await see(`${selected} === null`);
    await close();
    await search(find);
    await stock();
    await page.evaluate(
        `(await import('/store.js')).openSheet({type:'appearance',tab:'layout',area:'${choice}'})`,
    );
    const undo = `[...document.querySelectorAll('.sheet-host:not(.leaving) button')].find(b => b.textContent.trim() === 'Undo')`;

    await see(undo);
    await page.evaluate(`${undo}.dataset.test = 'undo'`);
    await click('[data-test="undo"]');
    await see(`${selected} === 'ext:review-links:pending'`);
    await close();
    await search(deep);
    t.diagnostic("Off and Reset restore stock Find. On and Undo restore the declared destination.");

    writeFileSync(join(folder, "review.js"), probe);
    const changed = deep.replace("Review desk", "Second desk");
    const desk = `(await import(${state}.server.ui.find(x => x.module === 'review').url))`;

    await see(`${label} === '${changed}'`);
    // Capture the old row's press after revocation, before a redraw can replace the handler.
    await page.evaluate(`const desk = ${desk}; addEventListener('click', () => {
        const task = queueMicrotask;
        window.queueMicrotask = draw => setTimeout(draw, 100);
        try { desk.body.update({commandPieces:['review/done']}); }
        finally { window.queueMicrotask = task; }
    }, {once:true, capture:true});`);
    await click(active);
    await see(`${state}.launcher && !${state}.page && ${label} === '${find}'`);
    await stock();
    await page.evaluate(`${desk}.body.update({commandPieces:undefined})`);
    await search(find);
    await page.evaluate(`${desk}.body.update({commandPieces:['review/pending']})`);
    await see(`${label} === '${changed}'`);
    await page.evaluate(`${desk}.opener.update({listed:false})`);
    await see(`${label} === '${find}'`);
    await stock();
    t.diagnostic(
        "Live edit: revoked name blocks the stale press. Address alone and hidden opener both give only stock Find.",
    );
});
