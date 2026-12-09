// Local artifact downloads: raw native files, ZIP bundles with local assets, version selection, access, and real browser UI.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    buildArtifactDownload,
    contentDisposition,
    safeArtifactStem,
} from "../src/server/artifact-download.ts";
import { Chromium, type Connection } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { ArtifactSharesDoc } from "../src/server/docs.ts";
import createArtifacts from "../src/server/extensions/artifacts.ts";
import type { PocketHost } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";

let app: App;
let server: Server;
let base = "";
let calls = 0;

const tools = createArtifacts({} as PocketHost).tools!;

before(async () => {
    app = await openApp(scriptedModel());
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

async function newSession(): Promise<ConversationId> {
    const { id } = await app.commands.createSession(owner(app), { cwd: work });

    return id;
}

async function publishArtifact(session: ConversationId, args: Record<string, unknown>) {
    return tools[0]!.execute(
        args as never,
        {
            conversationId: session,
            taskId: 4000 + ++calls,
            callId: `dl-${calls}`,
            agent: async () => ({ cwd: work }),
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: app.harness.commit.bind(app.harness),
        } as never,
        context,
    );
}

/** Parse a ZIP32 archive produced by `zip()` into `{ name -> uncompressed bytes }`. */
function unzip(archive: Buffer): Map<string, Buffer> {
    assert.ok(archive.length >= 22, "archive must be at least EOCD size");
    assert.equal(archive.readUInt32LE(0), 0x04034b50, "ZIP local header magic");

    let eocdOffset = -1;

    for (let i = archive.length - 22; i >= Math.max(0, archive.length - 65557); i -= 1) {
        if (archive.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }

    assert.ok(eocdOffset !== -1, "ZIP EOCD signature found");

    const entryCount = archive.readUInt16LE(eocdOffset + 10);
    const centralStart = archive.readUInt32LE(eocdOffset + 16);
    const out = new Map<string, Buffer>();
    let offset = centralStart;

    for (let i = 0; i < entryCount; i += 1) {
        assert.equal(archive.readUInt32LE(offset), 0x02014b50, "central directory header magic");

        const method = archive.readUInt16LE(offset + 10);
        const compressedSize = archive.readUInt32LE(offset + 20);
        const uncompressedSize = archive.readUInt32LE(offset + 24);
        const nameLength = archive.readUInt16LE(offset + 28);
        const extraLength = archive.readUInt16LE(offset + 30);
        const commentLength = archive.readUInt16LE(offset + 32);
        const localOffset = archive.readUInt32LE(offset + 42);
        const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");

        assert.equal(archive.readUInt32LE(localOffset), 0x04034b50, "local file header magic");

        const localNameLength = archive.readUInt16LE(localOffset + 26);
        const localExtraLength = archive.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = archive.subarray(dataStart, dataStart + compressedSize);
        let bytes: Buffer;

        if (method === 0) {
            bytes = Buffer.from(compressed);
        } else if (method === 8) {
            bytes = inflateRawSync(compressed);
        } else {
            throw new Error(`Unsupported ZIP compression method: ${method}`);
        }

        assert.equal(bytes.length, uncompressedSize, `size mismatch for ${name}`);
        assert.equal(out.has(name), false, `duplicate ZIP entry: ${name}`);
        out.set(name, bytes);
        offset += 46 + nameLength + extraLength + commentLength;
    }

    return out;
}

async function fetchDownload(
    session: ConversationId,
    artifact: string,
    query = "",
    token: string | null = app.config.ownerToken,
    method = "GET",
): Promise<Response> {
    const headers: Record<string, string> = {};

    if (token !== null) {
        headers.authorization = `Bearer ${token}`;
    }

    if (method !== "GET") {
        headers["x-pocket"] = "1";
    }

    return fetch(
        `${base}/api/c/${session}/artifacts/${encodeURIComponent(artifact)}/download${query}`,
        {
            method,
            headers,
        },
    );
}

test("filename sanitization, RFC 6266 Content-Disposition, and archive main-entry collision fallback", () => {
    assert.equal(safeArtifactStem("pricing-page"), "pricing-page");
    assert.equal(safeArtifactStem("../bad/path"), "bad-path");
    assert.equal(safeArtifactStem("..."), "artifact");
    assert.equal(safeArtifactStem("   "), "artifact");
    assert.equal(safeArtifactStem(""), "artifact");

    assert.equal(
        contentDisposition("demo-v1.html"),
        "attachment; filename=\"demo-v1.html\"; filename*=UTF-8''demo-v1.html",
    );
    assert.equal(
        contentDisposition('a"b (1).md'),
        "attachment; filename=\"a_b (1).md\"; filename*=UTF-8''a%22b%20%281%29.md",
    );

    // Collision when an HTML bundle already has `index.html` AND `<safeId>.html`.
    const htmlCollision = buildArtifactDownload("demo", {
        meta: { type: "html", title: "Demo" },
        version: 3,
        content: "<p>main</p>",
        assets: [
            { name: "index.html", bytes: Buffer.from("<p>asset index</p>") },
            { name: "demo.html", bytes: Buffer.from("<p>asset demo</p>") },
        ],
    });

    assert.equal(htmlCollision.filename, "demo-v3.zip");
    assert.equal(htmlCollision.contentType, "application/zip");
    const htmlEntries = unzip(htmlCollision.bytes);

    assert.deepEqual([...htmlEntries.keys()].sort(), ["demo-1.html", "demo.html", "index.html"]);
    assert.equal(htmlEntries.get("demo-1.html")!.toString("utf8"), "<p>main</p>");
    assert.equal(htmlEntries.get("index.html")!.toString("utf8"), "<p>asset index</p>");
    assert.equal(htmlEntries.get("demo.html")!.toString("utf8"), "<p>asset demo</p>");

    // Collision for markdown and svg bundles.
    const mdCollision = buildArtifactDownload("notes", {
        meta: { type: "markdown", title: "Notes" },
        version: 1,
        content: "# Main",
        assets: [{ name: "notes.md", bytes: Buffer.from("# Asset") }],
    });
    const mdEntries = unzip(mdCollision.bytes);

    assert.deepEqual([...mdEntries.keys()].sort(), ["notes-1.md", "notes.md"]);
    assert.equal(mdEntries.get("notes-1.md")!.toString("utf8"), "# Main");

    const svgCollision = buildArtifactDownload("chart", {
        meta: { type: "svg", title: "Chart" },
        version: 2,
        content: "<svg/>",
        assets: [{ name: "chart.svg", bytes: Buffer.from("<svg id='a'/>") }],
    });
    const svgEntries = unzip(svgCollision.bytes);

    assert.deepEqual([...svgEntries.keys()].sort(), ["chart-1.svg", "chart.svg"]);
    assert.equal(svgEntries.get("chart-1.svg")!.toString("utf8"), "<svg/>");
});

test("native downloads return raw HTML, Markdown, and SVG bytes with exact headers", async () => {
    const session = await newSession();
    const rawHtml = "<!doctype html><html><body><h1>Plain HTML</h1></body></html>";
    const rawMarkdown = "# Heading\n\nSome **markdown** with `code`.\n";
    const rawSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>';

    await publishArtifact(session, { id: "page", title: "Page", type: "html", content: rawHtml });
    await publishArtifact(session, {
        id: "doc",
        title: "Doc",
        type: "markdown",
        content: rawMarkdown,
    });
    await publishArtifact(session, { id: "icon", title: "Icon", type: "svg", content: rawSvg });

    const htmlRes = await fetchDownload(session, "page");

    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(
        htmlRes.headers.get("content-disposition"),
        "attachment; filename=\"page-v1.html\"; filename*=UTF-8''page-v1.html",
    );
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(htmlRes.headers.get("cache-control"), "no-store");
    const htmlBody = await htmlRes.text();

    assert.equal(htmlBody, rawHtml);
    assert.doesNotMatch(htmlBody, /pocket-bridge|<base /);

    const mdRes = await fetchDownload(session, "doc");

    assert.equal(mdRes.status, 200);
    assert.equal(mdRes.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(
        mdRes.headers.get("content-disposition"),
        "attachment; filename=\"doc-v1.md\"; filename*=UTF-8''doc-v1.md",
    );
    assert.equal(await mdRes.text(), rawMarkdown);

    const svgRes = await fetchDownload(session, "icon");

    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get("content-type"), "image/svg+xml");
    assert.equal(
        svgRes.headers.get("content-disposition"),
        "attachment; filename=\"icon-v1.svg\"; filename*=UTF-8''icon-v1.svg",
    );
    assert.equal(await svgRes.text(), rawSvg);

    // HEAD returns headers and no body.
    const headRes = await fetchDownload(
        session,
        "doc",
        "?version=1",
        app.config.ownerToken,
        "HEAD",
    );

    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(
        headRes.headers.get("content-disposition"),
        "attachment; filename=\"doc-v1.md\"; filename*=UTF-8''doc-v1.md",
    );
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);
});

test("version selection, validation, and missing artifact/version errors", async () => {
    const session = await newSession();

    await publishArtifact(session, { id: "ver", title: "Ver", content: "<p>version 1</p>" });
    await publishArtifact(session, { id: "ver", title: "Ver", content: "<p>version 2</p>" });

    const v1 = await fetchDownload(session, "ver", "?version=1");

    assert.equal(v1.status, 200);
    assert.match(v1.headers.get("content-disposition") ?? "", /filename="ver-v1\.html"/);
    assert.equal(await v1.text(), "<p>version 1</p>");

    const v2 = await fetchDownload(session, "ver", "?version=2");

    assert.equal(v2.status, 200);
    assert.match(v2.headers.get("content-disposition") ?? "", /filename="ver-v2\.html"/);
    assert.equal(await v2.text(), "<p>version 2</p>");

    const latest = await fetchDownload(session, "ver", "?version=latest");

    assert.equal(latest.status, 200);
    assert.match(latest.headers.get("content-disposition") ?? "", /filename="ver-v2\.html"/);
    assert.equal(await latest.text(), "<p>version 2</p>");

    for (const bad of [
        "?version=0",
        "?version=-1",
        "?version=abc",
        "?version=1.5",
        "?version=01",
        "?version=",
    ]) {
        assert.equal((await fetchDownload(session, "ver", bad)).status, 400, bad);
    }

    assert.equal((await fetchDownload(session, "ver", "?version=99")).status, 404);
    assert.equal((await fetchDownload(session, "missing")).status, 404);

    for (const proto of ["__proto__", "constructor", "toString"]) {
        assert.equal((await fetchDownload(session, proto)).status, 404, proto);
    }
});

test("artifacts with bundled local assets download as a ZIP with raw main file and exact asset bytes", async () => {
    const session = await newSession();
    const dir = mkdtempSync(join(work, "dl-bundle-"));
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
    const pngPath = join(dir, "dot.png");
    const cssText = "body { color: #224466; background: #fafafa; }\n";
    const v1Html = "<!doctype html><html><body><h1>V1 Plain</h1></body></html>";
    const v2Html =
        '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><img src="images/dot.png"><h1>V2 Bundled</h1></body></html>';

    writeFileSync(pngPath, pngBytes);
    await publishArtifact(session, { id: "site", title: "Site", content: v1Html });
    await publishArtifact(session, {
        id: "site",
        title: "Site",
        content: v2Html,
        assets: [
            { name: "styles.css", content: cssText },
            { name: "images/dot.png", path: pngPath },
        ],
    });

    // v1 has no assets -> native HTML.
    const v1Res = await fetchDownload(session, "site", "?version=1");

    assert.equal(v1Res.status, 200);
    assert.equal(v1Res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(v1Res.headers.get("content-disposition") ?? "", /filename="site-v1\.html"/);
    assert.equal(await v1Res.text(), v1Html);

    // v2 has bundled assets -> ZIP archive.
    const v2Res = await fetchDownload(session, "site", "?version=2");

    assert.equal(v2Res.status, 200);
    assert.equal(v2Res.headers.get("content-type"), "application/zip");
    assert.equal(
        v2Res.headers.get("content-disposition"),
        "attachment; filename=\"site-v2.zip\"; filename*=UTF-8''site-v2.zip",
    );
    const zipBytes = Buffer.from(await v2Res.arrayBuffer());
    const entries = unzip(zipBytes);

    assert.deepEqual([...entries.keys()].sort(), ["images/dot.png", "index.html", "styles.css"]);
    assert.equal(entries.get("index.html")!.toString("utf8"), v2Html);
    assert.doesNotMatch(entries.get("index.html")!.toString("utf8"), /pocket-bridge|<base /);
    assert.equal(entries.get("styles.css")!.toString("utf8"), cssText);
    assert.deepEqual(entries.get("images/dot.png")!, pngBytes);

    // Asset named `index.html` causes main entry to fall back to `<safeId>.html`.
    await publishArtifact(session, {
        id: "clash",
        title: "Clash",
        content: "<h1>Main Clash</h1>",
        assets: [{ name: "index.html", content: "<h1>Asset Index</h1>" }],
    });
    const clashRes = await fetchDownload(session, "clash", "?version=1");

    assert.equal(clashRes.status, 200);
    assert.equal(clashRes.headers.get("content-type"), "application/zip");
    const clashEntries = unzip(Buffer.from(await clashRes.arrayBuffer()));

    assert.deepEqual([...clashEntries.keys()].sort(), ["clash.html", "index.html"]);
    assert.equal(clashEntries.get("clash.html")!.toString("utf8"), "<h1>Main Clash</h1>");
    assert.equal(clashEntries.get("index.html")!.toString("utf8"), "<h1>Asset Index</h1>");

    // Room view projects `assets` count only for versions with bundled local assets.
    const { client, field } = fakeTab(session, owner(app));

    await app.attach(client);
    const artifacts = field("artifacts") as {
        id: string;
        versions: { version: number; assets?: number }[];
    }[];
    const siteMeta = artifacts.find((each) => each.id === "site")!;

    assert.equal(siteMeta.versions[0]!.assets, undefined);
    assert.equal(siteMeta.versions[1]!.assets, 2);
    app.detach(client);
});

test("access control enforces session read rights and downloading never creates a share link", async () => {
    const session = await newSession();
    const otherSession = await newSession();

    await publishArtifact(session, { id: "secret", title: "Secret", content: "<p>private</p>" });

    const guest = app.config.addUser("Guest", "guest");
    const viewer = app.config.addUser("Viewer", "viewer");
    const scopedSame = app.config.addUser("Scoped Same", "guest", [String(session)]);
    const scopedViewer = app.config.addUser("Scoped Viewer", "viewer", [String(session)]);
    const scopedOther = app.config.addUser("Scoped Other", "guest", [String(otherSession)]);

    const sharesBefore = Object.keys(
        (await app.harness.snapshot(ArtifactSharesDoc, context))?.items ?? {},
    );

    // Unauthenticated -> 401.
    assert.equal((await fetchDownload(session, "secret", "", null)).status, 401);

    // Owner, guest, viewer, scoped guest/viewer to this session -> 200.
    for (const token of [
        app.config.ownerToken,
        guest.token,
        viewer.token,
        scopedSame.token,
        scopedViewer.token,
    ]) {
        const res = await fetchDownload(session, "secret", "", token);

        assert.equal(res.status, 200);
        assert.equal(await res.text(), "<p>private</p>");
    }

    // Scoped invitee to a DIFFERENT session -> refused (404 from requireSee).
    assert.equal((await fetchDownload(session, "secret", "", scopedOther.token)).status, 404);

    // Zero shares were created in ArtifactSharesDoc.
    const sharesAfter = Object.keys(
        (await app.harness.snapshot(ArtifactSharesDoc, context))?.items ?? {},
    );

    assert.deepEqual(sharesAfter, sharesBefore);
});

const chromiumExecutable = findBrowser();

/** Open a headless Chromium page with downloads saved into `downloadDir`. */
async function openDownloadPage(
    chromium: Chromium,
    downloadDir: string,
): Promise<{
    page: BrowserPage;
    contextId: string;
    waitDownload: (expectedName: string) => Promise<string>;
}> {
    const connection: Connection = chromium.connection;
    const { browserContextId } = await connection.send("Target.createBrowserContext", {
        disposeOnDetach: false,
    });

    await connection.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: downloadDir,
        browserContextId,
        eventsEnabled: true,
    });

    const { targetId } = await connection.send("Target.createTarget", {
        url: "about:blank",
        browserContextId,
    });
    const { sessionId } = await connection.send("Target.attachToTarget", {
        targetId,
        flatten: true,
    });
    const page = new BrowserPage({
        conversationId: 1,
        connection,
        session: sessionId,
        target: targetId,
        context: browserContextId,
        userAgent: chromium.userAgent,
        brand: { name: chromium.brand, version: chromium.version },
        viewport: { ...VIEWPORTS.desktop },
        changed: () => {},
        saved: () => {},
    });

    await page.init();

    const waitDownload = async (expectedName: string): Promise<string> => {
        const target = join(downloadDir, expectedName);

        await until(
            async () => {
                if (!existsSync(target)) {
                    return false;
                }

                const files = readdirSync(downloadDir);

                return !files.some((name) => name.endsWith(".crdownload"));
            },
            `downloaded file ${expectedName}`,
            20_000,
        );

        return target;
    };

    return { page, contextId: browserContextId, waitDownload };
}

test(
    "real Chromium Share sheet downloads selected version natively or as ZIP without publishing a link, and viewers can download",
    {
        skip:
            chromiumExecutable === undefined ? "no Chromium-based browser on this machine" : false,
    },
    async () => {
        const session = await newSession();
        const fixtureDir = mkdtempSync(join(work, "ui-dl-assets-"));
        const dotPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 99, 7]);
        const dotPath = join(fixtureDir, "dot.png");
        const cssText = "h1 { color: #336699; }\n";
        const reportV1 = "<!doctype html><html><body><h1>Report v1</h1></body></html>";
        const reportV2 =
            '<!doctype html><html><head><link rel="stylesheet" href="css/theme.css"></head><body><h1>Report v2</h1><img src="img/dot.png"></body></html>';
        const notesMd = "# Meeting Notes\n\n- Keep raw **markdown**\n";

        writeFileSync(dotPath, dotPng);
        await publishArtifact(session, { id: "report", title: "Report", content: reportV1 });
        await publishArtifact(session, {
            id: "report",
            title: "Report",
            content: reportV2,
            assets: [
                { name: "css/theme.css", content: cssText },
                { name: "img/dot.png", path: dotPath },
            ],
        });
        await publishArtifact(session, {
            id: "notes",
            title: "Notes",
            type: "markdown",
            content: notesMd,
        });

        const viewer = app.config.addUser("UI Viewer", "viewer");
        const sharesBefore = Object.keys(
            (await app.harness.snapshot(ArtifactSharesDoc, context))?.items ?? {},
        );
        const profileDir = mkdtempSync(join(root, "dl-chrome-profile-"));
        const ownerDownloads = mkdtempSync(join(root, "dl-owner-"));
        const viewerDownloads = mkdtempSync(join(root, "dl-viewer-"));
        const chromium = await Chromium.launch(chromiumExecutable!, profileDir, []);

        try {
            // 1. Owner flow: v1 plain HTML, v2 bundled ZIP, Markdown artifact.
            const ownerCtx = await openDownloadPage(chromium, ownerDownloads);
            const { page } = ownerCtx;
            const inPage = async <T>(script: string): Promise<T> =>
                JSON.parse(await page.evaluate(script)) as T;

            await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await page.navigate(`${base}/s/${session}`);
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('button[aria-label="Artifacts"]') !== null)`,
                    ),
                "Artifacts button",
                20_000,
            );
            // Wait until the session view has loaded its artifacts.
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('button[aria-label="Artifacts"] .badge')?.textContent?.trim() === "2")`,
                    ),
                "artifact badge count",
                20_000,
            );

            // Open Artifacts sheet -> open Report (defaults to latest v2).
            await page.evaluate(`document.querySelector('button[aria-label="Artifacts"]').click()`);
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify([...document.querySelectorAll('.artifact-card')].some((el) => el.textContent.includes('Report')))`,
                    ),
                "Report artifact card",
                15_000,
            );
            await page.evaluate(
                `[...document.querySelectorAll('.artifact-card')].find((el) => el.textContent.includes('Report')).click()`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('.viewer-head select[aria-label="Version"]') !== null)`,
                    ),
                "ArtifactViewer version select",
                15_000,
            );

            // Switch to v1, open Share, verify HTML format & download report-v1.html.
            await page.evaluate(`
                const select = document.querySelector('.viewer-head select[aria-label="Version"]');
                select.value = "1";
                select.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('.viewer-title')?.textContent?.includes('version 1') ?? false)`,
                    ),
                "switched to version 1",
                10_000,
            );
            await page.evaluate(
                `[...document.querySelectorAll('.viewer-head button')].find((el) => el.textContent.trim() === 'Share').click()`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"] a[download]') !== null)`,
                    ),
                "Share sheet download button for v1",
                10_000,
            );
            const v1SheetText = await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"]').textContent)`,
            );

            assert.match(v1SheetText, /HTML \(\.html\)/);
            assert.match(v1SheetText, /Download v1/);
            assert.match(v1SheetText, /Publish link/);

            await page.evaluate(
                `document.querySelector('[data-sheet="artifact-share"] a[download]').click()`,
            );
            const v1File = await ownerCtx.waitDownload("report-v1.html");
            const v1Saved = readFileSync(v1File, "utf8");

            assert.equal(v1Saved, reportV1);
            assert.doesNotMatch(v1Saved, /pocket-bridge|<base /);

            // Close Share sheet -> returns to ArtifactViewer -> switch to v2 -> Share -> download report-v2.zip.
            await page.evaluate(
                `document.querySelector('[data-sheet="artifact-share"] button[aria-label="Close"]').click()`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('.viewer-head select[aria-label="Version"]') !== null)`,
                    ),
                "back in ArtifactViewer",
                10_000,
            );
            await page.evaluate(`
                const select = document.querySelector('.viewer-head select[aria-label="Version"]');
                select.value = "2";
                select.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('.viewer-title')?.textContent?.includes('version 2') ?? false)`,
                    ),
                "switched to version 2",
                10_000,
            );
            await page.evaluate(
                `[...document.querySelectorAll('.viewer-head button')].find((el) => el.textContent.trim() === 'Share').click()`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"] a[download]') !== null)`,
                    ),
                "Share sheet download button for v2",
                10_000,
            );
            const v2SheetText = await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"]').textContent)`,
            );

            assert.match(v2SheetText, /ZIP archive \(2 bundled assets\)/);
            assert.match(v2SheetText, /Download v2/);

            await page.evaluate(
                `document.querySelector('[data-sheet="artifact-share"] a[download]').click()`,
            );
            const v2File = await ownerCtx.waitDownload("report-v2.zip");
            const v2Entries = unzip(readFileSync(v2File));

            assert.deepEqual([...v2Entries.keys()].sort(), [
                "css/theme.css",
                "img/dot.png",
                "index.html",
            ]);
            assert.equal(v2Entries.get("index.html")!.toString("utf8"), reportV2);
            assert.equal(v2Entries.get("css/theme.css")!.toString("utf8"), cssText);
            assert.deepEqual(v2Entries.get("img/dot.png")!, dotPng);

            // Also verify Markdown artifact downloads raw .md.
            await page.evaluate(`
                const { openSheet } = await import("/store.js");
                openSheet({ type: "viewer", id: "notes", version: 1 });
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('.viewer-title')?.textContent?.includes('Notes') ?? false)`,
                    ),
                "Notes viewer",
                10_000,
            );
            await page.evaluate(
                `[...document.querySelectorAll('.viewer-head button')].find((el) => el.textContent.trim() === 'Share').click()`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"] a[download]') !== null)`,
                    ),
                "Share sheet for Markdown",
                10_000,
            );
            const mdSheetText = await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"]').textContent)`,
            );

            assert.match(mdSheetText, /Markdown \(\.md\)/);
            await page.evaluate(
                `document.querySelector('[data-sheet="artifact-share"] a[download]').click()`,
            );
            const mdFile = await ownerCtx.waitDownload("notes-v1.md");

            assert.equal(readFileSync(mdFile, "utf8"), notesMd);

            // 2. Viewer flow: sees Share -> Download, does NOT see Publish link or links list.
            const viewerCtx = await openDownloadPage(chromium, viewerDownloads);
            const vPage = viewerCtx.page;
            const inViewer = async <T>(script: string): Promise<T> =>
                JSON.parse(await vPage.evaluate(script)) as T;

            await vPage.navigate(`${base}/login?token=${encodeURIComponent(viewer.token)}`);
            await vPage.navigate(`${base}/s/${session}`);
            await until(
                async () =>
                    await inViewer<boolean>(
                        `return JSON.stringify(document.querySelector('button[aria-label="Artifacts"] .badge')?.textContent?.trim() === "2")`,
                    ),
                "viewer artifact badge",
                20_000,
            );
            await vPage.evaluate(
                `document.querySelector('button[aria-label="Artifacts"]').click()`,
            );
            await until(
                async () =>
                    await inViewer<boolean>(
                        `return JSON.stringify([...document.querySelectorAll('.artifact-card')].some((el) => el.textContent.includes('Report')))`,
                    ),
                "viewer Report card",
                15_000,
            );
            await vPage.evaluate(
                `[...document.querySelectorAll('.artifact-card')].find((el) => el.textContent.includes('Report')).click()`,
            );
            await until(
                async () =>
                    await inViewer<boolean>(
                        `return JSON.stringify([...document.querySelectorAll('.viewer-head button')].some((el) => el.textContent.trim() === 'Share'))`,
                    ),
                "viewer Share button",
                15_000,
            );
            const shareTitle = await inViewer<string>(
                `return JSON.stringify([...document.querySelectorAll('.viewer-head button')].find((el) => el.textContent.trim() === 'Share').title)`,
            );

            assert.equal(shareTitle, "Download this artifact");
            await vPage.evaluate(
                `[...document.querySelectorAll('.viewer-head button')].find((el) => el.textContent.trim() === 'Share').click()`,
            );
            await until(
                async () =>
                    await inViewer<boolean>(
                        `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"] a[download]') !== null)`,
                    ),
                "viewer Share sheet download button",
                10_000,
            );
            const viewerSheetText = await inViewer<string>(
                `return JSON.stringify(document.querySelector('[data-sheet="artifact-share"]').textContent)`,
            );

            assert.match(viewerSheetText, /Download v2/);
            assert.doesNotMatch(viewerSheetText, /Publish link/);
            assert.doesNotMatch(viewerSheetText, /No published links yet/);

            await vPage.evaluate(
                `document.querySelector('[data-sheet="artifact-share"] a[download]').click()`,
            );
            const viewerZip = await viewerCtx.waitDownload("report-v2.zip");
            const viewerEntries = unzip(readFileSync(viewerZip));

            assert.equal(viewerEntries.get("index.html")!.toString("utf8"), reportV2);

            // Confirm zero shares were published anywhere during the entire browser session.
            const sharesAfter = Object.keys(
                (await app.harness.snapshot(ArtifactSharesDoc, context))?.items ?? {},
            );

            assert.deepEqual(sharesAfter, sharesBefore);

            ownerCtx.page.close();
            viewerCtx.page.close();
        } finally {
            chromium.kill();
            await chromium.exited;
        }
    },
);
