// Workspaces in a browser: off until chosen, made from folders, shown on every device, deleted with nothing lost.
import {
    cleanUp,
    context,
    loopback,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

after(cleanUp);

type Row = [id: number, title: string, cwd: string, more?: object];

/** An app with these sessions, and its page at the list, signed in as the owner. Null: no browser here. */
async function start(t: TestContext, name: string, rows: Row[]) {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return null;
    }

    const app = await openApp(scriptedModel(), join(root, name));
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, name, "browsers"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        for (const [id, title, cwd, more] of rows) {
            const at = Date.now() - id;

            items[String(id)] = { title, cwd, createdAt: at, updatedAt: at, ...more } as never;
        }
    }, context);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const run = (script: string) => page.evaluate(script);
    const read = async (script: string) =>
        JSON.parse(await run(`return JSON.stringify(${script})`));
    const shows = (script: string, what: string) =>
        until(async () => (await run(`return String(Boolean(${script}))`)) === "true", what);
    const texts = (selector: string) =>
        read(
            `[...document.querySelectorAll(${JSON.stringify(selector)})].map(e => e.textContent.replace(/\\s+/g, " ").trim())`,
        );

    const click = async (selector: string, text = "") => {
        const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)}))`;

        await shows(find, `${selector} ${text}`);
        await run(`${find}.click()`);
    };

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/`);
    await shows(`document.querySelector(".sidebar .session")`, "the list");

    return { app, browsers, base, page, run, read, shows, texts, click };
}

test("a person groups sessions by workspace, makes one, finds what needs them, and deletes it", async (t) => {
    // Shop has a linked session in a worktree of its own; Docs has one session.
    const rows: Row[] = [
        [1001, "Cart", "/dev/shop"],
        [
            1002,
            "Cart tests",
            "/trees/shop-tests",
            {
                linkedFrom: { id: 1001 },
                worktree: { path: "/trees/shop-tests", branch: "tests", source: "/dev/shop" },
            },
        ],
        [1003, "Orders", "/dev/api"],
        [1004, "Guide", "/dev/docs"],
    ];

    const it = await start(t, "workspaces-ui", rows);

    if (!it) {
        return;
    }

    const { app, browsers, base, page, run, read, shows, texts, click } = it;

    // Folder is the default: nothing changed by itself.
    assert.equal(await read(`document.querySelector(".workspace-title") === null`), true);
    assert.deepEqual((await texts(".sidebar [role=tab]")).slice(0, 3), [
        "Priority",
        "Recent",
        "Folders",
    ]);

    // The choice in Appearance shows every folder as a workspace at once, the worktree's session in its source's.
    await run(`(await import("/store.js")).openSheet({ type: "appearance" })`);
    await click(".setting-row .segmented button", "Workspace");
    await run(`(await import("/store.js")).closeSheet()`);
    await shows(`document.querySelector(".sidebar .workspace-title")`, "the switcher");
    const heads = ".sidebar .session-group[data-key^='workspace:'] .group-name b";

    assert.deepEqual(await texts(heads), ["shop", "api", "docs"]);

    // New: the result shows before it is made.
    await click(".workspace-title");
    await click(".workspace-item", "New workspace");
    await shows(`document.querySelector(".workspace-folder")`, "the folders");
    assert.equal((await texts(".workspace-result"))[0], "Choose at least one folder.");
    await click(".workspace-folder", "shop");
    await click(".workspace-folder", "api");
    await shows(
        `document.querySelector(".workspace-result").textContent.trim() === "2 sessions"`,
        "the result, without the linked session that folds",
    );
    await run(`
        const name = document.querySelector(".workspace-field input");
        name.value = "Webshop";
        name.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await click(".workspace-foot button", "Create");
    await shows(
        `document.querySelector(".workspace-title-name")?.textContent === "Webshop"`,
        "the new workspace",
    );
    await shows(
        `document.body.textContent.includes("shop and api are now in Webshop.")`,
        "where the two folders went",
    );
    const saved = await app.workspaceNames.list(owner(app));

    assert.deepEqual(
        saved.items.map(({ name, folders }) => [name, folders]),
        [["Webshop", ["/dev/shop", "/dev/api"]]],
    );
    // Its folders have a tab, as there are two.
    assert.ok((await texts(".sidebar [role=tab]")).includes("Folders"));

    // A name is taken once.
    await click(".workspace-title");
    await click(".workspace-item", "New workspace");
    await click(".workspace-folder", "docs");
    await run(`
        const name = document.querySelector(".workspace-field input");
        name.value = "webshop";
        name.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await shows(
        `document.querySelector(".workspace-result").textContent.includes("You already have a workspace named webshop.")`,
        "the name is taken",
    );
    assert.equal(await read(`document.querySelector(".workspace-foot button").disabled`), true);
    await run(`(await import("/store.js")).closeSheet()`);
    await shows(`!document.querySelector(".workspace-sheet")`, "no sheet");

    // A change on another device shows here.
    await app.workspaceNames.save(owner(app), { id: saved.items[0]!.id, name: "Store" });
    await shows(
        `document.querySelector(".workspace-title-name")?.textContent === "Store"`,
        "the other device's name",
    );

    // Keys: the menu opens on Enter, arrows go through it, Escape closes it and gives the focus back.
    await run(`document.querySelector(".workspace-title").focus()`);
    await page.press("Enter");
    await shows(`document.querySelector(".workspace-menu")`, "the menu");
    await page.press("ArrowDown");
    await page.press("ArrowDown");
    assert.equal(await read(`document.activeElement.textContent.trim()`), "SStore");
    await page.press("Escape");
    await shows(`!document.querySelector(".workspace-menu")`, "no menu");
    await shows(`document.activeElement?.matches(".workspace-title")`, "the focus back");

    // One folder: no Folders tab, and no folder column. What waits elsewhere still shows, and a tap opens it.
    await click(".workspace-title");
    await click(".workspace-item", "docs");
    await shows(
        `document.querySelector(".workspace-title-name")?.textContent === "docs"`,
        "the docs workspace",
    );
    assert.ok(!(await texts(".sidebar [role=tab]")).includes("Folders"));
    assert.equal(await read(`document.querySelector(".splash-folder") === null`), true);
    await run(`
        const { store } = await import("/store.js");
        store.set({ sessions: store.state.sessions.map((each) =>
            each.id === 1003 ? { ...each, waiting: { at: Date.now() } } : each) });
    `);
    await shows(`document.querySelector(".workspace-elsewhere")`, "the line");
    assert.deepEqual(await texts(".workspace-elsewhere"), ["1 session needs you in Store"]);
    // A real tap, on whatever is there.
    await page.click({ selector: ".workspace-elsewhere" });
    await shows(`location.pathname === "/s/1003"`, "the session that needs the person");
    await shows(
        `document.querySelector(".workspace-title-name")?.textContent === "Store"`,
        "its workspace",
    );
    await shows(`!document.querySelector(".workspace-elsewhere")`, "no line there");
    await run(`(await import("/store.js")).navigate(null)`);
    await click(".workspace-title");
    await click(".workspace-item", "docs");
    await shows(
        `document.querySelector(".workspace-title-name")?.textContent === "docs"`,
        "docs again",
    );

    // New says where it starts, and still leads to every folder and worktree.
    await click(".sidebar .new-button");
    await shows(`document.querySelector(".workspace-menu-title")`, "where it starts");
    assert.deepEqual(await texts(".workspace-menu-title"), ["New session in docs"]);
    assert.deepEqual(await texts(".workspace-menu .workspace-item"), [
        "/dev/docs",
        "Another folder or a worktree…",
    ]);
    await page.press("Escape");

    // Delete: the sessions stay, a notice says where, and Undo brings it back.
    await click(".workspace-title");
    await click(".workspace-item", "Store");
    await click(".workspace-title");
    await click(".workspace-item", "Edit Store");
    await shows(`document.querySelector(".workspace-delete")`, "delete");
    assert.match((await texts(".workspace-delete"))[0], /Your sessions and folders stay\./);
    await click(".workspace-delete button");
    await shows(
        `document.body.textContent.includes("Deleted Store. Its sessions are now in shop and api.")`,
        "where the sessions are",
    );
    assert.deepEqual((await app.workspaceNames.list(owner(app))).items, []);
    assert.equal(app.sessions().length, rows.length);
    await click(".notice-action", "Undo");
    await shows(
        `document.querySelector(".workspace-title-name")?.textContent === "Store"`,
        "the workspace back",
    );

    // Someone invited to one session sees none, whatever their browser chose.
    const guest = app.config.addUser("Guest", "guest", ["1004"]);

    await app.workspaceNames.save(owner(app), {
        create: true,
        id: "ws:secret-1",
        name: "Secret",
        add: ["/s"],
    });
    const other = await browsers.open(2);

    await other.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
    await other.navigate(`${base}/`);
    await until(
        async () =>
            (await other.evaluate(
                `return String((await import("/store.js")).store.state.sessionsLoaded)`,
            )) === "true",
        "the guest's list",
    );
    assert.equal(
        await other.evaluate(`
            const { store } = await import("/store.js");
            const { setPrefs } = await import("/theme.js");
            setPrefs({ sessionsBy: "workspace" });
            await new Promise((done) => setTimeout(done, 200));
            return JSON.stringify([
                document.querySelector(".workspace-title") === null,
                store.state.workspaces?.items ?? [],
            ]);
        `),
        "[true,[]]",
    );
});

test("two devices, Undo, the folder picker, Home, and New in a filtered list keep what the person did", async (t) => {
    const at = (name: string) => join(root, "two", name);
    const [shop, api, docs, tree] = ["shop", "api", "docs", "tree"].map(at) as [
        string,
        string,
        string,
        string,
    ];

    for (const folder of [shop, api, docs, tree]) {
        mkdirSync(folder, { recursive: true });
    }

    const it = await start(t, "workspaces-two", [
        [2001, "Lead", shop],
        [2002, "Worker elsewhere", api, { linkedFrom: { id: 2001 } }],
        [2006, "Worker there only", at("only"), { linkedFrom: { id: 2002 } }],
        [2007, "Api", api],
        [2003, "Guide", docs],
        [2004, "In a tree", tree, { worktree: { path: tree, branch: "t", source: shop } }],
        [
            2005,
            "A worker of the tree",
            at("deeper"),
            {
                linkedFrom: { id: 2004 },
                worktree: { path: at("deeper"), branch: "d", source: tree },
            },
        ],
    ]);

    if (!it) {
        return;
    }

    const { app, base, page, run, read, shows, texts, click } = it;
    const me = owner(app);
    const names = app.workspaceNames;
    const folders = async () =>
        Object.fromEntries((await names.list(me)).items.map((item) => [item.name, item.folders]));
    const type = (value: string) =>
        run(`
            const name = document.querySelector(".workspace-field input");
            name.value = ${JSON.stringify(value)};
            name.dispatchEvent(new Event("input", { bubbles: true }));
        `);
    const show = async (id: string | null) =>
        run(`(await import("/workspaces.js")).showWorkspace(${JSON.stringify(id)})`);

    const edit = async (id: string) => {
        await run(
            `(await import("/store.js")).openSheet({ type: "workspace", id: ${JSON.stringify(id)} })`,
        );
        await shows(`document.querySelector(".workspace-field input")`, "the sheet");
    };

    const checked = `[...document.querySelectorAll(".workspace-folder")].filter(e => e.querySelector("input").checked).map(e => e.querySelector("b").textContent)`;
    const title = (name: string) =>
        shows(
            `document.querySelector(".workspace-title-name")?.textContent === ${JSON.stringify(name)}`,
            `${name} in the sidebar`,
        );

    // Folder mode has nothing of this feature on Home.
    assert.equal(await read(`document.querySelector(".splash-start.of-workspace") === null`), true);
    await run(`(await import("/theme.js")).setPrefs({ sessionsBy: "workspace" })`);

    // A team is in its lead's workspace, in the sidebar and on Home, and its workers' folders make none of their own.
    const listed = `(await import("/workspaces.js")).listWorkspaces()`;

    assert.deepEqual(await read(`${listed}.map((each) => each.name).sort()`), [
        "api",
        "docs",
        "shop",
    ]);
    await show(`dir:${api}`);
    await title("api");
    assert.deepEqual(
        await read(`(await import("/store.js")).workspaceOrder().map((each) => each.id)`),
        [2007],
    );
    // Opening a worker shows the lead's workspace, with the worker under its lead.
    await run(`(await import("/store.js")).navigate(2006)`);
    await title("shop");
    await shows(
        `[...document.querySelectorAll(".sidebar .session")].some((each) => each.textContent.includes("Lead"))`,
        "its lead",
    );
    await run(`(await import("/store.js")).navigate(null)`);

    // Folders: a worktree made from a worktree is in the folder that the first one came from.
    await names.save(me, { create: true, id: "ws:shop-shop", name: "Shop", add: [shop, api] });
    await show("ws:shop-shop");
    await title("Shop");
    await click(".sidebar [role=tab]", "Folders");
    await shows(`document.querySelector(".sidebar .session-group[data-key^='dir:']")`, "folders");
    assert.deepEqual(
        await read(
            `[...document.querySelectorAll(".sidebar .session-group[data-key^='dir:']")].map(e => e.dataset.key).sort()`,
        ),
        [`dir:${api}`, `dir:${shop}`],
    );
    await click(".sidebar [role=tab]", "Recent");

    // Another device adds a folder while Edit is open: it shows, and a new name does not take it out.
    await edit("ws:shop-shop");
    await names.save(me, { id: "ws:shop-shop", add: [docs] });
    await shows(`${checked}.length === 3`, "the other device's folder");
    await type("Webshop");
    await click(".workspace-foot button", "Save");
    await title("Webshop");
    assert.deepEqual(await folders(), { Webshop: [shop, api, docs] });

    // A new name on another device stays when only a folder changes here, and the notice says where that one is now.
    await edit("ws:shop-shop");
    await click(".workspace-folder input", "");
    await run(
        `[...document.querySelectorAll(".workspace-folder")].find(e => e.querySelector("b").textContent === "docs").querySelector("input").click()`,
    );
    await shows(`${checked}.join() === "api"`, "two folders out");
    await names.save(me, { id: "ws:shop-shop", name: "Store" });
    await shows(`document.querySelector(".workspace-field input").value === "Store"`, "its name");
    await click(".workspace-foot button", "Save");
    await shows(
        `document.body.textContent.includes("Moved out of Store. Now in shop and docs.")`,
        "where the folders went",
    );
    assert.deepEqual(await folders(), { Store: [api] });

    // Deleted on another device while Edit is open: Save says so, and does not bring it back.
    await edit("ws:shop-shop");
    await type("Old");
    await names.remove(me, "ws:shop-shop");
    await shows(`!(await import("/store.js")).store.state.workspaces.items.length`, "it is gone");
    assert.deepEqual(await texts(".workspace-sheet h2"), ["Edit workspace"]);
    await click(".workspace-foot button", "Save");
    await shows(
        `document.body.textContent.includes("This workspace was deleted on another device.")`,
        "the refusal",
    );
    assert.deepEqual(await folders(), {});
    await run(`(await import("/store.js")).closeSheet()`);

    // Undo takes no folder back from another workspace.
    await names.save(me, { create: true, id: "ws:shop-shop", name: "Shop", add: [shop, api] });
    await show("ws:shop-shop");
    await title("Shop");
    await edit("ws:shop-shop");
    await click(".workspace-delete button");
    await shows(`document.body.textContent.includes("Deleted Shop.")`, "the notice");
    await names.save(me, { create: true, id: "ws:other-one", name: "Other", add: [api] });
    await click(".notice-action", "Undo");
    await title("Shop");
    assert.deepEqual(await folders(), { Other: [api], Shop: [shop] });

    // Each way out of the folder picker goes back, with the name and the folders as they were.
    for (const back of ["Escape", "Cancel", "Close", "Back", "the browser's Back"]) {
        await run(`(await import("/store.js")).openSheet({ type: "workspace" })`);
        await shows(`document.querySelector(".workspace-folder")`, "the folders");
        assert.ok(
            (await texts(".workspace-folder")).some((folder: string) => folder.endsWith("/only")),
            "a folder with workers only can be chosen",
        );
        await type("Later");
        await click(".workspace-folder input", "");
        await click(".workspace-add");
        await shows(`document.querySelector(".folder-sheet .fp-buttons")`, "the picker");
        // History follows a moment later: a step for each sheet.
        await shows(`history.state?.pocket?.layers === 2`, "the picker's step back");

        if (back === "Escape") {
            await page.press("Escape");
        } else if (back === "Cancel") {
            await click(".fp-buttons button", "Cancel");
        } else if (back === "the browser's Back") {
            await page.go(-1);
        } else {
            await click(`.folder-sheet button[aria-label="${back}"]`);
        }

        await shows(`document.querySelector(".workspace-sheet")`, `the sheet after ${back}`);
        assert.equal(await read(`document.querySelector(".workspace-field input").value`), "Later");
        assert.equal(await read(`${checked}.length`), 1);
        await run(`(await import("/store.js")).closeSheet()`);
        await shows(`!history.state?.pocket?.layers`, "no sheet");
    }

    // New in a list filtered by a tag: the session gets the tag, so the list shows it.
    await app.setExtensionEnabled(me, "session-tags.ts", true);
    await shows(`(await import("/extension-ui.js")).sessionFilters().length > 0`, "the tag filter");
    await run(
        `await (await import("/store.js")).api("x/session-tags/tags", { ids: [2003], add: ["work"] })`,
    );
    await show(`dir:${docs}`);
    await title("docs");
    await click('.sidebar button[aria-label^="Filter by tag"]');
    await click(".tags-choice input");
    await click(".tags-sheet .button.primary", "Done");
    const before = app.sessions().map((each) => each.id);

    await click(".sidebar .new-button");
    await click(".workspace-menu .workspace-item", "docs");
    await until(async () => app.sessions().length === before.length + 1, "the new session");
    const made = app.sessions().find((each) => !before.includes(each.id))!.id;

    await shows(
        `[...document.querySelectorAll(".sidebar .session")].length === 2`,
        `session ${made} in the filtered list`,
    );

    // A page opened at a session, as from a notification, shows that session's workspace.
    await show("ws:shop-shop");
    await page.navigate(`${base}/s/2003`);
    await title("docs");

    // Without a choice in this tab, what another tab chooses later does not change it.
    await show(null);
    await page.navigate(`${base}/`);
    await shows(`(await import("/store.js")).store.state.workspaces`, "the page");
    await shows(
        `document.querySelector(".workspace-title-name")?.textContent.startsWith("All")`,
        "all",
    );
    await run(
        `(await import("/person-storage.js")).personStorage.set("workspace", "ws:shop-shop")`,
    );
    assert.equal(await read(`(await import("/workspaces.js")).currentWorkspace()`), null);

    // The switcher's search: Enter does nothing until there is a word, and a key shows where the focus is.
    for (let i = 0; i < 10; i++) {
        await names.save(me, {
            create: true,
            id: `ws:many-000${i}`,
            name: `Many ${i}`,
            add: [`/many/${i}`],
        });
    }

    await click(".workspace-title");
    await shows(`document.querySelector(".workspace-search input")`, "the search");
    await run(`document.querySelector(".workspace-search input").focus()`);
    await page.press("Enter");
    assert.equal(await read(`Boolean(document.querySelector(".workspace-menu"))`), true);
    assert.notEqual(
        await read(`getComputedStyle(document.querySelector(".workspace-search")).boxShadow`),
        "none",
    );
    await run(`
        const search = document.querySelector(".workspace-search input");
        search.value = "many 3";
        search.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await shows(
        `document.querySelectorAll(".workspace-menu [data-match]").length === 1`,
        "a match",
    );
    await page.press("Enter");
    await title("Many 3");
});
