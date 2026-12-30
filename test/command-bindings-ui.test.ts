/** One selected public declaration. Only the model and its drop-in are fixtures. No module gets the presses. */
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import type { CommandBindings } from "../types/pocket.d.ts";

const target = "screen:core:panel:launcher";
const choice = "behavior:core:panel:launcher";
const data: CommandBindings = {
    bindings: [
        { from: "core:artifacts", to: "core:all-artifacts", when: { layout: "phone" } },
        { from: "core:widgets", to: "core:artifacts", when: { context: "session" } },
        { from: "core:all-artifacts", to: "core:widgets", when: { surface: "tools" } },
        { from: "core:schedules", to: "core:background", when: { surface: "activity" } },
        { from: "core:schedules", to: "core:find", when: { surface: "menu" } },
        { from: "core:find", to: "core:schedules", when: { layout: "wide" } },
    ],
};
const moduleText = `export default function setup({ contribute, h }) {
    contribute("${target}", { id: "open", title: "My destinations", data: ${JSON.stringify(data)} });
    contribute("${target}", { id: "group", title: "My results", component({ BuiltIn }) {
        return h("div", { id: "results-only" }, h(BuiltIn));
    } });
}`;
const read = (selector: string) => `document.querySelector('${selector}')`;
const input = ".launcher-input input";
const active = ".launcher-item.on";
const places = '.places-sheet [data-place="artifacts"]';
const area = `[data-area="${choice}"]`;
const shots = process.env.POCKET_SHOTS;

after(cleanUp);

test("one command choice on five real surfaces: scoped labels, fresh presses and stock recovery", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "destinations.ts"),
        `export default (_, web) => web.client("destinations.js", { access: "owner" });`,
    );
    writeFileSync(join(folder, "destinations.js"), moduleText);
    const model = scriptedModel((request) =>
        lastText(request).role !== "user"
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: "destinations.ts",
                          summary: "Change command destinations and group launcher results",
                      }),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const { app, id, page, base, see, type } = await screenBrowser(t, model);

    for (const file of ["artifacts.ts", "background.ts", "schedules.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }

    const press = async (selector: string) => {
        await see(read(selector));
        await page.evaluate(`${read(selector)}.focus()`);
        await page.press("Enter");
    };

    const settled = () =>
        page.evaluate(
            `await Promise.allSettled([...document.querySelectorAll('.sheet-host, .launcher')].flatMap(el => el.getAnimations({subtree:true})).filter(a => a.effect.getTiming().iterations === 1).map(a => a.finished))`,
        );

    const click = async (selector: string) => {
        await see(read(selector));
        await settled();
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const snap = async (name: string) => {
        if (shots) {
            mkdirSync(shots, { recursive: true });
            await settled();
            writeFileSync(join(shots, `${name}.jpg`), (await page.screenshot()).data, "base64");
        }
    };

    const sheet = `((await import('/store.js')).store.state.sheet?.type ?? null)`;

    const close = async () => {
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await see(`!${read(".sheet-host")} && !${read(".launcher")}`);
    };

    const show = async (kind: string, extra = {}) => {
        await close();
        await page.evaluate(
            `(await import('/store.js')).openSheet(${JSON.stringify({ type: kind, ...extra })})`,
        );
        await see(`${sheet} === '${kind}' && ${read(".sheet-host:not(.leaving)")}`);
    };

    const opened = async (kind: string) => {
        await see(`${sheet} === '${kind}' && !${read(".launcher")}`);
        t.diagnostic(`Opened ${kind}`);
    };

    const search = async (name: string) => {
        const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await close();
        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(input, `>${name}`);
        await see(`${read(active)}?.ariaLabel.startsWith(${JSON.stringify(name)})`);
    };

    const row = async (text: string) => {
        const found = `[...document.querySelectorAll('.sheet-host:not(.leaving) button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`;

        await see(found);
        await page.evaluate(`${found}.dataset.testRow = 'now'`);
        await click('[data-test-row="now"]');
    };

    const login = async (token: string) => {
        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
        await see(`${read(".composer textarea")} && (await import('/store.js')).viewSynced(${id})`);
    };

    await login(app.config.ownerToken);
    await type(".composer textarea", "Group command destinations");
    await press(".send-button.ready");
    await see(`${read(".approval")}?.innerText.includes('Turn on destinations.ts?')`);
    await press(".approval .primary");
    await until(() => !app.isBusy(id), "owner approval");
    await see(`${read(".notice-action")}?.innerText === 'Undo'`);
    await see(
        `(await import('/view-choices.js')).viewChoice('${choice}') === 'ext:destinations:open'`,
    );
    await search("Artifacts");
    await see(
        `${read(active)}.ariaLabel.startsWith('Artifacts → All artifacts') && ${read('.launcher-item[aria-label^="Artifacts (original)"]')}`,
    );
    await snap("phone-launcher");
    await page.evaluate(`${read(active)}.click()`);
    await see(`${read(active)} && ${sheet} === null`);
    await page.press("Enter");
    await opened("all-artifacts");
    await search("Artifacts");
    await click('.launcher-item[aria-label^="Artifacts (original)"]');
    await opened("artifacts");
    await show("places");
    await see(`${read(places)}?.ariaLabel === 'Artifacts → All artifacts'`);
    await see(
        `[...document.querySelectorAll('.place.command-destination .place-label')].every(el => el.scrollWidth <= el.clientWidth + 1)`,
    );
    await snap("phone-places");
    await click(places);
    await opened("all-artifacts");
    await show("places");
    await click('.places-sheet [data-place="widgets"]');
    await opened("artifacts");
    await show("menu", { section: "all" });
    await click('.places [data-place="artifacts"]');
    await opened("all-artifacts");
    await show("activity");
    await row("Scheduled messages → Background");
    await opened("background");

    // A real press on a still-painted row, before this tab can draw the new visit. Do not run either action.
    await show("places");
    await see(`${read(places)}?.ariaLabel === 'Artifacts → All artifacts'`);
    await page.evaluate(`const { store } = await import('/store.js');
        addEventListener('click', () => {
            const before = store.state.board;
            const task = queueMicrotask;
            window.queueMicrotask = draw => setTimeout(draw, 100);
            store.set({ board: 'running' }); store.set({ board: before });
            window.queueMicrotask = task;
        }, { once: true, capture: true })`);
    await click(places);
    assert.equal(await page.evaluate(sheet), "places");
    await close();
    await show("places");
    await see(`${read(places)}?.ariaLabel === 'Artifacts → All artifacts'`);
    // Model the server replacing a shipped module with an installed edit just as the press arrives.
    await page.evaluate(`const { store } = await import('/store.js');
        const server = store.state.server;
        window.restoreList = () => store.set({server});
        addEventListener('click', () => {
            store.note({ server: { ...server, ui: server.ui.map(entry => entry.module === 'pocket-artifact-views' ? {...entry, edit: {revision: 'edited'}} : entry) } });
        }, { once: true, capture: true })`);
    await click(places);
    assert.equal(await page.evaluate(sheet), "places");
    await page.evaluate("restoreList()");
    await close();

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    await search("Artifacts");
    assert.doesNotMatch(await page.evaluate(`${read(active)}.ariaLabel`), /→|original/);
    await page.press("Escape");
    await search("Find in this session");
    await see(
        `${read(active)}.ariaLabel.startsWith('Find in this session → Scheduled messages') && ${read("#results-only")}`,
    );
    await snap("wide-launcher");
    await click(active);
    await opened("schedules");
    await close();
    await page.press(
        (await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)")) === "true"
            ? "Meta+f"
            : "Control+f",
    );
    await opened("find");
    await show("tools");
    await see(
        `${read(".tool-row.rail-all-artifacts")}?.ariaLabel.startsWith('All artifacts → Widgets')`,
    );
    await snap("wide-tools");
    await click(".tool-row.rail-all-artifacts");
    await opened("widgets");
    await show("menu", { section: "context" });
    await row("Scheduled messages → Find in this session");
    await opened("find");
    await show("appearance", { tab: "layout", area: choice });
    await see(`${read(area)}?.innerText.includes('Command destinations')`);
    await snap("wide-layout");
    await press(`${area} .layout-actions .ghost`);
    await see(`(await import('/view-choices.js')).viewChoice('${choice}') === null`);
    await search("Find in this session");
    await see(`${read("#results-only")} && !${read(active)}.ariaLabel.includes('→')`);
    await page.press("Escape");
    await show("appearance", { tab: "layout", area: choice });
    await row("Undo");
    await search("Find in this session");
    await see(`${read(active)}.ariaLabel.includes('→')`);
    await page.press("Escape");
    await app.setExtensionEnabled(owner(app), "schedules.ts", false);
    await see(`!(await import('/automations.js')).schedulesAvailable()`);
    await search("Find in this session");
    assert.doesNotMatch(await page.evaluate(`${read(active)}.ariaLabel`), /→|original/);
    await page.press("Escape");
    await app.setExtensionEnabled(owner(app), "schedules.ts", true);
    await see(`(await import('/automations.js')).schedulesAvailable()`);
    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(read(".composer textarea"));
    await search("Find in this session");
    assert.doesNotMatch(await page.evaluate(`${read(active)}.ariaLabel`), /→|original/);
    await page.press("Escape");
    await page.navigate(`${base}/s/${id}?noext=0`);
    await see(`${read(".composer textarea")} && (await import('/store.js')).viewSynced(${id})`);
    await search("Find in this session");
    await see(`${read(active)}?.ariaLabel.includes('→')`);
    await app.setExtensionEnabled(owner(app), "destinations.ts", false);
    await see(`!${read(active)}?.ariaLabel.includes('→') && !${read("#results-only")}`);
    await page.press("Escape");
    await app.setExtensionEnabled(owner(app), "destinations.ts", true);
    await search("Find in this session");
    await see(`${read(active)}?.ariaLabel.includes('→')`);
    // A failed drawing must not take out the selected binding. Save to live via the watched module.
    writeFileSync(
        join(folder, "destinations.js"),
        moduleText.replace(
            'return h("div",',
            'throw Error("results unavailable"); return h("div",',
        ),
    );
    await until(
        () => page.logs().some((entry) => entry.text.includes("results unavailable")),
        "the deliberately broken drawing was refused",
    );
    await see(`!${read("#results-only")} && ${read(active)}?.ariaLabel.includes('→')`);
    await click(active);
    await opened("schedules");
    const guest = app.config.addUser("Sage", "guest");

    await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}&next=/s/${id}`);
    await click('form[action="/login"] button[type="submit"]');
    await see(`(await import('/store.js')).store.state.me?.role === 'guest'`);
    await see(`(await import('/store.js')).viewSynced(${id})`);
    await search("Find in this session");
    assert.doesNotMatch(await page.evaluate(`${read(active)}.ariaLabel`), /→|original/);
    await page.press("Enter");
    await opened("find");
});
