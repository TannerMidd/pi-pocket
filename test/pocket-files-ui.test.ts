// Files and Changes as a module: what others add to it comes and goes while a file is open, turning it off takes all of
// its ways in with it, and who may open files stays as it was.
import {
    cleanUp,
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
import { join } from "node:path";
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
const shots = process.env.POCKET_SHOTS;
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

const shot = async (name: string) => {
    if (shots) {
        writeFileSync(
            join(shots, `files-${name}.jpg`),
            Buffer.from((await page.screenshot({})).data, "base64"),
        );
    }
};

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
    app = await openApp(scriptedModel(() => fauxAssistantMessage([fauxText(REPLY)])));
    id = await newSession(app, repo);
    await say(app, id, "Write the notes");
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
    await shot("viewer-wide");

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
    assert.equal(await text(".files-tile .dr-stats strong"), "1 file");
    await shot("changes-wide");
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
        assert.equal(
            await evaluate(
                'return JSON.stringify(getComputedStyle(document.querySelector(".sheet .file-tools")).position)',
            ),
            "static",
        );
        await shot("sheet-phone");
        await page.evaluate('(await import("/store.js")).closeSheet()');
        await gone(".sheet");
        await files('show("changes")');
        await has('.files-tile[role="dialog"] .files-back');
        await shot("changes-phone");
        await press(".files-back");
        await gone(".files-tile");
        await page.setViewport(DESKTOP);
    },
);

test(
    "its look comes and goes with it, and a sheet keeps the file's buttons in sight",
    real,
    async () => {
        const styled = (expected: boolean) =>
            until(
                () =>
                    evaluate<boolean>(`
                    const probe = document.body.appendChild(Object.assign(document.createElement("div"), { className: "ft-row" }));
                    const { display } = getComputedStyle(probe);
                    probe.remove();
                    return JSON.stringify((display === "flex") === ${expected});
                `),
                expected ? "the look to come" : "the look to go",
            );

        await styled(true);
        await tap("notes.log");
        await has('.sheet .file-line[data-line="3"]');
        assert.equal(
            await evaluate(
                'return JSON.stringify(getComputedStyle(document.querySelector(".sheet .file-tools")).position)',
            ),
            "sticky",
        );
        await page.evaluate('(await import("/store.js")).closeSheet()');
        await gone(".sheet");
        await app.setExtensionEnabled(owner(app), "pocket-files.ts", false);
        await styled(false);
        await app.setExtensionEnabled(owner(app), "pocket-files.ts", true);
        await styled(true);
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
    },
);

test(
    "an invitation to one session opens files as before, with none of the owner's modules",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "extra.ts", true);

        const steers = app.config.addUser("Steers one", "guest", [String(id)]);
        const views = app.config.addUser("Views one", "viewer", [String(id)]);
        const mine = page;

        try {
            for (const { token, user } of [steers, views]) {
                const guests = new Browsers({
                    dataDir: join(root, `files-guest-${user.role}`),
                    load: async () => undefined,
                    save: () => {},
                });

                try {
                    page = await guests.open(1);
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
                            `return JSON.stringify((await import("/store.js")).store.state.server.ui.some((each) => each.module === "extra"))`,
                        ),
                        false,
                    );
                    await tap("notes.log");

                    if (user.role === "guest") {
                        await has('.sheet .file-line[data-line="3"]');
                        assert.equal(await text('.sheet button[aria-label="Count lines"]'), "");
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
                    await guests.closeAll({ final: true });
                }
            }
        } finally {
            page = mine;
            app.config.removeUser(steers.user.id);
            app.config.removeUser(views.user.id);
            await app.setExtensionEnabled(owner(app), "extra.ts", false);
        }
    },
);
