// A tap on a path in one of Pi's replies: the file opens under its own path, several are listed a line each, and a path
// to nothing leads to the nearest folder. On a phone's sheet and in the Files tile.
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
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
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
const repo = join(work, "hptnet");
const REPLY = [
    "I updated the project notes in `hptnet/AGENTS.md`.",
    "",
    "Two files export the client: see `src/client.ts:2`.",
    "",
    "The old notes were in `docs/old/gone.md`.",
].join("\n");

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;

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
const tap = (path: string) => press(`.md code[data-path="${path}"]`);
/** The sheet has slid away and its history entry is gone: until then the page may drop a tap. */
const closed = () =>
    until(
        () =>
            evaluate<boolean>(
                `return JSON.stringify(document.querySelector(".sheet") === null && !history.state?.pocket?.layers);`,
            ),
        "the sheet to go",
    );

const close = async () => {
    await page.evaluate(`(await import("/store.js")).closeSheet()`);
    await closed();
};

before(async () => {
    if (real.skip) {
        return;
    }

    for (const [path, content] of [
        ["AGENTS.md", "# hptnet\n\nRun the tests with `make check`.\n"],
        ["packages/web/src/client.ts", "// web\nexport const web = 1;\n"],
        ["packages/server/src/client.ts", "// server\nexport const server = 2;\n"],
        ["docs/guide.md", "# Guide\n"],
    ] as const) {
        mkdirSync(join(repo, path, ".."), { recursive: true });
        writeFileSync(join(repo, path), content);
    }

    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });

    for (const name of ["table-viewer.ts", "table-viewer.js"]) {
        copyFileSync(
            join(import.meta.dirname, "../docs/examples/table-viewer", name),
            join(dropIns, name),
        );
    }

    writeFileSync(
        join(dropIns, "probe.ts"),
        `/** Inspect a file. */\nexport default (_, web) => { web.client("probe.js"); };`,
    );
    writeFileSync(
        join(dropIns, "probe.js"),
        `export default (pocket) => {
            pocket.fileViewer({
                id: "info", title: "Info", extensions: ["bin", "md", "html"], reads: "bytes",
                component({ file, bytes }) {
                    if (file.name === "broken.md") {
                        throw new Error("bad viewer");
                    }

                    window.probeBytes = bytes;
                    return pocket.html\`<p class="probe">\${file.name}</p>\`;
                },
            });
        };`,
    );
    writeFileSync(
        join(repo, "data.CSV"),
        'Name,Note\nAda,"<b>One, two</b>"\n' + "a,b\n".repeat(3100),
    );
    writeFileSync(join(repo, "page.html"), "<h1>Page</h1>");
    writeFileSync(join(repo, "broken.md"), "# Still readable");
    writeFileSync(join(repo, "bytes.bin"), Buffer.from([0, 1, 2]));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    app = await openApp(scriptedModel(() => fauxAssistantMessage([fauxText(REPLY)])));
    const id = await newSession(app, repo);

    await say(app, id, "Update the notes");
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: join(root, "find-file-ui"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(PHONE);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${id}`);
    await has('.md code[data-path="hptnet/AGENTS.md"]');
    await waitForModules(page, "pocket-files");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "a path with the folder's name repeated opens the file and shows its own path",
    real,
    async () => {
        await tap("hptnet/AGENTS.md");
        await has(".sheet .file-viewer .md");
        assert.match(await text(".sheet .file-path"), /^AGENTS\.md · /);
        await close();
    },
);

test("several files are a line each, and a tap opens one at the line asked for", real, async () => {
    await tap("src/client.ts:2");
    await has(".sheet .file-match");
    assert.deepEqual(
        await evaluate(
            `return JSON.stringify([...document.querySelectorAll(".file-match")].map((row) => [row.textContent.replace(/\\s+/g, ""), row.scrollWidth <= row.clientWidth, row.clientHeight < 60]));`,
        ),
        [
            ["packages/server/src/client.ts", true, true],
            ["packages/web/src/client.ts", true, true],
        ],
    );
    await press('.file-match[title$="/web/src/client.ts"]');
    await has('.sheet .file-line.on[data-line="2"]');
    assert.match(await text(".sheet .file-path"), /^packages\/web\/src\/client\.ts · /);
    await close();
});

test(
    "a path to nothing says so and opens the file browser at the nearest folder",
    real,
    async () => {
        await tap("docs/old/gone.md");
        await has(".sheet .file-absent button");
        assert.equal(
            await text(".sheet .file-absent"),
            "docs/old/gone.md is not there. Browse docs",
        );
        await press(".sheet .file-absent button");
        await has('.files-tile .ft-row[data-path$="/docs/guide.md"]');
        await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").hide()`);
        await closed();
    },
);

test("the Files tile opens the same file, and marks it in the tree", real, async () => {
    await page.setViewport(DESKTOP);
    await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").show("files")`);
    await has(".files-tile .ft-tree .ft-row[data-path]");
    await tap("hptnet/AGENTS.md");
    await has('.files-tile .ft-row.on[data-path$="/hptnet/AGENTS.md"]');
    await has(".files-tile .file-viewer .md");
    assert.equal(
        await evaluate(
            `return JSON.stringify(document.querySelector(".files-tile .ft-title").title);`,
        ),
        join(repo, "AGENTS.md"),
    );
    await tap("src/client.ts:2");
    await has(".files-tile .file-match");
    await press('.file-match[title$="/server/src/client.ts"]');
    await has('.files-tile .file-line.on[data-line="2"]');
    await tap("docs/old/gone.md");
    await has(".files-tile .file-absent button");
    await press(".files-tile .file-absent button");
    await has('.files-tile .ft-row[aria-expanded="true"][data-path$="/docs"]');
    await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").hide()`);
});

const picker = '.file-tools select[aria-label="File viewer"]';
const open = (path: string) =>
    page.evaluate(`(await import("/ui.js")).openFile(${JSON.stringify(path)})`);
const select = (value: string) =>
    page.evaluate(`
        const element = document.querySelector(${JSON.stringify(picker)});
        element.value = ${JSON.stringify(value)};
        element.dispatchEvent(new Event("change", { bubbles: true }));
    `);

test("a table is opt-in, remembers its type, and never takes over a line link", real, async () => {
    await page.setViewport(PHONE);
    await open("data.CSV");
    await has(".sheet .file-line");
    await app.setExtensionEnabled(owner(app), "table-viewer.ts", true);
    await has(picker);
    assert.equal(
        await evaluate(
            `return JSON.stringify(document.querySelector('select[aria-label="File viewer"]').value)`,
        ),
        "source",
    );
    await select("ext:table-viewer:table");
    await has(".file-viewer td");
    assert.equal(await text(".file-viewer td:nth-child(2)"), "<b>One, two</b>");
    assert.equal(
        await evaluate(
            `return JSON.stringify(!!document.querySelector(".file-viewer .file-line, .file-viewer td b"))`,
        ),
        false,
    );
    await close();
    await page.navigate(await evaluate<string>("return JSON.stringify(location.href)"));
    await has('.md code[data-path="hptnet/AGENTS.md"]');
    await waitForModules(page, "pocket-files", "table-viewer");
    await open("data.CSV:3050");
    await has('.sheet .file-line.on[data-line="3050"]');
    await close();
    await open("data.CSV");
    await has(".file-viewer td");
    await app.setExtensionEnabled(owner(app), "table-viewer.ts", false);
    await has(".sheet .file-line");
    await app.setExtensionEnabled(owner(app), "table-viewer.ts", true);
    await has(".file-viewer td");
    await select("source");
    await has(".sheet .file-line");
    await close();
});

test(
    "viewers keep Preview and Source separate, and a throw falls back to the built-in view",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "probe.ts", true);
        await open("page.html");
        await has(picker);
        await has(".sheet .file-line");
        await select("preview");
        await has('.file-tools [title^="Run scripts"]');
        await select("ext:probe:info");
        await has(".sheet .probe");
        assert.equal(
            await evaluate(
                `return JSON.stringify(!!document.querySelector('.file-tools [title^="Run scripts"]'))`,
            ),
            false,
        );
        await select("source");
        await has(".sheet .file-line");
        await close();
        await open("broken.md");
        await has(picker);
        await has(".sheet .file-viewer .md");
        await select("ext:probe:info");
        await has('.file-tools option[value="ext:probe:info"]:checked');
        await has(".sheet .file-viewer .md");
        assert.equal(await text(".sheet .file-viewer .md"), "Still readable");
        await close();
    },
);

test(
    "a binary viewer gets bytes only on request, and loses them on close or disable",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "probe.ts", true);
        await open("bytes.bin");
        await has(".sheet .probe");
        assert.equal(
            await evaluate(
                `return JSON.stringify(performance.getEntriesByType("resource").some(e => e.name.includes("/download?")))`,
            ),
            false,
        );
        assert.deepEqual(
            await evaluate(`return JSON.stringify([...new Uint8Array(await window.probeBytes())])`),
            [0, 1, 2],
        );
        // In the browser's REPL a top-level `const fetch` would hide the replacement from the file reader.
        await page.evaluate(`
            const originalFetch = window.fetch;
            window.fetch = (url, init) => {
                if (!String(url).includes("/download?")) {
                    return originalFetch(url, init);
                }

                window.download = init.signal;
                return new Promise((_, reject) => {
                    init.signal.addEventListener("abort", () => reject(init.signal.reason));
                });
            };
            try {
                window.probeBytes().catch(() => {});
            } finally {
                window.fetch = originalFetch;
            }
        `);
        assert.equal(await evaluate("return JSON.stringify(window.download.aborted)"), false);
        await close();
        assert.equal(await evaluate("return JSON.stringify(window.download.aborted)"), true);
        const stale = () =>
            evaluate(
                `return JSON.stringify(await window.probeBytes().then(() => false, () => true))`,
            );

        assert.equal(await stale(), true);
        await open("bytes.bin");
        await has(".sheet .probe");
        await app.setExtensionEnabled(owner(app), "probe.ts", false);
        await has(".sheet .file-viewer > p.muted");
        assert.equal(await text(".sheet .file-viewer > p.muted"), "Binary file.");
        assert.equal(await stale(), true);
        await close();
    },
);

test("quotes, punctuation, lines, and fragments still name the path", real, async () => {
    const marks = await evaluate<(string | null)[]>(`
        const { h, render } = await import("preact");
        const { Markdown, splitLine } = await import("/ui.js");
        const host = document.createElement("div");
        document.body.append(host);
        const code = ['"src/a.ts"', "src/a.ts.", "src/a.ts,", "src/a.ts:12", "src/a.ts:12:5", "src/a.ts#l12",
            "docs/api.md#errors", '"my docs/a b.md"', '"git diff src/a.ts"', '"my docs/a b"', '"see a.ts and b/c.ts"', "~/a.md.", "../a.ts", "a.ts", "..", "git diff src/a.ts",
            "store.state.", "owner/site.io#12", "localhost:3000"];
        const windows = ["C:\\\\work\\\\app\\\\a.ts", "C:\\\\work\\\\a.ts:12", "d:/work/Q2 review/", "C:\\\\"];
        const links = ["src/a.ts#L12", "a.md#part", "a.md:42#part", "./a.md:42", "a%23b/c.md", "/a/page#part",
            "https://x.dev/a.md#L3", "#part"];
        const text = [...code.map((each) => "\`" + each + "\`"), ...links.map((each) => "[x](" + each + ")")].join("\\n\\n");
        render(h(Markdown, { text }), host);
        const drives = document.createElement("div");
        render(h(Markdown, { text: [...windows.map((each) => "\`" + each + "\`"),
            "[x](C:\\\\work\\\\a.ts)", "[x](C:/work/a.ts#L3)", "[x](c:alert)"].join("\\n\\n") }), drives);
        const out = [...host.querySelectorAll("code, a")].map((each) => each.dataset.path ?? null);
        const lines = ["a.ts:12", "a.ts:12-20", "a.ts:12:5", "a.ts#L12-L20", "a.ts"].map((each) => splitLine(each));
        render(null, host);
        host.remove();
        return JSON.stringify([...out, JSON.stringify(lines),
            JSON.stringify([...drives.querySelectorAll("code, a")].map((each) => each.dataset.path ?? null))]);
    `);

    assert.deepEqual(marks.slice(0, 19), [
        "src/a.ts",
        "src/a.ts",
        "src/a.ts",
        "src/a.ts:12",
        "src/a.ts:12:5",
        "src/a.ts#l12",
        "docs/api.md",
        "my docs/a b.md",
        null,
        null,
        null,
        "~/a.md",
        "../a.ts",
        "a.ts",
        null,
        null,
        null,
        null,
        null,
    ]);
    assert.deepEqual(marks.slice(19, 27), [
        "src/a.ts:12",
        "a.md",
        // As written: the server tries more places for a path without `./`.
        "a.md:42",
        "./a.md:42",
        null,
        null,
        null,
        null,
    ]);
    assert.deepEqual(JSON.parse(marks[27]!), [
        { path: "a.ts", line: 12 },
        { path: "a.ts", line: 12 },
        { path: "a.ts", line: 12 },
        { path: "a.ts", line: 12 },
        { path: "a.ts" },
    ]);
    assert.deepEqual(JSON.parse(marks[28]!), [
        "C:\\work\\app\\a.ts",
        "C:\\work\\a.ts:12",
        "d:/work/Q2 review/",
        null,
        "C:\\work\\a.ts",
        "C:/work/a.ts:3",
        null,
    ]);
});
