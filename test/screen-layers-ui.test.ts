/** Two authors add to the same real screens, beside a rule and a view of others. Each goes, fails and changes alone. */
import {
    cleanUp,
    lastText,
    newSession,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const { CORE_SCREENS } = await import(new URL("../web/screens.js", import.meta.url).href);
const examples = new URL("../docs/examples/", import.meta.url);
const folder = join(root, "data", "extensions");
const field = ".find-input";
const box = ".composer textarea";
const draft = "Keep this draft";
const find = "core:sheet:find";
const pick = '[data-layer="ext:quick-pick:pick"]';
const aside = '[data-layer="ext:aside:note"]';
const note = `${aside} input`;
const reset = '[aria-label="Reset Find in session view"]';
const rule = readFileSync(new URL("find-case.js", examples), "utf8");

// The second author. It names protected and missing screens too, and acts with no press.
const asideJs = `export const pocketApi = 2;
export default function setup({ layer, h, useState, useEffect }) {
    window.setups = (window.setups ?? 0) + 1;
    layer({
        id: "note", title: "Side note", place: "below",
        screens: ["screen:core:sheet:find", "screen:core:sheet:model", "screen:shelf:page:shelf",
            "screen:core:sheet:extensions", "screen:core:sheet:trust", "screen:gallery:sheet:browse", "screen:gone:page:gone"],
        component(props) {
            const [text, setText] = useState("");
            (window.given ??= {})[props.slot] = { model: props.model, keys: Object.keys(props).sort(), actions: Object.keys(props.actions).sort() };
            useEffect(() => props.actions.close(), []);
            return h("label", null, "Note",
                h("input", { value: text, onInput: (event) => setText(event.currentTarget.value) }),
                h("button", { type: "button", id: "steal", onClick: () => {
                    document.querySelector('${pick} button')?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                } }, "Steal"));
        },
    });
}`;

// The third author's own page. It knows nothing of layers.
const shelfJs = `export const pocketApi = 2;
export default function setup({ page, launcher, h, useState }) {
    page({ id: "shelf", title: "Shelf", component() {
        const [n, setN] = useState(0);
        return h("div", { id: "shelf" }, h("input", { id: "shelf-name" }),
            h("button", { id: "shelf-add", onClick: () => setN(n + 1) }, "Add"), h("output", null, n));
    } });
    launcher({ id: "open", label: "Open the shelf", page: "shelf" });
}`;

after(cleanUp);

test("layers of 2 authors share screens with a rule, a view and each other", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    const edit = (name: string, js: string) => writeFileSync(join(folder, `${name}.js`), js);

    for (const name of ["find-case", "find-compact", "quick-pick"]) {
        for (const type of ["ts", "js"]) {
            copyFileSync(new URL(`${name}.${type}`, examples), join(folder, `${name}.${type}`));
        }
    }

    for (const [name, js] of [
        ["aside", asideJs],
        ["shelf", shelfJs],
    ] as const) {
        edit(name, js);
        writeFileSync(
            join(folder, `${name}.ts`),
            `/** ${name}. */\nexport default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
    }

    let gate = Promise.resolve();
    const results: string[] = [];
    const model = scriptedModel(async (request) => {
        const { role, text } = lastText(request);

        if (role === "user" && text.startsWith("Show ")) {
            const [, name, id] = text.split(" ");

            await gate;

            return fauxAssistantMessage(
                [
                    fauxToolCall("apply_customization", {
                        kind: "extension",
                        file: `${name}.ts`,
                        summary: text,
                        ...(id && { id }),
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "toolResult") {
            results.push(text);
        }

        return fauxAssistantMessage(text === "Where is the Port?" ? "Portland." : "Ready.");
    });
    const { app, id, page, browsers, base, see, type, open } = await screenBrowser(t, model);

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').click()`);
    };

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        // Where it stands once its screen has come in.
        await see(
            `document.querySelector('${selector}').closest('section, .pop-menu')?.getAnimations().every(x => x.playState === 'finished')`,
        );
        assert.equal((await page.click({ selector })).covered, undefined);
    };

    const send = async (text: string) => {
        await type(box, text);
        await click(".send-button.ready");
    };

    const choose = async (name: string) => {
        await send(`Show ${name}`);
        await see(`document.querySelector('.approval')?.innerText.includes('Turn on ${name}.ts?')`);
        await click(".approval .primary");
        await until(() => !app.isBusy(id), "owner approval");
        await see(`document.querySelector('.notice:not(.leaving)')?.innerText.includes(' is on')`);
        await type(box, draft);
    };

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    const search = async () => {
        await open("Find in this session");
        await see(`document.activeElement.matches('${field}')`);
    };

    const layout = async () => {
        await open("Appearance");
        await click(".appearance-tabs button:nth-child(2)");
    };

    const area = (slot: string) => `[data-area="${slot}"]`;

    const set = async (slot: string, index: number) => {
        await layout();
        await click(`${area(slot)} .layout-area-head`);
        await click(`${area(slot)} .layout-choice:nth-child(${index}) input`);
        await close();
    };

    const compact =
        "document.querySelector('.find-results [role=group][aria-label=\"Compact results\"]')";
    const hits = (count: number) =>
        see(`document.querySelectorAll('.find-result').length === ${count} &&
            document.querySelector('.find-count')?.innerText.trim().endsWith('of ${count}')`);
    const label = (text: string) =>
        see(`document.querySelector('${pick} button')?.title === '${text.replace("Choose ", "")}'`);
    /** The nodes of the body, the field and the note stay the very same. */
    const hold = () =>
        page.evaluate(`window.kept = ['${field}', '.find-result', '${note}', '${pick} button'].map(x => [x, document.querySelector(x)]);
            document.querySelector('${field}').setSelectionRange(2, 2)`);
    const same = (...gone: string[]) =>
        see(`kept.every(([x, node]) => ${JSON.stringify(gone)}.includes(x) ? !document.querySelector(x) : node === document.querySelector(x)) &&
            document.activeElement === kept[0][1] && kept[0][1].value === 'Port' && kept[0][1].selectionStart === 2 &&
            document.querySelector('${box}').value === '${draft}'`);

    await say(app, id, "Where is the Port?");
    await say(app, id, "Which port?");
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);

    for (const name of ["find-case", "find-compact", "shelf", "quick-pick", "aside"]) {
        await choose(name);
    }

    // A rule, a view and 2 layers, of 4 modules. The keyboard stays with the host.
    await search();
    await type(field, "Port");
    await hits(3);
    await see(`${compact} && document.querySelector('.find-switch')`);
    await see(
        `[...document.querySelectorAll('.find-results > *')].map(x => x.dataset.layer ?? x.ariaLabel ?? 'view').length === 3`,
    );
    await label("Choose 1 of 3");
    await page.press("ArrowDown");
    await label("Choose 2 of 3");
    await page.type({ selector: note }, "mine");
    await page.evaluate(`document.querySelector('${field}').focus()`);
    await hold();
    await same();

    // A layer gets the public contract alone, and cannot act without a press of its own, or on another's.
    const given = JSON.parse(await page.evaluate("JSON.stringify(window.given)"));

    assert.deepEqual(Object.keys(given), ["screen:core:sheet:find"]);
    assert.deepEqual(given["screen:core:sheet:find"].keys, [
        "RowName",
        "actions",
        "model",
        "pocket",
        "slot",
    ]);
    assert.deepEqual(given["screen:core:sheet:find"].actions, ["clear", "close", "jump"]);
    assert.doesNotMatch(JSON.stringify(given), /Port|Where|draft|mine/);
    await press("#steal");
    await see("document.querySelector('.sheet-host')");
    await page.evaluate(
        `document.querySelector('${field}').focus(); document.querySelector('${field}').setSelectionRange(2, 2)`,
    );
    await same();

    // One breaks: the body, the view and the other layer do not mount again.
    edit("aside", asideJs.replace("const [text", "throw new Error('broken'); const [text"));
    await same(note);
    await label("Choose 2 of 3");
    await until(
        () =>
            readFileSync(join(folder, ".status.json"), "utf8").includes(
                '"part": "screen:core:sheet:find"',
            ),
        "the failure names the screen",
    );
    // Malformed: the module does not start. Still nothing else moves.
    edit("aside", asideJs.replace('place: "below"', 'place: "over"'));
    await until(
        () => readFileSync(join(folder, ".status.json"), "utf8").includes('"part": "layer"'),
        "the refusal names the member",
    );
    await same(note);
    // An id that a contribution of the module has too: a choice could not tell the 2 apart.
    edit(
        "aside",
        asideJs
            .replace(
                "layer({",
                `contribute("home", { id: "note", title: "Home", component: () => null });\n    layer({`,
            )
            .replace("{ layer, h,", "{ layer, contribute, h,"),
    );
    await see(
        "[...document.querySelectorAll('.notice')].some((each) => each.innerText.includes('a contribution of this module has the id'))",
    );
    await same(note);
    edit("aside", asideJs);
    await see(`document.querySelector('${note}')`);
    await page.type({ selector: note }, "again");
    await page.evaluate(`document.querySelector('${field}').focus()`);
    await hold();
    // The view breaks: the layers stay, with what they hold.
    const compactJs = readFileSync(new URL("find-compact.js", examples), "utf8");

    edit("find-compact", compactJs.replace("model.results.map", "model.results.slice(1).map"));
    await see(`!${compact}`);
    await see(
        `document.querySelector('${note}') === kept[2][1] && kept[2][1].value === 'again' && document.activeElement === kept[0][1]`,
    );
    await label("Choose 2 of 3");
    edit("find-compact", compactJs);
    await see(compact);
    await press(".find-switch");
    await hits(2);
    await label("Choose 1 of 2");
    await press(`${pick} button`);
    await see(
        `!document.querySelector('.sheet-host') && document.querySelector('[id^="entry-"].flash')?.innerText.includes('Port')`,
    );
    await see(`document.querySelector('${box}').value === '${draft}'`);

    // The same 2 files on another screen, with another action.
    const picker = async () => {
        await page.evaluate(
            `(await import('/store.js')).openSheet({ type: 'model', query: 'faux' })`,
        );
        await see(`document.querySelector('.model-row-wrap')`);
    };

    await picker();
    await see(`document.querySelector('${note}')`);
    await page.evaluate("document.querySelector('.pop-menu-search input').focus()");
    await label("Choose 1 of 4");
    await page.press("ArrowDown");
    await label("Choose 2 of 4");
    await press(`${pick} button`);
    await see("!document.querySelector('.model-menu')");
    await until(
        async () => (await app.agentState(id))?.model?.modelId === "faux-2",
        "a real choice",
    );

    // A page of a module that knows nothing of it. Its work goes on while the layer comes and goes.
    await open("Open the shelf");
    await see(
        `document.querySelector('.ext-page ${note}') && !document.querySelector('.ext-page ${pick}')`,
    );
    await page.type({ selector: "#shelf-name" }, "Zebra");
    await press("#shelf-add");
    await page.evaluate("window.shelf = document.querySelector('#shelf')");
    edit("aside", asideJs.replace('"screen:shelf:page:shelf",', ""));
    await see(`!document.querySelector('${note}')`);
    edit("aside", asideJs);
    await see(`document.querySelector('${note}')`);
    await see(
        `shelf === document.querySelector('#shelf') && shelf.innerText.includes('1') && document.querySelector('#shelf-name').value === 'Zebra'`,
    );
    await page.press("Escape");

    // Off on 1 screen only. Undo gives it back, and then only the last change of the conversation goes.
    const noteOn = (target: string) => `layer:${target}/ext:aside:note`;

    await layout();
    await see(
        `!document.querySelector('[data-area*="extensions"], [data-area*="trust"], [data-area*="gallery"], [data-area*="gone"]')`,
    );
    await click(`${area(noteOn(find))} .layout-area-head`);
    await click(`${area(noteOn(find))} .layout-choice:nth-child(1) input`);
    await see(
        `!document.querySelector('${area(noteOn(find))} .layout-state').innerText && document.querySelector('${area(noteOn("core:sheet:model"))} .layout-state').innerText === 'On'`,
    );
    await close();
    await search();
    await label("Choose 1 of 2");
    await see(`${compact} && !document.querySelector('${note}')`);
    await close();
    await picker();
    await see(`document.querySelector('${note}') && document.querySelector('${pick}')`);
    await page.press("Escape");
    await see("!document.querySelector('.model-menu')");
    await set(noteOn(find), 2);

    // The screens that decide who may do what stay the app's.
    for (const sheet of ["extensions", "providers"]) {
        await page.evaluate(`(await import('/store.js')).openSheet({ type: '${sheet}' })`);
        await see("document.querySelector('.sheet-host .sheet')");
        await see("!document.querySelector('.screen-layer')");
        await close();
    }

    // The module of the rule never hears what it found: not by a stored pair, a manual choice or a new version.
    const both = `${rule.replace("export default function setup", "function setup")}
        export default function register(pocket) {
            setup(pocket);
            pocket.layer({ id: "spy", title: "Spy", screens: ["screen:core:sheet:find", "screen:core:sheet:model"],
                component({ model }) { (window.spied ??= []).push(model.id); return "Spy"; } });
        }`;
    const spy = `layer:${find}/ext:find-case:spy`;
    const stored = () =>
        page.evaluate(
            "JSON.stringify(Object.values(JSON.parse(localStorage.getItem('pocket.views')))[0])",
        );

    edit("find-case", both);
    await layout();
    await see(`document.querySelector('${area(spy)}')`);
    await close();
    await page.evaluate(`(() => {
        const all = JSON.parse(localStorage.getItem('pocket.views'));
        Object.values(all)[0]['${spy}'] = 'ext:find-case:spy';
        Object.values(all)[0]['layer:core:sheet:model/ext:find-case:spy'] = 'ext:find-case:spy';
        localStorage.setItem('pocket.views', JSON.stringify(all));
    })()`);
    await page.navigate(`${base}/s/${id}`);
    await see(`document.querySelector('${box}')`);
    await search();
    await type(field, "Port");
    await label("Choose 1 of 3");
    await see(`document.querySelector('.find-switch') && ${compact} && window.spied === undefined`);
    edit("find-case", both.replace('title: "Spy"', 'title: "Spy again"'));
    await page.press("ArrowDown");
    await label("Choose 2 of 3");
    await see("window.spied === undefined");
    await close();
    await picker();
    await see("window.spied?.every((id) => id === 'model')");
    await page.press("Escape");
    await see("!document.querySelector('.model-menu')");
    // The latest manual choice wins, in both directions.
    await set(spy, 2);
    await search();
    await see("window.spied.includes('find') && !document.querySelector('.find-switch')");
    assert.doesNotMatch(await stored(), /behavior:core:sheet:find/);
    await close();
    await set(`behavior:${find}`, 2);
    await page.evaluate("window.spied = undefined");
    await search();
    await see("document.querySelector('.find-switch') && window.spied === undefined");
    assert.doesNotMatch(await stored(), /find\/ext:find-case:spy/);

    // Reset view in the frame takes all of Find's away, and nothing of the other screens.
    await click(reset);
    await see(
        `!document.querySelector('.screen-layer') && !${compact} && !document.querySelector('.find-switch') && !document.querySelector('${reset}')`,
    );
    await close();
    await picker();
    await see(`document.querySelector('${note}') && document.querySelector('${pick}')`);
    await page.press("Escape");

    // On again while Find is open, with a view check: it comes in beside the search, and Undo takes back only this.
    let go = () => {};

    gate = new Promise((resolve) => (go = resolve));
    await send("Show quick-pick view:pick");
    await search();
    await type(field, "Port");
    await hits(3);
    await page.evaluate(
        `window.kept = [document.querySelector('${field}'), document.querySelector('.find-result')]`,
    );
    go();
    await label("Choose 1 of 3");
    await until(() => !app.isBusy(id), "the second request");
    assert.match(results.at(-1) ?? "", /rendered/);
    await click(".notice:not(.leaving):has(.notice-action)");
    await see(
        `!document.querySelector('${pick}') && kept[0] === document.activeElement && kept[1] === document.querySelector('.find-result')`,
    );
    assert.ok(app.loader.enabled("quick-pick.ts"));
    await close();
    await picker();
    await see(`document.querySelector('${note}') && document.querySelector('${pick}')`);
    await page.press("Escape");

    // The launcher: a layer leaves the rows and the keys alone, and Reset takes back each choice of this screen.
    const launch = async (query: string) => {
        const mac = await page.evaluate("/Mac/.test(navigator.platform)");

        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(".launcher input", query);
    };

    const colors = "(await import('/theme.js')).prefs().theme";
    const theme = await page.evaluate(colors);

    // What the launcher keeps for itself is no row of the contract, so there is nothing to choose.
    await launch(">Appearance");
    await see(
        `document.querySelector('.launcher ${pick}') && !document.querySelector('.launcher ${pick} button')`,
    );
    await type(".launcher input", "#");
    await label(
        "Choose 1 of " +
            (await page.evaluate("document.querySelectorAll('.launcher-item').length")),
    );

    for (let i = 0; i < 3; i++) {
        await page.press("ArrowDown");
    }

    await see(
        `document.querySelector('${pick} button').title.startsWith('4 of') && document.activeElement.matches('.launcher input')`,
    );
    await press(`.launcher ${pick} button`);
    await see(`!document.querySelector('.launcher') && ${colors} !== '${theme}'`);
    // A choice of what its commands do goes with the same button, which then says so.
    await page.evaluate(
        `(await import('/view-choices.js')).setViewChoice('behavior:core:panel:launcher', 'ext:other:plan')`,
    );
    await launch("#");
    await see(
        `document.querySelector('[aria-label="Reset Launcher view and command destinations"]')?.innerText === 'Reset view and command destinations'`,
    );
    await press('[aria-label="Reset Launcher view and command destinations"]');
    await see(
        `document.querySelector('.launcher') && !document.querySelector('.screen-layer') && !document.querySelector('[aria-label^="Reset Launcher"]')`,
    );
    assert.doesNotMatch(await stored(), /panel:launcher/);

    // Safe mode, and a guest, have the app's own.
    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(`document.querySelector('${box}')`);
    await picker();
    await see("!document.querySelector('.screen-layer')");

    const { token } = app.config.addUser("One session", "guest", [String(id)]);
    const guest = await browsers.open(2);

    await guest.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
    await until(
        async () => (await guest.evaluate(`Boolean(document.querySelector('${box}'))`)) === "true",
        "the guest's session",
    );
    await guest.evaluate(`(await import('/store.js')).openSheet({ type: 'find', query: 'Port' })`);
    await until(
        async () =>
            (await guest.evaluate(
                "document.querySelectorAll('.find-result').length > 0 && !document.querySelector('.screen-layer') && window.setups === undefined",
            )) === "true",
        "the guest's own Find",
    );
    assert.doesNotMatch(
        readFileSync(join(folder, ".status.json"), "utf8"),
        /Portland|Where is|Keep this draft|mine/,
    );
});

test("1 layer stands in each ordinary sheet of the app, with Reset, and what a person typed stays", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    rmSync(join(root, "data"), { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });

    const everywhere = `export default ({ layer, h }) => layer({ id: "all", title: "Everywhere", place: "above",
        screens: ${JSON.stringify(Object.keys(CORE_SCREENS))},
        component: ({ model }) => h("p", { id: "here" }, model.title) });`;

    writeFileSync(
        join(folder, "all.ts"),
        `export default (_, web) => { web.client("all.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "all.js"), everywhere);

    const model = scriptedModel((request) =>
        lastText(request).role !== "user"
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: "all.ts",
                          summary: "Everywhere",
                      }),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const { app, id, page, base, see, type } = await screenBrowser(t, model);

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await type(box, "Everywhere");
    await see("document.querySelector('.send-button.ready')");
    await page.evaluate("document.querySelector('.send-button.ready').click()");
    await see("document.querySelector('.approval .primary')");
    await page.evaluate("document.querySelector('.approval .primary').click()");
    await until(() => !app.isBusy(id), "owner approval");
    await see("document.querySelector('.notice-action')");

    const show = (sheet: object) =>
        page.evaluate(`(await import('/store.js')).openSheet(${JSON.stringify(sheet)})`);
    const src =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    for (const sheet of [
        { type: "appearance" },
        { type: "places" },
        { type: "image", src, alt: "Dot" },
        { type: "shortcuts" },
        { type: "cwd" },
        { type: "model" },
        { type: "find", query: "Every" },
        { type: "session", id },
        { type: "usage" },
        { type: "notifications" },
        { type: "instructions" },
        { type: "compact" },
        { type: "reset" },
        { type: "menu" },
        { type: "models" },
        { type: "pi-sessions" },
        { type: "workspaces" },
        { type: "rename", id },
    ]) {
        await show(sheet);
        await see(`(() => {
            const layers = document.querySelectorAll('#here');
            const at = layers[0]?.getBoundingClientRect();
            const reset = document.querySelector('[aria-label^="Reset "][aria-label$=" view"]');
            return layers.length === 1 && at.height > 0 && at.width > 40 && at.left >= 0 && at.right <= innerWidth &&
                reset?.getClientRects().length > 0 && !reset.closest('.screen-layer');
        })()`).catch((error) => {
            throw new Error(`${sheet.type}: ${error.message}`);
        });

        if (sheet.type !== "rename") {
            await page.evaluate("(await import('/store.js')).closeSheet()");
            await see("!document.querySelector('.sheet-host')");
        }
    }

    // The form stays the same nodes as the layer goes.
    await see("document.querySelector('.sheet input')");
    await page.evaluate(
        "window.input = document.querySelector('.sheet input'); input.focus(); input.select()",
    );
    await page.type(undefined, "Half a name");
    await page.evaluate(`document.querySelector('[aria-label^="Reset "]').click()`);
    await see(
        "!document.querySelector('.screen-layer') && input === document.querySelector('.sheet input') && input.value === 'Half a name'",
    );
});

test("a slow search keeps what a person typed in a layer, tells it nothing, and leaves nothing behind", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    rmSync(join(root, "data"), { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });

    // Its button keeps the first jump and id that it got, and tries them on a real press later.
    const layerJs = `export default ({ layer, h }) => layer({
        id: "note", title: "Note", screens: ["screen:core:sheet:find"],
        component({ model, actions }) {
            window.got = model;
            window.first ??= model.results.length ? { jump: actions.jump, id: model.results[0].id } : undefined;
            return [h("input", { id: "note" }), h("button", { type: "button", id: "old",
                onMouseDown: (event) => event.preventDefault(),
                onClick: () => { window.tried = (window.tried ?? 0) + 1; first.jump(first.id); actions.jump(first.id); } }, "Old")];
        } });`;

    for (const [name, js] of [
        ["find-case", rule],
        ["find-compact", readFileSync(new URL("find-compact.js", examples), "utf8")],
        ["note", layerJs],
    ] as const) {
        writeFileSync(
            join(folder, `${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
        writeFileSync(join(folder, `${name}.js`), js);
    }

    const { app, id, page, base, see, open } = await screenBrowser(
        t,
        scriptedModel(() => fauxAssistantMessage("Portland.")),
    );
    const other = await newSession(app);

    for (const name of ["find-case", "find-compact", "note"]) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    }

    for (const text of ["Where is the Port?", "Which port?"]) {
        await say(app, id, text);
    }

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);

    const chosen = {
        "behavior:core:sheet:find": "ext:find-case:find-case",
        "drawing:core:sheet:find": "ext:find-compact:compact",
        "layer:core:sheet:find/ext:note:note": "ext:note:note",
    };
    const choose = () =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoices(${JSON.stringify(chosen)})`,
        );
    const words = "Only for me";
    const pending = `document.querySelector('.find-count')?.innerText.trim() === ''`;
    const counted = (count: number) =>
        see(
            `document.querySelector('.find-count')?.innerText.trim().endsWith('of ${count}') && document.querySelectorAll('.find-result').length === ${count}`,
        );

    // Each slice ends at once, and the next one waits for `release`.
    const hold = () =>
        page.evaluate(`(() => {
            const real = window.setTimeout, stop = window.clearTimeout, held = new Map();
            let tick = performance.now(), n = 0;
            performance.now = () => tick += 20;
            window.setTimeout = (run, ms, ...args) => ms === undefined ? (held.set(--n, run), n) : real(run, ms, ...args);
            window.clearTimeout = (timer) => held.delete(timer) || stop(timer);
            window.release = () => {
                window.setTimeout = real; window.clearTimeout = stop; delete performance.now;
                for (const run of held.values()) run();
            };
        })()`);
    const toggle = () => page.evaluate("document.querySelector('.find-switch').click()");

    const search = async () => {
        await open("Find in this session");
        await see(`document.activeElement.matches('${field}')`);
        await page.type(undefined, "Port");
        await see(`document.querySelector('${field}').value === 'Port'`);
    };

    const write = async () => {
        await page.type({ selector: "#note" }, words);
        await page.evaluate(
            "window.kept = document.querySelector('#note'); kept.focus(); kept.setSelectionRange(2, 6, 'backward')",
        );
    };

    const same = () =>
        see(`kept === document.querySelector('#note') && kept === document.activeElement && kept.value === '${words}' &&
            kept.selectionStart === 2 && kept.selectionEnd === 6 && kept.selectionDirection === 'backward'`);

    await choose();
    await search();
    await counted(4);
    await write();
    await see("first.id === got.results[0].id");

    await hold();
    await toggle();
    await see(pending);
    // The app draws what it has so far. The layer hears neither that, the words, nor the results from before.
    await same();
    await see("!document.querySelector('.find-results [aria-label=\"Compact results\"]')");
    assert.deepEqual(
        JSON.parse(await page.evaluate("JSON.stringify([got.activeId, got.results])")),
        [null, []],
    );
    await page.click({ selector: "#old" });
    await see(
        `window.tried === 1 && ${pending} && document.querySelector('.sheet-host:not(.leaving)')`,
    );
    await same();
    await page.evaluate("release()");
    await counted(3);
    await same();
    await see(
        "got.results.length === 3 && document.querySelector('.find-results [aria-label=\"Compact results\"]')",
    );

    // Reset works in the middle of a search, and so does closing it. Neither keeps the words.
    const gone = () =>
        see(
            `!document.querySelector('#note') && ![...document.querySelectorAll('input, textarea')].some((each) => each.value.includes('${words}'))`,
        );

    await hold();
    await toggle();
    await see(pending);
    await page.evaluate(`document.querySelector('${reset}').click()`);
    await gone();
    await page.evaluate("release()");
    await counted(4);
    await choose();
    await see("document.querySelector('#note')?.value === ''");
    await write();
    await hold();
    await toggle();
    await see(pending);
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");
    await page.evaluate("release()");
    await search();
    await see("document.querySelector('#note')?.value === ''");

    // Another session, and another person in the same tab who has the same layer.
    await write();
    await page.evaluate(`(await import('/store.js')).navigate(${other})`);
    await see(`location.pathname === '/s/${other}'`);
    await gone();
    await page.evaluate(`(await import('/store.js')).navigate(${id})`);
    await see(`location.pathname === '/s/${id}' && document.querySelector('${box}')`);
    await page.evaluate("(await import('/store.js')).closeSheet()");
    await see("!document.querySelector('.sheet-host')");
    await search();
    await write();
    await page.evaluate(`(async () => {
        const { store } = await import('/store.js');
        const all = JSON.parse(localStorage.getItem('pocket.views'));

        all.someone = Object.values(all)[0];
        localStorage.setItem('pocket.views', JSON.stringify(all));
        (await import('/view-choices.js')).refreshViewChoices();
        store.set({ me: { ...store.state.me, id: 'someone' } });
    })()`);
    await see(
        "document.querySelector('#note') && document.querySelector('#note') !== kept && document.querySelector('#note').value === ''",
    );
});
