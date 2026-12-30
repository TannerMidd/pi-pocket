/** The model's calls are scripted. The owner tap, module loading, mount guard and tool replies are real. */
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");
const editor = ".composer textarea";

function write(name: string, body: string) {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(
        join(folder, `${name}.ts`),
        `export default (_, web) => { web.client("${name}"); };`,
    );
    writeFileSync(
        join(folder, name, "index.js"),
        `export default ({ h, contribute }) => { ${body} };`,
    );
}

after(cleanUp);

test("a fresh guarded mount, a closed slot and a fallback produce separate, one-shot owner replies", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    write(
        "desk",
        `
        contribute("topbar", { id: "button", title: "Private title", component: ({ actions, parts }) =>
            [h(parts.Title), h("button", { class: "desk-find", onClick: actions.find }, "Find")] });
        contribute("screen:session-tags:sheet:edit", { id: "cold", title: "Tag help", component: ({ BuiltIn }) =>
            [h("p", { class: "desk-tags" }, "Add a tag"), h(BuiltIn)] });
    `,
    );
    write(
        "otherdesk",
        `contribute("topbar", { id: "other", title: "Elsewhere", component: ({ BuiltIn }) => [h("i", {class: "other-view"}), h(BuiltIn)] });`,
    );
    write(
        "omit",
        `contribute("composer", { id: "missing", title: "Incomplete", component: () => null });`,
    );
    write(
        "thrower",
        `contribute("topbar", { id: "error", title: "Broken", component() { throw Error("private words"); } });`,
    );

    let change = {};
    const results: string[] = [];
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role === "user" && text.endsWith("Apply it.")) {
            return fauxAssistantMessage([fauxToolCall("apply_customization", change)], {
                stopReason: "toolUse",
            });
        }

        if (role === "toolResult") {
            results.push(text);
        }

        return fauxAssistantMessage("Done.");
    });
    const { app, server, id, page, browsers, base, see, type, open } = await screenBrowser(
        t,
        model,
    );
    const replies: Record<string, unknown>[] = [];

    server.on("request", (request) => {
        if (request.url?.endsWith("/browser") && request.method === "POST") {
            let raw = "";

            request.on("data", (chunk) => (raw += chunk));
            request.on("end", () => {
                const body = JSON.parse(raw);

                if ("nonce" in body || "outcome" in body) {
                    replies.push(body);
                }
            });
        }
    });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}:enabled')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const apply = async (name: string, view: string, expected: string, approve = false) => {
        const count = results.length;

        change = {
            kind: "extension",
            file: `${name}.ts`,
            id: `view:${view}`,
            summary: "Apply the view",
        };
        await type(editor, "Apply it.");
        await press(".send-button.ready");

        if (approve) {
            await see(
                `document.querySelector('.approval')?.innerText.includes('Turn on ${name}.ts?')`,
            );
            assert.equal(app.loader.enabled(`${name}.ts`), false);
            await press(".approval .primary");
        }

        await until(
            () => results.length > count && !app.isBusy(id),
            "model to get the receipt",
            15_000,
        );
        const result = results.at(-1)!;

        assert.match(result, new RegExp(`view check: ${expected}:`));
        assert.equal(replies.length, count + 1);
        const receipt = replies.at(-1)!;

        assert.deepEqual(Object.keys(receipt).sort(), ["nonce", "outcome"]);
        assert.equal(receipt.outcome, expected);
        assert.ok(!result.includes(String(receipt.nonce)));
        assert.doesNotMatch(result, /Private title|private words|https?:|\/x\//);
        t.diagnostic(`${name}/${view}: ${expected}`);
    };

    await apply("desk", "button", "rendered", true);
    assert.match(results[0]!, /Appearance and interaction were not inspected/);
    await press(".desk-find");
    await see(`(await import('/store.js')).store.state.sheet?.type === 'find'`);
    await page.press("Escape");
    await see(`!document.querySelector('.sheet-host')`);
    await page.evaluate(`window.initial = document.querySelector('.desk-find')`);
    await apply("desk", "button", "not_shown");
    await see(`window.initial === document.querySelector('.desk-find')`);
    await apply("desk", "cold", "not_shown");
    await see(`!document.querySelector('.sheet-host')`);
    await open("Edit this session's tags");
    await see(`document.querySelector('.desk-tags') && document.querySelector('.tags-add input')`);
    await page.press("Escape");
    await see(`!document.querySelector('.sheet-host')`);
    await apply("desk", "absent", "not_applied");
    assert.equal(replies.length, 4, "opening a slot later sent nothing");

    // Force only the browser's visibility signal. The app, render guard, request and approval are unchanged.
    await page.evaluate(
        `Object.defineProperty(document, 'visibilityState', {value:'hidden', configurable:true})`,
    );
    await apply("desk", "button", "not_shown");
    await page.evaluate(`delete document.visibilityState`);
    await apply("omit", "missing", "fallback", true);
    await see(`document.querySelector('${editor}')`);
    await apply("thrower", "error", "fallback", true);
    await see(`document.querySelector('.desk-find') === null && document.querySelector('.topbar')`);
    await press(".notice:not([hidden]):not(.leaving):has(.notice-action)");
    await until(() => !app.loader.enabled("thrower.ts"), "Undo after fallback");
    await see(`document.querySelector('.desk-find')`);

    // The same owner can approve elsewhere. That tab really mounts the view but must not speak for this one.
    const other = await browsers.open(2);

    await other.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    change = {
        kind: "extension",
        file: "otherdesk.ts",
        id: "view:other",
        summary: "Change the top bar",
    };
    await type(editor, "Apply it.");
    await press(".send-button.ready");
    await until(
        async () =>
            (await other.evaluate(`Boolean(document.querySelector('.approval .primary'))`)) ===
            "true",
        "approval in second tab",
    );
    await other.evaluate(`document.querySelector('.approval .primary').focus()`);
    await other.press("Enter");
    await until(
        async () =>
            !app.isBusy(id) &&
            (await other.evaluate(`Boolean(document.querySelector('.other-view'))`)) === "true",
        "a real mount only where approved",
    );
    await see(`document.querySelector('.desk-find') && !document.querySelector('.other-view')`);
    assert.match(results.pop()!, /view check: unknown/);
    assert.equal(replies.length, results.length, "the other tab got no nonce");
    t.diagnostic("second owner tab approved and mounted: unknown");

    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(`document.querySelector('${editor}') && (await import('/safe-mode.js')).safeMode()`);
    await apply("desk", "button", "not_applied");
    await see(`!document.querySelector('.desk-find')`);
});
