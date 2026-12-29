// One real session and its unsent message, across every change of the message box provider.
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
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const original = join(import.meta.dirname, "../src/server/extensions/pocket-composer");
const extensions = join(root, "data", "extensions");
const copy = join(extensions, "pocket-composer");
const box = ".composer textarea";
const wide = { ...VIEWPORTS.desktop, width: 1440, height: 900 };

after(cleanUp);

test("the shipping composer uses only public APIs and imports from its own folder", () => {
    const files = readdirSync(original).filter((file) => file.endsWith(".js"));

    for (const name of files) {
        const text = readFileSync(join(original, name), "utf8");

        for (const [, address] of text.matchAll(/(?:from|import\s*\(?)\s*["']([^"']+)["']/g)) {
            assert.ok(
                files.some((file) => address === `./${file}`),
                `${name} imports ${address}`,
            );
        }

        assert.doesNotMatch(
            text,
            /\bimport\s*\(|\/api\/|\bfetch\(|\bstore\.|\blocalStorage\b|\.submit\(|\.value\b|\bdocument\./,
            name,
        );
    }
});

const changes = `export default function (pocket) {
    const { h } = pocket;
    pocket.composerButton({ id: "note", icon: "star", title: "Note", badge: 3,
        before: "core:model", run: () => { window.tapped = (window.tapped || 0) + 1; } });
    pocket.view({ slot: "composer", id: "old", title: "Old", component({ model, actions, parts }) {
        window.old = { model, actions };
        return [h(parts.Editor), h("span", { id: "old" }), h(parts.Footer)];
    }});
    pocket.contribute("composer", { id: "wrapped", title: "Wrapped", data: { frame: "true" }, component: ({ BuiltIn }) =>
        [h("span", { id: "wrapped" }), h(BuiltIn)] });
    pocket.contribute("composer", { id: "mine", title: "My frame", data: { frame: true },
        component({ model, actions, parts }) {
            window.mine = { model, actions, parts };
            return h("div", { class: "composer-edit", id: "mine" },
                model.options && h("div", { class: "commands", id: "composer-options" }, h(parts.Options)),
                h(parts.Hints), h("section", { class: "composer" }, h(parts.Editor),
                h("div", { class: "composer-row" }, h(parts.Send), h(parts.Mic),
                model.busy && h(parts.Mode), model.busy && h(parts.Stop), h(parts.Model))));
        } });
    pocket.contribute("composer", { id: "bad", title: "Malformed", data: { frame: true },
        component: ({ parts }) => h("div", { class: "composer-edit" }, h(parts.Hints),
            h("div", { class: "composer" }, h(parts.Editor), h(parts.Editor), h(parts.Footer), h(parts.Send))) });
    pocket.contribute("pocket-composer.model", { id: "model", title: "My model button",
        component: ({ actions, model }) => h("button", { id: "model", onClick: actions.chooseModel }, model.shortModel) });
}`;

test("a framed composer and a renamed copy swap, fail and recover without losing an edit or sending twice", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    mkdirSync(extensions, { recursive: true });
    cpSync(original, copy, { recursive: true });
    copyFileSync(`${original}.ts`, join(extensions, "copy.ts"));
    writeFileSync(
        join(extensions, "writer.ts"),
        `/** Test writing controls. */\nexport default (_, web) => { web.client("writer.js", { access: "view" }); };`,
    );
    writeFileSync(join(extensions, "writer.js"), changes);

    const sent: string[] = [];
    const waiting = Promise.withResolvers<void>();
    const app = await openApp(
        scriptedModel(async (request) => {
            sent.push(lastText(request as never).text);
            await waiting.promise;

            return fauxAssistantMessage([fauxText("Done.")]);
        }),
    );
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "composer"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        waiting.resolve();
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });

    const id = await newSession(app);
    const turn = (file: string, enabled: boolean) =>
        app.setExtensionEnabled(owner(app), file, enabled);

    assert.equal(app.loader.list().find((entry) => entry.file === "copy.ts")?.enabled, false);
    await turn("writer.ts", true);
    await turn("copy.ts", true);
    const invited = app.webs
        .clients({ role: "guest", sessions: [String(id)] })
        .map((entry) => entry.module);

    assert.ok(
        invited.includes("pocket-composer") &&
            !invited.includes("copy") &&
            !invited.includes("writer"),
    );
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const read = async (code: string) =>
        JSON.parse(await page.evaluate(`return JSON.stringify(${code})`));
    const see = (condition: string) => until(() => read(`Boolean(${condition})`), condition);
    const choose = (choice: string | null, point = "composer") =>
        page.evaluate(
            `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(point)}, ${JSON.stringify(choice)})`,
        );
    const stock =
        'document.querySelector(".composer-wrap > .composer-edit > .composer > .composer-row .model-caret")';
    const rescue =
        'document.querySelector(".composer-edit > .composer .send-button") && !document.querySelector(".model-caret")';

    const kept = async () => {
        await page.evaluate(
            `await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`,
        );
        assert.deepEqual(
            await read(`(() => {
            const field = document.querySelector(".composer textarea");
            const count = selector => document.querySelectorAll(selector).length;
            return [count(".composer"), count(".composer textarea"), count(".composer input[type=file]"),
                count(".composer .send-button"), count(".composer .chip"), field.value, field.selectionStart,
                field.selectionEnd, field.selectionDirection, document.activeElement === field, window.duplicate];
        })()`),
            [1, 1, 1, 1, 1, "A private draft", 2, 9, "backward", true, false],
        );
    };

    await page.setViewport(wide);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${id}`);
    await see(`${stock} && document.querySelector(".ext-composer-button + .model-chip")`);
    await see(
        '(await import("/views.js")).viewOptions("composer").some(v => v.id === "ext:copy:box")',
    );
    assert.equal(
        await read(
            '(await import("/views.js")).viewOptions("composer").some(v => v.module === "pocket-composer")',
        ),
        false,
    );
    await page.setViewport(VIEWPORTS.mobile);
    await see(
        'document.querySelector(".more-button.on") && !document.querySelector(".ext-composer-button")',
    );
    await page.click({ selector: ".more-button" });
    await see(
        `document.querySelector('[data-part="composer-more-sheet"] [data-item="ext:writer:note"]')`,
    );
    await page.evaluate(
        'await Promise.allSettled(document.querySelector(".sheet").getAnimations().map(a => a.finished))',
    );
    await page.click({ selector: '.more-item[data-item="ext:writer:note"]' });
    await see('!document.querySelector(".sheet-host")');
    assert.equal(await read("window.tapped ?? 0"), 1);
    await page.evaluate('document.querySelector(".more-button").click()');
    await see('document.querySelector(".more-sheet")');
    await page.setViewport(wide);
    await see(
        '!document.querySelector(".sheet, .more-button") && document.querySelector(".ext-composer-button")',
    );
    await page.type({ selector: box }, "A private draft");
    await page.evaluate(`
        const files = new DataTransfer();
        files.items.add(new File(["test"], "private-name.txt", { type: "text/plain" }));
        document.querySelector(".composer").dispatchEvent(new DragEvent("drop", { dataTransfer: files }));
    `);
    await see('document.querySelector(".composer .chip-size:not(:has(.spinner))")');
    await page.evaluate(`
        const field = document.querySelector(".composer textarea");
        field.focus();
        field.setSelectionRange(2, 9, "backward");
        window.duplicate = false;
        window.previousSend = document.querySelector(".composer .send-button");
        new MutationObserver(() => {
            if (document.querySelectorAll(".composer textarea").length > 1 || document.querySelectorAll(".composer .send-button").length > 1) {
                window.duplicate = true;
            }
        }).observe(document.body, { subtree: true, childList: true });
    `);
    await choose("ext:writer:old");
    await see('document.querySelector(".composer > #old + .composer-row .model-caret")');
    assert.deepEqual(await read("Object.keys(old.model).sort()"), [
        "busy",
        "conversationId",
        "filled",
        "model",
        "narrow",
        "sending",
        "thinking",
    ]);
    assert.deepEqual(await read("Object.keys(old.actions).sort()"), [
        "chooseModel",
        "focus",
        "insert",
    ]);
    await kept();
    await choose("ext:writer:wrapped");
    await see('document.querySelector(".composer > #wrapped")');
    await kept();
    await choose("ext:writer:mine");
    await see(
        'document.querySelector("#mine > section.composer .composer-row > .send-button:first-child")',
    );
    await page.evaluate(`old.actions.insert("stale"); previousSend.click();`);
    await kept();
    assert.equal(
        await read(
            "[mine.model, mine.model.items, mine.model.foldable, ...mine.model.foldable, mine.parts, mine.actions].every(Object.isFrozen)",
        ),
        true,
    );
    assert.doesNotMatch(
        await read("JSON.stringify(mine.model)"),
        /private|draft|picker|path|approval|conversation\b|request/i,
    );
    assert.deepEqual(await read("Object.keys(mine.actions).sort()"), [
        "chooseModel",
        "dismiss",
        "focus",
        "insert",
        "more",
        "overflow",
        "places",
    ]);
    await choose("ext:writer:bad");
    await see(
        '(await import("/views.js")).viewOptions("composer").some(v => v.id === "ext:writer:bad" && v.failed)',
    );
    await see(stock);
    await kept();
    await choose(null);
    await choose("ext:writer:model", "pocket-composer.model");
    await see('document.querySelector(".composer-row #model")');
    await kept();
    await choose(null, "pocket-composer.model");
    await see(stock);
    await turn("pocket-composer.ts", false);
    await see(rescue);
    await kept();
    await choose("ext:copy:box");
    await see(stock);
    await kept();

    const entry = join(copy, "index.js");
    const source = readFileSync(entry, "utf8");

    const edit = async (code: string) => {
        writeFileSync(entry, code);
        await app.loader.reload("copy.ts");
    };

    const changed = source.replace(
        'data-part="message-box"',
        'data-part="message-box" data-edition="new"',
    );

    await edit(changed);
    await see('document.querySelector(".composer[data-edition=new]")');
    await kept();
    await edit(
        source.replace(
            "component: Composer",
            'component() { throw new Error("broken composer"); }',
        ),
    );
    await see(rescue);
    await kept();
    await edit(changed);
    await see('document.querySelector(".composer[data-edition=new]")');
    await kept();
    await turn("copy.ts", false);
    await see(rescue);
    await kept();
    await turn("pocket-composer.ts", true);
    await see(stock);
    await kept();
    assert.equal(
        await read('(await import("/view-choices.js")).viewChoice("composer")'),
        "ext:copy:box",
    );
    assert.deepEqual(sent, []);

    // Two clicks share the send latch. A queued message and its mode survive a frame swap.
    await page.evaluate(`
        const send = document.querySelector(".send-button");
        send.click();
        send.click();
    `);
    await until(() => sent.length === 1, "one submission");
    await see(
        'document.querySelector(".composer.busy .stop-button + .send-button, .composer.busy .stop-button + .composer-mic")',
    );
    await page.click({ selector: ".mode-switch button:nth-of-type(2)" });
    await page.setViewport(VIEWPORTS.mobile);
    await see('document.querySelector(".composer .send-button + .stop-button")');
    await page.type({ selector: box }, "Queue just once");
    await choose("ext:writer:mine");
    await see('document.querySelector("#mine .mode-pick-button")?.textContent.includes("Queue")');
    await page.press("Enter");
    await see(
        'document.querySelectorAll(".queued").length === 1 && document.querySelector(".queued-mode").textContent.includes("Queue")',
    );
    await choose(null);
    await see(`${stock} && document.querySelectorAll(".queued").length === 1`);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /A private draft/);
    waiting.resolve();
    await until(() => sent.length === 2, "one queued submission");
    await see(
        'document.querySelector(".composer:not(.busy)") && !document.querySelector(".queued")',
    );
    assert.equal(sent[1], "Queue just once");
    assert.equal(await read("window.duplicate"), false);

    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(rescue);
    await page.type({ selector: box }, "Rescue still works");
    await page.click({ selector: ".composer .send-button.ready" });
    await until(() => sent.length === 3, "one rescue submission");
    await see('document.querySelector(".composer:not(.busy) textarea")?.value === ""');
    assert.equal(sent[2], "Rescue still works");
});
