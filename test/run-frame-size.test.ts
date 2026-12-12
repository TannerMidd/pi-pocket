// The height a reply's HTML reports from its run frame (`RUN_SIZE`), and the frame that fits it, as `web/run-frame.js`
// fits it: a page must never need a scrollbar of its own below 900 px, and a frame must not grow in a loop.
import { cleanUp, root } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { RUN_SIZE } from "../src/server/http/artifacts.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

after(cleanUp);

const rows = (count: number) =>
    Array.from({ length: count }, (_, index) => `<p>Row ${index + 1}</p>`).join("");

/**
 * Not here, as it was not fitted before either: content placed out of the flow (absolute), which no measure of the
 * body counts.
 */
/** Pages as a reply writes them, each with the frame height it must settle at (the frame's border adds 2 px). */
const PAGES: Record<
    string,
    { html: string; settles: (height: number) => boolean; scrolls?: boolean }
> = {
    // A child's margin collapses through the body: the body's own measure leaves it out.
    margin: {
        html: "<!doctype html><style>body{margin:12px}p{margin:16px 0}</style><p>One line</p>",
        settles: (height) => height >= 48 && height < 100,
    },
    // Taller than the first frame, with the same collapsing margin.
    marginTall: {
        html: `<!doctype html><style>p{margin:16px 0}</style>${rows(8)}`,
        settles: (height) => height > 240 && height < 900,
    },
    // A root sized by the frame, a margin taller than it however tall it gets: it must not grow in a loop. It scrolls by
    // that margin, as it did before.
    fullShort: {
        html: "<!doctype html><style>html,body{height:100%;margin:0}</style><p>Short</p>",
        settles: (height) => height < 300,
        scrolls: true,
    },
    minShort: {
        html: "<!doctype html><style>body{min-height:100vh;margin:0}</style><p>Short</p>",
        settles: (height) => height < 300,
        scrolls: true,
    },
    // The body is as tall as the frame, its content taller: it overflows the body.
    full: {
        html: `<!doctype html><style>html,body{height:100%;margin:0}</style>${rows(60)}`,
        settles: (height) => height === 900,
    },
    minTall: {
        html: `<!doctype html><style>body{min-height:100vh;margin:0}</style>${rows(60)}`,
        settles: (height) => height === 900,
    },
    visible: {
        html: `<!doctype html><div style="height:100px;overflow:visible">${rows(60)}</div>`,
        settles: (height) => height === 900,
    },
    quirks: {
        html: `<style>body{margin:8px}</style>${rows(3)}`,
        settles: (height) => height < 900,
    },
};

/** A page that changes after it loads, with the height it must reach. */
const CHANGING: Record<
    string,
    { html: string; settles: (height: number) => boolean; scrolls?: boolean }
> = {
    grows: {
        html: `<!doctype html><div id="list"></div><script>let n = 0; const add = setInterval(() => { document.getElementById("list").insertAdjacentHTML("beforeend", "<p>Row</p>"); if (++n === 40) clearInterval(add); }, 20);</script>`,
        settles: (height) => height === 900,
    },
    shrinks: {
        html: `<!doctype html><div id="list">${rows(60)}</div><script>setTimeout(() => { document.getElementById("list").innerHTML = "<p>Only row</p>"; }, 300);</script>`,
        settles: (height) => height < 200,
    },
};

/** The host: one frame per page, fitted as `useFitHeight` fits it (48 to 900 px, no growing with a page that fills). */
const host = (name: string) => `<!doctype html><body style="margin:0;width:390px">
<iframe id="frame" src="/page/${name}" style="display:block;box-sizing:border-box;width:100%;height:240px;border:1px solid #888"></iframe>
<script>
    const frame = document.getElementById("frame");
    let current = 240;
    let step = 0;

    window.reports = 0;
    addEventListener("message", (event) => {
        if (event.data?.type !== "pocket-run-size") {
            return;
        }

        window.reports++;
        const wanted = event.data.height + (frame.offsetHeight - frame.clientHeight);
        const next = Math.max(48, Math.min(900, Math.ceil(wanted)));
        const grown = next - current;

        if (event.data.fills && grown > 0 && grown === step) {
            return;
        }

        step = Math.max(0, grown);
        current = next;
        frame.style.height = next + "px";
    });
</script></body>`;

test(
    "a run frame fits each page with no scrollbar of its own, and stops growing",
    real,
    async () => {
        const pages = { ...PAGES, ...CHANGING };
        const server = createServer((request, response) => {
            const [, kind, name] = (request.url ?? "").split("/");
            const page = pages[name ?? ""];

            if (page === undefined) {
                response.writeHead(404).end();

                return;
            }

            response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            response.end(kind === "host" ? host(name!) : page.html + RUN_SIZE);
        });
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "run-frame-size-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const page = await browsers.open(1);

            for (const [name, { settles, scrolls }] of Object.entries(pages)) {
                await page.navigate(`${base}/host/${name}`);
                await new Promise((resolve) => setTimeout(resolve, 1500));
                const first = JSON.parse(
                    await page.evaluate(`
                    const frame = document.getElementById("frame");
                    const inner = frame.contentDocument.documentElement;

                    return JSON.stringify({
                        height: parseFloat(frame.style.height),
                        reports: window.reports,
                        scrolls: inner.scrollHeight > frame.contentWindow.innerHeight,
                    });
                `),
                ) as { height: number; reports: number; scrolls: boolean };

                await new Promise((resolve) => setTimeout(resolve, 800));
                const later = JSON.parse(
                    await page.evaluate(
                        `return JSON.stringify({ height: parseFloat(document.getElementById("frame").style.height), reports: window.reports })`,
                    ),
                ) as { height: number; reports: number };

                assert.ok(settles(first.height), `${name}: settles at ${first.height} px`);
                assert.equal(later.height, first.height, `${name}: the frame stopped changing`);
                assert.equal(
                    first.scrolls,
                    scrolls ?? first.height === 900,
                    `${name}: scrolls inside only at the 900 px limit`,
                );
            }
        } finally {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
        }
    },
);
