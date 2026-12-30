// Two readers in the real app, one tab per person. Only the provider's browser file changes.
import { cleanUp, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

test("a pending choice binds to the same session through a refused and a compatible provider edit", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const dir = join(root, "data/extensions");
    const source = (name: string) =>
        readFileSync(new URL(`../docs/examples/versions/${name}.js`, import.meta.url), "utf8");
    const path = (file: string) => join(dir, file);
    const v2 = source("numbered");
    const broken = v2.replace(/pin: \{ to: "pin"[^\n]+/, "");
    const withdrawn = v2.replace(
        /accepts: \{[^]*?\n    methods:/,
        "accepts: { 1: null },\n    methods:",
    );
    // Test probes only: count imports/setups and check the old module's route after a rejection.
    const save = (body: string) =>
        writeFileSync(
            path("shelf.js"),
            `globalThis.imports = (globalThis.imports ?? 0) + 1;\n` +
                body.replace(
                    "function setup(pocket) {",
                    `function setup(pocket) {
        globalThis.setups = (globalThis.setups ?? 0) + 1;
        globalThis.probe = pocket;
        pocket.onDispose(() => { globalThis.retired = (globalThis.retired ?? 0) + 1; });`,
                ) +
                `\nconst nativePin = pocketService.methods.pin;
        globalThis.sent ??= [];
        pocketService.methods.pin = (pocket, ...args) => {
            globalThis.sent.push(args);
            return nativePin(pocket, ...args);
        };\n`,
        );

    assert.notEqual(broken, v2);
    assert.notEqual(withdrawn, v2);
    mkdirSync(dir, { recursive: true });

    for (const name of ["reading", "numbers", "shelf"]) {
        writeFileSync(
            path(`${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "steer" }); };`,
        );
        writeFileSync(path(`${name}.js`), source(name));
    }

    save(source("shelf"));
    const { app, id, page, base, browsers, server } = await screenBrowser(t, scriptedModel());
    const user = owner(app);
    const guest = app.config.addUser("Reader", "guest");
    const rename = (session: typeof id, title: string) =>
        app.commands.updateSession(session, user, { title });

    const add = async (title: string) => {
        const session = await newSession(app);

        await rename(session, title);

        return session;
    };

    let staleRequests = 0;

    server.on("request", ({ url }) => {
        if (url === "/api/x/shelf/old") {
            staleRequests++;
        }
    });
    assert.equal(Number(id), 6);
    await rename(id, "Zebra");

    for (let i = 1; i <= 6; i++) {
        await add(`Alpha 0${i}`);
    }

    const zulu = await add("Zulu");

    for (const name of ["reading", "numbers", "shelf"]) {
        await app.setExtensionEnabled(user, `${name}.ts`, true);
    }

    async function reader(tab: typeof page, token: string, name: string, label: string) {
        const part = `document.querySelector('section[aria-label="${label}"]')`;
        const field = `${part}?.querySelector('input')`;
        const message = `document.querySelector('.composer textarea')`;
        const button = (words: string) =>
            `[...${part}.querySelectorAll('button')].find(b => b.innerText === ${JSON.stringify(words)})`;
        const see = (condition: string) =>
            until(
                async () => (await tab.evaluate(`Boolean(${condition})`)) === "true",
                `${label}: ${condition}`,
            ).catch(async (error) => {
                t.diagnostic(
                    `${label}: ${await tab.evaluate("document.body.innerText.slice(-900)")}`,
                );
                t.diagnostic(JSON.stringify(tab.logs().slice(-4)));

                throw error;
            });

        const type = async (element: string, text: string) => {
            await see(element);
            await tab.evaluate(`${element}.focus()`);
            await see(`document.activeElement === ${element}`);
            await tab.type(undefined, text);
            await see(`${element}.value === ${JSON.stringify(text)}`);
        };

        await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
        await type(message, `Unsent ${label}`);
        await tab.evaluate(`window.box = ${message}; void 0`);
        const mac = await tab.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await tab.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(`document.querySelector('.launcher input')`, `>${name}`);
        await see(
            `document.querySelector('.launcher-item.on')?.ariaLabel.includes(${JSON.stringify(name)})`,
        );
        await tab.press("Enter");
        await type(field, `Draft ${label}`);
        await tab.evaluate(
            `window.note = ${field}; window.note.setSelectionRange(1, 5, 'backward')`,
        );

        return {
            tab,
            see,
            shows: (words: string) => see(`${part}?.innerText.includes(${JSON.stringify(words)})`),
            async check() {
                assert.equal(
                    await tab.evaluate(`window.note === ${field} && window.note.isConnected &&
                    window.note.value === 'Draft ${label}' && document.activeElement === window.note &&
                    window.note.selectionStart === 1 && window.note.selectionEnd === 5 &&
                    window.note.selectionDirection === 'backward' && window.box === ${message} &&
                    window.box.isConnected && window.box.value === 'Unsent ${label}'`),
                    "true",
                    `${label}: note, backward selection, focus, composer and draft`,
                );
            },
            async press(words: string) {
                await see(button(words));
                await tab.evaluate(`${button(words)}.click()`);
            },
            pins: (...titles: string[]) =>
                see(
                    `${part}.querySelector('output').innerText.replace('Pinned: ', '').split(', ').sort().join() === ${JSON.stringify(titles.sort().join())}`,
                ),
        };
    }

    const old = await reader(page, guest.token, "Reading notes", "Reading");
    const next = await reader(
        await browsers.open(2),
        app.config.ownerToken,
        "Numbered notes",
        "Numbers",
    );
    const both = [old, next];

    const check = async (imports: number, setups: number, retired: number) => {
        for (const each of both) {
            await each.see(
                `window.imports === ${imports} && window.setups === ${setups} && (window.retired ?? 0) === ${retired}`,
            );
            await each.check();
        }

        t.diagnostic(
            `Both readers: same note and composer, drafts, focus and backward selection. Imports ${imports}, setups ${setups}, disposals ${retired}.`,
        );
    };

    const capture = `window.choice = window.probe.resolveService('shelf', 1, { read: true, pin: true }); void 0`;
    const stale = `(() => { try { window.choice.service.pin(7); } catch (e) { return e.code; } })()`;

    await old.shows("Original shelf");
    await next.shows("Needs Shelf v2");
    await old.press("Zebra");
    await old.shows("Pin Zebra");
    await page.evaluate(capture);
    await check(1, 1, 0);

    // Both tabs refuse the candidate. The old version was not retired or set up a second time.
    save(broken);

    for (const each of both) {
        await each.see("document.body.textContent.includes('missing mapping')");
        assert.equal(
            await each.tab.evaluate(
                `await window.probe.api('old').then(() => 'sent', e => e.message)`,
            ),
            "This version of the module is not loaded",
        );
    }

    assert.equal(staleRequests, 0);
    await old.shows("Original shelf");
    await old.shows("Pin Zebra");
    await next.shows("Needs Shelf v2");
    assert.equal(await page.evaluate("window.choice.service.read().edition"), "Original shelf");
    await check(2, 1, 0);

    save(v2);
    await next.shows("6. Alpha 06");
    await next.shows("7. Zebra");
    await old.shows("Numbered shelf");
    await old.shows("Pin Zebra");
    await check(3, 2, 1);
    assert.equal(await page.evaluate(stale), "SERVICE_UNAVAILABLE");
    await old.press("Pin Zebra");
    await old.pins("Zebra");
    await next.pins("No pins");
    assert.equal(await page.evaluate("JSON.stringify(window.sent)"), "[[null,6]]");

    // A moved number no longer matches the chosen id. A fresh choice still works.
    await next.press("7. Zebra");
    await next.shows("Pin Zebra");
    await rename(zulu, "Aardvark");
    await old.shows("Aardvark");
    await next.see(
        `window.probe.resolveService('shelf', 2, { read: true }).service.read().rows.some(r => r.id === 6 && r.key === 8)`,
    );
    await next.press("Pin Zebra");
    await next.shows("Cannot confirm 7 for Zebra. Pick again.");
    await next.pins("No pins");
    await next.press("8. Zebra");
    await next.shows("Pin Zebra");
    await rename(zulu, "Zulu");
    await next.see(
        `window.probe.resolveService('shelf', 2, { read: true }).service.read().rows.some(r => r.id === 6 && r.key === 7)`,
    );
    await rename(zulu, "Aardvark");
    await next.see(
        `window.probe.resolveService('shelf', 2, { read: true }).service.read().rows.some(r => r.id === 6 && r.key === 8)`,
    );
    await next.press("Pin Zebra");
    await next.shows("Cannot confirm 8 for Zebra. Pick again.");
    assert.equal(await next.tab.evaluate("window.sent.length"), "0");
    await next.press("8. Zebra");
    await next.press("Pin Zebra");
    await next.pins("Zebra");
    assert.equal(await next.tab.evaluate("JSON.stringify(window.sent)"), "[[8,6]]");
    t.diagnostic(
        "Id 6 Zebra pinned through v2. Number 6 was Alpha 06. Reassigned number 7 refused; new choice 8 pinned Zebra.",
    );

    const beta = await add("Beta");

    await old.press("Beta");
    await next.press("8. Beta");
    await app.commands.updateSession(beta, user, { archived: true });
    assert.equal((await app.sessionCleanup.remove(user.id, [beta]))[0]?.done, true);

    for (const each of both) {
        await each.see(
            `!window.probe.resolveService('shelf', 1, {read:true}).service.read().rows.some(r => r.id === ${beta})`,
        );
        await each.press("Pin Beta");
        await each.shows("Pick again.");
        await each.pins("Zebra");
        assert.equal(await each.tab.evaluate("window.sent.length"), "1");
    }

    await old.press("Aardvark");
    await next.press("1. Aardvark");
    await check(3, 2, 1);
    save(withdrawn);
    await old.shows("Needs Shelf v1");
    await next.shows("Pin Aardvark");
    await check(4, 3, 2);
    await next.press("Pin Aardvark");
    await next.pins("Aardvark", "Zebra");
    await old.pins("Zebra");
    await check(4, 3, 2);
    save(v2 + "\n// Restore version 1.\n");
    await old.shows("Pin Aardvark");
    await check(5, 4, 3);
    await old.press("Pin Aardvark");
    await old.pins("Aardvark", "Zebra");

    await old.press("Alpha 01");
    await next.press("2. Alpha 01");
    await check(5, 4, 3);
    await page.evaluate(capture);
    await app.setExtensionEnabled(user, "shelf.ts", false);

    for (const each of both) {
        await each.shows("Shelf unavailable");
        await each.pins("Aardvark", "Zebra");
    }

    await check(5, 4, 4);
    assert.equal(await page.evaluate(stale), "SERVICE_UNAVAILABLE");
    await app.setExtensionEnabled(user, "shelf.ts", true);

    for (const each of both) {
        await each.shows("Pin Alpha 01");
    }

    await check(6, 5, 4);
    assert.equal(await page.evaluate(stale), "SERVICE_UNAVAILABLE");

    for (const each of both) {
        await each.press("Pin Alpha 01");
        await each.pins("Aardvark", "Alpha 01", "Zebra");
        await each.check();
    }

    // A failed import, API requirement or default export still cannot retire this provider.
    for (const [index, [candidate, message]] of [
        ['throw new Error("unexpected import");\n' + v2, "unexpected import"],
        ["export const pocketApi = 999;\n" + v2, "it needs version 999"],
        [v2.replace("export default function", "function"), "it has no default export function"],
    ].entries()) {
        save(candidate!);

        for (const each of both) {
            await each.see(`document.body.textContent.includes(${JSON.stringify(message)})`);
            await each.shows("Numbered shelf");
        }

        await check(7 + index, 5, 4);
    }

    // An actual role loss retires the guest's reader and provider, not the owner's.
    await page.evaluate(capture);
    await app.setAccess(user, guest.user.id, { role: "viewer" });
    await old.see("!window.note.isConnected");
    assert.equal(await page.evaluate(stale), "SERVICE_UNAVAILABLE");
    assert.equal(await page.evaluate("window.choice.refresh().status"), "unavailable");
    await next.check();
    assert.equal(readFileSync(path("reading.js"), "utf8"), source("reading"));
    assert.equal(readFileSync(path("numbers.js"), "utf8"), source("numbers"));
});
