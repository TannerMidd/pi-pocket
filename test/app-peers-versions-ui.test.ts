// One Shelf serves a reader from before its version 2 and a reader written for it, in two people's browsers.
import { cleanUp, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

test("an unchanged old reader and a new one both pin the session that was chosen", async (t) => {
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

    const { app, id, page, base, browsers } = await screenBrowser(t, scriptedModel());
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
            notice: (words: string) =>
                see(`document.body.innerText.includes(${JSON.stringify(words)})`),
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

    for (const file of ["reading.ts", "numbers.ts", "shelf.ts"]) {
        await app.setExtensionEnabled(user, file, true);
    }

    const old = await reader(page, guest.token, "Reading notes", "Reading");
    const next = await reader(
        await browsers.open(2),
        app.config.ownerToken,
        "Numbered notes",
        "Numbers",
    );
    const both = [old, next];

    await old.shows("Reading shelf");
    await next.shows("Needs Shelf v2");
    await old.press("Zebra");
    await old.keep("Pin Zebra");

    // Shelf moves to version 2 and keeps version 1. The old choice was made on the old Shelf, so it still ends.
    copy("examples/numbered-shelf.js", "shelf.js");
    await next.shows(same);
    await old.press("Pin Zebra");
    await old.shows("Shelf changed. Pick again.");
    await old.pins("No pins");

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
    t.diagnostic(`Zebra: session ${id}, key ${key}, then ${key + 1}. Key ${id} was "${same}".`);

    // A session that is gone has no key. The rename after it shows that each tab has both changes.
    const beta = await add("Beta");

    await old.press("Beta");
    await next.press(`${key + 1}. Beta`);
    await app.commands.updateSession(beta, user, { archived: true });
    assert.equal((await app.sessionCleanup.remove(user.id, [beta]))[0]?.done, true);
    await rename(zulu, "Aardwolf");

    for (const each of both) {
        await each.pins("Aardwolf", "Zebra");
        await each.press("Pin Beta");
    }

    await old.notice("Shelf cannot find that session now. Nothing was pinned.");
    await next.shows(`Beta is not number ${key + 1} now. Pick again.`);

    for (const each of both) {
        await each.pins("Aardwolf", "Zebra");
    }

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
    await next.pins("Aardwolf", "Zebra");
    await next.press(`${key + 1}. Beta`);
    await next.press("Pin Beta");
    await next.pins("Aardwolf", "Beta", "Zebra");

    // Off, then back with both versions.
    await next.press("1. Aardwolf");
    await next.keep("Pin Aardwolf");
    await app.setExtensionEnabled(user, "shelf.ts", false);

    for (const each of both) {
        await each.shows("Shelf unavailable");
        await each.gone();
        await each.late();
    }

    writeFileSync(file, source);
    await app.setExtensionEnabled(user, "shelf.ts", true);
    await next.shows("Numbered shelf");
    await old.shows("Reading shelf");
    // The choice from before all of this is still open, and still belongs to a Shelf that went.
    await old.press("Pin Beta");
    await old.shows("Shelf changed. Pick again.");
    await old.pins("Aardwolf", "Zebra");
    await old.press("Beta");
    await old.press("Pin Beta");
    await old.pins("Aardwolf", "Beta", "Zebra");

    for (const each of both) {
        await each.close();
    }
});
