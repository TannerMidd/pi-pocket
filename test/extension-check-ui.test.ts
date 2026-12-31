/** The model's calls are scripted. The edit, the checkpoint, the watch, the tab and each check are real. */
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
import { createHash } from "node:crypto";
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    readFileSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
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
const client = join(folder, "notebook", "index.js");
const status = join(folder, ".status.json");
const NOTE = "Maple footbridge, north bank.";
const DRAFT = "Check the trail after the rain.";
const field = `document.querySelector('textarea[aria-label="New note"]')`;
const section = `document.querySelector('section[aria-label="Private notes"]')`;
const toggle = `[...(${section}?.querySelectorAll('button') ?? [])].find((each) => / saved notes$/.test(each.innerText.trim()))`;
/** The page is there whole, with its editor and the note from the server: between 2 versions it is not there at all. */
const whole = `(${field} && ${section}?.innerText.includes(${JSON.stringify(NOTE)}))`;

/** What that edit gives. */
const EDITED = "fe9fb0e5b4f4b540d2b9740ba0956f5f1eade03d1514eb641fc139c9018d033b";
/** The edit that an author made of this very Notebook, as it was asked for and recorded. */
const EDITS = [
    {
        oldText: "        const [busy, setBusy] = useState(false);\n",
        newText:
            "        const [busy, setBusy] = useState(false);\n        const [showing, setShowing] = useState(true);\n",
    },
    {
        oldText:
            '            <h3>Saved notes</h3>\n            ${!notes ? !error && "Loading…" : notes.length === 0 ? "No notes yet." :\n                html`<ol>${notes.map((note, i) => html`<li key=${i}>${note}</li>`)}</ol>`}\n',
        newText:
            '            <div style="margin-top:8px">\n                <button type="button" class="button" style="min-height:44px"\n                    onClick=${() => setShowing(!showing)}>\n                    ${showing ? "Hide saved notes" : "Show saved notes"}\n                </button>\n            </div>\n            <div hidden=${!showing}>\n                <h3>Saved notes</h3>\n                ${!notes ? !error && "Loading…" : notes.length === 0 ? "No notes yet." :\n                    html`<ol>${notes.map((note, i) => html`<li key=${i}>${note}</li>`)}</ol>`}\n            </div>\n',
    },
];

after(cleanUp);

test(
    "a check says what the asking tab runs after a live edit, its undo, and a restart, and moves nothing",
    { skip: noDirectoryWatch || !findBrowser() },
    async (t) => {
        mkdirSync(join(folder, "notebook"), { recursive: true });
        copyFileSync("test/fixtures/notebook/server.ts.txt", join(folder, "notebook.ts"));
        copyFileSync("test/fixtures/notebook/client.js.txt", client);
        // Private, so that the checkpoint can put it back with the same mode under each umask.
        chmodSync(client, 0o600);
        const original = readFileSync(client);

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
        let server: Server;
        const requests: { method: string; url: string }[] = [];
        const browsers = new Browsers({
            dataDir: join(root, "check-ui"),
            load: async () => undefined,
            save: () => {},
        });

        const { promise: slow, resolve: release } = Promise.withResolvers<void>();

        const listen = async (port: number) => {
            const on = { host: loopback, port };
            const handler = createHandler({ app, listen: on, restart: () => {} });

            server = createServer((request, response) => {
                requests.push({ method: request.method!, url: request.url! });

                // What a tab from before this check runs: it knows the 3 changes, and no question.
                if (request.url === "/live-apply-before.js") {
                    response.setHeader("content-type", "text/javascript");
                    response.end(
                        readFileSync("web/live-apply.js", "utf8").replace(
                            /if \(hint\?\.kind === "extension_check"\) \{[^}]*\}/,
                            "",
                        ),
                    );

                    return;
                }

                // Browser modules of the tab's own list below, not of the server's: `slow` waits for `release`.
                if (/^\/x\/(slow|m\d+)\//.test(request.url!)) {
                    response.setHeader("content-type", "text/javascript");
                    void (request.url!.startsWith("/x/slow/") ? slow : Promise.resolve()).then(() =>
                        response.end("export default () => {};"),
                    );

                    return;
                }

                handler(request, response);
            });
            await new Promise<void>((done) => server.listen(on, done));
            app.loader.watch();
            // The watches start a moment later (FSEvents), as in the loader's own tests.
            await new Promise((done) => setTimeout(done, 500));

            return (server.address() as AddressInfo).port;
        };

        const stop = async () => {
            server.closeAllConnections();
            await new Promise((done) => server.close(done));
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
        const page = await browsers.open(1, {
            viewport: { width: 1280, height: 860, mobile: false, scale: 1 },
        });
        const js = async (expression: string) =>
            JSON.parse(await page.evaluate(`JSON.stringify(${expression})`));
        const see = (condition: string, what: string) =>
            until(async () => (await js(`Boolean(${condition})`)) === true, what, 15_000);

        /** The owner's own message from this very tab, with the page still open, and what the 1 call answered. */
        const ask = async (name: string, args: object) => {
            const count = results.length;

            call = { name, args };
            await page.evaluate(
                `await (await import('/actions.js')).actions.submit('Do it.', [], undefined)`,
            );
            await until(() => results.length > count && !app.isBusy(id), `${name} to answer`);

            return results.at(-1)!;
        };

        const address = () =>
            app.webs.clients(owner(app)).find((each) => each.module === "notebook")!.url;

        /** What a check must leave as it is. */
        const seen = async () => ({
            status: readFileSync(status, "utf8"),
            address: address(),
            source: createHash("sha256").update(readFileSync(client)).digest("hex"),
            loads: requests.filter(({ url }) => url.startsWith("/x/notebook/")).length,
            page: await js(`{
                notices: [...document.querySelectorAll('.notice')].map((each) => each.innerText),
                choices: Object.entries(localStorage).filter(([key]) => !/seen/i.test(key)),
                draft: ${field}?.value, start: ${field}?.selectionStart, end: ${field}?.selectionEnd,
                focus: document.activeElement === ${field}, same: window.field === ${field},
                text: ${section}?.innerText }`),
        });

        const check = async (expected: string) => {
            if (expected === "ready") {
                // The tab's ordinary report of a load comes in its own time: not in the middle of a check.
                await until(
                    () =>
                        JSON.parse(readFileSync(status, "utf8")).extensions["notebook.ts"]?.browser,
                    "the report of the load",
                );
            }

            await page.evaluate(`window.field = ${field}`);
            const before = await seen();
            const answers = requests.filter(({ url }) =>
                url.endsWith("notebook.ts/browser"),
            ).length;
            const said = await ask("apply_customization", {
                kind: "extension_check",
                file: "notebook.ts",
            });

            assert.match(said, new RegExp(`^Requesting tab, extension check: ${expected}: `));
            assert.deepEqual(await seen(), before, `${expected}: only a look`);
            t.diagnostic(`${expected}: ${address().split("/")[3]}`);

            return (
                requests.filter(({ url }) => url.endsWith("notebook.ts/browser")).length - answers
            );
        };

        const checkpoint = async (command: string, ...args: string[]) => {
            const words = ["docs/extensions/checkpoint.mjs", command, ...args]
                .concat(["--root", data, "--kind", "extension", "--name", "notebook"])
                .map((each) => `'${each}'`);
            const said = await ask("bash", {
                command: `cd '${process.cwd()}' && '${process.execPath}' ${words.join(" ")}`,
            });

            return JSON.parse(/\{[\s\S]*\}/.exec(said)![0]) as Record<string, unknown>;
        };

        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await see(`document.querySelector('.composer textarea')`, "the session");
        await page.evaluate(
            `await (await import('/store.js')).api('x/notebook/entries', { text: ${JSON.stringify(NOTE)} })`,
        );

        const open = async () => {
            const pin = `document.querySelector('button[aria-label="Notebook"]')`;

            await see(`${pin} ?? document.querySelector('.rail-tools')`, "the rail");

            if (!(await js(`Boolean(${pin})`))) {
                await page.evaluate(`document.querySelector('.rail-tools').click()`);
            }

            await see(pin, "Notebook");
            await page.evaluate(`document.querySelector('button[aria-label="Notebook"]').click()`);
            await see(whole, "the saved note");
        };

        await open();
        await page.evaluate(`${field}.focus()`);
        await page.type(undefined, DRAFT);
        await page.evaluate(`${field}.setSelectionRange(10, 15)`);

        const kept = async (what: string) =>
            assert.deepEqual(
                await js(
                    `[${field}.value, ${field}.selectionStart, ${field}.selectionEnd, document.activeElement === ${field}]`,
                ),
                [DRAFT, 10, 15, true],
                what,
            );

        await kept("typed");
        assert.equal(await check("ready"), 1, "1 answer");

        // The live edit, with the draft open and its selection held.
        const first = address();

        assert.equal((await checkpoint("begin")).slot, 1);
        await ask("edit", { path: client, edits: EDITS });
        await see(`${whole} && ${toggle}`, "the edit in this tab, by the watch");
        assert.notEqual(address(), first);
        const want = createHash("sha256").update(readFileSync(client)).digest("hex");

        assert.equal(want, EDITED, "the recorded edit");
        assert.equal(
            (await checkpoint("seal", "--slot", "1", "--expect", `notebook/index.js=${want}`)).ok,
            true,
        );
        await check("ready");
        await kept("after the edit");
        await page.evaluate(`${toggle}.click()`);
        await see(
            `${field} && ${toggle} && !${section}.innerText.includes(${JSON.stringify(NOTE)})`,
            "the note hidden",
        );
        await page.evaluate(`${toggle}.click()`);
        await see(`${whole} && ${toggle}`, "the note again");
        await page.evaluate(`${field}.focus(); ${field}.setSelectionRange(10, 15)`);

        // A choice with an Undo that is still open: a check ends neither.
        await ask("apply_customization", {
            kind: "layout",
            slot: "topbar",
            id: "core:find",
            action: "hide",
            summary: "Hide Find",
        });
        await see(`document.querySelector('.notice .notice-action')`, "its Undo");
        await page.evaluate(`window.undo = document.querySelector('.notice .notice-action')`);
        await check("ready");

        // An older tab gets the question too, and does nothing with it.
        app.customizations.reportMs = 400;
        await page.evaluate(`await import('/live-apply-before.js')`);
        assert.equal(await check("unknown"), 0, "no answer");
        assert.equal(
            await js(`window.undo === document.querySelector('.notice .notice-action')`),
            true,
        );
        await page.evaluate(`window.undo.click()`);
        await see(
            `!localStorage.getItem('pocket.appearance').includes('core:find')`,
            "that Undo to bring Find back",
        );
        app.customizations.reportMs = 5000;

        // The undo of the edit, live too. The page loads its own `live-apply.js` again first.
        await page.reload();
        await see(`document.querySelector('.composer textarea')`, "the session");
        await open();
        await page.evaluate(`${field}.focus()`);
        await page.type(undefined, DRAFT);
        await page.evaluate(`${field}.setSelectionRange(10, 15)`);
        const edited = address();

        assert.deepEqual((await checkpoint("restore", "--slot", "1", "--check")).order, [
            "notebook/index.js",
        ]);
        const { state, reason, conflicts } = await checkpoint("restore", "--slot", "1");

        assert.equal(
            state,
            "restored",
            JSON.stringify({
                state: state ?? null,
                reason: typeof reason === "string" ? reason.slice(0, 160) : null,
                conflicts: Array.isArray(conflicts) ? conflicts.slice(0, 3) : [],
            }).slice(0, 512),
        );
        await see(`${whole} && !(${toggle})`, "the button gone, by the watch");
        assert.notEqual(address(), edited);
        assert.deepEqual(readFileSync(client), original);
        await check("ready");
        await kept("after the undo");
        assert.ok(await js(`${section}.innerText.includes(${JSON.stringify(NOTE)})`));

        // Hidden, and then with files that no watch was told of.
        await page.evaluate(
            `Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })`,
        );
        await check("not_ready");
        await page.evaluate(`delete document.visibilityState`);

        // A restart with the same files: the page and what is typed stay, and a check does not call them sure.
        const run = app.boot;

        await page.evaluate(`window.typed = ${field}`);
        await stop();
        app = await openApp(model, data);
        await listen(port);
        assert.notEqual(app.boot, run);
        await see(
            `(await import('/store.js')).store.state.server.boot === '${app.boot}'`,
            "the tab to connect again",
        );
        assert.equal(await js(`window.typed === ${field}`), true, "the very same editor");
        await kept("after the restart");
        assert.equal(await check("unknown"), 1, "the tab said so itself");
        assert.equal(await js(`window.typed === ${field}`), true, "no reload to get an answer");

        // The next real edit is imported in this run, so it can be sure again.
        writeFileSync(client, `${String(original)}// Later.\n`);
        utimesSync(client, 2_000_000_000, 2_000_000_000);
        await see(`${whole} && window.typed !== ${field}`, "the later edit");
        await check("ready");
        await kept("after the later edit");
        assert.ok(!(await page.evaluate(`JSON.stringify(sessionStorage)`)).includes(app.boot));
        assert.ok(!readFileSync(status, "utf8").includes(app.boot));
        assert.equal(
            requests.some(({ url }) => url.includes(run) || url.includes(app.boot)),
            false,
            "the run is in no address",
        );

        // What the tab says to questions that do not fit it, by its own code.
        const answers = await js(`await (async () => {
            const { applyCustomization } = await import('/live-apply.js');
            const { store } = await import('/store.js');
            const { me, server, conversationId } = store.state;
            const { url } = server.ui.find((each) => each.module === 'notebook');
            const hint = { kind: 'extension_check', personId: me.id, conversationId, file: 'notebook.ts',
                module: 'notebook', url, boot: server.boot, nonce: crypto.randomUUID() };
            const send = window.fetch;
            const said = [];

            window.fetch = (at, options) => {
                if (String(at).endsWith('/browser')) said.push(JSON.parse(options.body).outcome);

                return send(at, options);
            };

            for (const change of [{}, { url: url + '-old' }, { boot: 'another' }, { boot: undefined },
                { conversationId: -1 }, { personId: 'another' }, { module: 'none' }]) {
                await applyCustomization({ ...hint, ...change });
            }

            window.fetch = send;

            return said;
        })()`);

        assert.deepEqual(answers, [
            "ready",
            "wrong_url",
            "unknown",
            "unknown",
            "not_applied",
            "not_ready",
        ]);

        // The server starts again while a first import is on its way: it is never sure, for either run.
        const list = (names: string, boot = "store.state.server.boot") =>
            page.evaluate(`{
                const { store } = await import('/store.js');
                const ui = ${names}.map((module) => ({ module, title: module, url: '/x/' + module + '/1-a/index.js' }));
                store.set({ server: { ...store.state.server, boot: ${boot},
                    ui: [...store.state.server.ui.filter((each) => !/^(slow|m\\d+)$/.test(each.module)), ...ui] } });
            }`);
        const sure = (module: string, boot: string) =>
            js(
                `(await import('/extension-ui.js')).importedIn('/x/${module}/1-a/index.js', ${JSON.stringify(boot)})`,
            );
        const loaded = (module: string) =>
            see(
                `(await import('/extension-ui.js')).browserModuleState('${module}')?.status === 'ready'`,
                module,
            );

        await list(`['slow', 'm0']`);
        await loaded("m0");
        assert.equal(await sure("m0", app.boot), true);
        await until(() => requests.some(({ url }) => url.startsWith("/x/slow/")), "the import");
        await list(`['slow', 'm0']`, `'later'`);
        release();
        await loaded("slow");
        assert.equal(await sure("slow", "later"), false);
        assert.equal(await sure("slow", app.boot), false);
        assert.equal(await sure("m0", "later"), false, "imported in the run before");
        await list(`['slow', 'm0']`, `'${app.boot}'`);
        assert.equal(await sure("slow", app.boot), false, "never made sure later");

        // More versions than a tab remembers: from then on it is sure of none.
        await list(`Array.from({ length: 256 }, (_, at) => 'm' + at)`);
        await loaded("m255");
        assert.equal(await sure("m0", app.boot), false);

        // A tab without extensions says so.
        await page.navigate(`${base}/s/${id}?noext=1`);
        await see(`document.querySelector('.composer textarea')`, "the session");
        assert.match(
            await ask("apply_customization", { kind: "extension_check", file: "notebook.ts" }),
            /extension check: not_applied: /,
        );
    },
);
