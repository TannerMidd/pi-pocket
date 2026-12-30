/** Two independent choices in the real Find. A rule can never draw or hear its own results. */
import { cleanUp, lastText, owner, root, say, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const examples = new URL("../docs/examples/", import.meta.url);
const folder = join(root, "data", "extensions");
const field = ".find-input";
const box = ".composer textarea";
const draft = "Keep this draft";
const first = ".find-switch:nth-child(1)";
const second = ".find-switch:nth-child(2)";
const reset = '[aria-label="Reset Find in session view"]';
const target = "screen:core:sheet:find";
const drawing = "drawing:core:sheet:find";
const behavior = "behavior:core:sheet:find";
const rule = readFileSync(new URL("find-case.js", examples), "utf8");
const compact = readFileSync(new URL("find-compact.js", examples), "utf8");

// Trap any read of the original declaration after registration. A view in the same module would hear the results.
const guarded =
    rule.replace("export default function setup", "function setup") +
    `
export default function register({ contribute, h }) {
    window.reads = 0;
    window.ownModels = 0;
    setup({ contribute(point, spec) {
        const value = spec.data.match;
        Object.defineProperty(spec.data, "match", { get() {
            if (++window.reads !== 1) throw new Error("re-read rule data");
            return value;
        } });
        contribute(point, spec);
    } });
    contribute("${target}", { id: "own", title: "Own drawing", component({ BuiltIn }) {
        window.ownModels++;
        return [h("span", { id: "own" }, "Own"), h(BuiltIn)];
    } });
}`;

// Keep a previous drawing's jump and a row id. Try both on real presses after the rule changes the result set.
const probe = `export const pocketApi = 2;
export default function setup({ contribute, h }) {
    contribute("${target}", { id: "compact", title: "Inspect", component({ slot, model, actions, parts }) {
        window.report = { slot, model, parts: Object.keys(parts), actions: Object.keys(actions) };
        const hold = () => { window.was = actions; window.key = model.results[1].id; };
        return [h("button", { id: "hold", onClick: hold }, "Hold"),
            h("button", { id: "old", onClick: () => window.was.jump(model.activeId) }, "Old action"),
            h("button", { id: "key", onClick: () => actions.jump(window.key) }, "Old id"),
            h("button", { id: "now", onClick: () => actions.jump(model.activeId) }, "Jump"),
            ...model.results.map(({ id }) => h(parts["result:" + id], { key: id }))];
    } });
}`;

after(cleanUp);

test("Find composes a rule and a drawing from different modules, with independent recovery", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    for (const name of ["find-case", "find-compact"]) {
        for (const type of ["ts", "js"]) {
            copyFileSync(new URL(`${name}.${type}`, examples), join(folder, `${name}.${type}`));
        }
    }

    const question = "Where is the Port?";
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role === "user" && text.startsWith("Show ")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("apply_customization", {
                        kind: "extension",
                        file: `${text.slice(5)}.ts`,
                        summary: text,
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage(
            text === question ? "Portland." : text === "Which port?" ? "Port is open." : "Ready.",
        );
    });
    const { app, id, page, base, see, type, open, duringFind } = await screenBrowser(t, model);
    const edit = (name: string, js: string) => writeFileSync(join(folder, `find-${name}.js`), js);

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').click()`);
    };

    const press = async (selector: string) => {
        // The results can arrive while the sheet is still sliding up under the pointer.
        await see(
            `document.querySelector('${selector}')?.closest('.sheet')?.getAnimations().every(x => x.playState === 'finished')`,
        );
        assert.equal((await page.click({ selector })).covered, undefined);
    };

    const choose = async (name: string) => {
        await type(box, `Show find-${name}`);
        await click(".send-button.ready");
        await see(
            `document.querySelector('.approval')?.innerText.includes('Turn on find-${name}.ts?')`,
        );
        await click(".approval .primary");
        await until(() => !app.isBusy(id), "owner approval");
        await see(
            `document.querySelector('.notice:not(.leaving) .notice-action')?.innerText === 'Undo'`,
        );
        await type(box, draft);
    };

    const undo = () => click(".notice:not(.leaving):has(.notice-action)");

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    const find = async () => {
        await open("Find in this session");
        await see(`document.activeElement.matches('${field}')`);
    };

    const state = (hits: number, switches: string, label = "Compact results") =>
        see(`document.querySelectorAll('.find-result').length === ${hits} &&
            document.querySelector('.find-count')?.innerText.trim().endsWith('of ${hits}') &&
            [...document.querySelectorAll('.find-switch')].map(x => Number(x.ariaChecked === 'true')).join('') === '${switches}' &&
            (document.querySelector('.find-results [role=group]')?.ariaLabel ?? '') === '${label}'`);
    const hold = () =>
        page.evaluate(`window.typed = document.activeElement; typed.setSelectionRange(2, 2)`);
    const same = () =>
        see(`typed === document.activeElement && typed.value === 'Port' &&
        typed.selectionStart === 2 && typed.selectionEnd === 2 && document.querySelector('${box}').value === '${draft}'`);

    const layout = async () => {
        await open("Appearance");
        await click(".appearance-tabs button:nth-child(2)");
    };

    const area = (slot: string) => `[data-area="${slot}"]`;

    const pick = async (slot: string, index: number) => {
        await layout();
        await click(`${area(slot)} .layout-area-head`);
        await click(`${area(slot)} .layout-choice:nth-child(${index}) input`);
        await close();
        await find();
    };

    await say(app, id, question);
    await app.commands.reset(id, owner(app), "Fresh context");
    await say(app, id, "Which port?");
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);

    // Rule first. Undo the drawing while both are in use. It turns only the newly approved module off.
    await choose("case");
    await find();
    await type(field, "Port");
    await state(4, "00", "");
    await press(first);
    await close();
    await choose("compact");
    await find();
    await state(3, "10");
    await undo();
    await state(3, "10", "");
    await until(() => !app.loader.enabled("find-compact.ts"), "Undo drawing");
    await click(reset);
    await state(4, "", "");
    await close();
    await app.setExtensionEnabled(owner(app), "find-case.ts", false);

    // Reverse the approvals. Undo just the rule this time, then approve it again.
    await choose("compact");
    await find();
    await state(4, "");
    await close();
    await choose("case");
    await find();
    await state(3, "10");
    await undo();
    await state(4, "");
    await until(() => !app.loader.enabled("find-case.ts"), "Undo rule");
    await close();
    await choose("case");
    await find();
    await state(3, "10");
    await hold();
    await press(second);
    await state(2, "11");
    await same();
    await see(`(() => {
        const list = document.querySelector('.find-results');
        const [a, b] = Array.from(list.querySelectorAll('.find-result'), row => row.getBoundingClientRect());
        return a.top === b.top && b.left >= a.right && list.scrollWidth <= list.clientWidth;
    })()`);

    // Both change while the search is open. A failure leaves the other choice working.
    edit("compact", compact.replaceAll("Compact results", "Side by side"));
    await state(2, "11", "Side by side");
    await same();
    edit("case", rule.replace('look("word")', 'look("part")'));
    await state(3, "11", "Side by side");
    await same();
    edit("case", rule.replace('when: "words"', 'when: "missing"'));
    await state(4, "", "Side by side");
    await until(
        () => readFileSync(join(folder, ".status.json"), "utf8").includes("registration"),
        "rejected rule",
    );
    edit("case", rule);
    await state(2, "11", "Side by side");
    edit("compact", compact.replace("model.results.map", "model.results.slice(1).map"));
    await state(2, "11", "");
    await until(
        () => readFileSync(join(folder, ".status.json"), "utf8").includes('"problem": "view"'),
        "rejected drawing",
    );
    edit("compact", compact);
    await state(2, "11");
    await same();

    // Neither waiting key may survive a switch.
    await duringFind(second, async () => {
        await page.press("ArrowUp");
        await page.press("Enter");
        assert.equal(
            await page.evaluate("document.querySelector('.find-count').innerText.trim()"),
            "",
        );
        await page.evaluate(`document.querySelector('${second}').click()`);
    });
    await state(2, "11");
    await see("document.querySelector('.find-count').innerText.trim() === '1 of 2'");
    await same();

    // A real keyboard jump into earlier history and a close immediately after a switch.
    await page.press("ArrowUp");
    await see("document.querySelector('.find-count').innerText.trim() === '2 of 2'");
    await page.press("Enter");
    await see(
        `!document.querySelector('.sheet-host') && document.querySelector('[id^="entry-"].flash')?.innerText.includes('${question}')`,
    );
    await see(`document.querySelector('${box}').value === '${draft}'`);
    await find();
    await state(2, "11");
    await press(second);
    await close();
    await find();
    await state(3, "10");
    await type(field, "Por");
    await type(field, "Port");
    await see("document.querySelector('.find-count').innerText.trim() === '1 of 3'");

    // A saved action cannot act even when the same row is still active. An absent opaque id cannot jump either.
    edit("compact", probe);
    await press("#hold");
    await press(second);
    await state(2, "11", "");
    await press("#old");
    await press("#key");
    await state(2, "11", "");
    const report = JSON.parse(await page.evaluate("JSON.stringify(window.report)"));

    assert.equal(report.slot, target);
    assert.deepEqual(Object.keys(report.model).sort(), [
        "activeId",
        "conversationId",
        "id",
        "kind",
        "module",
        "results",
        "title",
    ]);
    assert.deepEqual(report.actions.sort(), ["clear", "close", "jump"]);
    assert.deepEqual(
        report.parts,
        report.model.results.map(({ id }: { id: string }) => `result:${id}`),
    );

    for (const row of report.model.results) {
        assert.deepEqual(Object.keys(row).sort(), ["id", "position", "role"]);
    }

    assert.doesNotMatch(JSON.stringify(report), /Port|Where is|draft|case|words/i);
    await close();
    await find();
    await state(2, "11", "");
    await press("#key");
    await state(2, "11", "");
    await press("#now");
    await see("!document.querySelector('.sheet-host')");
    await find();
    edit("compact", compact);
    await state(2, "11");
    await app.setExtensionEnabled(owner(app), "find-case.ts", false);
    await state(4, "");
    await app.setExtensionEnabled(owner(app), "find-case.ts", true);
    await state(2, "11");
    await close();

    // A Layout reset affects only the chosen side. Undo it, then try a provider offering both kinds.
    await layout();
    await click(`${area(drawing)} .layout-area-head`);
    await click(`${area(drawing)} .layout-actions .ghost`);
    await see(
        `document.querySelector('${area(behavior)} .layout-state')?.innerText.includes('Match case')`,
    );
    await see(`!document.querySelector('${area(drawing)} .layout-state')?.innerText`);
    await click(".layout-label .ghost");
    await close();
    await find();
    await state(2, "11");
    edit("case", guarded);
    await see("window.reads === 1");
    await state(2, "11");
    await close();
    await layout();
    await click(`${area(drawing)} .layout-area-head`);
    await page.evaluate(
        `Array.from(document.querySelectorAll('${area(drawing)} .layout-choice')).find(x => x.innerText.includes('Own drawing')).querySelector('input').click()`,
    );
    await close();
    await find();
    await state(4, "", "");
    await see("document.querySelector('#own') && ownModels > 0");
    await close();
    await pick(behavior, 2);
    await state(2, "11", "");
    await see("!document.querySelector('#own') && reads === 1");
    await click(reset);
    await state(4, "", "");
    await close();

    const restore = async (slots: Record<string, string>) => {
        const choices = { [owner(app).id]: slots };

        await page.evaluate(
            `localStorage.setItem('pocket.views', ${JSON.stringify(JSON.stringify(choices))})`,
        );
        await page.navigate(`${base}/s/${id}`);
        await see(`document.querySelector('${box}')`);
        await find();
        await type(field, "Port");
    };

    // Even a conflicting pair from storage cannot yield the rule's own results or reappear on fallback.
    const ruleId = "ext:find-case:find-case";

    await restore({ [drawing]: "ext:find-case:own", [behavior]: ruleId });
    await state(4, "00", "");
    await press(first);
    await state(3, "10", "");
    await see("reads === 1 && ownModels === 0");
    edit("case", guarded.replace('when: "words"', 'when: "missing"'));
    await state(4, "", "");
    await see("ownModels === 0");
    edit("case", guarded);
    await state(3, "10", "");
    await see("reads === 1 && ownModels === 0");

    // Older clients stored one untyped choice. Both forms survive, and the other choice can be added.
    await restore({ [target]: "ext:find-compact:compact" });
    await state(4, "");
    await close();
    await pick(behavior, 2);
    await state(4, "00");
    await restore({ [target]: ruleId });
    await state(4, "00", "");
    await see("reads === 1 && ownModels === 0");
    await close();
    await layout();
    await click(`${area(drawing)} .layout-area-head`);
    await page.evaluate(
        `Array.from(document.querySelectorAll('${area(drawing)} .layout-choice')).find(x => x.innerText.includes('Compact results')).querySelector('input').click()`,
    );
    await close();
    await find();
    await press(first);
    await state(3, "10");
    await see("reads === 1 && ownModels === 0");
    // A replacement reusing the chosen view's id as a rule cannot take over the other choice.
    edit("compact", rule.replace('id: "find-case"', 'id: "compact"'));
    await state(3, "10", "");
    edit("compact", compact);
    await state(3, "10");
    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(`document.querySelector('${box}')`);
    await find();
    await type(field, "Port");
    await state(4, "", "");
    assert.equal(await page.evaluate("typeof window.reads"), "undefined");
    assert.doesNotMatch(
        readFileSync(join(folder, ".status.json"), "utf8"),
        /Portland|Where is|Keep this draft/,
    );
});
