/** Staged approval, private registration and the launcher's own Reset meet in one phone-sized tab. */
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const target = "screen:core:panel:launcher";
const choice = "behavior:core:panel:launcher";
const binding = `contribute("${target}", {
    id: "open", title: "All artifacts",
    data: { bindings: [{ from: "core:find", to: "core:all-artifacts" }] },
});`;
const drawing = `contribute("${target}", { id: "body", title: "My view", component: ({ BuiltIn }) => h("div", { id: "my-body" }, h(BuiltIn)) });
layer({ id: "bar", title: "My bar", screens: ["${target}", "screen:core:sheet:model"], place: "above", component: () => h("span", { id: "my-bar" }, "My bar") });`;
const reset = '[aria-label="Reset Launcher view and command destinations"]';
const active = `document.querySelector('.launcher-item.on')?.ariaLabel`;
const views = `(await import('/view-choices.js')).viewChoices()`;

after(cleanUp);

test(
    "a real binding alone and beside a view and a layer has one host Reset",
    { skip: !findBrowser() },
    async (t) => {
        let pending: object | undefined;
        const replies: string[] = [];
        const model = scriptedModel((request) => {
            const { role, text } = lastText(request);

            if (role === "toolResult") {
                replies.push(text);
            } else if (role === "user" && pending) {
                const args = pending;

                pending = undefined;

                return fauxAssistantMessage([fauxToolCall("apply_customization", args as never)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage("Done.");
        });
        const { app, id, page, base, see, type } = await screenBrowser(t, model);

        await app.setExtensionEnabled(owner(app), "artifacts.ts", true);
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await see(
            `document.querySelector('.composer textarea') && (await import('/store.js')).viewSynced(${id})`,
        );

        const press = async (selector: string) => {
            await see(`document.querySelector('${selector}')`);
            await page.evaluate(`document.querySelector('${selector}').focus()`);
            await page.press("Enter");
        };

        const stage = async (name: string, action: "begin" | "apply") => {
            const count = replies.length;

            pending = {
                kind: "extension_staged",
                file: `${name}.ts`,
                action,
                summary: "Open the library instead",
            };
            await page.evaluate(
                `await (await import('/actions.js')).actions.submit('Change it.', [], undefined)`,
            );

            if (action === "apply") {
                await see(
                    `document.querySelector('.approval')?.innerText.includes('Turn on ${name}.ts?')`,
                );
                await see(`!Object.keys(${views}).some(key => key.includes('panel:launcher'))`);
                await press(".approval .primary");
            }

            await until(() => replies.length > count && !app.isBusy(id), `staged ${action}`);

            return replies.at(-1)!;
        };

        for (const name of ["alone", "together"]) {
            const layered = name === "together";
            const folder = join(root, "data", "extensions", ".staged", name, "files");
            const write = (extra: string) =>
                writeFileSync(
                    join(folder, `${name}.js`),
                    `export default function setup({ contribute, layer, h }) { ${binding} ${layered ? drawing : ""} ${extra} }`,
                );

            assert.match(await stage(name, "begin"), /Made/);
            writeFileSync(
                join(folder, `${name}.ts`),
                `export default (_, web) => web.client("${name}.js");`,
            );

            if (layered) {
                write(`throw new Error("secret text");`);

                const failure = await stage(name, "apply");

                assert.match(failure, /stays off, .*pocket\.layer/);
                assert.doesNotMatch(failure, /secret text/);
                assert.equal(app.loader.enabled(`${name}.ts`), false);
                await see(
                    `!Object.values(${views}).some(value => value.startsWith('ext:${name}:'))`,
                );
            }

            write("");
            assert.match(await stage(name, "apply"), /started in the tab that asked/);
            await see(`(${views})['${choice}'] === 'ext:${name}:open'`);
            const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

            await page.press(mac === "true" ? "Meta+k" : "Control+k");
            await type(".launcher input", ">Find in this session");
            await see(`${active}?.startsWith('Find in this session → All artifacts')`);
            await see(
                `document.querySelector('${reset}')?.title.includes('Launcher, Menu, Places, Tools and Activity')`,
            );
            await see(
                `Boolean(document.querySelector('#my-body')) === ${layered} && Boolean(document.querySelector('#my-bar')) === ${layered}`,
            );
            await press(reset);
            await see(
                `!document.querySelector('${reset}') && !document.querySelector('#my-body, #my-bar') && ${active}?.startsWith('Find in this session') && !${active}.includes('→')`,
            );
            await see(`!Object.keys(${views}).some(key => key.includes('panel:launcher'))`);

            if (layered) {
                await see(
                    `(${views})['layer:core:sheet:model/ext:together:bar'] === 'ext:together:bar'`,
                );
            }

            await page.press("Escape");
            await see(`!document.querySelector('.launcher')`);
        }
    },
);
