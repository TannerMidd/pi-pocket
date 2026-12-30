/** The installed Session tags client, changed in place. Real approval, route, storage, paired reload and recovery. */
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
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
const anchor =
    'return html`<div class="tags-sheet">\n            ${\n                ids.length > 1';
const box = ".composer textarea";
const quick = ".tags-sheet .quick-tag";

// No new extension, server route or helper API. The only added action uses this extension's own authorization.
function source(tag: string) {
    const change = installed.replace(
        anchor,
        `const quick = async () => {
            saved(await pocket.api("tags", { ids, add: [${JSON.stringify(tag)}], remove: [] }));
            close();
        };
        return html\`<div class="tags-sheet">
            <button class="button quick-tag" onClick=\${quick}>Quick tag: ${tag}</button>
            \${
                ids.length > 1`,
    );

    assert.notEqual(change, installed);

    return change;
}

after(cleanUp);

test("edit Session tags with its own live route, then Undo, recover a broken update and revert from safe mode", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const model = scriptedModel((request) => {
        if (lastText(request).role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        const apply = fauxToolCall("apply_customization", {
            kind: "extension",
            file,
            summary: "Add a quick tag to the installed editor.",
        });

        return fauxAssistantMessage([apply], { stopReason: "toolUse" });
    });
    const { app, id, page, base, requests, see, type, open } = await screenBrowser(t, model);

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(
            `await Promise.allSettled(document.getAnimations().filter((a) => a.effect.getComputedTiming().endTime < 500).map((a) => a.finished))`,
        );
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const openTags = async () => {
        await open("Edit this session's tags");
        await see("document.querySelector('.tags-sheet .tags-add')");
    };

    const write = (script: string) => {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "index.js"), script);
    };

    let previous: string | undefined;

    const start = async (script: string) => {
        previous = app.moduleEdits.info(file)?.revision;
        write(script);
        await type(box, "Change Session tags");
        await click(".send-button.ready");
    };

    const ready = async () => {
        await until(
            () => {
                const state = app.moduleEdits.info(file);

                return (
                    state?.state === "running" &&
                    state.revision !== previous &&
                    !state.trial &&
                    !app.isBusy(id)
                );
            },
            "the paired setup report and tool result",
            15_000,
        ).catch((error) => {
            t.diagnostic(JSON.stringify(app.moduleEdits.info(file)));

            throw error;
        });
        await see(
            "document.querySelector('.notice:not([hidden]):not(.leaving) .notice-action')?.innerText === 'Undo'",
        );
    };

    const saved = async () => {
        const response = await fetch(`${base}/api/x/session-tags/tags`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
        });

        assert.equal(response.status, 200);

        return ((await response.json()) as { tags: Record<string, string[]> }).tags[id];
    };

    const first = source("urgent");

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await page.evaluate(`window.unchanged = document.querySelector('${box}')`);
    write(first);
    await openTags();
    assert.equal(
        await page.evaluate(`document.querySelector('${quick}') === null`),
        "true",
        "a draft does not run",
    );
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");
    await start(first);
    await see(
        `document.querySelector('.approval')?.innerText.includes('Change Session tags?') && document.querySelector('.approval')?.innerText.includes('session-tags/index.js')`,
    );
    await type(box, "Keep my draft");
    await click(".approval .primary");
    await ready();
    await openTags();
    await see(`document.querySelector('${quick}')?.innerText === 'Quick tag: urgent'`);
    await see(
        "document.querySelector('.sheet-body').scrollWidth <= document.querySelector('.sheet-body').clientWidth + 1",
    );
    await click(quick);
    await see("!document.querySelector('.sheet-host')");
    assert.deepEqual(await saved(), ["urgent"]);
    assert.equal(
        await page.evaluate(
            `unchanged === document.querySelector('${box}') && unchanged.value === 'Keep my draft'`,
        ),
        "true",
    );

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    await start(source("review"));
    await ready();
    await openTags();
    await see(`document.querySelector('${quick}')?.innerText === 'Quick tag: review'`);
    await page.evaluate(
        "document.querySelector('.notice:not([hidden]):not(.leaving):has(.notice-action)').click()",
    );
    await see(`document.querySelector('${quick}')?.innerText === 'Quick tag: urgent'`);
    await see("document.querySelector('.tags-sheet')?.innerText.includes('urgent')");
    assert.equal(
        await page.evaluate(
            `location.pathname === '/s/${id}' && unchanged === document.querySelector('${box}')`,
        ),
        "true",
    );
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );

    // This imports, but fails during setup. The server must restore the last matched pair.
    await start(`export default () => { throw new Error("test: broken setup"); };`);
    await until(
        () => app.moduleEdits.info(file)?.state === "failed" && !app.isBusy(id),
        "automatic rollback of both parts",
        15_000,
    );
    await openTags();
    await see(`document.querySelector('${quick}')?.innerText === 'Quick tag: urgent'`);
    assert.deepEqual(await saved(), ["urgent"]);
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");
    await start(source("review"));
    await ready();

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
    await openTags();
    await see("document.querySelector('.tags-sheet')?.innerText.includes('urgent')");
    assert.equal(await page.evaluate(`document.querySelector('${quick}') === null`), "true");
    assert.deepEqual(await saved(), ["urgent"]);
});
