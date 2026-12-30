/** A page with an address and unsaved words: other views of it, Back and Forward, a new version, and one that fails. */
import { cleanUp, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");
const field = '.ext-page [aria-label="Words"]';

/** The page through the typed helper, so that its `useDraft` is Pocket's own. */
const version = (
    name: string,
    broken = "",
) => `import { definePage, sections } from "./app-parts.js";
export default function setup(pocket) {
    ${broken}
    const links = definePage(pocket, {
        id: "list", title: "Inbox", draftVersion: "1", codec: sections("all", "unread"),
        component({ route, close, useDraft }) {
            const field = pocket.useRef(null);
            const [words, change] = useDraft("words", "", field);
            window.closers = [...(window.closers ?? []), close];
            return pocket.html\`<p id="shown">${name}:\${route.value}</p>
                <a id="unread" href=\${route.href("unread")}>Unread</a>
                <input ref=\${field} aria-label="Words" value=\${words} onInput=\${(e) => change(e.currentTarget.value)} />\`;
        },
    });
    definePage(pocket, { id: "plain", title: "Plain", codec: sections("all"),
        component: (props) => pocket.h("p", { id: "plain" }, String("useDraft" in props)) });
    window.openInbox = () => links.go("all");
    window.openPlain = () => pocket.openPage("plain");
}`;

/** The same page with no address. */
const transient = `export default function setup(pocket) {
    pocket.page({ id: "list", title: "Inbox", draftVersion: "1", component: () => "No address" });
}`;

after(cleanUp);

test("an addressed page keeps its draft across its views and new versions, and ends it on close", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const write = (source: string) => writeFileSync(join(folder, "inbox", "index.js"), source);

    mkdirSync(join(folder, "inbox"), { recursive: true });
    copyFileSync(
        new URL("../contrib/app-parts/app-parts.js", import.meta.url),
        join(folder, "inbox", "app-parts.js"),
    );
    write(version("one"));
    writeFileSync(
        join(folder, "inbox.ts"),
        `export default (_, web) => { web.client("inbox", { access: "owner" }); };`,
    );

    const { app, id, page, base, see, type } = await screenBrowser(
        t,
        scriptedModel(() => fauxAssistantMessage("Ready.")),
    );
    const shown = (text: string) =>
        see(`document.querySelector('#shown')?.innerText === '${text}'`);
    const at = (hash: string) => see(`location.pathname + location.hash === '/s/${id}${hash}'`);
    const words = (text: string) => see(`document.querySelector('${field}')?.value === '${text}'`);

    await app.setExtensionEnabled(owner(app), "inbox.ts", true);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see("window.openInbox");
    await see(`document.querySelector('.composer textarea')`);
    // The session must be the server's own view before a page may open on it.
    await until(async () => {
        await page.evaluate("openInbox()");

        return (await page.evaluate("Boolean(document.querySelector('#shown'))")) === "true";
    }, "the page");
    await at("#x/inbox/list");
    await type(field, "half-typed");

    // A link to another view, Back and Forward.
    await page.evaluate("document.querySelector('#unread').click()");
    await shown("one:unread");
    await at("#x/inbox/list/unread");
    await words("half-typed");
    await page.evaluate("history.back()");
    await shown("one:all");
    await words("half-typed");
    await page.evaluate("history.forward()");
    await shown("one:unread");

    // A `close` kept from the first view closes nothing now.
    await page.evaluate("closers[0]()");
    await shown("one:unread");
    await page.evaluate(
        `window.frame = document.querySelector('.ext-page'); document.querySelector('${field}').focus()`,
    );

    // A new version takes the place of the open one, at the same address.
    write(version("two"));
    await shown("two:unread");
    await words("half-typed");
    await at("#x/inbox/list/unread");
    assert.equal(
        await page.evaluate(
            `return frame === document.querySelector('.ext-page') && document.activeElement === document.querySelector('${field}')`,
        ),
        "true",
    );

    // One that fails says so in the open page. The next one has the words again.
    write(version("three", `throw new Error("not yet");`));
    await see(`document.querySelector('.ext-page .error-box')?.innerText.includes('not yet')`);
    await at("#x/inbox/list/unread");
    write(version("four"));
    await shown("four:unread");
    await words("half-typed");

    // Back to the session closes the page and ends the draft. A version whose page gave up its address closes it too.
    await page.evaluate("history.back()");
    await shown("four:all");
    await page.evaluate("history.back()");
    await at("");
    await see(
        "!document.querySelector('.ext-page') && document.querySelector('.composer textarea')",
    );
    await page.evaluate("history.forward()");
    await shown("four:all");
    await words("");
    write(transient);
    await see("!document.querySelector('.ext-page')");
    await at("");
    write(version("five"));
    await see("openPlain() || document.querySelector('#plain')");
    assert.equal(await page.evaluate("document.querySelector('#plain').innerText"), "false");
});
