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
import { stage } from "./app-routes/stage.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

// A compatible live revision puts Facts first and adds a shortcut from Facts to the previous preview.
function revise(dir: string) {
    const file = join(dir, "folio/index.js");
    const original = readFileSync(file, "utf8");
    const changed = original
        .replace(
            'button("preview", "Preview"), button("facts", "Facts")',
            'button("facts", "File size"), button("preview", "Read")',
        )
        .replace(
            "`${size} bytes. `,",
            `$&
            previous && h("a", { href: route.href({ doc, detail: { version: previous.version, tab: "preview" } }) }, "Read previous"),`,
        );

    assert.match(changed, /File size/);
    assert.match(changed, /Read previous/);
    writeFileSync(file, changed);
}

test("Folio: an independent shortcut, nested history, live revision, removal and session checks", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium");

        return;
    }

    const dir = join(root, "data/extensions");

    stage(dir);
    mkdirSync(join(dir, "hold"));
    copyFileSync(join(import.meta.dirname, "app-routes/hold.js"), join(dir, "hold/index.js"));
    copyFileSync(join(dir, "folio-jump/peer.js"), join(dir, "hold/peer.js"));
    writeFileSync(
        join(dir, "hold.ts"),
        `export default (_, web) => { web.client("hold", { access: "owner" }); };`,
    );

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role !== "user") {
            return fauxAssistantMessage("Done.");
        }

        const call = text.includes("shortcuts")
            ? fauxToolCall("apply_customization", {
                  kind: "extension",
                  file: "folio-jump.ts",
                  summary: "Jump to a document and switch tabs with one button",
              })
            : fauxToolCall("artifact", {
                  id: text.includes("markdown")
                      ? "folio-8"
                      : text.includes("unlisted")
                        ? "folio-9"
                        : "folio-7",
                  type: text.includes("markdown") ? "markdown" : "html",
                  title: text.includes("Twin")
                      ? "Twin timetable"
                      : text.includes("Bus")
                        ? "Bus timetable"
                        : "Not a Folio document",
                  content: `<h1>${text}</h1>`,
              });

        return fauxAssistantMessage([call], { stopReason: "toolUse" });
    });
    const { app, id, page, base, open, type, see, browsers, server } = await screenBrowser(
        t,
        model,
    );
    const user = owner(app);
    const session = `/s/${id}`;
    const twin = await newSession(app);
    const rootLink = `${session}#x/folio/read`;
    const document = `${rootLink}/d%3D7`;
    const version = `${document}%26v%3D2`;
    const preview = `${version}%26t%3Dpreview`;
    const facts = `${version}%26t%3Dfacts`;
    const body = `document.querySelector('.folio')`;
    const frame = `document.querySelector('iframe.folio-preview')`;
    const box = `document.querySelector('.composer textarea')`;
    const requests: string[] = [];

    server.on("request", (req, res) => {
        const path = req.url?.split("?")[0];

        if (path?.startsWith("/a/")) {
            res.on("finish", () => {
                if (res.statusCode === 200) {
                    requests.push(path);
                }
            });
        }
    });
    const address = "location.pathname + location.hash";
    const at = (href: string, condition: string) =>
        see(`${address} === '${href}' && history.state?.pocket?.layers === 0 && (${condition})`);
    const text = (words: string) => `${body}?.innerText.includes('${words}')`;
    const shows = (href: string, words: string) => at(href, text(words));
    const read = (href: string, n = 2, source: number = id) =>
        at(
            href,
            `${frame}?.sandbox.contains('allow-scripts') && !${frame}.sandbox.contains('allow-same-origin') && new URL(${frame}.src).pathname === '/a/${source}/folio-7/${n}'`,
        );

    const press = async (label: string) => {
        const control = `[...document.querySelectorAll('.ext-page button, .ext-page a')].find(el => el.textContent === '${label}')`;

        await see(control);
        await page.evaluate(`${control}.focus()`);
        await page.press("Enter");
    };

    const step = async (n: -1 | 1) => assert.equal(await page.go(n, { wait: false }), true);
    const bookmark = () => page.evaluate(address);

    await app.setExtensionEnabled(user, "artifacts.ts", true);
    await say(app, id, "Bus at 9");
    await say(app, id, "Bus at 9 and 11");
    await say(app, id, "markdown");
    await say(app, id, "unlisted");
    await say(app, twin, "Twin at noon");
    await app.commands.updateSession(twin, user, { title: "Twin" });
    await app.setExtensionEnabled(user, "folio.ts", true);
    await app.setExtensionEnabled(user, "hold.ts", true);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${session}`,
    );
    await see(box);
    await open("Folio documents");
    await shows(rootLink, "Bus timetable");
    assert.equal(await page.evaluate(`${body}.querySelectorAll('a').length`), "1");
    await press("Bus timetable");
    await shows(document, "Version 2");
    const oldDocument = await bookmark();

    await press("Version 2");
    await shows(version, "Saved");
    const oldVersion = await bookmark();

    await press("Preview");
    await read(preview);
    const oldPreview = await bookmark();

    await until(
        () => requests.includes(`/a/${id}/folio-7/2`),
        "real version loaded in the sandbox",
    );
    await page.reload();
    await read(preview);
    await press("Facts");
    await shows(facts, "Change since version 1");
    const oldFacts = await bookmark();

    await step(-1);
    await read(preview);
    await step(-1);
    await shows(version, "Saved");
    await step(-1);
    await shows(document, "Version 2");
    await step(1);
    await shows(version, "Saved");
    await step(1);
    await read(preview);
    await step(1);
    await shows(facts, "Change since version 1");
    await page.evaluate("window.folioTest = true");
    revise(dir);
    await shows(facts, "Read previous");
    await see(`window.folioTest && ${body}.querySelector('button').textContent === 'File size'`);
    await press("Read previous");
    await read(`${document}%26v%3D1%26t%3Dpreview`, 1);
    await step(-1);
    await shows(facts, "Read previous");
    t.diagnostic("Reader edit: same tab, new control, earlier HTML version, Back to Facts");

    for (const [href, words] of [
        [oldDocument, "Version 2"],
        [oldVersion, "Saved"],
        [oldFacts, "Read previous"],
    ] as const) {
        await page.navigate(`${base}${href}`, { wait: false });
        await shows(href, words);
    }

    await page.navigate(`${base}${oldPreview}`, { wait: false });
    await read(oldPreview);
    await page.reload();
    await read(oldPreview);
    // The preview mounts before the reloaded page's effect listens for Escape after paint.
    await page.evaluate("new Promise((done) => requestAnimationFrame(() => setTimeout(done)))");
    await page.press("Escape");
    await at(session, box);
    await type(".composer textarea", "Add Folio shortcuts");
    await see(`document.querySelector('.send-button.ready')`);
    await page.evaluate(`document.querySelector('.send-button.ready').click()`);
    await see(`document.querySelector('.approval')?.innerText.includes('Turn on folio-jump.ts?')`);
    await page.evaluate(`document.querySelector('.approval .primary').click()`);
    await until(() => !app.isBusy(id), "owner chose the separate Jump module");
    await see(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    await open("Folio shortcuts");
    await press("Read document 8");
    await see(
        `document.querySelector('.ext-page [role=status]')?.innerText.includes('unavailable')`,
    );
    await page.evaluate(
        `const input = document.querySelector('.ext-page input'); input.focus(); input.select()`,
    );
    await page.type(undefined, "2");
    await see(`document.querySelector('.ext-page input')?.value === '2'`);
    // Only a real activation dispatches the service or the switch. Enter works for both.
    await page.evaluate(`document.querySelector('.ext-page section button').click()`);
    await see(`!location.hash && document.querySelector('.ext-page input')?.value === '2'`);
    await press("Read document 7");
    await read(preview);
    await page.evaluate(`${body}.querySelector('button').click()`);
    await read(preview);
    await press("Check size");
    await shows(facts, "Read previous");
    await app.setExtensionEnabled(user, "folio-jump.ts", false);
    await shows(facts, "File size");
    await app.setExtensionEnabled(user, "folio-jump.ts", true);
    await shows(facts, "Read this version");
    await app.setExtensionEnabled(user, "folio.ts", false);
    await at(session, `${box} && !${body}`);
    await page.navigate(`${base}/`);
    await page.navigate(`${base}${oldFacts}`);
    await at(session, `${box} && !${body}`);
    await open("Folio shortcuts");
    await see(`document.querySelector('.ext-page')?.innerText.includes('Folio unavailable')`);
    await app.setExtensionEnabled(user, "folio.ts", true);
    await press("Read document 7");
    await read(`${document}%26v%3D1%26t%3Dpreview`, 1);
    await page.navigate(`${base}${oldFacts}`, { wait: false });
    await shows(oldFacts, "Read previous");
    t.diagnostic(
        "Approved peer opened v2, switched tabs, withdrew, returned; reader off and restored",
    );

    for (const piece of ["7.2", "d=7&t=facts", "d=7&v=2&v=1"]) {
        const href = `${rootLink}/${encodeURIComponent(piece)}`;

        await page.navigate(`${base}${href}`, { wait: false });
        await shows(href, "Documents");
        await see(`!${frame} && ${body}.querySelector('h2').textContent === 'Documents'`);
    }

    for (const piece of ["d=7&v=42&t=preview", "d=8&v=1&t=preview", "d=9&v=1&t=preview"]) {
        const href = `${rootLink}/${encodeURIComponent(piece)}`;

        await page.navigate(`${base}${href}`, { wait: false });
        await shows(href, "unavailable");
        assert.equal(await page.evaluate(`!!${frame}`), "false");
    }

    await page.press("Escape");
    await at(session, box);
    await open("Hold Folio choice and switch");
    await at(`/s/${twin}`, box);
    await open("Try held Folio choice");
    await at(`/s/${twin}`, `document.body.innerText.includes('Old choice refused') && !${body}`);
    await open("Folio shortcuts");
    await press("Read document 7");
    await read(`/s/${twin}#x/folio/read/d%3D7%26v%3D1%26t%3Dpreview`, 1, twin);
    await page.navigate(`${base}${oldPreview}`);
    await read(preview);
    await page.navigate(`${base}${session}?noext=1${oldPreview.slice(session.length)}`);
    await see(`!location.hash && ${box} && !${body}`);
    const { token } = app.config.addUser("One session", "guest", [String(id)]);
    const guest = await browsers.open(2);

    await guest.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=${session}`);
    await guest.navigate(`${base}${session}?noext=0${oldPreview.slice(session.length)}`);
    await until(
        async () =>
            (await guest.evaluate(
                `location.pathname === '${session}' && !location.hash && !!${box} && !${body}`,
            )) === "true",
        "invited guest sees the session only",
    );
    t.diagnostic(
        "Ambiguous, absent, non-HTML and unlisted targets refused. Same key in 2 sessions, safe mode and guest checked.",
    );
});
