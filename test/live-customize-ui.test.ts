/** One conversation, 3 browsers. Only the model is scripted: the tools, owner tap and live loader are real. */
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
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const dropIns = join(root, "data", "extensions");
const path = join(dropIns, "desk", "index.js");
const module = `/** A quieter desk. */
export default function (_host, web) {
    web.client("desk", { access: "owner" });
}`;
const client = `export default function ({ view, h }) {
    view({ slot: "topbar", id: "title", title: "Title and Find",
        component: ({ parts, actions }) => [h(parts.Title),
            h("button", { class: "button desk-find", onClick: actions.find }, "Find")],
    });
    view({ slot: "composer", id: "box", title: "Simple box",
        component: ({ parts }) => [h(parts.Editor), h(parts.Delivery)],
    });
}`;
const theme = "Use the Lantern theme in this browser.";
const make = "Give me a simpler message box and a Find button by the title.";
const use = "Use that layout now.";
const edit = "Call the button Search instead.";
const undo = "Undo that.";
const disable = "Turn off that whole transformation.";
const apply = () =>
    fauxToolCall("apply_customization", {
        kind: "extension",
        file: "desk.ts",
        summary: "Simplify the message box and put Find beside the title.",
    });

// Preserve exactly what the agent's read returned, not a fresh copy of the fixture on Undo.
let saved = "";
let pending: ReturnType<typeof fauxToolCall>[] = [];
let problem = "";
const model = scriptedModel((request) => {
    const last = request.messages.findLast((message) => message.role !== "system");
    const { text } = lastText(request as never);

    if (last?.role === "user") {
        if (text.endsWith(theme)) {
            pending = [
                fauxToolCall("apply_customization", {
                    kind: "theme",
                    id: "lantern",
                    summary: "Use Lantern and its warm colors.",
                }),
            ];
        } else if (text.endsWith(make)) {
            pending = [
                fauxToolCall("write", { path: join(dropIns, "desk.ts"), content: module }),
                fauxToolCall("write", { path, content: client }),
                apply(),
            ];
        } else if (text.endsWith(use)) {
            pending = [apply()];
        } else if (text.endsWith(edit)) {
            pending = [
                fauxToolCall("read", { path }),
                fauxToolCall("edit", {
                    path,
                    edits: [{ oldText: '"Find"', newText: '"Search"' }],
                }),
            ];
        } else if (text.endsWith(disable)) {
            pending = [
                fauxToolCall("apply_customization", {
                    kind: "extensions",
                    action: "disable",
                    members: ["desk.ts", "loose.ts"],
                }),
            ];
        } else if (text.endsWith(undo) && saved) {
            pending = [fauxToolCall("write", { path, content: saved })];
        } else {
            problem = `Unexpected request: ${text}`;
        }
    } else if (last?.role === "toolResult") {
        if (last.isError) {
            problem = `${last.toolName}: ${text}`;
        } else if (last.toolName === "read") {
            saved = text;
        }
    }

    const next = pending.shift();

    return next && !problem
        ? fauxAssistantMessage([next], { stopReason: "toolUse" })
        : fauxAssistantMessage(problem || text);
});

const box = ".composer textarea";
const choices = async (page: BrowserPage) =>
    JSON.parse(
        await page.evaluate(`JSON.stringify((await import('/view-choices.js')).viewChoices())`),
    );
const see = (page: BrowserPage, expression: string) =>
    until(
        async () => {
            assert.equal(problem, "");

            return (await page.evaluate(`Boolean(${expression})`)) === "true";
        },
        expression,
        15_000,
    );

const shot = async (page: BrowserPage, name: string) => {
    const folder = process.env.POCKET_SHOTS;

    if (folder) {
        // Do not capture a reply moving over the activity group as it folds.
        await page.evaluate(`
            const frame = () => new Promise(requestAnimationFrame);
            await frame();
            await Promise.allSettled(document.querySelector('.transcript')
                .getAnimations({ subtree: true })
                .filter((animation) => Number.isFinite(animation.effect.getComputedTiming().endTime))
                .map((animation) => animation.finished));
            await frame();
        `);
        const notices = await page.evaluate(
            `JSON.stringify([...document.querySelectorAll('.notice-text')].map((row) => row.textContent.trim()))`,
        );

        console.info(`${name} notices: ${notices}`);
        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, `live-${name}.jpg`),
            Buffer.from((await page.screenshot()).data, "base64"),
        );
    }
};

after(cleanUp);

test("the owner can change this browser in the open conversation, undo, and edit live", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "loose.ts"), `export default () => ({ name: "loose" });`);
    const app = await openApp(model, undefined, undefined, undefined, { newProfile: true });
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "live-ui"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await app.setOnboarding(owner(app), "done");
    app.loader.watch();
    const id = await newSession(app);
    const guest = app.config.addUser("Alex", "guest");

    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;

    const signIn = async (index: number, token: string) => {
        const page = await browsers.open(index, { viewport: VIEWPORTS.mobile });

        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
        await see(page, `document.querySelector('${box}')`);
        // Catch a detour even if it closes before the next assertion. A fresh page loses these marks.
        await page.evaluate(`
            window.stayed = true;
            window.reviews = new Set();
            (await import('/store.js')).store.subscribe(({ conversationId, sheet, view }) => {
                window.stayed &&= !sheet && conversationId === ${id};
                for (const card of view.approvals) window.reviews.add(card.id);
            });
        `);

        return page;
    };

    const other = await signIn(1, app.config.ownerToken);
    const visitor = await signIn(2, guest.token);
    const page = await signIn(3, app.config.ownerToken);

    const send = async (text: string) => {
        await page.type({ selector: box }, text);
        await see(page, `document.querySelector('.send-button.ready')`);
        await page.click({ selector: ".send-button.ready" });
    };

    const draft = (on: BrowserPage) => on.evaluate(`document.querySelector('${box}').value`);
    const notice = ".notice:not([hidden]):not(.leaving):has(.notice-action)";

    const undoNotice = async (picture: string) => {
        await see(page, `document.querySelector('${notice} .notice-action')?.innerText === 'Undo'`);

        await shot(page, picture);

        assert.equal((await page.click({ selector: notice })).covered, undefined);
    };

    const prompt = async (message: string) => {
        await send(message);
        await see(
            page,
            `document.querySelector('.approval')?.innerText.includes('Turn on desk.ts?')`,
        );
        assert.equal(app.loader.enabled("desk.ts"), false);
        assert.deepEqual(await choices(page), {});
    };

    const answer = async (label: string) => {
        assert.equal((await page.click({ label })).covered, undefined);
        await see(page, `!document.querySelector('.approval')`);
        await until(() => !app.isBusy(id), "the tool result and reply");
        assert.equal(problem, "");
    };

    const shows = (label: string) =>
        see(page, `document.querySelector('.desk-find')?.innerText === '${label}'`);

    await other.type({ selector: box }, "Another device's draft");
    await visitor.type({ selector: box }, "Alex's draft");
    // A theme changes both layout and colors, only where requested. It needs no code approval.
    const look = `document.documentElement.dataset.theme + ':' + document.documentElement.dataset.colors`;
    const original = await page.evaluate(look);

    await send(theme);
    await see(page, `${look} === 'lantern:lantern'`);
    await until(() => !app.isBusy(id), "the theme reply");
    assert.equal(await page.evaluate("window.reviews.size"), "0");
    assert.equal(await other.evaluate(look), original);
    assert.equal(await visitor.evaluate(look), original);
    await undoNotice("theme");
    await see(page, `${look} === ${JSON.stringify(original)}`);
    assert.equal(await other.evaluate(look), original);
    assert.equal(await visitor.evaluate(look), original);

    await prompt(make);
    await see(visitor, `document.body.innerText.includes(${JSON.stringify(make)})`);
    assert.equal(await visitor.evaluate(`document.querySelector('.approval') === null`), "true");
    const [review] = app.approvals.forConversation(id);

    assert.ok(review?.ownerOnly);
    const refused = await fetch(`${base}/api/approvals/${encodeURIComponent(review.id)}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${guest.token}`,
            "content-type": "application/json",
            "x-pocket": "1",
        },
        body: JSON.stringify({ source: "app", allow: true, customization: true }),
    });

    assert.equal(refused.status, 403);
    assert.equal(app.loader.enabled("desk.ts"), false);
    await shot(page, "permission");
    await answer("Decline");
    assert.equal(app.loader.enabled("desk.ts"), false);
    assert.deepEqual(await choices(page), {});

    await prompt(use);
    await page.type({ selector: box }, "Keep this draft");
    await answer("Turn on");
    await shows("Find");
    assert.deepEqual(await choices(page), { topbar: "ext:desk:title", composer: "ext:desk:box" });
    assert.equal(await draft(page), "Keep this draft");
    await undoNotice("phone");
    await until(() => !app.loader.enabled("desk.ts"), "fresh Undo to turn the module off");
    await see(page, `!document.querySelector('.desk-find')`);
    assert.deepEqual(await choices(page), {});
    assert.equal(await draft(page), "Keep this draft");

    // Trust it again. Only a read and an edit follow, then a write of the saved source. No new tap.
    await prompt(use);
    await answer("Turn on");
    await shows("Find");
    await see(
        other,
        `(await import('/extension-ui.js')).browserModuleState('desk')?.status === 'ready'`,
    );
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    await send(edit);
    await shows("Search");
    assert.equal(saved, client);
    await until(() => !app.isBusy(id), "the edit to finish");
    await shot(page, "wide");
    await send(undo);
    await shows("Find");
    await until(() => !app.isBusy(id), "the restore to finish");
    assert.equal(readFileSync(path, "utf8"), saved);
    await shot(page, "restored");
    assert.equal(app.loader.enabled("desk.ts"), true);
    assert.equal(app.loader.enabled("loose.ts"), false);
    assert.equal(await page.evaluate("window.reviews.size"), "3", "no approval on edit or restore");
    assert.equal(await visitor.evaluate("window.reviews.size"), "0");
    assert.deepEqual(
        app.sessions(owner(app)).map((session) => session.id),
        [Number(id)],
    );
    assert.equal(await draft(other), "Another device's draft");
    assert.equal(await draft(visitor), "Alex's draft");

    for (const on of [other, visitor]) {
        assert.deepEqual(await choices(on), {});
        assert.equal(await on.evaluate(`document.querySelector('.desk-find') === null`), "true");
    }

    // Older installs can be reviewed together without switching to Installed or changing view choices.
    await page.setViewport(VIEWPORTS.mobile);
    await app.setExtensionEnabled(owner(app), "loose.ts", true);
    const before = await choices(page);

    await send(disable);
    await see(
        page,
        `document.querySelector('.approval')?.innerText.includes('Turn off 2 extensions?')`,
    );
    await see(
        page,
        `document.querySelector('.approval .cmd')?.innerText.includes('desk.ts') && document.querySelector('.approval .cmd').innerText.includes('loose.ts')`,
    );
    await see(
        page,
        `document.documentElement.scrollWidth <= innerWidth && document.querySelectorAll('.approval .primary').length === 1`,
    );
    await shot(page, "turn-off");
    await answer("Turn off");
    await see(page, `!document.querySelector('.desk-find')`);
    assert.ok(!app.loader.enabled("desk.ts") && !app.loader.enabled("loose.ts"));
    await see(
        page,
        `document.querySelector('${notice}')?.innerText.includes('2 extensions are off')`,
    );
    await undoNotice("turn-off-undo");
    await shows("Find");
    assert.ok(app.loader.enabled("desk.ts") && app.loader.enabled("loose.ts"));
    assert.deepEqual(await choices(page), before);
    assert.equal(await page.evaluate("window.reviews.size"), "4");
    assert.equal(await visitor.evaluate("window.reviews.size"), "0");
    assert.equal(await draft(other), "Another device's draft");
    assert.equal(await draft(visitor), "Alex's draft");

    for (const on of [page, other, visitor]) {
        assert.equal(
            await on.evaluate(
                `window.stayed && location.pathname === '/s/${id}' && !document.querySelector('.sheet-host, .approval')`,
            ),
            "true",
        );
        assert.deepEqual(
            on.logs().filter(({ level }) => level === "error"),
            [],
        );
    }
});
