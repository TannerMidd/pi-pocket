// What browser modules add in the place of the app's own: the results of their tools (`pocket.toolCall`), and what
// `pocket.fileViewer`, `pocket.mention`, and a launcher action's `keys` give the app. In a real Chromium.
import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import { projectEntry } from "../src/server/projection.ts";
// @ts-expect-error A browser module with no types.
import { parseActionKey } from "../web/box-keys.js";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dropIns = join(root, "data", "extensions");
const EXAMPLES = join(import.meta.dirname, "..", "docs", "examples");

/** Its tool gives `rows` rows; its browser module puts `pocket` where the tests reach it. */
const PROBE = `/** Probe: a tool with details of any size. */
import { bool, num, obj, opt } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
export const pocketApi = 2;
export default (_host, web) => {
	web.client("probe.js");
	return defineExtension({ name: "probe", tools: [defineTool({
		name: "probe_rows",
		description: "Rows",
		parameters: obj({ rows: num(), fail: opt(bool()) }),
		replay: "safe",
		execute: async ({ rows, fail }) => {
			if (fail) throw new Error("no rows today");
			return {
				output: [{ type: "text", text: rows + " rows" }],
				details: { rows: Array.from({ length: rows }, (_, at) => "row number " + at) },
			};
		},
	})] });
};
`;

const PROBE_JS = `export const pocketApi = 1;
export default (pocket) => {
	const { html, useEffect, useState } = pocket;
	globalThis.probe = pocket;
	globalThis.probeDraws = [];
	globalThis.Rows = ({ call, load, BuiltIn }) => {
		globalThis.probeDraws.push(call);
		const [on, setOn] = useState(false);
		useEffect(() => { if (call.clipped && !globalThis.probeHold) load(); }, [call.clipped]);
		if (globalThis.probeThrows) throw new Error("rows on purpose");
		return html\`<div class="rows" data-state=\${call.state} data-clipped=\${String(call.clipped)}>
			<button class="flip" onClick=\${() => setOn(!on)}>\${on ? "on" : "off"}</button>
			\${(call.details?.rows ?? []).length} drawn <\${BuiltIn} />
		</div>\`;
	};
	pocket.toolCall({
		tool: "probe_rows",
		label: () => "get rows",
		outcome: (call) => call.output.toUpperCase(),
		component: globalThis.Rows,
	});
};
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const text = (selector: string) =>
    inPage<string | null>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim() ?? null)`,
    );
const shows = (selector: string, wanted: RegExp) =>
    until(async () => wanted.test((await text(selector)) ?? ""), `${selector} to say ${wanted}`);
const click = (selector: string) =>
    inPage(`document.querySelector(${JSON.stringify(selector)}).click(); return "null"`);

/** A session where Pi made one call, open in the tab, with the call's step open. */
async function called(message: string, open = true): Promise<ConversationId> {
    const id = await newSession(app);

    await say(app, id, message);
    await page.navigate(`${base}/s/${id}`);
    await until(
        () => inPage<boolean>(`return JSON.stringify(Boolean(globalThis.probe))`),
        "the probe module",
    );
    await until(async () => (await text(".activity-head")) !== null, "the activity");

    if ((await text(".step-head")) === null) {
        await click(".activity-head");
        await until(async () => (await text(".step-head")) !== null, "the step");
    }

    if (open) {
        await click(".step-head");
        await until(async () => (await text(".step-body")) !== null, "the step's body");
    }

    return id;
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "probe.ts"), PROBE);
    writeFileSync(join(dropIns, "probe.js"), PROBE_JS);
    copyFileSync(join(EXAMPLES, "link-check.ts"), join(dropIns, "link-check.ts"));
    copyFileSync(join(EXAMPLES, "link-check.js"), join(dropIns, "link-check.js"));

    app = await openApp(
        scriptedModel((context) => {
            const { role, text: said } = lastText(context as never);
            const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
                fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

            if (role === "toolResult") {
                return fauxAssistantMessage([fauxText("done")]);
            }

            if (said.includes("links")) {
                const urls = Array.from({ length: 40 }, (_, at) => `http://127.0.0.1:9/page-${at}`);

                return call("link_check", { urls });
            }

            return call("probe_rows", {
                rows: said.includes("many") ? 500 : 3,
                ...(said.includes("fail") ? { fail: true } : {}),
            });
        }),
    );

    for (const file of ["probe.ts", "link-check.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "extension-results-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("large details are marked in the short entry, and whole in the full one", () => {
    const result = (details: unknown, full: boolean) =>
        projectEntry(
            {
                id: 1,
                kind: "pi.tool-result",
                model: [
                    { role: "toolResult", toolCallId: "a", toolName: "t", content: [], details },
                ],
            } as never,
            full,
        ) as { details?: unknown; detailsClipped?: boolean };
    const large = { rows: Array.from({ length: 500 }, (_, at) => `row ${at}`) };

    assert.deepEqual(result({ rows: 1 }, false).details, { rows: 1 });
    assert.equal(result({ rows: 1 }, false).detailsClipped, undefined);
    assert.equal(result(large, false).details, undefined);
    assert.equal(result(large, false).detailsClipped, true);
    assert.deepEqual(result(large, true).details, large);
    assert.equal(result(large, true).detailsClipped, undefined);
    assert.equal(result({ diff: "x".repeat(30_000) }, false).detailsClipped, true);
});

test("a key for an action has a modifier, and is not one the app or a text field needs", () => {
    for (const good of ["Alt+Shift+D", "F8", "Alt+Shift+1"]) {
        assert.notEqual(parseActionKey(good, false), null, good);
    }

    for (const bad of [
        "d",
        "Shift+D",
        "Alt+1",
        "Mod+K",
        "Ctrl+C",
        "Cmd+Shift+Z",
        "Escape",
        "Ctrl+Enter",
    ]) {
        assert.equal(parseActionKey(bad as string, false), null, String(bad));
    }
});

test(
    "a module draws the result of its tool, only when open, and the plain one is a tap away",
    real,
    async () => {
        await called("a few rows", false);
        await shows(".step-meta", /^3 ROWS$/);
        assert.equal(await inPage(`return JSON.stringify(globalThis.probeDraws.length)`), 0);

        await click(".step-head");
        await shows(".rows", /3 drawn/);
        assert.match(
            (await text(".rows .step-parts")) ?? "",
            /rows: 3/,
            "BuiltIn has the arguments",
        );
        assert.deepEqual(
            await inPage(`
            const call = globalThis.probeDraws.at(-1);

            return JSON.stringify([call.state, call.tool, call.clipped, Object.isFrozen(call.details.rows)]);
        `),
            ["ok", "probe_rows", false, true],
        );

        // Its own state changes, and so does the app: neither starts it again.
        await click(".flip");
        await shows(".flip", /^on$/);
        await inPage(
            `(await import("/store.js")).store.set({ extensionsRev: 9999 }); return "null"`,
        );
        await shows(".flip", /^on$/);

        await click(".step-plain");
        await shows(".step-plain", /^Show result$/);
        assert.equal(await text(".rows"), null);
        assert.match((await text(".step-body")) ?? "", /rows: 3/);
    },
);

test("details that are too large come with load", real, async () => {
    await called("many rows");
    await shows(".rows", /500 drawn/);
    assert.equal(
        await inPage(`return JSON.stringify(globalThis.probeDraws[0].clipped)`),
        true,
        "it first got the call without them",
    );
    assert.equal(
        await inPage(`return JSON.stringify(document.querySelector(".rows").dataset.clipped)`),
        "false",
    );
});

test("a failed call keeps the app's own words for its error", real, async () => {
    await called("fail rows");
    await shows(".step-meta", /no rows today/);
    assert.equal(
        await inPage(`return JSON.stringify(document.querySelector(".rows").dataset.state)`),
        "failed",
    );
});

test("a call that waits or was denied is the app's alone", real, async () => {
    const id = await called("a few rows");

    await shows(".rows", /3 drawn/);

    for (const state of ["denied", "waiting"]) {
        await inPage(`
            const { store } = await import("/store.js");
            const view = store.state.view;
            const callId = document.querySelector("[data-call-id]").dataset.callId;

            store.set({
                view: ${
                    state === "denied"
                        ? `{ ...view, decisions: { [callId]: { allow: false, by: "Ada", at: 1 } } }`
                        : `{
                              ...view,
                              decisions: {},
                              live: { ...view.live, tools: [{ callId, name: "probe_rows", status: "pending", taskId: 77 }] },
                              approvals: [{ id: "w", taskId: 77, conversationId: ${id}, callId, tool: "probe_rows", subject: "rows", reason: "why", createdAt: 1 }],
                          }`
                },
            });

            return "null";
        `);
        await until(
            async () =>
                (await inPage(
                    `return JSON.stringify(document.querySelector("[data-call-id]")?.dataset.state)`,
                )) === state,
            state,
        );
        assert.equal(await text(".rows"), null, state);
        assert.equal(await text(".step-plain"), null, state);
        assert.match((await text(".step-body")) ?? "", /rows: 3/, state);
    }
});

test("a component that throws leaves the app's own body, with a notice", real, async () => {
    await called("a few rows", false);
    await inPage(`globalThis.probeThrows = true; return "null"`);
    await click(".step-head");
    await shows(".step-body", /rows: 3/);
    await shows(".notice", /The result of probe_rows failed: rows on purpose/);
    assert.equal(await text(".rows"), null);
    assert.match((await text(".step-meta")) ?? "", /3 ROWS/);

    // Turned off, the call shows as any tool's.
    await app.setExtensionEnabled(owner(app), "probe.ts", false);
    await shows(".step-label", /^probe_rows$/);
    assert.equal(await text(".step-plain"), null);
    await app.setExtensionEnabled(owner(app), "probe.ts", true);
});

test("a module draws no other tool's result", real, async () => {
    await called("a few rows", false);
    assert.match(
        await inPage<string>(`
            try {
                globalThis.probe.toolCall({ tool: "link_check", label: () => "", component: () => null });
            } catch (error) {
                return JSON.stringify(error.message);
            }

            return JSON.stringify("accepted");
        `),
        /not one of this module's tools/,
    );
});

test("the link check example lists what is broken", real, async () => {
    await called("check the links");
    await shows(".step-meta", /^40 broken$/);
    await until(
        async () =>
            (await inPage<number>(
                `return JSON.stringify([...document.querySelectorAll(".step-body span")].filter((each) => /page-\\d+$/.test(each.textContent)).length)`,
            )) === 40,
        "all 40 links, from the whole call",
    );
    assert.equal(
        await inPage(`return JSON.stringify(document.documentElement.scrollWidth <= innerWidth)`),
        true,
        "it fits a phone",
    );
});

test("file viewers match by type, and draw the app's own when they throw", real, async () => {
    await called("a few rows", false);
    const got = await inPage<Record<string, unknown>>(`
        const { fileExtension, fileViewers } = await import("/extension-ui.js");
        const { render } = await import("preact");
        const pocket = globalThis.probe;
        const { html, useEffect } = pocket;
        const refused = [];

        for (const change of [{ extensions: [".csv"] }, { extensions: [] }, { reads: "all" }, { component: null }]) {
            try {
                pocket.fileViewer({ id: "bad", title: "Bad", extensions: ["csv"], reads: "text", component: () => null, ...change });
                refused.push(false);
            } catch {
                refused.push(true);
            }
        }

        const files = [];
        let fails = false;
        const table = pocket.fileViewer({
            id: "table",
            title: "Table",
            extensions: ["CSV"],
            reads: "text",
            component: ({ file, bytes, BuiltIn }) => {
                files.push(file);
                useEffect(() => void bytes().then((got) => (globalThis.gotBytes = got)), []);

                if (fails) {
                    throw new Error("table on purpose");
                }

                return html\`<b>\${file.text}</b><\${BuiltIn} />\`;
            },
        });

        pocket.fileViewer({ id: "raw", title: "Raw", extensions: ["csv", "bin"], reads: "bytes", component: () => null });

        const text = { kind: "text", path: "/a/b.csv", size: 3, text: "1,2" };
        const names = (file) => fileViewers(file).map((each) => each.id);
        const host = document.createElement("div");
        const draw = () =>
            render(
                fileViewers(text)[0].draw({ file: text, bytes: async () => "whole" }, () => html\`<i>own</i>\`),
                host,
            );
        const frame = () => new Promise((resolve) => setTimeout(resolve, 100));

        draw();
        draw();
        await frame();
        const drawn = host.innerHTML;
        const kept = fileViewers(text)[0];

        fails = true;
        table.update({ title: "Table 2" });
        draw();
        await frame();
        const thrown = host.innerHTML;

        render(null, host);
        table.remove();

        return JSON.stringify({
            refused,
            extensions: ["/a.b/C.CSV", "/a.b/.env", "Makefile", "a.tar.gz"].map(fileExtension),
            text: names(text),
            binary: names({ kind: "binary", path: "/a/b.csv", size: 3 }),
            folder: names({ kind: "folder", path: "/a/b.csv" }),
            drawn,
            same: files[0] === files[1] && Object.isFrozen(files[0]),
            bytes: globalThis.gotBytes,
            thrown,
            title: kept.title,
        });
    `);

    assert.deepEqual(got, {
        refused: [true, true, true, true],
        extensions: ["csv", "", "", "gz"],
        text: ["ext:probe:raw"],
        binary: ["ext:probe:raw"],
        folder: [],
        drawn: "<b>1,2</b><i>own</i>",
        same: true,
        bytes: "whole",
        thrown: "<i>own</i>",
        title: "Table",
    });
});

test(
    "mention sources give checked rows, never reject, and end when they are stopped",
    real,
    async () => {
        await called("a few rows", false);
        const got = await inPage<Record<string, unknown>>(`
        const { mentionSources } = await import("/extension-ui.js");
        const pocket = globalThis.probe;
        let asked;
        const source = pocket.mention({
            id: "issue",
            title: "Issues",
            search: async (...args) => {
                asked = [args[0], Object.keys(args[1])];

                return [
                    { label: " #1\\nCompact  rail ", hint: "open", text: "[#1](https://x.test/1)\\n!" },
                    { label: "no text" },
                    { label: "long", text: "x".repeat(2001) },
                    null,
                    { label: "#2", text: "two" },
                    { label: "#3", text: "three" },
                    { label: "#4", text: "four" },
                ];
            },
        });
        const search = (signal = new AbortController().signal) => mentionSources()[0].search("rail", signal);
        const rows = await search();
        source.update({ search: () => { throw new Error("search on purpose"); } });
        const failed = await search();
        source.update({ search: () => new Promise(() => {}) });
        const stop = new AbortController();
        const hangs = search(stop.signal);
        const stale = mentionSources()[0];

        stop.abort();
        const stopped = await hangs;
        source.update({ search: () => [{ label: "late", text: "late" }] });
        const old = await stale.search("rail", new AbortController().signal);
        const id = mentionSources()[0].id;

        source.remove();

        return JSON.stringify({ asked, rows, failed, stopped, old, id, left: mentionSources().length });
    `);

        assert.deepEqual(got, {
            asked: ["rail", ["signal"]],
            rows: [
                { label: "#1 Compact rail", hint: "open", text: "[#1](https://x.test/1) !" },
                { label: "#2", hint: "", text: "two" },
                { label: "#3", hint: "", text: "three" },
            ],
            failed: [],
            stopped: [],
            // A source from before an update asks the version that is there now (F bug 6).
            old: [{ label: "late", hint: "", text: "late" }],
            id: "ext:probe:issue",
            left: 0,
        });
    },
);

test("a launcher action asks for a key, which the app reads with it", real, async () => {
    await called("a few rows", false);
    const got = await inPage<unknown[]>(`
        const { extensionLauncherItems } = await import("/extension-ui.js");
        const action = globalThis.probe.launcher({ id: "go", label: "Go", keys: "Alt+Shift+G", run() {} });
        const item = () => extensionLauncherItems().find((each) => each.id === "ext:probe:go");
        const first = item().keys;
        let refused = "";

        try {
            action.update({ keys: "Ctrl+C" });
        } catch (error) {
            refused = error.message;
        }

        action.update({ keys: undefined });

        return JSON.stringify([first, refused, item().keys ?? null, item().module]);
    `);

    assert.equal(got[0], "Alt+Shift+G");
    assert.match(String(got[1]), /keys is one key with Ctrl, Alt, or Cmd/);
    assert.deepEqual(got.slice(2), [null, "probe"]);
});

test("a file that comes after its viewer was replaced or removed goes nowhere", real, async () => {
    await called("a few rows", false);
    const got = await inPage<Record<string, unknown>>(`
        const { fileViewers } = await import("/extension-ui.js");
        const { render } = await import("preact");
        const pocket = globalThis.probe;
        const file = { kind: "binary", path: "/a/b.late", size: 3 };
        const host = document.createElement("div");
        const frame = () => new Promise((resolve) => setTimeout(resolve, 100));
        const outcome = (read) => read.then(() => "delivered", (error) => error.message);
        const results = {};
        let ask;
        let reads = 0;
        let arrive;
        const bytes = () => {
            reads++;

            return new Promise((resolve) => (arrive = resolve));
        };
        const offer = () =>
            pocket.fileViewer({
                id: "late",
                title: "Late",
                extensions: ["late"],
                reads: "bytes",
                component: ({ bytes }) => {
                    ask = bytes;

                    return "late";
                },
            });

        for (const change of ["none", "replace", "remove"]) {
            let added = offer();
            const viewer = fileViewers(file)[0];
            const draw = () => render(viewer.draw({ file, bytes }, () => "own"), host);

            draw();
            await frame();
            const old = ask;
            const pending = outcome(old());

            if (change === "replace") {
                added = offer();
            } else if (change === "remove") {
                added.remove();
            }

            arrive("whole");
            const first = await pending;
            const before = reads;
            const again = change === "none" ? null : await outcome(old());

            draw();
            await frame();
            results[change] = [first, again, reads - before, host.textContent];
            render(null, host);
            added.remove();
        }

        return JSON.stringify(results);
    `);
    const gone = "This version of Late is not loaded";

    assert.deepEqual(got, {
        none: ["delivered", null, 0, "late"],
        replace: [gone, gone, 0, "own"],
        remove: [gone, gone, 0, "own"],
    });
});
