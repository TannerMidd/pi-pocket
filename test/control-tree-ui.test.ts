import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { cleanUp, context, owner, root, scriptedModel, work } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";

after(cleanUp);

test("host decisions, per-flow consent, invalid trees and visible branch results on both widths", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");
    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
            cwd: work,
            encoding: "utf8",
        }).trim();

    git("init", "-q", "-b", "main");
    git("commit", "--allow-empty", "-qm", "first");
    git("branch", "next");
    mkdirSync(folder, { recursive: true });

    for (const file of ["control-room.js", "control-room.ts"]) {
        copyFileSync(new URL(`../docs/examples/${file}`, import.meta.url), join(folder, file));
    }

    writeFileSync(
        join(folder, "probe.ts"),
        `export default (_, web) => { web.client("probe.js", { access: "owner", screens: true }); };`,
    );
    writeFileSync(
        join(folder, "probe.js"),
        `export const pocketApi = 2;
        export default function setup({ contribute, h }) {
            window.states = [];
            contribute("core:controls", { id: "invalid", key: "approval", title: "Missing facts",
                run(model) { window.states.push(model); return {layout:"row", children:["Confirm"], onClick: () => {window.injected = true;}}; }
            });
            contribute("core:controls", { id: "ask", key: "question", title: "Private form",
                run(model) { window.states.push(model); return {layout:"stack", tone:"outline", children:model.required}; }
            });
            contribute("screen:core:sheet:branch", { id: "local", title: "Local only", contract: 2,
                component({model, actions}) {
                    return h("div", {id:"local"}, h("button", {hidden:true}, "hidden"), h("button", {disabled:true}, "disabled"),
                        model.branches.filter(row => row.kind === "local" && !row.current).map(row =>
                            h("button", { class:"local", onClick: () => actions.choose(row.id) }, "Switch")));
                }
            });
        }`,
    );
    const model = scriptedModel(
        (_request, options) =>
            new Promise((resolve) => {
                options?.signal?.addEventListener("abort", () =>
                    resolve(fauxAssistantMessage("Stopped", { stopReason: "aborted" })),
                );
            }),
    );
    const { app, id, base, page, see, type } = await screenBrowser(t, model);
    const host = `(await import('/store.js'))`;
    const access = (area: string) => `(await import('/views.js')).viewAccess('${area}', 'screens')`;

    const hit = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    const allow = async (area: string, title: string) => {
        const field = `[...document.querySelectorAll('[data-area="${area}"] .layout-choice')].find(node => node.innerText.includes('${title}'))`;

        await page.evaluate(`${host}.openSheet({type:'appearance', tab:'layout', area:'${area}'})`);
        await see(`${field}?.innerText.includes('Reads')`);
        await page.evaluate(`${field}.querySelector('input').focus()`);
        await page.press("Space");
        await see(access(area));
        await page.evaluate(`${host}.closeSheet()`);
        await see(`!document.querySelector('.sheet-host')`);
    };

    let calls = 0;
    const request = (question = false) =>
        app.approvals.request(
            {
                id: `real-${++calls}`,
                conversationId: id,
                taskId: calls as never,
                tool: question ? "ask" : "bash",
                subject: "private subject",
                reason: "private reason",
                createdAt: Date.now(),
                ...(question && {
                    form: {
                        title: "Hidden form",
                        submit: "Send",
                        fields: [{ name: "key", label: "Hidden input", secret: true }],
                    },
                }),
            },
            context,
        );

    for (const name of ["control-room", "probe"]) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    }

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`window.states && ${host}.viewSynced(${id})`);
    await page.evaluate(`(await import('/theme.js')).setPrefs({motion:'reduced'})`);
    await allow("screen:core:sheet:branch", "Local only");
    await page.evaluate(`${host}.openSheet({type:'branch'})`);
    await see(`document.querySelector('#local .local')`);
    await type(".branch-picker input", "invisible");
    await see(`!document.querySelector('.local')`);
    await page.press("Enter");
    await see(`document.activeElement.matches('.branch-picker input')`);
    await page.type({ selector: ".branch-picker input" }, "next");
    await see(`document.querySelector('.local')`);
    await page.press("Enter");
    await see(`document.activeElement.matches('.local')`);
    assert.equal(git("branch", "--show-current"), "main");
    assert.equal(git("branch", "--list", "invisible"), "");
    await page.press("Enter");
    await see(`!${host}.store.state.sheet`);
    assert.equal(git("branch", "--show-current"), "next");

    await page.evaluate(
        `(await import('/view-choices.js')).chooseViews({'core:controls/question':'ext:probe:ask'})`,
    );
    await allow("core:controls/approval", "Decision brief");
    assert.equal(await page.evaluate(`!!${access("core:controls/question")}`), "false");

    for (const width of [390, 1280]) {
        await page.setViewport({ width, height: 800, scale: 1, mobile: width === 390 });
        const answer = request();
        const confirm = '[data-control="approval"] [data-region="split"] .primary';

        await see(
            `document.querySelector('[data-control="approval"] [data-tone="stripe"] .cmd')?.innerText.includes('private subject')`,
        );
        await page.evaluate(`document.querySelector('${confirm}').click()`);
        assert.equal(app.approvals.forConversation(id).length, 1);
        await hit(confirm);
        await see(`!document.querySelector('.approval')`);
        assert.equal((await answer).allow, true);
    }

    await allow("core:controls/question", "Private form");
    const question = request(true);

    await type('[data-control="question"] input[type="password"]', "private-value");
    await page.evaluate(`document.querySelector('.approval.ask').requestSubmit()`);
    assert.equal(app.approvals.forConversation(id).length, 1);
    await hit(".approval.ask .primary");
    await see(`!document.querySelector('.approval')`);
    assert.equal((await question).values?.key, "private-value");
    await allow("core:controls/approval", "Missing facts");
    const malformed = request();

    await see(
        `window.states.some(s => s.flow === 'approval') && document.querySelector('.approval:not([data-control]) .deny')`,
    );
    assert.doesNotMatch(await page.evaluate(`JSON.stringify(window.states)`), /private|Hidden/);
    assert.equal(await page.evaluate("!!window.injected"), "false");
    await page.evaluate(`document.querySelector('.approval .primary').click()`);
    await hit(".approval .deny");
    await see(`!document.querySelector('.approval')`);
    assert.equal((await malformed).allow, false);
    await allow("core:controls/approval", "Decision brief");
    await allow("core:controls/sharing", "Console strip");
    await allow("core:controls/publish", "Decision brief");
    app.config.addUser("Local fixture", "guest");
    const { thing } = await app.things.create(owner(app), { name: "Card", html: "Card" });

    await page.evaluate(
        `${host}.openSheet({type:'widget-share',thing:${JSON.stringify(thing)},version:1,admin:true,pinned:false})`,
    );
    await see(`document.querySelector('[data-control="sharing"] [data-fact="Identity"]')`);
    await hit('details[data-review-section="links"] summary');
    const publish = '[data-control="publish"] [data-fact="Confirm"] button';

    await see(`document.querySelector('${publish}')?.textContent.includes('Create public link')`);
    await page.evaluate(`document.querySelector('${publish}').click()`);
    assert.equal(await page.evaluate(`document.querySelectorAll('${publish}').length`), "1");
    await hit(publish);
    await see(`document.querySelectorAll('${publish}').length === 2`);
    await hit('[data-control="publish"] [data-fact="Confirm"] button.danger');
    await see(`document.querySelectorAll('${publish}').length === 1`);
    await page.press("Escape");
    await see(`!${host}.store.state.sheet`);
    await allow("core:controls/account", "Console strip");
    await see(`document.querySelector('[data-control="account"] [data-fact="Label"]')`);
    await hit('[data-control="account"]');
    await see(`${host}.store.state.sheet?.type === 'account'`);
    await page.press("Escape");
    await see(`!${host}.store.state.sheet`);

    for (const field of ["running", "mode", "stop", "confirm"]) {
        await allow(
            `core:controls/${field}`,
            field === "confirm" ? "Decision brief" : "Console strip",
        );
    }

    await app.commands.submit(id, owner(app), {
        text: "Wait for Stop",
        requestId: crypto.randomUUID(),
    });
    await see(
        `document.querySelector('[data-control="stop"]') && document.querySelector('[data-control="mode"]')`,
    );
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await see(
        `document.querySelector('[data-control="stop"]')?.checkVisibility() && document.querySelector('[data-control="mode"]')?.checkVisibility()`,
    );
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth <= innerWidth`), "true");
    await hit('[data-control="mode"] [data-fact="Queue"] button');
    await see(
        `document.querySelector('[data-control="mode"] [data-fact="Queue"] [aria-checked="true"]')`,
    );
    await page.evaluate(`document.querySelector('[data-control="stop"]').click()`);
    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await page.evaluate(`${host}.store.set({board: 'running'})`);
    await hit('[data-control="running"]');
    await see(
        `document.querySelector('[data-control="confirm"] [data-fact="Cancel"] button:focus')`,
    );
    await page.evaluate(`document.querySelector('[data-control="confirm"] .danger').click()`);
    await page.press("Escape");
    await see(`!document.querySelector('[data-control="confirm"]')`);
    assert.equal(app.isBusy(id), true);
    await hit('[data-control="running"]');
    await hit('[data-control="confirm"] .danger');
    await see(`!document.querySelector('[data-control="running"]')`);
    assert.equal(app.isBusy(id), false);
    await page.evaluate(`${host}.store.set({board: false})`);
    const waiting = request();

    await see(`document.querySelector('[data-control="approval"] .primary')`);
    await app.setExtensionEnabled(owner(app), "control-room.ts", false);
    await see(`document.querySelector('.approval:not([data-control]) .deny')`);
    await hit(".approval .deny");
    await see(`!document.querySelector('.approval')`);
    assert.equal((await waiting).allow, false);
});
