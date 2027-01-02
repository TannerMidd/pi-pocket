// An ordinary drop-in and the actual Design, Diagrams and confirmation clients in one isolated tab.
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import { publishAll } from "./design-fixtures.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { importProblems } from "../src/server/gallery/share.ts";
import { createHandler } from "../src/server/http.ts";

// The drop-in can choose a frame, not its source, sandbox, bridge or credentials.
const probe = `import { render } from "preact";
export const pocketApi = 2;
export default function (pocket) {
    const { h, Confirm, Markdown } = pocket;
    const service = pocket.use("core:artifacts");
    const element = document.body.appendChild(document.createElement("div"));
    element.id = "probe";
    const data = globalThis.probe = {
        service, conversation: pocket.conversationId, navigate: pocket.openConversation, me: pocket.me,
        frame(conversationId, version) {
            render(h(service.Frame, {
                conversationId, version, id: "landing", mode: "interactive",
                sandbox: "allow-same-origin", src: "about:blank", onMessage: () => data.raw = true,
                onReady: controls => data.controls = controls,
                onTweaks: knobs => data.names = knobs.map(k => k.name),
            }), element);
        },
        show(text) { render(h(Markdown, { text }), element); },
        ask() {
            render(h(Confirm, { title: "Drop item?", text: "It goes away.", yes: "Drop",
                onYes: () => data.accepted = true, onNo: () => data.clear() }), element);
        },
        clear() { render(null, element); },
        async packages() {
            return [typeof (await import("pele")).render, typeof (await import("katex")).renderToString,
                typeof (await import("dompurify")).default.sanitize];
        }
    };
    pocket.onDispose(service.subscribe(() => data.changed = true));
    return () => { data.clear(); element.remove(); delete globalThis.probe; };
}`;

test("the gallery accepts the same named local renderers as the browser, not private paths", () => {
    const check = (text: string) =>
        importProblems("probe", [{ name: "probe.js", text }], new Set());

    assert.deepEqual(check(probe), []);
    assert.equal(check('import("/vendor/pele.mjs")').length, 1);
});

test(
    "a drop-in and Design use the scoped artifact frame; confirmations and lazy diagrams use the public client",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async (t) => {
        const dir = join(root, "data", "extensions");

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, "probe.ts"),
            `export default (_, web) => { web.client("probe.js", { access: "view" }); };`,
        );
        writeFileSync(join(dir, "probe.js"), probe);
        const app = await openApp(scriptedModel());
        const handle = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });
        const requests: string[] = [];
        const server = createServer((request, response) => {
            const path = request.url?.split("?")[0] ?? "";

            requests.push(`${request.method} ${path}`);

            // Fixtures for the real sheets. No model, microphone, connector or published question.
            if (path === "/api/x/pocket-relay/connectors") {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(
                    JSON.stringify({
                        connectors: [
                            {
                                id: "chat",
                                name: "Test chat",
                                kind: "fixture",
                                status: { state: "stopped" },
                            },
                        ],
                        sessions: [],
                        kinds: [],
                    }),
                );

                return;
            }

            if (/^\/api\/x\/ask-someone\/questions\/\d+$/.test(path)) {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(
                    JSON.stringify({
                        questions: [
                            { id: "draft", status: "draft", title: "Coffee", text: "When?" },
                        ],
                    }),
                );

                return;
            }

            if (/^\/api\/x\/(hush|pippen-voice)\/(status|setup)$/.test(path)) {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ state: "ready", detail: "Test only" }));

                return;
            }

            return handle(request, response);
        });
        const tabs = new Browsers({
            dataDir: join(root, "tabs"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await tabs.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
            cleanUp();
        });

        for (const file of [
            "probe.ts",
            "design.ts",
            "hush.ts",
            "pippen-voice.ts",
            "ask-someone.ts",
        ]) {
            await app.setExtensionEnabled(owner(app), file, true);
        }

        const id = await newSession(app);
        const other = await newSession(app);
        const viewer = app.config.addUser("Vee", "viewer");

        await publishAll(app, id);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        let page = await tabs.open(1);
        const run = (script: string) => page.evaluate(script);
        const read = async (code: string) =>
            JSON.parse(await run(`return JSON.stringify(${code})`)) as unknown;
        const see = (expression: string) =>
            until(async () => Boolean(await read(`!!(${expression})`)), expression, 20_000);

        const visit = async (token: string) => {
            await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
            await page.navigate(`${base}/s/${id}`);
            await see(`globalThis.probe?.service.get(${id})?.length === 5`);
        };

        const checkFrame = async (selector: string, version: number) => {
            // Only the interactive frame gets a one-use bridge handle. The public URL stays clean.
            const path = `/a/${id}/landing/${version}`;
            const bound = new RegExp(`^${path}\\?_pb=[0-9a-f]{32}$`);

            await see(`${bound}.test(document.querySelector('${selector}')?.getAttribute('src'))`);
            assert.deepEqual(
                await read(`(() => {
                    const frame = document.querySelector('${selector}');
                    return [probe.service.url(${id}, 'landing', ${version}),
                        frame.sandbox.contains('allow-same-origin'), frame.contentDocument];
                })()`),
                [path, false, null],
            );
        };

        const showFrame = async () => {
            await run(`probe.frame(${id}, 1)`);
            await see("probe.controls && probe.names?.includes('--radius')");
            await checkFrame("#probe iframe", 1);
        };

        await page.setViewport({ width: 1540, height: 920, scale: 1, mobile: false });
        await visit(app.config.ownerToken);
        assert.equal(
            requests.some((path) =>
                /\/vendor\/(pele\.mjs|katex\.(mjs|css))$|\/design\/[^/]+\/app\.js$/.test(path),
            ),
            false,
        );
        await run(`probe.frame(${other}, 1)`);
        assert.equal(await read(`document.querySelector('#probe iframe')`), null);
        assert.deepEqual(
            await read(
                `[probe.service.get(${other}), probe.service.url(${id}, 'landing', 8), probe.service.share(${id}, 'landing', 8)]`,
            ),
            [null, null, false],
        );
        await showFrame();
        assert.deepEqual(
            await read(`[Object.keys(probe.controls).sort(), !!probe.raw,
                probe.controls.inspect(true), probe.controls.tweak({'--radius': 12}),
                probe.controls.goto(-1), probe.controls.inspect('yes')]`),
            [
                ["editText", "goto", "highlight", "inspect", "tweak"],
                false,
                true,
                true,
                false,
                false,
            ],
        );

        await run("probe.ask()");
        await see(`document.activeElement?.textContent.trim() === 'Keep it'`);
        await page.press("Escape");
        await see(`!document.querySelector('#probe [role=alertdialog]')`);
        assert.deepEqual(await read(`[!!probe.accepted, probe.controls.goto(0)]`), [false, false]);
        const diagram = "```mermaid\nflowchart LR\nA --> B\n```\n\n```math\nx^2\n```";

        await run(`probe.show(${JSON.stringify(diagram)})`);
        await see(
            `document.querySelector('#probe .pocket-diagrams-output svg') && document.querySelector('#probe .katex')`,
        );
        assert.deepEqual(await read("await probe.packages()"), [
            "function",
            "function",
            "function",
        ]);
        assert.equal(requests.includes("GET /vendor/katex.css"), true);
        await run("probe.clear()");

        for (const [name, sheet, root] of [
            ["hush", "setup", ".hush-setup"],
            ["pippen-voice", "setup", ".pippen-voice-setup"],
            ["ask-someone", "questions", ".ask-sheet"],
            ["pocket-relay", "relay-edit", ".relay-sheet"],
        ] as const) {
            await run(
                `(await import('/extension-ui.js')).openModuleSheet('${name}', '${sheet}', { id: 'chat' })`,
            );
            const button = `${root} button[aria-expanded]`;

            await see(`document.querySelector('${button}')`);
            await run(`document.querySelector('${button}').click()`);
            await see(`document.querySelector('${root} [role=alertdialog] button:focus')`);
            await page.press("Escape");
            await see(`!document.querySelector('${root} [role=alertdialog]')`);
            assert.equal(
                requests.some((request) => request.startsWith(`DELETE /api/x/${name}/`)),
                false,
            );
        }

        await run(`dispatchEvent(new CustomEvent('pocket:design-open', {detail:{artifact:'landing', version:2}}));
            (await import('/extension-ui.js')).openExtPanel('design','design')`);
        await checkFrame(".dsn-frame.loaded", 2);
        await run(`document.querySelector('.dsn-tabs [aria-label="Compare versions"]').click()`);
        await see(`document.querySelectorAll('.dsn-compare-room iframe').length === 2`);
        await run(
            `dispatchEvent(new CustomEvent('pocket:design-open', {detail:{artifact:'pitch'}}))`,
        );
        await see(`document.querySelectorAll('.dsn-slide').length === 4`);
        await run(`document.querySelector('.dsn-slide[aria-label="Slide 2"]').click()`);
        await see(`document.querySelector('.dsn-slide.on[aria-label="Slide 2"]')`);
        assert.equal(await read(`probe.service.share(${id}, 'landing', 2)`), true);
        await see(`document.querySelector('.sheet a[download]')`);
        assert.equal(requests.includes(`POST /api/c/${id}/shares`), false);

        // A different browser context: the owner stays signed in in the first tab.
        page = await tabs.open(2);
        await visit(viewer.token);
        assert.equal(await read("probe.me().role"), "viewer");
        await showFrame();
        assert.deepEqual(
            await read(`[probe.controls.inspect(true), probe.controls.editText(true), probe.controls.tweak({x:1}),
            probe.service.share(${id}, 'landing', 1), probe.controls.goto(0)]`),
            [false, false, false, false, true],
        );
        await run(`probe.changed = false; probe.navigate(${other})`);
        await see(`probe.changed && probe.conversation() === ${other}`);
        assert.deepEqual(
            await read(
                `[probe.service.get(${id}), probe.controls.goto(0), !!document.querySelector('#probe iframe')]`,
            ),
            [null, false, false],
        );
    },
);
