// Files and Changes as a module: what others add to it comes and goes while a file is open, turning it off takes all of
// its ways in with it, and who may open files stays as it was.
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };
const PHONE = { width: 390, height: 844, scale: 2, mobile: true };
const repo = join(work, "filesmod");
const REPLY = "I wrote `notes.log`, and changed `main.ts:2`.";

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base: string;
let id: ConversationId;

const evaluate = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;
const has = (selector: string) =>
    until(
        () =>
            evaluate<boolean>(
                `return JSON.stringify(Boolean(document.querySelector(${JSON.stringify(selector)})));`,
            ),
        selector,
    );
const text = (selector: string) =>
    evaluate<string>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim() ?? "");`,
    );
const press = (selector: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const gone = (selector: string) =>
    until(
        () =>
            evaluate<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) === null);`,
            ),
        `${selector} to go`,
    );
const tap = (path: string) => press(`.md code[data-path="${path}"]`);
const files = (call: string) =>
    page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").${call}`);
const BOX = ".composer textarea";
const sent: string[] = [];
/** Each row of the list: its name with what matched in brackets, and what is beside it. */
const rows = () =>
    evaluate<string[]>(`
        const marked = (element) => [...element.childNodes]
            .map((node) => node.nodeName === "MARK" ? "[" + node.textContent + "]" : node.textContent)
            .join("").replace(/\\s+/g, " ").trim();
        return JSON.stringify([...document.querySelectorAll('.composer-options:not([inert]) .file-option, [role="listbox"]:not([inert]) .file-option')]
            .map((row) => [".file-name", ".command-description"].map((part) => marked(row.querySelector(part))).join(" | ").trim()));
    `);
const box = () =>
    evaluate<{ value: string; at: number; focus: boolean }>(`
        const box = document.querySelector(${JSON.stringify(BOX)});
        return JSON.stringify({ value: box.value, at: box.selectionEnd, focus: document.activeElement === box });
    `);
const hint = () =>
    evaluate<string>(
        `return JSON.stringify(document.querySelector(".command-hint[role=status]")?.textContent.replace(/\\s+/g, " ").trim() ?? "")`,
    );

async function type(text: string) {
    // page.type clicks the measured center. The pane can grow past that point on opening
    // a session or switching back from the phone viewport, even with the box focused.
    await until(
        () =>
            evaluate<boolean>(`
                const box = document.querySelector(${JSON.stringify(BOX)});
                return JSON.stringify(!!box?.checkVisibility() &&
                    !box.closest(".pane").getAnimations().some(a => a.animationName === "popin"));
            `),
        "the message box at rest",
    );
    await page.type({ selector: BOX }, text);
}

async function shows(expected: string[]) {
    let last: string[] = [];

    try {
        await until(async () => {
            last = await rows();

            return JSON.stringify(last) === JSON.stringify(expected);
        }, "the rows");
    } catch {
        assert.deepEqual(last, expected);
    }
}

const holds = (value: string, at = value.length) =>
    until(async () => {
        const now = await box();

        return now.value === value && now.at === at && now.focus;
    }, `the box to hold ${value} with the caret at ${at}`);
const EXTRA = `export default (pocket) => {
    const { html } = pocket;

    pocket.contribute("pocket-files.viewer", {
        id: "log", title: "Log", key: ["log"], data: { reads: "text" },
        component: ({ file }) => html\`<p class="extra-log">\${file.text.length} characters</p>\`,
    });
    pocket.contribute("pocket-files.action", {
        id: "count", title: "Count lines", data: { icon: "search", extensions: ["log"] },
        run: ({ file }) => pocket.notify("info", file.text.split("\\n").length + " lines"),
    });
    pocket.contribute("pocket-files.action", {
        id: "broken", title: "Broken",
        component() { throw new Error("no button"); },
    });
};`;

before(async () => {
    if (real.skip) {
        return;
    }

    mkdirSync(repo, { recursive: true });

    for (const file of ["app.md", "my notes/a b.md", "src/app.test.ts", "src/server/app.ts"]) {
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), "one\n");
    }

    writeFileSync(join(repo, "notes.log"), "one\ntwo\nthree");
    writeFileSync(join(repo, "main.ts"), "const one = 1;\nconst two = 2;\n");

    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
            cwd: repo,
        });

    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "First");
    writeFileSync(join(repo, "main.ts"), "const one = 1;\nconst two = 3;\nconst three = 3;\n");

    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(
        join(dropIns, "extra.ts"),
        `/** More for Files. */\nexport default (_, web) => { web.client("extra.js", { access: "view" }); };`,
    );
    writeFileSync(join(dropIns, "extra.js"), EXTRA);
    writeFileSync(
        join(dropIns, "issues.ts"),
        `/** Issues. */\nexport default (_, web) => { web.client("issues.js", { access: "view" }); };`,
    );
    writeFileSync(
        join(dropIns, "issues.js"),
        `export default (pocket) => {
            pocket.mention({
                id: "issue", title: "Issues",
                search: (query) => [{ label: "Issue " + query, hint: "open", text: "[Issue](x)" }],
            });
        };`,
    );
    app = await openApp(
        scriptedModel((request) => {
            sent.push(lastText(request).text);

            return fauxAssistantMessage([fauxText(REPLY)]);
        }),
    );
    id = await newSession(app, repo);
    await say(app, id, "Write the notes");
    sent.length = 0;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "pocket-files-ui"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${id}`);
    await has('.md code[data-path="notes.log"]');
    await waitForModules(page, "pocket-files");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("a viewer and buttons from another module come and go under an open file", real, async () => {
    await files('show("files")');
    await has(".files-tile .ft-tree .ft-row[data-path]");
    await tap("notes.log");
    await has('.files-tile .file-line[data-line="3"]');
    assert.equal(await text(".files-tile .extra-log"), "");

    // A module that comes changes nothing by itself: it offers its viewer, and its button shows.
    await app.setExtensionEnabled(owner(app), "extra.ts", true);
    await has('.files-tile select[aria-label="File viewer"]');
    await has('.files-tile .file-line[data-line="3"]');
    await has('.files-tile button[aria-label="Count lines"]');
    // One that throws leaves its place empty, and the app's own buttons beside it.
    await has('.files-tile button[aria-label="Copy"]');
    await press('.files-tile button[aria-label="Count lines"]');
    await until(
        () =>
            evaluate<boolean>('return JSON.stringify(document.body.innerText.includes("3 lines"))'),
        "the action's notice",
    );
    await page.evaluate(`
        const picker = document.querySelector('.files-tile select[aria-label="File viewer"]');
        picker.value = [...picker.options].find((each) => each.text === "Log").value;
        picker.dispatchEvent(new Event("change", { bubbles: true }));
    `);
    await has(".files-tile .extra-log");
    assert.equal(await text(".files-tile .extra-log"), "13 characters");
    // Its module goes: the file stays open, as the app shows it.
    await app.setExtensionEnabled(owner(app), "extra.ts", false);
    await has('.files-tile .file-line[data-line="3"]');
    await gone('.files-tile select[aria-label="File viewer"]');
    await gone('.files-tile button[aria-label="Count lines"]');
});

test("Changes counts, opens, and keeps its tab for the session", real, async () => {
    await has(".changes-button");
    assert.match(await text(".changes-button"), /\+2.*−1/);
    await press(".changes-button");
    await has(".files-tabs button.on:last-child");
    await has(".files-tile .dv-file, .files-tile .dv-name");
    await page.navigate(`${base}/s/${id}`);
    await has(".files-tile .files-tabs button.on:last-child");
    // A path in the reply opens in the panel, at its line.
    await tap("main.ts:2");
    await has('.files-tile .file-line.on[data-line="2"]');
    // From a sheet over it, the sheet goes, and Back from the file leads to the tab before.
    await page.evaluate(`
        (await import("/store.js")).openSheet({ type: "find" });
        await new Promise(requestAnimationFrame);
        (await import("/ui.js")).openFile("notes.log");
    `);
    await has('.files-tile .file-line[data-line="3"]');
    await gone(".sheet");
});

test("Alt+E puts the keys in Go to file, and back where they were", real, async () => {
    const focused = (selector: string) =>
        until(
            () =>
                evaluate<boolean>(
                    `return JSON.stringify(document.activeElement?.matches(${JSON.stringify(selector)}) === true);`,
                ),
            `the focus on ${selector}`,
        );
    const menu = '.topbar [aria-label="Menu"]';

    // An open file covers the tree here, and its Back would get the keys: close it first.
    await files('show("files")');
    await press(".ft-view-head button");
    await gone(".ft-view-head");
    await files("hide()");
    await gone(".files-tile");
    // Outside a text field: there, Option+E types an accent on a Mac.
    await page.evaluate(`document.querySelector(${JSON.stringify(menu)}).focus()`);
    await page.press("Alt+E");
    await focused(".files-tile .ft-filter");
    await page.evaluate('document.querySelector(".files-tabs button.on").focus()');
    await page.press("Alt+E");
    await gone(".files-tile");
    await focused(menu);
});

test(
    "on a phone the panel covers the conversation, and a path opens in a sheet",
    real,
    async () => {
        await files("hide()");
        await gone(".files-tile");
        await page.setViewport(PHONE);
        await tap("main.ts:2");
        await has('.sheet .file-line.on[data-line="2"]');
        await page.evaluate('(await import("/store.js")).closeSheet()');
        await gone(".sheet");
        await files('show("changes")');
        await has('.files-tile[role="dialog"] .files-back');
        await press(".files-back");
        await gone(".files-tile");
        await page.setViewport(DESKTOP);
    },
);
test(
    "turned off, all its ways in go and a path says so; turned on again, it is back as it was",
    real,
    async () => {
        const launcher = () =>
            evaluate<string[]>(
                `const { extensionLauncherItems } = await import("/extension-ui.js");
             return JSON.stringify(extensionLauncherItems().map((each) => each.id));`,
            );

        await files('show("changes")');
        await has(".files-tile .files-tabs button.on:last-child");
        assert.ok((await launcher()).includes("core:files"), "its saved name");
        await app.setExtensionEnabled(owner(app), "pocket-files.ts", false);
        await gone(".files-tile");
        await gone(".changes-button");
        assert.ok(!(await launcher()).includes("core:files"));
        await tap("notes.log");
        await until(
            () =>
                evaluate<boolean>(
                    'return JSON.stringify(document.body.innerText.includes("Nothing opens files here now"))',
                ),
            "the notice",
        );
        assert.equal(
            await evaluate('return JSON.stringify(document.querySelector(".sheet"))'),
            null,
        );
        await app.setExtensionEnabled(owner(app), "pocket-files.ts", true);
        await has(".files-tile .files-tabs button.on:last-child");
        await has(".changes-button");
        await files("hide()");
        await gone(".files-tile");
    },
);

test(
    "@ lists a folder, matches the whole tree, and puts a path in at the caret",
    real,
    async () => {
        // A folder goes in with its slash and no space, and its own files show next.
        await type("@sr");
        await shows([
            "[sr]c/ |",
            "app.ts | [sr]c/server/",
            "server/ | [sr]c/",
            "app.test.ts | [sr]c/",
        ]);
        await page.press("Tab");
        await holds("@src/");
        await shows(["server/ | src/", "app.test.ts | src/"]);

        // Names before folders, and the shorter name first.
        await type("@app");
        await shows(["[app].md |", "[app].ts | src/server/", "[app].test.ts | src/"]);
        await page.press("ArrowDown");
        await page.press("Enter");
        await holds("@src/server/app.ts ");

        // In the middle of the words, with one space after it; a path with spaces goes in quotes.
        await type('Read @"a b then');
        await page.evaluate(`
        const box = document.querySelector(${JSON.stringify(BOX)});
        box.setSelectionRange(10, 10);
        box.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "ArrowLeft" }));
    `);
        await shows(["[a b].md | my notes/"]);
        await page.press("Tab");
        await holds('Read @"my notes/a b.md" ');

        // Nothing matches: the words say so, and stay. Escape hides a list, and the words stay.
        await type("@zzz");
        await shows([]);
        assert.ok(await hint());
        await type("Look at @mai");
        await shows(["[mai]n.ts |"]);
        await page.press("Escape");
        await shows([]);
        await holds("Look at @mai");

        // A path typed out already goes with Enter, as typed.
        await type("@main.ts");
        await shows(["[main.ts] |"]);
        await page.press("Enter");
        await until(() => sent.length === 1, "the message to go");
        assert.deepEqual(sent, ["@main.ts"]);
        await holds("");
    },
);

test("on a phone a tap puts the path in, and the box keeps the keys", real, async () => {
    await page.setViewport(PHONE);
    await type("See @main");
    await shows(["[main].ts |"]);
    await page.click({ selector: ".file-option" });
    await holds("See @main.ts ");
    await type("");
    await page.setViewport(DESKTOP);
});
test(
    "Files off takes only its own rows and words away, and on again brings them back",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "issues.ts", true);
        await type("Look at @main");
        await shows(["[main].ts |", "Issue main | open"]);
        await app.setExtensionEnabled(owner(app), "pocket-files.ts", false);
        await shows(["Issue main | open"]);
        await holds("Look at @main");

        // No words about files, and a source's row goes in as before.
        await type("@");
        await shows([]);
        assert.equal(await hint(), "");
        await type("@main");
        await shows(["Issue main | open"]);
        await page.press("Tab");
        await holds("[Issue](x) ");

        // It comes back under the words that are there, with no reload.
        await type("Look at @main");
        await shows(["Issue main | open"]);
        await app.setExtensionEnabled(owner(app), "pocket-files.ts", true);
        await shows(["[main].ts |", "Issue main | open"]);
        await holds("Look at @main");
        await app.setExtensionEnabled(owner(app), "issues.ts", false);
        await shows(["[main].ts |"]);
        await type("");
    },
);
test(
    "an invitation to one session opens files as before, with none of the owner's modules",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "extra.ts", true);
        await app.setExtensionEnabled(owner(app), "issues.ts", true);
        const steers = app.config.addUser("Steers one", "guest", [String(id)]);
        const views = app.config.addUser("Views one", "viewer", [String(id)]);
        const mine = page;

        try {
            for (const { token, user } of [steers, views]) {
                try {
                    page = await browsers.open(2);
                    await page.setViewport(DESKTOP);
                    await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
                    await page.navigate(`${base}/s/${id}`);
                    await has('.md code[data-path="notes.log"]');
                    await until(
                        () =>
                            evaluate<boolean>(
                                'return JSON.stringify(Boolean((await import("/points.js")).serviceOf("pocket-files")))',
                            ),
                        "the module",
                    );
                    assert.equal(
                        await evaluate(
                            `return JSON.stringify((await import("/store.js")).store.state.server.ui.some((each) => ["extra", "issues"].includes(each.module)))`,
                        ),
                        false,
                    );

                    if (user.role === "guest") {
                        await type("@main");
                        await shows(["[main].ts |"]);
                        await type("");
                    } else {
                        assert.equal(
                            await evaluate(
                                `return JSON.stringify(document.querySelector(${JSON.stringify(BOX)}))`,
                            ),
                            null,
                        );
                    }

                    await tap("notes.log");

                    if (user.role === "guest") {
                        await has('.sheet .file-line[data-line="3"]');
                        await gone('.sheet button[aria-label="Count lines"]');
                        await has(".changes-button");
                    } else {
                        await has(".sheet .file-viewer > p.muted");
                        assert.notEqual(await text(".sheet .file-viewer > p.muted"), "");
                        assert.equal(
                            await evaluate(
                                'return JSON.stringify(document.querySelector(".changes-button, .files-toggle, .sheet .file-line"))',
                            ),
                            null,
                        );
                    }
                } finally {
                    await browsers.close(2);
                }
            }
        } finally {
            page = mine;
            app.config.removeUser(steers.user.id);
            app.config.removeUser(views.user.id);
            await app.setExtensionEnabled(owner(app), "extra.ts", false);
            await app.setExtensionEnabled(owner(app), "issues.ts", false);
        }
    },
);
