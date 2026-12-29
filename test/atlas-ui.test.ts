// The Atlas example in a real browser, as a drop-in the owner turned on: nothing changes until its views are chosen,
// then the board, the list by project, and the workspace draw, act, keep the open session in place, and go back.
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
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};
/** Where `POCKET_SHOTS` says, each screen's picture, to look at. */
const shots = process.env.POCKET_SHOTS;
const EXAMPLES = fileURLToPath(new URL("../docs/examples/", import.meta.url));

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: Awaited<ReturnType<typeof newSession>>;
let waits: typeof first;

const read = async <T>(script: string) =>
    JSON.parse(
        await page.evaluate(`return JSON.stringify((await (async () => { ${script} })()) ?? null)`),
    ) as T;

const see = (expression: string) =>
    until(
        () => read<boolean>(`return Boolean(${expression})`).catch(() => false),
        expression,
        10_000,
    );

const choose = (choices: Record<string, string>) =>
    page.evaluate(
        `(await import("/view-choices.js")).setViewChoices(${JSON.stringify(choices)}); return ""`,
    );

const ALL = {
    workspace: "ext:atlas:workspace",
    sessions: "ext:atlas:sessions",
    home: "ext:atlas:home",
};

const shot = async (name: string) => {
    if (shots !== undefined) {
        mkdirSync(shots, { recursive: true });
        // Let what fades in finish.
        await new Promise((resolve) => setTimeout(resolve, 600));
        const { data } = (await page.screenshot({})) as unknown as { data: string };

        writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
    }
};

/** Whether Atlas's button is registered: in the bar, or in the menu where the bar has no room. */
const focusAction = (title: string | null) =>
    until(
        async () =>
            (await read<string | null>(
                `return (await import("/slots.js")).arranged("topbar").find(({ item }) => item.id === "ext:atlas:focus")?.item.label ?? null`,
            )) === title,
        `the focus action to be ${title}`,
        10_000,
    );

/** No component of Atlas failed in this tab: the app would show its own part instead, and say why in a notice. */
const noErrors = async () =>
    assert.deepEqual(
        await read<string[]>(
            `return (await import("/store.js")).store.state.notices.filter((each) => each.level === "error").map((each) => each.message)`,
        ),
        [],
    );

before(async () => {
    if (real.skip !== false) {
        return;
    }

    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });

    for (const each of ["atlas.ts", "atlas"]) {
        cpSync(join(EXAMPLES, each), join(dropIns, each), { recursive: true });
    }

    app = await openApp(scriptedModel());
    await app.setExtensionEnabled(owner(app), "atlas.ts", true);

    for (const [title, folder] of [
        ["Water schedule", "garden"],
        ["Seed order for spring", "garden"],
        ["Map tiles load twice", "cartographer"],
        [
            "A session title that is much longer than any column it has to stand in, on any screen",
            "cartographer",
        ],
        ["Plan the raised beds", "garden"],
    ] as const) {
        const cwd = join(root, "work", folder);

        mkdirSync(cwd, { recursive: true });
        first = await newSession(app, cwd);
        await say(app, first, "Where do I start?");
        await app.commands.updateSession(first, owner(app), { title });

        if (title === "Map tiles load twice") {
            waits = first;
        }
    }

    // One that waits for a person: it comes first.
    void app.approvals.request(
        {
            id: "atlas-approval",
            conversationId: waits,
            taskId: 999 as never,
            tool: "bash",
            subject: "npm publish",
            reason: "it publishes a package",
            createdAt: Date.now(),
        },
        context,
    );

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "atlas-ui"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1280, height: 820, scale: 1, mobile: false });
    await page.navigate(`${base}/manifest.webmanifest`);
    await page.evaluate(
        `await fetch("/login", { method: "POST", body: new URLSearchParams({ token: ${JSON.stringify(app.config.ownerToken)} }) }); return ""`,
    );
    await page.navigate(`${base}/`);
});

after(async () => {
    await app?.answerApproval("atlas-approval", false, owner(app)).catch(() => {});
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("on, but not chosen, it draws nothing of its own", real, async () => {
    await see(`document.querySelector('[data-part~="session-row"]')`);
    await until(
        () =>
            read<boolean>(
                `return (await import("/extension-ui.js")).browserModuleState("atlas")?.status === "ready"`,
            ),
        "the module to load",
    );
    assert.equal(await read(`return document.querySelector("[class^=atlas-]") === null`), true);
});

test("chosen, the board, the projects, and the workspace draw together", real, async () => {
    await choose(ALL);
    await see(`document.querySelectorAll(".atlas-card").length === 2`);
    // The board has every session: no second list beside it, and the rail stays.
    await see(`!document.querySelector(".atlas-list")`);
    assert.ok(await read(`return document.querySelector('[data-part~="rail"]') !== null`));
    assert.deepEqual(
        await read(
            `return [...document.querySelectorAll(".atlas-card h2")].map((each) => each.textContent)`,
        ),
        ["cartographer", "garden"],
    );
    assert.match(
        await read(`return document.querySelector(".atlas-live").innerText`),
        /Map tiles load twice waits for you/,
    );
    await noErrors();
    await shot("board-wide");
});

test("a row opens its session; each person's side and focus apply at once", real, async () => {
    await page.evaluate(
        `[...document.querySelectorAll(".atlas-row")].find((each) => each.textContent.includes("raised beds")).click(); return ""`,
    );
    await see(`document.querySelector('[data-part~="transcript"]')`);
    await see(`document.querySelector('.atlas-project .atlas-row[aria-current="page"]')`);
    assert.ok(
        await read(
            `return document.querySelector('[data-part~="rail"]').getBoundingClientRect().left < document.querySelector(".atlas-list").getBoundingClientRect().left`,
        ),
    );
    await page.evaluate(
        `document.querySelector('[data-part~="transcript"]').dataset.kept = "yes"; return ""`,
    );
    await shot("session-left");

    const put = (change: object) =>
        page.evaluate(
            `const { api } = await import("/store.js"); await api("extension-preferences/atlas", ${JSON.stringify(change)}, { method: "PUT" }); return ""`,
        );
    const listIsRight = `document.querySelector(".atlas-list")?.getBoundingClientRect().left > document.querySelector('[data-part~="transcript"]').getBoundingClientRect().left`;

    await put({ side: "right" });
    await see(listIsRight);
    await shot("session-right");
    await put({ focus: true });
    await see(`!document.querySelector(".atlas-list")`);
    // The conversation itself was never taken away: the same element, so its scroll and its draft stay.
    assert.equal(
        await read(`return document.querySelector('[data-part~="transcript"]').dataset.kept`),
        "yes",
    );
    await noErrors();
    await shot("session-focus");
    await put({ focus: null, side: null });
    await see(`document.querySelector(".atlas-list") && !(${listIsRight})`);
});

test("on a phone the board is 1 column that fits, with the app's own bar", real, async () => {
    await choose(ALL);
    await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
    await page.navigate(`${base}/`);
    await see(`document.querySelectorAll(".atlas-card").length === 2`);
    assert.equal(await read(`return document.documentElement.scrollWidth <= innerWidth`), true);
    assert.ok(
        await read(
            `return [...document.querySelectorAll(".atlas-row")].every((each) => each.offsetHeight >= 44)`,
        ),
    );
    await see(
        `document.querySelector('[data-part~="rail"]')?.getBoundingClientRect().bottom > innerHeight - 40`,
    );
    await noErrors();
    await shot("board-phone");
});

test("back to the built-in views, nothing of it is left", real, async () => {
    await choose({});
    await see(`document.querySelector('[data-part~="session-row"]')`);
    assert.equal(await read(`return document.querySelector("[class^=atlas-]") === null`), true);
});

/** A starter can create sessions outside the 2 projects on the board. Leave the board as it was. */
function keepProjects(t: TestContext) {
    const existing = new Set(app.sessions().map(({ id }) => id));

    t.after(async () => {
        for (const { id } of app.sessions()) {
            if (!existing.has(id)) {
                await app.commands.updateSession(id as unknown as typeof first, owner(app), {
                    archived: true,
                });
            }
        }
    });
}

test(
    "Customize Pi Pocket with Pi on Home starts a local draft and sends nothing",
    real,
    async (t) => {
        keepProjects(t);
        await page.setViewport({ width: 1280, height: 820, scale: 1, mobile: false });
        await page.navigate(`${base}/`);
        await see(`document.querySelector('[data-part~="session-row"]')`);
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true }); return ""`);
        await see(`document.querySelector(".launcher input")`);
        await page.evaluate(
            `const box = document.querySelector(".launcher input"); box.value = ">customize"; box.dispatchEvent(new Event("input", { bubbles: true })); return ""`,
        );
        await see(
            `[...document.querySelectorAll(".launcher [role=option], .launcher button")].some((each) => each.textContent.includes("Customize Pi Pocket with Pi"))`,
        );
        await shot("launcher");
        await page.evaluate(
            `[...document.querySelectorAll(".launcher [role=option], .launcher button")].find((each) => each.textContent.includes("Customize Pi Pocket with Pi")).click(); return ""`,
        );
        await see(
            `document.querySelector(".composer textarea:focus")?.value.endsWith("live here: ")`,
        );
        await noErrors();
        assert.deepEqual(
            await read(
                `const { state } = (await import("/store.js")).store; return [state.view.agent.cwd.endsWith("extensions"), state.view.busy ?? false]`,
            ),
            [true, false],
        );
        await shot("customize");
    },
);

test("Edit with Pi keeps a phone's local session, draft and attachment", real, async (t) => {
    keepProjects(t);
    const id = await newSession(app);
    const theme = await app.themes.duplicate("pocket", "Paper");

    const edit = async (selector: string, target: string) => {
        const button = `[...document.querySelectorAll("${selector} button")].find((each) => each.textContent.includes("Edit with Pi"))`;

        await see(button);
        await page.evaluate(`(${button}).click()`);
        await see(
            `!document.querySelector(".sheet-host") && document.querySelector(".composer textarea:focus")?.value.includes("${target}")`,
        );
    };

    await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
    await page.navigate(`${base}/s/${id}`);
    await see(
        `(await import("/store.js")).viewSynced(${id}) && document.querySelector(".composer textarea")`,
    );
    await see(
        `(await import("/store.js")).store.state.themeList?.some((each) => each.id === "${theme}")`,
    );
    await page.evaluate(`
        (await import("/theme.js")).chooseLook("${theme}");
        const box = document.querySelector(".composer textarea");
        box.value = "Keep these notes.";
        box.dispatchEvent(new Event("input", { bubbles: true }));
        const files = new DataTransfer();
        files.items.add(new File(["Notes"], "notes.txt", { type: "text/plain" }));
        document.querySelector(".composer").dispatchEvent(new DragEvent("drop", { dataTransfer: files, bubbles: true }));
    `);
    await see(
        `document.querySelector(".composer .files .chip") && document.querySelector(".send-button.ready")`,
    );
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "appearance" })`);
    await edit(".look-tools", `theme “${theme}”`);
    await page.evaluate(
        `(await import("/store.js")).openSheet({ type: "extensions", tab: "installed" })`,
    );
    await see(`document.querySelector('.library-row[data-file="atlas.ts"]')`);
    await page.evaluate(`document.querySelector('.library-row[data-file="atlas.ts"]').click()`);
    await edit(".ext-inspector", "atlas.ts");
    const result = await read(`
        const { state } = (await import("/store.js")).store;
        const box = document.querySelector(".composer textarea");
        return [state.conversationId, state.view.entries.size, box.value, box.selectionStart === box.value.length,
            document.querySelector(".composer .files .chip")?.innerText.includes("notes.txt"),
            document.documentElement.scrollWidth <= innerWidth];
    `);

    assert.deepEqual(result, [
        id,
        0,
        `Keep these notes.\n\nChange my Pi Pocket theme “${theme}” and show the result live here:\n\nChange my Pi Pocket extension "atlas.ts" and show the result live here: `,
        true,
        true,
        true,
    ]);
    await noErrors();
    await page.evaluate(`(await import("/theme.js")).chooseLook("pocket")`);
});

test("a workspace URI starts a local draft and leaves the remote draft alone", real, async (t) => {
    const remove = app.registerWorkspaceProvider("sandbox", {
        isolated: true,
        env: () => {
            throw new Error("no tool should run");
        },
        resolveCwd: async (cwd: string) => cwd,
    });

    keepProjects(t);
    t.after(remove);
    const id = await newSession(app, "sandbox://host/work");

    await page.navigate(`${base}/s/${id}`);
    await see(
        `(await import("/store.js")).viewSynced(${id}) && document.querySelector(".composer textarea")`,
    );
    await page.evaluate(`
        const box = document.querySelector(".composer textarea");
        box.value = "Stay in the sandbox.";
        box.dispatchEvent(new Event("input", { bubbles: true }));
        await (await import("/customize.js")).startCustomizing();
    `);
    await see(`document.querySelector(".composer textarea:focus")?.value.endsWith("live here: ")`);
    assert.deepEqual(
        await read(`
        const { drafts, store: { state } } = await import("/store.js");
        return [state.conversationId !== ${id}, state.view.agent.cwd, state.view.entries.size, drafts.get(${id})];
    `),
        [true, join(root, "data", "extensions"), 0, "Stay in the sandbox."],
    );
    await noErrors();
});

test("the focus action is there only where it works, and goes with its view", real, async () => {
    const wide = () => page.setViewport({ width: 1280, height: 820, scale: 1, mobile: false });
    const press = () =>
        page.evaluate(`document.querySelector('[data-item="ext:atlas:focus"]').click(); return ""`);

    await wide();
    await page.navigate(`${base}/`);
    await until(
        () =>
            read<boolean>(
                `return (await import("/extension-ui.js")).browserModuleState("atlas")?.status === "ready"`,
            ),
        "the module to load",
    );
    await choose({});
    await focusAction(null);

    // On the board there is no list to hide.
    await choose(ALL);
    await see(`document.querySelectorAll(".atlas-card").length === 2`);
    await focusAction(null);

    // Beside a session it works, both ways.
    await page.evaluate(
        `[...document.querySelectorAll(".atlas-row")].find((each) => each.textContent.includes("raised beds")).click(); return ""`,
    );
    await focusAction("Hide the session list");
    await see(`document.querySelector(".atlas-list")`);
    await see(`document.querySelector('[data-item="ext:atlas:focus"]')`);
    await press();
    await focusAction("Show the session list");
    await see(`!document.querySelector(".atlas-list")`);
    await press();
    await focusAction("Hide the session list");
    await see(`document.querySelector(".atlas-list")`);

    // The same tab gets narrow, and wide again.
    await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
    await focusAction(null);
    await shot("session-phone");
    await wide();
    await focusAction("Hide the session list");

    // Only the workspace goes back to the built-in one; then the whole extension goes off.
    await choose({ sessions: ALL.sessions, home: ALL.home });
    await focusAction(null);
    await choose(ALL);
    await focusAction("Hide the session list");
    await noErrors();
    await app.setExtensionEnabled(owner(app), "atlas.ts", false);
    await focusAction(null);
    await see(`!document.querySelector("[class^=atlas-]")`);
});
