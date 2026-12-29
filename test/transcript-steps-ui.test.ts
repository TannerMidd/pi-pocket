// Actual owner messages, Chromium, hot reload and guarded Undo. Both drop-ins run under new names.
import {
    cleanUp,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import {
    appendTurns,
    assistantTurn,
    compactionTurn,
    toolResultTurn,
    userTurn,
} from "./recall-helpers.ts";

const steps = "pocket-transcript.tool";
const probe = `export const pocketApi = 2;
export default function setup(pocket) {
    const { h } = pocket;
    const add = (id, key, component) => pocket.contribute("${steps}", { id, key, title: id, component });
    globalThis.seen = [];
    add("header", "bash", ({ model, parts }) => {
        seen.push([model, Object.keys(parts)]);
        return h("div", { class: "probe" }, h(parts.Header), parts.Extras && h(parts.Extras), parts.Raw && h(parts.Raw));
    });
    add("bad", "read", () => { throw Error("bad card"); });
    add("empty", "read", () => null);
    pocket.contribute("pocket-transcript.step-extra", {
        id: "wrong", title: "Wrong", key: "browser", data: { panel: "browser" },
        component: () => h("strong", { class: "wrong" }, "Wrong module"),
    });
    pocket.contribute("pocket-transcript.step-extra", {
        id: "small", title: "Small", key: "read", component: ({ model }) => h("small", { class: "extra" }, model.state),
    });
}`;

after(cleanUp);

test("group current and old steps by file from chat, undo, and recover without their provider", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium");

        return;
    }

    const drop = join(root, "data", "extensions");
    const example = join(import.meta.dirname, "../docs/examples/by-file");

    mkdirSync(drop, { recursive: true });
    writeFileSync(
        join(drop, "shelf.ts"),
        readFileSync(`${example}.ts`, "utf8").replaceAll("by-file.js", "shelf.js"),
    );
    writeFileSync(join(drop, "shelf.js"), readFileSync(`${example}.js`, "utf8"));
    writeFileSync(
        join(drop, "probe.ts"),
        `export default (_, web) => { web.client("probe.js", { access: "view" }); };`,
    );
    writeFileSync(join(drop, "probe.js"), probe);

    const summary = "Group the activity here by file";
    let reply = "";
    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request);

            if (role === "user") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("apply_customization", {
                            kind: "extension",
                            file: "shelf.ts",
                            summary,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            reply = text;

            return fauxAssistantMessage([fauxText("Done")]);
        }),
    );
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const tabs = new Browsers({
        dataDir: join(root, "steps"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await tabs.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await app.setExtensionEnabled(owner(app), "shelf.ts", true);
    await app.setExtensionEnabled(owner(app), "probe.ts", true);
    await app.setExtensionEnabled(owner(app), "customization.ts", true);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const id = await newSession(app);
    const call = (id: string, name: string, args: JsonObject) =>
        assistantTurn([{ type: "toolCall", id, name, arguments: args }]);
    const group = (tag: string) => [
        userTurn(tag),
        assistantTurn([
            { type: "thinking", thinking: "PRIVATE thought" },
            { type: "toolCall", name: "read", id: `${tag}1`, arguments: { path: "PRIVATE/a.ts" } },
        ]),
        toolResultTurn(`${tag}1`, "read", "PRIVATE result"),
        call(`${tag}2`, "write", { path: "other/a.ts", content: "PRIVATE content" }),
        toolResultTurn(`${tag}2`, "write", "written"),
        call(`${tag}3`, "edit", { path: "PRIVATE/a.ts", edits: [] }),
        toolResultTurn(`${tag}3`, "edit", "ok", { details: { diff: "- 1 old\n+ 1 new" } }),
        call(`${tag}4`, "bash", { command: "PRIVATE command" }),
        toolResultTurn(`${tag}4`, "bash", "PRIVATE output"),
        call(`${tag}5`, "browser", { action: "snapshot" }),
        toolResultTurn(`${tag}5`, "browser", "page"),
        assistantTurn("Read and changed"),
    ];
    const old = await appendTurns(app, id, group("old"));

    await appendTurns(app, id, [compactionTurn(old.at(-1)!, "Continue"), ...group("now")]);

    const open = async (index: number, token: string) => {
        const page = await tabs.open(index, {
            viewport: { width: 390, height: 844, scale: 2, mobile: true },
        });
        const read = async (value: string) =>
            JSON.parse(await page.evaluate(`return JSON.stringify(${value})`));
        const see = (value: string) => until(async () => read(`Boolean(${value})`), value, 15_000);
        const click = (selector: string) =>
            page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
        await see(`document.querySelector('.activity-head')`);
        await page.evaluate(
            `for (const b of document.querySelectorAll('.activity-head[aria-expanded="false"]')) b.click()`,
        );
        await see(`document.querySelector('[data-call-id="now1"] .step-head')`);

        return { page, read, see, click };
    };

    const { page, read, see, click } = await open(1, app.config.ownerToken);
    const choose = (tool: string, card: string) =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoice('${steps}/${tool}', 'ext:probe:${card}')`,
        );
    const prefs = (mode: string) =>
        page.evaluate(`(await import('/theme.js')).setPrefs({ showThinking: '${mode}' })`);
    const current = '[data-call-id="now1"]';

    // A registered card is not a choice. A module cannot borrow the real Browser panel's Watch action.
    await see(
        `document.querySelector('${current} .extra') && document.querySelector('[data-part="watch-browser"]')`,
    );
    assert.equal(await read(`!!document.querySelector('.wrong, .probe, .file-card')`), false);
    await choose("bash", "header");
    await see(`document.querySelector('[data-call-id="now4"] .probe')`);
    await click('[data-call-id="now4"] .step-head');
    await see(`document.querySelector('.probe .output')?.textContent === 'PRIVATE output'`);
    assert.doesNotMatch(await read(`JSON.stringify(seen)`), /PRIVATE/);
    await click('[data-call-id="now4"] .step-plain');
    await see(
        `!document.querySelector('.probe') && document.querySelector('[data-call-id="now4"] .cmd')`,
    );
    await click('[data-call-id="now4"] .step-plain');
    await click(".transcript .divider button");
    await see(`document.querySelector('.history .activity-head')`);
    await page.evaluate(
        `document.querySelector('.history .activity-head[aria-expanded="false"]')?.click()`,
    );
    await see(`document.querySelector('.history .probe')`);
    await prefs("off");
    await page.type({ selector: ".composer textarea" }, summary);
    await see(`document.querySelector('.send-button.ready')`);
    await page.click({ selector: ".send-button.ready" });
    await until(() => reply !== "" && !app.isBusy(id), "customization tool answered");
    assert.match(reply, /choose its views, with an Undo/);
    const undo = ".notice:not([hidden]):not(.leaving) .notice-action";

    await see(`document.querySelector('${undo}')?.innerText === 'Undo'`);
    await see(
        `(await import('/view-choices.js')).viewChoice('${steps}/read') === 'ext:shelf:file-card'`,
    );
    await see(`document.querySelector('.history .file-card')`);
    await click(undo);
    await see(`!(await import('/view-choices.js')).viewChoice('${steps}/read')`);
    assert.equal(
        await read(`(await import('/view-choices.js')).viewChoice('${steps}/bash')`),
        "ext:probe:header",
    );

    // The new message folded the previous group. Choose the same module again without losing the history window.
    await page.evaluate(`
        const { moduleLayouts } = await import('/layout-choices.js');
        const { viewChoices, setViewChoices } = await import('/view-choices.js');
        setViewChoices({ ...viewChoices(), ...moduleLayouts('shelf').get('shelf').views });
        for (const button of document.querySelectorAll('.activity-head[aria-expanded="false"]')) button.click();
    `);
    await see(
        `document.querySelector('.history .file-card') && document.querySelector('${current} .file-card')`,
    );
    assert.equal(await read(`!!document.querySelector('.file-thought')`), false);
    assert.deepEqual(
        await read(
            `Array.from(document.querySelectorAll('.history .file-shelf'), s => [s.querySelector('strong').textContent, s.querySelectorAll('.file-card').length])`,
        ),
        [
            ["Other steps", 0],
            ["a.ts", 2],
            ["a.ts", 1],
        ],
    );
    await prefs("folded");
    await see(`document.querySelector('.history .file-thought button')`);
    await click(".history .file-thought button");
    await see(
        `document.querySelector('.history .file-thought .thought-body')?.textContent === 'PRIVATE thought'`,
    );
    await prefs("off");
    await see(`!document.querySelector('.file-thought')`);
    await click(`${current} .file-card button`);
    await see(`document.querySelector('${current} .output')?.textContent === 'PRIVATE result'`);
    await click('[data-call-id="old3"] .file-card button');
    await see(`document.querySelector('[data-call-id="old3"] .dv-block')`);
    assert.equal(await read(`document.documentElement.scrollWidth <= innerWidth`), true);
    const guest = await open(2, app.config.addUser("Reader", "viewer", [String(id)]).token);

    assert.equal(await guest.read(`!!document.querySelector('.wrong, .file-card')`), false);

    for (const card of ["bad", "empty"]) {
        await choose("read", card);
        await see(
            `(await import('/views.js')).viewOptions('${steps}/read').some(v => v.id === 'ext:probe:${card}' && v.failed)`,
        );
        await see(`document.querySelector('${current} .output')?.textContent === 'PRIVATE result'`);
    }

    await app.setExtensionEnabled(owner(app), "probe.ts", false);
    await see(`!document.querySelector('.extra, .probe')`);
    await app.setExtensionEnabled(owner(app), "pocket-transcript.ts", false);
    await see(
        `!document.querySelector('.activity-head .chev') && document.querySelector('.activity-head')`,
    );
    // Force a real remount: open a folded call in the plain reader before the installed renderer takes over.
    await see(`document.querySelector('${current} .output')?.textContent === 'PRIVATE result'`);
    const other = '[data-call-id="now2"]';

    await page.evaluate(`
        globalThis.plainStep = document.querySelector('${other} .step-head');
        plainStep.click();
    `);
    await see(`document.querySelector('${other} .step-body')`);
    await app.setExtensionEnabled(owner(app), "pocket-transcript.ts", true);
    await see(`!plainStep.isConnected && document.querySelector('${other} .file-card .step-body')`);
    await see(`document.querySelector('${current} .output')?.textContent === 'PRIVATE result'`);
    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(`document.querySelector('.activity-head') && !document.querySelector('.file-card')`);
    await page.evaluate(
        `for (const b of document.querySelectorAll('.activity-head[aria-expanded="false"]')) b.click()`,
    );
    await see(`document.querySelector('${current} .step-head')`);
    await click(`${current} .step-head`);
    await see(`document.querySelector('${current} .output')?.textContent === 'PRIVATE result'`);
});
