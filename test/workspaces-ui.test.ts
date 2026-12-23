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
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

test("a person groups sessions by workspace, makes one, finds what needs them, and deletes it", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "workspaces-ui"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    });
    // Shop has a linked session in a worktree of its own; Docs has one session.
    const rows: [number, string, string, object?][] = [
        [1001, "Cart", "/dev/shop"],
        [1002, "Cart tests", "/trees/shop-tests", { linkedFrom: { id: 1001 } }],
        [1003, "Orders", "/dev/api"],
        [1004, "Guide", "/dev/docs"],
    ];

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        for (const [id, title, cwd, more] of rows) {
            const at = Date.now() - id;

            items[String(id)] = { title, cwd, createdAt: at, updatedAt: at, ...more } as never;

            if (id === 1002) {
                items[String(id)]!.worktree = { path: cwd, branch: "tests", source: "/dev/shop" };
            }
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

    await app.workspaceNames.save(owner(app), { id: "ws:secret-1", name: "Secret", add: ["/s"] });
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
