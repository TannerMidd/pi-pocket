/** The model's calls are scripted. The tool, the watch, both tabs, and each apply are real. */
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
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const FILES = ["notebook.ts", "notebook/index.js"];
const NOTE = "Maple footbridge, north bank.";
const DRAFT = "Check the trail after the rain.";
const field = `document.querySelector('textarea[aria-label="New note"]')`;
const section = `document.querySelector('section[aria-label="Private notes"]')`;

after(cleanUp);

const change = (text: string, ...pairs: [string, string][]) =>
    pairs.reduce((now, [from, to]) => {
        assert.equal(now.split(from).length > 1, true, from);

        return now.replaceAll(from, to);
    }, text);

test(
    "a notebook's 2 parts and a new helper go live as one in the open tab, with its draft, and come back",
    { skip: noDirectoryWatch || !findBrowser() },
    async (t) => {
        mkdirSync(join(folder, "notebook"), { recursive: true });
        copyFileSync("test/fixtures/notebook/server.ts.txt", join(folder, "notebook.ts"));
        copyFileSync("test/fixtures/notebook/client.js.txt", join(folder, "notebook", "index.js"));

        const live = () => FILES.map((path) => readFileSync(join(folder, path), "utf8"));
        const first = live();
        // The routes answer in another form, which neither browser part can read of the other version.
        const server = `import { numbered } from "./notebook/numbered.ts";\n${change(
            first[0]!,
            [
                "return (await request.snapshot(Notes, request.context)) ?? { notes: [] };",
                "return numbered((await request.snapshot(Notes, request.context))?.notes);",
            ],
            ["return { notes: [...doc.notes] };", "return numbered(doc.notes);"],
        )}`;
        const helper = `export const numbered = (notes: readonly string[] = []) => ({\n    items: notes.map((text, at) => ({ at: at + 1, text })),\n});\n`;
        const page2 = change(first[1]!, [
            "setNotes(result.notes)",
            "setNotes(result.items.map(({ at, text }) => `No. ${at}: ${text}`))",
        ]);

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

        let app = await openApp(model, data, undefined, undefined, { newProfile: true });
        let http: Server;
        const imports: string[] = [];
        const browsers = new Browsers({
            dataDir: join(root, "staged-ui"),
            load: async () => undefined,
            save: () => {},
        });

        const listen = async (port: number) => {
            const on = { host: loopback, port };
            const handler = createHandler({ app, listen: on, restart: () => {} });

            http = createServer((request, response) => {
                if (request.url!.startsWith("/x/notebook/")) {
                    imports.push(request.url!);
                }

                handler(request, response);
            });
            await new Promise<void>((done) => http.listen(on, done));
            app.loader.watch();
            await new Promise((done) => setTimeout(done, 500));

            return (http.address() as AddressInfo).port;
        };

        const stop = async () => {
            http.closeAllConnections();
            await new Promise((done) => http.close(done));
            await app.close();
        };

        t.after(async () => {
            await browsers.closeAll({ final: true });
            await stop();
        });
        await app.setOnboarding(owner(app), "done");
        await app.setExtensionEnabled(owner(app), "notebook.ts", true);

        const id = await newSession(app);
        const port = await listen(0);
        const base = `http://${loopback}:${port}`;

        const tab = async (at: number) => {
            const page = await browsers.open(at, {
                viewport: { width: 1280, height: 860, mobile: false, scale: 1 },
            });
            const js = async (expression: string) =>
                JSON.parse(await page.evaluate(`JSON.stringify(${expression})`));
            const see = (condition: string, what: string) =>
                until(async () => (await js(`Boolean(${condition})`)) === true, what, 15_000);

            await page.navigate(
                `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
            );
            await see(`document.querySelector('.composer textarea')`, "the session");

            return { page, js, see };
        };

        type Tab = Awaited<ReturnType<typeof tab>>;

        /** Open the notebook, and write down each form that it takes from now on. */
        const open = async ({ page, js, see }: Tab, note: string) => {
            const pin = `document.querySelector('button[aria-label="Notebook"]')`;

            await see(`${pin} ?? document.querySelector('.rail-tools')`, "the rail");

            if (!(await js(`Boolean(${pin})`))) {
                await page.evaluate(`document.querySelector('.rail-tools').click()`);
            }

            await see(pin, "Notebook");
            await page.evaluate(`document.querySelector('button[aria-label="Notebook"]').click()`);
            await see(`${section}?.innerText.includes(${JSON.stringify(note)})`, "the saved note");
            await page.evaluate(`{
                window.forms = [];
                const look = () => {
                    const at = ${section};
                    const row = at?.querySelector('li')?.innerText;
                    const form = !at ? 'none' : at.querySelector('[role=alert]') ? 'error'
                        : row === undefined ? 'loading' : row;

                    if (window.forms.at(-1) !== form) window.forms.push(form);
                };

                look();
                new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
            }`);
        };

        const one = await tab(1);
        const { page, js, see } = one;

        const ask = async (name: string, args: object) => {
            const count = results.length;

            call = { name, args };
            await page.evaluate(
                `await (await import('/actions.js')).actions.submit('Do it.', [], undefined)`,
            );
            await until(() => results.length > count && !app.isBusy(id), `${name} to answer`);

            return results.at(-1)!;
        };

        const stage = (action: string) =>
            ask("apply_customization", { kind: "extension_staged", file: "notebook.ts", action });
        const write = (path: string, content: string) =>
            ask("write", { path: join(staged, path), content });
        const address = () =>
            app.webs.clients(owner(app)).find((each) => each.module === "notebook")!.url;
        const forms = (of = one) => of.js(`window.forms`) as Promise<string[]>;
        const NUMBERED = `No. 1: ${NOTE}`;

        const kept = async (what: string) =>
            assert.deepEqual(
                await js(
                    `[${field}.value, ${field}.selectionStart, ${field}.selectionEnd, document.activeElement === ${field}]`,
                ),
                [DRAFT, 10, 15, true],
                what,
            );

        /** Nothing of the version before changed: its files, its address, and what the open tab shows. */
        const untouched = async (from: string, what: string, now = first) => {
            assert.equal(address(), from, what);
            assert.deepEqual(live(), now, what);
            assert.equal(await js(`window.typed === ${field}`), true, `${what}: the same editor`);
            await kept(what);
        };

        await page.evaluate(
            `await (await import('/store.js')).api('x/notebook/entries', { text: ${JSON.stringify(NOTE)} })`,
        );
        await open(one, NOTE);
        await page.evaluate(`${field}.focus()`);
        await page.type(undefined, DRAFT);
        await page.evaluate(`${field}.setSelectionRange(10, 15); window.typed = ${field}`);

        // The browser part first, then the server's part, then the helper that it needs: each longer than a save waits.
        const before = address();

        assert.match(await stage("begin"), /nothing of it runs[\s\S]*not taken back/);
        await write("notebook/index.js", page2);
        await write("notebook.ts", server);
        await new Promise((done) => setTimeout(done, 700));
        await untouched(before, "half of it is written");

        const two = await tab(2);

        await open(two, NOTE);
        assert.deepEqual(await forms(two), [NOTE], "a tab that opens now has the version before");
        assert.match(await stage("apply"), /Not applied: .*numbered\.ts, which is not one/);
        await untouched(before, "a missing helper");
        await write("notebook/numbered.ts", helper);

        // The server's part is good, and the browser's is not.
        for (const [why, text] of [
            ["did not import", "export default ("],
            ["no default export", "export const nothing = 1;\n"],
            ["pocketApi", page2.replace("pocketApi = 2", "pocketApi = 99")],
        ] as const) {
            await write("notebook/index.js", text);
            assert.match(
                await stage("apply"),
                new RegExp(`Not applied: .*${why}[\\s\\S]*The version before still runs`),
            );
            await untouched(before, why);
        }

        assert.deepEqual(await forms(), [NOTE]);
        assert.deepEqual(await forms(two), [NOTE]);

        // Whole now. The open tab goes from one version to the other with nothing in between that mixes them.
        await write("notebook/index.js", page2);
        imports.length = 0;
        assert.match(
            await stage("apply"),
            /is live, in one step: notebook\.ts, notebook\/index\.js, notebook\/numbered\.ts\.\nIts browser part started in the tab that asked/,
        );
        await see(`${section}?.innerText.includes(${JSON.stringify(NUMBERED)})`, "the new form");
        await two.see(`${section}?.innerText.includes(${JSON.stringify(NUMBERED)})`, "tab 2");
        await kept("after the apply");

        for (const seen of [await forms(), await forms(two)]) {
            assert.deepEqual(
                seen.filter((each) => each !== "loading" && each !== "none"),
                [NOTE, NUMBERED],
                seen.join(" | "),
            );
        }

        assert.deepEqual(new Set(imports), new Set([address()]), "1 address, tried and then live");
        assert.deepEqual(live(), [server, page2]);

        const second = address();

        // The watches look once at the files that were put in place, and find what runs.
        await new Promise((done) => setTimeout(done, 1000));
        assert.equal(address(), second);
        assert.match(
            await ask("apply_customization", { kind: "extension_check", file: "notebook.ts" }),
            /extension check: ready/,
        );
        // A page of the version before may not call a route of this one. A client that says nothing still may.
        assert.equal(
            await js(
                `await (await import('/store.js')).api('x/notebook/entries', undefined, { moduleLoad: '1' }).catch((error) => error.status)`,
            ),
            409,
        );
        assert.equal(
            await js(`(await (await import('/store.js')).api('x/notebook/entries')).items[0].text`),
            NOTE,
        );

        // A setup that throws is found out before anything changes: the same editor stays.
        await page.evaluate(`window.typed = ${field}`);
        await stage("begin");
        await write(
            "notebook/index.js",
            page2.replace("const { html,", 'throw new Error("no"); const { html,'),
        );
        assert.match(await stage("apply"), /Not applied: .*threw as it was tried/);
        await untouched(second, "a setup that throws", [server, page2]);

        // Undo of the change that worked, after 1 more. A save that came since is never lost.
        await write("notebook/index.js", `${page2}// 3\n`);
        assert.match(await stage("apply"), /started in the tab/);
        await stage("begin");
        await write("notebook/index.js", `${page2}// 4\n`);
        writeFileSync(join(folder, "notebook", "index.js"), `${page2}// by hand\n`);
        assert.match(await stage("apply"), /changed since: notebook\/index\.js/);
        assert.match(await stage("undo"), /changed since: notebook\/index\.js/);
        assert.equal(live()[1], `${page2}// by hand\n`);
        writeFileSync(join(folder, "notebook", "index.js"), `${page2}// 3\n`);
        await new Promise((done) => setTimeout(done, 1500));
        assert.match(await stage("undo"), /The version from before[\s\S]*started in the tab/);
        assert.deepEqual(live(), [server, page2]);

        // A restart loads what is live, and nothing of what waits in the staged folder.
        await see(`${section}?.innerText.includes(${JSON.stringify(NUMBERED)})`, "the page");
        assert.ok(existsSync(join(staged, "notebook.ts")));
        await stop();
        app = await openApp(model, data);
        await listen(port);
        await see(
            `(await import('/store.js')).store.state.server.boot === '${app.boot}'`,
            "the tab to connect again",
        );
        assert.deepEqual(live(), [server, page2]);

        const three = await tab(3);

        await open(three, NUMBERED);
        assert.deepEqual(await forms(three), [NUMBERED]);
    },
);
