/**
 * A person is in the middle of a word with an input method when the app around their field changes. Chromium's own
 * composition (`Input.imeSetComposition`), not events that a script makes. An edit of the module waits for the end of the
 * word. Another window cannot: it takes the field away, which ends the composition. What was shown stays, 1 time, and the
 * next word goes on after it. A close, another shape, session or role, and a module turned off wait for nothing.
 */
import { cleanUp, newSession, owner, root, scriptedModel } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Connection } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");

/** The page's own line to the browser: `BrowserPage` has no input method. */
let line: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined;
const { send } = Connection.prototype;

Connection.prototype.send = function (method, params, session, timeoutMs) {
    if (session !== undefined) {
        line = (name, values) => send.call(this, name, values, session);
    }

    return send.call(this, method, params, session, timeoutMs);
};

const WINDOW = `({ model, parts, BuiltIn }) => model.wide
    ? h("section", { id: "spread", style: "display:flex;flex:1;min-width:0;min-height:0" },
        h(parts.Navigation, { key: "n" }), h(parts.Main, { key: "m" }), h(parts.Panel, { key: "p" }))
    : h(BuiltIn)`;

/** `own` gives the panel a frame of its own. `spread` says what this module's own window draws. */
const words = (version: string, { shape = "1", own = false, spread = false } = {}) =>
    `export default function setup(pocket) {
    const { h, useRef, useState } = pocket;
    function Words({ useDraft }) {
        const ref = useRef(null);
        const [words, change] = useDraft("words", "", ref);
        return h("textarea", { ref, id: "words", "data-version": "${version}", value: words, onInput: (e) => change(e.currentTarget.value) });
    }
    function Page({ useDraft }) {
        const [away, take] = useState(false);
        window.take = take;
        return away ? "Away" : h(Words, { useDraft });
    }
    function Dock({ useDraft, beside, leaving, close }) {
        pocket.useBack(!beside && !leaving, close);
        return h("section", { "data-dock": "", id: "own", tabIndex: -1, inert: leaving, class: leaving ? "leaving" : "" },
            h("button", { onClick: close }, "Done"), h(Words, { useDraft }));
    }
    pocket.page({ id: "page", title: "Page", draftVersion: "${shape}", component: Page });
    pocket.panel({ id: "panel", title: "Panel", draftVersion: "${shape}", ${own ? 'frame: "own", component: Dock' : "component: Page"} });
    pocket.view({ id: "window", slot: "workspace", title: "Own window",
        component: ${spread ? WINDOW : "({ BuiltIn }) => h(BuiltIn)"} });
    window.app = { loaded: "${version}", page: () => pocket.openPage("page"), panel: () => pocket.openPanel("panel"),
        leave: () => { pocket.closePage(); pocket.closePanel(); }, go: (id) => pocket.openConversation(id) };
}`;

after(cleanUp);

test("words under an input method stay, 1 time, while the module or the window changes", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const save = (source: string) => writeFileSync(join(folder, "words.js"), source);

    mkdirSync(folder, { recursive: true });
    save(words("one"));
    writeFileSync(
        join(folder, "frame.js"),
        `export default ({ view, h }) => { view({ id: "window", slot: "workspace", title: "Window", component: ${WINDOW} }); };`,
    );

    for (const name of ["words", "frame"]) {
        writeFileSync(
            join(folder, `${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "view" }); };`,
        );
    }

    const { app, id, page, base, see } = await screenBrowser(t, scriptedModel());
    const next = await newSession(app);
    const guest = app.config.addUser("Guest", "guest");
    const field = "document.querySelector('#words')";

    const compose = (text: string) =>
        line!("Input.imeSetComposition", {
            text,
            selectionStart: text.length,
            selectionEnd: text.length,
        });
    const commit = (text: string) => line!("Input.insertText", { text });
    const choose = (view: string | null) =>
        page.evaluate(
            `(await import("/view-choices.js")).setViewChoice("workspace", ${JSON.stringify(view)})`,
        );

    /** The field of this version has these words and the caret after them. */
    const has = async (text: string, version: string, step: string) => {
        await see(
            `${field}?.dataset.version === '${version}' && document.activeElement === ${field}`,
        ).catch((error: unknown) => {
            throw new Error(step, { cause: error });
        });
        assert.deepEqual(
            JSON.parse(
                await page.evaluate(
                    `return JSON.stringify([${field}.value, ${field}.selectionStart, ${field}.selectionEnd])`,
                ),
            ),
            [text, text.length, text.length],
            step,
        );
    };

    const start = async (screen: "page" | "panel") => {
        await see(`app.${screen}() || ${field}?.value === ''`);
        await page.evaluate(`${field}.focus()`);
        await commit("abc");
        await compose("か");
        await compose("かん");
    };

    /** Leave, and see that the next opening has nothing of the last one. */
    const leave = async () => {
        await page.evaluate("app.leave()");
        await see(`!${field}`);
    };

    /** The window takes the field away in the middle of the word. */
    const moved = (spread: boolean) =>
        see(`!!document.querySelector('#spread') === ${String(spread)} && ${field} !== old`);
    const mark = () => page.evaluate(`window.old = ${field}`);

    for (const name of ["words.ts", "frame.ts"]) {
        await app.setExtensionEnabled(owner(app), name, true);
    }

    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}&next=/s/${id}`);
    await see("window.app && document.querySelector('.composer textarea')");

    for (const screen of ["page", "panel"] as const) {
        // Another window, and back.
        save(words(`${screen} 1`));
        await see(`app.loaded === '${screen} 1'`);
        await start(screen);
        await mark();
        await choose("ext:frame:window");
        await moved(true);
        await has("abcかん", `${screen} 1`, `${screen}: another window`);
        await compose("じ");
        await commit("字");
        await compose("ほ");
        await mark();
        await choose(null);
        await moved(false);
        await has("abcかん字ほ", `${screen} 1`, `${screen}: the window back`);

        // An edit waits for the end of the word, also one to a frame of its own.
        await compose("ん");
        save(words(`${screen} 2`, { own: true }));
        await see(`app.loaded === '${screen} 2'`);
        await compose("んま");
        await has("abcかん字ほんま", `${screen} 1`, `${screen}: the edit waits`);
        await commit("間");
        await has("abcかん字ほ間", `${screen} 2`, `${screen}: the edit after the word`);

        // The window goes while an edit waits: the new version starts with the words.
        await compose("と");
        save(words(`${screen} 3`));
        await see(`app.loaded === '${screen} 3'`);
        await mark();
        await choose("ext:frame:window");
        await moved(true);
        await has("abcかん字ほ間と", `${screen} 3`, `${screen}: the window while an edit waits`);
        await choose("ext:words:window");
        await moved(false);

        // One edit changes both: the module's own window, and the field in it.
        await compose("も");
        await mark();
        save(words(`${screen} 4`, { spread: true }));
        await moved(true);
        await has("abcかん字ほ間とも", `${screen} 4`, `${screen}: an edit of the window`);
        await choose(null);
        await leave();
    }

    // The module takes its own field away in the middle of a word. The next edit does not wait for it for ever.
    await start("page");
    await page.evaluate("take(true)");
    await see(`!${field}`);
    save(words("five"));
    await see(`${field}?.dataset.version === 'five' && ${field}.value === 'abcかん'`);
    await leave();

    // Another shape waits for the word too, and then starts empty.
    await start("page");
    save(words("six", { shape: "2" }));
    await see("app.loaded === 'six'");
    await commit("間");
    await see(`${field}?.dataset.version === 'six' && ${field}.value === ''`);
    await leave();

    // The rest does not wait. What the input method still sends reaches no later opening.
    const blank = async (screen: "page" | "panel", step: string) => {
        await see(`app.${screen}() || ${field}`);
        await commit("間");
        assert.equal(await page.evaluate(`${field}.value`), "", step);
        await leave();
    };

    await start("page");
    await page.evaluate("app.leave()");
    await see(`!${field}`);
    await blank("page", "closed");
    await start("panel");
    await page.evaluate(`app.go(${next})`);
    await see(`location.pathname === '/s/${next}' && !${field}`);
    await page.evaluate(`app.go(${id})`);
    await see(`location.pathname === '/s/${id}'`);
    await blank("panel", "another session");
    await start("panel");
    await mark();
    await app.setAccess(owner(app), guest.user.id, { role: "viewer" });
    await see(`${field} && ${field} !== old`);
    await commit("間");
    assert.equal(
        await page.evaluate(`return ${field}.value + (document.activeElement === ${field})`),
        "false",
        "another role",
    );
    await leave();
    await start("page");
    await app.setExtensionEnabled(owner(app), "words.ts", false);
    await see(`!${field}`);
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
