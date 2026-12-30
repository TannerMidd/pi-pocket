/** The model's calls are scripted. The tool, its files, the cards, both tabs, and each tap are real. */
import {
    cleanUp,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { noDirectoryWatch } from "./directory-watch.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const data = join(root, "data");
const folder = join(data, "extensions");
const staged = join(folder, ".staged", "notebook", "files");
const NOTE = "Maple footbridge, north bank.";
const DRAFT = "Which trail is dry today?";
const FILES = ["notebook.ts", "notebook/index.js", "notebook/line.js", "notebook/trim.ts"];
const field = `document.querySelector('textarea[aria-label="New note"]')`;
const section = `document.querySelector('section[aria-label="Private notes"]')`;
const composer = `document.querySelector('.composer textarea')`;
const pin = `document.querySelector('button[aria-label="Notebook"]')`;
const cards = `[...document.querySelectorAll('[data-part=approval]')]`;
const notice = (words: string) =>
    `[...document.querySelectorAll('.notice')].some((each) => each.innerText.includes(${JSON.stringify(words)}))`;

after(cleanUp);

const change = (text: string, from: string, to: string) => {
    assert.equal(text.split(from).length > 1, true, from);

    return text.replaceAll(from, to);
};

test(
    "a new notebook of 4 files runs nothing until a tap in either tab, and is on only once the tab that asked has it",
    { skip: noDirectoryWatch || !findBrowser() },
    async (t) => {
        // The fixture, with a helper for each part: neither works without its own.
        // All 3 tabs can load the code. Only the owner can read and write notes.
        const server = `import { trim } from "./notebook/trim.ts";\n(globalThis as any).ran = ((globalThis as any).ran ?? 0) + 1;\n${change(
            change(
                readFileSync("test/fixtures/notebook/server.ts.txt", "utf8"),
                'web.client("notebook", owner)',
                'web.client("notebook", { access: "steer" })',
            ),
            "return { notes: [...doc.notes] };",
            "return { notes: doc.notes.map(trim) };",
        )}`;
        const page = `import { line } from "./line.js";\n${change(
            readFileSync("test/fixtures/notebook/client.js.txt", "utf8"),
            "setNotes(result.notes)",
            "setNotes(result.notes.map(line))",
        )}`;
        const files: Record<string, string> = {
            "notebook/index.js": page,
            "notebook.ts": server,
            "notebook/trim.ts": "export const trim = (note: string) => note.trim();\n",
            "notebook/line.js": "export const line = (note) => `– ${note}`;\n",
        };

        const ran = () => (globalThis as { ran?: number }).ran ?? 0;
        let call: { name: string; args: object } | undefined;
        const results: string[] = [];
        const model = scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            if (role === "toolResult") {
                results.push(text);
            } else if (call !== undefined && text.endsWith("Do it.")) {
                const { name, args } = call;

                call = undefined;

                return fauxAssistantMessage([fauxToolCall(name, args as never)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage("Done.");
        });

        const app = await openApp(model, data, undefined, undefined, { newProfile: true });
        const on = { host: loopback, port: 0 };
        const http: Server = createServer(createHandler({ app, listen: on, restart: () => {} }));
        const browsers = new Browsers({
            dataDir: join(root, "first-ui"),
            load: async () => undefined,
            save: () => {},
        });

        await new Promise<void>((done) => http.listen(on, done));
        app.loader.watch();
        await new Promise((done) => setTimeout(done, 500));
        t.after(async () => {
            await browsers.closeAll({ final: true });
            http.closeAllConnections();
            await new Promise((done) => http.close(done));
            await app.close();
        });
        await app.setOnboarding(owner(app), "done");

        const id = await newSession(app);
        const base = `http://${loopback}:${(http.address() as AddressInfo).port}`;

        const tab = async (at: number, token = app.config.ownerToken) => {
            const view = await browsers.open(at, {
                viewport: { width: 1280, height: 860, mobile: false, scale: 1 },
            });
            const js = async (expression: string) =>
                JSON.parse(await view.evaluate(`JSON.stringify(${expression})`));
            const see = (condition: string, what: string) =>
                until(async () => (await js(`Boolean(${condition})`)) === true, what, 15_000);

            await view.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
            await see(composer, "the session");
            // The app's own files fill the list of what a page loaded.
            await view.evaluate(
                `window.same = document.body; performance.clearResourceTimings(); performance.setResourceTimingBufferSize(5000)`,
            );

            return {
                view,
                js,
                see,
                /** What it loaded of the module so far. */
                loaded: () =>
                    js(
                        `performance.getEntriesByType('resource').map((each) => new URL(each.name).pathname).filter((each) => each.startsWith('/x/notebook/'))`,
                    ) as Promise<string[]>,
                press: async (words: string) => {
                    await see(
                        `[...document.querySelectorAll('button')].some((each) => each.innerText.trim() === ${JSON.stringify(words)} && !each.disabled)`,
                        words,
                    );
                    await view.evaluate(
                        `[...document.querySelectorAll('button')].find((each) => each.innerText.trim() === ${JSON.stringify(words)}).click()`,
                    );
                },
            };
        };

        // The first one asks. The second one is the owner's too, with the same card.
        const asks = await tab(1);
        const [requester] = app.clients;
        const also = await tab(2);
        const guest = await tab(3, app.config.addUser("Visitor", "guest").token);
        const all = [asks, also, guest];
        const fetched: string[] = [];

        http.on("request", ({ url }) => {
            if (url?.startsWith("/x/notebook/") && url.endsWith("/index.js")) {
                fetched.push(url);
            }
        });

        const start = (name: string, args: object) => {
            call = { name, args };

            return asks.view.evaluate(
                `await (await import('/actions.js')).actions.submit('Do it.', [], undefined)`,
            );
        };

        const heard = async (count: number) => {
            await until(() => results.length > count && !app.isBusy(id), "the answer");

            return results.at(-1)!;
        };

        const ask = async (name: string, args: object) => {
            const count = results.length;

            await start(name, args);

            return heard(count);
        };

        const args = (action: string) => ({
            kind: "extension_staged",
            file: "notebook.ts",
            action,
            ...(action === "apply" ? { summary: "Private notes in the rail" } : {}),
        });

        const write = async (each: Record<string, string>) => {
            for (const [path, content] of Object.entries(each)) {
                await ask("write", { path: join(staged, path), content });
            }
        };

        /** Ask for it, and answer the card in one of the tabs. */
        const apply = async (
            at: typeof asks,
            answer: "Turn on" | "Decline",
            beforeTap?: () => void,
        ) => {
            const count = results.length;

            await start("apply_customization", args("apply"));

            for (const each of [asks, also]) {
                await each.see(
                    `${cards}.some((card) => /Turn on notebook\\.ts\\?[\\s\\S]*Private notes in the rail/.test(card.innerText))`,
                    "the card",
                );
            }

            // Longer than a save waits.
            await new Promise((done) => setTimeout(done, 600));

            const before = [ran(), (await asks.loaded()).length, (await also.loaded()).length];

            beforeTap?.();
            await at.press(answer);

            return { said: await heard(count), before };
        };

        const enabled = () => app.loader.enabled("notebook.ts");

        const off = async (what: string) => {
            assert.equal(enabled(), false, what);
            assert.equal(app.config.extensionChoice("notebook.ts") === true, false, what);

            for (const each of all) {
                await each.see(`!${pin} && !${section}`, `${what}: no rail item`);
                assert.equal(await each.js(`window.same === document.body`), true, what);
            }
        };

        // The tab that taps keeps its draft through all of it.
        const draft = async (what: string) =>
            assert.equal(await also.js(`${composer}.value`), DRAFT, what);

        await also.view.evaluate(`${composer}.focus()`);
        await also.view.type(undefined, DRAFT);

        assert.match(await ask("apply_customization", args("begin")), /Made .*for the new drop-in/);
        await write(files);
        await new Promise((done) => setTimeout(done, 700));

        const no = await apply(asks, "Decline");

        assert.match(no.said, /stays off: the owner declined/);
        assert.deepEqual([no.before, ran()], [[0, 0, 0], 0]);
        assert.equal(existsSync(join(folder, "notebook.ts")), false);
        await off("after a no");

        // The shared set was empty. Even a new, unused input invalidates the card in both tabs.
        const helper = join(folder, "_late.js");
        const drift = await apply(also, "Turn on", () =>
            writeFileSync(helper, "export const n = 1;"),
        );

        assert.match(drift.said, /changed while the card waited, so nothing was turned on/);
        assert.deepEqual([drift.before, ran()], [[0, 0, 0], 0]);
        assert.deepEqual(await asks.loaded(), []);
        assert.deepEqual(await also.loaded(), []);
        assert.equal(existsSync(join(folder, "notebook.ts")), false);
        await off("after a helper change");
        rmSync(helper);

        // The tap is in the other tab, and the tab that asked says that it cannot start.
        await write({ "notebook/line.js": "export const other = 1;\n" });

        const bad = await apply(also, "Turn on");

        assert.deepEqual(bad.before, [0, 0, 0]);
        assert.match(bad.said, /notebook\.ts stays off, .*did not import/);
        await also.see(`document.body.innerText.includes('notebook.ts stays off')`, "why, there");
        assert.equal(ran(), 1);
        assert.notEqual((await asks.loaded()).length, 0);
        assert.deepEqual(await also.loaded(), [], "only the tab that asked tried it");
        assert.equal(existsSync(join(folder, "notebook.ts")), false);
        await off("after a version that does not import");

        // Both registrations succeeded before the throw. No other tab may even fetch this version.
        const afterRail = (code: string) =>
            change(page, 'page: "notes" });', `page: "notes" });\n${code}`);
        const fails = afterRail(`
            window.tried = true;
            pocket.notify("warning", "Never show this");
            pocket.onDispose(() => { window.ended = true; });
            throw new TypeError("private detail");`);

        await write({ "notebook/line.js": files["notebook/line.js"]!, "notebook/index.js": fails });

        const before = fetched.length;
        const threw = await apply(also, "Turn on");

        assert.match(threw.said, /stays off, .*default export threw .*TypeError.*pocket\.rail/);
        assert.doesNotMatch(threw.said, /private detail/);
        assert.equal(existsSync(join(folder, "notebook.ts")), false);
        assert.equal(readFileSync(join(staged, "notebook/index.js"), "utf8"), fails);
        assert.equal(fetched.length, before + 1);
        assert.equal(await asks.js("window.tried && window.ended"), true);

        for (const each of [also, guest]) {
            assert.deepEqual(await each.loaded(), []);
            assert.equal(await each.js("Boolean(window.tried)"), false);
        }

        for (const each of all) {
            assert.equal(await each.js(notice("Never show this")), false);
        }

        await off("after a version that throws");
        await draft("after refusal");

        // Lose the prepared record just before the commit. A second setup in that tab fails.
        // This is a live failure, so it must restore the files, unlike a refused trial.
        await write({
            "notebook/index.js": afterRail(`
            if (window.startedOnce) throw new Error("retry failed");
            window.startedOnce = true;`),
        });

        const lose = ({ url }: { url?: string | undefined }) => {
            if (url === "/api/extensions/notebook.ts/browser") {
                http.off("request", lose);
                requester!.send("customization", {
                    kind: "extension_candidate_end",
                    module: "notebook",
                    url: fetched.at(-1),
                });
            }
        };

        http.on("request", lose);

        const lost = await apply(asks, "Turn on");

        assert.match(lost.said, /is off again: its browser part threw/);
        assert.equal(existsSync(join(folder, "notebook.ts")), false);
        await off("after a live version that throws");

        // That one's files are gone with it, so the folder is begun again.
        assert.match(await ask("apply_customization", args("begin")), /Made/);
        await write(files);

        const good = await apply(also, "Turn on");

        assert.match(
            good.said,
            /turned notebook\.ts on: .*in one step: notebook\.ts, notebook\/index\.js, notebook\/line\.js, notebook\/trim\.ts\.\nIts browser part started in the tab that asked/,
        );
        assert.equal(enabled(), true);
        assert.deepEqual(
            FILES.map((path) => readFileSync(join(folder, path), "utf8")),
            FILES.map((path) => files[path]),
        );

        const address = () =>
            app.webs.clients(owner(app)).find((each) => each.module === "notebook")!.url;
        const first = address();

        await also.see(notice("notebook is on."), "the notice in the tab with the tap");
        assert.equal(await asks.js(notice("notebook is on.")), false);
        await draft("once it is on");

        // It works: its 2 parts, and both helpers.
        for (const each of all) {
            await each.see(`${pin} ?? document.querySelector('.rail-tools')`, "the rail");

            if (!(await each.js(`Boolean(${pin})`))) {
                await each.view.evaluate(`document.querySelector('.rail-tools').click()`);
            }

            await each.see(pin, "Notebook");
        }

        await asks.view.evaluate(
            `await (await import('/store.js')).api('x/notebook/entries', { text: ${JSON.stringify(NOTE)} })`,
        );
        await asks.view.evaluate(`${pin}.click()`);
        await asks.see(
            `${section}?.innerText.includes(${JSON.stringify(`– ${NOTE}`)})`,
            "the note",
        );
        await asks.see(field, "the editor");

        // The watches saw the files come, and found what runs.
        await new Promise((done) => setTimeout(done, 1000));
        assert.equal(address(), first);
        assert.equal(ran(), 4);

        // Undo where the owner tapped: off in both tabs, and the files stay, off.
        await also.view.evaluate(
            `[...document.querySelectorAll('.notice')].find((each) => /notebook is on\\.[\\s\\S]*Undo/.test(each.innerText)).click()`,
        );
        await until(() => !enabled(), "Undo");
        await off("after Undo");
        await draft("after Undo");
        assert.equal(readFileSync(join(folder, "notebook.ts"), "utf8"), server);
        assert.match(await ask("apply_customization", args("undo")), /its files are gone/);
        assert.equal(existsSync(join(folder, "notebook")), false);
        assert.equal(ran(), 4);
    },
);
