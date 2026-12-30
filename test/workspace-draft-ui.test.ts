/**
 * The window around an open page changes, so the page is drawn in another place: by an edit of the module that owns both,
 * and by a choice in Layout alone. The page is still the same opening. A close, another shape, another session and a
 * module turned off are not.
 */
import { cleanUp, newSession, owner, root, scriptedModel } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");
const field = '.ext-page [aria-label="Words"]';
const draft = Array.from({ length: 30 }, (_, i) => `Unsent line ${i}`).join("\n");

/** `spread` draws the open page beside a column of its own. The editor comes late, as after a read of a file. */
const source = (spread: boolean, shape = "1") => `export default function setup(pocket) {
    const { h, useState, useEffect, useRef } = pocket;
    function Editor({ useDraft }) {
        const ref = useRef(null);
        const [words, change] = useDraft("words", "", ref);
        return h("textarea", { ref, "aria-label": "Words", style: "height:80px;line-height:20px", value: words,
            onInput: (event) => change(event.currentTarget.value) });
    }
    function Page({ useDraft }) {
        const [ready, set] = useState(false);
        useEffect(() => { const timer = setTimeout(() => set(true), 60); return () => clearTimeout(timer); }, []);
        return ready ? h(Editor, { useDraft }) : "Reading";
    }
    function Window({ model, parts, BuiltIn }) {
        return ${String(spread)} && model.page && model.wide
            ? h("section", { id: "spread", style: "display:flex;flex:1;min-width:0;min-height:0" },
                h(parts.Navigation, { key: "navigation" }), h("aside", {}, "Surveys"), h(parts.Main, { key: "main" }))
            : h(BuiltIn);
    }
    pocket.page({ id: "linked", title: "Linked", address: true, draftVersion: "${shape}", component: Page });
    pocket.page({ id: "plain", title: "Plain", draftVersion: "${shape}", component: Page });
    pocket.view({ id: "window", slot: "workspace", title: "Field station", component: Window });
    window.show = (id) => pocket.openPage(id);
    window.leave = () => pocket.closePage();
    window.go = (id) => pocket.openConversation(id);
}`;

after(cleanUp);

test("an open page keeps its draft, selection and scroll while the window around it changes and changes back", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const save = (text: string) => writeFileSync(join(folder, "station.js"), text);

    mkdirSync(folder, { recursive: true });
    save(source(false));
    writeFileSync(
        join(folder, "station.ts"),
        `export default (_, web) => { web.client("station.js", { access: "owner" }); };`,
    );

    const { app, id, page, base, see, type } = await screenBrowser(t, scriptedModel());
    const next = await newSession(app);

    const choose = (view: string | null) =>
        page.evaluate(
            `(await import("/view-choices.js")).setViewChoice("workspace", ${JSON.stringify(view)})`,
        );

    const prime = async (screen: string) => {
        await see("window.show");
        await see(`show("${screen}") || document.querySelector('.ext-page')`);
        await see(`document.querySelector('${field}')?.value === ''`);
        await type(field, draft);
        await page.evaluate(`
            window.old = document.querySelector('${field}');
            old.setSelectionRange(125, 134, "backward");
            old.scrollTop = 122;
        `);
    };

    /** The page is drawn anew, and all that the person had in it is there. */
    const kept = async (step: string, spread: boolean) => {
        await see(
            `${spread ? "" : "!"}document.querySelector('#spread') && document.querySelector('${field}') && document.querySelector('${field}') !== old`,
        );
        await see(`document.activeElement === document.querySelector('${field}')`);
        assert.deepEqual(
            JSON.parse(
                await page.evaluate(`
                    window.old = document.querySelector('${field}');
                    return JSON.stringify([old.value, old.selectionStart, old.selectionEnd, old.selectionDirection, old.scrollTop]);
                `),
            ),
            [draft, 125, 134, "backward", 122],
            step,
        );
    };

    await app.setExtensionEnabled(owner(app), "station.ts", true);
    await page.setViewport({ width: 1280, height: 900, scale: 1, mobile: false });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see("window.show && document.querySelector('.composer textarea')");
    await choose("ext:station:window");

    // One module owns the page and the window: an edit of the window moves the page.
    await prime("linked");
    save(source(true));
    await kept("the edit", true);
    await see(`location.pathname + location.hash === '/s/${id}#x/station/linked'`);
    save(source(false));
    await kept("the edit back", false);

    // A choice alone, with no new version of any module, for both kinds of page.
    save(source(true));
    await kept("the edit again", true);
    await choose(null);
    await kept("the built-in window", false);
    await choose("ext:station:window");
    await kept("the choice back", true);
    await page.evaluate("leave()");
    await see("!document.querySelector('.ext-page')");
    await prime("plain");
    await choose(null);
    await kept("a page with no address", false);
    await choose("ext:station:window");
    await kept("a page with no address, back", true);

    // What ends a draft still does: a close, another shape, the module off, and another session.
    const empty = () => see(`document.querySelector('${field}')?.value === ''`);

    await page.evaluate("leave()");
    await see("!document.querySelector('.ext-page')");
    await prime("plain");
    save(source(false, "2"));
    await empty();
    await type(field, "Second shape");
    await page.evaluate("window.before = window.show");
    await app.setExtensionEnabled(owner(app), "station.ts", false);
    await see(`!document.querySelector('${field}')`);
    await app.setExtensionEnabled(owner(app), "station.ts", true);
    await see("window.show !== before");
    await see(`show("plain") || document.querySelector('.ext-page')`);
    await empty();
    await type(field, "First session");
    await page.evaluate(`go(${next})`);
    await see(`location.pathname === '/s/${next}' && !document.querySelector('.ext-page')`);
    await page.evaluate(`go(${id})`);
    await see(`location.pathname === '/s/${id}' && document.querySelector('.composer textarea')`);
    await see(`show("plain") || document.querySelector('.ext-page')`);
    await empty();
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
