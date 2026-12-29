import { cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Auth } from "../src/server/auth.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { ConfigStore, helloUser } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";

after(cleanUp);

test("tiled windows: a new person is marked to start without them, one from before is not", () => {
    const dir = join(root, "tiling-config");
    const fresh = new ConfigStore(dir);
    const owner = fresh.users[0]!;

    assert.equal(helloUser(owner).tilingOff, true);
    assert.equal(helloUser(fresh.addUser("New", "guest").user).tilingOff, true);

    // A person saved before the mark existed: reading and saving the profile does not add it.
    delete owner.tilingOff;
    fresh.save();
    const reopened = new ConfigStore(dir);

    reopened.updateUser(owner.id, { name: "Before" });
    assert.equal("tilingOff" in helloUser(new ConfigStore(dir).users[0]!), false);
});

test("tiled windows: who was there before signs in again as the same record", () => {
    const config = new ConfigStore(join(root, "tiling-devices"));
    const auth = new Auth(config);
    const owner = config.users[0]!;
    const guest = config.addUser("Guest", "guest");

    delete owner.tilingOff;
    delete guest.user.tilingOff;

    // The owner's other device (`Sign in as me`), and a guest's own sign-in link, make no one new.
    const device = auth.redeem(auth.createInvite(owner, { role: "owner" }).code, "Phone")!;

    for (const user of [device.user, auth.tokenUser(device.token)!, auth.tokenUser(guest.token)!]) {
        assert.equal("tilingOff" in helloUser(user), false);
    }

    assert.equal(config.users.length, 2);
});

test("tiled windows: off for a new person until they turn them on, as before for the others", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "tiling-browser"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await newSession(app);
    // The owner is from before (`oldProfile`); someone who joins now is new.
    const invited = app.config.addUser("Invited", "guest");
    const second = app.config.addUser("Second", "guest");
    const before = app.config.addUser("Before", "guest");
    const owner = app.config.ownerToken;

    delete before.user.tilingOff;

    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const ready = (condition: string) =>
        until(
            async () => (await page.evaluate(`return String(${condition})`)) === "true",
            condition,
        );

    // What the page shows once it knows who is signed in: `me`, the windows, and that person's saved choice.
    const shown = async () => {
        await ready(`!!document.querySelector(".session-row")`);
        await ready(`!!(await import("/store.js")).store.state.me`);

        return page.evaluate(`
            const { prefs } = await import("/theme.js");
            const { store } = await import("/store.js");
            const saved = JSON.parse(localStorage.getItem("pocket.appearance") ?? "{}");
            const chosen = saved.tilingBy?.[store.state.me.id] ?? "unsaved";

            return [prefs().tiling, document.documentElement.dataset.tiling, chosen].join(" ");
        `);
    };

    // Sign in on a browser that holds `saved` and nothing else (a new device when it is empty), or all it "kept".
    const signIn = async (token: string, saved?: object | "kept") => {
        await page.navigate(`${base}/manifest.webmanifest`);
        await page.evaluate(`
            await fetch("/login", { method: "POST", body: new URLSearchParams({ token: ${JSON.stringify(token)} }) });
            if (${saved !== "kept"}) {
                localStorage.clear();
            }

            ${typeof saved === "object" ? `localStorage.setItem("pocket.appearance", ${JSON.stringify(JSON.stringify(saved))});` : ""}
        `);
        await page.navigate(`${base}/`);
    };

    // As the app's Sign out ends it: the server's cookie goes, the browser's appearance stays.
    const signOut = async () => {
        const since = page.logSeq;

        // Sign out can draw .signin in the old document. Wait for its replacement before querying it.
        await page.evaluate(`void (await import("/store.js")).signOut()`);
        await until(
            () =>
                page.logs(since).some(({ level }) => level === "nav") && !browsers.state(1).loading,
            "the new document after sign-out",
        );
        await ready(`!!document.querySelector(".signin")`);
    };

    const reload = async () => {
        await page.evaluate(`window.beforeReload = true`);
        await page.reload();
        await ready(`!window.beforeReload`);
    };

    const set = (patch: object) =>
        page.evaluate(`(await import("/theme.js")).setPrefs(${JSON.stringify(patch)})`);

    await page.setViewport(VIEWPORTS.desktop);

    // A new person. Another choice does not save the switch for them, and their own choice stays.
    await signIn(invited.token);
    assert.equal(await shown(), "false off unsaved");
    await set({ text: 16 });
    await reload();
    assert.equal(await shown(), "false off unsaved");
    await set({ tiling: true });
    await reload();
    assert.equal(await shown(), "true on true");

    // One from before who never touched the switch, on a new device and after another choice.
    await signIn(owner);
    assert.equal(await shown(), "true on unsaved");
    await set({ text: 16 });
    await reload();
    assert.equal(await shown(), "true on unsaved");

    // A guest from before, opening their own link on a new device.
    await signIn(before.token);
    assert.equal(await shown(), "true on unsaved");

    // One from before with it on, and with it off.
    await signIn(owner, { tiling: true });
    assert.equal(await shown(), "true on unsaved");
    await signIn(owner, { tiling: false });
    assert.equal(await shown(), "false off unsaved");

    // One browser, one person after another: what A chose, and what was saved without a name, is not B's.
    await signIn(invited.token, { tiling: true });
    assert.equal(await shown(), "false off unsaved");
    await set({ tiling: true });
    await signOut();
    await signIn(second.token, "kept");
    assert.equal(await shown(), "false off unsaved");
    await set({ tiling: true });
    await set({ tiling: false });
    await signOut();
    await signIn(invited.token, "kept");
    assert.equal(await shown(), "true on true");

    // A tap before the server said who this is: on the screen at once, and saved for them once it did.
    const early = await page.evaluate(`
        const { store } = await import("/store.js");
        const { prefs, setPrefs } = await import("/theme.js");
        const { me } = store.state;

        store.set({ me: undefined });
        setPrefs({ tiling: false });
        const unknown = [prefs().tiling, document.documentElement.dataset.tiling];

        store.set({ me });

        return unknown.join(" ");
    `);

    assert.equal(early, "false off");
    await reload();
    assert.equal(await shown(), "false off false");

    // A different person answers than the one whose view was tapped: the tap is nobody's.
    const other = await page.evaluate(`
        const { store } = await import("/store.js");
        const { setPrefs } = await import("/theme.js");
        const { me } = store.state;

        store.set({ me: undefined });
        setPrefs({ tiling: true });
        store.set({ me: { ...me, id: "other" } });
        const saved = JSON.parse(localStorage.getItem("pocket.appearance")).tilingBy;
        const answer = [saved[me.id], saved.other ?? "unsaved"];

        store.set({ me });

        return answer.join(" ");
    `);

    assert.equal(other, "false unsaved");

    // A save keeps the choice another tab made since this one started.
    const kept = await page.evaluate(`
        const saved = JSON.parse(localStorage.getItem("pocket.appearance"));
        saved.tilingBy.elsewhere = true;
        localStorage.setItem("pocket.appearance", JSON.stringify(saved));
        (await import("/theme.js")).setPrefs({ text: 17 });

        return JSON.parse(localStorage.getItem("pocket.appearance")).tilingBy.elsewhere;
    `);

    assert.equal(kept, "true");
});
