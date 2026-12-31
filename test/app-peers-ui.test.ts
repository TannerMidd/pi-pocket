// The owner updates Shelf. In another profile, a guest keeps the same note and a choice open.
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

test("an open app follows a peer, but its pending pin cannot cross Undo", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const dir = join(root, "data/extensions");
    const copy = (src: string, dest: string) =>
        copyFileSync(new URL(src, import.meta.url), join(dir, dest));
    const examples = "../contrib/app-parts/examples";

    mkdirSync(join(dir, "reading"), { recursive: true });
    copy(`${examples}/reading/index.js`, "reading/index.js");
    copy("../contrib/app-parts/app-parts.js", "reading/app-parts.js");
    copy("../contrib/app-parts/peer.js", "reading/peer.js");
    copy(`${examples}/shelf.js`, "shelf.js");

    // The two test modules are for whole-app guests as well as the owner. No server routes.
    for (const client of ["reading", "shelf.js"]) {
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
    const { app, id, page, base, see, open, type, browsers } = await screenBrowser(t, model);
    const user = owner(app);
    const reader = app.config.addUser("Reader", "guest");
    const notes = `document.querySelector('section[aria-label="Reading"]')`;
    const field = `document.querySelector('input[aria-label="Note"]')`;
    const output = `${notes}?.querySelector('output')?.innerText`;
    const same = () => see(`${field} === window.note && ${field}.value === "First draft"`);

    const shows = async (label: string) => {
        await see(`${notes}?.innerText.includes(${JSON.stringify(label)})`);
        await same();
    };

    const press = async (label: string) => {
        const button = `[...${notes}.querySelectorAll('button')].find(b => b.innerText === ${JSON.stringify(label)} && !b.disabled)`;

        await see(button);
        await page.evaluate(`${button}.click()`);
    };

    await app.commands.updateSession(id, user, { title: "Zebra" });
    await app.setExtensionEnabled(user, "reading.ts", true);
    await page.navigate(`${base}/login?token=${encodeURIComponent(reader.token)}&next=/s/${id}`);
    await see(`document.querySelector('.composer textarea')`);
    await type(".composer textarea", "Unsent");
    await open("Reading notes");
    await type('input[aria-label="Note"]', "First draft");
    await page.evaluate(`window.note = ${field}`);
    await shows("Shelf unavailable");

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
    await shows("Reading shelf");
    await press("Zebra");
    await admin.evaluate(`document.querySelector('.notice-action').click()`);
    await shows("Shelf unavailable");
    await app.setExtensionEnabled(user, "shelf.ts", true);
    await shows("Reading shelf");
    await press("Pin Zebra");
    await shows("Shelf changed");
    assert.equal(await page.evaluate(output), "No pins");

    await press("Zebra");
    await press("Pin Zebra");
    await see(`${output} === 'Pinned: Zebra'`);
    await same();
    await page.press("Escape");
    await see(`!${notes} && document.querySelector('.composer textarea')?.value === 'Unsent'`);
});
