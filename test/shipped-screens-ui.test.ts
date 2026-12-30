/** Independent drop-ins, 2 shipped screens. The host still owns the controls and Reset. */
import { cleanUp, lastText, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import { landing, publishDesign } from "./design-fixtures.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");
const box = ".composer textarea";
const search = '[aria-label="Search tags"]';
const reset = '[aria-label="Reset Filter by tag view"]';
const first = "#frequent-tags .tags-choice";

// A second module gets the same public facts beside the body, never the names, query or a save.
const meter = `export default function setup({ h, layer, screen }) {
    const filter = "screen:session-tags:sheet:filter";
    const panel = "screen:design:panel:design";
    layer({ id: "meter", title: "Selection", screens: [filter, panel],
        contracts: { [filter]: 1, [panel]: 1 }, place: "above",
        component({ model, actions, slot }) {
            const contract = screen(slot);
            if (contract?.version !== 1 || contract.use || !Object.isFrozen(model)) throw Error("contract");
            const { module, kind, id, title, conversationId, beside, leaving, ...facts } = model;
            const keys = (data) => Object.keys(data).sort().join();
            if (slot === panel) {
                if (keys(facts) !== "device" || !["close", "close,setDevice"].includes(keys(actions))) throw Error("preview");
                return h("output", { id: "preset" }, model.device);
            }
            if (keys(facts) !== "selected,tags" || !["close,toggle", "clear,close,toggle"].includes(keys(actions)) ||
                model.tags.some(row => keys(row) !== "count,id,position,selected" || /zebra|amber|zeb/.test(row.id))) throw Error("filter");
            return h("button", { id: "selection", disabled: !actions.clear, onClick: actions.clear },
                "Clear " + model.selected + " / " + model.tags.length + " shown");
        },
    });
}`;

after(cleanUp);

test("a tag view and a preview layer use shipped contracts and reset separately", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    for (const file of ["screen-picks.ts", "screen-picks.js"]) {
        copyFileSync(new URL(`fixtures/screen-picks/${file}`, import.meta.url), join(folder, file));
    }

    writeFileSync(join(folder, "meter.js"), meter);
    writeFileSync(
        join(folder, "meter.ts"),
        `export default (_, web) => { web.client("meter.js", { access: "owner" }); };`,
    );

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        const apply = fauxToolCall("apply_customization", {
            kind: "extension",
            file: text.includes("meter") ? "meter.ts" : "screen-picks.ts",
            summary: text,
        });

        return fauxAssistantMessage([apply], { stopReason: "toolUse" });
    });
    const { app, id, server, base, page, see, type, open } = await screenBrowser(t, model);
    const other = await newSession(app);

    await app.setExtensionEnabled(owner(app), "artifacts.ts", true);
    await app.setExtensionEnabled(owner(app), "design.ts", true);
    await publishDesign(app, id, { id: "landing", title: "Roast", content: landing("Fresh") });

    const seed = async (session: number, add: string[]) => {
        const result = await fetch(`${base}/api/x/session-tags/tags`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify({ ids: [session], add }),
        });

        assert.equal(result.status, 200);
    };

    await seed(id, ["amber", "brass", "cedar", "drum", "elf", "fjord", "gold", "hazel", "zebra"]);
    await seed(other, ["zebra"]);

    let saves = 0;

    server.on("request", ({ method, url }) => {
        if (method === "POST" && url === "/api/x/session-tags/tags") {
            saves++;
        }
    });

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const choose = async (name: string) => {
        await type(box, `Show ${name}`);
        await press(".send-button.ready");
        await see(`document.querySelector('.approval')?.innerText.includes('Turn on ${name}.ts?')`);
        await press(".approval .primary");
        await until(() => !app.isBusy(id), "owner choice");
        await see(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    };

    const count = (selected: number, visible: number) =>
        see(
            `document.querySelector('#selection')?.textContent === 'Clear ${selected} / ${visible} shown'`,
        );

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await choose("meter");
    await choose("screen-picks");
    await type(box, "Keep this draft");
    await open("Filter sessions by tag");
    await count(0, 9);
    await see(`document.querySelector('${first} .tags-name')?.textContent === 'zebra'`);
    await see(`document.querySelector('#top-tag .row-name')?.textContent === ''`);
    await see(
        `document.querySelector('.sheet-body').scrollWidth <= document.querySelector('.sheet-body').clientWidth + 1`,
    );
    // A synthetic click grants no press. A real one changes the actual filter, not the shared labels.
    await page.evaluate("document.querySelector('#top-tag').click()");
    await count(0, 9);
    await press("#top-tag");
    await count(1, 9);
    await see(`document.querySelector('${first} input').checked`);
    await press("#selection");
    await count(0, 9);
    await page.evaluate(`document.querySelector('${first} input').focus()`);
    await page.press("Space");
    await see(`document.querySelector('#top-tag').ariaPressed === 'true'`);

    // Omitting even 1 real checkbox restores the built-in sheet, not a partial filter.
    const script = join(folder, "screen-picks.js");
    const good = readFileSync(script, "utf8");

    writeFileSync(script, good.replace("tags.map(", "tags.slice(1).map("));
    await see(
        `!document.querySelector('#frequent-tags') && document.querySelectorAll('.tags-sheet .tags-choice').length === 9`,
    );
    await count(1, 9);
    writeFileSync(script, good);
    await see(`document.querySelector('${first} input')?.checked`);
    await type(search, "zeb");
    await count(1, 1);
    await page.evaluate(`document.activeElement.setSelectionRange(0, 2, 'backward');
        document.querySelector('${reset}').click()`);
    await see(
        `!document.querySelector('#frequent-tags, #selection') && document.querySelector('.tags-choice input:checked')`,
    );
    await see(`document.activeElement.matches('${search}') && document.activeElement.value === 'zeb' &&
        document.activeElement.selectionEnd === 2 && document.activeElement.selectionDirection === 'backward'`);
    await page.press("Backspace");
    await page.press("Delete");
    await see(`document.querySelector('.tags-choice .tags-name')?.textContent === 'amber'`);
    await press(".tags-buttons .primary");
    await see("!document.querySelector('.sheet-host')");
    assert.equal(saves, 0);

    await open("Open Design");
    await see(`document.querySelector('#preset')?.textContent === 'mobile'`);
    await press("#preview-size");
    await see(`document.querySelector('#preset')?.textContent === 'tablet'`);

    const tablet = `[aria-label="Size"] [aria-label^="Tablet"][aria-pressed="true"]`;

    await see(`document.querySelector('${tablet}')`);
    await press('[aria-label="Size"] [aria-label^="Phone"]');
    await see(`document.querySelector('#preset')?.textContent === 'mobile'`);
    await press("#preview-size");
    await see(`document.querySelector('${tablet}')`);
    await press('[aria-label="Reset Design view"]');
    await see(
        `!document.querySelector('#preset, #preview-size') && document.querySelector('${tablet}')`,
    );
    await page.press("Escape");
    await see(
        `!document.querySelector('.ext-panel') && document.querySelector('${box}')?.value === 'Keep this draft'`,
    );
});
