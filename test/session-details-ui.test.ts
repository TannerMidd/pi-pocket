/** The session list's rows: one line by default, and the folder and tags under it with Appearance's Session details. */
import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};
const DESKTOP = { ...VIEWPORTS.desktop, width: 1440, height: 900 };
const LONG =
    "Why does the build take eleven minutes on the new runner, and what can we do about it?";

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let tagged: ConversationId;
let plain: ConversationId;

const read = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;
const see = (expression: string) =>
    until(
        async () => {
            try {
                return await read<boolean>(`return JSON.stringify(Boolean(${expression}))`);
            } catch {
                return false;
            }
        },
        expression,
        10_000,
    );
const row = (id: ConversationId) =>
    `document.querySelector('.sessions .session-row[data-id="${id}"]')`;
const setPrefs = (patch: object) =>
    page.evaluate(`(await import("/theme.js")).setPrefs(${JSON.stringify(patch)})`);

type Row = { height: number; project: string | null; chips: string[] };

const rowOf = (id: ConversationId) =>
    read<Row>(`
        const row = ${row(id)};

        return JSON.stringify({
            height: Math.round(row.querySelector(".session").getBoundingClientRect().height),
            project: row.querySelector(".session-title").dataset.project ?? null,
            chips: [...row.querySelectorAll(".session-chip")].map((chip) => chip.innerText),
        });
    `);

before(async () => {
    if (real.skip) {
        return;
    }

    // Another extension's chips, which the switch must leave alone.
    const data = join(root, "data-details");

    mkdirSync(join(data, "extensions", "mood"), { recursive: true });
    writeFileSync(
        join(data, "extensions", "mood.ts"),
        `/** Mood: a chip on each session. */\nexport default (_host, web) => { web.client("mood", { access: "view" }); };\n`,
    );
    writeFileSync(
        join(data, "extensions", "mood", "index.js"),
        `export default (pocket) => { pocket.sessionChips({ id: "mood", chips: (session) => session.title === "Fix the login loop" ? [{ label: "calm" }] : [] }); };\n`,
    );
    app = await openApp(scriptedModel(), data);
    await app.setExtensionEnabled(owner(app), "session-tags.ts", true);
    await app.setExtensionEnabled(owner(app), "mood.ts", true);

    const session = async (folder: string, words: string) => {
        const cwd = join(root, folder);

        mkdirSync(cwd, { recursive: true });
        const id = await newSession(app, cwd);

        await say(app, id, words);

        return id;
    };

    tagged = await session("payments-api", "Fix the login loop");
    plain = await session("web", LONG);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "session-details-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await see(row(tagged));
    await page.evaluate(`
        const { api } = await import("/store.js");
        await api("x/session-tags/tags", { ids: [${tagged}], add: ["backend", "urgent"] });
        // A browser from before the switch, with choices of its own.
        localStorage.setItem("pocket.appearance", JSON.stringify({ density: "comfortable", text: 15 }));
    `);
    await page.navigate(`${base}/`);
    await see(row(tagged));
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("hidden tags and folder are still announced", real, async () => {
    await see(
        `${row(tagged)}.querySelector(".session").title.includes("backend") && ${row(tagged)}.querySelector(".session-chip")`,
    );

    const [tip, about] = await read<string[]>(`
        const button = ${row(tagged)}.querySelector(".session");
        return JSON.stringify([button.title, button.getAttribute("aria-describedby").split(" ")
            .map((id) => document.getElementById(id).textContent).join(" ")]);
    `);

    for (const said of [tip, about]) {
        assert.match(said!, /payments-api/);
        assert.match(said!, /Tags: backend, urgent/);
    }
});

test("a touch screen keeps its tap height", real, async () => {
    await page.setViewport(VIEWPORTS.mobile);

    try {
        await setPrefs({ density: "tight" });
        await see(`${row(plain)}?.closest('.home-list')?.checkVisibility()`);
        assert.ok((await rowOf(plain)).height >= 40, "the densest list keeps a touch target");
    } finally {
        await page.setViewport(DESKTOP);
    }
});

test("search finds a tag that is hidden, and says where it matched", real, async () => {
    // Desktop CSS hides the phone's list before the sidebar mounts and slides into place.
    const search = ".sidebar .sessions .search input";

    await see(`document.querySelector('${search}')?.checkVisibility() &&
        [".sidebar", ".sidebar .sessions"].every(selector =>
            document.querySelector(selector).getAnimations().length === 0)`);
    await page.type({ selector: search }, "urgent");
    await see('document.querySelector(".sessions .session-hit")?.textContent.includes("urgent")');
    assert.equal(await read(`return JSON.stringify(!${row(plain)}.checkVisibility())`), true);
    await page.type({ selector: search }, "");
    await see(row(plain));
});

test("a call waits in Needs you with its Review", real, async () => {
    const answer = app.approvals.request(
        {
            id: "session-details-1",
            conversationId: tagged,
            taskId: 1 as never,
            callId: "call-1",
            tool: "bash",
            subject: "npm publish",
            reason: "Publishes to a package registry",
            createdAt: Date.now(),
        },
        context,
    );

    await setPrefs({ group: "priority" });
    await page.navigate(`${base}/`);
    await see('document.querySelector(".session-row.needs-you [data-review]")');
    await page.evaluate('document.querySelector(".session-row.needs-you [data-review]").click()');
    await see('document.querySelector(".session-row.asking").innerText.includes("npm publish")');
    app.approvals.answer("session-details-1", { allow: false, by: "test" });
    await answer;
    await setPrefs({ group: "recent" });
    await page.navigate(`${base}/`);
    await see(row(tagged));
});

test("Session details shows the folder and the tags at once, and stays on", real, async () => {
    const toggle = "document.querySelector('.sheet [aria-label=\"Session details\"]')";

    await page.evaluate('(await import("/store.js")).openSheet({ type: "appearance" })');
    await see(toggle);
    assert.equal(
        await read(`return JSON.stringify(${toggle}.getAttribute("aria-checked"))`),
        "false",
    );
    await page.evaluate(`${toggle}.click()`);
    await see(`${row(plain)}.querySelector(".session-title").dataset.project === "web"`);
    await see(`${row(tagged)}.querySelectorAll(".session-chip").length === 3`);

    const marked = await rowOf(tagged);

    assert.equal(marked.project, "payments-api");
    assert.deepEqual([...marked.chips].sort(), ["backend", "calm", "urgent"]);

    await page.navigate(`${base}/`);
    await see(`${row(plain)}.querySelector(".session-title").dataset.project === "web"`);
    await setPrefs({ sessionDetails: false });
    await see(`!("project" in ${row(plain)}.querySelector(".session-title").dataset)`);
    assert.deepEqual((await rowOf(tagged)).chips, ["calm"]);
});
