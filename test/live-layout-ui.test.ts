/** Real owner messages, tool, browser registry and saved layout. Only the model is scripted. */
import {
    cleanUp,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import type { CustomizationInput } from "../src/server/customizations.ts";
import { createHandler } from "../src/server/http.ts";

const client = `export default function setup(pocket) {
    const { contribute, h } = pocket;
    const blank = { title: "Nothing", component: () => null };
    contribute("pocket-topbar.button", { id: "search", title: "Search", component: ({ model, BuiltIn }) => {
        if (window.breakSearch) throw new Error("test search failure");
        return model.button === "core:find" ? h("b", { class: "my-search" }, "Search") : h(BuiltIn);
    }});
    contribute("pocket-home.welcome", { id: "hello", title: "Hello", component: () => "Hello" });
    contribute("pocket-transcript.text", { id: "words", title: "Words", component: ({ BuiltIn }) =>
        h("span", { class: "badge-words" }, h(BuiltIn)) });
    contribute("pocket-composer.model", { id: "model", title: "Model", component: ({ BuiltIn }) =>
        h("span", { class: "badge-model" }, h(BuiltIn)) });
    contribute("activity", { id: "steps", title: "Steps", component: ({ BuiltIn }) =>
        h("div", { class: "badge-steps" }, h(BuiltIn)) });
    // A second option, the slot's own default and non-selectable points must not win.
    contribute("pocket-topbar.button", { ...blank, id: "second" });
    contribute("core:session-index", { ...blank, id: "index" });
    pocket.definePoint("note", { mode: "slot", title: "Note", default: "ext:badge:note" });
    contribute("badge.note", { ...blank, id: "note" });
    contribute("off.note", { ...blank, id: "absent" });
    contribute("pocket-sessions.row", { ...blank, id: "row" });
    contribute("pocket-files.viewer", { ...blank, id: "file", key: "csv", data: { reads: "text" } });
    contribute("core:assistant-home", { id: "home", title: "Shortcut", run() {} });
    contribute("core:open-file", { id: "open", title: "Open", run({ path, line }) {
        window.openedFile = { path, line, id: pocket.use("core:sessions").get().id };
    }});
    contribute("core:suggest-mentions", { id: "suggest", title: "Suggest", run(input) {
        const { query, signal, show } = input;
        if (query === null) return;
        window.suggestionKeys = Object.keys(input).sort();
        show({ items: [{ label: "Match " + query, text: "@" + query }] });
        signal.addEventListener("abort", () => {
            window.stoppedQuery = query;
            show({ items: [{ label: "Late match", text: "late" }] });
        }, { once: true });
    }});
}`;
const box = ".composer textarea";
const find = `document.querySelector('.topbar .find-toggle')`;
const choices = async (page: BrowserPage) =>
    JSON.parse(
        await page.evaluate(`JSON.stringify((await import('/view-choices.js')).viewChoices())`),
    );
const see = (page: BrowserPage, expression: string) =>
    until(async () => (await page.evaluate(`Boolean(${expression})`)) === "true", expression);

after(cleanUp);

test("change controls and child drawings in this conversation, with no detour to settings", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "badge.ts"),
        `export default (_, web) => { web.client("badge.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "badge.js"), client);
    writeFileSync(join(work, "sample.ts"), "// first\n// second\n");
    const prior = await openApp(scriptedModel(), undefined, undefined, undefined, {
        newProfile: true,
    });

    await prior.setOnboarding(owner(prior), "done");
    await prior.setExtensionEnabled(owner(prior), "badge.ts", true);
    await prior.setExtensionEnabled(owner(prior), "customization.ts", false);
    await prior.close();
    let next: CustomizationInput;
    let reply = "";
    let showedPath = false;
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role === "user") {
            return fauxAssistantMessage([fauxToolCall("apply_customization", next)], {
                stopReason: "toolUse",
            });
        }

        reply = text;

        if (next.kind === "extension" && !showedPath) {
            showedPath = true;

            return fauxAssistantMessage([fauxText("See `sample.ts:2`.")]);
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const app = await openApp(model);
    const id = await newSession(app);
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const tabs = new Browsers({
        dataDir: join(root, "layout"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await tabs.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;

    const open = async (index: number, safe = false, token = app.config.ownerToken) => {
        const page = await tabs.open(index, { viewport: VIEWPORTS.desktop });
        const next = encodeURIComponent(`/s/${id}${safe ? "?noext=1" : ""}`);

        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=${next}`);
        await see(
            page,
            safe
                ? `document.querySelector('${box}') && (await import('/safe-mode.js')).safeMode()`
                : token === app.config.ownerToken
                  ? `${find} && (await import('/extension-ui.js')).browserModuleState('badge')?.status === 'ready'`
                  : `${find} && document.querySelector('${box}')`,
        );
        await page.evaluate(`
            window.stayed = true;
            (await import('/store.js')).store.subscribe(({ conversationId, sheet, view }) => {
                window.stayed &&= !sheet && conversationId === ${id} && !view.approvals.length;
            });
        `);

        return page;
    };

    const other = await open(1);
    const page = await open(2);
    const guest = await open(4, false, app.config.addUser("Jo", "guest").token);

    const send = async (input: CustomizationInput, from = page) => {
        next = input;
        reply = "";
        await from.type({ selector: box }, input.summary);
        await see(from, `document.querySelector('.send-button.ready')`);
        await from.click({ selector: ".send-button.ready" });
        await until(() => reply !== "" && !app.isBusy(id), input.summary);

        return reply;
    };

    const undo = async () => {
        const selector = ".notice:not([hidden]):not(.leaving):has(.notice-action)";

        await see(
            page,
            `document.querySelector('${selector} .notice-action')?.innerText === 'Undo'`,
        );
        assert.equal((await page.click({ selector })).covered, undefined);
    };

    const hide = {
        kind: "layout",
        slot: "topbar",
        id: "core:find",
        action: "hide",
        summary: "Hide Find",
    } as const;

    // A prior opt-out survives a restart. Even a model that tries the unavailable tool changes nothing.
    assert.match(await send(hide), /Tool apply_customization is not available/);
    await see(page, find);
    await app.setExtensionEnabled(owner(app), "customization.ts", true);
    assert.match(await send(hide), /Only that browser knows/);
    await see(page, `!${find}`);
    await see(other, find);
    await undo();
    await see(page, find);

    const first = `document.querySelector('.composer .attach-button, .composer .model-chip')`;

    await see(page, `${first}.matches('.attach-button')`);
    const move = {
        kind: "layout",
        slot: "composer",
        id: "core:model",
        action: "earlier",
        summary: "Move Model before Attach",
    } as const;

    await send(move);
    await see(page, `${first}.matches('.model-chip')`);
    await see(other, `${first}.matches('.attach-button')`);
    await send({ ...move, action: "later", summary: "Put Model after Attach" });
    await see(page, `${first}.matches('.attach-button')`);
    await undo();
    await see(page, `${first}.matches('.model-chip')`);

    const pin = `(await import('/theme.js')).isRailPinned('core:running')`;

    await send({
        ...hide,
        slot: "rail",
        id: "core:running",
        action: "show",
        summary: "Pin Running",
    });
    await see(page, pin);
    await see(other, `!${pin}`);
    await undo();
    await see(page, `!${pin}`);

    const layout = `JSON.stringify((await import('/theme.js')).prefs().layout)`;
    const moved = await page.evaluate(layout);

    for (const [slot, item] of [
        ["topbar", "core:menu"],
        ["rail", "core:sessions"],
        ["topbar", "core:missing"],
        ["topbar", "core:browser"],
    ] as const) {
        await send({ ...hide, slot, id: item, summary: `Hide ${item}` });
        await see(
            page,
            `(await import('/store.js')).store.state.notices.at(-1)?.message === 'Layout unchanged.'`,
        );
    }

    assert.equal(await page.evaluate(layout), moved);
    // A later choice, even one that came before its storage event, retires the old Undo.
    await send(hide);
    await see(page, `!${find}`);
    await page.evaluate(`
        const saved = JSON.parse(localStorage.getItem('pocket.appearance'));
        saved.personal[(await import('/store.js')).store.state.me.id].layout.topbar.hidden['core:find'] = false;
        localStorage.setItem('pocket.appearance', JSON.stringify(saved));
    `);
    await undo();
    await see(page, find);
    assert.equal(
        await page.evaluate(
            `(await import('/theme.js')).prefs().layout.topbar.hidden['core:find']`,
        ),
        "false",
    );

    // The module started in both browsers. Only eligible drawings and actions become choices here.
    const before = { "file:csv": "ext:tables:old", "pocket-home.welcome": "ext:old:hello" };
    const use = {
        kind: "extension",
        file: "badge.ts",
        summary: "Use the Search button, welcome, words, model, steps and file actions",
    } as const;

    assert.deepEqual(await choices(page), {});
    await page.evaluate(
        `(await import('/view-choices.js')).setViewChoices(${JSON.stringify(before)})`,
    );
    await send(use);
    await see(page, `document.querySelector('.my-search')`);
    await see(
        page,
        `document.querySelector('.transcript .badge-words') && document.querySelector('.transcript .badge-steps') && document.querySelector('.composer .badge-model .model-chip')`,
    );
    assert.deepEqual(await choices(page), {
        ...before,
        "pocket-home.welcome": "ext:badge:hello",
        "pocket-topbar.button": "ext:badge:search",
        "pocket-transcript.text": "ext:badge:words",
        "pocket-composer.model": "ext:badge:model",
        activity: "ext:badge:steps",
        "core:open-file": "ext:badge:open",
        "core:suggest-mentions": "ext:badge:suggest",
    });

    const path = '.md code[data-path="sample.ts:2"]';
    const shown = `document.querySelector('.file-option .file-name')?.textContent.trim()`;

    const tapPath = async () => {
        await see(page, `document.querySelector('${path}')`);
        // The path moves while the preceding activity group folds. Wait for the actual tap target.
        await page.evaluate(`
            await new Promise(requestAnimationFrame);
            await Promise.allSettled(document.querySelector('.transcript')
                .getAnimations({ subtree: true })
                .filter((animation) => Number.isFinite(animation.effect.getComputedTiming().endTime))
                .map((animation) => animation.finished));
            await new Promise(requestAnimationFrame);
        `);
        assert.equal((await page.click({ selector: path })).covered, undefined);
    };

    const useFiles = async () => {
        await page.evaluate(`window.openedFile = null; window.stoppedQuery = null`);
        await tapPath();
        assert.deepEqual(JSON.parse(await page.evaluate(`JSON.stringify(window.openedFile)`)), {
            path: "sample.ts",
            line: 2,
            id: Number(id),
        });
        await page.type({ selector: box }, "Private text @sa");
        await see(page, `${shown} === 'Match sa'`);
        await page.type(undefined, "m", { append: true });
        await see(page, `window.stoppedQuery === 'sa' && ${shown} === 'Match sam'`);
        assert.equal(
            await page.evaluate(`window.suggestionKeys.join(',')`),
            "fresh,query,show,signal",
        );
        await page.type({ selector: box }, "");
    };

    await useFiles();
    const children = `document.querySelector('.badge-words, .badge-steps, .badge-model')`;

    for (const tab of [other, guest]) {
        await see(tab, find);
        assert.deepEqual(await choices(tab), {});
        assert.equal(await tab.evaluate(`!${children}`), "true");
    }

    await undo();
    await see(page, find);
    await see(page, `!${children}`);
    assert.deepEqual(await choices(page), before);
    assert.ok(app.loader.enabled("badge.ts"));
    await page.type({ selector: box }, "@sample");
    await see(page, `${shown} === 'sample.ts'`);
    await page.type({ selector: box }, "");

    // Both actions are core points. They must also be selectable with the stock Files module off.
    await app.setExtensionEnabled(owner(app), "pocket-files.ts", false);
    await see(page, `!(await import('/extension-ui.js')).browserModuleState('pocket-files')`);
    await send(use);
    await see(page, `document.querySelector('.my-search')`);
    await useFiles();
    await page.evaluate(`
        window.breakSearch = true;
        (await import('/view-choices.js')).setViewChoice('pocket-home.welcome', 'ext:later:hello');
    `);
    await see(page, find);
    await undo();
    assert.deepEqual(await choices(page), { ...before, "pocket-home.welcome": "ext:later:hello" });

    // Safe mode also gets a real, correctly scoped event. It must not save the choice.
    const safe = await open(3, true);

    assert.match(await send(hide, safe), /Only that browser knows/);
    assert.equal(await safe.evaluate(layout), "{}");

    for (const tab of [page, other, guest, safe]) {
        assert.equal(
            await tab.evaluate(`window.stayed && location.pathname === '/s/${id}'`),
            "true",
        );
    }

    // Undo while Files was off left no stale handler. The same tap uses the shipped one when it returns.
    await page.evaluate(`window.openedFile = null`);
    await tapPath();
    // Earlier notices can still cover the newest one in the stack.
    await see(
        page,
        `(await import('/store.js')).store.state.notices.at(-1)?.message === 'Nothing opens files here now: the Files extension is off, or still starting.'`,
    );
    assert.equal(
        await page.evaluate(`window.openedFile === null && !document.querySelector('.sheet')`),
        "true",
    );
    await app.setExtensionEnabled(owner(app), "pocket-files.ts", true);
    await see(
        page,
        `(await import('/extension-ui.js')).browserModuleState('pocket-files')?.status === 'ready'`,
    );
    await tapPath();
    await see(page, `document.querySelector('.sheet .file-line.on[data-line="2"]')`);
    assert.equal(await page.evaluate(`window.openedFile === null`), "true");
});
