// Local artifact downloads: ZIP conflict avoidance, HTTP API, access control, and browser UI.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import type { ConversationId } from "@earendil-works/pi-durable";
import { buildArtifactDownload } from "../src/server/artifact-download.ts";
import { Chromium } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { ArtifactSharesDoc, type ArtifactType } from "../src/server/docs.ts";
import createArtifacts from "../src/server/extensions/artifacts.ts";
import type { PocketHost } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";
import * as h from "./helpers.ts";

let app: h.App;
let server: Server;
let base = "";
let calls = 0;
let shareRequests = 0;

const tool = createArtifacts({} as PocketHost).tools![0]!;

before(async () => {
    app = await h.openApp(h.scriptedModel());
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((req, res) => {
        if (req.url?.includes("/shares")) {
            shareRequests += 1;
        }

        handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    h.cleanUp();
});

const newSession = async () => (await app.commands.createSession(h.owner(app), { cwd: h.work })).id;
const shareIds = async () =>
    Object.keys((await app.harness.snapshot(ArtifactSharesDoc, h.context))?.items ?? {});

const publish = (session: ConversationId, args: Record<string, unknown>) =>
    tool.execute(
        args as never,
        {
            conversationId: session,
            taskId: 4000 + ++calls,
            callId: `dl-${calls}`,
            agent: async () => ({ cwd: h.work }),
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: app.harness.commit.bind(app.harness),
        } as never,
        h.context,
    );

function unzip(buf: Buffer): Map<string, Buffer> {
    const eocd = buf.length - 22;

    assert.equal(buf.readUInt32LE(eocd), 0x06054b50, "ZIP EOCD");

    const out = new Map<string, Buffer>();
    let off = buf.readUInt32LE(eocd + 16);

    for (let i = 0; i < buf.readUInt16LE(eocd + 10); i += 1) {
        const method = buf.readUInt16LE(off + 10);
        const size = buf.readUInt32LE(off + 20);
        const nameLen = buf.readUInt16LE(off + 28);
        const local = buf.readUInt32LE(off + 42);
        const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
        const data = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(data, data + size);

        assert.equal(out.has(name), false, `duplicate entry: ${name}`);
        out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
        off += 46 + nameLen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
    }

    return out;
}

function unpack(id: string, type: ArtifactType, content: string, assets: [string, string][]) {
    const entries = unzip(
        buildArtifactDownload(id, {
            meta: { type },
            version: 1,
            content,
            assets: assets.map(([name, text]) => ({ name, bytes: Buffer.from(text) })),
        }).bytes,
    );
    const files = new Set([...entries.keys()].map((name) => name.toLowerCase()));

    for (const name of entries.keys()) {
        const parts = name.split("/");

        for (let i = 1; i < parts.length; i += 1) {
            const dir = parts.slice(0, i).join("/").toLowerCase();

            assert.equal(files.has(dir), false, `path conflict: ${dir} vs ${name}`);
        }
    }

    return entries;
}

function get(
    session: ConversationId,
    artifact: string,
    query = "",
    token: string | null = app.config.ownerToken,
    method = "GET",
) {
    const headers: Record<string, string> = {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(method === "GET" ? {} : { "x-pocket": "1" }),
    };
    const path = `/api/c/${session}/artifacts/${encodeURIComponent(artifact)}/download${query}`;

    return fetch(`${base}${path}`, { method, headers });
}

test("ZIP main-entry avoids file and directory-prefix conflicts on primary and fallback names", () => {
    const fileClash = unpack("demo", "html", "<p>main</p>", [
        ["index.html", "a"],
        ["demo.html", "b"],
    ]);

    assert.equal(fileClash.get("demo-1.html")!.toString("utf8"), "<p>main</p>");
    assert.equal(fileClash.get("index.html")!.toString("utf8"), "a");

    const dirClash = unpack("demo", "html", "<p>dir</p>", [
        ["index.html/style.css", "s1"],
        ["INDEX.HTML/c.js", "s2"],
        ["demo.html/a.css", "s3"],
        ["demo-1.html/b.css", "s4"],
    ]);

    assert.equal(dirClash.get("demo-2.html")!.toString("utf8"), "<p>dir</p>");
    assert.equal(dirClash.get("index.html/style.css")!.toString("utf8"), "s1");
    assert.equal(dirClash.get("INDEX.HTML/c.js")!.toString("utf8"), "s2");
    assert.equal(dirClash.get("demo.html/a.css")!.toString("utf8"), "s3");
    assert.equal(dirClash.get("demo-1.html/b.css")!.toString("utf8"), "s4");

    const md = unpack("notes", "markdown", "# Main", [["notes.md/x.txt", "x"]]);
    const svg = unpack("chart", "svg", "<svg/>", [["chart.svg/y.txt", "y"]]);

    assert.equal(md.get("notes-1.md")!.toString("utf8"), "# Main");
    assert.equal(md.get("notes.md/x.txt")!.toString("utf8"), "x");
    assert.equal(svg.get("chart-1.svg")!.toString("utf8"), "<svg/>");
    assert.equal(svg.get("chart.svg/y.txt")!.toString("utf8"), "y");
});

test("HTTP downloads serve raw files, versions, ZIPs, enforce access, and create no shares", async () => {
    const session = await newSession();
    const otherSession = await newSession();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const pngPath = join(mkdtempSync(join(h.work, "dl-")), "dot.png");
    const v1Html = "<!doctype html><html><body><h1>V1</h1></body></html>";
    const v2Html = '<!doctype html><html><link rel="stylesheet" href="app.css"></html>';
    const rawMd = "# Title\n\nSome **markdown**.\n";
    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';

    writeFileSync(pngPath, png);
    await publish(session, { id: "page", title: "Page", content: v1Html });
    await publish(session, {
        id: "page",
        title: "Page",
        content: v2Html,
        assets: [
            { name: "app.css", content: "body{color:red}" },
            { name: "img/dot.png", path: pngPath },
        ],
    });
    await publish(session, { id: "doc", title: "Doc", type: "markdown", content: rawMd });
    await publish(session, { id: "icon", title: "Icon", type: "svg", content: rawSvg });

    const sharesBefore = await shareIds();
    const v1 = await get(session, "page", "?version=1");
    const v1Body = await v1.text();

    assert.equal(v1.status, 200);
    assert.equal(v1.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(v1.headers.get("content-disposition") ?? "", /filename="page-v1\.html"/);
    assert.equal(v1.headers.get("x-content-type-options"), "nosniff");
    assert.equal(v1.headers.get("cache-control"), "no-store");
    assert.equal(v1Body, v1Html);
    assert.doesNotMatch(v1Body, /pocket-bridge|<base /);

    const md = await get(session, "doc");
    const svg = await get(session, "icon");
    const head = await get(session, "doc", "?version=1", app.config.ownerToken, "HEAD");

    assert.equal(md.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(await md.text(), rawMd);
    assert.equal(svg.headers.get("content-type"), "image/svg+xml");
    assert.equal(await svg.text(), rawSvg);
    assert.equal(head.status, 200);
    assert.match(head.headers.get("content-disposition") ?? "", /filename="doc-v1\.md"/);
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    assert.equal((await get(session, "page", "?version=0")).status, 400);
    assert.equal((await get(session, "page", "?version=abc")).status, 400);
    assert.equal((await get(session, "page", "?version=99")).status, 404);
    assert.equal((await get(session, "missing")).status, 404);

    const v2 = await get(session, "page", "?version=2");
    const entries = unzip(Buffer.from(await v2.arrayBuffer()));

    assert.equal(v2.status, 200);
    assert.equal(v2.headers.get("content-type"), "application/zip");
    assert.match(v2.headers.get("content-disposition") ?? "", /filename="page-v2\.zip"/);
    assert.deepEqual([...entries.keys()].sort(), ["app.css", "img/dot.png", "index.html"]);
    assert.equal(entries.get("index.html")!.toString("utf8"), v2Html);
    assert.equal(entries.get("app.css")!.toString("utf8"), "body{color:red}");
    assert.deepEqual(entries.get("img/dot.png")!, png);

    const { client, field } = h.fakeTab(session, h.owner(app));

    await app.attach(client);
    const items = field("artifacts") as { id: string; versions: { assets?: number }[] }[];
    const meta = items.find((item) => item.id === "page")!;

    assert.equal(meta.versions[0]!.assets, undefined);
    assert.equal(meta.versions[1]!.assets, 2);
    app.detach(client);

    const viewer = app.config.addUser("Reader", "viewer", [String(session)]);
    const other = app.config.addUser("Other", "guest", [String(otherSession)]);

    assert.equal((await get(session, "doc", "", null)).status, 401);
    assert.equal((await get(session, "doc", "", viewer.token)).status, 200);
    assert.equal((await get(session, "doc", "", other.token)).status, 404);
    assert.deepEqual(await shareIds(), sharesBefore);
});

const browser = findBrowser();

test(
    "Chromium Share sheet downloads viewed v1 HTML and v2 ZIP without creating shares",
    { skip: browser === undefined ? "no Chromium-based browser" : false },
    async () => {
        const session = await newSession();
        const v1Html = "<!doctype html><html><body><h1>Report v1</h1></body></html>";
        const v2Html = '<!doctype html><html><link rel="stylesheet" href="theme.css"></html>';
        const css = "h1 { color: #369; }\n";

        await publish(session, { id: "report", title: "Report", content: v1Html });
        await publish(session, {
            id: "report",
            title: "Report",
            content: v2Html,
            assets: [{ name: "theme.css", content: css }],
        });

        const sharesBefore = await shareIds();
        const chrome = await Chromium.launch(browser!, mkdtempSync(join(h.root, "dl-prof-")), []);

        try {
            const cdp = chrome.connection;

            const open = async (token: string) => {
                const dir = mkdtempSync(join(h.root, "dl-browser-"));
                const ctx = (
                    await cdp.send("Target.createBrowserContext", { disposeOnDetach: false })
                ).browserContextId as string;

                await cdp.send("Browser.setDownloadBehavior", {
                    behavior: "allow",
                    downloadPath: dir,
                    browserContextId: ctx,
                });
                const { targetId } = await cdp.send("Target.createTarget", {
                    url: "about:blank",
                    browserContextId: ctx,
                });
                const sid = (await cdp.send("Target.attachToTarget", { targetId, flatten: true }))
                    .sessionId as string;
                const run = async (expression: string) =>
                    (
                        (
                            await cdp.send(
                                "Runtime.evaluate",
                                { expression, returnByValue: true },
                                sid,
                            )
                        ).result as { value: unknown }
                    ).value;
                const wait = (expr: string) => h.until(async () => Boolean(await run(expr)), expr);

                await cdp.send(
                    "Page.navigate",
                    { url: `${base}/login?token=${encodeURIComponent(token)}` },
                    sid,
                );
                await wait(`location.pathname === '/' || location.pathname.startsWith('/s/')`);
                await cdp.send("Page.navigate", { url: `${base}/s/${session}` }, sid);
                await wait(`!!document.querySelector('.topbar [aria-label="Menu"]')`);
                await run(`document.querySelector('.topbar [aria-label="Menu"]').click()`);
                await wait(
                    `document.querySelector('.nav-menu [data-place="artifacts"]')?.textContent.includes('1')`,
                );
                await run(`document.querySelector('.nav-menu [data-place="artifacts"]').click()`);
                await wait(`!!document.querySelector('.artifact-card')`);
                await run(`document.querySelector('.artifact-card').click()`);

                await wait(`!!document.querySelector('.viewer-head select[aria-label="Version"]')`);
                // A narrow pane in a wide window must not lose the title or push Close off the edge.
                assert.equal(
                    await run(`(() => {
                        const viewer = document.querySelector('.viewer');
                        const head = viewer.querySelector('.viewer-head');
                        viewer.style.width = '360px';
                        const fits = head.scrollWidth <= head.clientWidth &&
                            head.querySelector('.viewer-title').clientWidth > 0 &&
                            head.querySelector('.viewer-close').getBoundingClientRect().right <=
                                head.getBoundingClientRect().right;
                        viewer.style.width = '';
                        return fits;
                    })()`),
                    true,
                    "the artifact toolbar fits the pane",
                );

                return async (ver: number, name: string, expect?: string) => {
                    await run(
                        `(() => { const s = document.querySelector('.viewer-head select[aria-label="Version"]'); s.value = "${ver}"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`,
                    );
                    await wait(
                        `document.querySelector('.viewer-title')?.textContent?.includes('version ${ver}')`,
                    );
                    await run(
                        `[...document.querySelectorAll('.viewer-head button')].find((b) => b.textContent.trim() === 'Share').click()`,
                    );
                    await wait(
                        `!!document.querySelector('[data-sheet="artifact-share"] a[download]')`,
                    );

                    if (expect) {
                        await wait(
                            `document.querySelector('[data-sheet="artifact-share"]')?.textContent?.includes(${JSON.stringify(expect)})`,
                        );
                    }

                    const sheet = (await run(
                        `({ text: document.querySelector('[data-sheet="artifact-share"]').textContent, label: document.querySelector('[data-sheet="artifact-share"] a[download]').textContent.trim() })`,
                    )) as { text: string; label: string };

                    await run(
                        `document.querySelector('[data-sheet="artifact-share"] a[download]').click()`,
                    );
                    const file = join(dir, name);

                    await h.until(
                        () =>
                            existsSync(file) &&
                            !readdirSync(dir).some((entry) => entry.endsWith(".crdownload")),
                        name,
                    );
                    await run(
                        `document.querySelector('[data-sheet="artifact-share"] button[aria-label="Close"]').click()`,
                    );

                    return { file, ...sheet };
                };
            };

            const ownerSave = await open(app.config.ownerToken);
            const ownerV1 = await ownerSave(1, "report-v1.html", "Publish link");
            const ownerV2 = await ownerSave(2, "report-v2.zip", "No published links yet.");

            assert.equal(readFileSync(ownerV1.file, "utf8"), v1Html);
            const entries = unzip(readFileSync(ownerV2.file));

            assert.deepEqual([...entries.keys()].sort(), ["index.html", "theme.css"]);
            assert.equal(entries.get("index.html")!.toString("utf8"), v2Html);
            assert.equal(entries.get("theme.css")!.toString("utf8"), css);

            const viewer = app.config.addUser("SheetReader", "viewer", [String(session)]);
            const sharesBeforeViewer = shareRequests;
            const readerV1 = await (await open(viewer.token))(1, "report-v1.html");

            assert.equal(readerV1.label, "Download v1");
            assert.doesNotMatch(
                readerV1.text,
                /Publish link|No published links yet|Reading the links/,
            );
            assert.equal(readFileSync(readerV1.file, "utf8"), v1Html);
            assert.equal(shareRequests, sharesBeforeViewer);
            assert.deepEqual(await shareIds(), sharesBefore);
        } finally {
            chrome.kill();
        }
    },
);
