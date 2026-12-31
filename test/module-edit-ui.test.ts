/** A live client change can replace a focused editor. Exercise a sheet and a late-loading page. */
import {
    cleanUp,
    context,
    lastText,
    newSession,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { syntheticBoard } from "./agent-board-fixture.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { BoardDoc } from "../src/server/extensions/agent-board-starter.ts";

const undo = ".notice:not([hidden]):not(.leaving):has(.notice-action)";

type Screen = Awaited<ReturnType<typeof screenBrowser>>;

after(cleanUp);

test(
    "live edits preserve unsaved work",
    { skip: !findBrowser() && "no Chromium-based browser" },
    async (t) => {
        let gate = Promise.resolve();

        const defer = (step: TestContext) => {
            const pending = Promise.withResolvers<void>();

            gate = pending.promise;
            step.after(() => pending.resolve());

            return pending.resolve;
        };

        const model = scriptedModel(async (request) => {
            const { role, text } = lastText(request);

            if (role !== "user") {
                return fauxAssistantMessage("Ready.");
            }

            if (text.endsWith("Change the editor") || text.endsWith("While I reply")) {
                await gate;
            }

            const apply = fauxToolCall("apply_customization", {
                kind: "extension",
                file: text.endsWith("Change the editor")
                    ? "session-tags.ts"
                    : "agent-board-starter.ts",
                summary: "Change the editor.",
                ...(text.endsWith("Undo the edit") ? { action: "undo" } : {}),
            });

            return fauxAssistantMessage([apply], { stopReason: "toolUse" });
        });
        const screen = await screenBrowser(t, model);

        await t.test("board: drafts, Undo and delayed acknowledgments", (step) =>
            board(screen, defer(step)),
        );
        await t.test("tags: composition, Undo, rollback and safe mode", (step) =>
            tags(screen, step, () => defer(step)),
        );
    },
);

async function board(
    { app, page, id, base, see, type, open, server }: Screen,
    release: () => void,
) {
    const name = "agent-board-starter";
    const file = `${name}.ts`;
    const folder = join(root, "data", "extensions", ".edits", name, "draft", name);
    const original = readFileSync(
        new URL(`../src/server/extensions/${name}/compose.js`, import.meta.url),
        "utf8",
    );
    const reply = ".ab-thread textarea";
    const submit = ".ab-thread .ab-compose .primary";
    const words = Array.from({ length: 24 }, (_, i) => `A thought ${i}`).join("\n");
    const next = await newSession(app);
    const made = syntheticBoard({ threads: 20, long: 36, sessions: [Number(next)] });
    const topic = made.threads[2]!.id;
    const row = `.ab-row[data-id="${topic}"]`;
    const posts: string[] = [];

    await app.setExtensionEnabled(owner(app), file, true);
    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(BoardDoc), made);
    }, context);
    server.on("request", ({ method, url }) => {
        if (
            method === "POST" &&
            (url === `/api/x/${name}/threads` || url === `/api/c/${id}/submit`)
        ) {
            posts.push(url);
        }
    });

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        // Do not tap while back.js still guards the transition from the launcher.
        await new Promise((resolve) => setTimeout(resolve, 320));
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const stage = (label: string, prefix = "") => {
        const source = original.replace(
            '"Reply" : "Write to the board"',
            `"${label}" : "Write to the board"`,
        );

        assert.notEqual(source, original);
        writeFileSync(join(folder, "compose.js"), prefix + source);
    };

    const show = async () => {
        await open("Agent Board");
        await click(row);
        await see(`document.querySelector('${reply}')`);
    };

    mkdirSync(folder, { recursive: true });
    stage("Your reply");
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await type(".composer textarea", "Change the board");
    await click(".send-button.ready");
    await click(".approval .primary");
    await until(() => !app.isBusy(id), "the first edit");
    const revision = app.moduleEdits.info(file)?.revision;

    stage("New reply");
    await type(".composer textarea", "While I reply");
    await click(".send-button.ready");
    await until(() => app.isBusy(id), "the second edit");
    posts.length = 0;
    await show();
    await type(reply, words);
    await page.press("Shift+ArrowLeft");
    await page.press("Shift+ArrowLeft");
    await page.evaluate(`
        window.frame = document.querySelector('.ext-page-body');
        window.oldForm = frame.querySelector('${submit}').form;
        frame.querySelector('.ab-thread .ab-scroll').scrollTop = 90;
        frame.querySelector('${reply}').scrollTop = 38;
        window.snapshot = () => {
            const field = frame.querySelector('${reply}');
            return JSON.stringify({
                session: location.pathname === '/s/${id}', samePage: frame === document.querySelector('.ext-page-body'),
                topic: frame.querySelector('.ab-row[aria-current]')?.dataset.id,
                scroll: frame.querySelector('.ab-thread .ab-scroll')?.scrollTop,
                focus: document.activeElement === field, draft: field?.value === ${JSON.stringify(words)},
                range: [field?.selectionStart,field?.selectionEnd,field?.selectionDirection], top: field?.scrollTop,
            });
        };
    `);
    const snapshot = async () => JSON.parse(await page.evaluate("snapshot()"));
    const before = await snapshot();

    assert.deepEqual(before, {
        session: true,
        samePage: true,
        topic,
        scroll: 90,
        focus: true,
        draft: true,
        range: [words.length - 2, words.length, "backward"],
        top: 38,
    });
    release();
    await until(() => !app.isBusy(id), "the second edit applied");
    await see(
        `document.querySelector('${undo}') && !oldForm.isConnected && frame.querySelector('.ab-list')`,
    );
    assert.deepEqual(await snapshot(), before, "the live edit");
    await see(`frame.querySelector('${reply}')?.placeholder === 'New reply'`);
    await page.evaluate(`oldForm.dispatchEvent(new Event('submit', {cancelable:true}))`);
    await click(undo);
    await see(`frame.querySelector('${reply}')?.placeholder === 'Your reply'`);
    assert.equal(app.moduleEdits.info(file)?.revision, revision);
    assert.deepEqual(await snapshot(), before, "Undo");
    assert.deepEqual(posts, []);

    // An input in a page can arrive well after setup. The person can move on before the data arrives.
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    await see(`document.querySelector('.agent-board[data-wide]')`);
    await click(reply);
    // Only its first import waits: Undo below gives it a new address, so the browser runs it again.
    stage(
        "More time",
        `await (window.imported ??= new Promise(done => window.finishImport = done));\n`,
    );
    const editing = say(app, id, "Change the board");

    await see(`window.finishImport && !document.querySelector('${reply}')`);
    await page.evaluate(
        `window.other = document.querySelector('.ext-page header button'); other.focus(); finishImport()`,
    );
    await editing;
    await see(`frame.querySelector('${reply}')?.placeholder === 'More time'`);
    assert.equal(await page.evaluate("document.activeElement === other"), "true");
    assert.equal((await snapshot()).draft, true);

    // Delay a real, committed write's acknowledgement. A replacement cannot replay the reply,
    // and a late response cannot remove the next draft. The server, not a mocked route, counts posts.
    await page.evaluate(`
        const request = window.fetch;
        window.fetch = async (url, init) => {
            const response = await request(url, init);
            if (init?.method === 'POST' && String(url).endsWith('/${name}/threads')) {
                await new Promise(done => window.ack = done);
                window.acknowledged = true;
            }
            return response;
        };
    `);
    await click(submit);
    await see(`window.ack && frame.querySelector('${submit}')?.disabled`);
    stage("One more reply");
    await say(app, id, "Change the board");
    await see(`frame.querySelector('${reply}')?.placeholder === 'One more reply'`);
    await see(
        `frame.querySelector('${reply}').value === '' && !frame.querySelector('${submit}:enabled')`,
    );
    await see(
        `frame.querySelector('.ab-thread .ab-post:last-child .ab-body')?.textContent === ${JSON.stringify(words)}`,
    );
    await type(reply, "Only this session");
    await page.evaluate(`ack()`);
    await see(
        `window.acknowledged && frame.querySelector('${reply}').value === 'Only this session'`,
    );
    await say(app, id, "Undo the edit");
    await see(`frame.querySelector('${reply}')?.placeholder === 'More time'`);
    assert.equal(await page.evaluate(`frame.querySelector('${reply}').value`), "Only this session");
    assert.deepEqual(posts, [`/api/x/${name}/threads`]);
    posts.length = 0;

    // An author opens the session behind that name. A later opening must not recover this session's draft.
    await click(".ab-thread .ab-post button.ab-author");
    await see(`location.pathname === '/s/${next}' && !frame.isConnected`);
    await show();
    await see(`document.querySelector('${reply}').value === ''`);
    assert.deepEqual(posts, []);

    // The submitted text, and the later words we did not send, must never become a browser cache.
    assert.doesNotMatch(
        await page.evaluate("JSON.stringify([{...localStorage}, {...sessionStorage}])"),
        /Only this session|A thought 23/,
    );
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
}

async function tags(
    { app, page, base, see, type, open, server, requests }: Screen,
    t: TestContext,
    defer: () => () => void,
) {
    const id = await newSession(app);
    const file = "session-tags.ts";
    const folder = join(
        root,
        "data",
        "extensions",
        ".edits",
        "session-tags",
        "draft",
        "session-tags",
    );
    const installed = readFileSync(
        new URL("../src/server/extensions/session-tags/index.js", import.meta.url),
        "utf8",
    );
    const box = ".composer textarea";
    const field = ".tags-add input";
    const save = ".tags-buttons .primary";
    const draft = Array.from({ length: 24 }, (_, i) => `Unsent line ${i}`).join("\n");

    // The first edit adds a tall list of examples. The next changes the very field that has focus.
    const examples = Array.from({ length: 50 }, (_, i) => `<li>project-${i}</li>`).join("");
    const first = installed.replace("</form>", `</form><ol>${examples}</ol>`);
    const second = first.replace('placeholder="Add a tag"', 'placeholder="Name a project"');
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
    await see(`document.querySelector('.approval')?.innerText.includes('session-tags/index.js')`);
    await click(".approval .primary");
    await ready();
    const revision = app.moduleEdits.info(file)?.revision;

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    const release = defer();

    posts.length = 0;
    await ask(second);
    assert.deepEqual(posts, [`/api/c/${id}/submit`]);
    await type(box, draft);
    await page.press("Shift+ArrowLeft");
    await page.press("Shift+ArrowLeft");
    await page.evaluate(`window.box = document.querySelector('${box}'); box.scrollTop = 45`);
    await open("Edit this session's tags");
    await click(field);
    await page.type(undefined, `project-tag`, { submit: true });
    await see(`document.querySelector('[aria-label="Do not add project-tag"]')`);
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
                    staged: Boolean(frame.querySelector('[aria-label="Do not add project-tag"]')),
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

    await page.evaluate(
        `previousField.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}))`,
    );
    release();
    await ready();
    await see(`document.querySelector('${undo}')`);

    assert.equal(await page.evaluate("document.activeElement === previousField"), "true");
    // Exercise committed input in the old field, not only a signal with no edit.
    await page.type(undefined, "AF", { append: true });
    await page.press("Shift+ArrowLeft");
    await page.press("Shift+ArrowLeft");
    await page.evaluate(
        `expectedDraft = 'mid-drAFt'; previousField.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}))`,
    );
    await see(`frame.querySelector('${field}')?.placeholder === 'Name a project'`);
    assert.deepEqual(await snapshot(), before, "edit");
    await page.evaluate("previousSave.click()");
    await click(undo);
    await see(`frame.querySelector('${field}')?.placeholder === 'Add a tag'`);
    assert.equal(app.moduleEdits.info(file)?.revision, revision);
    assert.deepEqual(await snapshot(), before, "Undo");
    assert.deepEqual(posts, []);
    await click(save);
    await see("!document.querySelector('.sheet-host')");
    assert.deepEqual(posts, ["/api/x/session-tags/tags"]);
    await open("Edit this session's tags");
    await see(`document.querySelector('.tags-chips')?.innerText.includes('project-tag')`);
    await see(
        `document.querySelector('${field}').value === '' && document.querySelector('${save}').disabled`,
    );
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");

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
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");

    // Recover from the core inspector without running any installed or edited client.
    assert.ok(requests.length > 0);
    requests.length = 0;
    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(`document.querySelector('${box}')`);
    await open("Extensions");
    await click('[data-file="session-tags.ts"]');
    await see("document.querySelector('.ext-inspector')?.innerText.includes('Use original')");
    assert.deepEqual(requests, []);
    await page.evaluate(
        `[...document.querySelectorAll('.ext-inspector button')].find(b => b.innerText === 'Use original').focus()`,
    );
    await see("document.activeElement.innerText === 'Use original'");
    await page.press("Enter");
    await until(
        () => app.moduleEdits.info(file) === undefined,
        "the host restores the original revision",
    ).catch(async (error) => {
        t.diagnostic(JSON.stringify(app.moduleEdits.info(file)));
        t.diagnostic(await page.evaluate("document.body.innerText.slice(-1400)"));
        t.diagnostic(JSON.stringify(page.logs().slice(-5)));

        throw error;
    });
    await see("!document.querySelector('.ext-inspector')?.innerText.includes('Use original')");
    await page.navigate(`${base}/s/${id}?noext=0`);
    await see(`document.querySelector('${box}')`);
    await open("Edit this session's tags");
    await see("document.querySelector('.tags-sheet')?.innerText.includes('project-tag')");
    await see(`document.querySelector('${field}')?.placeholder === 'Add a tag'`);
    assert.equal(await page.evaluate(`document.querySelector('.tags-sheet ol') === null`), "true");
}
