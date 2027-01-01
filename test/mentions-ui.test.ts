// Run the session mention example in the real message box. A second source records what it gets and ignores aborts.
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

// Each version counts itself. Version 1 never answers "rel": only a search asked again of version 2 gets a row.
const probe = `export default function setup(pocket) {
    window.asked ??= [];
    const version = (window.probeVersion = (window.probeVersion ?? 0) + 1);
    pocket.mention({
        id: "probe", title: "Probe",
        search(query, options) {
            const request = { query, version, fields: Object.keys(options), signal: options.signal };
            window.asked.push(request);
            if (query === "rel") return version === 1 ? new Promise(() => {}) : [{ label: "Reloaded", text: "reloaded" }];
            if (!query.startsWith("iss")) return [];
            return new Promise(resolve => request.finish = () => resolve([{label: "Late issue", text: "issue"}]));
        },
    });
}`;

after(cleanUp);

test("@ sources get only the query; editing a sent mention stays with its message", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });

    for (const file of ["session-mention.ts", "session-mention.js"]) {
        copyFileSync(new URL(`../docs/examples/${file}`, import.meta.url), join(folder, file));
    }

    writeFileSync(
        join(folder, "probe.ts"),
        `export default (_, web) => { web.client("probe.js"); };`,
    );
    writeFileSync(join(folder, "probe.js"), probe);
    writeFileSync(join(work, "rail.txt"), "the rail");
    const sent: string[] = [];
    const app = await openApp(
        scriptedModel((request) => {
            sent.push(lastText(request as never).text);

            return fauxAssistantMessage([fauxText("Received.")]);
        }),
    );
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "mentions-ui"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    const target = await newSession(app);
    const id = await newSession(app);

    await app.commands.updateSession(target, owner(app), { title: "Compact rail" });
    await app.setExtensionEnabled(owner(app), "session-mention.ts", true);
    await app.setExtensionEnabled(owner(app), "probe.ts", true);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const page = await browsers.open(1);
    const base = `http://${listen.host}:${(server.address() as { port: number }).port}`;
    const box = ".composer textarea";
    const source = '.file-option[title="Sessions"]';
    const see = (condition: string) =>
        until(
            async () => (await page.evaluate(`return Boolean(${condition})`)) === "true",
            condition,
        );
    const type = (text: string) => page.type({ selector: box }, text);
    const shows = (text: string) =>
        see(`document.querySelector('${box}').value === ${JSON.stringify(text)}`);

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(
        `window.asked && document.querySelector('${box}') && (await import('/extension-ui.js')).mentionSources().length === 2`,
    );

    // F bug 6: the module loads again while its source searches. The search goes to the new version.
    await type("@rel");
    await see(`window.asked.at(-1)?.query === 'rel' && window.asked.at(-1).version === 1`);
    await page.evaluate(`
        const { store } = await import('/store.js');
        store.set((state) => ({ server: { ...state.server, ui: state.server.ui.map((entry) =>
            entry.module === 'probe' ? { ...entry, url: entry.url + (entry.url.includes('?') ? '&' : '?') + 'again=1' } : entry) } }));
    `);
    await see(
        `document.querySelector('.file-option[title="Probe"]')?.innerText.includes('Reloaded')`,
    );
    assert.equal(await page.evaluate(`window.asked.at(-1).version`), "2");
    await type("");

    await type("@rail");
    await see(`document.querySelector('${source}')?.innerText.includes("Compact rail")`);
    await see(`document.querySelector('.file-option.on')?.innerText.includes('rail.txt')`);
    await page.press("ArrowDown");
    await see(
        `document.querySelector('${source}.on')?.id === document.activeElement.getAttribute('aria-activedescendant')`,
    );
    await page.press("Enter");
    await shows(`[Compact rail](/s/${target}) `);

    assert.deepEqual(sent, []);
    await type("@zzz");
    await see(`window.asked.at(-1)?.query === 'zzz' && document.querySelector('.command-hint')`);
    await page.press("Enter");
    await see(
        `document.querySelector('[data-part="reply"]') && !document.querySelector('.composer.busy')`,
    );
    assert.deepEqual(sent, ["@zzz"]);

    // The search cannot see the prefix. Change the query, then dismiss it before any row arrives.
    await type("secret plan @iss");
    await see(`window.asked.at(-1)?.query === 'iss'`);
    assert.equal(await page.evaluate(`window.asked.at(-1).fields.join()`), "signal");
    await page.type(undefined, "ue", { append: true });
    await see(`window.asked.at(-1)?.query === 'issue' && window.asked.at(-2).signal.aborted`);
    await page.press("Escape");
    // Do not mistake the source's 5-second timeout for cancellation by Escape.
    await until(
        async () => (await page.evaluate(`window.asked.at(-1).signal.aborted`)) === "true",
        "Escape to abort a pending search without any rows",
        1000,
    );
    await page.evaluate(
        `window.asked.forEach(request => request.finish?.()); await new Promise(resolve => setTimeout(resolve, 250));`,
    );
    await shows("secret plan @issue");
    assert.equal(await page.evaluate(`!!document.querySelector('.file-option')`), "false");

    // Send the literal @rail and recall it: neither browsing nor leaving history asks a source.
    await type("");
    await type("Compare @rail");
    await see(`document.querySelector('${source}')`);
    await page.press("Escape");
    await page.press("Enter");
    await see(
        `document.querySelectorAll('[data-part="reply"]').length === 2 && !document.querySelector('.composer.busy')`,
    );
    await page.evaluate(`window.asked.length = 0`);
    await page.press("ArrowUp");
    await shows("Compare @rail");
    await page.evaluate(`await new Promise(resolve => setTimeout(resolve, 350))`);
    assert.equal(await page.evaluate(`window.asked.length`), "0");
    await page.press("Escape");
    await type("");

    // Both forms of an IME's Enter leave the option and draft alone.
    await type("@rail");
    await see(`document.querySelector('${source}')`);
    await page.press("ArrowDown");
    await see(`document.querySelector('${source}.on')`);
    await page.evaluate(`
        const field = document.querySelector('${box}');
        field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
            field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...init }));
        }
        field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    `);
    await shows("@rail");
    await app.setExtensionEnabled(owner(app), "session-mention.ts", false);
    await see(`!document.querySelector('${source}') && document.querySelector('.file-option')`);
    await shows("@rail");
    await type("");

    await page.setViewport(VIEWPORTS.mobile);
    await app.setExtensionEnabled(owner(app), "session-mention.ts", true);
    await type("@rail");
    await see(`document.querySelector('${source}')`);
    await page.click({ selector: source });
    await shows(`[Compact rail](/s/${target}) `);
    assert.deepEqual(sent, ["@zzz", "Compare @rail"]);

    // Edit the same words in 2 sessions. An unfinished edit belongs to its original message only.
    await page.setViewport(VIEWPORTS.desktop);
    await type("");
    await say(app, target, "@zzz");

    const edit = async (id: number) => {
        await page.evaluate(`(await import("/store.js")).navigate(${id})`);
        await see(`location.pathname === "/s/${id}" && !!document.querySelector(".prompt")`);
        await page.evaluate(`document.querySelector(".prompt").click()`);
        await see(`!!document.querySelector(".message-actions button")`);
        await page.evaluate(`document.querySelector(".message-actions button").click()`);
        await see(`document.activeElement.matches(".sheet textarea")`);

        return page.evaluate(`return document.activeElement.value`);
    };

    assert.equal(await edit(Number(id)), "@zzz");
    await page.press(".");
    await page.press("Escape");
    await see(`!document.querySelector(".sheet textarea")`);
    await page.evaluate(`document.querySelector(".message-actions button").click()`);
    await see(`document.activeElement.matches(".sheet textarea")`);
    assert.equal(await page.evaluate(`return document.activeElement.value`), "@zzz.");
    assert.equal(await edit(Number(target)), "@zzz");
    assert.equal(await edit(Number(id)), "@zzz.");
});
