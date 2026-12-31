/** Find switches keep focus, selection and drafts across input methods and changing rules. */
import { cleanUp, lastText, owner, root, say, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Connection } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";

const examples = new URL("../docs/examples/", import.meta.url);
const rule = readFileSync(new URL("find-case.js", examples), "utf8");
const box = ".composer textarea";
const field = ".find-input";
const draft = "Keep this draft";

after(cleanUp);

test("Find switches preserve the search across mouse, touch, keyboard and a broken edit", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");
    const status = () => readFileSync(join(folder, ".status.json"), "utf8");

    mkdirSync(folder, { recursive: true });

    for (const type of ["ts", "js"]) {
        copyFileSync(new URL(`find-case.${type}`, examples), join(folder, `find-case.${type}`));
    }

    const answers: Record<string, string> = {
        "Where is the Port?": "The import port is 80.",
        "İİ İstanbul: open the port": "Port is open.",
    };
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        return role === "user" && text.startsWith("Show ")
            ? fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: `${text.slice(5)}.ts`,
                          summary: text,
                      }),
                  ],
                  { stopReason: "toolUse" },
              )
            : fauxAssistantMessage(answers[text] ?? "Ready.");
    });

    // The browser's own connection, to touch the page as a finger does.
    const send = Connection.prototype.send;
    let touch: (type: string, touchPoints: object[]) => Promise<unknown>;

    t.mock.method(Connection.prototype, "send", function (this: Connection, ...given) {
        if (given[2] !== undefined) {
            touch = (type, touchPoints) =>
                send.call(this, "Input.dispatchTouchEvent", { type, touchPoints }, given[2]);
        }

        return send.apply(this, given);
    } as typeof send);

    const { app, id, page, base, see, type, open } = await screenBrowser(t, model);

    await say(app, id, "Where is the Port?");
    await app.commands.reset(id, owner(app), "Start again");
    await say(app, id, "İİ İstanbul: open the port");

    const read = async <T>(script: string) =>
        JSON.parse(await page.evaluate(`JSON.stringify(${script})`)) as T;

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
        await type(box, draft);
    };

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    // A click or a tap goes to where the switch was when it was measured. On a phone the sheet slides up for 410 ms,
    // so wait until it stands still: a slow runner otherwise presses the gap below the switch.
    const openFind = async () => {
        await open("Find in this session");
        await see(`document.activeElement.matches('${field}')`);
        await see("document.querySelector('.sheet').getAnimations().length === 0");
    };

    /** The results as they show: who, and what is marked. */
    const finds = async (...expected: string[]) => {
        const script = `[...document.querySelectorAll('.find-result')].map((row) =>
            [row.querySelector('.find-who'), ...row.querySelectorAll('mark')].map((each) => each.innerText.trim()).join(' '))`;

        await see(`JSON.stringify(${script}) === ${JSON.stringify(JSON.stringify(expected))}`);

        if (expected.length === 0) {
            await see("document.querySelector('.find-empty strong')");
        }
    };

    const switches = async (...expected: string[]) =>
        see(
            `[...document.querySelectorAll('.find-switch')].map((each) => each.innerText.trim() + ' ' + (each.ariaChecked === 'true' ? 'on' : 'off')).join() === ${JSON.stringify(expected.join())}`,
        );

    /** Remember the field and what is in it, with the caret in the middle. `same` says that none of it changed. */
    const hold = () =>
        page.evaluate(`(() => {
            const typed = document.querySelector('${field}');

            typed.setSelectionRange(2, 2);
            window.same = ((value) => () =>
                typed.isConnected && document.activeElement === typed && typed.value === value &&
                typed.selectionStart === 2 && typed.selectionEnd === 2 &&
                document.querySelector('${box}').value === ${JSON.stringify(draft)})(typed.value);
        })()`);

    const same = async () => assert.equal(await page.evaluate("same()"), "true");

    const tap = async (selector: string) => {
        const point = await read<{ x: number; y: number }>(`(() => {
            const { x, y, width, height } = document.querySelector('${selector}').getBoundingClientRect();

            return { x: x + width / 2, y: y + height / 2 };
        })()`);

        await touch("touchStart", [point]);
        await touch("touchEnd", []);
    };

    const first = ".find-switch:nth-child(1)";
    const second = ".find-switch:nth-child(2)";
    const all = ["Pi Port", "You port", "Pi port", "You Port"];

    // The app's own Find has no switches.
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await openFind();
    await type(field, "Port");
    await finds(...all);
    await switches();
    await close();

    // The same search opens with the rule, also with a letter before the match that is longer when it is small.
    await choose("find-case");
    await openFind();
    await finds(...all);
    await switches("Match case off", "Whole words off");

    // A mouse, then a finger: the field keeps the keyboard, the caret and the search.
    await hold();
    assert.equal((await page.click({ selector: first })).covered, undefined);
    await finds("Pi Port", "You Port");
    await switches("Match case on", "Whole words off");
    await same();
    await type(field, "Por");
    await finds("Pi Por", "You Por");
    await hold();
    await tap(second);
    await finds();
    await switches("Match case on", "Whole words on");
    await same();
    await tap(second);
    await finds("Pi Por", "You Por");
    await same();

    // The keyboard: Tab goes past Clear to the switch, which keeps it.
    await page.press("Tab");
    await page.press("Tab");
    assert.equal(await page.evaluate(`document.activeElement.matches('${first}')`), "true");
    await page.evaluate("window.pressed = document.activeElement");
    await page.press("Space");
    await finds(...all.map((each) => each.slice(0, -1)));
    await page.press("Enter");
    await finds("Pi Por", "You Por");
    await switches("Match case on", "Whole words off");
    assert.equal(await page.evaluate("document.activeElement === pressed"), "true");

    // A broken edit: the app's own rule with no switches, and the keyboard back in the field. The mended one goes on.
    writeFileSync(join(folder, "find-case.js"), rule.replace('when: "words"', 'when: "word"'));
    await finds(...all.map((each) => each.slice(0, -1)));
    await switches();
    await see(
        `document.activeElement.matches('${field}') && document.activeElement.value === 'Por'`,
    );
    await until(() => status().includes("registration"), "the refusal for the author");
    writeFileSync(join(folder, "find-case.js"), rule);
    await finds("Pi Por", "You Por");
    await switches("Match case on", "Whole words off");

    // Enter jumps, to a message from before the new context. Find opens again as it was left.
    await page.press("ArrowDown");
    await see(`document.querySelector('.find-count').innerText.trim() === '2 of 2'`);
    await page.press("Enter");
    await see(
        `!document.querySelector('.sheet-host') && document.querySelector('[id^="entry-"].flash')?.innerText.includes('Where is the Port?')`,
    );
    assert.equal(await page.evaluate(`document.querySelector('${box}').value`), draft);
    await openFind();
    await switches("Match case on", "Whole words off");
    await see(`document.querySelector('.find-count').innerText.trim() === '2 of 2'`);

    // Closed before another frame: what the last press asked for is there again. Preact's late work waits here for the
    // test, so the close always comes first.
    const frames = (held: boolean) =>
        page.evaluate(
            held
                ? "window.held = []; (await import('preact')).options.requestAnimationFrame = (work) => held.push(work)"
                : "delete (await import('preact')).options.requestAnimationFrame; held.forEach((work) => work())",
        );

    const atOnce = async (act: () => Promise<unknown>, closes = "Escape") => {
        await frames(true);
        await act();

        if (closes) {
            await page.press(closes);
        }

        await see("!document.querySelector('.sheet-host')");
        await frames(false);
        await openFind();
    };

    const count = (said: string) =>
        see(`document.querySelector('.find-count')?.innerText.trim() === '${said}'`);

    await page.evaluate("(await import('/theme.js')).setPrefs({ motion: 'reduced' })");
    await atOnce(() => page.click({ selector: first }));
    await switches("Match case off", "Whole words off");
    await finds(...all.map((each) => each.slice(0, -1)));
    await atOnce(async () => {
        await tap(second);
        await page.click({ selector: first });
    });
    await switches("Match case on", "Whole words on");
    await atOnce(() => page.click({ selector: second }));
    await finds("Pi Por", "You Por");
    // The newest pick counts, not the key before it. A search typed or cleared just before is kept as well.
    await atOnce(async () => {
        await page.press("ArrowUp");
        await count("1 of 2");
        await page.click({ selector: ".find-result:nth-child(2)" });
    }, "");
    await count("2 of 2");
    await atOnce(() => type(field, "ort"));
    await finds("Pi ort", "You ort", "Pi ort", "You ort");
    await switches("Match case on", "Whole words off");
    await atOnce(() => page.click({ selector: ".find-clear" }));
    assert.equal(await page.evaluate(`document.querySelector('${field}').value`), "");
    await switches("Match case off", "Whole words off");
    assert.equal(await page.evaluate(`document.querySelector('${box}').value`), draft);

    // Switch state stays in this page, out of storage and the status report.
    assert.equal(
        await page.evaluate(
            `/[" ](case|words)\\b|Match case/.test(JSON.stringify({ ...localStorage, ...sessionStorage }))`,
        ),
        "false",
    );
    assert.doesNotMatch(status(), /İstanbul|Where is the Port|Match case/);
    assert.deepEqual(
        page.logs().filter(({ level, text }) => level === "error" && !text.includes("find-case")),
        [],
    );
});
