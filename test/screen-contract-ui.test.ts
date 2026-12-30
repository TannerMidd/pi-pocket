/** Two modules publish 2 different screens. 2 others change and extend them, by the published contracts alone. */
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const folder = join(root, "data", "extensions");
const box = ".composer textarea";

// The first owner: a page with a form and rows. Its notes and its error words are private.
const tasksJs = `export const pocketApi = 2;
export default function setup({ page, launcher, html, useState }) {
    const contract = {
        version: 1,
        model: { shown: { one: ["all", "open"] }, tasks: { list: { title: "text", done: "flag" } } },
        actions: { toggle: [{ row: "tasks" }], add: ["text"], show: [{ one: ["all", "open"] }], fail: [] },
        parts: ["Field", "note:<tasks>"],
        required: ["Field"],
    };
    const use = ({ useDraft }) => {
        const [tasks, setTasks] = useDraft("tasks", [
            { id: "a", title: "Write", done: true, note: "NOTE-A" },
            { id: "b", title: "Check", done: false, note: "NOTE-B" },
            { id: "c", title: "Send", done: false, note: "NOTE-C" },
        ]);
        const [text, setText] = useDraft("text", "");
        const [shown, setShown] = useState("all");
        const rows = tasks.filter((each) => shown === "all" || !each.done);
        window.drop = () => setTasks((list) => list.filter(({ id }) => id !== "c"));
        return {
            model: { shown, tasks: rows.map(({ id, title, done }) => ({ id, title, done })) },
            actions: {
                toggle: (...args) => {
                    (window.toggled ??= []).push(args);
                    setTasks((list) => list.map((each) => (each.id === args[0] ? { ...each, done: !each.done } : each)));
                    return "PRIVATE-RESULT";
                },
                add: (title) => setTasks((list) => [...list, { id: "n" + list.length, title, done: false, note: "" }]),
                show: setShown,
                fail: () => { throw new Error("PRIVATE-WORDS"); },
            },
            parts: {
                Field: () => html\`<input id="task-field" value=\${text} onInput=\${(event) => setText(event.currentTarget.value)} />\`,
                note: (id) => html\`<small class="note">\${tasks.find((each) => each.id === id)?.note}</small>\`,
            },
            secret: "PRIVATE-STATE",
        };
    };
    page({ id: "tasks", title: "Tasks", draftVersion: "1", screen: { ...contract, use },
        component: ({ screen }) => html\`<div id="stock">\${screen.parts.Field()}
            \${screen.model.tasks.map((each) => html\`<p key=\${each.id}>\${each.done ? "x" : "-"} \${each.title} \${screen.parts.note(each.id)}</p>\`)}</div>\` });
    launcher({ id: "open", label: "Open the tasks", page: "tasks" });
}`;

// The second owner: a panel with a clock and presets. Another shape, other names, nothing shared.
const timerJs = `export const pocketApi = 2;
export default function setup({ panel, launcher, html, useState }) {
    const use = () => {
        const [left, setLeft] = useState(0);
        const presets = [{ id: "tea", label: "Tea", seconds: 180 }, { id: "egg", label: "Egg", seconds: 420 }];
        return {
            model: { left, presets },
            // Stop is there only while it runs.
            actions: { start: (id) => setLeft(presets.find((each) => each.id === id).seconds), stop: left ? () => setLeft(0) : null },
            parts: { Clock: () => html\`<output id="clock">\${left}</output>\` },
        };
    };
    panel({ id: "timer", title: "Timer", screen: {
        version: 3,
        model: { left: "number", presets: { list: { label: "text", seconds: "number" } } },
        actions: { start: [{ row: "presets" }], stop: [] },
        parts: ["Clock"], use,
    }, component: ({ screen }) => screen.parts.Clock() });
    launcher({ id: "open", label: "Open the timer", panel: "timer" });
}`;

// Another author replaces the core of the first screen: open work first, and 1 button for the next task.
const lensJs = `export const pocketApi = 2;
export default function setup({ contribute, h }) {
    contribute("screen:tasks:page:tasks", { id: "next", title: "Next task", contract: 1,
        component(props) {
            const { model, actions, parts } = props;
            window.given = { keys: Object.keys(props).sort(), model, actions: Object.keys(actions).sort(), parts: Object.keys(parts).sort() };
            window.lens = actions;
            window.read = props.pocket.screen(props.slot);
            window.renders = [...(window.renders ?? []), 1];
            const next = model.tasks.find((each) => !each.done);
            return h("div", { id: "lens" }, h(parts.Field),
                h("button", { id: "next", onClick: () => { window.back = actions.toggle(next?.id ?? "a", "extra"); } }, "Finish " + (next?.title ?? "nothing")),
                h("button", { id: "stale", onClick: () => actions.toggle("c") }, "Stale"),
                h("button", { id: "wrong", onClick: () => actions.add({ title: "x" }) }, "Wrong"),
                h("button", { id: "fail", onClick: () => { try { window.back = actions.fail(); } catch (error) { window.back = error.message; } } }, "Fail"),
                h("button", { id: "twice", onClick: () => { actions.toggle("a"); actions.toggle("b"); } }, "Twice"),
                h("ul", null, [...model.tasks].sort((a, b) => a.done - b.done).map((each) => h("li", { key: each.id }, each.title))));
        } });
}`;

// A third adds to both screens at once. It also wraps the first with no contract, as an add-on from before would.
const gaugeJs = `export const pocketApi = 2;
export default function setup({ layer, contribute, h, useState }) {
    layer({ id: "bar", title: "Progress", place: "above",
        screens: ["screen:tasks:page:tasks", "screen:timer:panel:timer"],
        contracts: { "screen:tasks:page:tasks": 1, "screen:timer:panel:timer": 3 },
        component({ model, actions, slot }) {
            const [text, setText] = useState("");
            const { tasks, presets, left } = model;
            return h("div", { id: "gauge" }, h("input", { id: "mine", value: text, onInput: (event) => setText(event.currentTarget.value) }),
                h("b", null, tasks ? tasks.filter((each) => each.done).length + " of " + tasks.length : left + " s"),
                presets && h("button", { id: "go", onClick: () => (actions.stop ?? (() => actions.start(presets[1].id)))() }, actions.stop ? "Stop" : "Start " + presets[1].label));
        } });
    contribute("screen:tasks:page:tasks", { id: "old", title: "Old frame", component(props) {
        window.old = { model: props.model, actions: Object.keys(props.actions), parts: Object.keys(props.parts) };
        return h("div", { id: "old" }, h(props.BuiltIn));
    } });
}`;

after(cleanUp);

test("others replace and extend 2 plugin screens by their contracts alone", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    const edit = (name: string, js: string) => writeFileSync(join(folder, `${name}.js`), js);

    for (const [name, js] of [
        ["tasks", tasksJs],
        ["timer", timerJs],
        ["lens", lensJs],
        ["gauge", gaugeJs],
    ] as const) {
        edit(name, js);
        writeFileSync(
            join(folder, `${name}.ts`),
            `/** ${name}. */\nexport default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
    }

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        return fauxAssistantMessage(
            [
                fauxToolCall("apply_customization", {
                    kind: "extension",
                    file: `${text.split(" ")[1]}.ts`,
                    summary: text,
                }),
            ],
            { stopReason: "toolUse" },
        );
    });
    const { app, id, page, base, see, type, open } = await screenBrowser(t, model);

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').click()`);
    };

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await see(
            `document.querySelector('${selector}').closest('section')?.getAnimations().every(x => x.playState === 'finished')`,
        );
        assert.equal((await page.click({ selector })).covered, undefined);
    };

    const choose = async (name: string) => {
        await type(box, `Show ${name}`);
        await click(".send-button.ready");
        await see(`document.querySelector('.approval')?.innerText.includes('Turn on ${name}.ts?')`);
        await click(".approval .primary");
        await until(() => !app.isBusy(id), "owner approval");
        await see(`document.querySelector('.notice:not(.leaving)')?.innerText.includes(' is on')`);
    };

    const shot = async (name: string) => {
        if (process.env.CONTRACT_SHOTS) {
            writeFileSync(
                join(process.env.CONTRACT_SHOTS, `${name}.jpg`),
                Buffer.from((await page.screenshot()).data, "base64"),
            );
        }
    };

    const value = async (script: string) => JSON.parse(await page.evaluate(script)) as unknown;
    const noticed = (text: string) =>
        see(
            `[...document.querySelectorAll('.notice')].some((each) => each.innerText.includes(${JSON.stringify(text)}))`,
        );
    const progress = (text: string) =>
        see(`document.querySelector('#gauge b')?.innerText === '${text}'`);
    /** The caret of the owner's field, and the node and words of the third author's. */
    const hold = () =>
        page.evaluate(`window.mine = document.querySelector('#mine');
            document.querySelector('#task-field').focus();
            document.querySelector('#task-field').setSelectionRange(1, 3, 'backward')`);
    const kept = (inside: string) =>
        see(`(() => { const field = document.querySelector('${inside} #task-field');
            return field && document.activeElement === field && field.value === 'Buy milk' && field.selectionStart === 1 &&
                field.selectionEnd === 3 && field.selectionDirection === 'backward' &&
                document.querySelector('#mine') === mine && mine.value === 'side'; })()`);

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);

    // The owners alone. Nothing of theirs goes anywhere yet.
    for (const name of ["tasks", "timer"]) {
        await choose(name);
    }

    await open("Open the tasks");
    await see(
        `document.querySelectorAll('#stock p').length === 3 && !document.querySelector('.sheet-reset')`,
    );
    await page.press("Escape");

    for (const name of ["gauge", "lens"]) {
        await choose(name);
    }

    // The view of 1 author and the layer of another, on the real state of the third.
    await open("Open the tasks");
    await see(
        "document.querySelector('#lens') && document.querySelector('.ext-page .sheet-reset')",
    );
    await progress("1 of 3");
    await see(
        "[...document.querySelectorAll('#lens li')].map(x => x.innerText).join() === 'Check,Send,Write'",
    );
    assert.deepEqual(await value("JSON.stringify(window.given)"), {
        keys: ["BuiltIn", "actions", "model", "parts", "pocket", "slot"],
        model: {
            module: "tasks",
            kind: "page",
            id: "tasks",
            title: "Tasks",
            conversationId: id,
            shown: "all",
            tasks: [
                { id: "a", position: 1, title: "Write", done: true },
                { id: "b", position: 2, title: "Check", done: false },
                { id: "c", position: 3, title: "Send", done: false },
            ],
        },
        actions: ["add", "close", "fail", "show", "toggle"],
        parts: ["Field", "note:a", "note:b", "note:c"],
    });

    // What anyone can look up is the declaration, without the owner's hook.
    assert.deepEqual(
        await value(
            "JSON.stringify([read.version, read.actions.toggle, Object.keys(read).includes('use'), Object.isFrozen(read)])",
        ),
        [1, [{ row: "tasks" }], false, true],
    );

    // A press works, once, with what the contract says. Its result stays with the owner of the screen.
    await press("#next");
    await progress("2 of 3");
    assert.deepEqual(await value("JSON.stringify([toggled, window.back ?? null])"), [
        [["b"]],
        null,
    ]);
    await press("#twice");
    await progress("1 of 3");
    await page.evaluate("lens.toggle('b'); document.querySelector('#next').click()");
    await press("#wrong");
    await press("#fail");
    await noticed("tasks: Tasks: PRIVATE-WORDS");
    assert.deepEqual(await value("JSON.stringify([toggled.length, window.back ?? null])"), [
        2,
        null,
    ]);
    await see("!document.querySelector('#lens').innerText.includes('NOTE-')");
    // A row that went since: its id does nothing.
    await page.evaluate("drop()");
    await see("document.querySelectorAll('#lens li').length === 2");
    await press("#stale");
    assert.equal(await value("toggled.length"), 2);

    // The view changes, breaks and comes back under a person who types. So does the owner's module.
    await page.type({ selector: "#mine" }, "side");
    await page.type({ selector: "#task-field" }, "Buy milk");
    await hold();
    await shot("tasks-changed");
    edit("lens", lensJs.replace('"Finish "', '"Do "'));
    await see("document.querySelector('#next')?.innerText.startsWith('Do ')");
    await kept("#lens");
    edit("lens", lensJs.replace("window.lens = actions;", "throw new Error('broken');"));
    await kept("#stock");
    edit("lens", lensJs);
    await kept("#lens");
    edit("tasks", tasksJs.replace('done: "flag" } } },', 'done: "flag" } } },  '));
    await see("document.querySelector('#lens')");
    await kept("#lens");
    await progress("1 of 2");

    // A version that breaks add-ons: the owner's own drawing, and words that name both versions.
    const second = tasksJs.replace("version: 1", "version: 2");

    edit("tasks", second);
    await see("document.querySelector('#stock') && !document.querySelector('#gauge')");
    await noticed("it is made for version 1 of this screen, which has version 2");
    await until(
        () =>
            /"problem": "registration",\s+"part": "layer"/.test(
                readFileSync(join(folder, ".status.json"), "utf8"),
            ),
        "the author hears of it",
    );
    // One that does not.
    edit("tasks", tasksJs.replace("version: 1", "version: 2, accepts: [1]"));
    await see("document.querySelector('#lens') && document.querySelector('#gauge')");

    // The owner passes on its whole rows by mistake: they go nowhere, and its own screen works.
    edit(
        "tasks",
        tasksJs.replace("({ id, title, done }) => ({ id, title, done })", "(each) => each"),
    );
    await see("document.querySelector('#stock .note') && !document.querySelector('#gauge')");
    await noticed("model.tasks[0] has note, which its contract does not declare");
    assert.doesNotMatch(await page.evaluate("JSON.stringify(window.given)"), /"note"|NOTE-/);
    edit("tasks", tasksJs);
    await see("document.querySelector('#lens') && document.querySelector('#gauge')");

    // A part of the owner's that fails is not the view's failure. A `use` that fails leaves the app's frame, and its save mends it.
    const partJs = tasksJs
        .replace(
            "note: (id) =>",
            "note: (id) => { throw new Error('broken note'); }, unused: (id) =>",
        )
        .replace('"note:<tasks>"', '"note:<tasks>", "unused:<tasks>"');

    edit("tasks", partJs);
    edit("lens", lensJs.replace('h("ul"', 'h(parts["note:a"]), h("ul"'));
    await see(
        "document.querySelector('#lens .error-box')?.innerText.includes('broken note') && document.querySelector('#lens ul')",
    );
    edit("lens", lensJs);
    edit(
        "tasks",
        tasksJs.replace(
            "const [text, setText]",
            "throw new Error('broken use'); const [text, setText]",
        ),
    );
    await see(
        "document.querySelector('.ext-page .error-box')?.innerText.includes('broken use') && !document.querySelector('#gauge') && document.querySelector('.ext-page .sheet-reset')",
    );
    edit("tasks", tasksJs);
    await see(
        "document.querySelector('#lens') && document.querySelector('#gauge') && !document.querySelector('.ext-page .error-box')",
    );

    // The app's own frame gives the screen back.
    await press(".ext-page .sheet-reset");
    await see(
        "document.querySelector('#stock') && !document.querySelector('#gauge') && !document.querySelector('.sheet-reset')",
    );
    await see("document.querySelector('#task-field').value === 'Buy milk'");
    await shot("tasks-reset");

    // An add-on with no contract gets what it always did.
    await page.evaluate(
        `(await import('/view-choices.js')).setViewChoice('screen:tasks:page:tasks', 'ext:gauge:old')`,
    );
    await see("document.querySelector('#old #stock')");
    assert.deepEqual(await value("JSON.stringify(window.old)"), {
        model: { module: "tasks", kind: "page", id: "tasks", title: "Tasks", conversationId: id },
        actions: ["close"],
        parts: [],
    });
    await page.press("Escape");

    // The same layer on the other owner's panel, still chosen there. An action that is not there now is missing.
    await open("Open the timer");
    await progress("0 s");
    await press("#go");
    await progress("420 s");
    await shot("timer-layer");
    await see(
        "document.querySelector('#clock').innerText === '420' && document.querySelector('#go').innerText === 'Stop'",
    );
    await press("#go");
    await progress("0 s");
    assert.deepEqual(
        await value(
            `JSON.stringify((await import('/extension-ui.js')).screenChoices()["layer:timer:panel:timer/ext:gauge:bar"])`,
        ),
        "timer: Timer: Progress",
    );
    await see("document.querySelector('.ext-panel .sheet-reset')");
});
