/** A staged view receipt must observe the layer on an actual row, not its registration or the screen around it. */
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import { noDirectoryWatch } from "./directory-watch.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const layer = (version: string) => `export const pocketApi = 2;
export default function setup({ layer, h }) {
    layer({ id: "flag", title: "Flag", screens: ["screen:core:panel:launcher"], place: "row",
        component({ row }) {
            return h("span", { class: "flag", "data-id": row.id }, "${version}");
        },
    });
}`;

after(cleanUp);

test(
    "a staged row layer reports a new mount only while a public row is showing",
    { skip: noDirectoryWatch || !findBrowser() },
    async (t) => {
        const folder = join(root, "data", "extensions");
        const file = "pennant.ts";
        const results: string[] = [];
        let next: object | undefined;
        const model = scriptedModel((request) => {
            const { role, text } = lastText(request);

            if (role === "toolResult") {
                results.push(text);
            } else if (role === "user" && next && text.endsWith("Flag rows.")) {
                const args = next;

                next = undefined;

                return fauxAssistantMessage([fauxToolCall("apply_customization", args as never)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage("Done.");
        });
        const { app, page, id, base, see, type } = await screenBrowser(t, model);

        writeFileSync(join(folder, file), `export default (_, web) => web.client("pennant.js");`);
        writeFileSync(join(folder, "pennant.js"), layer("old"));
        await app.setExtensionEnabled(owner(app), file, true);
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await see(
            `document.querySelector('.composer textarea') && (await import('/store.js')).viewSynced(${id})`,
        );

        const call = async (args: object) => {
            const count = results.length;

            next = { file, summary: "Flag rows", ...args };
            await page.evaluate(
                `await (await import('/actions.js')).actions.submit('Flag rows.', [], undefined)`,
            );
            await until(() => results.length > count && !app.isBusy(id), "the tool result");

            return results.at(-1)!;
        };

        const change = async (version: string) => {
            const kind = "extension_staged";
            const draft = join(folder, ".staged", "pennant", "files");

            assert.ok((await call({ kind, action: "begin" })).includes(draft));
            writeFileSync(join(draft, "pennant.js"), layer(version));

            return call({ kind, action: "apply", id: "view:flag" });
        };

        await call({ kind: "extension" });
        const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(".launcher input", "#");
        await see(`document.querySelector('.launcher .row-extra .flag')?.textContent === 'old'`);
        assert.match(await change("new"), /view check: rendered:/);
        await see(`document.querySelector('.launcher .row-extra .flag')?.textContent === 'new'`);
        await type(".launcher input", ">Appearance");
        await see(
            `document.querySelector('.launcher-item') && !document.querySelector('.launcher .row-extra')`,
        );
        assert.match(await change("private"), /view check: not_shown:/);
        await see(
            `document.querySelector('.launcher-item') && !document.querySelector('.launcher .row-extra')`,
        );
    },
);
