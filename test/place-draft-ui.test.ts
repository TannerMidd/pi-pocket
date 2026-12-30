/**
 * Unsaved words in views and layers that the app draws, while new versions come: in a module's own workspace with its
 * conversation inside, and in another author's marks beside the rows of a published sheet. What did not ask for a draft
 * starts again.
 */
import { cleanUp, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";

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

async function start(t: TestContext, modules: Record<string, string>) {
    mkdirSync(folder, { recursive: true });

    for (const [name, text] of Object.entries(modules)) {
        writeFileSync(join(folder, `${name}.ts`), server(name, "one"));
        writeFileSync(join(folder, `${name}.js`), text);
    }

    const got = await screenBrowser(t, scriptedModel());
    const { app, id, base, page, see } = got;

    for (const name of Object.keys(modules)) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    }

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('.composer textarea')`);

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

    return { ...got, choose, write, renew };
}

const skip = (t: TestContext) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return true;
    }

    return false;
};

test("a workspace and the conversation inside it keep their drafts through new versions", async (t) => {
    if (skip(t)) {
        return;
    }

    const { app, id, page, see, choose, write, renew } = await start(t, { shell: shell() });
    const next = await newSession(app);
    const ids = ["desk", "talk", "plain"];
    const save = (options?: Parameters<typeof shell>[0]) =>
        writeFileSync(join(folder, "shell.js"), shell(options));
    const chosen = { workspace: "ext:shell:desk", conversation: "ext:shell:talk" };

    await choose(chosen);
    await see(`${JSON.stringify(ids)}.every((id) => document.getElementById(id))`);
    // The app's styles still find the parts of the window where they are.
    assert.equal(
        await read(page, `Boolean(document.querySelector('.layout > .workspace-view'))`),
        true,
    );

    // Only the server's file changes, then changes back.
    for (const [version, last] of [
        ["two", "talk"],
        ["one", "desk"],
    ] as const) {
        const order = ["plain", ...["desk", "talk"].filter((each) => each !== last), last];

        await page.evaluate(`for (const id of ${JSON.stringify(ids)}) setters[id]("")`);
        await see(`${JSON.stringify(ids)}.every((id) => document.getElementById(id).value === "")`);
        await write(order);
        await page.evaluate("window.late = setters.desk");
        await renew(ids, () => writeFileSync(join(folder, "shell.ts"), server("shell", version)));
        assert.deepEqual(await words(page, ids), [
            { desk: "My desk", talk: "My talk", plain: "" },
            [last, 1, 4, "backward"],
        ]);
        // A setter of the version that went changes nothing now.
        await page.evaluate(`late("Late")`);
        assert.equal((await words(page, ids))[0].desk, "My desk");
    }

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
});

test("marks beside published rows stay with their rows, whichever of the 2 modules changes", async (t) => {
    if (skip(t)) {
        return;
    }

    const { page, see, choose, write, renew } = await start(t, {
        queue,
        board,
        marks: marks(),
    });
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
    await page.evaluate(`window.old = document.getElementById("row-b"); setJobs(["b", "c", "a"])`);
    await until(async () => (await order()) === "bca", "another order");
    assert.deepEqual(await words(page, ids), [mine, ["row-b", 1, 4, "backward"]], "order");
    await page.evaluate(`setJobs(["c", "a", "b"])`);
    await until(async () => (await order()) === "cab", "another order");
    assert.deepEqual(await words(page, ids), [mine, ["row-b", 1, 4, "backward"]], "order again");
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
});
