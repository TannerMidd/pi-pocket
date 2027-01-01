/** Choose a real screen in chat. No test-only route, view choice or scripted client state. */
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const find = readFileSync(new URL("../docs/examples/find-screen.js", import.meta.url), "utf8");
const tags = `export default function setup({ contribute, h, ui }) {
    contribute("screen:session-tags:sheet:edit", {
        id: "labels", title: "Session labels",
        component({ BuiltIn, model, actions, parts }) {
            if (Object.keys(actions).join() !== "close" || Object.keys(parts).length ||
                !Object.isFrozen(model.sessions)) throw new Error("Unexpected screen contract");
            return [h(ui.Text, {}, "Labels for session " + model.sessions[0]), h(BuiltIn)];
        },
    });
    for (const id of ["appearance", "shortcuts", "extensions", "auth", "people", "spend"]) {
        contribute("screen:core:sheet:" + id, {
            id, title: "Wrap " + id, component: ({ BuiltIn }) => [h(ui.Text, {}, "Wrapped " + id), h(BuiltIn)],
        });
    }
}`;

const box = ".composer textarea";
const field = ".find-input";
const tagField = '[aria-label="Add a tag"]';
const wide = { ...VIEWPORTS.desktop, width: 1280, height: 800 };

const screens = await import(new URL("../web/screens.js", import.meta.url).href);
const { createPoints } = await import(new URL("../web/points.js", import.meta.url).href);

test("implicit screen points require live registrations and cannot claim privileged sheets", () => {
    const sheet = new Map([["a:b", { id: "a:b", title: "Status", settings: false }]]);
    const from = { locked: false, adds: { sheet } };
    const points = createPoints({
        record: (name: string) => (name === "plugin" ? from : undefined),
    });
    const name = screens.screenTarget("plugin", "sheet", "a:b");

    assert.deepEqual(points.definition(name).info.required, ["BuiltIn"]);
    assert.equal(points.definition("screen:plugin:page:a:b"), undefined);
    assert.equal(points.definition("screen:plugin:sheet:b"), undefined);
    from.locked = true;
    assert.equal(points.definition(name), undefined);
    from.locked = false;
    sheet.set("a:b", { id: "a:b", title: "Settings", settings: true });
    assert.equal(points.definition(name), undefined);
    sheet.clear();
    assert.equal(points.definition(name), undefined);

    // The internal cwd route has exactly 1 public address. Neither model exposes raw paths or messages.
    const folder = screens.screenInfo("core", "sheet", "cwd");
    const findInfo = points.definition("screen:core:sheet:find").info;

    assert.equal(points.definition("screen:core:sheet:cwd"), undefined);
    assert.equal(folder.target, "screen:core:sheet:folder");
    assert.deepEqual(folder.required, ["Places", "Entries", "Footer"]);
    assert.deepEqual(Object.keys(folder.schema.properties.entries.items.properties), [
        "id",
        "position",
    ]);
    assert.deepEqual(points.definition("screen:core:sheet:model").info.required, ["model:<id>"]);
    assert.deepEqual(findInfo.model, [
        "module",
        "kind",
        "id",
        "title",
        "conversationId",
        "activeId",
        "results",
    ]);
    assert.deepEqual(Object.keys(findInfo.schema.properties.results.items.properties), [
        "id",
        "position",
        "role",
    ]);
    assert.deepEqual(findInfo.actions, ["close", "clear", "jump"]);

    for (const id of ["account", "auth", "trust", "extensions", "spend", "providers", "people"]) {
        assert.equal(points.definition(`screen:core:sheet:${id}`), undefined);
    }
});

after(cleanUp);

test("a chosen screen keeps its host, guards the working parts, and restores them on Undo", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");
    // Beta 5 (design §2.4 rule 7): the owner lets Pi update these apps, so a save of their files goes live.
    let opened = false;

    const letPiUpdate = () => {
        // The first files are written before the app opens: nothing is on yet.
        if (!opened) {
            return;
        }

        for (const { transformation } of Object.values(app.config.extensionActivations)) {
            app.config.setPiUpdates(transformation, true);
        }
    };

    const edit = (name: string, source: string) => {
        letPiUpdate();
        writeFileSync(join(folder, `${name}.js`), source);
    };

    mkdirSync(folder, { recursive: true });

    for (const [name, source] of [
        ["find-screen", find],
        ["labels", tags],
    ] as const) {
        writeFileSync(
            join(folder, `${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
        edit(name, source);
    }

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        const file = text.endsWith("labels") ? "labels.ts" : "find-screen.ts";
        const apply = fauxToolCall("apply_customization", {
            kind: "extension",
            file,
            summary: text,
        });

        return fauxAssistantMessage([apply], { stopReason: "toolUse" });
    });
    const { app, id, page, base, see, type, open } = await screenBrowser(t, model);

    opened = true;
    const shown = (text: string) =>
        `document.querySelector('.sheet-body')?.innerText.includes(${JSON.stringify(text)})`;

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').click()`);
    };

    const choose = async (name: string) => {
        await type(box, `Show ${name}`);
        await click(".send-button.ready");
        await see(`document.querySelector('.approval')?.innerText.includes('Turn on ${name}.ts?')`);
        await click(".approval .primary");
        await until(() => !app.isBusy(id), "application of the owner's choice");
        await see(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    };

    const undo = () => click(".notice:not(.leaving):has(.notice-action)");

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    const fits = () =>
        see(
            `document.querySelector('.sheet-body').scrollWidth <= document.querySelector('.sheet-body').clientWidth + 1`,
        );

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await page.evaluate(`window.unchanged = document.querySelector('${box}')`);
    await choose("labels");
    await type(box, "Keep this draft");
    await open("Edit this session's tags");
    await see(shown(`Labels for session ${id}`));
    await fits();
    await undo();
    await see(`!${shown("Labels for session")} && document.querySelector('${tagField}')`);
    await until(() => !app.loader.enabled("labels.ts"), "Undo removes only the new wrapper");
    await close();

    await choose("labels");
    await open("Edit this session's tags");
    await see(shown(`Labels for session ${id}`));
    edit("labels", tags.replace("Labels for session", "Review labels on"));
    await see(shown(`Review labels on ${id}`));
    await page.setViewport(wide);
    await fits();
    edit("labels", tags.replace("h(BuiltIn)];", "null];"));
    await see(
        `!${shown("Review labels on")} && !${shown("Labels for session")} && document.querySelector('${tagField}')`,
    );
    edit("labels", tags);
    await see(shown(`Labels for session ${id}`));
    await type(tagField, "violet");
    await page.press("Enter");
    await click(".tags-buttons .primary:not(:disabled)");
    await see("!document.querySelector('.sheet-host')");
    await open("Edit this session's tags");
    await see(shown("violet"));
    await close();

    await open("Appearance");
    await see(shown("Wrapped appearance"));
    await click('.sheet-head [aria-label="Reset Appearance view"]');
    await see(`!${shown("Wrapped appearance")} && document.querySelector('.appearance-tabs')`);
    await close();
    await open("Keyboard shortcuts");
    await see(shown("Wrapped shortcuts"));
    await close();
    await open("Extensions");
    await see(`document.querySelector('.extension-library') && !${shown("Wrapped extensions")}`);
    await close();

    await choose("find-screen");
    await type(box, "Keep this draft");
    await open("Find in this session");
    await see(`document.activeElement.matches('${field}')`);
    await type(field, "Show");
    await see(shown("Open selected match"));
    await page.evaluate(`window.queryBox = document.activeElement`);
    await page.press("ArrowDown");
    const selected = await page.evaluate("queryBox.getAttribute('aria-activedescendant')");

    assert.match(selected, /^find-match-/);
    await undo();
    await see(
        `!${shown("Open selected match")} && document.querySelector('.find-result.on')?.id === '${selected}'`,
    );
    assert.equal(
        await page.evaluate(`document.activeElement === queryBox && queryBox.value === 'Show'`),
        "true",
    );
    await until(() => !app.loader.enabled("find-screen.ts"), "Undo restores the actual Find sheet");
    await close();

    await choose("find-screen");
    await type(box, "Keep this draft");
    await open("Find in this session");
    await see(shown("Open selected match"));
    await page.evaluate(`window.queryBox = document.activeElement`);
    await page.setViewport(VIEWPORTS.mobile);
    await fits();
    // A duplicate host part invalidates the entire view. Recovery preserves search and selection.
    edit("find-screen", find.replace("...rows,", "...rows, h(parts['result:' + model.activeId]),"));
    await see(`!${shown("Open selected match")} && document.querySelector('.find-result.on')`);
    edit("find-screen", find.replace("Open selected match", "Jump to selection"));
    await see(shown("Jump to selection"));
    assert.equal(
        await page.evaluate(`queryBox === document.activeElement && queryBox.value === 'Show'`),
        "true",
    );
    await click(".find-results .portable-button");
    await see(shown("Jump to selection")); // A synthetic click is not a press.
    await page.press("ArrowDown");
    const target = await page.evaluate("queryBox.getAttribute('aria-activedescendant')");

    assert.equal(
        (await page.click({ selector: ".find-results .portable-button" })).covered,
        undefined,
    );
    await see(
        `!document.querySelector('.sheet-host') && document.querySelector('#entry-${target.slice("find-match-".length)}.flash')`,
    );
    assert.equal(
        await page.evaluate(
            `location.pathname === '/s/${id}' && unchanged === document.querySelector('${box}') && unchanged.value === 'Keep this draft'`,
        ),
        "true",
    );
    assert.deepEqual(
        page
            .logs()
            .filter(
                ({ level, text }) =>
                    level === "error" &&
                    !text.includes("ext:labels:labels") &&
                    !text.includes("ext:find-screen:find-screen"),
            ),
        [],
    );
});
