/** The open Find sheet with an owner's rule: what it finds changes, and all the rest of Find stays the app's. */
import { cleanUp, lastText, owner, root, say, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const examples = new URL("../docs/examples/", import.meta.url);
const rule = readFileSync(new URL("find-from.js", examples), "utf8");
const box = ".composer textarea";
const field = ".find-input";
const long = `${"left ".repeat(4000)}a zebra crossing ${"right ".repeat(4000)}`;

after(cleanUp);

test("an owner's rule changes what the open Find finds, and every way back works", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });

    for (const name of ["find-from", "find-exact", "quiet-note"]) {
        for (const type of ["ts", "js"]) {
            copyFileSync(new URL(`${name}.${type}`, examples), join(folder, `${name}.${type}`));
        }
    }

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);
        const call =
            role !== "user"
                ? undefined
                : text === "Leave it"
                  ? fauxToolCall("quiet_note", { text: long, summary: "Roads" })
                  : text.startsWith("Show ")
                    ? fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: `${text.slice(5)}.ts`,
                          summary: text,
                      })
                    : undefined;

        return call
            ? fauxAssistantMessage([call], { stopReason: "toolUse" })
            : fauxAssistantMessage(
                  text.includes("parser") ? "Finished on staging. The deploy is out." : "Ready.",
              );
    });
    const { app, id, page, base, see, type, open } = await screenBrowser(t, model);

    await app.setExtensionEnabled(owner(app), "quiet-note.ts", true);
    await say(app, id, "Leave it");
    await until(() => !app.isBusy(id), "the long note");
    await say(app, id, "Is the deploy of the parser out?");
    await app.commands.reset(id, owner(app), "Start again");
    await say(app, id, "What is the import port?");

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

    const openFind = async () => {
        await open("Find in this session");
        await see(`document.activeElement.matches('${field}')`);
    };

    /** The results as they show: who, the words, and what is marked. */
    const found = async (count: number) => {
        await see(
            count === 0
                ? `document.querySelector('.find-empty strong') && !document.querySelector('.find-result')`
                : `document.querySelectorAll('.find-result').length === ${count}`,
        );

        return JSON.parse(
            await page.evaluate(`JSON.stringify([...document.querySelectorAll('.find-result')].map((row) => [
                row.querySelector('.find-who').innerText.trim(),
                row.querySelector('.find-snippet').innerText.trim(),
                [...row.querySelectorAll('mark')].map((mark) => mark.innerText).join('|'),
            ]))`),
        ) as string[][];
    };

    const reply = ["Pi", "Finished on staging. The deploy is out.", "Finished|deploy"];
    const query = "deploy from:pi finished";

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);

    // The app's own Find: the words as they were typed.
    await openFind();
    await type(field, query);
    await found(0);
    await type(field, "zebra");
    assert.deepEqual((await found(1))[0]!.slice(0, 1), ["Note"]);
    await type(field, query);
    await close();

    // The rule of the example, in the same sheet with the same search: a reply from before the new context.
    await choose("find-from");
    await type(box, "Keep this draft");
    await openFind();
    assert.equal(await page.evaluate(`document.activeElement.value`), query);
    assert.deepEqual(await found(1), [reply]);
    await see(`document.querySelector('[aria-label="Reset Find in session view"]')`);

    // A long input that the view cut is still read whole.
    await type(field, "crossing zebra from:note");
    assert.equal((await found(1))[0]![2], "zebra|crossing");
    // Only who said it: each entry from its start, nothing marked. Then the keyboard, and the count.
    await type(field, "from:pi -ready");
    const mine = await found(await count());

    assert.ok(
        mine.every(([who, , marks]) => who === "Pi" && marks === ""),
        JSON.stringify(mine),
    );

    // A broken edit: the app's own rule, with the search, the focus and the sheet as they were.
    await type(field, query);
    await found(1);
    await page.evaluate("window.typed = document.activeElement");
    writeFileSync(join(folder, "find-from.js"), rule.replace('"start"', '"regex"'));
    await found(0);
    await until(
        () => readFileSync(join(folder, ".status.json"), "utf8").includes("registration"),
        "the refusal for the author",
    );
    writeFileSync(join(folder, "find-from.js"), rule);
    assert.deepEqual(await found(1), [reply]);
    assert.equal(
        await page.evaluate(
            `typed === document.activeElement && typed.value === ${JSON.stringify(query)}`,
        ),
        "true",
    );

    // Enter jumps to it, in the history from before the new context.
    await page.press("Enter");
    await see(
        `!document.querySelector('.sheet-host') && document.querySelector('[id^="entry-"].flash')?.innerText.includes('Finished on staging')`,
    );
    assert.equal(
        await page.evaluate(`document.querySelector('${box}').value === 'Keep this draft'`),
        "true",
    );

    // Safe mode, then Layout and the sheet's own Reset view.
    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(`document.querySelector('${box}')`);
    await openFind();
    await type(field, query);
    await found(0);
    await page.navigate(`${base}/s/${id}?noext=0`);
    await see(`document.querySelector('${box}') && !location.search.includes('noext=1')`);
    await open("Appearance");
    await click(".appearance-tabs button:nth-child(2)");
    const area = '[data-area="behavior:core:sheet:find"]';
    const state = (text: string) =>
        see(`document.querySelector('${area} .layout-state').innerText.trim() === '${text}'`);

    await click(`${area} .layout-area-head`);
    await state("Every word, with from: and -");
    await click(`${area} .layout-actions .ghost`);
    await state("");
    await close();
    await openFind();
    await type(field, query);
    await found(0);
    await close();

    // Chosen again there. A press on a result jumps too.
    await open("Appearance");
    await click(".appearance-tabs button:nth-child(2)");
    await click(`${area} .layout-area-head`);
    await click(`${area} .layout-choice:nth-child(2) input`);
    await state("Every word, with from: and -");
    await close();
    await openFind();
    await type(field, query);
    await found(1);
    assert.equal((await page.click({ selector: ".find-result" })).covered, undefined);
    await see(
        `!document.querySelector('.sheet-host') && document.querySelector('[id^="entry-"].flash')?.innerText.includes('Finished on staging')`,
    );
    await openFind();
    await found(1);
    await click('[aria-label="Reset Find in session view"]');
    await found(0);
    await close();

    // A rule that finds less, and Undo while the sheet shows.
    await type(box, "");
    await choose("find-exact");
    await openFind();
    await type(field, "por");
    await found(0);
    await type(field, "port");
    assert.equal((await found(1))[0]![2], "port");
    await type(field, "por");
    await undo();
    assert.equal((await found(1))[0]![2], "por");
    await until(() => !app.loader.enabled("find-exact.ts"), "Undo turns the module off again");

    // The rule is the owner's: no other person gets the module.
    await app.setExtensionEnabled(owner(app), "find-from.ts", true);

    const names = (role: "owner" | "guest") =>
        app.webs.clients({ ...owner(app), role } as never).map((each) => each.module);

    assert.ok(names("owner").includes("find-from"));
    assert.ok(!names("guest").includes("find-from"));
    assert.deepEqual(
        page.logs().filter(({ level, text }) => level === "error" && !text.includes("find-from")),
        [],
    );

    /** How many the sheet says there are, once it has read the history. */
    async function count() {
        await see(`/of \\d/.test(document.querySelector('.find-count')?.innerText)`);
        await see(`!document.querySelector('.find-note')`);

        return Number(
            await page.evaluate(
                `Number(document.querySelector('.find-count').innerText.split(' of ')[1])`,
            ),
        );
    }
});
