// One real drop-in: keep the unsent draft and the owner's review across changes to
// the whole workspace. The fixture uses only public extension APIs, not the app's store or styles.
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SurfacesDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const serverModule = `/** A reading desk with the session index on the right. */
export const pocketApi = 2;
export default function (_host, web) {
    web.client("desk.js", { access: "view" });
    web.preferences([{ name: "checklist", type: "boolean", label: "Use a checklist", default: false }]);
}`;

const clientModule = `export const pocketApi = 2;
export default function (pocket) {
    const { h, useEffect, useState } = pocket;
    const view = (slot, component) => pocket.view({ slot, id: slot, title: "Desk " + slot, component });
    const frame = view("workspace", ({ model, parts }) => h("div", {
        class: "desk-frame",
        style: { display: "flex", flex: 1, minWidth: 0, minHeight: 0, flexDirection: model.wide ? "row" : "column" },
    }, h(parts.Main), h(parts.Panel), h(model.wide ? parts.Sidebar : parts.Navigation)));
    view("sessions", ({ model, actions }) => h("nav", { class: "desk-index" },
        model.sessions.map(s => h("button", {
            key: s.id, "data-open": s.id, onClick: () => actions.open(s.id),
        }, "Read " + s.id))));
    view("conversation", ({ model }) => h("article", { class: "desk-feed", "data-session": model.conversationId },
        model.rows.map(row => h("p", { key: row.key }, row.text)),
        h("button", { class: "omit-main", onClick: () => frame.update({ component: () => h("p", null, "No Main") }) }, "Omit Main")));
    view("composer", ({ actions, parts }) => {
        const [label, setLabel] = useState("");
        useEffect(() => {
            const read = async () => setLabel((await pocket.preferences()).values.checklist ? "Checklist" : "Brief");
            read();
            return pocket.onPreferences(read);
        }, []);
        return h(pocket.Fragment, null, h(parts.Editor),
            h("button", { class: "desk-insert", onClick: () => actions.insert(label) }, label),
            h(parts.Delivery));
    });
}`;

const box = ".composer textarea";
const send = '.composer [data-part="send-button"]';
const deny = '[data-part="approval"] .deny';
const draft = "Keep my notes for later";
const subject = "Review the private proof";

const openLayout = (page: BrowserPage) =>
    page.evaluate(`(await import('/store.js')).openSheet({ type: 'appearance', tab: 'layout' })`);

async function layout(page: BrowserPage, title: string) {
    const group = '[role="radiogroup"][aria-label="Whole layout"]';

    await openLayout(page);
    assert.ok(await page.waitFor({ selector: group }), "Appearance offers a whole layout");
    const index = await page.evaluate(`
        const labels = [...document.querySelectorAll('${group} label.layout-choice')];
        return labels.findIndex(label => label.textContent.includes(${JSON.stringify(title)}));
    `);

    assert.notEqual(index, "-1", `layout ${title} is available`);
    await clickNavigation(page, {
        selector: `${group} label.layout-choice:nth-of-type(${Number(index) + 1})`,
    });
    await page.press("Escape");
    await until(
        async () =>
            (await page.evaluate(`!document.querySelector('.appearance-sheet')`)) === "true",
        "Layout to close",
    );
}

async function moduleState(page: BrowserPage, expected: string) {
    await until(async () => {
        const status = await page.evaluate(
            `return (await import('/extension-ui.js')).browserModuleState('desk')?.status ?? 'absent'`,
        );

        assert.notEqual(status, "failed", "the desk client must load");

        return status === expected;
    }, `desk client ${expected}`);
}

/** Count hidden duplicates too. A replacement feed must not also mount the default replies. */
async function session(
    page: BrowserPage,
    appearance: "built-in" | "desk" | "fallback",
    text: string,
    pending = false,
) {
    const custom = appearance !== "built-in";

    const expected = custom ? ".desk-feed" : '[data-part="reply"]';

    assert.ok(await page.waitFor({ selector: expected }), `${appearance} must draw ${expected}`);
    assert.ok(await page.waitFor({ selector: box }));

    if (pending) {
        assert.ok(await page.waitFor({ selector: deny }));
    }

    const state = JSON.parse(
        await page.evaluate(`
        const count = selector => document.querySelectorAll(selector).length;
        return JSON.stringify({
            frames: count('.desk-frame'), draft: document.querySelector('${box}').value,
            files: [...document.querySelectorAll('.composer .chip-name')].map(chip => chip.textContent),
            boxes: count('${box}'), sends: count('${send}'), transcripts: count('[data-part="transcript"]'),
            replies: count('[data-part="reply"]'), feeds: count('.desk-feed'), inserts: count('.desk-insert'),
            reviews: count('${deny}'), privateText: document.body.textContent.includes('${subject}'),
            fits: document.documentElement.scrollWidth <= innerWidth,
        });
    `),
    );

    assert.deepEqual(state, {
        frames: appearance === "desk" ? 1 : 0,
        draft: text,
        files: text === draft ? ["notes.txt"] : [],
        boxes: 1,
        sends: 1,
        transcripts: 1,
        replies: custom ? 0 : 1,
        feeds: custom ? 1 : 0,
        inserts: custom ? 1 : 0,
        reviews: pending ? 1 : 0,
        privateText: pending,
        fits: true,
    });
}

after(cleanUp);

test("a personal workspace keeps one composer and one owner review through recovery", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "desk.ts"), serverModule);
    writeFileSync(join(folder, "desk.js"), clientModule);
    // A real parked input card keeps the second run live until the person presses Stop.
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        if (role !== "user" || text !== "Ask before editing") {
            return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
        }

        return fauxAssistantMessage(
            [
                fauxToolCall("ui", {
                    action: "show",
                    title: "Edit proof",
                    wait: { minutes: 5 },
                    components: [
                        {
                            type: "Button",
                            id: "edit",
                            label: "Edit proof",
                            action: { event: { name: "edit" } },
                        },
                    ],
                }),
            ],
            { stopReason: "toolUse" },
        );
    });
    const app = await openApp(model);
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "workspace-ui"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    const first = await newSession(app);
    const second = await newSession(app);
    const enable = (on: boolean) => app.setExtensionEnabled(owner(app), "desk.ts", on);

    await say(app, first, "First proof");
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const login = (token: string) =>
        `${base}/login?token=${encodeURIComponent(token)}&next=/s/${first}`;
    const page = await browsers.open(1);
    const click = (selector: string) => clickNavigation(page, { selector });
    const template = (on: BrowserPage, label: string) =>
        until(
            async () =>
                (await on.evaluate(`document.querySelector('.desk-insert')?.textContent`)) ===
                label,
            `the ${label} template`,
        );

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1360, height: 900 });
    await page.navigate(login(app.config.ownerToken));
    await session(page, "built-in", "");
    await moduleState(page, "absent");
    await page.type({ selector: box }, draft);
    await page.evaluate(`
        const files = new DataTransfer();
        files.items.add(new File(["Notes"], "notes.txt", { type: "text/plain" }));
        document.querySelector('.composer').dispatchEvent(new DragEvent('drop', { dataTransfer: files, bubbles: true }));
    `);
    assert.ok(
        await page.waitFor({ selector: '.composer .files[aria-busy="false"] .chip:not(.failed)' }),
        await page.evaluate(`document.querySelector('.composer .chip')?.outerHTML`),
    );
    await session(page, "built-in", draft);
    await enable(true);
    await moduleState(page, "ready");
    await session(page, "built-in", draft);

    await layout(page, "desk");
    await template(page, "Brief");
    await session(page, "desk", draft);
    assert.equal(
        await page.evaluate(`
        const left = selector => document.querySelector(selector).getBoundingClientRect().left;
        return left('.desk-index') > left('.desk-feed');
    `),
        "true",
        "the session index moved to the right",
    );
    // A save in the real preferences form updates the mounted composer without a reload.
    await openLayout(page);
    await click(".appearance-sheet .ext-inspector-details > summary");
    const field = '[role="switch"][aria-label="Use a checklist"]';

    assert.ok(await page.waitFor({ selector: field }));
    await click(field);
    await clickNavigation(page, { label: "Save preferences" });
    await template(page, "Checklist");
    await page.press("Escape");

    // Find reveals a row the replacement has not drawn. Returning keeps the draft and file.
    await page.evaluate(
        `(await import('/store.js')).openSheet({ type: 'find', query: 'First proof' })`,
    );
    assert.ok(await page.waitFor({ selector: ".find-result" }));
    await click(".find-result");
    assert.ok(await page.waitFor({ selector: ".transcript .flash" }));
    await clickNavigation(page, { label: "Back to custom view" });
    await session(page, "desk", draft);
    await click(`[data-open="${second}"]`);
    assert.ok(await page.waitFor({ selector: `.desk-feed[data-session="${second}"]` }));
    await template(page, "Checklist");
    await session(page, "desk", "");
    await click(".desk-insert");
    await session(page, "desk", "Checklist");
    await click(send);
    assert.ok(await page.waitFor({ text: "echo: Checklist" }));
    assert.deepEqual(
        JSON.parse(
            await page.evaluate(
                `JSON.stringify([...document.querySelectorAll('.desk-feed p')].map(p => p.textContent))`,
            ),
        ),
        ["Checklist", "echo: Checklist"],
        "only one sent draft and one reply in the custom feed",
    );
    await session(page, "desk", "");
    await loadTools(app, second, "ui");
    await app.commands.submit(second, owner(app), {
        text: "Ask before editing",
        requestId: "proof-card",
    });
    assert.ok(
        await page.waitFor({ selector: ".transcript .surf-btn:enabled" }),
        "core reveals the waiting card",
    );
    assert.equal(
        await page.evaluate(
            `!!document.querySelector('.desk-insert') && !document.querySelector('.desk-feed')`,
        ),
        "true",
    );
    await click(".composer .stop-button");
    await until(async () => {
        const cards = (await app.harness.snapshot(SurfacesDoc, second, context))?.items ?? {};

        return Object.values(cards).some((card) => card.status === "cancelled");
    }, "Stop cancels the parked card");
    await click(`[data-open="${first}"]`);
    assert.ok(await page.waitFor({ selector: `.desk-feed[data-session="${first}"]` }));
    await session(page, "desk", draft);
    await page.reload();
    await template(page, "Checklist");
    await session(page, "desk", draft);

    // Another browser context for the same person: the setting travels, the layout and draft do not.
    const other = await browsers.open(2);

    await other.navigate(login(app.config.ownerToken));
    await moduleState(other, "ready");
    await session(other, "built-in", "");
    await layout(other, "desk");
    await template(other, "Checklist");
    await browsers.close(2);

    const answer = app.approvals.request(
        {
            id: "proof-review",
            conversationId: first,
            taskId: 1 as never,
            tool: "team",
            ownerOnly: true,
            subject,
            reason: "Allow once",
            createdAt: Date.now(),
        },
        context,
    );

    await session(page, "desk", draft, true);

    // In the same browser, an invitation to one session never loads the desk. A guest with
    // access to all sessions can choose it, but inherits no draft, preference or private review.
    const switchAccount = async (token: string) => {
        await page.navigate(login(token));
        await click('form[action="/login"] button');
    };

    await switchAccount(app.config.addUser("Reader", "guest", [String(first)]).token);
    await session(page, "built-in", "");
    await moduleState(page, "absent");
    await switchAccount(app.config.addUser("Editor", "guest").token);
    await moduleState(page, "ready");
    await session(page, "built-in", "");
    await layout(page, "desk");
    await template(page, "Brief");
    await session(page, "desk", "");
    await layout(page, "Built-in");
    await switchAccount(app.config.ownerToken);
    await page.setViewport(VIEWPORTS.mobile);
    await template(page, "Checklist");
    await session(page, "desk", draft, true);
    await click(".omit-main");
    await until(
        async () => (await page.evaluate(`!document.querySelector('.desk-frame')`)) === "true",
        "core workspace recovery",
    );
    await session(page, "fallback", draft, true);
    await page.navigate(`${base}/s/${first}?noext=1`);
    await moduleState(page, "off");
    await session(page, "built-in", draft, true);
    await page.navigate(`${base}/s/${first}?noext=0`);
    await template(page, "Checklist");
    await session(page, "desk", draft, true);
    await enable(false);
    await moduleState(page, "absent");
    await session(page, "built-in", draft, true);
    await enable(true);
    await template(page, "Checklist");
    await session(page, "desk", draft, true);
    await click(deny);
    await until(() => app.approvals.forConversation(first).length === 0, "the owner's decision");
    assert.deepEqual(await answer, { allow: false, by: owner(app).name, userId: owner(app).id });
    await layout(page, "Built-in");
    await session(page, "built-in", draft);
    await page.reload();
    await moduleState(page, "ready");
    // A device preview can still have the read-only review it saved before Deny. The first server view replaces it.
    await until(
        async () =>
            (await page.evaluate(`return (await import('/store.js')).viewSynced(${first})`)) ===
            "true",
        "the current session's approvals after reload",
    );
    await session(page, "built-in", draft);
    assert.deepEqual(
        page.logs().filter((entry) => entry.level === "error" && entry.text.startsWith("Uncaught")),
        [],
    );
});
