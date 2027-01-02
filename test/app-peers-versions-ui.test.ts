// One Shelf serves a reader from before its version 2 and a reader written for it, in two people's browsers.
import { cleanUp, lastText, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

test("an open choice cannot cross Undo, and old and new readers pin the chosen session", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const dir = join(root, "data/extensions");
    const parts = new URL("../contrib/app-parts/", import.meta.url);
    const copy = (from: string, to: string) => copyFileSync(new URL(from, parts), join(dir, to));

    for (const name of ["reading", "numbers"]) {
        mkdirSync(join(dir, name), { recursive: true });
        copy(`examples/${name}/index.js`, `${name}/index.js`);
        copy("peer.js", `${name}/peer.js`);
    }

    copy("app-parts.js", "reading/app-parts.js");
    copy("examples/shelf.js", "shelf.js");

    for (const client of ["reading", "numbers", "shelf.js"]) {
        writeFileSync(
            join(dir, client.split(".")[0] + ".ts"),
            `export default (_, web) => { web.client("${client}", { access: "steer" }); };`,
        );
    }

    const model = scriptedModel((context) => {
        if (lastText(context).role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        const apply = fauxToolCall("apply_customization", {
            kind: "extension",
            file: "shelf.ts",
            summary: "Offer Shelf in Reading notes",
        });

        return fauxAssistantMessage([apply], { stopReason: "toolUse" });
    });
    const { app, id, page, base, browsers } = await screenBrowser(t, model);
    const user = owner(app);
    const guest = app.config.addUser("Reader", "guest");
    const rename = (session: typeof id, title: string) =>
        app.commands.updateSession(session, user, { title });

    const add = async (title: string) => {
        const session = await newSession(app);

        await rename(session, title);

        return session;
    };

    /** A tab with a reader open: an unsent message under it, and a note that must stay in the same field. */
    async function reader(tab: typeof page, token: string, name: string, label: string) {
        const part = `document.querySelector('section[aria-label="${label}"]')`;
        const text = `${part}?.innerText`;
        const see = (condition: string) =>
            until(
                async () => (await tab.evaluate(`Boolean(${condition})`)) === "true",
                `${label}: ${condition}`,
            ).catch(async (error) => {
                t.diagnostic(`${label}: ${await tab.evaluate("document.body.innerText")}`);
                t.diagnostic(JSON.stringify(tab.logs().slice(-5)));

                throw error;
            });

        const type = async (selector: string, words: string) => {
            await see(`document.querySelector('${selector}')`);
            await tab.evaluate(`document.querySelector('${selector}').focus()`);
            await see(`document.activeElement.matches('${selector}')`);
            await tab.type(undefined, words);
            await see(`document.querySelector('${selector}').value === ${JSON.stringify(words)}`);
        };

        const button = (words: string) =>
            `[...${part}.querySelectorAll('button')].find((b) => b.innerText === ${JSON.stringify(words)})`;

        await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
        await type(".composer textarea", `Unsent ${label}`);
        const mac = await tab.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await tab.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(".launcher input", `>${name}`);
        await see(
            `document.querySelector('.launcher-item.on')?.ariaLabel.includes(${JSON.stringify(name)})`,
        );
        await tab.press("Enter");
        await see(part);
        await type(`section[aria-label="${label}"] input`, `Draft ${label}`);
        await tab.evaluate(`window.note = ${part}.querySelector('input')`);

        return {
            /** Shows these words, with the same field and its draft. */
            async shows(words: string) {
                await see(`${text}?.includes(${JSON.stringify(words)})`);
                assert.equal(
                    await tab.evaluate(
                        `window.note.isConnected && window.note === ${part}.querySelector('input') && window.note.value`,
                    ),
                    `Draft ${label}`,
                );
            },
            async press(words: string) {
                await see(button(words));
                await tab.evaluate(`${button(words)}.click()`);
            },
            /** Keep this button, to press it once it is gone. */
            async keep(words: string) {
                await see(button(words));
                await tab.evaluate(`window.kept = ${button(words)}`);
            },
            late: () => tab.evaluate("window.kept.click()"),
            async gone() {
                await see(`!window.kept.isConnected && !${part}.querySelector('button')`);
            },
            async pins(...titles: string[]) {
                const now = `${part}.querySelector('output').innerText.replace('Pinned: ', '').split(', ').sort().join()`;

                await see(`${now} === ${JSON.stringify(titles.sort().join())}`);
            },
            async close() {
                await tab.press("Escape");
                await see(
                    `!${part} && document.querySelector('.composer textarea')?.value === 'Unsent ${label}'`,
                );
            },
        };
    }

    await rename(id, "Zebra");
    // The id of Zebra is to be the key of an Alpha.
    assert.ok(id > 1 && id < 20);

    for (let i = 1; i <= id; ++i) {
        await add(`Alpha ${String(i).padStart(2, "0")}`);
    }

    const key = id + 1;
    const same = `${id}. Alpha ${String(id).padStart(2, "0")}`;
    const zulu = await add("Zulu");

    for (const file of ["reading.ts", "numbers.ts"]) {
        await app.setExtensionEnabled(user, file, true);
    }

    const old = await reader(page, guest.token, "Reading notes", "Reading");

    await old.shows("Shelf unavailable");

    const admin = await browsers.open(2);
    const wait = (condition: string) =>
        until(async () => (await admin.evaluate(`Boolean(${condition})`)) === "true", condition);

    await admin.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await wait(`document.querySelector('.composer textarea')`);
    await admin.evaluate(`document.querySelector('.composer textarea').focus()`);
    await admin.type(undefined, "Add Shelf");
    await wait(`document.querySelector('.send-button.ready')`);
    await admin.evaluate(`document.querySelector('.send-button.ready').click()`);
    await wait(`document.querySelector('.approval')?.innerText.includes('Turn on shelf.ts?')`);
    await admin.evaluate(`document.querySelector('.approval .primary').click()`);
    await wait(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    await old.shows("Reading shelf");
    await old.press("Zebra");
    await admin.evaluate(`document.querySelector('.notice-action').click()`);
    await old.shows("Shelf unavailable");
    await app.setExtensionEnabled(user, "shelf.ts", true);
    await old.shows("Reading shelf");
    await old.press("Pin Zebra");
    await old.shows("Shelf changed");
    await old.pins("No pins");

    const next = await reader(admin, app.config.ownerToken, "Numbered notes", "Numbers");
    const both = [old, next];

    await next.shows("Needs Shelf v2");

    // The new Shelf serves both clients.
    copy("examples/numbered-shelf.js", "shelf.js");
    await next.shows(same);

    // Both work now. Then the keys move under both open choices, while Shelf itself stays.
    await old.press("Zulu");
    await old.press("Pin Zulu");
    await next.press(`${key + 1}. Zulu`);
    await next.press("Pin Zulu");
    await old.press("Zebra");
    await next.press(`${key}. Zebra`);
    await old.shows("Pin Zebra");
    await next.shows("Pin Zebra");
    await rename(zulu, "Aardvark");

    // The old reader chose a session. The new one chose a number too, and that is another session's now.
    await old.pins("Aardvark");
    await old.press("Pin Zebra");
    await old.pins("Aardvark", "Zebra");
    await next.pins("Aardvark");
    await next.press("Pin Zebra");
    await next.shows(`Zebra is not number ${key} now. Pick again.`);
    await next.pins("Aardvark");
    await next.press(`${key + 1}. Zebra`);
    await next.press("Pin Zebra");
    await next.pins("Aardvark", "Zebra");
    await add("Beta");

    // The author ends version 1. The old reader says so, and the new one goes on.
    const file = join(dir, "shelf.js");
    const source = readFileSync(file, "utf8");
    const only = source.replace("{ ...v1, v2 }", "{ v2 }");

    assert.notEqual(only, source);
    await old.press("Beta");
    await old.keep("Pin Beta");
    await next.press(`${key + 1}. Beta`);
    writeFileSync(file, only);
    await old.shows("Needs Shelf v1");
    await old.gone();
    await old.late();
    await next.press("Pin Beta");
    await next.shows("Shelf changed. Pick again.");
    await next.pins("Aardvark", "Zebra");
    await next.press(`${key + 1}. Beta`);
    await next.press("Pin Beta");
    await next.pins("Aardvark", "Beta", "Zebra");

    for (const each of both) {
        await each.close();
    }
});
