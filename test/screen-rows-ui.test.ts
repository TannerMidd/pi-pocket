/** Additions of 2 authors in ordinary lists: 1 says the highlighted row by its name, 1 stands beside each row. */
import { cleanUp, lastText, root, say, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
    type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { Connection } from "../src/server/browser/cdp.ts";

const examples = new URL("../docs/examples/", import.meta.url);
const folder = join(root, "data", "extensions");
const box = ".composer textarea";
const pick = '[data-layer="ext:quick-pick:pick"] button';
const mark = '[data-layer="ext:marks:mark"]';
const reset = '[aria-label="Reset Model picker view"]';

// The second author. 1 component for lists that have nothing in common, and a real action where there is one.
const marksJs = `export const pocketApi = 2;
export default function setup({ layer, h, useState }) {
    layer({
        id: "mark", title: "Marks", place: "row",
        screens: ["screen:core:sheet:model", "screen:core:sheet:find", "screen:core:sheet:session",
            "screen:core:panel:launcher", "screen:core:sheet:workspaces", "screen:core:sheet:composer-more",
            "screen:core:sheet:rename", "screen:core:sheet:providers"],
        component(props) {
            const { row, actions, model, slot, RowName } = props;
            const [tried, setTried] = useState(false);
            (window.beside ??= {})[slot] = [...new Set([...(beside[slot] ?? []), row.id])];
            (window.heard ??= new Set()).add(JSON.stringify([{ row, model }, h(RowName), Object.keys(props)]));
            const level = row.levels?.length > 1 ? row.levels.at(-1) : undefined;
            return [
                h("button", { type: "button", class: "button small go", "data-row": row.id, onClick: (event) => {
                    window.heard.add(event.target.outerHTML + event.currentTarget.textContent + event.currentTarget.innerText);
                    (actions.choose ?? actions.jump ?? actions.run)(row.id, level);
                } }, h(RowName), level && " · " + level),
                h("button", { type: "button", class: "button small tried", "aria-pressed": tried, onClick: () => setTried(!tried) }, tried ? "Tried" : "Try"),
            ];
        },
    });
}`;

// The third one goes wrong: its button names a row and acts on another, or keeps one that is gone.
const wrongJs = `export const pocketApi = 2;
export default function setup({ layer, h, useMemo }) {
    layer({
        id: "wrong", title: "Wrong", place: "below", screens: ["screen:core:sheet:model"],
        component({ model, actions, RowName }) {
            const kept = useMemo(() => ({ id: model.activeId, choose: actions.choose }), []);
            window.vnode = RowName({ row: model.activeId });
            const other = model.models.find((row) => row.id !== model.activeId)?.id;
            return [
                h("button", { type: "button", id: "other", onClick: () => actions.choose(other) }, "Use ", h(RowName, { row: model.activeId })),
                h("button", { type: "button", id: "kept", onClick: () => { kept.choose(kept.id); actions.choose(kept.id); } }, "Use ", h(RowName, { row: kept.id })),
                h("button", { type: "button", id: "made", onClick: () => actions.choose("made up") }, h(RowName, { row: "made up" }), "Made up"),
            ];
        },
    });
}`;

after(cleanUp);

/** What a screen reader gets: the only way to words that no element has. It asks the browser, not the page. */
function reader() {
    const real = Connection.prototype.send;
    let last: { connection: Connection; session: string } | undefined;

    Connection.prototype.send = function (method, params, session, timeout) {
        if (session !== undefined && method === "Runtime.evaluate") {
            last = { connection: this, session };
        }

        return real.call(this, method, params, session, timeout);
    };

    const ask = (method: string, params = {}) =>
        real.call(last!.connection, method, params, last!.session);

    return {
        stop: () => (Connection.prototype.send = real),
        async name(selector: string): Promise<string> {
            const { result } = await ask("Runtime.evaluate", {
                expression: `document.querySelector(${JSON.stringify(selector)})`,
            });

            if (!result.objectId) {
                return "(none)";
            }

            const { nodes } = await ask("Accessibility.getPartialAXTree", {
                objectId: result.objectId,
                fetchRelatives: false,
            });

            return String(nodes[0]?.name?.value ?? "");
        },
    };
}

/** 2 providers have a model with the same name. */
const provider = (id: string, models: { id: string; name: string }[]) =>
    fauxProvider({
        provider: id,
        tokensPerSecond: 2000,
        models: models.map((each) => ({ ...each, reasoning: true })),
    }) as ReturnType<typeof scriptedModel>;

test("a button says the row it acts on, and additions beside rows leave the lists alone", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    for (const name of ["quick-pick", "find-compact"]) {
        for (const type of ["ts", "js"]) {
            copyFileSync(new URL(`${name}.${type}`, examples), join(folder, `${name}.${type}`));
        }
    }

    for (const [name, js] of [
        ["marks", marksJs],
        ["wrong", wrongJs],
    ] as const) {
        writeFileSync(join(folder, `${name}.js`), js);
        writeFileSync(
            join(folder, `${name}.ts`),
            `/** ${name}. */\nexport default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
    }

    const route: FauxResponseStep = (request) => {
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
            : fauxAssistantMessage("Ready.");
    };

    const first = provider("faux", [
        { id: "faux-1", name: "Kestrel" },
        { id: "faux-2", name: "Merlin" },
    ]);
    const south = provider("south", [
        { id: "s-merlin", name: "Merlin" },
        { id: "s-osprey", name: "Osprey" },
    ]);

    for (const each of [first, south]) {
        each.setResponses(Array.from({ length: 100 }, () => route));
    }

    const heard = reader();

    t.after(heard.stop);

    const { app, id, page, base, see, type, open } = await screenBrowser(t, first, [south]);

    const says = async (selector: string, text: string) => {
        let got = "";

        await until(async () => (got = await heard.name(selector)) === text, `“${text}”`).catch(
            () => assert.equal(got, text),
        );
    };

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await see(
            `document.querySelector('${selector}').closest('section, .pop-menu')?.getAnimations().every(x => x.playState === 'finished')`,
        );
        assert.equal((await page.click({ selector })).covered, undefined);
    };

    const choose = async (name: string) => {
        await type(box, `Show ${name}`);
        await see("document.querySelector('.send-button.ready')");
        await page.evaluate("document.querySelector('.send-button.ready').click()");
        await see(`document.querySelector('.approval')?.innerText.includes('Turn on ${name}.ts?')`);
        await page.evaluate("document.querySelector('.approval .primary').click()");
        await until(() => !app.isBusy(id), "owner approval");
    };

    const picker = async (query = "") => {
        await page.evaluate(
            `(await import('/store.js')).openSheet({ type: 'model', query: ${JSON.stringify(query)} })`,
        );
        await see("document.querySelector('.model-row-wrap')");
        await page.evaluate("document.querySelector('.model-menu .pop-menu-list').focus()");
    };

    const gone = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    const model = async () => {
        const state = await app.agentState(id);

        return `${state?.model?.provider}/${state?.model?.modelId} ${state?.thinkingLevel}`;
    };

    const is = (text: string) => until(async () => (await model()) === text, text);
    const rowOf = (name: string) =>
        page.evaluate(
            `[...document.querySelectorAll('.model-row-wrap')].findIndex(x => x.innerText.includes('${name}')) + 1`,
        );

    await say(app, id, "Where is the Port?");
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await picker();

    const stock = await page.evaluate(
        "[...document.querySelectorAll('.model-menu .pop-menu-row')].map(x => x.id).join()",
    );

    assert.equal(
        await page.evaluate(
            "document.querySelectorAll('#model-options > :not(.model-row-wrap)').length",
        ),
        "0",
    );
    await gone();
    await choose("quick-pick");
    await choose("marks");

    // The button has the name of the highlighted row, and the provider where 2 rows have the same one.
    await picker();
    await says(pick, "Choose Kestrel");
    await page.press("ArrowDown");
    await says(pick, "Choose Merlin · faux");
    await page.press("ArrowDown");
    await says(pick, "Choose Merlin · south");
    // Each row has the addition of the other author, in its own words. The rows and their order are as before.
    assert.equal(
        await page.evaluate(
            "[...document.querySelectorAll('.model-menu .pop-menu-row')].map(x => x.id).join()",
        ),
        stock,
    );
    await see(`document.querySelectorAll('.model-row-wrap + .row-extra ${mark}').length === 4`);

    // Neither module has a word of it: not in a prop, a node to draw, an element or an event.
    await see(
        `document.querySelector('${pick}').textContent === 'Choose ' && document.querySelector('${pick}').innerText.trim() === 'Choose' && document.querySelector('${pick} .row-name').shadowRoot === null`,
    );

    // Room for all of it, at the narrowest width too.
    for (const width of [390, 340]) {
        await page.evaluate(`document.documentElement.style.width = '${width}px'`);
        await see(`[...document.querySelectorAll('.row-extra')].every((extra) => {
            const at = extra.getBoundingClientRect(), row = extra.previousElementSibling.getBoundingClientRect();
            const list = document.querySelector('#model-options').getBoundingClientRect();
            return at.left >= row.right - 1 && at.right <= list.right + 1 && row.width > 140 && Math.abs((at.top + at.bottom) / 2 - (row.top + row.bottom) / 2) < 2;
        })`);
    }

    await page.evaluate("document.documentElement.style.width = ''");

    // A press does what the button says, and nothing else: that provider's model.
    await press(pick);
    await is("south/s-merlin off");
    await see("!document.querySelector('.model-menu')");

    // Beside a row: the highlight and the keyboard stay, and the press is for that row, with its level.
    await picker();
    await says(pick, "Choose Merlin · south");
    const nth = await rowOf("Osprey");

    await see(`document.querySelectorAll('.row-extra ${mark} .go').length === 4`);
    await page.evaluate(
        `[...document.querySelectorAll('${mark} .go')][${nth} - 1].id = 'osprey'; [...document.querySelectorAll('${mark} .tried')][${nth} - 1].id = 'try-osprey'`,
    );
    await says("#osprey", "Osprey · high");
    await press("#try-osprey");
    await see(
        "document.querySelector('#try-osprey').ariaPressed === 'true' && document.activeElement.id === 'model-options'",
    );
    await says(pick, "Choose Merlin · south");

    // The other addition goes while the list is open, and comes back. No row, and nothing of the first, moves.
    const layer = "layer:core:sheet:model/ext:marks:mark";
    const set = (value: string | null) =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoice('${layer}', ${JSON.stringify(value)})`,
        );

    await page.evaluate(
        `window.kept = ['.model-row-wrap', '${pick}', '#model-options'].map(x => [x, document.querySelector(x)])`,
    );

    const same = () =>
        see(
            "kept.every(([x, node]) => node === document.querySelector(x)) && document.activeElement.id === 'model-options'",
        );

    await set(null);
    await see(`!document.querySelector('.row-extra') && !document.querySelector('${mark}')`);
    await same();
    await says(pick, "Choose Merlin · south");
    await set("ext:marks:mark");
    await see(`document.querySelectorAll('${mark}').length === 4`);
    await same();

    // The keyboard reaches a button beside a row, and Enter there is a press like any other.
    await page.evaluate(
        `[...document.querySelectorAll('${mark} .go')][${nth} - 1].id = 'osprey'; document.querySelector('#osprey').focus()`,
    );
    await page.press("Enter");
    await is("south/s-osprey high");
    await see("!document.querySelector('.model-menu')");

    // A name in a button binds it: no other row, none that is gone, and none that never was.
    await choose("wrong");
    await picker("r");
    await see("document.querySelector('.model-menu .pop-menu-search input')");
    await says("#other", "Use Osprey");
    await says("#kept", "Use Osprey");
    await press("#other");
    await type(".model-menu .pop-menu-search input", "kes");
    await says("#other", "Use Kestrel");
    await says("#kept", "Use");
    await press("#kept");
    await press("#made");
    await says("#made", "Made up");
    await see("document.querySelector('.model-menu')");
    assert.equal(await model(), "south/s-osprey high");
    assert.equal(
        await page.evaluate("JSON.stringify([vnode.props.children ?? null, vnode.type])"),
        '[null,"span"]',
    );
    // Reset takes all of them from this screen.
    await press(reset);
    await see("!document.querySelector('.screen-layer') && !document.querySelector('.row-extra')");
    await gone();

    // The same 2 files on lists of another kind, with another action each. A view of a third author draws this one: each
    // row and what is beside it stand together in its columns.
    await choose("find-compact");
    await open("Find in this session");
    await type(".find-input", "Port");
    await see(
        `document.querySelector('[aria-label="Compact results"] > .row-box > .find-result + .row-extra ${mark} .go')`,
    );
    assert.match(await heard.name(pick), /^Choose You, \d+:\d\d/);
    assert.match(await heard.name(`${mark} .go`), /^You, \d+:\d\d/);
    await press(`${mark} .go`);
    await see(
        `!document.querySelector('.sheet-host') && document.querySelector('[id^="entry-"].flash')?.innerText.includes('Port')`,
    );
    await page.evaluate(
        `(await import('/store.js')).openSheet({ type: 'session', id: ${id}, at: { x: 20, y: 60 } })`,
    );
    await see("document.querySelector('.session-menu')");

    const rename = "[data-row=rename]";

    await see(`document.querySelector('${rename}')`);
    assert.match(await heard.name(rename), /^Rename/);
    await page.press("ArrowDown");
    await page.press("ArrowDown");
    await see(`document.activeElement.matches('${mark} *')`);
    await press(rename);
    await see(
        "document.querySelector('.sheet input')?.closest('.sheet')?.innerText.includes('Rename')",
    );
    // A screen with no rows takes none, and a protected one nothing at all.
    await see("!document.querySelector('.screen-layer')");
    await gone();
    // The launcher's own commands are no public rows.
    await open("Appearance");
    await see("document.querySelector('.appearance-tabs')");
    await gone();

    const mac = await page.evaluate("/Mac/.test(navigator.platform)");

    await page.press(mac === "true" ? "Meta+k" : "Control+k");
    await type(".launcher input", ">Appearance");
    await see("document.querySelector('.launcher-item')");
    await see("!document.querySelector('.launcher .row-extra')");
    await type(".launcher input", "#");
    await see(
        `document.querySelector('.launcher-item + .row-extra ${mark} .go') && !document.querySelector('.launcher .row-extra + .row-extra')`,
    );

    // A long list mounts only what the person came to.
    const total = Number(await page.evaluate("document.querySelectorAll('.launcher-item').length"));
    const mounted = `beside['screen:core:panel:launcher'].length`;

    const seen = Number(await page.evaluate(mounted));

    assert.ok(seen > 0 && seen < total, `${seen} of ${total} rows: those below the list wait`);

    await page.press("Escape");

    const told = await page.evaluate("[...heard].join()");

    assert.deepEqual(
        told.match(/.{20}(?:Kestrel|Merlin|Osprey|south|Where|Port|You, ).{20}/g),
        null,
    );
    assert.match(told, /row-name/);
});
