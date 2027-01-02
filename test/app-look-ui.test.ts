/** The owner's real card, tap, trial, notice and view choice for an app of 2 modules. Only the model is scripted. */
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");

/** A member of the app `looks`: its server part, and a browser part when `view` is given. */
function member(name: string, view?: string) {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(
        join(folder, `${name}.ts`),
        `export default (_, web) => { web.route("GET", "hi", () => ({ hi: 1 })); ${view === undefined ? "" : `web.client("${name}");`} };`,
    );
    writeFileSync(
        join(folder, name, "pocket.json"),
        JSON.stringify({
            name,
            app: "looks",
            api: 3,
            ...(view === undefined ? {} : { browser: {} }),
        }),
    );

    if (view !== undefined) {
        writeFileSync(
            join(folder, name, "index.js"),
            `export default ({ h, contribute }) => { ${view} };`,
        );
    }
}

after(cleanUp);

test("Turn on without this look keeps the views; with the look, Undo puts the earlier views back", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    member("lookcore");
    member(
        "lookview",
        `contribute("topbar", { id: "bar", title: "Look bar", component: ({ parts }) =>
            [h(parts.Title), h("b", { class: "look-bar" }, "Looks")] });`,
    );

    const results: string[] = [];
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role === "user" && text.endsWith("Turn it on.")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("apply_customization", {
                        kind: "change",
                        action: "apply",
                        app: "looks",
                        summary: "The looks app",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "toolResult") {
            results.push(text);
        }

        return fauxAssistantMessage("Done.");
    });
    const { app, id, page, base, see, type } = await screenBrowser(t, model);
    const on = () => app.loader.enabled("lookcore.ts") && app.loader.enabled("lookview.ts");
    const off = () => !app.loader.enabled("lookcore.ts") && !app.loader.enabled("lookview.ts");

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}:enabled')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const ask = async () => {
        const count = results.length;

        await type(".composer textarea", "Turn it on.");
        await press(".send-button.ready");
        await see(`document.querySelector('.approval')?.innerText.includes('Turn on looks?')`);
        assert.ok(off(), "nothing runs before the tap");

        return count;
    };

    const undo = async () => {
        await press(".notice:not([hidden]):not(.leaving):has(.notice-action)");
        await until(off, "the Undo of the whole app");
    };

    // 1 card for 2 members. "Turn on without this look": both run, and the view choice stays.
    let count = await ask();

    await see(
        `[...document.querySelectorAll('.approval button')].some((each) => each.innerText.includes('without this look'))`,
    );
    await page.evaluate(
        `[...document.querySelectorAll('.approval button')].find((each) => each.innerText.includes('without this look')).click()`,
    );
    await until(() => results.length > count && !app.isBusy(id), "the reply", 20_000);
    assert.ok(on(), results.at(-1) ?? "no reply");
    assert.match(results.at(-1)!, /kept its views/);
    await see(`document.querySelector('.notice')?.innerText.includes('Your views did not change')`);
    assert.equal(await page.evaluate(`Boolean(document.querySelector('.look-bar'))`), "false");
    await undo();

    // With the look: the tab that tapped chooses the app's view, and Undo puts the earlier views back.
    count = await ask();
    await press(".approval .primary");
    await until(() => results.length > count && !app.isBusy(id), "the reply", 20_000);
    assert.ok(on());
    await see(`document.querySelector('.look-bar')`);
    await undo();
    await see(`!document.querySelector('.look-bar') && document.querySelector('.topbar')`);

    // The owner's "Let Pi update this app" in Extensions: on by default for a local app, then off and on again.
    count = await ask();
    await press(".approval .primary");
    await until(() => results.length > count && !app.isBusy(id), "the reply", 20_000);

    const key = app.config.extensionActivations["lookview.ts"]!.transformation;
    const toggle = `document.querySelector('[data-part="app-pi-updates"] [role="switch"]')`;

    await page.evaluate(
        `(await import('/store.js')).openSheet({ type: "extension-detail", file: "lookview.ts" })`,
    );
    await see(`${toggle}?.getAttribute('aria-checked') === 'true'`);
    await page.evaluate(`${toggle}.click()`);
    await until(() => app.config.piUpdates(key) === false, "the switch to go off");
    await see(`${toggle}?.getAttribute('aria-checked') === 'false'`);
    await page.evaluate(`${toggle}.click()`);
    await until(() => app.config.piUpdates(key) === true, "the switch to go on");
    await see(`${toggle}?.getAttribute('aria-checked') === 'true'`);
});
