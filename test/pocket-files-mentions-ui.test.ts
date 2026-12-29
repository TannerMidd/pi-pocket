// @ in the message box with Files as a module: its paths match, go in, and keep the caret as they did when the app had
// them, another module's rows stay below them, and turning Files off takes only its own away.
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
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
const BOX = ".composer textarea";
const repo = join(work, "mentionsmod");
const sent: string[] = [];

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base: string;
let id: ConversationId;

const evaluate = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;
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

before(async () => {
    if (real.skip) {
        return;
    }

    for (const file of [
        "app.md",
        "main.ts",
        "my notes/a b.md",
        "src/app.test.ts",
        "src/server/app.ts",
    ]) {
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), "one\n");
    }

    execFileSync("git", ["init", "-q"], { cwd: repo });

    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });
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
            sent.push(lastText(request as never).text);

            return fauxAssistantMessage([fauxText("Read.")]);
        }),
    );
    id = await newSession(app, repo);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "pocket-files-mentions-ui"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${id}`);
    await page.waitFor({ selector: BOX });
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "@ lists a folder, matches the whole tree, and puts a path in at the caret",
    real,
    async () => {
        await type("@");
        await shows(["my notes/ |", "src/ |", "app.md |", "main.ts |"]);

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
        assert.equal(await hint(), "No file matches “zzz”: the @ goes as typed.");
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
    "an invitation to one session gets the same paths, and none of the owner's sources",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "issues.ts", true);

        const steers = app.config.addUser("Steers one", "guest", [String(id)]);
        const views = app.config.addUser("Views one", "viewer", [String(id)]);
        const mine = page;

        try {
            for (const { token, user } of [steers, views]) {
                const guests = new Browsers({
                    dataDir: join(root, `mentions-${user.role}`),
                    load: async () => undefined,
                    save: () => {},
                });

                try {
                    page = await guests.open(1);
                    await page.setViewport(DESKTOP);
                    await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
                    await page.navigate(`${base}/s/${id}`);
                    await page.waitFor({ selector: '[data-part="reply"]' });

                    if (user.role === "guest") {
                        await type("@main");
                        await shows(["[main].ts |"]);
                        // Longer than a source waits.
                        await page.evaluate("await new Promise((done) => setTimeout(done, 400))");
                        assert.deepEqual(await rows(), ["[main].ts |"]);
                    } else {
                        assert.equal(
                            await evaluate(
                                `return JSON.stringify(document.querySelector(${JSON.stringify(BOX)}))`,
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
        }
    },
);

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
