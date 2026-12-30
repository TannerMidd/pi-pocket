/** A module's own sheet with rows and private names. One author adds beside each row, another draws the whole of it. */
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { Connection } from "../src/server/browser/cdp.ts";

const folder = join(root, "data", "extensions");
const box = ".composer textarea";
const target = "screen:queue:sheet:queue";
const mark = '[data-layer="ext:marks:mark"]';
const area = '[data-area="layer:queue:sheet:queue/ext:marks:mark"]';

// The owner. What a job is called is private, and 2 of them have the same name.
const queueJs = `export const pocketApi = 2;
export default function setup({ sheet, launcher, html }) {
    const contract = {
        version: 1,
        model: { jobs: { list: { done: "flag" } } },
        actions: { finish: [{ row: "jobs" }], label: ["text", { row: "jobs" }] },
        parts: ["Draft", "job:<jobs>", "detail:<jobs>"],
        required: ["Draft", "job:<jobs>"],
        rows: "jobs",
    };
    const names = { a: "Lantern", b: "Harbor", c: "Lantern" };
    const use = ({ useDraft }) => {
        const [jobs, setJobs] = useDraft("jobs", [{ id: "a", done: false }, { id: "b", done: false }, { id: "c", done: false }]);
        const [text, setText] = useDraft("text", "");
        const [labels, setLabels] = useDraft("labels", {});
        window.dropRow = (id) => setJobs((list) => list.filter((each) => each.id !== id));
        return {
            model: { jobs },
            actions: {
                finish: (id) => {
                    (window.finished ??= []).push(id);
                    setJobs((list) => list.map((each) => (each.id === id ? { ...each, done: true } : each)));
                },
                label: (words, id) => setLabels((all) => ({ ...all, [id]: words })),
            },
            parts: {
                Draft: () => html\`<input id="job-draft" value=\${text} onInput=\${(event) => setText(event.currentTarget.value)} />\`,
                job: (id) => html\`<p class="job" data-job=\${id}>\${jobs.find((each) => each.id === id).done ? "Done: " : ""}\${names[id]}</p>\`,
                detail: (id) => html\`<small class="detail">\${labels[id] ?? "SECRET-" + id}</small>\`,
            },
            name: (id) => names[id],
        };
    };
    sheet({ id: "queue", title: "Queue", draftVersion: "1", screen: { ...contract, use },
        component: ({ screen }) => html\`<div id="stock">\${screen.parts.Draft()}
            <div id="jobs">\${screen.model.jobs.map(({ id }) => html\`<\${screen.Row} key=\${id} id=\${id}>
                <div class="own">\${screen.parts.job(id)}\${screen.parts.detail(id)}</div><//>\`)}</div></div>\` });
    launcher({ id: "open", label: "Open the queue", sheet: "queue" });
}`;

// The second author: beside each row, and 1 more that stays below. The third layer names no contract.
const marksJs = `export const pocketApi = 2;
export default function setup({ layer, h, useState }) {
    const screens = ["${target}"], contracts = { "${target}": 1 };
    const hear = (props) => (window.heard ??= new Set()).add(JSON.stringify([props.row, props.model, Object.keys(props)]));
    layer({ id: "mark", title: "Marks", place: "row", screens, contracts, component(props) {
        const { row, model, actions, RowName } = props;
        hear(props);
        const button = (kind, run) => h("button", { class: "button small " + kind, "data-row": row.id, onClick: (event) => {
            window.heard.add(event.currentTarget.outerHTML + event.currentTarget.innerText);
            run();
        } }, kind + " ", RowName && h(RowName));
        const other = model.jobs.find((each) => each.id !== row.id)?.id;
        window.kept ??= actions;
        return [button("finish", () => actions.finish(row.id)), button("label", () => actions.label("PLAIN", row.id)),
            button("wrong", () => actions.label("WRONG", other))];
    } });
    layer({ id: "side", title: "Side", place: "below", screens, contracts, component(props) {
        const [text, setText] = useState("");
        hear(props);
        return h("input", { id: "side", value: text, onInput: (event) => setText(event.currentTarget.value) });
    } });
    layer({ id: "thin", title: "Thin", place: "row", screens, component: () => { window.thin = true; return "Thin"; } });
}`;

// The third author draws the sheet again from the owner's parts, the last job first.
const boardJs = `export const pocketApi = 2;
export default function setup({ contribute, h }) {
    contribute("${target}", { id: "board", title: "Board", contract: 1, component({ model, actions, parts, RowName }) {
        (window.heard ??= new Set()).add(JSON.stringify([model, Object.keys(parts)]));
        const next = model.jobs.find((each) => !each.done);
        return h("div", { id: "board" }, h("div", { id: "cards" }, [...model.jobs].reverse().map(({ id }) =>
            h("section", { key: id, class: "card" }, h(parts["job:" + id]), h(parts["detail:" + id])))),
            h("button", { id: "next", onClick: () => actions.finish(next.id) }, "Next: ", next && h(RowName, { row: next.id })),
            h(parts.Draft));
    } });
}`;

// The person's own rule. It names the sheet by its address, and opens it with nothing in hand.
const linksJs = `export const pocketApi = 2;
export default function setup({ contribute }) {
    contribute("screen:core:panel:launcher", { id: "queue", title: "Queue from Find",
        data: { bindings: [{ from: "core:find", to: "${target}", when: { surface: "launcher" } }] } });
}`;

after(cleanUp);

/** What a screen reader gets: the only way to words that no element has. It asks the browser, not the page. */
function reader() {
    const real = Connection.prototype.send;
    let last: { connection: Connection; session: string } | undefined;

    Connection.prototype.send = function (method, params, session, timeout) {
        if (session !== undefined && method === "Runtime.evaluate") {
            last = { connection: this, session };
        }

        return real.call(this, method, params, session, timeout);
    };

    const ask = (method: string, params = {}) =>
        real.call(last!.connection, method, params, last!.session);

    return {
        stop: () => (Connection.prototype.send = real),
        async name(selector: string): Promise<string> {
            const { result } = await ask("Runtime.evaluate", {
                expression: `document.querySelector(${JSON.stringify(selector)})`,
            });
            const { nodes } = await ask("Accessibility.getPartialAXTree", {
                objectId: result.objectId,
                fetchRelatives: false,
            });

            return String(nodes[0]?.name?.value ?? "");
        },
    };
}

test("additions stand beside a module's own rows, in its body and in another author's", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });

    const edit = (name: string, js: string) => writeFileSync(join(folder, `${name}.js`), js);

    for (const [name, js] of [
        ["queue", queueJs],
        ["marks", marksJs],
        ["board", boardJs],
        ["links", linksJs],
    ] as const) {
        edit(name, js);
        writeFileSync(
            join(folder, `${name}.ts`),
            `/** ${name}. */\nexport default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
    }

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        return role === "user"
            ? fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: `${text.split(" ")[1]}.ts`,
                          summary: text,
                      }),
                  ],
                  { stopReason: "toolUse" },
              )
            : fauxAssistantMessage("Ready.");
    });
    const heard = reader();

    t.after(heard.stop);

    const { app, id, page, base, see, type, open } = await screenBrowser(t, model);

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').click()`);
    };

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(
            `document.querySelector('${selector}').scrollIntoView({ block: 'center' })`,
        );
        await see(
            `document.querySelector('${selector}').closest('section.sheet')?.getAnimations().every(x => x.playState === 'finished') ?? true`,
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
        if (process.env.ROWS_SHOTS) {
            writeFileSync(
                join(process.env.ROWS_SHOTS, `${name}.jpg`),
                Buffer.from((await page.screenshot()).data, "base64"),
            );
        }
    };

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    const queue = async () => {
        await open("Open the queue");
        await see("document.querySelector('.sheet-host #job-draft')");
        // Do not tap a field as it slides into position.
        await see(
            "document.querySelector('section.sheet').getAnimations().every(x => x.playState === 'finished')",
        );
    };

    /** The person's choice of who draws the sheet, while it is open. */
    const view = (value: string | null) =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoice('${target}', ${JSON.stringify(value)})`,
        );

    /** The rows that `mark` stands beside, in the order of the page: each has 1. */
    const beside = (inside: string, rows: string) =>
        see(
            `[...document.querySelectorAll('${inside} ${mark} .finish')].map(x => x.dataset.row).join('') === '${rows}' && document.querySelectorAll('${mark}').length === ${rows.length}`,
        );

    const says = async (selector: string, text: string) => {
        let got = "";

        await until(async () => (got = await heard.name(selector)) === text, `“${text}”`).catch(
            () => assert.equal(got, text),
        );
    };

    const go = (kind: string, row: string) => `${mark} .${kind}[data-row="${row}"]`;
    const finished = () => page.evaluate("(window.finished ?? []).join()");

    /** The owner's field has the keyboard and its caret, and the layer below is the same node. */
    const kept = async (inside: string) => {
        let got = "";

        await until(async () => {
            got =
                await page.evaluate(`(() => { const field = document.querySelector('${inside} #job-draft');
                return field && [document.activeElement === field, field.value, field.selectionStart, field.selectionEnd,
                    field.selectionDirection, document.querySelector('#side') === side, side.value].join(); })()`);

            return got === "true,Call them,1,4,backward,true,mine";
        }, inside).catch(() => assert.equal(got, "true,Call them,1,4,backward,true,mine"));
    };

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await choose("queue");
    await choose("marks");

    // The owner's body, with `screen.Row`. The names are the app's to say: equal ones have their position.
    await queue();
    await beside("#stock .own + .row-extra", "abc");
    await says(go("finish", "b"), "finish Harbor");
    await says(go("finish", "c"), "finish Lantern · 3");
    await shot("own-body");

    // A real press, for the row beside it. A row that is the second value of an action counts as one, a text does not.
    await press(go("finish", "b"));
    await see("document.querySelector('#stock [data-job=b]').innerText.startsWith('Done')");
    await press(go("label", "a"));
    await see("document.querySelector('#stock .detail').innerText === 'PLAIN'");
    await press(go("wrong", "b"));
    await page.evaluate("kept.finish('a')");
    await see("!document.querySelector('#stock').innerText.includes('WRONG')");
    assert.equal(await finished(), "b");

    // The other author's view comes and goes while the person writes in the owner's field.
    await close();
    await choose("board");
    await queue();
    await see("document.querySelector('#board')");
    // 1 for each job, in the view's order, with the job and not with its detail.
    await beside("#cards .row-box > .job + .row-extra", "cba");
    await says("#next", "Next: Lantern · 1");
    await page.type({ selector: "#side" }, "mine");
    await page.type({ selector: "#job-draft" }, "Call them");
    await page.evaluate(`window.side = document.querySelector('#side');
        document.querySelector('#job-draft').focus();
        document.querySelector('#job-draft').setSelectionRange(1, 4, 'backward')`);
    await kept("#board");
    await view(null);
    await kept("#stock");
    await beside("#stock .own + .row-extra", "abc");
    await view("ext:board:board");
    await kept("#board");
    await beside("#cards .row-box > .job + .row-extra", "cba");
    await shot("view");
    await press(go("finish", "c"));
    await see("document.querySelector('#board [data-job=c]').innerText.startsWith('Done')");
    await press("#next");
    await until(async () => (await finished()) === "b,c,a", "the view's own button");
    // A row goes with what is beside it, and the others stay.
    await page.evaluate("dropRow('a')");
    await beside("#cards .row-box > .job + .row-extra", "cb");
    await close();

    // Off in Layout: this one alone goes. The next opening starts with all of the owner's rows.
    await open("Appearance");
    await click(".appearance-tabs button:nth-child(2)");
    await click(`${area} .layout-area-head`);
    await see(`document.querySelector('${area} .layout-state').innerText === 'On'`);
    assert.equal(
        await page.evaluate(`document.querySelectorAll('[data-area*="ext:marks:thin"]').length`),
        "0",
        "with no contract there is no place for it",
    );
    await press(`${area} .layout-choice:nth-child(1)`);
    await see(`!document.querySelector('${area} .layout-state').innerText`);
    await close();
    await queue();
    await see(
        `document.querySelector('#board') && document.querySelector('#side') && !document.querySelector('.row-extra')`,
    );
    await close();
    await open("Appearance");
    await click(".appearance-tabs button:nth-child(2)");
    await click(`${area} .layout-area-head`);
    await press(`${area} .layout-choice:nth-child(2)`);
    await see(`document.querySelector('${area} .layout-state').innerText === 'On'`);
    await close();

    // A command that the person leads here opens the same sheet, with all that is theirs on it.
    await choose("links");
    await page.press(
        (await page.evaluate("/Mac/.test(navigator.platform)")) === "true" ? "Meta+k" : "Control+k",
    );
    await type(".launcher input", ">Find in this session");
    await see(
        "document.querySelector('.launcher-item.on')?.ariaLabel.includes('Find in this session → Queue (queue)')",
    );
    await page.press("Enter");
    await beside("#cards .row-box > .job + .row-extra", "cba");
    await press(go("finish", "b"));
    await until(async () => (await finished()) === "b,c,a,b", "the action of that opening");

    // A name that the owner cannot give is not the add-on's failure: it stays, and says nothing.
    edit(
        "queue",
        queueJs.replace("name: (id) => names[id]", "name: () => { throw new Error('x'); }"),
    );
    await says(go("finish", "b"), "finish");
    await beside("#cards .row-box > .job + .row-extra", "cba");
    // The owner passes on a private field, or has another version: no row data goes to anyone.
    const gone = "document.querySelector('#stock') && !document.querySelector('.screen-layer')";

    edit(
        "queue",
        queueJs.replace(
            "model: { jobs },",
            "model: { jobs: jobs.map((each) => ({ ...each, name: names[each.id] })) },",
        ),
    );
    await see(gone);
    edit("queue", queueJs);
    await beside("#cards .row-box > .job + .row-extra", "cba");
    edit("queue", queueJs.replace("version: 1", "version: 2"));
    await see(gone);
    await see(
        "[...document.querySelectorAll('.notice')].some((each) => each.innerText.includes('it is made for version 1 of this screen, which has version 2'))",
    );

    const told = await page.evaluate("[...heard].join()");

    assert.doesNotMatch(told, /Lantern|Harbor|SECRET|Call them/);
    assert.match(told, /row-name/);
    assert.equal(await page.evaluate("String(window.thin)"), "undefined");
});
