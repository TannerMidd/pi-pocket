// The requesting tab has both browser parts prepared. A second tab still imports them.
import { cleanUp, lastText, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { appendTurns, assistantTurn, toolResultTurn, userTurn } from "./recall-helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

const folder = join(root, "data", "extensions");
const helper = "_scale.ts";
const names = ["amber", "blue"];

// The group edits only the helper. Count each setup independently of the value from the server.
const client = (name: string) => `
const name = "${name}";
(window.imports ??= []).push(name);
if (name === "blue" && window.hold) await window.hold.promise;
export default async function setup(pocket) {
    const { useEffect, useState, h } = pocket;
    const setups = window.setups ??= {};
    const version = setups[name] = (setups[name] ?? 0) + 1;
    pocket.provide({ version });
    window.calls ??= [];
    const call = () => pocket.api("started", { version }).then(() => true, () => false);
    if (version === 1) window.oldCall = call;
    call().then(ok => window.calls.push([name, version, ok]));
    pocket.onDispose(() => window.disposed?.push([name, version, window.pair?.()]));
    if (name === "blue") {
        if (window.failBlue) throw Error("This tab cannot start Blue");
        if (["Slow", "Overtaken"].includes(pocket.me().name) && !window.blocked) {
            window.blocked = Promise.withResolvers();
            await window.blocked.promise;
        }
    }
    pocket.contribute("pocket-transcript.step-extra", {
        id: "scale", title: name, key: "read",
        component() {
            const [value, show] = useState("-");
            useEffect(() => {
                (window.queries ??= []).push(name);
                pocket.api("scale").then(({ scale }) => show(scale));
            }, []);
            return h("output", { class: name }, version + ":" + value);
        },
    });
}`;

test(
    "a slow group import keeps both old displays in that tab only; later results are independent",
    { skip: !findBrowser() },
    async (t) => {
        const label = Promise.withResolvers<void>();
        const scope = globalThis as { blueLabel?: Promise<void> };

        scope.blueLabel = label.promise;
        t.after(() => {
            label.resolve();
            delete scope.blueLabel;
        });
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, helper), "export const scale = 1;");

        for (const name of names) {
            writeFileSync(
                join(folder, `${name}.ts`),
                `import { scale } from "./${helper}";
export default (_, web) => {
    const options = { access: "steer" };
    web.client("${name}.js", options);
    web.route("GET", "scale", async ({user}) => {
        if ("${name}" === "blue" && scale === 2 && user.name === "Reader") await globalThis.blueLabel;
        return { scale };
    }, options);
    web.route("POST", "started", () => ({}), options);
};`,
            );
            writeFileSync(join(folder, `${name}.js`), client(name));
        }

        writeFileSync(
            join(folder, "observer.ts"),
            `export default (_, web) => { web.client("observer.js", { access: "steer" }); };`,
        );
        writeFileSync(
            join(folder, "observer.js"),
            `export default (pocket) => {
    const names = ["amber", "blue"];
    window.pair = () => names.map(name => pocket.use(name)?.version);
    for (const name of names) pocket.onService(name, () => window.heard?.push(window.pair()));
};`,
        );

        const results: string[] = [];
        const model = scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            if (role === "toolResult") {
                results.push(text);
            }

            const args = role === "user" ? /call (\{.*\})$/.exec(text)?.[1] : undefined;

            return args === undefined
                ? fauxAssistantMessage("Done.")
                : fauxAssistantMessage([fauxToolCall("apply_customization", JSON.parse(args))], {
                      stopReason: "toolUse",
                  });
        });
        const { app, id, base, browsers, page, see, server } = await screenBrowser(t, model);
        let posts = 0;

        server.on("request", ({ url }) => {
            if (url === "/api/x/amber/started" || url === "/api/x/blue/started") {
                posts++;
            }
        });
        const other = await browsers.open(2);
        const guest = app.config.addUser("Reader", "guest");

        for (const name of [...names, "observer"]) {
            await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
        }

        const activity = await newSession(app);

        await appendTurns(app, activity, [
            userTurn("Read the size"),
            assistantTurn([
                { type: "toolCall", id: "size", name: "read", arguments: { path: "size" } },
            ]),
            toolResultTurn("size", "read", "one"),
            assistantTurn("One."),
        ]);

        const wait = (tab: typeof page, condition: string, ms?: number) =>
            until(
                async () => (await tab.evaluate(`Boolean(${condition})`)) === "true",
                condition,
                ms,
            );
        const inspect = async (tab: typeof page) =>
            JSON.parse(
                await tab.evaluate(
                    `JSON.stringify({ display: window.values?.(), pair: pair(), setups, calls, queries: window.queries, disposed: window.disposed, heard: window.heard })`,
                ),
            );

        const ask = async (action: string) => {
            const args = {
                kind: "extension_group",
                file: helper,
                action,
                ...(action === "apply" && { summary: "Update scale" }),
            };
            const count = results.length;

            await page.evaluate(
                `await (await import('/actions.js')).actions.submit(${JSON.stringify(`call ${JSON.stringify(args)}`)}, [], undefined)`,
            );

            if (action !== "begin") {
                const label = action === "apply" ? "Change" : "Undo";
                const button = `[...document.querySelectorAll('.approval button')].find(b => b.innerText.trim() === '${label}')`;

                await see(button);
                await see(
                    `["_scale.ts", "amber.ts", "blue.ts"].every(name => document.querySelector('.approval').innerText.includes(name))`,
                );
                await page.evaluate(`${button}.click()`);
            }

            await until(() => results.length > count && !app.isBusy(id), "the answer", 30_000);

            return results.at(-1)!;
        };

        for (const [tab, token, session] of [
            [page, app.config.ownerToken, id],
            [other, guest.token, activity],
        ] as const) {
            await tab.navigate(
                `${base}/login?token=${encodeURIComponent(token)}&next=/s/${session}`,
            );
            await wait(
                tab,
                `document.querySelector('.composer textarea') && window.pair && String(pair()) === '1,1'`,
            );
            await tab.evaluate(`
                window.values = () => ['amber','blue'].map(name => document.querySelector('output.' + name)?.textContent).join(',');
            `);

            if (tab === other) {
                await wait(tab, `document.querySelector('.activity-head')`);
                await tab.evaluate(
                    `document.querySelector('.activity-head[aria-expanded=false]')?.click()`,
                );
                await wait(tab, `values() === '1:1,1:1'`);
            }

            await wait(tab, "calls.length === 2");
            await tab.evaluate(
                "window.heard = []; window.disposed = []; window.imports = []; window.hold = Promise.withResolvers()",
            );
        }

        const clients = () =>
            app.webs.clients(guest.user).filter((entry) => names.includes(entry.module));

        assert.ok(clients().every((entry) => !("groupId" in entry)));
        assert.match(await ask("begin"), /Copied _scale/);
        const draft = join(folder, ".staged", ".groups", helper, "draft", "files", helper);

        writeFileSync(draft, "export const scale = 2;");
        const applying = ask("apply");

        await wait(page, "imports.length === 2 && setups.amber === 2");
        const trying = await inspect(page);

        assert.deepEqual(trying.pair, [1, 1]);
        assert.equal(trying.calls.length, 2);
        assert.deepEqual(trying.disposed, []);
        assert.ok(clients().every((entry) => !("groupId" in entry)));
        await page.evaluate("hold.resolve()");
        assert.match(await applying, /Each browser part started/);
        const idBefore = clients()[0]!.groupId;

        assert.ok(
            idBefore &&
                clients().length === 2 &&
                clients().every((entry) => entry.groupId === idBefore),
        );
        assert.ok(
            !app.webs
                .clients({ role: "guest", sessions: [String(activity)] })
                .some((entry) => entry.groupId),
        );
        await wait(other, `imports.length === 2`);
        await other.evaluate(
            "await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
        );

        const held = await inspect(other);
        const requested = await inspect(page);

        t.diagnostic(JSON.stringify({ trying, held, requested }));
        await wait(page, "calls.length === 4");
        assert.equal(await other.evaluate("await oldCall()"), "false");
        assert.equal(posts, 6, "no request from a waiting candidate or retired SDK");
        assert.equal(held.calls.length, 2);
        assert.equal(held.queries.length, 2);
        await other.evaluate(`
            window.paints = [];
            const sample = () => {
                const now = values();
                if (paints.at(-1) !== now) paints.push(now);
                if (now !== "2:2,2:2") requestAnimationFrame(sample);
            };
            sample();
        `);
        await other.evaluate("hold.resolve()");
        await wait(other, `values() === '2:2,2:-'`);
        t.diagnostic(JSON.stringify({ waitingForLabel: await inspect(other) }));
        label.resolve();
        await wait(other, `values() === '2:2,2:2'`);

        const released = await inspect(other);

        await wait(other, "paints.at(-1) === '2:2,2:2'");
        const paints: string[] = JSON.parse(await other.evaluate("JSON.stringify(paints)"));

        t.diagnostic(JSON.stringify({ released, paints }));
        assert.ok(paints.every((pair) => pair === "1:1,1:1" || /^2:.,2:.$/.test(pair)));
        assert.equal(posts, 8);
        assert.equal(held.display, "1:1,1:1");
        assert.deepEqual(held.pair, [1, 1]);
        assert.deepEqual(held.disposed, []);
        assert.deepEqual(held.heard, []);

        for (const sample of [requested, released]) {
            assert.deepEqual(sample.setups, { amber: 2, blue: 2 });
            assert.deepEqual(sample.pair, [2, 2]);
            assert.deepEqual(sample.disposed, [
                ["amber", 1, [2, 2]],
                ["blue", 1, [2, 2]],
            ]);
            assert.deepEqual(sample.heard, [
                [2, 2],
                [2, 2],
            ]);
        }

        // Fresh tabs have nothing to retire. One times out while the other is overtaken by Undo.
        const cold = async (index: number, name: string) => {
            const tab = await browsers.open(index);
            const { token } = app.config.addUser(name, "guest");

            await tab.navigate(
                `${base}/login?token=${encodeURIComponent(token)}&next=/s/${activity}`,
            );
            await wait(
                tab,
                "window.blocked && window.pair && window.setups.amber && document.querySelector('.composer textarea')",
            );
            const held = await inspect(tab);

            t.diagnostic(JSON.stringify({ name, held }));
            assert.deepEqual(held.pair, [null, null]);
            assert.deepEqual(held.calls, []);

            return tab;
        };

        const start = performance.now();
        const slow = await cold(3, "Slow");

        await wait(slow, "pair()[0] && calls.length === 2", 20_000);
        const timedOut = await inspect(slow);

        t.diagnostic(JSON.stringify({ timedOut, elapsed: Math.round(performance.now() - start) }));
        assert.deepEqual(timedOut.pair, [1, null]);
        assert.deepEqual(timedOut.calls.sort(), [
            ["amber", 1, true],
            ["blue", 1, false],
        ]);
        await slow.evaluate("blocked.resolve()");
        assert.equal(clients()[0]!.groupId, idBefore);

        const overtaken = await cold(4, "Overtaken");

        await other.evaluate("window.failBlue = true");
        assert.match(await ask("undo"), /the version before of _scale/);
        await wait(other, "values() === '3:1,' && calls.length === 6");
        await wait(overtaken, "pair()[1] && calls.length === 4");
        await overtaken.evaluate("blocked.resolve()");

        const failed = await inspect(other);
        const undone = await inspect(overtaken);
        const idAfter = clients()[0]!.groupId;

        t.diagnostic(JSON.stringify({ failed, undone }));
        assert.deepEqual(failed.pair, [3, null]);
        assert.deepEqual(failed.calls.slice(-2).sort(), [
            ["amber", 3, true],
            ["blue", 3, false],
        ]);
        assert.deepEqual(undone.pair, [2, 2]);
        assert.deepEqual(undone.calls.sort(), [
            ["amber", 1, false],
            ["amber", 2, true],
            ["blue", 1, false],
            ["blue", 2, true],
        ]);
        assert.ok(
            idAfter && idAfter > idBefore && clients().every((entry) => entry.groupId === idAfter),
        );
        await wait(page, "calls.length === 6");
        await wait(slow, "calls.length === 4");
        assert.equal(await other.evaluate("await oldCall()"), "false");
        assert.equal(posts, 16, "only successful current versions reached the server");

        // Unlike an already-live failure in another tab, a refused trial must replace neither member.
        await until(
            async () =>
                (await app.loader.probe("amber.ts")).state === "current" &&
                (await app.loader.probe("blue.ts")).state === "current",
            "the restored group",
        );
        const source = readFileSync(join(folder, helper), "utf8");

        assert.match(await ask("begin"), /Copied _scale/);
        writeFileSync(draft, "export const scale = 3;");
        await page.evaluate("window.failBlue = true");
        assert.match(await ask("apply"), /blue\.ts: .*threw/);
        assert.deepEqual((await inspect(page)).pair, [3, 3]);
        assert.equal(readFileSync(join(folder, helper), "utf8"), source);
        assert.ok(clients().every((entry) => entry.groupId === idAfter));

        // A separate direct save is not a new group and does not wait for or retry the failed member.
        writeFileSync(join(folder, "amber.js"), client("amber") + "\n// direct save");
        await wait(other, "values() === '4:1,'");
        assert.equal(clients().find(({ module }) => module === "amber")?.groupId, undefined);
        assert.equal(clients().find(({ module }) => module === "blue")?.groupId, idAfter);
        assert.equal(await other.evaluate("setups.blue"), "3");
    },
);
