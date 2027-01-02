/** Unrelated API 2 drawings, independent of the host picker, artifact provider and review controls. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { cleanUp, lastText, owner, root, scriptedModel, work } from "./helpers.ts";
import { landing, publishDesign } from "./design-fixtures.ts";
import { screenBrowser } from "./screen-browser.ts";

const folder = join(root, "data", "extensions");
const review = "screen:core:panel:review";
const launcher = "screen:core:panel:launcher";
const index = '[aria-label="Review by topic"]';
const choices = {
    [launcher]: "ext:control-room:jump",
    "core:artifacts": "ext:control-room:table",
    [review]: "ext:control-room:index",
    "behavior:core:panel:review": "ext:control-room:reading",
};

after(cleanUp);

test("a public command palette, version table and independent host reviews on phone and desktop", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    for (const file of ["control-room.js", "control-room.ts"]) {
        copyFileSync(new URL(`../docs/examples/${file}`, import.meta.url), join(folder, file));
    }

    writeFileSync(
        join(folder, "pending.ts"),
        `export default (_, web) => { web.client("pending.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "pending.js"), `export default function setup() {}`);
    writeFileSync(
        join(folder, "ordinary.ts"),
        `export default (_, web) => { web.client("ordinary.js", { access: "owner" }); };`,
    );
    writeFileSync(
        join(folder, "ordinary.js"),
        `export const pocketApi = 2;
        export default function setup({ contribute }) {
            for (const point of ["${review}", "pocket-files.picker", "${launcher}"]) {
                contribute(point, { id: point === "${launcher}" ? "launcher" : point === "${review}" ? "review" : "picker",
                    ...(point === "${launcher}" && { contract: 2 }), title: "Without scope",
                    component() { window.unreviewed = true; return "unreviewed"; } });
            }
            window.registeredOrdinary = true;
        }`,
    );
    writeFileSync(
        join(folder, "probe.ts"),
        `export default (_, web) => { web.client("probe.js", { access: "owner", screens: true }); };`,
    );
    writeFileSync(
        join(folder, "probe.js"),
        `export const pocketApi = 2;
        export default function setup({ contribute, h }) {
            window.reviews = [];
            contribute("${review}", { id: "probe", title: "Review probe", component({ model, actions, parts }) {
                window.reviews.push([model, Object.keys(actions), Object.keys(parts)]);
                actions.approve?.(true);
                return h("button", { id: "pretend", onClick: () => actions.visit("approve") }, "Try");
            } });
            contribute("${review}", { id: "bad", title: "Invalid layout", data: { layout: { approval: { hide: "warnings" } } } });
            contribute("pocket-files.picker", { id: "files", title: "File list", component({ model, actions, parts }) {
                return model.items.map(item => {
                    const Child = parts["children:" + item.id];
                    return h("div", { key: item.id }, h("button", { class: "probe-file", "data-name": item.name,
                        onClick: () => actions.choose(item.id) }, item.name), Child && h(Child));
                });
            }});
            contribute("screen:core:sheet:model", { id: "models", title: "Model list", contract: 2,
                component({ model, actions, parts }) {
                    return [h(parts.Search), h("button", {style: {visibility: "hidden"}}, "hidden"),
                        model.models.filter(row => row.usable).map(row => h("button", { class: "probe-model", onClick: () => actions.choose(row.id) }, row.provider))];
                }
            });
            contribute("screen:core:sheet:folder", { id: "folders", title: "Folder list", contract: 2,
                component({model, actions}) { return h("div", { id: "probe-folders" }, model.location,
                    model.entries.map(row => h("button", { class: "probe-dir", onClick: () => actions.select(row.id) }, row.label))); }
            });
            contribute("screen:core:sheet:find", { id: "find", title: "Find words", contract: 2,
                component({model, actions, parts}) { return h("div", null,
                    h(parts.Search), h("button", {disabled: true}, "disabled"),
                    h("input", {id: "probe-query", value: model.query, onInput: e => actions.input(e.target.value)}),
                    model.results.map(row => h("button", {class: "probe-hit", onClick: () => actions.jump(row.id)}, row.snippet)));
                } });
        }`,
    );
    const model = scriptedModel((request) =>
        lastText(request).role === "user"
            ? fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: "pending.ts",
                          summary: "Review this layout",
                      }),
                  ],
                  { stopReason: "toolUse" },
              )
            : fauxAssistantMessage("Ready."),
    );
    const { app, id, base, page, see, type } = await screenBrowser(t, model);

    mkdirSync(join(work, "example"), { recursive: true });
    writeFileSync(join(work, "alpha.txt"), "Open in Files");
    writeFileSync(join(work, "example", "nested.txt"), "Inside a subfolder");

    for (const name of ["artifacts", "control-room", "probe", "pocket-files", "ordinary"]) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    }

    await publishDesign(app, id, { id: "landing", title: "Roast", content: landing("Fresh") });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    const host = `(await import('/store.js'))`;

    const pick = async (values: Record<string, string | null>) => {
        await page.evaluate(
            `(await import('/view-choices.js')).chooseViews(${JSON.stringify(values)})`,
        );
    };

    const show = async (name: string) => {
        await page.evaluate(`${host}.openSheet({type:'${name}'})`);
    };

    const close = async () => {
        await page.evaluate(`${host}.closeSheet()`);
        await see(`!document.querySelector('.sheet-host')`);
    };

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const allow = async (area: string, title: string) => {
        const slot = area.replace(/^drawing:/, "screen:");
        const access = `(await import('/views.js')).viewAccess('${slot}', 'screens')`;
        const field = `[...document.querySelectorAll('[data-area="${area}"] .layout-choice')].find(node => node.innerText.includes('${title}'))`;

        await page.evaluate(
            `${host}.openSheet({ type: 'appearance', tab: 'layout', area: '${area}' })`,
        );
        await see(`${field}?.innerText.includes('Reads')`);
        await page.evaluate(`${field}.querySelector('input').focus()`);
        await page.press("Space");
        await see(access);
        await close();
    };

    await see(`window.reviews && window.registeredOrdinary && ${host}.viewSynced(${id})`);

    for (const target of [launcher, review, "pocket-files.picker"]) {
        assert.equal(
            await page.evaluate(
                `(await import('/views.js')).viewOptions('${target}').some(row => row.module === 'ordinary')`,
            ),
            "false",
        );
    }

    await page.evaluate(`(await import('/theme.js')).setPrefs({motion:'reduced'})`);
    await pick(choices);
    assert.equal(
        await page.evaluate(`!!(await import('/views.js')).viewAccess('${launcher}', 'screens')`),
        "false",
    );
    await allow("screen:core:sheet:folder", "Folder list");
    await allow(launcher, "Fuzzy destinations");
    await allow(review, "Review by topic");
    const keys =
        (await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)")) === "true"
            ? "Meta+k"
            : "Control+k";
    const fuzzy = '[aria-label="Fuzzy destinations"]';

    await page.press(keys);
    await type(".launcher input", ">nwsess");
    await see(`document.querySelector('${fuzzy} button')?.textContent === 'New session'`);
    await page.evaluate(`document.querySelector('${fuzzy} button').click()`);
    assert.equal(await page.evaluate(`!!${host}.store.state.launcher`), "true");
    await press(`${fuzzy} button`);
    await see(`document.querySelector('[data-sheet="cwd"] #probe-folders')`);
    await close();
    await show("artifacts");
    await see(
        `document.querySelector('table[aria-label="Artifact versions"] tbody button')?.innerText === 'Roast'`,
    );
    await press('table[aria-label="Artifact versions"] tbody button');
    await see(`${host}.store.state.sheet?.type === 'viewer'`);
    await close();

    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await allow("screen:core:sheet:model", "Model list");
    await page.evaluate(`${host}.openSheet({type:'model', query:'faux'})`);
    await see(`document.querySelector('.probe-model')?.innerText === 'faux'`);
    await see(
        `document.querySelector('.probe-model').checkVisibility({visibilityProperty:true, opacityProperty:true})`,
    );
    await press(".pop-menu-search input");
    await see(`document.activeElement.matches('.probe-model')`);
    await page.press("Enter");
    await see(`!${host}.store.state.sheet`);
    await allow("pocket-files.picker", "File list");
    const files = `(await import('/points.js')).serviceOf('pocket-files')`;

    await page.evaluate(`${files}.show('files')`);
    await see(`document.querySelector('.ft-tree .probe-file')`);
    await press('.probe-file[data-name="example"]');
    await see(`document.querySelector('.probe-file[data-name="nested.txt"]')`);
    await type(".ft-filter", "alpha");
    await see(`document.querySelector('.probe-file')?.textContent === 'alpha.txt'`);
    await press(".probe-file");
    await see(`document.querySelector('.ft-view')?.innerText.includes('Open in Files')`);
    await page.evaluate(`${files}.hide()`);
    await page.evaluate(
        `${host}.openSheet({ type: 'record-share', module: '@pocket', id: 'spaces' })`,
    );
    await see(
        `document.querySelector('[data-review="sharing"] ${index}')?.textContent.includes('Session access')`,
    );
    await page.evaluate(
        `[...document.querySelectorAll('${index} button')].find(node => node.textContent.includes('Session access')).focus()`,
    );
    await page.press("Enter");
    await see(`document.querySelector('details[data-review-section="sessions"][open]')`);
    await close();
    await show("extensions");
    await see(`document.querySelector('[data-review-frame="inset"] ${index} button')`);
    await press(`${index} button`);
    await see(`${host}.store.state.sheet?.type === 'extension-detail'`);
    await page.evaluate(`${host}.closeSheet()`);
    await see(`!${host}.store.state.sheet || ${host}.store.state.sheet.type === 'extensions'`);
    await close();
    await allow(review, "Review probe");
    await type(".composer textarea", "Compare the alternative");
    await press(".send-button.ready");
    await see(
        `document.querySelector('.approval[data-review="approval"] .primary') && document.querySelector('#pretend')`,
    );
    await press("#pretend");
    // A navigator can be selected without its sibling layout rule.
    await pick({ "behavior:core:panel:review": null });
    await see(
        `document.querySelector('.approval[data-review]:not([data-review-frame])') && document.querySelector('#pretend')`,
    );
    await page.evaluate(`document.querySelector('.approval .primary').click()`);
    await see(
        `${host}.store.state.view.approvals?.length === 1 && document.querySelector('.approval:not(:has(:disabled))')`,
    );
    const observed = JSON.parse(await page.evaluate("JSON.stringify(window.reviews)"));

    assert.deepEqual(observed.at(-1).slice(1), [["close", "visit"], []]);
    assert.doesNotMatch(JSON.stringify(observed), /pending.ts|Review this layout/);
    await press(".approval .deny");
    await see(`!document.querySelector('.approval') && !${host}.store.state.view.live?.busy`);
    await pick({ "behavior:core:panel:review": choices["behavior:core:panel:review"] });
    await page.evaluate(
        `${host}.store.set({auth: {flowId:'test',providerName:'Example', events:[],prompt:{type:'secret',id:'test',message:'Example key'}}})`,
    );
    // AuthDialog clears the prior prompt in a passive effect. Start typing only after that reset.
    await see(
        `document.querySelector('[data-review="signin"] input[type="password"]')?.checkVisibility({opacityProperty:true})`,
    );
    await page.evaluate(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    );
    await type('[data-review="signin"] input[type="password"]', "private-field-849");
    assert.doesNotMatch(
        await page.evaluate("JSON.stringify(window.reviews)"),
        /private-field|Example key|signin/,
    );
    await page.evaluate(`${host}.store.set({auth:null})`);
    await allow("drawing:core:sheet:find", "Find words");
    await show("find");
    await type("#probe-query", "Compare");
    await see(`document.querySelector('.probe-hit')?.textContent.includes('alternative')`);
    await see(
        `document.querySelector('.probe-hit').checkVisibility({visibilityProperty:true, opacityProperty:true})`,
    );
    await press(".find-input");
    await see(`document.activeElement.matches('.probe-hit')`);
    await page.press("ArrowUp");
    await see(`document.activeElement.matches('.find-input')`);
    await page.press("ArrowDown");
    await see(`document.activeElement.matches('.probe-hit')`);
    await page.press("Enter");
    await see(`!${host}.store.state.sheet`);
    await pick({ "behavior:core:panel:review": "ext:probe:bad", [review]: null });
    await show("spend");
    await see(`document.querySelector('[data-sheet="spend"]:not([data-review])')`);
    await close();
    await pick(choices);
    await page.press(keys);
    await see(`document.querySelector('${fuzzy} button')`);
    await app.setExtensionEnabled(owner(app), "control-room.ts", false);
    await see(`!document.querySelector('${fuzzy}') && document.querySelector('.launcher-item')`);
    await page.press("Escape");
    await show("artifacts");
    await see(
        `document.querySelector('[data-sheet="artifacts"]')?.innerText.includes('Roast') && !document.querySelector('table[aria-label="Artifact versions"]')`,
    );
});
