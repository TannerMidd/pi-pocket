// Rehearse one author's decisions, NOT model generation. The model is scripted, the tools and app are real.
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { APP_ROOT } from "../src/server/api/app-root.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { TITLE_PROMPT } from "../src/server/titles.ts";

const wish =
    "In “Edit tags”, let everyone mark all current tags for removal in one tap. Keep Save as the only write.";
const command = join(APP_ROOT, "docs/extensions/discover.mjs");
const folder = join(root, "data", "extensions");
const status = join(folder, ".status.json");
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const box = ".composer textarea";
const mark = ".tags-sheet .mark-all";
const save = ".tags-buttons .primary";
const marked = ".tags-chip.struck";

// An authored change to the existing handler's state. No second plugin, writer, endpoint or public hook.
const anchor = `<form\n                class="tags-add"`;
const button = `\${present.size > 0 && html\`<button
                class="button mark-all" type="button"
                disabled=\${saving || removing.size === present.size}
                onClick=\${() => setRemoving(new Set(present.keys()))}
            >Mark all for removal</button>\`}
            ${anchor}`;

after(cleanUp);

test("discover the owner from the request, change its real editor, save and Undo", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    let file = "";
    let draft = "";
    let browser = "";
    let query = "";
    let problem = "";
    const calls: string[] = [];
    const apply = (undo = false) =>
        fauxToolCall("apply_customization", {
            kind: "extension",
            file,
            summary: undo ? "Restore the original editor" : "Mark all tags before Save",
            ...(undo ? { action: "undo" } : {}),
        });
    const model = scriptedModel((request) => {
        const last = request.messages.findLast((m) => m.role !== "system");
        const { text } = lastText(request);

        // Long first messages also start a title request. It must not drive the tool script.
        if (last?.role === "user" && text.includes(TITLE_PROMPT)) {
            return fauxAssistantMessage("Mark tags for removal");
        }

        const call = (tool: ReturnType<typeof fauxToolCall>) => {
            calls.push(tool.name);

            return fauxAssistantMessage([tool], { stopReason: "toolUse" });
        };

        try {
            if (last?.role === "user" && text.endsWith(wish)) {
                query = /“([^”]+)”/.exec(text)![1]!;

                return call(
                    fauxToolCall("bash", {
                        command: `${quote(process.execPath)} ${quote(command)} --status ${quote(query)} < ${quote(status)}`,
                    }),
                );
            }

            if (last?.role === "user" && text.endsWith("Undo that.")) {
                return call(apply(true));
            }

            assert.equal(last?.role, "toolResult");
            assert.equal(last.toolName, calls.at(-1));
            assert.ok(!last.isError, last.toolName);

            if (last.toolName === "bash" && !file) {
                const { screens, modules, points, liveState } = JSON.parse(text);

                assert.equal(points.length, 0);
                assert.equal(screens.length, 1);
                assert.deepEqual(screens[0].required, ["BuiltIn"]);
                assert.deepEqual(screens[0].actions, ["close"]);
                assert.equal(modules.length, 1);
                const [owner] = modules;

                assert.equal(owner.owner, screens[0].owner);
                assert.equal(owner.edit, "eligible");
                file = `${owner.owner}.ts`;
                assert.equal(liveState.modules[file].server, "loaded");
                assert.equal(liveState.modules[file].revision, undefined);
                assert.equal(liveState.drawn, "unknown");
                browser = join(APP_ROOT, owner.browser);
                draft = join(
                    folder,
                    ".edits",
                    owner.owner,
                    "draft",
                    owner.browser.slice("src/server/extensions/".length),
                );

                return call(fauxToolCall("read", { path: browser }));
            }

            if (last.toolName === "read") {
                assert.equal(text.trim(), readFileSync(browser, "utf8").trim());
                assert.ok(text.includes(anchor));
                assert.match(
                    text,
                    /await pocket\.api\("tags", \{ ids, add: adding, remove: \[\.\.\.removing\] \}\)/,
                );

                return call(
                    fauxToolCall("write", { path: draft, content: text.replace(anchor, button) }),
                );
            }

            if (last.toolName === "write") {
                return call(
                    fauxToolCall("bash", {
                        command: `${quote(process.execPath)} --check ${quote(draft)}`,
                    }),
                );
            }

            if (last.toolName === "bash") {
                return call(apply());
            }

            assert.equal(last.toolName, "apply_customization");
        } catch (error) {
            problem = String(error).slice(0, 240);
        }

        return fauxAssistantMessage("Check the editor now.");
    });
    const { app, page, id, base, see, type, open } = await screenBrowser(t, model);

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}:enabled')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const editor = async () => {
        await open("Edit this session's tags");
        await see("document.querySelector('.tags-add input')");
    };

    const check = () => assert.equal(problem, "");
    const snapshot = () =>
        JSON.parse(
            execFileSync(process.execPath, [command, "--status", query], {
                input: readFileSync(status),
                encoding: "utf8",
            }),
        ).liveState;

    const finished = async (edited: boolean) => {
        await until(
            () => {
                check();

                if (app.isBusy(id)) {
                    return false;
                }

                const row = JSON.parse(readFileSync(status, "utf8")).builtIns[file];

                return edited ? row?.browser?.state === "loaded" : row && !row.revision;
            },
            "tool result and loader snapshot",
            15000,
        );
    };

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await editor();

    for (const name of ["green", "blue"]) {
        await type(".tags-add input", name);
        await page.press("Enter");
        await see(`document.querySelector('.tags-chips').innerText.includes('${name}')`);
    }

    await press(save);
    await see("!document.querySelector('.sheet-host')");
    await type(box, wish);
    await press(".send-button.ready");
    await until(
        async () => {
            check();

            return (
                (await page.evaluate(
                    `Boolean(document.querySelector('.approval')?.innerText.includes('session-tags/index.js'))`,
                )) === "true"
            );
        },
        "the real edit approval",
        15000,
    );
    assert.equal(snapshot().modules[file].revision, undefined);
    await press(".approval .primary");
    await finished(true);
    const live = snapshot();

    assert.equal(live.modules[file].edit, "running");
    assert.equal(live.modules[file].browser, "loaded");
    assert.equal(live.modules[file].revision, app.moduleEdits.running(file)?.revision);
    assert.equal(live.drawn, "unknown");
    assert.equal(app.loader.list().filter((entry) => entry.source === "drop-in").length, 0);
    assert.deepEqual(
        readdirSync(join(folder, ".edits")).filter((name) => !name.startsWith(".")),
        ["session-tags"],
    );
    await editor();
    await press(mark);
    await see(`document.querySelectorAll('${marked}').length === 2`);
    await press(".tags-buttons .button:not(.primary)");
    await see("!document.querySelector('.sheet-host')");
    await editor();
    await see("document.querySelectorAll('.tags-chip:not(.struck)').length === 2");
    await press(mark);
    await press(save);
    await see("!document.querySelector('.sheet-host')");
    await type(box, "Undo that.");
    await press(".send-button.ready");
    await until(() => calls.length >= 6 && !app.moduleEdits.running(file), "the paired Undo");
    await finished(false);
    const afterUndo = snapshot().modules[file];

    assert.equal(afterUndo.revision, undefined);
    assert.equal(afterUndo.browser, "unknown");
    assert.deepEqual(calls, [
        "bash",
        "read",
        "write",
        "bash",
        "apply_customization",
        "apply_customization",
    ]);
    await editor();
    await see(`document.querySelector('.tags-chips').innerText.includes('No tags yet.')`);
    await type(".tags-add input", "after");
    await page.press("Enter");
    await press(save);
    await see("!document.querySelector('.sheet-host')");
    await editor();
    await see(
        `document.querySelector('.tags-chips').innerText.includes('after') && !document.querySelector('${mark}')`,
    );
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
