/** Replace the producer itself, with its asynchronously loaded page and unsent reply still open. */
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
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { BoardDoc } from "../src/server/extensions/agent-board-starter.ts";

const name = "agent-board-starter";
const file = `${name}.ts`;
const folder = join(root, "data", "extensions", ".edits", name, "draft", name);
const original = readFileSync(
    new URL(`../src/server/extensions/${name}/compose.js`, import.meta.url),
    "utf8",
);
const reply = ".ab-thread textarea";
const submit = ".ab-thread .ab-compose .primary";
const undo = ".notice:not([hidden]):not(.leaving):has(.notice-action)";
const words = Array.from({ length: 24 }, (_, i) => `A thought ${i}`).join("\n");

after(cleanUp);

test("the same board thread and unsubmitted reply survive a live page edit and Undo", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const hold = Promise.withResolvers<void>();

    t.after(() => hold.resolve());
    const model = scriptedModel(async (request) => {
        const { role, text } = lastText(request);

        if (role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        if (text.endsWith("While I reply")) {
            await hold.promise;
        }

        return fauxAssistantMessage(
            [
                fauxToolCall("apply_customization", {
                    kind: "extension",
                    file,
                    summary: "Change the reply editor.",
                    ...(text.endsWith("Undo the edit") ? { action: "undo" } : {}),
                }),
            ],
            { stopReason: "toolUse" },
        );
    });
    const { app, id, page, base, see, type, open, server } = await screenBrowser(t, model);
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
    await type(".composer textarea", "Change the editor");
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
    hold.resolve();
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
    const editing = say(app, id, "Change the editor");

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
    await say(app, id, "Change the editor");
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
});
