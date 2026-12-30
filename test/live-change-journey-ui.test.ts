/**
 * The parts of a live change together, in one owner's tab: a person's own frames around the app's menu, its launcher and
 * a module's sheet, an approved edit of that module's server and browser parts while its sheet has unsaved words, a new document
 * beside the installed one, Undo, a write on the installed version, and the edit again. Each part has a test of its own.
 */
import { cleanUp, lastText, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const FILE = "session-tags.ts";
const box = ".composer textarea";
const field = ".tags-add input";
const note = '#frame [aria-label="Note"]';
const save = "#frame .tags-buttons .primary:not(:disabled)";
const folder = join(root, "data", "extensions");

const FRAMES = `export default function setup({ contribute, h }) {
    contribute("screen:session-tags:sheet:edit", { id: "tags", title: "Framed tags", component: ({ BuiltIn, ...props }) =>
        h("div", { id: "frame", "data-gets": Object.keys(props).join() }, h("p", null, "My labels"), h(BuiltIn)) });
    contribute("screen:core:panel:launcher", { id: "launcher", title: "Framed launcher", component: ({ BuiltIn }) =>
        h("div", { id: "launcher" }, h(BuiltIn)) });
    contribute("screen:core:sheet:menu", { id: "menu", title: "My menu", component: ({ model, parts }) =>
        h("div", { id: "menu" }, model.sections.toReversed().map((each) => h(parts[each.id], { key: each.id }))) });
}`;

/** The shipped source with changes: a source that moved on must fail here, not run unchanged. */
function edited(path: string, changes: [string, string][]): string {
    let source = readFileSync(new URL(`../src/server/extensions/${path}`, import.meta.url), "utf8");

    for (const [from, to] of changes) {
        assert.equal(source.split(from).length, 2, from);
        source = source.replace(from, () => to);
    }

    return source;
}

/** One note for each session, in a document of its own. The installed tags stay as they are. */
const SERVER = edited(FILE, [
    [
        "const MAX_TAGS = 10;",
        `const Notes = defineDoc<{ notes: Record<string, string> }>({
    kind: "x.session-tags.note.v1", version: 1, scope: "session", checkpointWhen: () => false, initial: () => ({ notes: {} }),
});

const MAX_TAGS = 10;`,
    ],
    [
        "            return {\n                tags: Object.fromEntries(\n",
        `            const extra = await request.snapshot(Notes, request.context);

            return {
                notes: Object.fromEntries(Object.entries(extra?.notes ?? {}).filter(([id]) => shown.has(Number(id)))),
                tags: Object.fromEntries(
`,
    ],
    [
        "const { ids, add: added, remove: removed }",
        "const { ids, note, add: added, remove: removed }",
    ],
    [
        "                return Object.fromEntries(next);",
        `                if (typeof note === "string" && note !== "") {
                    const extra = await tx.doc(Notes);
                    for (const key of next.keys()) extra.notes[key] = note.slice(0, 120);
                }

                return Object.fromEntries(next);`,
    ],
]);
const BROWSER = edited("session-tags/index.js", [
    ["    let loaded = false;", "    let loaded = false;\n    let notes = {};"],
    [
        "            loaded = true;",
        "            loaded = true;\n            notes = answer.notes ?? {};",
    ],
    [
        "        const [error, setError] = useState(null);\n        const [saving",
        '        const [note, setNote] = useDraft("note", "");\n        const [error, setError] = useState(null);\n        const [saving',
    ],
    ["{ ids, add: adding,", "{ ids, note, add: adding,"],
    [
        "adding.length === 0 && removing.size === 0;",
        'adding.length === 0 && removing.size === 0 && note === "";',
    ],
    [
        '            <form\n                class="tags-add"',
        `            <p class="kept-note">\${notes[ids[0]] ?? "No note"}</p>
            <input aria-label="Note" value=\${note} onInput=\${(event) => setNote(event.currentTarget.value)} />
            <form
                class="tags-add"`,
    ],
]);

after(cleanUp);

test("frames, an open draft and stored data go through one live edit, Undo and the edit again", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "frames.ts"),
        `export default (_, web) => { web.client("frames.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "frames.js"), FRAMES);
    const draft = join(folder, ".edits", "session-tags", "draft");

    const writeDraft = () => {
        mkdirSync(join(draft, "session-tags"), { recursive: true });
        writeFileSync(join(draft, FILE), SERVER);
        writeFileSync(join(draft, "session-tags", "index.js"), BROWSER);
    };

    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        return role !== "user"
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: text.includes("frames") ? "frames.ts" : FILE,
                          summary: text,
                      }),
                  ],
                  { stopReason: "toolUse" },
              );
    });
    const { app, id, page, base, see, type, open, server } = await screenBrowser(t, model);
    const posts: string[] = [];

    server.on("request", ({ method, url }) => {
        if (method === "POST" && url === "/api/x/session-tags/tags") {
            posts.push(url);
        }
    });

    const press = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(`document.querySelector('${selector}').focus()`);
        await page.press("Enter");
    };

    /** A request of this tab, as its own buttons make it. */
    const api = async (path: string, body?: unknown) =>
        JSON.parse(
            await page.evaluate(
                `return JSON.stringify(await (await import('/store.js')).api(${JSON.stringify(path)}, ${JSON.stringify(body)}) ?? null)`,
            ),
        );
    const stored = () => api("x/session-tags/tags");

    const ask = async (text: string) => {
        await api(`c/${id}/submit`, { text, requestId: crypto.randomUUID() });
    };

    const allow = async () => {
        await until(() => app.approvals.forConversation(id).length > 0, "the owner's card");
        const card = app.approvals.forConversation(id)[0]!;

        await api(`approvals/${encodeURIComponent(card.id)}`, {
            source: "app",
            allow: true,
            customization: true,
        });
    };

    const editing = async () => {
        await open("Edit this session's tags");
        await see(`document.querySelector('#frame ${field}')`);
    };

    const close = async () => {
        await page.press("Escape");
        await see("!document.querySelector('.sheet-host')");
    };

    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await type(box, "Use my frames");
    await press(".send-button.ready");
    await press(".approval .primary");
    await until(() => !app.isBusy(id), "the frames");

    // Unsaved words in the framed sheet. The frame does not get the draft, nor the hook for it.
    await editing();
    await type(field, "alpha");
    await page.press("Enter");
    await see(`document.querySelector('[aria-label="Do not add alpha"]')`);
    await page.type(undefined, "half-typed");
    await page.press("ArrowLeft");
    await page.press("Shift+ArrowLeft");
    await page.press("Shift+ArrowLeft");
    await page.evaluate("window.body = document.querySelector('.sheet-body')");
    assert.doesNotMatch(
        await page.evaluate("document.querySelector('#frame').dataset.gets"),
        /draft|props/i,
    );

    const shown = async () =>
        JSON.parse(
            await page.evaluate(`const input = document.querySelector('#frame ${field}');
                return JSON.stringify({ frame: body === document.querySelector('.sheet-body') && document.querySelector('#frame p').innerText,
                    chip: Boolean(document.querySelector('[aria-label="Do not add alpha"]')), text: input.value,
                    focus: input === document.activeElement, range: [input.selectionStart, input.selectionEnd, input.selectionDirection] })`),
        );
    const before = await shown();

    assert.deepEqual(before, {
        frame: "My labels",
        chip: true,
        text: "half-typed",
        focus: true,
        range: [7, 9, "backward"],
    });

    // The owner allows an edit of both parts. The open sheet becomes the new one, and keeps all of it.
    writeDraft();
    await ask("Add a note");
    await allow();
    await see(`document.querySelector('${note}')`);
    assert.deepEqual(await shown(), before, "the edit");
    assert.deepEqual(posts, []);
    await until(() => !app.isBusy(id), "the edit's result");
    const { revision } = app.moduleEdits.info(FILE)!;

    // One save writes both documents, through the edited route.
    await type(note, "why it matters");
    await press(save);
    await see("!document.querySelector('.sheet-host')");
    assert.equal(posts.length, 1);
    assert.deepEqual(await stored(), {
        notes: { [id]: "why it matters" },
        tags: { [id]: ["alpha"] },
    });

    // Undo with new unsaved words: the installed sheet has them, and the tag saved during the edit.
    await editing();
    await see(`document.querySelector('.kept-note').innerText === 'why it matters'`);
    await type(field, "beta");
    await api(`extensions/${FILE}`, { edit: "undo", revision });
    await see(`!document.querySelector('${note}') && document.querySelector('#frame ${field}')`);
    assert.equal(
        await page.evaluate(
            `const input = document.querySelector('#frame ${field}'); return input.value + (input === document.activeElement)`,
        ),
        "betatrue",
    );
    await page.press("Enter");
    await press(save);
    await see("!document.querySelector('.sheet-host')");
    assert.deepEqual(await stored(), { tags: { [id]: ["alpha", "beta"] } });

    // A module's Undo is not the frames' Undo. The menu keeps its own way back, and gives only itself back.
    await page.evaluate(`(await import('/store.js')).openSheet({ type: 'menu' })`);
    await see(`document.querySelector('#menu .menu-group')`);
    await press('.sheet-head [aria-label="Reset Menu view"]');
    await see(`!document.querySelector('#menu') && document.querySelector('.menu-group')`);
    await close();

    // The edit again: the note was never lost, and the tag written in between is there.
    // Undo set the draft folder back to what runs, so Pi writes its files anew.
    writeDraft();
    await ask("Add a note");
    await until(
        () =>
            app.moduleEdits.info(FILE)?.revision === revision ||
            app.approvals.forConversation(id).length > 0,
        "the edit again",
    );

    if (app.approvals.forConversation(id).length > 0) {
        await allow();
    }

    await until(() => !app.isBusy(id), "the edit's second result");
    await editing();
    await see(`document.querySelector('.kept-note')?.innerText === 'why it matters'`);
    assert.deepEqual(await stored(), {
        notes: { [id]: "why it matters" },
        tags: { [id]: ["alpha", "beta"] },
    });
    assert.equal(posts.length, 2);
    await close();

    // Reset all takes the frames of every kind of screen, the launcher's too. Undo brings them back, and no edit changes.
    const choices = async () =>
        JSON.parse(
            await page.evaluate(
                `return JSON.stringify(Object.keys((await import('/view-choices.js')).viewChoices()).sort())`,
            ),
        );
    const framed = ["screen:core:panel:launcher", "screen:session-tags:sheet:edit"];

    const pressNamed = async (name: string) => {
        await see(
            `[...document.querySelectorAll('.layout-label button')].some((each) => each.textContent === '${name}')`,
        );
        await page.evaluate(
            `[...document.querySelectorAll('.layout-label button')].find((each) => each.textContent === '${name}').focus()`,
        );
        await page.press("Enter");
    };

    assert.deepEqual(await choices(), framed);
    await page.evaluate(
        `(await import('/store.js')).openSheet({ type: 'appearance', tab: 'layout' })`,
    );
    await pressNamed("Reset all");
    await until(async () => (await choices()).length === 0, "Reset all");
    await pressNamed("Undo");
    await until(async () => (await choices()).length === 2, "Undo of Reset all");
    assert.deepEqual(await choices(), framed);
    assert.equal(app.moduleEdits.info(FILE)?.state, "running");
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
