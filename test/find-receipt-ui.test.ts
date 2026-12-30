/** A view check for a rule of Find: the open sheet uses the rule, and the answer says neither "rendered" nor a word of it. */
import { cleanUp, lastText, owner, root, say, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const examples = new URL("../docs/examples/", import.meta.url);
const folder = join(root, "data", "extensions");
const box = ".composer textarea";
const field = ".find-input";
const reset = `document.querySelector('[aria-label="Reset Find in session view"]')`;
const query = "deploy from:pi finished";

after(cleanUp);

test("a rule changes the open Find and gets no mount receipt, where a view in the same sheet does", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    for (const name of ["find-from", "find-screen"]) {
        for (const type of ["ts", "js"]) {
            copyFileSync(new URL(`${name}.${type}`, examples), join(folder, `${name}.${type}`));
        }
    }

    let name = "";
    let held = false;

    let release = () => {};

    const results: string[] = [];
    const model = scriptedModel(async (request) => {
        const { role, text } = lastText(request);

        if (role === "user" && text.endsWith("Apply it.")) {
            // Wait until Find is open: with it closed, no view could mount, and this would prove nothing.
            const gate = Promise.withResolvers<void>();

            release = gate.resolve;
            held = true;
            await gate.promise;
            held = false;

            return fauxAssistantMessage(
                [
                    fauxToolCall("apply_customization", {
                        kind: "extension",
                        file: `${name}.ts`,
                        id: `view:${name}`,
                        summary: "Change Find",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "toolResult") {
            results.push(text);
        }

        return fauxAssistantMessage(
            text.includes("parser") ? "Finished on staging. The deploy is out." : "Ready.",
        );
    });

    t.after(() => release());
    const { app, server, id, page, base, see, type, open } = await screenBrowser(t, model);
    const receipts: Record<string, unknown>[] = [];

    server.on("request", (request) => {
        if (request.url?.endsWith("/browser") && request.method === "POST") {
            let raw = "";

            request.on("data", (chunk) => (raw += chunk));
            request.on("end", () => {
                const body = JSON.parse(raw);

                if ("nonce" in body || "outcome" in body) {
                    receipts.push(body);
                }
            });
        }
    });

    // On, but not chosen in the tab: Find is still the app's own.
    await app.setExtensionEnabled(owner(app), "find-from.ts", true);
    await app.setExtensionEnabled(owner(app), "find-screen.ts", true);
    await say(app, id, "Is the deploy of the parser out?");
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );

    const found = (count: number) =>
        see(
            count === 0
                ? `document.querySelector('.find-empty strong') && !document.querySelector('.find-result')`
                : `document.querySelectorAll('.find-result').length === ${count}`,
        );

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    /** Ask, open Find and search, and only then let the change come. The same field, focus and search stay. */
    const applyInFind = async (change: string, had: number, has: number) => {
        name = change;
        await type(box, "Apply it.");
        await see(`document.querySelector('.send-button.ready')`);
        await page.evaluate(`document.querySelector('.send-button.ready').click()`);
        await until(() => held, "Pi to wait");
        await open("Find in this session");
        await type(field, query);
        await found(had);
        await page.evaluate("window.typed = document.activeElement");

        const count = results.length;

        release();
        await until(() => results.length > count && !app.isBusy(id), "the answer", 15_000);
        await found(has);
        await see(reset);
        await see(
            `window.typed === document.activeElement && window.typed.matches('${field}') && window.typed.value === ${JSON.stringify(query)}`,
        );
        assert.equal(receipts.length, results.length, "1 receipt for each call");
        assert.deepEqual(Object.keys(receipts.at(-1)!).sort(), ["nonce", "outcome"]);

        const status = readFileSync(join(folder, ".status.json"), "utf8");
        const nonce = String(receipts.at(-1)!.nonce);

        assert.ok(!results.at(-1)!.includes(nonce) && !status.includes(nonce));
        assert.doesNotMatch(
            results.at(-1)! + status,
            /deploy|from:|finished|Every word|by speaker/i,
        );

        return receipts.at(-1)!.outcome;
    };

    // Before any choice: the words as typed, and no view to reset.
    await see(`document.querySelector('${box}')`);
    await open("Find in this session");
    await type(field, query);
    await found(0);
    await see(`!${reset}`);
    await close();

    // The reply that only the rule finds shows in the sheet, so the rule is in use. Nothing of its module mounted.
    assert.equal(await applyInFind("find-from", 0, 1), "not_applied");
    assert.equal(
        results.at(-1)!.split("\n").at(-1),
        "Requesting tab, view check: not_applied: The requested view was not applied or is no longer current.",
    );
    await close();

    // A view alongside the rule, in the same open sheet: a real mount, still with the rule's only match.
    assert.equal(await applyInFind("find-screen", 1, 1), "rendered");
    await type(field, "finished on staging");
    await found(1);
    await see(
        `[...document.querySelectorAll('.find-results button')].some((each) => each.innerText.trim() === 'Open selected match')`,
    );
});
