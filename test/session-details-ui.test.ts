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
import { waitForModules } from "./browser-modules.ts";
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

type Row = { height: number; title: number; project: string | null; chips: string[] };

const rowOf = (id: ConversationId) =>
    read<Row>(`
        const row = ${row(id)};

        return JSON.stringify({
            height: Math.round(row.querySelector(".session").getBoundingClientRect().height),
            title: Math.round(row.querySelector(".session-title").getBoundingClientRect().height),
            project: row.querySelector(".session-title").dataset.project ?? null,
            chips: [...row.querySelectorAll(".session-chip")].map((chip) => chip.innerText),
        });
    `);

/** Show a theme and a density, once its stylesheet is the only one. */
const look = async (theme: string, density: string) => {
    await setPrefs({ look: theme, density });
    await see(
        `document.documentElement.dataset.theme === "${theme}" && document.querySelectorAll("style[data-urls]").length <= 1`,
    );
    await page.evaluate("await new Promise((done) => setTimeout(done, 150))");
};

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
        (await import("/person-storage.js")).personStorage.set("draft.${plain}", "not sent yet");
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

test("a session is one line in every theme and density, with nothing lost", real, async () => {
    const heights = { comfortable: 36, compact: 32, tight: 29 };

    await see(
        `${row(tagged)}.querySelector(".session").title.includes("backend") && ${row(tagged)}.querySelector(".session-chip")`,
    );

    for (const theme of ["pocket", "lantern"]) {
        for (const [density, height] of Object.entries(heights)) {
            await look(theme, density);
            const { height: tall, title, project, chips } = await rowOf(plain);

            assert.equal(tall, height, `${theme}, ${density}`);
            assert.ok(title < 24, `${theme}, ${density}: the long title is on one line (${title})`);
            assert.equal(project, null);
            assert.deepEqual(chips, []);
            assert.deepEqual((await rowOf(tagged)).chips, ["calm"], "only tags are hidden");
        }
    }

    // The draft's mark is before the title, on its line.
    const [draft, words] = await read<{ left: number; top: number }[]>(`
        const title = ${row(plain)}.querySelector(".session-title");
        const range = document.createRange();
        range.selectNodeContents(title.querySelector(".session-draft"));
        const draft = range.getBoundingClientRect();
        range.setStartAfter(title.querySelector(".session-draft"));
        range.setEndAfter(title.lastChild);
        const words = range.getBoundingClientRect();
        return JSON.stringify([draft, words].map(({ left, top, height }) => ({ left, top: top + height / 2 })));
    `);

    assert.ok(draft!.left < words!.left);
    assert.ok(Math.abs(draft!.top - words!.top) < 4);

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
        for (const [theme, density, height] of [
            ["pocket", "comfortable", 48],
            ["pocket", "tight", 44],
            ["lantern", "comfortable", 44],
            ["lantern", "tight", 40],
        ] as const) {
            await look(theme, density);
            const { height: tall, title } = await rowOf(plain);

            assert.equal(tall, height, `${theme}, ${density}`);
            assert.ok(title < 26, `${theme}, ${density}: one line (${title})`);
        }
    } finally {
        await page.setViewport(DESKTOP);
    }
});

test("a quiet session has no mark, and a mark moves no title", real, async () => {
    type Mark = { drawn: boolean; label: string | null; left: number; check: boolean };
    const markOf = () =>
        read<Mark>(`
            const row = ${row(tagged)};
            const mark = row.querySelector(".state-mark");
            const style = mark && getComputedStyle(mark);

            return JSON.stringify({
                drawn: Boolean(mark) && (style.boxShadow !== "none" || style.backgroundImage !== "none" ||
                    style.backgroundColor !== "rgba(0, 0, 0, 0)"),
                label: (mark ?? row.querySelector(".state-check")).getAttribute("aria-label"),
                left: row.querySelector(".session-title").getBoundingClientRect().left,
                check: row.querySelector(".state-check") !== null,
            });
        `);
    const unread = (on: boolean) =>
        page.evaluate(`(await import("/store.js")).setUnread(${Number(tagged)}, ${on})`);

    await page.navigate(`${base}/s/${tagged}`);
    await see(`${row(tagged)}?.dataset.state === "idle"`);
    await page.navigate(`${base}/s/${plain}`);
    await waitForModules(page, "pocket-workspace", "pocket-sessions");
    await see(`${row(tagged)}?.dataset.state === "idle"`);

    for (const theme of ["pocket", "lantern"]) {
        await look(theme, "comfortable");
        // The tiled sidebar scales in and the list slides in. Both move the title in the viewport.
        await see(`
            [".sidebar", ".sessions"].every((selector) =>
                ${row(tagged)}.closest(selector).getAnimations().length === 0)
        `);
        const quiet = await markOf();

        assert.equal(quiet.drawn, false, theme);
        assert.equal(quiet.label, null);

        await unread(true);
        await see(`${row(tagged)}.dataset.state === "done"`);
        assert.deepEqual(await markOf(), { ...quiet, drawn: true, label: "Unread" }, theme);
        await unread(false);
        await see(`${row(tagged)}.dataset.state === "idle"`);

        const pick = `${row(tagged)}.querySelector(".session").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, metaKey: true }))`;

        await page.evaluate(pick);
        await see(`${row(tagged)}.querySelector(".state-check")`);
        assert.deepEqual(await markOf(), { ...quiet, label: "Selected", check: true }, theme);
        await page.evaluate(pick);
        await see(`!${row(tagged)}.querySelector(".state-check")`);
    }
});

test("search finds a tag that is hidden, and says where it matched", real, async () => {
    await look("pocket", "comfortable");
    await page.type({ selector: ".sessions .search input" }, "urgent");
    await see('document.querySelector(".sessions .session-hit")?.textContent.includes("urgent")');
    assert.equal(await read(`return JSON.stringify(!${row(plain)}.checkVisibility())`), true);
    await page.type({ selector: ".sessions .search input" }, "");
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
    await see(`${row(tagged)}.querySelector(".session-chip")`);
    assert.deepEqual((await rowOf(tagged)).chips, ["calm"]);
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
    assert.equal(
        await read(
            'return JSON.stringify(document.querySelector(".sheet").innerText.includes("Show the folder and tags under each session title."))',
        ),
        true,
    );
    await page.evaluate(`${toggle}.click()`);
    await see(`${row(plain)}.querySelector(".session-title").dataset.project === "web"`);
    await see(`${row(tagged)}.querySelectorAll(".session-chip").length === 3`);

    for (const theme of ["pocket", "lantern"]) {
        for (const [density, height] of [
            ["comfortable", 48],
            ["compact", 43],
            ["tight", 39],
        ] as const) {
            await look(theme, density);
            const { height: tall, title } = await rowOf(plain);
            const marked = await rowOf(tagged);

            assert.equal(tall, height, `${theme}, ${density}`);
            assert.ok(title > 30 && title < tall, `${theme}, ${density}: two lines (${title})`);
            assert.equal(marked.project, "payments-api");
            assert.deepEqual([...marked.chips].sort(), ["backend", "calm", "urgent"]);
        }
    }

    // The narrowest sidebar has the folder under the title too.
    await setPrefs({ sidebarWidth: 264, density: "comfortable" });
    await see('document.querySelector(".sidebar .sessions").clientWidth < 224');
    const narrow = await rowOf(plain);

    assert.equal(narrow.height, 48);
    assert.ok(narrow.title > 30 && narrow.title < 48, `two lines (${narrow.title})`);
    await setPrefs({ sidebarWidth: 376 });

    await page.navigate(`${base}/`);
    await see(`${row(plain)}.querySelector(".session-title").dataset.project === "web"`);
    await setPrefs({ sessionDetails: false });
    await see(`!("project" in ${row(plain)}.querySelector(".session-title").dataset)`);
    assert.deepEqual((await rowOf(tagged)).chips, ["calm"]);
});

test(
    "in dark Pocket the list is level with the conversation, and the rail a small step under it",
    real,
    async () => {
        const planes = () =>
            read<string[]>(`
            const canvas = document.createElement("canvas").getContext("2d");
            const colors = [".places-rail", ".sidebar", ".topbar"].map((selector) => {
                canvas.fillStyle = getComputedStyle(document.querySelector(selector)).backgroundColor;
                canvas.fillRect(0, 0, 1, 1);

                return "#" + [...canvas.getImageData(0, 0, 1, 1).data.slice(0, 3)]
                    .map((part) => part.toString(16).padStart(2, "0"))
                    .join("");
            });

            return JSON.stringify(colors);
        `);

        await setPrefs({ theme: "pocket-neutral" });
        await page.navigate(`${base}/s/${plain}`);
        await see('document.querySelector(".topbar")');
        await look("pocket", "comfortable");
        assert.deepEqual(await planes(), ["#111318", "#14161b", "#14161b"]);

        // The light palette keeps its own steps.
        await setPrefs({ theme: "pocket-neutral-light" });
        await see('document.documentElement.dataset.colors === "pocket-neutral-light"');
        await page.evaluate("await new Promise((done) => setTimeout(done, 400))");
        assert.deepEqual(await planes(), ["#e5e7ea", "#ebedf0", "#f5f7fa"]);
    },
);
