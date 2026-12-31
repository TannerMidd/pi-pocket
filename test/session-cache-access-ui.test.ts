// A closed tab leaves no event stream to hear a revocation. Keep its actual browser storage across tabs.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Chromium } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import type { RecordSharingView } from "../types/pocket.d.ts";
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";

const executable = findBrowser();

after(cleanUp);

test("a device stamp belongs to one live account, role and scope, not its display name", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "stamp"));
    const { user } = app.config.addUser("Guest", "guest");
    const other = app.config.addUser("Other", "guest").user;
    const stamp = () => app.sessionUser(user).accessStamp;

    t.after(() => app.close());
    const full = stamp();

    assert.match(full!, /^[a-zA-Z0-9_-]{43}$/);
    assert.equal((await app.hello(user)).user.accessStamp, full);
    assert.notEqual(app.sessionUser(other).accessStamp, full);
    app.config.updateUser(user.id, { name: "New name" });
    assert.equal(stamp(), full);
    app.config.updateUser(user.id, { role: "viewer" });
    const viewer = stamp();

    assert.notEqual(viewer, full);
    app.config.updateUser(user.id, { sessions: ["1", "2"] });
    const scoped = stamp();

    assert.notEqual(scoped, viewer);
    app.config.updateUser(user.id, { sessions: ["2", "1"] });
    assert.equal(stamp(), scoped);
    app.config.removeUser(user.id);
    assert.equal(stamp(), null);
});

test(
    "closed tabs do not restore a guest's revoked group transcript, even before /api/me",
    {
        skip: !executable,
    },
    async (t) => {
        const app = await openApp(scriptedModel());
        const session = await newSession(app);
        const id = Number(session);
        const guest = app.config.addUser("Guest", "guest");
        const other = app.config.addUser("Other", "guest");
        const host = "127.0.0.1";
        const handle = createHandler({ app, listen: { host, port: 0 }, restart: () => {} });
        let pending: PromiseWithResolvers<void> | undefined;
        let switched = false;
        const attach = app.attach.bind(app);
        let delayed: PromiseWithResolvers<void> | undefined;
        let disconnect: (() => void) | undefined;

        app.attach = async (client) => {
            await delayed?.promise;
            disconnect = () => client.close?.();
            await attach(client);
        };

        const server = createServer(async (request, response) => {
            if (request.url === "/api/me") {
                await pending?.promise;
            }

            if (switched && request.url?.startsWith("/api/")) {
                // As if another client signed in between the document request and the first API call.
                delete request.headers.cookie;
                request.headers.authorization = `Bearer ${other.token}`;
            }

            await handle(request, response);
        });

        t.after(async () => {
            pending?.resolve();
            delayed?.resolve();
            server.closeAllConnections();
            server.close();
            await app.close();
        });
        await new Promise<void>((ready) => server.listen(0, host, ready));
        const origin = `http://${host}:${(server.address() as { port: number }).port}`;

        const spaces = async (body?: object) => {
            const response = await fetch(`${origin}/api/extension-records/spaces`, {
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
            });
            const text = await response.text();

            assert.equal(response.status, 200, text);

            return JSON.parse(text) as RecordSharingView;
        };

        const edit = async (change: object) =>
            spaces({ revision: (await spaces()).revision, change });
        const place = (await edit({ create: "workspace", name: "Private" })).places[0]!.id;
        const group = (await edit({ create: "group", name: "Crew" })).groups[0]!.id;
        const include = (include: boolean) => edit({ member: group, user: guest.user.id, include });

        await include(true);
        await edit({ grant: place, group, access: "edit" });
        await edit({ session: id, place });
        await say(app, session, "Nightjar transcript");
        const browser = await Chromium.launch(executable!, join(root, "access-ui"), []);
        const cdp = browser.connection;
        const { browserContextId } = await cdp.send("Target.createBrowserContext");

        t.after(async () => {
            browser.kill();
            await browser.exited;
        });

        const open = async (login = false) => {
            const { targetId } = await cdp.send("Target.createTarget", {
                browserContextId,
                url: "about:blank",
            });
            const { sessionId } = await cdp.send("Target.attachToTarget", {
                targetId,
                flatten: true,
            });
            const send = (method: string, params: Record<string, unknown>) =>
                cdp.send(method, params, sessionId);

            const run = async (script: string) => {
                const { result, exceptionDetails } = await send("Runtime.evaluate", {
                    expression: `(async () => { ${script} })()`,
                    returnByValue: true,
                    awaitPromise: true,
                });

                assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));

                return result.value;
            };

            await send("Page.enable", {});
            await send("Page.addScriptToEvaluateOnNewDocument", {
                source: `
            window.shown = false;
            window.pings = 0;
            window.EventSource = class extends EventSource {
                constructor(url) {
                    super(url);
                    this.addEventListener('ping', () => window.pings++);
                }
            };
            if (${switched}) {
                // Resolve /api/me before the first read completes, even on a fast machine. Delay the
                // completion notification, not the IndexedDB transaction or its actual data.
                const gotMe = Promise.withResolvers();
                const text = Response.prototype.text;
                Response.prototype.text = async function() {
                    const data = await text.call(this);
                    if (this.url.endsWith('/api/me')) setTimeout(gotMe.resolve, 0);
                    return data;
                };
                const transaction = IDBDatabase.prototype.transaction;
                IDBDatabase.prototype.transaction = function(...args) {
                    const tx = transaction.apply(this, args);
                    if (this.name === 'pocket-sessions') {
                        tx.addEventListener('complete', e => {
                            e.stopImmediatePropagation();
                            gotMe.promise.then(async () => {
                                const { store } = await import('/store.js');
                                store.subscribe(state => {
                                    if (state.view.conversation?.id === ${id}) window.shown = true;
                                });
                                tx.oncomplete?.(e);
                            });
                        });
                    }
                    return tx;
                };
            }
            new MutationObserver(() => {
                if (document.body?.textContent.includes("Nightjar transcript")) window.shown = true;
            }).observe(document, {childList: true, subtree: true, characterData: true});
        `,
            });
            const prefix = login ? `/login?token=${encodeURIComponent(guest.token)}&next=` : "";

            await send("Page.navigate", { url: `${origin}${prefix}/s/${id}` });
            await until(
                async () =>
                    run(`return !!document.querySelector("#pocket-known") &&
            document.readyState === "complete" && !document.getElementById("app").hidden;`).catch(
                        () => false,
                    ),
                "the device check",
            );

            return {
                run,
                saved: () =>
                    run(`return !!(await (await import("/session-cache.js")).read(${id}, false));`),
                close: () => cdp.send("Target.closeTarget", { targetId }),
            };
        };

        const save = async () => {
            const tab = await open();

            await until(
                () =>
                    tab.run(
                        `return window.shown && (await import("/store.js")).viewSynced(${id});`,
                    ),
                "live transcript",
            );
            await tab.run(`(await import("/view-cache.js")).saveShown();`);
            await until(tab.saved, "an IndexedDB snapshot");
            await tab.close();
        };

        const live = await open(true);

        await until(
            () => live.run(`return (await import("/store.js")).viewSynced(${id});`),
            "first authorized view",
        );
        const access = await live.run(`
            const { store, viewSynced } = await import("/store.js");
            const known = (await import("/view-cache.js")).knownFromPage();
            window.authority = () => [store.state.connection, viewSynced(${id}), store.state.view.conversation?.id ?? null];
            window.lostSync = false;
            store.subscribe(state => {
                if (state.connection === 'closed' && !viewSynced(${id})) window.lostSync = true;
            });
            return [known.user.accessStamp, store.state.me.accessStamp];
        `);

        assert.deepEqual(access, Array(2).fill(app.sessionUser(guest.user).accessStamp));
        delayed = Promise.withResolvers<void>();
        assert.ok(disconnect);
        disconnect();
        await until(
            () => live.run("return window.lostSync;"),
            "disconnect invalidated the reader and editor",
        );
        await include(false);
        await until(
            () => live.run("return window.pings >= 2;"),
            "reconnected transport before hello",
        );
        const between = await live.run("return window.authority();");

        delayed.resolve();
        assert.deepEqual(between, ["closed", false, null], "a ping is not an authorized view");
        await until(
            () => live.run(`return !!(await import("/store.js")).store.state.missing;`),
            "revoked on reconnect",
        );
        // A grant on a live connection also needs the new stamp, before it saves any new views.
        await include(true);
        await until(
            () => live.run(`return window.authority()[1];`),
            "authorized after a live grant",
        );
        assert.equal(
            await live.run(`return (await import("/store.js")).store.state.me.accessStamp;`),
            access[0],
        );

        for (const role of ["viewer", "guest"] as const) {
            await app.setAccess(owner(app), guest.user.id, { role });
            const stamp = app.sessionUser(guest.user).accessStamp;

            await until(
                () =>
                    live.run(`
                    const { store, viewSynced } = await import("/store.js");
                    return viewSynced(${id}) && store.state.me.role === "${role}" &&
                        store.state.me.accessStamp === ${JSON.stringify(stamp)};
                `),
                `fresh authorization as ${role}`,
            );
        }

        await live.close();
        await save();
        pending = Promise.withResolvers<void>();
        const same = await open();

        await until(() => same.run("return window.shown;"), "a valid preview before /api/me");
        assert.equal(await same.saved(), true);
        await same.close();
        await include(false);
        assert.notEqual(app.sessionUser(guest.user).accessStamp, access[0]);
        const denied = await open();

        assert.equal(
            await denied.run("return window.shown;"),
            false,
            "no preview with revoked membership",
        );
        await until(async () => !(await denied.saved()), "drop the stale snapshot before /api/me");
        pending.resolve();
        await until(
            () => denied.run(`return !!(await import("/store.js")).store.state.missing;`),
            "denied live view",
        );
        assert.equal(await denied.run("return window.shown;"), false);
        await denied.close();
        await include(true);
        await save();
        switched = true;
        const different = await open();

        await until(
            () =>
                different.run(
                    `return (await import("/store.js")).store.state.me?.id === ${JSON.stringify(other.user.id)};`,
                ),
            "the new account",
        );
        assert.equal(
            await different.run("return window.shown;"),
            false,
            "an answered /api/me takes precedence",
        );
        await until(async () => !(await different.saved()), "drop the previous account's snapshot");
        assert.equal(
            await different.run(
                `return (await import("/store.js")).store.state.view.conversation;`,
            ),
            null,
        );
    },
);
