/** An owner changes the very editor a person is typing in. Do not make a draft or a selection a saved tag. */
import { cleanUp, lastText, newSession, root, say, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const file = "session-tags.ts";
const folder = join(root, "data", "extensions", ".edits", "session-tags", "draft", "session-tags");
const installed = readFileSync(
    new URL("../src/server/extensions/session-tags/index.js", import.meta.url),
    "utf8",
);
const box = ".composer textarea";
const field = ".tags-add input";
const save = ".tags-buttons .primary";
const undo = ".notice:not([hidden]):not(.leaving):has(.notice-action)";
const draft = Array.from({ length: 24 }, (_, i) => `Unsent line ${i}`).join("\n");

// The first edit adds a tall list of examples. The next changes the very field that has focus.
const examples = Array.from({ length: 50 }, (_, i) => `<li>project-${i}</li>`).join("");
const first = installed.replace("</form>", `</form><ol>${examples}</ol>`);
const second = first.replace('placeholder="Add a tag"', 'placeholder="Name a project"');

after(cleanUp);

test("an open editor through a live change and Undo, phone and wide", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    let gate = Promise.resolve();
    let release: (() => void) | undefined;

    t.after(() => release?.());
    const model = scriptedModel(async (request) => {
        if (lastText(request).role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        await gate;
        const apply = fauxToolCall("apply_customization", {
            kind: "extension",
            file,
            summary: "Change the tag editor.",
        });

        return fauxAssistantMessage([apply], { stopReason: "toolUse" });
    });
    const { app, id, page, base, see, type, open, server } = await screenBrowser(t, model);
    const posts: string[] = [];

    server.on("request", ({ method, url }) => {
        if (
            method === "POST" &&
            (url === "/api/x/session-tags/tags" || url === `/api/c/${id}/submit`)
        ) {
            posts.push(url);
        }
    });

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(
            `await Promise.allSettled(document.getAnimations().filter((a) => a.effect.getComputedTiming().endTime < 500).map((a) => a.finished))`,
        );
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const ask = async (source: string) => {
        writeFileSync(join(folder, "index.js"), source);
        await type(box, "Change the editor");
        await click(".send-button.ready");
    };

    const ready = () => until(() => !app.isBusy(id), "the edit tool result");

    assert.notEqual(first, installed);
    assert.notEqual(second, first);
    mkdirSync(folder, { recursive: true });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await ask(first);
    await click(".approval .primary");
    await ready();
    const revision = app.moduleEdits.info(file)?.revision;

    for (const viewport of [VIEWPORTS.mobile, { ...VIEWPORTS.desktop, width: 1280, height: 800 }]) {
        await page.setViewport(viewport);
        const pending = Promise.withResolvers<void>();

        gate = pending.promise;
        release = pending.resolve;
        posts.length = 0;
        await ask(second + `\n// ${viewport.width}`);
        assert.deepEqual(posts, [`/api/c/${id}/submit`]);
        await type(box, draft);
        await page.press("Shift+ArrowLeft");
        await page.press("Shift+ArrowLeft");
        await page.evaluate(`window.box = document.querySelector('${box}'); box.scrollTop = 45`);
        await open("Edit this session's tags");
        await click(field);
        await page.type(undefined, `project-${viewport.width}`, { submit: true });
        await see(`document.querySelector('[aria-label="Do not add project-${viewport.width}"]')`);
        await page.type(undefined, "mid-draft");
        await page.press("ArrowLeft");
        await page.press("Shift+ArrowLeft");
        await page.press("Shift+ArrowLeft");
        await page.evaluate(`
            window.frame = document.querySelector('.sheet-body');
            window.previousField = frame.querySelector('${field}');
            window.previousSave = frame.querySelector('${save}');
            frame.scrollTop = 24;
            window.expectedDraft = 'mid-draft';
            window.position = input => [input.selectionStart,input.selectionEnd,input.selectionDirection];
            window.snapshot = () => {
                const input = frame.querySelector('${field}');
                return JSON.stringify({
                    session: location.pathname === '/s/${id}', sheet: frame === document.querySelector('.sheet-body'),
                    composer: box === document.querySelector('${box}') && box.value === ${JSON.stringify(draft)},
                    draft: position(box), top: box.scrollTop, scroll: frame.scrollTop,
                    focus: input === document.activeElement, field: input.value === expectedDraft, range: position(input),
                    staged: Boolean(frame.querySelector('[aria-label="Do not add project-${viewport.width}"]')),
                });
            };
        `);
        const snapshot = async () => JSON.parse(await page.evaluate("snapshot()"));
        const before = await snapshot();

        assert.deepEqual(before, {
            session: true,
            sheet: true,
            composer: true,
            draft: [draft.length - 2, draft.length, "backward"],
            top: 45,
            scroll: 24,
            focus: true,
            field: true,
            range: [6, 8, "backward"],
            staged: true,
        });
        posts.length = 0;

        if (!viewport.mobile) {
            await page.evaluate(
                `previousField.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}))`,
            );
        }

        pending.resolve();
        await ready();
        await see(`document.querySelector('${undo}')`);

        if (!viewport.mobile) {
            assert.equal(await page.evaluate("document.activeElement === previousField"), "true");
            // Exercise committed input in the old field, not only a signal with no edit.
            await page.type(undefined, "AF", { append: true });
            await page.press("Shift+ArrowLeft");
            await page.press("Shift+ArrowLeft");
            await page.evaluate(
                `expectedDraft = 'mid-drAFt'; previousField.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}))`,
            );
        }

        await see(`frame.querySelector('${field}')?.placeholder === 'Name a project'`);
        assert.deepEqual(await snapshot(), before, `edit at ${viewport.width}`);
        await page.evaluate("previousSave.click()");
        await click(undo);
        await see(`frame.querySelector('${field}')?.placeholder === 'Add a tag'`);
        assert.equal(app.moduleEdits.info(file)?.revision, revision);
        assert.deepEqual(await snapshot(), before, `Undo at ${viewport.width}`);
        assert.deepEqual(posts, []);
        await click(save);
        await see("!document.querySelector('.sheet-host')");
        assert.deepEqual(posts, ["/api/x/session-tags/tags"]);
        await open("Edit this session's tags");
        await see(
            `document.querySelector('.tags-chips')?.innerText.includes('project-${viewport.width}')`,
        );
        await see(
            `document.querySelector('${field}').value === '' && document.querySelector('${save}').disabled`,
        );
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    }

    // A slow import leaves the header active. Moving focus there cancels a restore, not the edit.
    await open("Edit this session's tags");
    await click(field);
    await page.type(undefined, "keep-through-rollback");
    writeFileSync(
        join(folder, "index.js"),
        `if (!window.finishImport) await new Promise(done => window.finishImport = done);\n${second}`,
    );
    const applying = say(app, id, "Change the editor");

    await see(`window.finishImport && !document.querySelector('${field}')`);
    await page.evaluate(
        `window.other = document.querySelector('.sheet-head [aria-label="Close"]'); other.focus(); finishImport()`,
    );
    await applying;
    await see(`document.querySelector('${field}')?.placeholder === 'Name a project'`);
    assert.equal(await page.evaluate("document.activeElement === other"), "true");
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );

    // A setup error restores the last paired version. This must neither run Save nor lose a caret.
    await click(field);
    await page.press("Home");
    await page.press("ArrowRight");
    await page.evaluate("window.working = document.activeElement");
    posts.length = 0;
    writeFileSync(
        join(folder, "index.js"),
        `export default () => { throw new Error('test: setup failed'); }`,
    );
    await say(app, id, "Change the editor");
    await until(() => app.moduleEdits.info(file)?.state === "failed", "rollback");
    await see(
        `!working.isConnected && document.activeElement.matches('${field}') && document.activeElement.placeholder === 'Name a project'`,
    );
    assert.equal(
        await page.evaluate(
            `document.activeElement.value === 'keep-through-rollback' && document.activeElement.selectionStart === 1 && document.activeElement.selectionEnd === 1`,
        ),
        "true",
    );
    assert.deepEqual(posts, []);
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");
    await open("Edit this session's tags");
    await see(`document.querySelector('${field}')?.value === ''`);

    // Change sessions during a replacement. Use only public navigation in the test module.
    const next = await newSession(app);
    const switcher = first.replace(
        "function setup(pocket) {",
        `async function setup(pocket) {
        window.moveOn = () => pocket.openConversation(${next});
        await new Promise(done => window.finishSetup = done);`,
    );

    await type(field, "this-session-only");
    writeFileSync(join(folder, "index.js"), switcher);
    const changing = say(app, id, "Change the editor");

    await see(`window.moveOn && !document.querySelector('${field}')`);
    await page.evaluate("moveOn(); finishSetup()");
    await changing;
    await see(`location.pathname === '/s/${next}' && !document.querySelector('.sheet-host')`);
    await open("Edit this session's tags");
    await see(
        `document.querySelector('${field}')?.value === '' && !document.querySelector('.tags-chip')`,
    );
    assert.deepEqual(posts, []);
});
