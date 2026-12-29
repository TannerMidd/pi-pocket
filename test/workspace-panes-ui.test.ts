// The fixture is an ordinary layout. Only the harness can see the app, connection, requests and room memberships.
import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const wide = { width: 1380, height: 860, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 1, mobile: true };
const editor = ".composer textarea";
const scroll = ".workspace-reader-scroll";
const open = ".workspace-reader header button";
const draft = "Only in the first editor";

after(cleanUp);

test("an opt-in workspace mounts live readers, one sender, and no hidden or stale session effects", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const folder = join(root, "data", "extensions");
    const app = await openApp(scriptedModel());
    const a = await newSession(app);
    const b = await newSession(app);
    const c = await newSession(app);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: join(root, "panes"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "split.ts"),
        `/** Sessions side by side. */\nexport default (_, web) => { web.client("split.js", { access: "view" }); };`,
    );
    writeFileSync(
        join(folder, "split.js"),
        `export const pocketApi = 2;
export default function setup(pocket) {
    const { h, useState } = pocket;
    function Split({ model, parts, BuiltIn }) {
        const [hide, toggle] = useState(false);
        if (!model.panes?.length) return h(BuiltIn);
        const id = model.conversationId === ${a} ? ${b} : ${a};
        const Other = parts['pane:' + id];
        if (!Object.isFrozen(model.panes) || !model.panes.every(Object.isFrozen) ||
            parts['pane:' + model.conversationId] || !model.panes.some(s => s.id === id) ||
            !model.panes.some(s => s.id === model.conversationId) || !Other) throw Error('pane contract');
        return [h(parts.Main), h('button', { class: 'hide-reader', onClick: () => toggle(!hide) }, 'Toggle'),
            h('aside', { class: 'reader', style: { display: hide ? 'none' : 'flex', width: '38%' } }, h(Other, { key: id })),
            h(parts.Panel)];
    }
    pocket.contribute('workspace', { id: 'pair', title: 'Pair', data: { panes: true }, component: Split });
    pocket.contribute('workspace', { id: 'broken', title: 'Broken', data: { panes: true }, component: ({parts}) =>
        [h(parts.Main), h(parts['pane:${b}']), h(parts['pane:${b}'])] });
    pocket.contribute('pocket-workspace.pane', { id: 'plain', title: 'Plain', component: ({ model, actions }) => {
        if (!Object.isFrozen(model) || !Object.isFrozen(model.rows) || !model.rows.every(Object.isFrozen)) throw Error('unfrozen');
        return h('button', { class: 'my-reader', onClick: actions.open }, model.rows.map(row => row.text).join(' / '));
    }});
}`,
    );
    await app.setExtensionEnabled(owner(app), "split.ts", true);
    await say(app, a, "First page");
    await say(app, b, "Second page\n" + "A line to scroll\n".repeat(68));
    await say(app, c, "Not mounted");
    const first = await app.room(a);
    const other = await app.room(b);
    const unused = await app.room(c);
    const sent: { id: number; tab: string | undefined }[] = [];
    const submit = app.commands.submit.bind(app.commands);

    app.commands.submit = (...args) => {
        const [id, , body] = args;

        sent.push({ id: Number(id), tab: (body as { tab?: string }).tab });

        return submit(...args);
    };

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
    const read = (expression: string) => page.evaluate(`return (${expression})`);
    const click = (selector: string) => page.evaluate(`${q(selector)}.click()`);
    const see = (expression: string) =>
        until(async () => (await read(`Boolean(${expression})`)) === "true", expression);
    const choose = (choices: Record<string, string>) =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoices(${JSON.stringify(choices)})`,
        );
    const box = q(editor);
    const pane = q(scroll);
    const pair = { workspace: "ext:split:pair" };

    const one = async () => {
        const counts = await read(
            `JSON.stringify(['${editor}', '.composer [data-part="send-button"]', '[data-part="transcript"]'].map(s => document.querySelectorAll(s).length))`,
        );

        assert.deepEqual(JSON.parse(counts), [1, 1, 1]);
        assert.equal(app.clients.size, 1);
        assert.equal(unused.panes.size, 0);
    };

    await page.setViewport(wide);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${a}`,
    );

    for (const module of ["pocket-workspace", "pocket-composer", "pocket-transcript", "split"]) {
        await see(
            `(await import('/extension-ui.js')).browserModuleState('${module}')?.status === 'ready'`,
        );
    }

    await see(`${box} && ${q(".resize-handle")}`);
    await one();
    assert.equal(other.panes.size, 0);
    await page.type({ selector: editor }, draft);
    // Switch the layout as soon as the upload finishes, before a passive effect can save the chip.
    const uploaded = q('.composer .files[aria-busy="false"] .chip:not(.failed)');

    await page.evaluate(`
        const { setViewChoices } = await import('/view-choices.js');
        const composer = document.querySelector('.composer');
        const watch = new MutationObserver(() => {
            if (${uploaded}) {
                watch.disconnect();
                setViewChoices(${JSON.stringify(pair)});
            }
        });

        watch.observe(composer, { subtree: true, childList: true, attributeFilter: ['aria-busy'] });
        const data = new DataTransfer();

        data.items.add(new File(['notes'], 'first.txt', {type: 'text/plain'}));
        composer.dispatchEvent(new DragEvent('drop', {dataTransfer:data, bubbles:true}));
    `);
    await see(`${pane}?.textContent.includes('echo: Second page')`);
    assert.equal(await read(`${uploaded}?.querySelector('.chip-name')?.textContent`), "first.txt");
    await one();
    assert.equal(other.panes.size, 1);
    assert.equal(other.clients.size, 0);
    assert.equal(await read(`${pane}.textContent.includes('First page')`), "false");
    await page.evaluate(`${pane}.scrollTop = 75`);
    await see(`${pane}.scrollTop === 75`);
    await say(app, b, "Updates while reading");
    await see(`${pane}.textContent.includes('echo: Updates while reading')`);
    assert.equal(await read(`${pane}.scrollTop`), "75");
    assert.equal(await read(`${box}.value`), draft);
    await click(".hide-reader");
    await until(() => other.panes.size === 0, "hidden split released");
    await click(".hide-reader");
    await see(`${pane}?.textContent.includes('Updates while reading')`);

    const answer = app.approvals.request(
        {
            id: "pane-review",
            conversationId: a,
            taskId: 1 as never,
            tool: "team",
            ownerOnly: true,
            subject: "Review first only",
            reason: "Once",
            createdAt: Date.now(),
        },
        context,
    );
    const deny = '[data-part="approval"] .deny';

    await see(q(deny));
    await click(open);
    await see(
        `location.pathname === '/s/${b}' && ${pane}?.textContent.includes('First page') && ${box}?.value === ''`,
    );
    await see(`document.activeElement === ${box}`);
    await one();
    assert.equal(await read(`!!${q('.composer .chip, [data-part="approval"]')}`), "false");
    assert.equal(await read(`document.body.textContent.includes('Review first only')`), "false");
    assert.equal(other.panes.size, 0);
    assert.equal(first.panes.size, 1);
    sent.length = 0;
    await page.type({ selector: editor }, "Only second");
    await click('.composer [data-part="send-button"]');
    await see(`${q(".transcript")}.textContent.includes('echo: Only second')`);
    assert.deepEqual(sent, [{ id: Number(b), tab: [...app.clients][0]!.id }]);
    await page.type({ selector: editor }, "Second draft");
    await click(open);
    await see(
        `${box}?.value === '${draft}' && ${q(".composer .chip-name")}?.textContent === 'first.txt' && ${q(deny)}`,
    );
    await see(`${pane}?.textContent.includes('echo: Only second')`);
    await one();
    await click(deny);
    assert.equal((await answer).allow, false);
    await choose({ ...pair, "pocket-workspace.pane": "ext:split:plain" });
    await see(`${q(".my-reader")}?.textContent.includes('echo: Only second')`);
    await click(".my-reader");
    await see(`${box}?.value === 'Second draft'`);
    await choose(pair);
    await see(`${pane}?.textContent.includes('First page')`);
    await click(open);
    await see(`${box}?.value === '${draft}' && ${pane}?.textContent.includes('Only second')`);
    await page.setViewport(phone);
    await see(`!${pane} && ${box}?.value === '${draft}'`);
    await until(() => other.panes.size === 0, "no hidden phone reader");
    await one();
    await page.setViewport(wide);
    await see(`${pane}?.textContent.includes('Only second')`);
    await choose({ workspace: "ext:split:broken" });
    await see(
        `(await import('/views.js')).viewOptions('workspace').some(x => x.id === 'ext:split:broken' && x.failed)`,
    );
    await see(`!${pane} && ${box}?.value === '${draft}' && ${q(".resize-handle")}`);
    await until(() => !first.panes.size && !other.panes.size, "fallback releases the readers");
    await one();
    await choose({});
    assert.equal(await read(`${q(".composer .chip-name")}.textContent`), "first.txt");
    assert.deepEqual(
        page.logs().filter((line) => line.level === "error" && line.text.startsWith("Uncaught")),
        [],
    );
});
