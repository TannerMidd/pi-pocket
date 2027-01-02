/** Find over 10,000 long entries, with its own rule or a slow one: typing, closing and a new reply never wait for it. */
import { cleanUp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const target = "screen:core:sheet:find";
const field = ".find-input";
/** Parts of words that each entry has many times, and none as a word: the most that this rule can cost. */
const query = "ore psu olo ame ort mpo ips rem dol por lor m";
const slow = { some: { any: [{ text: "word" }, { not: { not: { text: "word" } } }] } };

after(cleanUp);

test("Find in a long history leaves the page free, and a key does what it would with all the results", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });

    // A view of the results that says what it got, each time it draws.
    const view = `({ contribute, h }) => contribute("${target}", { id: "view", title: "View", component({ model, parts }) {
        (window.got ??= []).push(model.results.length);
        return model.results.map(({ id }) => h(parts["result:" + id], { key: id }));
    } })`;
    const switched = {
        toggles: [{ id: "case", label: "Match case" }],
        rule: { when: "case", then: { some: { text: "word", case: "exact" } }, else: slow },
    };
    const switches = `({ contribute }) => contribute("${target}", { id: "switches", title: "Switches", data: { match: ${JSON.stringify(switched)} } })`;
    const rule = `({ contribute }) => contribute("${target}", { id: "slow", title: "Slow", data: { match: ${JSON.stringify(slow)} } })`;

    for (const [name, setup] of Object.entries({ slow: rule, switches, view })) {
        writeFileSync(
            join(folder, `${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "owner" }); };`,
        );
        writeFileSync(join(folder, `${name}.js`), `export default ${setup};`);
    }

    const model = scriptedModel(() => fauxAssistantMessage("The newest ore."));
    const { app, id, page, base, see, open } = await screenBrowser(t, model);

    await say(app, id, "Begin");
    await app.commands.reset(id, owner(app), "Again");
    await app.setExtensionEnabled(owner(app), "slow.ts", true);
    await app.setExtensionEnabled(owner(app), "switches.ts", true);
    await app.setExtensionEnabled(owner(app), "view.ts", true);

    // 25 pages of 400 entries of 4 KB from before the new context. The 1,000th from the end and the oldest have the
    // word. `waits` has how long each key and each input took to show.
    const prepare = `(() => {
        const real = window.fetch;
        const text = "lorem ipsum dolor sit amet port import ".repeat(100);
        window.fetch = async (url, init) => {
            const before = Number(/[/]history[?]before=(\\d+)/.exec(String(url.url ?? url))?.[1] ?? NaN);
            if (Number.isNaN(before)) return real(url, init);
            const from = (before < 1_000_000 ? 10_000 : before - 1_000_000) - 400;
            if (from === 8400 && window.holdTin) {
                window.holdTin = false;
                await new Promise(resolve => { window.showTin = resolve; });
            }
            const entries = Array.from({ length: 400 }, (_, i) => {
                const at = from + i;
                const mark = { 0: "with ore ", 9000: "with ore ", 8600: "tin ", 8900: "tin " }[at];
                const words = text + (mark ?? "") + at;
                const block = window.foldFiller && from >= 8400 && !mark
                    ? { type: "toolCall", id: "step-" + at, name: "bash", args: { command: words } }
                    : { type: "text", text: words };
                return { id: 1_000_000 + at, kind: "assistant", blocks: [block] };
            });
            return new Response(JSON.stringify(entries), { headers: { "content-type": "application/json" } });
        };
        window.waits = [];
        for (const type of ["input", "keydown"]) {
            addEventListener(type, ({ timeStamp }) => requestAnimationFrame(() => setTimeout(() =>
                waits.push(Math.round(performance.now() - timeStamp)))), true);
        }
    })()`;
    const read = async <T>(script: string) =>
        JSON.parse(await page.evaluate(`JSON.stringify(${script})`)) as T;
    const add = (text: string) => page.type(undefined, text, { append: true });
    const replace = (text: string) => page.type(undefined, text);
    const results = () =>
        read<number[]>(
            `[...document.querySelectorAll('.find-result')].map((row) => Number(row.id.slice(11)))`,
        );
    const finds = (...ids: number[]) =>
        until(async () => (await results()).join() === ids.join(), `the results ${ids.join()}`);
    /** The first results, whether or not the search is at its end. */
    const starts = (...ids: number[]) =>
        until(
            async () => (await results()).slice(0, ids.length).join() === ids.join(),
            `the first results ${ids.join()}`,
        );
    const working = `document.querySelector('.find-count')?.innerText.trim() === ''`;

    /** Once the search is at its end: how many there are, and which is marked. */
    const counted = (all: number, at = 1) =>
        see(
            `document.querySelector('.find-count')?.innerText.trim() === '${all ? `${at} of ${all}` : 0}'`,
        );

    const jumped = async (entry: number) => {
        // Mounting the target, flashing it and removing the sheet take separate frames.
        const flashed = `document.querySelector('.flash')?.id === 'entry-${entry}'`;

        await see(`document.getElementById('entry-${entry}')`);
        await see(flashed);
        await see(`!document.querySelector('.sheet-host') && ${flashed}`);
        // Another jump to this same entry must flash it again.
        await page.evaluate("document.querySelector('.flash')?.classList.remove('flash')");
    };

    // Hold the page with tin 8600, just after the one with tin 8900, until the keys have arrived.
    const holdTin = () => page.evaluate("window.holdTin = true");

    const showTin = async () => {
        await see("window.showTin");
        await page.evaluate("window.showTin(); window.showTin = null");
    };

    const openFind = async () => {
        await open("Find in this session");
        await see(`document.activeElement.matches('${field}')`);
    };

    const replaceIn = async (text: string) => {
        await openFind();
        await replace(text);
    };

    const historyLoaded = () =>
        see(`document.querySelector('.find-note')?.innerText.includes('latest 10000')`);

    /** The page with this rule or none, once Find has read all of the history. */
    const start = async (chosen?: "slow" | "switches" | "view") => {
        const views = {
            [owner(app).id]: chosen ? { [target]: `ext:${chosen}:${chosen}` } : {},
        };

        await page.evaluate(
            `localStorage.setItem("pocket.views", ${JSON.stringify(JSON.stringify(views))})`,
        );
        await page.navigate(`${base}/s/${id}`);
        await see(`document.querySelector('.composer textarea')`);
        await page.evaluate(prepare);
        await openFind();
        await historyLoaded();
        await page.evaluate("waits.length = 0");
    };

    /** Three changes in a row, then Escape: how long each took to show, at most. */
    const measure = async (name: string, ...ids: number[]) => {
        const began = Date.now();

        await replace(query);
        await add("x");
        await add("y");
        await finds(...ids);
        await until(async () => (await read<number>("waits.length")) >= 3, "3 inputs shown");
        await counted(ids.length);

        const all = Date.now() - began;
        const typing = await read<number[]>("waits.splice(0)");

        await add("z");
        await page.press("Escape");
        await until(async () => (await read<number>("waits.length")) >= 2, "Escape shown");
        await see("!document.querySelector('.sheet-host')");

        const closing = await read<number[]>("waits.splice(0)");

        // Both timing runs use 10,000 long replies. On later opens keep the same searchable words
        // in folded steps around the jump targets, not 1,400 Markdown replies behind every search.
        await page.evaluate("window.foldFiller = true");
        t.diagnostic(`${name}: typing ${typing} ms, closing ${closing} ms, all results ${all} ms`);

        return Math.max(...typing, ...closing);
    };

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('.composer textarea')`);
    await start();

    // A slice, one entry and a frame are far below this. In one piece the app's own rule took over 330 ms for each
    // change, and the slow one over 1,000 ms.
    const own = await measure("the app's own rule");

    assert.ok(own < 250, `${own} ms`);

    // Enter right after the last letter goes to the match, although it is not here yet.
    await holdTin();
    await replaceIn("tin 8600");
    await page.press("Enter");
    await showTin();
    await jumped(1_008_600);

    // It is the one marked when Find opens again: none is until it is here, and Enter waits for it too.
    await replaceIn("tin");
    // Both matches appear before the scan finishes and publishes its count.
    await finds(1_008_900, 1_008_600);
    await counted(2);
    await page.press("ArrowDown");
    await counted(2, 2);
    await page.press("Enter");
    await jumped(1_008_600);
    await holdTin();
    await openFind();
    await finds(1_008_900);
    assert.equal(await page.evaluate("document.querySelector('.find-result.on') === null"), "true");
    await page.press("Enter");
    await showTin();
    await jumped(1_008_600);

    // Up from the first goes to the last of all, not of those found so far. Then keys go on in their order.
    await holdTin();
    await replaceIn("tin ");
    await counted(1);
    await page.press("ArrowUp");
    await page.press("Enter");
    await showTin();
    await jumped(1_008_600);
    await replaceIn("tin");
    await page.press("ArrowUp");
    await page.press("ArrowUp");
    await page.press("Enter");
    await jumped(1_008_900);

    // Closed before the match came: nothing jumps.
    await holdTin();
    await replaceIn("with ore 0");
    await see("window.showTin");
    await page.press("Enter");
    await page.press("Escape");
    await see("!document.querySelector('.sheet-host')");
    await showTin();
    await openFind();
    await counted(1);
    assert.equal(await page.evaluate("document.querySelector('.flash') === null"), "true");

    // A person's own view gets all the results at once, with nothing before them that looks like all.
    await start("view");
    await replace("nothing");
    await counted(0);
    await page.evaluate("window.got = []");
    await replace("with ore");
    await counted(2);
    await finds(1_009_000, 1_000_000);
    assert.deepEqual([...new Set(await read<number[]>("got"))], [2]);
    await start("slow");

    const longest = await measure("a slow rule", 1_009_000, 1_000_000);

    assert.ok(longest < 250, `${longest} ms`);

    // While it goes on: it says so, another search leaves nothing of this one, and Reset view ends it.
    await openFind();
    // Loading earlier history has its own notice, which hides the slow search notice.
    await historyLoaded();
    await replace(`${query.slice(4)} 0`);
    await see(`document.querySelector('.find-note')?.innerText.includes('Searching…')`);
    await replace("nothing");
    assert.deepEqual(await results(), []);
    await see("document.querySelector('.find-empty strong')");
    assert.deepEqual(await results(), []);
    await replace(query);
    await starts(1_009_000);

    // A reply that comes meanwhile is the newest, so it shows first.
    await say(app, id, "Is there more?");

    const newest = Number(
        (await app.transcripts.history(id, Number.MAX_SAFE_INTEGER)).findLast(
            ({ kind }) => kind === "assistant",
        )!.id,
    );

    await finds(newest, 1_009_000, 1_000_000);

    // Enter goes to the result that is marked, also with entries left to look at.
    await replace(`${query} `);
    await starts(newest, 1_009_000);
    await page.press("ArrowDown");
    await page.press("Enter");
    await jumped(1_009_000);
    await openFind();
    await replace(query);
    await see(working);
    await page.evaluate(
        `document.querySelector('[aria-label="Reset Find in session view"]').click()`,
    );
    await see("document.querySelector('.find-empty strong')");
    assert.deepEqual(await results(), []);
    assert.equal(await page.evaluate(`document.querySelector('${field}').value`), query);

    // A switch during a search: the keys that waited for the old one do nothing, and the new one starts over.
    const flip = () => page.evaluate("document.querySelector('.find-switch').click()");

    await start("switches");
    await replace(query);
    await page.press("ArrowUp");
    await page.press("Enter");
    await see(working);
    await flip();
    await finds(newest, 1_009_000, 1_000_000);
    await counted(3);
    // Back and forth in one search, with other capitals: nothing of the one before shows.
    await replace(query.toUpperCase());
    await counted(0);
    await flip();
    await starts(newest);
    await see(working);
    await flip();
    assert.deepEqual(await results(), []);
    await counted(0);
    assert.deepEqual(await results(), []);
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
