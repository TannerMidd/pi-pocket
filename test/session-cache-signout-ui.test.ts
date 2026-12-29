// Session and draft ownership on the device, through reloads and sign-out.
import { waitForModules } from "./browser-modules.ts";
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

after(cleanUp);

test("a cached question restores its unsent answer once the person is known", real, async () => {
    const questions = [
        {
            header: "Map",
            question: "Which map?",
            options: [{ label: "Roads" }, { label: "Transit" }],
        },
    ];
    const app = await openApp(
        scriptedModel(() =>
            fauxAssistantMessage([fauxToolCall("ask", { questions })], { stopReason: "toolUse" }),
        ),
    );
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const identity = Promise.withResolvers<void>();
    let hold = false;
    const server = createServer(async (request, response) => {
        if (hold && request.url === "/api/me") {
            await identity.promise;
        }

        await handle(request, response);
    });
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "question-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        await app.commands.submit(id, owner(app), { text: "Ask me", requestId: "ask-draft" });
        await until(() => app.approvals.forConversation(id).length === 1, "the question");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        assert.ok(await page.waitFor({ selector: ".ask-other" }));
        await page.evaluate(`
            const other = document.querySelector(".ask-other");

            other.focus();
            other.value = "Bike lanes";
            other.dispatchEvent(new InputEvent("input", { bubbles: true }));
            (await import("/view-cache.js")).saveShown();
        `);
        await page.press("Tab");
        await until(
            async () =>
                (await page.evaluate(`
                    const { readDevice } = await import("/view-cache.js");

                    return String(!!(await readDevice(${id}))?.record.view.approvals.length);
                `)) === "true",
            "the question on the device",
        );

        hold = true;
        await page.reload();
        assert.ok(await page.waitFor({ selector: "form.ask" }));
        assert.equal(
            await page.evaluate(`return String(!!document.querySelector("form.ask :enabled"))`),
            "false",
            "no answer or action before the person is known",
        );
        identity.resolve();
        await until(
            async () =>
                (await page.evaluate(`
                    const { viewSynced } = await import("/store.js");

                    return String(viewSynced(${id}) &&
                        document.querySelector(".ask-other")?.value === "Bike lanes" &&
                        !document.querySelector("form.ask [type=submit]").disabled);
                `)) === "true",
            "the unsent answer in the live card",
        );
        assert.equal(app.approvals.forConversation(id).length, 1);
    } finally {
        identity.resolve();
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});

test("a session left just before signing out is not saved on the device after", real, async () => {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "signout-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const [first, second] = [await newSession(app), await newSession(app)];

        await say(app, first, "session words");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const inPage = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;

        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${first}`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify((await import("/store.js")).viewSynced(${first}) &&
                        document.body.textContent.includes("session words"))`,
                ),
            "the session",
        );
        // Prove the device has this session before testing both deletion and the delayed save on leaving.
        await inPage(`(await import("/view-cache.js")).saveShown(); return "null";`);
        await until(
            () =>
                inPage<boolean>(`
                    const { readDevice } = await import("/view-cache.js");
                    const saved = await readDevice(${first});

                    return JSON.stringify(saved?.info.id === ${first} && saved.record.view.conversation.id === ${first});
                `),
            "the first session saved on the device",
        );
        // Leave it, and sign out before its next save, while the server takes its time to answer the sign-out.
        await inPage(`
            const store = await import("/store.js");
            const fetched = fetch;

            globalThis.fetch = async (url, options) => {
                if (String(url).endsWith("/logout")) {
                    await new Promise((resolve) => setTimeout(resolve, 1300));
                }

                return fetched(url, options);
            };
            store.navigate(${Number(second)});
            void store.signOut();

            return "null";
        `);
        await until(
            async () =>
                inPage<boolean>(`return JSON.stringify(document.readyState === "complete" &&
                    new URL(performance.getEntriesByType("navigation")[0].name).pathname === "/" &&
                    (await import("/store.js")).store.state.me === null)`).catch(() => false),
            "signed out",
        );

        // This is a new document. Inspect both stores directly, without the app's deadline for a fast first paint.
        const kept = await inPage<number[]>(`
            const db = await new Promise((resolve, reject) => {
                const open = indexedDB.open("pocket-sessions");

                open.onupgradeneeded = () => open.transaction.abort();
                open.onerror = () => reject(open.error);
                open.onblocked = () => reject(new Error("Session cache inspection blocked"));
                open.onsuccess = () => resolve(open.result);
            });
            try {
                const stores = ["info", "views"];
                const tx = db.transaction(stores, "readonly");
                const counts = stores.map((store) => tx.objectStore(store).count());

                await new Promise((resolve, reject) => {
                    tx.oncomplete = resolve;
                    tx.onabort = () => reject(tx.error);
                });

                return JSON.stringify(counts.map((count) => count.result));
            } finally {
                db.close();
            }
        `);

        assert.deepEqual(kept, [0, 0], "no session metadata or views left after sign-out");
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});

test(
    "session rows, Home and launcher distinguish local drafts without exposing the text",
    real,
    async () => {
        const app = await openApp(scriptedModel(), join(root, "drafts"));
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "drafts-ui-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const first = await newSession(app);
            const second = await newSession(app);
            const named = await newSession(app);

            await app.commands.updateSession(named, owner(app), { title: "New session" });
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const page = await browsers.open(1);

            // page.type clicks the measured center. The pane grows from 87%, moving the box
            // out from under that point even when the installed editor already has focus.
            const ready = async () => {
                await waitForModules(
                    page,
                    "pocket-workspace",
                    "pocket-composer",
                    "pocket-sessions",
                );
                await until(
                    async () =>
                        (await page.evaluate(`
                            const { viewSynced } = await import("/store.js");
                            const box = document.querySelector(".composer textarea");

                            return String(viewSynced(${first}) && box?.checkVisibility() &&
                                getComputedStyle(box.closest(".pane")).transform === "none");
                        `)) === "true",
                    "the live message box at rest",
                );
            };

            const labels = async (scope: string) =>
                JSON.parse(
                    await page.evaluate(`
                        const scope = document.querySelector(${JSON.stringify(scope)});

                        if (!scope) {
                            return "[]";
                        }

                        if (scope.textContent.includes("Nightjar")) {
                            throw new Error("A draft is visible outside its preview");
                        }

                        // In session order: a sorted list would also pass with two drafts swapped.
                        const hints = [...scope.querySelectorAll(".session-draft:not(:empty)")];
                        const shown = [${first}, ${second}, ${named}].map(id => {
                            const hint = hints.find(e =>
                                e.closest(".session-row")?.dataset.id === String(id) ||
                                e.id === "launcher-option-session%3A" + id + "-draft" ||
                                e.id === "home-draft-" + id
                            );

                            return hint?.checkVisibility({ visibilityProperty: true }) ? hint.textContent : "";
                        });

                        return JSON.stringify(shown.filter(Boolean).length === hints.length ? shown : []);
                    `),
                ) as string[];
            const count = async (scope: string) => (await labels(scope)).filter(Boolean).length;

            await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await page.navigate(`${base}/s/${first}`);
            await ready();
            await page.type({ selector: ".composer textarea" }, "Nightjar");
            assert.equal(
                await page.evaluate(
                    `return (await import("/store.js")).drafts.get(${first}) === "Nightjar"`,
                ),
                "true",
                "the typed draft belongs to the first session",
            );
            await until(async () => (await labels(".sidebar"))[0] === "Draft · 1 word", "a draft");
            assert.deepEqual(await labels(".sidebar"), ["Draft · 1 word", "", ""]);
            await page.evaluate(`
                const { drafts } = await import("/store.js");

                drafts.set(${second}, "Nightjar at dusk");
                drafts.set(${named}, "Nightjar at dawn");
            `);
            await page.reload();
            await ready();
            const expected = ["Draft · 1 word", "Draft · 3 words", "Draft"];

            await until(async () => (await count(".sidebar")) === 3, "restored draft labels");
            assert.deepEqual(await labels(".sidebar"), expected);
            await page.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
            await until(async () => (await count(".launcher")) === 3, "launcher draft labels");
            assert.deepEqual(await labels(".launcher"), expected);
            await page.press("Escape");
            await page.type({ selector: ".composer textarea" }, "");
            await until(async () => (await count(".sidebar")) === 2, "a cleared draft");
            assert.deepEqual(await labels(".sidebar"), ["", "Draft · 3 words", "Draft"]);

            // Same folder, title, word count and length: only a deliberate peek tells them apart.
            await page.type({ selector: ".composer textarea" }, "Nightjar at dawn");
            await until(async () => (await count(".sidebar")) === 3, "the matching drafts");
            const { x, y } = await page.locate({
                selector: `.sidebar [data-id="${second}"] button.session`,
            });
            const preview = () =>
                page.evaluate(`return document.querySelector('.session-menu')?.textContent ?? ''`);

            await page.input([{ type: "click", button: "right", x, y }]);
            await until(async () => (await preview()).includes("Peek at draft"), "the draft menu");
            assert.doesNotMatch(await preview(), /Nightjar/);
            await page.press("ArrowDown");
            await page.press("Enter");
            assert.match(await preview(), /Nightjar at dusk/);
            assert.doesNotMatch(await preview(), /Nightjar at dawn/);
            assert.deepEqual(await labels(".sidebar"), [
                "Draft · 3 words",
                "Draft · 3 words",
                "Draft",
            ]);
            assert.equal(
                await page.evaluate(`
                    const { drafts, store } = await import("/store.js");

                    drafts.set(${second}, "Nightjar at noon");

                    return String(!document.body.textContent.includes("Nightjar at dusk") &&
                        !document.body.textContent.includes("Nightjar at noon") &&
                        store.state.conversationId === ${first});
                `),
                "true",
                "a change clears the peek immediately without opening either session",
            );
            assert.ok(app.sessions(owner(app)).every((s) => !s.title?.includes("Nightjar")));

            await page.navigate(`${base}/`);
            await until(async () => (await count(".splash")) === 3, "Home draft labels");
            assert.deepEqual(await labels(".splash"), [
                "Draft · 3 words",
                "Draft · 3 words",
                "Draft",
            ]);
        } finally {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        }
    },
);

test("files attached to a draft are this person's, and go with their sign-out", real, async () => {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "signout-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const id = await newSession(app);

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const inPage = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;
        const kept = () =>
            inPage<string[]>(
                `return JSON.stringify(Object.keys(localStorage).filter((key) => /^pocket\\.person\\..*:attached\\./.test(key)))`,
            );

        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${id}`);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".composer input[type=file]") !== null)`,
                ),
            "the message box",
        );
        await inPage(`
            const data = new DataTransfer();

            data.items.add(new File(["attached notes"], "notes.txt", { type: "text/plain" }));
            const picker = document.querySelector(".composer input[type=file]");

            picker.files = data.files;
            picker.dispatchEvent(new Event("change", { bubbles: true }));

            return "null";
        `);
        await until(async () => (await kept()).length === 1, "the file kept with the draft");
        // Under the person's own id, so another one signed in on this browser does not get it.
        assert.deepEqual(await kept(), [`pocket.person.${app.config.users[0]!.id}:attached.${id}`]);

        await inPage(`void (await import("/store.js")).signOut(); return "null"`);
        await until(
            async () =>
                inPage<boolean>(`return JSON.stringify(document.readyState === "complete" &&
                    new URL(performance.getEntriesByType("navigation")[0].name).pathname === "/" &&
                    (await import("/store.js")).store.state.me === null)`).catch(() => false),
            "signed out",
        );
        assert.deepEqual(await kept(), []);
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});
