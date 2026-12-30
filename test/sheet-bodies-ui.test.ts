/**
 * The parts of 4 sheets that no public point could change: a message's menu and form, an artifact's page, and the
 * header buttons of the widget library and of a plan. Only the drop-in is a fixture. The forks, the versions, the
 * widget form and the clipboard are real, and Undo, Reset view and a broken view give the app's own back.
 */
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
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const { CORE_SCREENS } = await import(new URL("../web/screens.js", import.meta.url).href);

after(cleanUp);

const VIEW = `export default function setup({ contribute, h }) {
    const button = (id, onClick) => h("button", { id, class: "button", onClick }, id);
    const proof = (id, model, ...body) => h("div", { id: "proof", "data-of": id, "data-model": JSON.stringify(model) }, body);
    contribute("screen:core:sheet:message", { id: "message", title: "My message", component: ({ model, parts, actions }) =>
        proof("message", model,
            // Its own buttons in place of the rows, over the app's sections from the last to the first.
            h("div", { class: "row" }, model.items.map(({ id }) => button("do-" + id, () => actions.run(id)))),
            button("do-old", () => actions.run("nothing")),
            model.sections.toReversed().filter(({ id }) => !window.omit || id !== "Text").map(({ id }) => h("section", { key: id, "data-section": id }, h(parts[id]))))
    });
    contribute("screen:core:sheet:viewer", { id: "viewer", title: "My viewer", component: ({ model, parts, actions }) =>
        proof("viewer", model,
            h("div", { id: "side-by-side", style: "flex-direction: row" },
                h("nav", null, model.versions.toReversed().map((each) => button(each.id, () => actions.show(each.id))), button("again", () => actions.reload())),
                h(parts.Page)),
            h(parts.Bar)) });
    contribute("core:widgets", { id: "widgets", title: "My library", data: { toolbar: true }, component: ({ parts }) => {
        if (window.fail) throw new Error("A library that fails");
        return h("div", { id: "proof", "data-of": "widgets" }, parts.New && h(parts.New));
    } });
    contribute("core:plan-draft", { id: "plan", title: "My plan", data: { toolbar: true }, component: ({ parts, BuiltIn }) =>
        window.wrap ? h("div", { id: "proof", "data-of": "wrapped" }, h(BuiltIn))
            : h("div", { id: "proof", "data-of": "plan" }, parts.Text && h(parts.Text), parts.Copy && h(parts.Copy), parts.Approve && h(parts.Approve)) });
}`;

/** A page with a value that nothing saves, and that tells its own window about itself, as any page may. */
const COUNTER = `<!doctype html><body style="margin:0"><input id="draft" style="width:100%;height:60px"><script>
    const boot = Math.random();
    const tell = () => parent.postMessage({ probe: { boot, draft: document.querySelector("#draft").value } }, "*");
    setInterval(tell, 50);
</script>`;

const PAGES = `export default function setup({ contribute, h }) {
    const view = (id, body) => contribute("screen:core:sheet:viewer", { id, title: id, component: (props) => {
        if (window.fail === id) throw new Error("A viewer that fails");
        return h("div", { id: "proof", "data-of": id }, body(props));
    } });
    view("over", ({ parts, actions }) => [h("button", { id: "v2", onClick: () => actions.show("v2") }, "v2"), h(parts.Page), h(parts.Bar)]);
    view("scrolled", ({ parts }) => [h(parts.Bar), h("div", { id: "scroller", style: "display: block; flex: none; height: 300px; overflow: auto" },
        h("div", { style: "height: 200px" }), h("div", { id: "tab", style: "height: 400px" }, h(parts.Page)))]);
    view("wrapped", ({ BuiltIn }) => h(BuiltIn));
    view("broken", () => null);
}`;

const real = { skip: !findBrowser() && "no Chromium-based browser" };

test("a drop-in replaces what 4 partly public sheets kept to themselves", real, async (t) => {
    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "bodies.ts"),
        `export default (_, web) => { web.client("bodies.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "bodies.js"), VIEW);

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);
        const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
            fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" });

        if (role !== "user") {
            return fauxAssistantMessage("secret-reply");
        }

        if (text.startsWith("page")) {
            return call("artifact", {
                id: "tide",
                title: "secret-tide",
                content: `<p>${text}</p>`,
            });
        }

        if (text === "plan") {
            return call("write_plan", { text: "# Steps\n\nsecret-step", expectedRev: 0 });
        }

        return text === "Rebuild my sheets"
            ? call("apply_customization", {
                  kind: "extension",
                  file: "bodies.ts",
                  summary: "Rebuild my sheets",
              })
            : fauxAssistantMessage("secret-reply");
    });
    const { app, page, base, see, type: write } = await screenBrowser(t, model);

    for (const file of ["artifacts.ts", "things.ts", "plan.ts", "memory.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }

    const repo = join(root, "secret-folder");
    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
            cwd: repo,
        });

    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const id = await newSession(app, repo);

    for (const text of ["secret-question", "page one", "page two", "plan"]) {
        await say(app, id, text);
    }

    const evaluate = (script: string) => page.evaluate(script);
    const has = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

    const press = async (selector: string) => {
        await see(has(selector));
        await evaluate(`${has(selector)}.focus()`);
        await page.press("Enter");
    };

    const open = (sheet: string) =>
        evaluate(`(await import('/store.js')).openSheet(${sheet.replaceAll("$$", state)})`);
    const state = `(await import('/store.js')).store.state`;

    /** What the view got is what the schema says, and nothing that the sheet's words or names are in. */
    const checked = async (of: string) => {
        await see(`${has("#proof")}?.dataset.of === '${of}'`);
        const got = JSON.parse(await evaluate(`${has("#proof")}.dataset.model`));
        const { schema } = CORE_SCREENS[`screen:core:sheet:${of}`];

        assert.deepEqual(Object.keys(got).sort(), Object.keys(schema.properties).sort());

        for (const [name, value] of Object.entries(got)) {
            const fields = schema.properties[name].items?.properties;

            for (const row of fields && Array.isArray(value) ? value : []) {
                assert.deepEqual(Object.keys(row).sort(), Object.keys(fields).sort(), name);
            }
        }

        assert.doesNotMatch(JSON.stringify(got), /secret|faux/i);

        return got;
    };

    const ids = (rows: { id: string }[]) => rows.map((each) => each.id);

    const close = async () => {
        await evaluate(`(await import('/store.js')).closeSheet()`);
        await see(`!${has(".sheet-host")}`);
    };

    const at = () => evaluate("location.pathname");
    const box = ".composer textarea";
    const asked = `{ type: 'message', entryId: [...$$.view.entries.values()].find((each) => each.kind === 'user').id }`;
    const replied = asked.replace("'user'", "'assistant'");

    const visit = async () => {
        await evaluate(`(await import('/store.js')).navigate(${id})`);
        await see(`location.pathname === '/s/${id}' && ${has(".prompt")}`);
    };

    const wide = { width: 1280, height: 850, scale: 1, mobile: false };

    await page.setViewport(wide);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(has(".prompt"));
    await evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' });
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.copied = text; } } });`);
    await write(box, "Rebuild my sheets");
    await press(".send-button.ready");
    await press(".approval .primary");

    // Keep the pointer over this Undo while we use the keyboard. The forks and sheets can
    // take longer than its 7 seconds on screen, even with the pauses under a sheet.
    const undo = ".notices:not([data-waiting]) .notice.acts:enabled:not([hidden])";
    const offered = `${has(`${undo} .notice-text`)}?.innerText === 'bodies is on.' &&
        ${has(`${undo} .notice-action`)}?.innerText === 'Undo'`;

    await see(offered);
    await evaluate(`${has(undo)}.dispatchEvent(new PointerEvent('pointerenter'))`);
    assert.equal(await evaluate(`${has(undo)}.style.getPropertyValue('--life')`), "7000ms");
    await until(() => !app.isBusy(id), "the owner's choice");

    // For a person to look at, only when asked.
    const shot = async (name: string) => {
        const to = process.env.SHEET_BODIES_SHOTS;

        if (to) {
            writeFileSync(
                join(to, `${name}.jpg`),
                Buffer.from((await page.screenshot()).data, "base64"),
            );
        }
    };

    // A message of a person: the view's own buttons do what the rows did.
    await open(asked);
    let got = await checked("message");

    assert.equal(got.from, "person");
    assert.deepEqual(ids(got.items), ["edit", "again", "copy"]);
    assert.deepEqual(ids(got.sections), ["Text", "Worktree", "OtherModel", "Added"]);
    await see(
        `!${has(".message-actions")} && ${has("#proof .message-preview")}.innerText === 'secret-question'`,
    );
    await shot("message");
    await evaluate(`${has("#do-copy")}.click()`); // A script's click has no say.
    await press("#do-old");
    assert.equal(await evaluate("String(window.copied)"), "undefined");
    assert.ok(await evaluate(`Boolean(${has("#proof")})`));
    await press("#do-copy");
    await see(`window.copied === 'secret-question' && !${has(".sheet-host")}`);

    // Its form, in the same view: what was typed is still there after Escape, and it sends into a new session.
    await open(asked);
    await press("#do-edit");
    await see(`document.activeElement.matches('#proof [data-section="Field"] textarea')`);
    got = await checked("message");
    assert.equal(got.editing, true);
    assert.deepEqual(ids(got.sections), ["Hint", "Field", "Worktree", "Buttons"]);
    await evaluate(`document.activeElement.setSelectionRange(99, 99)`);
    await page.press("?");
    await page.press("Escape");
    await see(has("#do-copy"));
    await press("#do-edit");
    await see(`${has("#proof textarea")}?.value === 'secret-question?'`);
    assert.deepEqual(ids((await checked("message")).sections), [
        "Hint",
        "Field",
        "Worktree",
        "Buttons",
        "Resume",
    ]);
    const before = Number(await evaluate(`${state}.sessions.length`));

    await press('#proof [data-section="Buttons"] .primary');
    await see(
        `location.pathname !== '/s/${id}' && ${has(".prompt")}?.innerText.includes('secret-question?')`,
    );

    // A reply: forked from the view's own button, into the worktree that the app's own switch asked for. The original keeps its messages.
    await visit();
    await open(replied);
    got = await checked("message");
    assert.equal(got.from, "pi");
    assert.equal(got.items[0].id, "fork");
    await press('#proof [data-section="Worktree"] .switch');
    await see(
        `JSON.parse(${has("#proof")}.dataset.model).items[0].usable && ${has("#proof .switch")}.getAttribute('aria-checked') === 'true'`,
    );
    await press("#do-fork");
    await see(
        `location.pathname !== '/s/${id}' && ${state}.sessions.length === ${before + 2} && ${state}.view.conversation?.worktree`,
    );
    await visit();

    // The artifact's page beside its versions, over its bar. The sandbox is the app's.
    const frame = has(".viewer iframe");

    await open(`{ type: 'viewer', id: 'tide' }`);
    got = await checked("viewer");
    assert.deepEqual(got.versions, [
        { id: "v1", position: 1, version: 1, current: false },
        { id: "v2", position: 2, version: 2, current: true },
    ]);
    await press("#v1");
    await see(
        `new URL(${frame}?.src ?? '', location.href).pathname.endsWith('/tide/1') && !${frame}.sandbox.contains('allow-same-origin')`,
    );
    await see(`${has("#proof .viewer-head")}.innerText.includes('version 1')`);

    for (const viewport of [VIEWPORTS.mobile, wide]) {
        await page.setViewport(viewport);
        await see(
            `(() => { const page = ${frame}.getBoundingClientRect(); const bar = ${has("#proof .viewer-head")}.getBoundingClientRect(); const nav = ${has("#proof nav")}.getBoundingClientRect();
                return page.height > innerHeight / 2 && page.width > innerWidth / 2 && page.left >= nav.right - 1 && bar.top >= page.bottom - 1 && bar.bottom <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth; })()`,
        );
    }

    await shot("viewer");
    await press("#proof .viewer-close");
    await see(`!${has(".viewer")}`);
    await open(`{ type: 'viewer', id: 'tide' }`);
    await checked("viewer");
    await press('.viewer-own [aria-label="Reset Artifact viewer view"]');
    await see(`!${has("#proof, .viewer-own")} && ${has(".viewer-stage > .viewer-head + iframe")}`);
    await close();

    // The header's buttons, each in 1 place: the view's.
    const header = (label: string) =>
        `[...document.querySelectorAll('.sheet-head .button')].some((each) => each.innerText === '${label}')`;
    const plan = `{ type: 'plan-draft', id: ${id}, draft: $$.view.plan.draft, on: $$.view.plan.on, at: $$.view.plan.at }`;

    await open(plan);
    await see(
        `${has("#proof .plan-preview + .button")}?.innerText === 'Copy' && !${header("Copy")}`,
    );
    await press("#proof .plan-preview + .button");
    await see(`window.copied.includes('secret-step')`);
    await close();
    await evaluate("window.wrap = true");
    await open(plan);
    await see(`${has("#proof[data-of=wrapped] .plan-preview")} && !${header("Copy")}`);
    await see(`${has("#proof .button")}?.innerText === 'Copy'`);
    await close();
    await open(`{ type: 'widgets' }`);
    await see(`${has("#proof .button")}?.innerText === 'New widget' && !${header("New widget")}`);
    await press("#proof .button");
    await see(has(".widget-editor #widget-source"));
    await close();

    // Undo gives the app's own menu back, in its order.
    await see(offered);
    await press(`${undo}.held`);
    await see(
        `!Object.values((await import('/view-choices.js')).viewChoices()).some((each) => each?.startsWith('ext:bodies:'))`,
    );
    await open(asked);
    await see(`${has(".message-actions")} && !${has("#proof")}`);
    assert.deepEqual(
        JSON.parse(
            await evaluate(
                `JSON.stringify([...document.querySelectorAll('.message-actions > *')].map((each) => each.firstChild.textContent.trim()))`,
            ),
        ).map((each: string) => each.replace(/^With (?!another).*/, "With this model")),
        [
            "Edit and send again…",
            "Send again in a new session",
            "With this model",
            "With another model…",
            "This text",
            "Remember…",
            "Copy text",
        ],
    );
    await close();

    // Chosen again, a view that fails: the installed one is back, with the header's button.
    await evaluate(
        `window.fail = true; (await import('/view-choices.js')).setViewChoice('core:widgets', 'ext:bodies:widgets')`,
    );
    await open(`{ type: 'widgets' }`);
    await see(
        `!${has("#proof")} && ${has(".widget-library [type=search]")} && ${header("New widget")}`,
    );
    await see(`!${has(".widget-library .sheet-body")}.innerText.includes('New widget')`);
    await close();

    // A view that leaves out a section does not show: the app's own menu does, and it works.
    await evaluate(
        `window.omit = true; (await import('/view-choices.js')).setViewChoice('screen:core:sheet:message', 'ext:bodies:message')`,
    );
    await open(asked);
    await see(`${has(".message-preview ~ .message-actions")} && !${has("#proof")}`);
    const from = await at();

    await evaluate(
        `[...document.querySelectorAll('.message-actions button')].find((each) => each.innerText.includes('same model')).focus()`,
    );
    await page.press("Enter");
    await see(`location.pathname !== '${from}' && ${has(".prompt")}`);
});

test(
    "an artifact's page goes on while the viewer around it changes, fails and goes",
    real,
    async (t) => {
        const folder = join(root, "data", "extensions");

        rmSync(join(root, "data"), { recursive: true, force: true });
        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, "pages.ts"),
            `export default (_, web) => { web.client("pages.js", { access: "owner" }); };`,
        );
        writeFileSync(join(folder, "pages.js"), PAGES);

        const model = scriptedModel((request) => {
            const { role, text } = lastText(request);
            const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
                fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" });

            if (role !== "user") {
                return fauxAssistantMessage("Done.");
            }

            return text === "Change my viewer"
                ? call("apply_customization", {
                      kind: "extension",
                      file: "pages.ts",
                      summary: "Change my viewer",
                  })
                : call("artifact", { id: "counter", title: "Counter", content: COUNTER });
        });
        const { app, page, base, see } = await screenBrowser(t, model);

        await app.setExtensionEnabled(owner(app), "artifacts.ts", true);
        await app.setExtensionEnabled(owner(app), "pages.ts", true);
        const id = await newSession(app);

        await say(app, id, "one");
        await say(app, id, "two");
        const evaluate = (script: string) => page.evaluate(script);
        const has = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
        const frame = has(".viewer iframe");

        await page.setViewport({ width: 1280, height: 850, scale: 1, mobile: false });
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await see(
            `(await import('/store.js')).store.state.view.artifacts?.[0]?.versions.length === 2`,
        );
        await evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' });
        window.loads = 0;
        document.addEventListener("load", ({ target }) => target.tagName === "IFRAME" && window.loads++, true);
        addEventListener("message", ({ data, source }) => {
            if (data?.probe && source === ${frame}?.contentWindow) window.probe = data.probe;
        });
        (await import('/store.js')).openSheet({ type: 'viewer', id: 'counter', version: 1 });`);
        await see(`window.loads === 1 && window.probe`);

        const choose = (view: string | null) =>
            evaluate(
                `(await import('/view-choices.js')).setViewChoice('screen:core:sheet:viewer', ${view === null ? null : `'ext:pages:${view}'`})`,
            );

        // Real keys into the page. It keeps them, and nothing else does.
        const write = async (key: string) => {
            const at = JSON.parse(
                await evaluate(
                    `const { left, top } = ${frame}.getBoundingClientRect(); return JSON.stringify({ x: left + 200, y: top + 30 });`,
                ),
            );

            await page.click(at);
            await page.press(key);
        };

        await write("a");
        await see(`window.probe.draft === 'a'`);
        const boot = await evaluate("window.probe.boot");
        const held = `window.loads === 1 && window.probe.boot === ${boot} && window.page === ${frame}`;

        await evaluate(`window.page = ${frame}`);

        /** The page is the same one, still answers, and covers its place to the pixel. */
        const goesOn = async (draft: string, covers = true) => {
            await evaluate("window.probe = {}");
            await see(`${held} && window.probe.draft === '${draft}'`);

            if (covers) {
                await see(
                    `(() => { const [a, b] = [${frame}, ${has(".viewer-place")}].map((each) => each.getBoundingClientRect()); return a.width > 300 && ["left", "top", "width", "height"].every((side) => Math.abs(a[side] - b[side]) < 1); })()`,
                );
            }
        };

        // The person's choice changes under the open page.
        await choose("over");
        await see(`${has("#proof")}?.dataset.of === 'over'`);
        await goesOn("a");
        await write("b");
        await goesOn("ab");
        await choose("wrapped");
        await see(`${has("#proof > .viewer-head")} && ${has("#proof")}.dataset.of === 'wrapped'`);
        await goesOn("ab");

        for (const viewport of [
            VIEWPORTS.mobile,
            { width: 1280, height: 850, scale: 1, mobile: false },
        ]) {
            await page.setViewport(viewport);
            await goesOn("ab");
        }

        // In something that scrolls, the page moves with its place and is cut at the same edge. Hidden, it still runs.
        await choose("scrolled");
        await see(`${has("#proof")}?.dataset.of === 'scrolled'`);
        await goesOn("ab");
        await evaluate(`${has("#scroller")}.scrollTop = 150`);
        await goesOn("ab");
        await see(
            `(() => { const edge = ${has("#scroller")}.getBoundingClientRect(); const { left, bottom } = edge; return ${frame} === document.elementFromPoint(left + 100, bottom - 5) && ${frame} !== document.elementFromPoint(left + 100, bottom + 5); })()`,
        );
        await evaluate(`${has("#tab")}.style.display = 'none'`);
        await see(`getComputedStyle(${frame}).visibility === 'hidden'`);
        await goesOn("ab", false);

        // A view that throws, then Reset view, then none: the app's own viewer, around the same page.
        await evaluate(`window.fail = 'broken'`);
        await choose("broken");
        await see(
            `!${has("#proof, .viewer-own")} && ${has(".viewer-stage > .viewer-head + iframe")}`,
        );
        await see(`!${frame}.style.cssText && ${frame}.getBoundingClientRect().height > 700`);
        await goesOn("ab", false);
        await write("c");
        await goesOn("abc", false);
        await choose("wrapped");
        await goesOn("abc");
        await evaluate(`${has('[aria-label="Reset Artifact viewer view"]')}.focus()`);
        await page.press("Enter");
        await see(`!${has("#proof")}`);
        await goesOn("abc", false);

        // The same plugin, applied in chat while the page is open, then Undo.
        await evaluate(`(await import('/store.js')).actions.submit("Change my viewer")`);
        await see(`${has("#proof")} && ${has(".notice-action")}?.innerText === 'Undo'`);
        await goesOn("abc");
        await evaluate(`${has(".notice:not(.leaving):has(.notice-action)")}.click()`);
        await see(`!${has("#proof")}`);
        await goesOn("abc", false);

        // Another version is another page, and a deleted artifact has none.
        await choose("scrolled");
        await see(has("#proof"));
        await evaluate(
            `const select = ${has("#proof .viewer-head select")}; select.value = "2"; select.dispatchEvent(new Event("change", { bubbles: true }));`,
        );
        await see(
            `window.loads === 2 && window.probe.draft === '' && window.probe.boot !== ${boot} && new URL(${frame}.src).pathname.endsWith('/counter/2')`,
        );
        assert.equal(await evaluate("window.page.isConnected"), "false");
        await evaluate(
            `await (await import('/store.js')).api('c/${id}/artifacts/counter', undefined, { method: 'DELETE' })`,
        );
        await see(
            `!${has("iframe")} && ${has(".viewer-gone")}.innerText === 'This artifact was deleted.'`,
        );
    },
);

const LESSONS = `export default function setup({ contribute, h }) {
    const view = (id, data, body) => contribute("core:memory", { id, title: id, data, component: (props) => {
        if (window.fail === id) throw new Error("Lessons that fail");
        window.model = props.model;
        return h("div", { id: "proof", "data-of": id }, body(props));
    } });
    view("whole", { loading: true }, ({ model, actions, BuiltIn }) => model.loaded ? h(BuiltIn)
        : [h("p", { id: "calm" }, model.error ? "Not now" : "One moment"), model.error && h("button", { id: "again", onClick: () => actions.retry() }, "Again")]);
    view("late", undefined, ({ model }) => "Lessons: " + model.lessons.length);
}`;

test(
    "a view of Memory draws the wait and a failure, and the app draws a refusal",
    real,
    async (t) => {
        const folder = join(root, "data", "extensions");

        rmSync(join(root, "data"), { recursive: true, force: true });
        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, "lessons.ts"),
            `export default (_, web) => { web.client("lessons.js", { access: "owner" }); };`,
        );
        writeFileSync(join(folder, "lessons.js"), LESSONS);
        const { app, page, base, see } = await screenBrowser(t, scriptedModel());

        await app.setExtensionEnabled(owner(app), "memory.ts", true);
        await app.setExtensionEnabled(owner(app), "lessons.ts", true);
        const sessions: number[] = [];

        for (let count = 0; count < 5; count++) {
            sessions.push(Number(await newSession(app)));
        }

        const evaluate = (script: string) => page.evaluate(script);
        const has = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${sessions[0]}`,
        );
        await see(
            `${has(".composer textarea")} && (await import('/store-state.js')).featureOn('memory')`,
        );
        // The network in front of the real route: it waits, fails with a status, or lets the request through.
        await evaluate(`const real = window.fetch;
        window.answer = "wait";
        window.fetch = async (url, ...rest) => {
            if (!/\\/memory(\\?|$)/.test(String(url?.url ?? url)) || rest[0]?.method === "POST") return real(url, ...rest);
            while (window.answer === "wait") await new Promise((done) => setTimeout(done, 20));
            return typeof window.answer === "number"
                ? new Response(JSON.stringify({ error: "secret-reason" }), { status: window.answer, headers: { "content-type": "application/json" } })
                : real(url, ...rest);
        };`);

        // A session of its own each time: what was loaded for one is kept.
        const open = async (index: number, view: string | null, answer: string) => {
            // The outgoing view can still draw while the sheet closes. Reset its probe only after it is gone.
            await evaluate(`(await import('/store.js')).closeSheet()`);
            await see(`!${has(".sheet-host")}`);
            await evaluate(`window.answer = ${answer}; window.model = undefined;
            const { openSheet } = await import('/store.js');
            (await import('/view-choices.js')).setViewChoice('core:memory', ${view === null ? null : `'ext:lessons:${view}'`});
            openSheet({ type: 'memory', conversationId: ${sessions[index]}, draft: 'Run the tests' });`);
            await see(has(".sheet"));
        };

        const press = async (selector: string) => {
            await see(has(selector));
            await evaluate(`${has(selector)}.focus()`);
            await page.press("Enter");
        };

        // The wait, a failure and Again in the view. Then the lessons, where a real one is saved.
        await open(0, "whole", "'wait'");
        await see(
            `${has("#proof #calm")}?.innerText === 'One moment' && !${has(".loader, .lesson-add")}`,
        );
        assert.deepEqual(
            JSON.parse(
                await evaluate(
                    `const { loaded, project, scopes, lessons, waiting, canAdd } = window.model; return JSON.stringify([loaded, project, scopes, lessons, waiting, canAdd]);`,
                ),
            ),
            [false, null, [], [], [], false],
        );
        await evaluate("window.answer = 500");
        await see(`${has("#calm")}?.innerText === 'Not now' && !${has(".memory-error")}`);
        await evaluate("window.answer = 'real'");
        await press("#again");
        await see(
            `window.model.loaded && ${has("#proof .lesson-add textarea")}?.value === 'Run the tests'`,
        );
        await press("#proof .lesson-add .primary");
        await see(`${has("#proof .lesson-text")}?.innerText === 'Run the tests'`);

        // A refusal is the app's, also over a view that draws the wait.
        await open(1, "whole", "403");
        await see(
            `${has(".memory-error")}?.innerText.includes('secret-reason') && !${has("#proof")}`,
        );
        assert.notEqual(await evaluate("String(window.model?.error)"), "secret-reason");

        // A view that does not ask for the wait never says that there are no lessons before it knows.
        await open(2, "late", "'wait'");
        await see(
            `${has(".sheet-body .loader")}?.innerText.includes('Loading memories') && !${has("#proof")} && window.model === undefined`,
        );
        await evaluate("window.answer = 'real'");
        await see(`${has("#proof")}?.innerText.startsWith('Lessons: ')`);

        // The installed view waits and fails as before. One that throws in the wait leaves the installed one in place.
        await open(3, null, "500");
        await see(`${has(".memory-error button")}?.innerText === 'Retry'`);
        await evaluate("window.answer = 'real'");
        await press(".memory-error button");
        await see(has(".lesson-add"));
        await evaluate("window.fail = 'whole'");
        await open(4, "whole", "'wait'");
        await see(`${has(".sheet-body")}.innerText !== '' && !${has("#proof")}`);
        await evaluate("window.answer = 'real'");
        await see(`${has(".lesson-add textarea")}?.value === 'Run the tests' && !${has("#proof")}`);
        assert.equal(
            await evaluate(
                `(await import('/views.js')).viewOptions('core:memory').some((each) => each.id === 'ext:lessons:whole' && each.failed)`,
            ),
            "true",
        );
    },
);
