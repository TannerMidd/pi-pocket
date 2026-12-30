/** The panel is a public drop-in, with no private imports or host state. Exercise opening boundaries as a guest. */
import { cleanUp, newSession, owner, root, scriptedModel } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const folder = join(root, "data", "extensions");
const field = ".ext-panel-body input";
const client = `export default function setup(pocket) {
    const { h, useRef } = pocket;
    function Panel({useDraft, close}) {
        const ref = useRef(null);
        const [text, set] = useDraft("note", "", ref);
        return h("div", {}, [
            h("input", {ref, placeholder:"Name", value:text, onInput:event => set(event.target.value)}),
            h("button", {onClick:close}, "Done")
        ]);
    }
    pocket.panel({id:"example", title:"Notes", draftVersion:"1", component:Panel});
    window.notes = () => pocket.openPanel("example");
    window.go = id => pocket.openConversation(id);
}`;

const ownClient = `export default function setup(pocket) {
    const { h, useRef } = pocket;
    function Panel({ useDraft, close, beside, leaving }) {
        pocket.useBack(!beside && !leaving, close);
        const field = useRef(null);
        const list = useRef(null);
        const [value, change] = useDraft("note", "", field);
        useDraft("list", null, list);
        useDraft("outside", null, { current: window.decoy });
        return h("section", {
            "data-dock":"", class:"own-notes" + (leaving ? " leaving" : ""),
            tabIndex:-1, inert:leaving, role:beside ? null : "dialog",
            "aria-modal":beside ? null : "true", "aria-label":"Notes"
        }, [
            h("input", {ref:field, placeholder:"Edit", value, onInput:e => change(e.target.value)}),
            h("button", {onClick:close}, "Done"),
            h("div", {ref:list, style:"height:70px;overflow:auto"}, h("div", {style:"height:500px"}, "Details"))
        ]);
    }
    pocket.panel({id:"example", title:"Notes", frame:"own", draftVersion:"1", component:Panel});
    window.notes = () => pocket.openPanel("example");
    window.go = id => pocket.openConversation(id);
}`;

after(cleanUp);

test("standard and owned panels keep drafts only for this opening, session, role and access", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "notes-test.ts"),
        `export default (_, web) => { web.client("notes-test.js", {access:"view"}); }`,
    );
    const save = (source: string) => writeFileSync(join(folder, "notes-test.js"), source);

    save(client);
    const { app, page, base, id, see, type } = await screenBrowser(t, scriptedModel());
    const next = await newSession(app);
    const guest = app.config.addUser("Guest", "guest");

    const show = async () => {
        await see("typeof window.notes === 'function'");
        await page.evaluate("notes()");
        await see(`document.querySelector('${field}')?.value === ''`);
    };

    await app.setExtensionEnabled(owner(app), "notes-test.ts", true);
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1440, height: 900 });
    await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}&next=/s/${id}`);
    await show();
    await type(field, "First");
    await page.press("ArrowLeft");
    save(client.replace('"Name"', '"Label"'));
    await see(`document.activeElement.placeholder === 'Label'`);
    assert.equal(
        await page.evaluate(
            "document.activeElement.value === 'First' && document.activeElement.selectionStart === 4",
        ),
        "true",
    );
    await page.evaluate(
        `window.done = document.querySelector('.ext-panel-body button'); go(${next})`,
    );
    await see(`location.pathname === '/s/${next}' && !done.isConnected`);
    await show();
    await type(field, "Second");
    await page.evaluate("done.click()");
    await see(`document.querySelector('${field}')?.value === 'Second'`);
    await app.setAccess(owner(app), guest.user.id, { role: "viewer" });
    await see(`document.querySelector('${field}')?.value === ''`);
    await type(field, "Viewer");
    await page.evaluate("window.prior = notes");
    await app.setAccess(owner(app), guest.user.id, { sessions: [String(next)] });
    await see(`!document.querySelector('${field}')`);
    await app.setAccess(owner(app), guest.user.id, { sessions: null });
    await see("prior !== notes");
    await show();
    await type(field, "Closing");
    await page.evaluate("document.querySelector('.ext-panel-body button').click()");
    await see(`!document.querySelector('${field}')`);
    await show();
    // Switch to the public owned frame, then replace it while its editor has a backward selection.
    // The decoy is the test's separate dock, not part of the module drawing. Never measure it.
    await page.evaluate(`
        window.decoy = document.createElement('input');
        decoy.setAttribute('data-dock', '');
        document.body.prepend(decoy);
        window.reads = 0;
        Object.defineProperty(decoy, 'scrollTop', { get() { reads++; return 0; } });
    `);
    await type(field, "My review");
    save(ownClient);
    const owned = ".own-notes input";

    await see(
        `document.activeElement.matches('${owned}') && document.activeElement.value === 'My review'`,
    );
    await page.press("Shift+ArrowLeft");
    await page.press("Shift+ArrowLeft");
    await page.evaluate(`
        window.firstDock = document.querySelector('.own-notes');
        firstDock.querySelector('div').scrollTop = 87;
    `);
    await see("firstDock.querySelector('div').scrollTop === 87");
    save(ownClient.replace('"Edit"', '"Change"'));
    await see(`!firstDock.isConnected && document.activeElement.placeholder === 'Change'`);
    assert.deepEqual(
        JSON.parse(
            await page.evaluate(`
            const input = document.activeElement;
            return JSON.stringify([input.value, input.selectionStart, input.selectionEnd,
                input.selectionDirection, input.parentElement.querySelector('div').scrollTop,
                input.closest('.ext-panel') === null, reads]);
        `),
        ),
        ["My review", 7, 9, "backward", 87, true, 0],
    );
    await page.evaluate(`window.oldClose = document.querySelector('.own-notes button'); go(${id})`);
    await see(`location.pathname === '/s/${id}' && !oldClose.isConnected`);
    await page.evaluate("notes()");
    await see(`document.querySelector('${owned}')?.value === ''`);
    await type(owned, "Different session");
    await page.evaluate("oldClose.click()");
    await see(`document.querySelector('${owned}')?.value === 'Different session'`);
    await app.setAccess(owner(app), guest.user.id, { role: "guest" });
    await see(`document.querySelector('${owned}')?.value === ''`);
    await type(owned, "Guest only");
    await page.evaluate("window.beforeRestriction = notes");
    await app.setAccess(owner(app), guest.user.id, { sessions: [String(id)] });
    await see(`!document.querySelector('${owned}')`);
    await app.setAccess(owner(app), guest.user.id, { sessions: null });
    await see("beforeRestriction !== notes");
    await page.evaluate("notes()");
    await see(`document.querySelector('${owned}')?.value === ''`);
    await page.evaluate("document.querySelector('.own-notes button').click()");
    await see(`!document.querySelector('${owned}')`);
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
