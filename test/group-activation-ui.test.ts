// A shared helper and its 2 consumers change in the open tab: the real card, on a phone's width, the real trial of both
// browser modules, and 1 switch. The model's calls are scripted. The app uses its own journal.
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

const dropIns = join(root, "data", "extensions");
const draft = join(dropIns, ".staged", ".groups", "_words.ts", "draft", "files");

after(cleanUp);

const write = (folder: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, path)), { recursive: true });
        writeFileSync(join(folder, path), text);
    }
};

/** The browser part counts its setups, and says at its cleanup which version it was. */
const member = (name: string, v: number, more = "") => ({
    [`${name}.ts`]: `import { word${v} } from "./_words.ts";
export default (_host: object, web: any) => {
    web.client("${name}");
    web.route("GET", "v", () => ({ v: word${v} }));
};
`,
    [`${name}/index.js`]: `export default (pocket) => {
    (window.seen ??= []).push("${name} ${v}");
    ${more}
    pocket.onDispose(() => window.seen.push("${name} ${v} went"));
};
`,
});
const version = (v: number, more?: string): Record<string, string> => ({
    "_words.ts": `export const word${v} = "words ${v}";\n`,
    ...member("clock", v),
    ...member("desk", v, more),
});

test(
    "2 drop-ins and their shared helper change as one in the tab that asked, or not at all",
    { skip: !findBrowser() },
    async (t) => {
        write(dropIns, version(1));

        const results: string[] = [];
        const model = scriptedModel((request) => {
            const { role, text } = lastText(request as never);
            const args = role === "user" ? /call (\{.*\})$/.exec(text)?.[1] : undefined;

            if (role === "toolResult") {
                results.push(text);
            }

            return args === undefined
                ? fauxAssistantMessage("Done.")
                : fauxAssistantMessage([fauxToolCall("apply_customization", JSON.parse(args))], {
                      stopReason: "toolUse",
                  });
        });
        const { app, id, page, base, see } = await screenBrowser(t, model);

        for (const name of ["clock", "desk"]) {
            await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
        }

        const js = async (expression: string) =>
            JSON.parse(await page.evaluate(`JSON.stringify(${expression})`));

        const ask = async (action: string, summary?: string) => {
            // The card before can still be closing.
            await see("document.querySelector('.approval') === null");

            const args = { kind: "extension_group", file: "_words.ts", action, summary };

            await page.evaluate(
                `await (await import('/actions.js')).actions.submit(${JSON.stringify(`call ${JSON.stringify(args)}`)}, [], undefined)`,
            );
        };

        const answered = async (count: number) => {
            await until(() => results.length > count && !app.isBusy(id), "the answer", 30_000);

            return results.at(-1)!;
        };

        const tap = async (label: string) => {
            const button = `[...document.querySelectorAll('button')].find((each) => each.innerText.trim() === '${label}')`;

            await see(button);
            await page.evaluate(`${button}.click()`);
        };

        const routes = async () =>
            js(
                `await Promise.all(['clock', 'desk'].map((name) => fetch('/api/x/' + name + '/v', { headers: { 'x-pocket': '1' } }).then((r) => r.json()).then(({ v }) => v)))`,
            );
        const seen = async () => ((await js("window.seen")) as string[]).toSorted();
        const disk = (path: string) => readFileSync(join(dropIns, path), "utf8");

        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await see("document.querySelector('.composer textarea') && window.seen?.length === 2");
        await page.evaluate("window.samePage = true");

        await ask("begin");
        assert.match(await answered(0), /Copied _words\.ts and all of clock\.ts, desk\.ts/);

        // The second one throws in its setup: the first, which was fine, does not change either.
        write(draft, version(2, "throw new Error('no desk');"));
        await ask("apply", "say it in other words");
        await see(
            "document.body.innerText.includes('Change _words.ts and the 2 extensions that use it?')",
        );

        const text = (await js("document.body.innerText")) as string;

        assert.match(
            text,
            /_words\.ts \(shared\)\s+clock\.ts: clock\.ts, clock\/index\.js\s+desk\.ts: desk\.ts, desk\/index\.js/,
        );
        assert.deepEqual(await seen(), ["clock 1", "desk 1"], "nothing ran before the tap");
        assert.equal(await js("document.documentElement.scrollWidth <= innerWidth"), true);

        if (process.env.SHOTS) {
            writeFileSync(
                join(process.env.SHOTS, "group-card.jpg"),
                (await page.screenshot()).data,
                "base64",
            );
        }

        await tap("Change");
        assert.match(await answered(1), /desk\.ts: its default export threw as it was tried/);
        assert.deepEqual(await routes(), ["words 1", "words 1"]);
        assert.equal(disk("_words.ts"), version(1)["_words.ts"]);
        assert.ok(!(await seen()).some((each) => / 1 went/.test(each)), "what ran still runs");

        // Mended: both start once, in private, and take their places.
        write(draft, version(2));
        await page.evaluate("window.seen.length = 0");
        await ask("apply", "say it in other words");
        await tap("Change");
        assert.match(await answered(2), /in one step\.[\s\S]*Each browser part started/);
        assert.deepEqual(await routes(), ["words 2", "words 2"]);
        await see("window.seen.length === 4");
        assert.deepEqual(await seen(), ["clock 1 went", "clock 2", "desk 1 went", "desk 2"]);

        // Apply writes both entries. Undo refuses to ask while their file watches have a reload pending.
        await until(
            async () =>
                (await app.loader.probe("clock.ts")).state === "current" &&
                (await app.loader.probe("desk.ts")).state === "current",
            "both extensions to settle before Undo",
        );
        await ask("undo");
        await see(
            "document.body.innerText.includes('Undo the last change of _words.ts and the 2 extensions that use it?')",
        );
        assert.deepEqual(await routes(), ["words 2", "words 2"]);
        await tap("Undo");
        assert.match(await answered(3), /the version before of _words\.ts is live/);
        assert.deepEqual(await routes(), ["words 1", "words 1"]);
        assert.equal(disk("desk/index.js"), version(1)["desk/index.js"]);
        assert.equal(await js("window.samePage"), true);
        await see("document.querySelector('.approval') === null");
    },
);
