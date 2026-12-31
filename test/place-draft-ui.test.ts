/** Keep unsaved fields across replacements, but never across access, role or place boundaries. */
import { cleanUp, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const folder = join(root, "data", "extensions");
const target = "screen:queue:sheet:queue";

const server = (name: string, version: string) =>
    `/** ${name} ${version}. */\nexport default (_, web) => { web.client("${name}.js", { access: "view" }); };`;

/** A field that keeps its words when it gets the hook. It says which setup it is of. */
const field = `let setup = (window.setups = (window.setups ?? 0) + 1);
    const { h, useRef, useState } = pocket;
    const Field = ({ id, useDraft = (_, initial) => useState(initial) }) => {
        const ref = useRef(null);
        const [words, change] = useDraft("words", "", ref);
        (window.setters ??= {})[id] = change;
        return h("input", { id, ref, "aria-label": id, "data-setup": setup, value: words,
            onInput: (event) => change(event.currentTarget.value) });
    };`;

const shell = ({
    wait = "",
    draw = "",
    shape = "1",
    asks = true,
} = {}) => `export default async function (pocket) {
    ${field}
    ${wait}
    const draftVersion = ${asks ? `"${shape}"` : "undefined"};
    pocket.contribute("workspace", { id: "desk", title: "Desk", draftVersion, component({ BuiltIn, useDraft }) {
        ${draw}
        window.asked = Boolean(useDraft);
        return [h("div", { style: "display:flex;gap:4px" }, h(Field, { id: "desk", useDraft }), h(Field, { id: "plain" })),
            h(BuiltIn)];
    } });
    pocket.contribute("conversation", { id: "talk", title: "Talk", draftVersion, component: ({ BuiltIn, useDraft }) =>
        [h(Field, { id: "talk", useDraft }), h(BuiltIn)] });
    window.go = (id) => pocket.openConversation(id);
}`;

const queue = `export default function (pocket) {
    window.queues = (window.queues ?? 0) + 1;
    const { h } = pocket;
    const use = ({ useDraft }) => {
        const [jobs, set] = useDraft("jobs", ["a", "b", "c"]);
        window.setJobs = set;
        return { model: { jobs: jobs.map((id) => ({ id })) }, actions: {},
            parts: { job: (id) => h("p", {}, "Job " + id) } };
    };
    pocket.sheet({ id: "queue", title: "Queue", draftVersion: "1",
        screen: { version: 1, model: { jobs: { list: {} } }, parts: ["job:<jobs>"], required: ["job:<jobs>"],
            rows: "jobs", use },
        component: ({ screen }) => h("div", { id: "jobs" }, screen.model.jobs.map(({ id }) =>
            h(screen.Row, { key: id, id }, screen.parts.job(id)))) });
    window.openQueue = () => pocket.openSheet("queue");
}`;

const marks = ({ wait = "" } = {}) => `export default async function (pocket) {
    ${field}
    ${wait}
    const screens = ["${target}"], contracts = { "${target}": 1 };
    pocket.layer({ id: "row", title: "Row", place: "row", screens, contracts, draftVersion: "1",
        component: ({ row, useDraft }) => h(Field, { id: "row-" + row.id, useDraft }) });
    pocket.layer({ id: "side", title: "Side", place: "above", screens, draftVersion: "1",
        component: ({ useDraft }) => h(Field, { id: "side", useDraft }) });
    pocket.layer({ id: "loose", title: "Loose", place: "below", screens,
        component: ({ useDraft }) => h(Field, { id: "loose", useDraft }) });
}`;

// A third author draws the whole sheet, from its rows, with a field of its own.
const board = `export default function (pocket) {
    ${field}
    pocket.contribute("${target}", { id: "board", title: "Board", contract: 1, draftVersion: "1",
        component: ({ model, parts, useDraft }) => h("div", { id: "board" }, h(Field, { id: "note", useDraft }),
            model.jobs.map(({ id }) => h("section", { key: id }, h(parts["job:" + id])))) });
}`;

after(cleanUp);

const read = async (page: BrowserPage, value: string) =>
    JSON.parse((await page.evaluate(`return JSON.stringify(${value}) ?? "null"`)) as string);

/** The words of each field, and the one with the keyboard and its selection. */
const words = (page: BrowserPage, ids: string[]) =>
    read(
        page,
        `(() => { const at = document.activeElement; return [Object.fromEntries(${JSON.stringify(ids)}.map((id) =>
            [id, document.getElementById(id)?.value ?? null])),
            at.id ? [at.id, at.selectionStart, at.selectionEnd, at.selectionDirection] : at.tagName]; })()`,
    );

/** The page through the typed helper, so that its `useDraft` is Pocket's own. */
const version = (
    name: string,
    broken = "",
) => `import { definePage, sections } from "./app-parts.js";
export default function setup(pocket) {
    ${broken}
    const links = definePage(pocket, {
        id: "list", title: "Inbox", draftVersion: "1", codec: sections("all", "unread"),
        component({ route, close, useDraft }) {
            const field = pocket.useRef(null);
            const [words, change] = useDraft("words", "", field);
            window.closers = [...(window.closers ?? []), close];
            return pocket.html\`<p id="shown">${name}:\${route.value}</p>
                <a id="unread" href=\${route.href("unread")}>Unread</a>
                <input ref=\${field} aria-label="Words" value=\${words} onInput=\${(e) => change(e.currentTarget.value)} />\`;
        },
    });
    window.openInbox = () => links.go("all");
}`;

/** The same page with no address. */
const transient = `export default function setup(pocket) {
    pocket.page({ id: "list", title: "Inbox", draftVersion: "1", component: () => "No address" });
}`;

const client = `export default function setup(pocket) {
    const { h, useRef } = pocket;
    function Panel({useDraft, close}) {
        const ref = useRef(null);
        const [text, set] = useDraft("note", "", ref);
        return h("div", {}, [
            h("input", {ref, placeholder:"Name", value:text, onInput:event => set(event.target.value)}),
            h("button", {onClick:close}, "Done")
        ]);
    }
    pocket.panel({id:"example", title:"Notes", draftVersion:"1", component:Panel});
    window.notes = () => pocket.openPanel("example");
    window.go = id => pocket.openConversation(id);
}`;

const ownClient = `export default function setup(pocket) {
    const { h, useRef } = pocket;
    function Panel({ useDraft, close, beside, leaving }) {
        pocket.useBack(!beside && !leaving, close);
        const field = useRef(null);
        const list = useRef(null);
        const [value, change] = useDraft("note", "", field);
        useDraft("list", null, list);
        useDraft("outside", null, { current: window.decoy });
        return h("section", {
            "data-dock":"", class:"own-notes" + (leaving ? " leaving" : ""),
            tabIndex:-1, inert:leaving, role:beside ? null : "dialog",
            "aria-modal":beside ? null : "true", "aria-label":"Notes"
        }, [
            h("input", {ref:field, placeholder:"Edit", value, onInput:e => change(e.target.value)}),
            h("button", {onClick:close}, "Done"),
            h("div", {ref:list, style:"height:70px;overflow:auto"}, h("div", {style:"height:500px"}, "Details"))
        ]);
    }
    pocket.panel({id:"example", title:"Notes", frame:"own", draftVersion:"1", component:Panel});
    window.notes = () => pocket.openPanel("example");
    window.go = id => pocket.openConversation(id);
}`;

async function start(t: TestContext, modules: Record<string, string>) {
    mkdirSync(folder, { recursive: true });

    for (const [name, text] of Object.entries(modules)) {
        writeFileSync(join(folder, `${name}.ts`), server(name, "one"));
        writeFileSync(join(folder, `${name}.js`), text);
    }

    mkdirSync(join(folder, "inbox"), { recursive: true });
    copyFileSync(
        new URL("../contrib/app-parts/app-parts.js", import.meta.url),
        join(folder, "inbox", "app-parts.js"),
    );
    writeFileSync(join(folder, "inbox", "index.js"), version("one"));
    writeFileSync(
        join(folder, "inbox.ts"),
        `export default (_, web) => { web.client("inbox", { access: "owner" }); };`,
    );
    const got = await screenBrowser(t, scriptedModel());
    const { app, id, base, page, see } = got;

    for (const name of [...Object.keys(modules), "inbox"]) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    }

    const reload = async () => {
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await see(`document.querySelector('.composer textarea')`);
    };

    const choose = (choices: Record<string, string | null>) =>
        page.evaluate(`(await import("/view-choices.js")).chooseViews(${JSON.stringify(choices)})`);

    /** Type in each, then select backward in the last: from 4 to 1. */
    const write = async (ids: string[]) => {
        for (const each of ids) {
            await until(async () => {
                await page.click({ selector: `#${each}` });

                return read(page, `document.activeElement.id === ${JSON.stringify(each)}`);
            }, `${each} takes the focus`);
            await page.press("End");
            await page.type(undefined, `My ${each}`);
        }

        await page.press("Home");

        for (let i = 0; i < 4; i++) {
            await page.press("ArrowRight");
        }

        for (let i = 0; i < 3; i++) {
            await page.press("Shift+ArrowLeft");
        }

        assert.deepEqual((await words(page, ids))[1], [ids.at(-1), 1, 4, "backward"]);
    };

    /** Run `change`, then wait until all of `ids` are new elements of a newer setup. */
    const renew = async (ids: string[], change: () => unknown) => {
        await page.evaluate(`window.before = setups; window.old = ${JSON.stringify(ids)}.map((id) =>
            document.getElementById(id));`);
        await change();
        await see(`${JSON.stringify(ids)}.every((id, i) => { const now = document.getElementById(id);
            return now && now !== old[i] && !old[i]?.isConnected; })`);
        // What gives the focus back runs after the draw.
        await page.evaluate("new Promise((done) => requestAnimationFrame(() => setTimeout(done)))");
    };

    return { ...got, reload, choose, write, renew };
}

type Fixture = Awaited<ReturnType<typeof start>>;

test(
    "draft lifetimes across live updates",
    { skip: !findBrowser() && "no Chromium-based browser" },
    async (t) => {
        const got = await start(t, {
            queue,
            board,
            marks: marks(),
            shell: shell(),
            "notes-test": client,
        });

        await t.test(
            "an addressed page keeps its draft across views and updates until closed",
            () => addressed(got),
        );
        await t.test("marks stay with published rows across reorders and replacements", () =>
            marksByRow(got),
        );
        await t.test("workspace and conversation drafts follow the session and role", () =>
            workspace(got),
        );
        await t.test("standard and owned panels scope guest drafts to the opening and access", () =>
            panels(got),
        );
    },
);

async function addressed({ page, id, see, type, reload }: Fixture) {
    const field = '.ext-page [aria-label="Words"]';
    const write = (source: string) => writeFileSync(join(folder, "inbox", "index.js"), source);
    const shown = (text: string) =>
        see(`document.querySelector('#shown')?.innerText === '${text}'`);
    const at = (hash: string) => see(`location.pathname + location.hash === '/s/${id}${hash}'`);
    const words = (text: string) => see(`document.querySelector('${field}')?.value === '${text}'`);

    await reload();
    await see("window.openInbox");
    // The session must be the server's own view before a page may open on it.
    await until(async () => {
        await page.evaluate("openInbox()");

        return (await page.evaluate("Boolean(document.querySelector('#shown'))")) === "true";
    }, "the page");
    await at("#x/inbox/list");
    await type(field, "half-typed");

    // A link to another view, Back and Forward.
    await page.evaluate("document.querySelector('#unread').click()");
    await shown("one:unread");
    await at("#x/inbox/list/unread");
    await words("half-typed");
    await page.evaluate("history.back()");
    await shown("one:all");
    await words("half-typed");
    await page.evaluate("history.forward()");
    await shown("one:unread");

    // A `close` kept from the first view closes nothing now.
    await page.evaluate("closers[0]()");
    await shown("one:unread");
    await page.evaluate(
        `window.frame = document.querySelector('.ext-page'); document.querySelector('${field}').focus()`,
    );

    // A new version takes the place of the open one, at the same address.
    write(version("two"));
    await shown("two:unread");
    await words("half-typed");
    await at("#x/inbox/list/unread");
    assert.equal(
        await page.evaluate(
            `return frame === document.querySelector('.ext-page') && document.activeElement === document.querySelector('${field}')`,
        ),
        "true",
    );

    // One that fails says so in the open page. The next one has the words again.
    write(version("three", `throw new Error("not yet");`));
    await see(`document.querySelector('.ext-page .error-box')?.innerText.includes('not yet')`);
    await at("#x/inbox/list/unread");
    write(version("four"));
    await shown("four:unread");
    await words("half-typed");

    // Back to the session closes the page and ends the draft. A version whose page gave up its address closes it too.
    await page.evaluate("history.back()");
    await shown("four:all");
    await page.evaluate("history.back()");
    await at("");
    await see(
        "!document.querySelector('.ext-page') && document.querySelector('.composer textarea')",
    );
    await page.evaluate("history.forward()");
    await shown("four:all");
    await words("");
    write(transient);
    await see("!document.querySelector('.ext-page')");
    await at("");
}

async function workspace({ app, id, page, see, choose, write, renew, reload }: Fixture) {
    await reload();
    const next = await newSession(app);
    const ids = ["desk", "talk", "plain"];
    const save = (options?: Parameters<typeof shell>[0]) =>
        writeFileSync(join(folder, "shell.js"), shell(options));
    const chosen = { workspace: "ext:shell:desk", conversation: "ext:shell:talk" };

    await choose(chosen);
    await see(`${JSON.stringify(ids)}.every((id) => document.getElementById(id))`);
    await write(["plain", "desk", "talk"]);
    await page.evaluate("window.late = setters.desk");
    await renew(ids, () => writeFileSync(join(folder, "shell.ts"), server("shell", "two")));
    assert.deepEqual(await words(page, ids), [
        { desk: "My desk", talk: "My talk", plain: "" },
        ["talk", 1, 4, "backward"],
    ]);
    // A setter of the version that went changes nothing now.
    await page.evaluate(`late("Late")`);
    assert.equal((await words(page, ids))[0].desk, "My desk");

    // A setup that takes time: the app's own window meanwhile, then the words again.
    await page.evaluate("window.gate = new Promise((done) => { window.release = done; })");
    save({ wait: "await window.gate;" });
    await see(`!document.getElementById("desk") && document.querySelector(".composer textarea")`);
    await page.evaluate("release()");
    await see(`document.getElementById("talk")`);
    assert.deepEqual((await words(page, ids))[0], { desk: "My desk", talk: "My talk", plain: "" });

    // The window stays for another session. Its words were of the first one, and do not come back there.
    await page.evaluate(
        `window.desk = document.getElementById("desk"); window.late = setters.desk; go(${next})`,
    );
    await see(`location.pathname === "/s/${next}" && document.getElementById("desk").value === ""`);
    assert.equal(await read(page, `document.getElementById("desk") === desk`), true);
    await page.evaluate(`late("Late")`);
    assert.equal((await words(page, ids))[0].desk, "");
    await page.evaluate(`go(${id})`);
    await see(`location.pathname === "/s/${id}" && document.getElementById("talk")`);
    assert.deepEqual((await words(page, ["desk", "talk"]))[0], { desk: "", talk: "" });

    /** New words, then something that ends them. */
    const ends = async (step: string, end: () => unknown) => {
        await write(["talk", "desk"]);
        await end();
        await see(`document.getElementById("desk") && document.getElementById("talk")`);
        assert.deepEqual((await words(page, ["desk", "talk"]))[0], { desk: "", talk: "" }, step);
    };

    await ends("reset", async () => {
        await choose({ workspace: null, conversation: null }).catch(() => {});
        await page.evaluate(`(await import("/view-choices.js")).setViewChoices({})`);
        await see(`!document.getElementById("desk")`);
        await choose(chosen);
    });
    await ends("role", async () => {
        await page.evaluate(`const { store } = await import("/store.js"); window.me = store.state.me;
            store.set({ me: { ...me, role: "guest" } });`);
        await see(`document.getElementById("desk")?.value === ""`);
        await page.evaluate(`const { store } = await import("/store.js"); store.set({ me });`);
    });
    await ends("off", async () => {
        await app.setExtensionEnabled(owner(app), "shell.ts", false);
        await see(`!document.getElementById("desk")`);
        await app.setExtensionEnabled(owner(app), "shell.ts", true);
    });
    await ends("shape", () => renew(["desk", "talk"], () => save({ shape: "2" })));
    await ends("error", async () => {
        save({ shape: "2", draw: "throw Error('no');" });
        await see(
            `!document.getElementById("desk") && document.querySelector(".composer textarea")`,
        );
        await renew(["desk"], () => save({ shape: "2" }));
    });

    // Without the version it is as before.
    await renew(["desk", "talk"], () => save({ asks: false }));
    assert.equal(await read(page, "asked"), false);
    await write(["talk", "desk"]);
    await renew(["desk", "talk"], () => save({ asks: false, wait: "// again" }));
    assert.deepEqual((await words(page, ["desk", "talk"]))[0], { desk: "", talk: "" });
}

async function marksByRow({ page, see, choose, write, renew, reload }: Fixture) {
    await reload();
    const ids = ["side", "row-a", "row-b", "row-c", "loose"];
    const slot = (id: string) => `${target.replace("screen:", "layer:")}/ext:marks:${id}`;
    const order = () =>
        read(
            page,
            `[...document.querySelectorAll('[id^="row-"]')].map((x) => x.id.at(-1)).join("")`,
        );

    const show = async () => {
        await page.evaluate("openQueue()");
        await see(`${JSON.stringify(ids)}.every((id) => document.getElementById(id))`);
        await see(
            `document.querySelector("section.sheet").getAnimations().every((x) => x.playState === "finished")`,
        );
    };

    await see("window.openQueue");
    await choose(
        Object.fromEntries(["row", "side", "loose"].map((id) => [slot(id), `ext:marks:${id}`])),
    );
    await show();

    const mine = {
        side: "My side",
        "row-a": "",
        "row-b": "My row-b",
        "row-c": "My row-c",
        loose: "",
    };

    await write(["loose", "side", "row-c", "row-b"]);
    await renew(ids, () => writeFileSync(join(folder, "marks.ts"), server("marks", "two")));
    assert.deepEqual(await words(page, ids), [mine, ["row-b", 1, 4, "backward"]], "marks");

    // A setup that takes time, of the only layer beside the rows. They stay, and so does what is kept beside them.
    const slow = async (end = "") => {
        await page.evaluate(`window.gate = new Promise((done) => { window.release = done; });
            window.places = [...document.querySelectorAll(".row-extra")];`);
        writeFileSync(join(folder, "marks.js"), marks({ wait: `await window.gate; ${end}` }));
        await see(`!document.getElementById("side") && !document.getElementById("row-b")`);
        assert.equal(
            await read(page, "places.length === 3 && places.every((x) => x.isConnected)"),
            true,
        );
    };

    await slow();
    await page.evaluate("release()");
    await see(`document.getElementById("row-b")`);
    await page.evaluate("new Promise((done) => setTimeout(done, 100))");
    assert.deepEqual(await words(page, ids), [mine, ["row-b", 1, 4, "backward"]], "slow");

    // The rows go to other places. Each mark goes with its own, and the keyboard with it.
    await page.evaluate(`window.old = document.getElementById("row-b"); setJobs(["c", "a", "b"])`);
    await until(async () => (await order()) === "cab", "another order");
    assert.deepEqual(await words(page, ids), [mine, ["row-b", 1, 4, "backward"]], "order");
    assert.equal(await read(page, `document.getElementById("row-b") === old`), true);

    // The module of the sheet changes, and mounts its rows again. The other author's marks do not hear of it.
    await renew(["row-a", "row-b", "row-c"], () =>
        writeFileSync(join(folder, "queue.ts"), server("queue", "two")),
    );
    assert.equal(await order(), "cab");
    assert.deepEqual(await words(page, ids), [mine, ["row-b", 1, 4, "backward"]], "sheet");

    // A row that goes takes its mark along.
    await page.evaluate(`setJobs(["c", "a"])`);
    await until(async () => (await order()) === "ca", "a row less");
    await page.evaluate(`setJobs(["c", "a", "b"])`);
    await until(async () => (await order()) === "cab", "the row again");
    assert.deepEqual((await words(page, ids))[0], { ...mine, "row-b": "" }, "row");

    // So does the sheet.
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");
    await show();
    assert.deepEqual(
        (await words(page, ids))[0],
        Object.fromEntries(ids.map((id) => [id, ""])),
        "sheet closed",
    );

    // A view of a third author, with the same marks beside its rows. It changes, then the module of the sheet does.
    await choose({ [target]: "ext:board:board" });
    await see(`document.querySelector("#board #row-b")`);
    await write(["row-b", "note"]);

    await page.evaluate("window.sheets = queues");

    for (const name of ["board", "queue"]) {
        const save = () => writeFileSync(join(folder, `${name}.ts`), server(name, "three"));

        if (name === "board") {
            await renew(["note", "row-b"], save);
        } else {
            save();
            await see(`queues > sheets && document.getElementById("note")`);
            await page.evaluate("new Promise((done) => setTimeout(done, 100))");
        }

        assert.deepEqual(
            await words(page, ["note", "row-b"]),
            [{ note: "My note", "row-b": "My row-b" }, ["note", 1, 4, "backward"]],
            name,
        );
    }

    await page.evaluate(`const m = await import("/view-choices.js"); const all = m.viewChoices();
        delete all["${target}"]; m.setViewChoices(all);`);
    await see(`!document.querySelector("#board") && document.getElementById("row-a")`);

    // One that fails after that time ends what was kept, and what stood beside the rows goes.
    await write(["row-b"]);
    await slow("throw Error('no');");
    await page.evaluate("release()");
    await see("places.every((x) => !x.isConnected)");
    writeFileSync(join(folder, "marks.js"), marks());
    await see(`${JSON.stringify(ids)}.every((id) => document.getElementById(id))`);
    assert.equal((await words(page, ids))[0]["row-b"], "", "slow failure");

    // One layer chosen away and back, beside the others.
    await write(["row-a", "side"]);
    await choose({ [slot("side")]: null }).catch(() => {});
    await page.evaluate(`const m = await import("/view-choices.js"); const all = m.viewChoices();
        delete all["${slot("side")}"]; m.setViewChoices(all);`);
    await see(`!document.getElementById("side")`);
    await choose({ [slot("side")]: "ext:marks:side" });
    await see(`document.getElementById("side")`);
    assert.deepEqual((await words(page, ["side", "row-a"]))[0], { side: "", "row-a": "My row-a" });
}

async function panels({ app, id, base, browsers }: Fixture) {
    // A separate context keeps the guest's cookies and drafts apart from the owner.
    const page = await browsers.open(2);
    const see = (condition: string) =>
        until(async () => (await page.evaluate(`Boolean(${condition})`)) === "true", condition);

    const type = async (selector: string, text: string) => {
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.type(undefined, text);
        await see(`document.activeElement.value === ${JSON.stringify(text)}`);
    };

    const field = ".ext-panel-body input";
    const save = (source: string) => writeFileSync(join(folder, "notes-test.js"), source);
    const next = await newSession(app);
    const guest = app.config.addUser("Guest", "guest");

    const show = async () => {
        await see("typeof window.notes === 'function'");
        await page.evaluate("notes()");
        await see(`document.querySelector('${field}')?.value === ''`);
    };

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1440, height: 900 });
    await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}&next=/s/${id}`);
    await show();
    await type(field, "First");
    await page.press("ArrowLeft");
    save(client.replace('"Name"', '"Label"'));
    await see(`document.activeElement.placeholder === 'Label'`);
    assert.equal(
        await page.evaluate(
            "document.activeElement.value === 'First' && document.activeElement.selectionStart === 4",
        ),
        "true",
    );
    await page.evaluate(
        `window.done = document.querySelector('.ext-panel-body button'); go(${next})`,
    );
    await see(`location.pathname === '/s/${next}' && !done.isConnected`);
    await show();
    await type(field, "Second");
    await page.evaluate("done.click()");
    await see(`document.querySelector('${field}')?.value === 'Second'`);
    await app.setAccess(owner(app), guest.user.id, { role: "viewer" });
    await see(`document.querySelector('${field}')?.value === ''`);
    await type(field, "Viewer");
    await page.evaluate("window.prior = notes");
    await app.setAccess(owner(app), guest.user.id, { sessions: [String(next)] });
    await see(`!document.querySelector('${field}')`);
    await app.setAccess(owner(app), guest.user.id, { sessions: null });
    await see("prior !== notes");
    await show();
    await type(field, "Closing");
    await page.evaluate("document.querySelector('.ext-panel-body button').click()");
    await see(`!document.querySelector('${field}')`);
    await show();
    // Switch to the public owned frame, then replace it while its editor has a backward selection.
    // The decoy is the test's separate dock, not part of the module drawing. Never measure it.
    await page.evaluate(`
        window.decoy = document.createElement('input');
        decoy.setAttribute('data-dock', '');
        document.body.prepend(decoy);
        window.reads = 0;
        Object.defineProperty(decoy, 'scrollTop', { get() { reads++; return 0; } });
    `);
    await type(field, "My review");
    save(ownClient);
    const owned = ".own-notes input";

    await see(
        `document.activeElement.matches('${owned}') && document.activeElement.value === 'My review'`,
    );
    await page.press("Shift+ArrowLeft");
    await page.press("Shift+ArrowLeft");
    await page.evaluate(`
        window.firstDock = document.querySelector('.own-notes');
        firstDock.querySelector('div').scrollTop = 87;
    `);
    await see("firstDock.querySelector('div').scrollTop === 87");
    save(ownClient.replace('"Edit"', '"Change"'));
    await see(`!firstDock.isConnected && document.activeElement.placeholder === 'Change'`);
    assert.deepEqual(
        JSON.parse(
            await page.evaluate(`
            const input = document.activeElement;
            return JSON.stringify([input.value, input.selectionStart, input.selectionEnd,
                input.selectionDirection, input.parentElement.querySelector('div').scrollTop,
                input.closest('.ext-panel') === null, reads]);
        `),
        ),
        ["My review", 7, 9, "backward", 87, true, 0],
    );
    await page.evaluate(`window.oldClose = document.querySelector('.own-notes button'); go(${id})`);
    await see(`location.pathname === '/s/${id}' && !oldClose.isConnected`);
    await page.evaluate("notes()");
    await see(`document.querySelector('${owned}')?.value === ''`);
    await type(owned, "Different session");
    await page.evaluate("oldClose.click()");
    await see(`document.querySelector('${owned}')?.value === 'Different session'`);
    await app.setAccess(owner(app), guest.user.id, { role: "guest" });
    await see(`document.querySelector('${owned}')?.value === ''`);
    await type(owned, "Guest only");
    await page.evaluate("window.beforeRestriction = notes");
    await app.setAccess(owner(app), guest.user.id, { sessions: [String(id)] });
    await see(`!document.querySelector('${owned}')`);
    await app.setAccess(owner(app), guest.user.id, { sessions: null });
    await see("beforeRestriction !== notes");
    await page.evaluate("notes()");
    await see(`document.querySelector('${owned}')?.value === ''`);
    await page.evaluate("document.querySelector('.own-notes button').click()");
    await see(`!document.querySelector('${owned}')`);
}
