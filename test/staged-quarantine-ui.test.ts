/**
 * 2 people, 2 readers, and a provider that changes through the real staged apply. The model's calls are scripted. The
 * owner's tab that asks sets each version up before anyone else gets its code.
 */
import { cleanUp, lastText, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { noDirectoryWatch } from "./directory-watch.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

const folder = join(root, "data", "extensions");
const staged = join(folder, ".staged", "shelf", "files");
const example = (name: string) =>
    readFileSync(new URL(`../docs/examples/versions/${name}.js`, import.meta.url), "utf8");
/** What a module could throw or name, and nobody may read. */
const SECRET = "Quokka-7731";

/**
 * A version of the provider that adds one of nearly everything, and counts what happens to it. `late` runs after all of
 * it. `label` shows wherever it draws.
 */
const provider = (name: "shelf" | "numbered", label: string, late = "") =>
    `globalThis.seen ??= { imports: [], setups: [], gone: [], heard: [], pockets: {} };
globalThis.seen.imports.push("${label}");
${example(name)
    .replace(
        /export default function setup\(pocket\) \{/,
        `export default async function setup(pocket) {
    seen.setups.push("${label}");
    seen.pockets["${label}"] = pocket;
    pocket.onDispose(() => seen.gone.push("${label}"));
    pocket.status({ id: "mark", text: "Status ${label}" });
    pocket.topbar({ id: "bar", title: "Bar ${label}", run() {} });
    pocket.rail({ id: "rail", title: "Rail ${label}", page: "shelf" });
    pocket.style("shelf.css");
    pocket.notify("info", "Hello from ${label}");
    pocket.provide({ label: () => "${label}" });
    pocket.on("ping", () => seen.heard.push("${label}"));
    pocket.onConversation(() => {});
    const list = pocket.use("core:session-list");
    pocket.onService("reading", () => list.get());
    pocket.api("hit", { label: "${label}" }).then(() => seen.heard.push("api ${label}"), () => {});`,
    )
    .replace(/\}\s*$/, `${late}\n}\n`)}`;

test(
    "a version that fails in the asking tab reaches nobody, and the mended one starts once in each",
    { skip: noDirectoryWatch || !findBrowser() },
    async (t) => {
        mkdirSync(join(folder, "shelf"), { recursive: true });

        for (const name of ["reading", "numbers"]) {
            writeFileSync(
                join(folder, `${name}.ts`),
                `export default (_, web) => { web.client("${name}.js", { access: "steer" }); };`,
            );
            writeFileSync(join(folder, `${name}.js`), example(name));
        }

        writeFileSync(
            join(folder, "shelf.ts"),
            `export const pocketApi = 2;
export default (_, web) => {
    web.client("shelf", { access: "steer" });
    web.route("POST", "hit", ({ body }) => { (globalThis.shelfHits ??= []).push(body.label); return {}; }, { access: "steer" });
    web.route("POST", "ping", () => { web.send("ping", {}); return {}; }, { access: "steer" });
};\n`,
        );

        const first = provider("shelf", "one");

        writeFileSync(join(folder, "shelf", "index.js"), first);
        writeFileSync(join(folder, "shelf", "shelf.css"), ":root { --shelf: 1; }\n");

        const hits = ((globalThis as { shelfHits?: string[] }).shelfHits ??= []);
        let call: object | undefined;
        const results: string[] = [];
        const model = scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            if (role === "toolResult") {
                results.push(text);
            } else if (call !== undefined && text.endsWith("Do it.")) {
                const args = call;

                call = undefined;

                return fauxAssistantMessage([fauxToolCall("apply_customization", args as never)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage("Done.");
        });
        const { app, id, page, base, browsers, server } = await screenBrowser(t, model);
        const user = owner(app);
        const guest = app.config.addUser("Reader", "guest");
        const fetched: string[] = [];

        server.on("request", ({ url }) => {
            if (url?.startsWith("/x/shelf/") && url.endsWith("/index.js")) {
                fetched.push(url);
            }
        });
        await app.commands.updateSession(id, user, { title: "Zebra" });

        for (const title of ["Alpha", "Beta"]) {
            await app.commands.updateSession(await newSession(app), user, { title });
        }

        for (const name of ["reading", "numbers", "shelf"]) {
            await app.setExtensionEnabled(user, `${name}.ts`, true);
        }

        const address = () => app.webs.clients(user).find((each) => each.module === "shelf")!.url;

        const reader = async (tab: typeof page, token: string, name: string, label: string) => {
            const part = `document.querySelector('section[aria-label="${label}"]')`;
            const field = `${part}?.querySelector('input')`;
            const box = `document.querySelector('.composer textarea')`;
            const js = async (expression: string) =>
                JSON.parse((await tab.evaluate(`JSON.stringify(${expression})`)) || "null");
            const see = (condition: string) =>
                until(
                    async () => (await js(`Boolean(${condition})`)) === true,
                    `${label}: ${condition}`,
                    15_000,
                ).catch(async (error) => {
                    t.diagnostic(await tab.evaluate("document.body.innerText.slice(-900)"));
                    t.diagnostic(JSON.stringify(tab.logs().slice(-6)));

                    throw error;
                });

            await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
            await see(box);
            await see(`window.seen?.setups.length && window.seen.heard.length`);
            await tab.evaluate(`{
                window.toasts = [];
                new MutationObserver(() => {
                    const text = document.querySelector('.notices')?.innerText ?? '';

                    if (text) window.toasts.push(text);
                }).observe(document.body, { subtree: true, childList: true, characterData: true });
            }`);
            await tab.evaluate(
                `(await import('/extension-ui.js')).openExtPanel('${name}', 'notes')`,
            );
            await see(field);

            for (const [element, text] of [
                [box, `Unsent ${label}`],
                [field, `Draft ${label}`],
            ] as const) {
                await tab.evaluate(`${element}.focus()`);
                await see(`document.activeElement === ${element}`);
                await tab.type(undefined, text);
                await see(`${element}.value === ${JSON.stringify(text)}`);
            }

            await tab.evaluate(
                `window.note = ${field}; window.box = ${box}; window.note.setSelectionRange(1, 5, 'backward')`,
            );

            return {
                tab,
                js,
                see,
                shows: (words: string) =>
                    see(`${part}?.innerText.includes(${JSON.stringify(words)})`),
                press: (words: string) =>
                    tab.evaluate(
                        `[...${part}.querySelectorAll('button')].find((b) => b.innerText === ${JSON.stringify(words)}).click()`,
                    ),
                /** The fields that the person has are the same elements, with their words, focus and selection. */
                kept: async (what: string) =>
                    assert.equal(
                        await js(`window.note === ${field} && window.note.isConnected &&
                            window.note.value === 'Draft ${label}' && window.box === ${box} &&
                            window.box.value === 'Unsent ${label}' && document.activeElement === window.note &&
                            window.note.selectionStart === 1 && window.note.selectionEnd === 5 &&
                            window.note.selectionDirection === 'backward'`),
                        true,
                        `${label}: ${what}`,
                    ),
            };
        };

        type Reader = Awaited<ReturnType<typeof reader>>;

        const mine = await reader(
            await browsers.open(2, {
                viewport: { width: 1280, height: 860, mobile: false, scale: 1 },
            }),
            app.config.ownerToken,
            "numbers",
            "Numbers",
        );
        const theirs = await reader(page, guest.token, "reading", "Reading");
        // Another tab of the owner's, which did not ask.
        const spare = await reader(
            await browsers.open(3),
            app.config.ownerToken,
            "reading",
            "Reading",
        );
        const all = [mine, theirs, spare];

        await theirs.shows("Original shelf");
        await theirs.press("Zebra");
        await theirs.shows("Pin Zebra");
        await theirs.tab.evaluate(
            "window.note.focus(); window.note.setSelectionRange(1, 5, 'backward')",
        );

        const ask = async (action: string) => {
            const count = results.length;

            call = { kind: "extension_staged", file: "shelf.ts", action };
            // The box keeps its draft: the message goes by itself.
            await mine.tab.evaluate(
                `await (await import('/actions.js')).actions.submit('Do it.', [], undefined)`,
            );
            await until(() => results.length > count && !app.isBusy(id), `${action} to answer`);

            return results.at(-1)!;
        };

        const write = (text: string) => writeFileSync(join(staged, "shelf", "index.js"), text);
        const v1 = address();
        const served = () => fetched.filter((url) => !url.startsWith(v1.split("/index.js")[0]!));

        /** The words of `label` nowhere in a tab: no item, page, style, notice, service or event of it. */
        const absent = async (each: Reader, label: string) => {
            assert.equal(
                await each.js(
                    `/(Status|Bar|Rail|Hello from) ${label}/.test(document.documentElement.outerHTML)`,
                ),
                false,
                label,
            );
            assert.equal(
                await each.js(`window.toasts.some((x) => /shelf|${label}|fail/i.test(x))`),
                false,
            );
            assert.equal(
                await each.js(
                    `[...document.querySelectorAll('style[data-extension=shelf]')].length`,
                ),
                1,
            );
            assert.equal(
                await each.js(`(await import('/points.js')).serviceOf('shelf').label()`),
                "one",
            );
        };

        let phone: Reader | undefined;
        let pings = 0;

        /** Nothing changed for anyone: `label` was imported in the asking tab alone, and set up at most once there. */
        const untouched = async (label: string, setups: number) => {
            assert.equal(address(), v1, label);
            assert.equal(readFileSync(join(folder, "shelf", "index.js"), "utf8"), first, label);

            for (const each of all) {
                const own = each === mine;

                await absent(each, label);
                await each.kept(label);
                assert.deepEqual(
                    await each.js(
                        `[seen.imports, seen.setups, seen.gone].map((x) => x.filter((y) => y === '${label}').length)`,
                    ),
                    own ? [1, setups, setups] : [0, 0, 0],
                    label,
                );
                assert.equal(await each.js(`seen.gone.includes('one')`), false);
            }

            // An event of the module reaches the version that runs, and only that.
            await mine.tab.evaluate(
                `await (await import('/store.js')).api('x/shelf/ping', { n: ${++pings} })`,
            );

            for (const each of all) {
                await each.see(
                    `seen.heard.filter((x) => x === 'one').length >= ${each === phone ? 1 : pings}`,
                );
                assert.equal(
                    await each.js(`seen.heard.some((x) => x.includes('${label}'))`),
                    false,
                );
            }

            assert.equal(hits.includes(label), false, `${label}: no request of it`);
        };

        const status = () => readFileSync(join(folder, ".status.json"), "utf8");
        const before = status();

        const draft = await ask("begin");

        assert.match(draft, /Apply runs it without another tap and keeps existing view choices\./);
        assert.match(
            draft,
            /Apply loads the server part and tries browser setup privately in the asking tab before publication\. Direct effects are not taken back\./,
        );

        // 1. A mapping is missing. The answer says which.
        write(provider("numbered", "two").replace(/pin: \{ to: "pin"[^\n]+/, ""));

        const missing = await ask("apply");

        assert.match(missing, /does not map the method pin in the accepts of contract 1\. Give it/);
        await untouched("two", 0);
        assert.equal(served().length, 1, "1 request, of the tab that asked");

        // 2. All of it is added, and then it throws, with words that quote something private.
        write(
            provider(
                "numbered",
                "three",
                `const x = new TypeError("${SECRET}"); x.stack = "${SECRET} /private/${SECRET}.js:1"; throw x;`,
            ),
        );

        const threw = await ask("apply");

        assert.match(threw, /Not applied: its default export threw .*TypeError.*pocket\.launcher/);
        await untouched("three", 1);
        assert.equal(served().length, 2);

        // Someone who comes now gets the version before.
        phone = await reader(await browsers.open(4), guest.token, "reading", "Reading");

        all.push(phone);
        await phone.shows("Original shelf");
        await absent(phone, "three");
        assert.equal(served().length, 2, "a guest who comes later asks for no tried version");

        // 3. What cannot be tried is said, and is not done.
        app.customizations.reportMs = 2500;
        write(
            provider(
                "numbered",
                "four",
                `try { list.pin(${Number(id)}, true); } catch { /* It goes on. */ }`,
            ),
        );
        assert.match(await ask("apply"), /called a method of what pocket\.use gave/);
        await untouched("four", 1);
        write(provider("numbered", "five", `await pocket.api("hit", { label: "five" });`));
        assert.match(await ask("apply"), /was of pocket\.api, which comes only once/);
        await untouched("five", 1);
        app.customizations.reportMs = 5000;

        // 4. Stop while its setup waits. It ends later, and its cleanup still runs.
        write(
            provider(
                "numbered",
                "six",
                `await new Promise((go) => (window.go = go)); return () => seen.gone.push("late six");`,
            ),
        );

        const stopping = ask("apply");

        await mine.see("window.go");
        await absent(mine, "six");
        await mine.tab.evaluate(
            `await (await import('/store.js')).api('c/${id}/abort', {}).catch(() => {})`,
        );
        await stopping.catch(() => {});
        await mine.see(`seen.gone.includes('six')`);
        await mine.tab.evaluate("window.go()");
        await mine.see(`seen.gone.includes('late six')`);
        await untouched("six", 1);

        // 5. It is set up whole, and the staged files change before the switch.
        const receipt = app.customizations.receipt.bind(app.customizations);
        const good = provider("numbered", "seven");
        const drift = t.mock.method(
            app.customizations,
            "receipt",
            (...args: Parameters<typeof receipt>) => {
                write(`${good}// newer\n`);

                return receipt(...args);
            },
        );

        write(good);
        assert.match(await ask("apply"), /Not applied: The staged files of shelf\.ts changed/);
        drift.mock.restore();
        await mine.see(`seen.gone.includes('seven')`);
        await untouched("seven", 1);
        assert.equal(served().length, 6);

        // Nothing of what it threw or named is in an answer, a status, or a transcript.
        for (const text of [...results, status()]) {
            assert.doesNotMatch(text, new RegExp(SECRET));
        }

        assert.equal(status().includes('"failed"'), before.includes('"failed"'));

        // 6. The mended version: 1 setup in each tab, and the one that was tried is the one that runs.
        write(provider("numbered", "eight"));
        assert.match(
            await ask("apply"),
            /is live, in one step: .*\n?.*started in the tab that asked/,
        );
        await mine.shows("Zebra");
        await theirs.shows("Numbered shelf");
        await phone.shows("Numbered shelf");

        for (const each of all) {
            await each.see(`seen.heard.includes('api eight')`);
            await each.see(`document.querySelectorAll('style[data-extension=shelf]').length === 1`);
            await each.see(
                `getComputedStyle(document.documentElement).getPropertyValue('--shelf').trim() === '1'`,
            );
            assert.deepEqual(
                await each.js(
                    `[seen.imports, seen.setups, seen.gone].map((x) => x.filter((y) => y === 'eight').length)`,
                ),
                [1, 1, 0],
            );
            assert.equal(await each.js(`seen.gone.filter((x) => x === 'one').length`), 1);
            assert.equal(
                await each.js(`(await import('/points.js')).serviceOf('shelf').label()`),
                "eight",
            );
            await each.kept("the version that is live");
        }

        // The notice came now, which also shows that the look at the notices above works.
        await mine.see(`window.toasts.some((x) => x.includes('Hello from eight'))`);
        assert.equal(hits.filter((label) => label === "eight").length, all.length);
        assert.equal(
            fetched.filter((url) => url === address()).length,
            all.length,
            "1 request of each tab, also of the one that tried it",
        );

        // Neither the version before nor a refused one can act through what it kept of pocket.
        for (const label of ["one", "three", "seven"]) {
            assert.equal(
                await mine.js(`await (async () => {
                    const pocket = seen.pockets['${label}'];

                    pocket.notify('info', 'Hello from stale');
                    pocket.openPage('shelf');
                    pocket.status({ id: 'mark', text: 'Status stale' });

                    return pocket.api('hit', { label: 'stale' }).then(() => 'sent', (error) => error.message);
                })()`),
                "This version of the module is not loaded",
                label,
            );
        }

        assert.equal(await mine.js(`(await import('/store.js')).store.state.page ?? null`), null);
        assert.equal(await mine.js(`document.body.innerText.includes('stale')`), false);
        assert.equal(hits.includes("stale"), false);

        // Both people use it: the choice from before the change still binds to the same session.
        await theirs.press("Pin Zebra");
        await theirs.shows("Pinned: Zebra");
        await mine.press("3. Zebra");
        await mine.shows("Pin Zebra");
        await mine.press("Pin Zebra");
        await mine.shows("Pinned: Zebra");

        // The version before comes back in the same way.
        assert.match(await ask("undo"), /The version from before[\s\S]*started in the tab/);

        for (const each of all) {
            await each.see(`seen.gone.includes('eight')`);
            await each.see(`seen.setups.filter((x) => x === 'one').length === 2`);
        }

        assert.equal(readFileSync(join(folder, "shelf", "index.js"), "utf8"), first);
        assert.ok(existsSync(join(folder, "shelf.ts")));
    },
);
