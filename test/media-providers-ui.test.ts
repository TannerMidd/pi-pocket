/** The real tool, list, viewers, guard, save and undo. Only the model and the pages are fixtures. */
import {
    cleanUp,
    lastText,
    loopback,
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
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const points = [
    "artifacts",
    "artifact-card",
    "artifact-viewer",
    "widgets",
    "widget-card",
    "widget-panel",
];
const dropIn = `export default function setup(pocket) {
    const { h } = pocket;
    const mark = (id, text, onClick) => h("button", { class: "small-" + id, onClick }, text);
    window.mediaProbe = { models: {}, service: () => pocket.use("core:media") };
    for (const id of ${JSON.stringify(points)}) {
        pocket.contribute("core:" + id, { id, title: "Compact " + id, component({ model, actions, parts, BuiltIn }) {
            const test = window.mediaProbe;
            test.models[id] = model;
            if (id === "artifact-card") return h("div", { class: "small-artifact-card" }, model.title, parts.Run && h(parts.Run));
            if (id === "widget-card") return mark(id, model.name, actions.open);
            if (id === "widget-panel") {
                if (model.part !== "bar") return h(BuiltIn);
                return h("span", { class: "small-widget-panel" }, "Panel", h(parts.More));
            }
            if (id === "artifact-viewer") {
                test.viewer = actions;
                // Forget Close: the guard must put the real viewer controls back.
                if (test.omitClose) return "No exit";
                return h("span", { class: "small-artifact-viewer" }, model.title, h(parts.Close));
            }
            const row = model.items[0];
            if (!row) return h(BuiltIn);
            if (id === "artifacts") {
                test.open = actions.open;
                return mark(id, row.title, () => actions.open(row.key));
            }
            return h("div", null, parts.Enable && h(parts.Enable), mark(id, row.name, () => actions.open(row.id)));
        }});
    }
}`;

const see = (page: BrowserPage, expression: string) =>
    until(
        async () => (await page.evaluate(`Boolean(${expression})`)) === "true",
        expression,
        20000,
    );
const shown = (page: BrowserPage, selector: string) =>
    see(page, `document.querySelector(${JSON.stringify(selector)})`);

const click = async (page: BrowserPage, selector: string) => {
    await shown(page, selector);
    assert.equal((await page.click({ selector })).covered, undefined, selector);
};

after(cleanUp);

test("media providers change in chat; the frames and private state stay in core", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "compact.ts"),
        `export default (_, web) => { web.client("compact.js", { access: "owner" }); };`,
    );
    writeFileSync(join(folder, "compact.js"), dropIn);
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);
        const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
            fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" });

        if (role !== "user") {
            return fauxAssistantMessage("Done.");
        }

        if (text.includes("clock")) {
            return call("widget", {
                action: "make",
                name: "Field clock",
                html: "<p>Never in the model</p>",
            });
        }

        if (text.includes("tide")) {
            return call("artifact", {
                inline: true,
                id: "tide",
                title: "Tide table",
                content: "<p>Never in the model</p>",
            });
        }

        return call("apply_customization", {
            kind: "extension",
            file: "compact.ts",
            summary: "Show compact media controls",
        });
    });
    const app = await openApp(model, undefined, undefined, undefined, { newProfile: true });
    const turn = (file: string, enabled: boolean) =>
        app.setExtensionEnabled(owner(app), `${file}.ts`, enabled);
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const tabs = new Browsers({
        dataDir: join(root, "media"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await tabs.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });

    await app.setOnboarding(owner(app), "done");

    for (const name of ["artifacts", "things", "compact"]) {
        await turn(name, true);
    }

    const id = await newSession(app);

    await say(app, id, "Make a tide table");
    await say(app, id, "Make a clock");
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;

    const login = async (index: number, token: string, safe = false) => {
        const page = await tabs.open(index, {
            viewport: index === 1 ? VIEWPORTS.desktop : VIEWPORTS.mobile,
        });
        const next = encodeURIComponent(`/s/${id}${safe ? "?noext=1" : ""}`);

        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=${next}`);
        await see(page, `(await import('/store.js')).store.state.view.artifacts?.length === 1`);

        return page;
    };

    const page = await login(1, app.config.ownerToken);
    const choices = async () =>
        JSON.parse(
            await page.evaluate(`JSON.stringify((await import('/view-choices.js')).viewChoices())`),
        );

    const apply = async (message: string) => {
        await page.type({ selector: ".composer textarea" }, message);
        await click(page, ".send-button.ready");
        await shown(page, ".small-widget-panel");
        await until(() => !app.isBusy(id), "layout applied");
    };

    const close = async () => {
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await see(page, `!document.querySelector('.sheet, .viewer')`);
    };

    const sameWidget = () =>
        see(
            page,
            `window.held === document.querySelector('.widget-frame') && window.loads === 0 && location.pathname === '/s/${id}'`,
        );

    await shown(page, ".inline-artifact .rich-run");
    await click(page, ".widget-open");
    await shown(page, ".widget-box .widget-tab");
    await shown(page, ".widget-box [data-ready]");
    await see(
        page,
        `window.mediaProbe && (await import('/keys.js')).actionText('core:next-widget') === 'Alt+W'`,
    );
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
    await page.evaluate(`
        window.held = document.querySelector('.widget-frame');
        window.loads = 0;
        window.held.addEventListener('load', () => window.loads++);
    `);
    await apply("Make my media controls more compact");
    await shown(page, ".small-artifact-card");
    await shown(page, ".small-widget-card");
    assert.deepEqual(
        await choices(),
        Object.fromEntries(points.map((key) => [`core:${key}`, `ext:compact:${key}`])),
    );
    await sameWidget();
    // A later change must win over the first request's Undo.
    await page.evaluate(
        `(await import('/view-choices.js')).setViewChoice('core:widgets', 'ext:later:list')`,
    );
    await click(page, ".notice:not([hidden]):not(.leaving):has(.notice-action)");
    await shown(page, ".widget-box .widget-tab");
    assert.deepEqual(await choices(), { "core:widgets": "ext:later:list" });
    await sameWidget();
    await apply("Use compact controls again");
    // A replacement with no tabs still has the app's focus target for Alt+W.
    await page.evaluate(
        `document.querySelector('.composer textarea').focus(); mediaProbe.service().nextWidget()`,
    );
    await see(page, `document.activeElement.matches('.small-widget-panel [aria-label=More]')`);
    await page.evaluate(`mediaProbe.service().nextWidget()`);
    await see(page, `document.activeElement.matches('.composer textarea')`);

    await turn("things", false);
    await turn("artifacts", false);
    await see(
        page,
        `mediaProbe.models['artifact-card'].available === false && mediaProbe.models['widget-card'].available === false`,
    );
    await page.evaluate(`mediaProbe.service().open('widgets')`);
    await shown(page, ".small-widgets");
    assert.equal(await page.evaluate(`mediaProbe.models.widgets.available`), "false");
    await close();
    await page.evaluate(`(await import('/commands.js')).parseCommand('/artifacts').command.run()`);
    await shown(page, ".small-artifacts");
    await page.evaluate(`mediaProbe.open('another-session')`);
    // The lists above can open just after the click on Send: then the app holds the next click back (`tooSoon`).
    await new Promise((done) => setTimeout(done, 400));
    await click(page, ".small-artifacts");
    await shown(page, ".small-artifact-viewer");
    await shown(page, ".viewer iframe");
    await page.evaluate(`
        window.viewer = document.querySelector('.viewer iframe');
        mediaProbe.viewer.show(9999);
        mediaProbe.omitClose = true;
        (await import('/store.js')).store.set({});
    `);
    await shown(page, ".viewer-actions");
    await see(
        page,
        `(await import('/views.js')).viewOptions('core:artifact-viewer').some(row => row.module === 'compact' && row.failed)`,
    );
    const sameViewer = () =>
        see(
            page,
            `window.viewer === document.querySelector('.viewer iframe') && new URL(viewer.src).pathname.endsWith('/tide/1') && !viewer.sandbox.contains('allow-same-origin')`,
        );

    await sameViewer();
    assert.doesNotMatch(
        await page.evaluate(`JSON.stringify(mediaProbe.models)`),
        /Never in the model|accessToken|<p>|\/a\/|sharedState/,
    );
    await turn("pocket-artifact-views", false);
    await see(
        page,
        `document.querySelector('.viewer-close') && !document.querySelector('.viewer-actions')`,
    );
    await sameViewer();
    await shown(page, ".small-widget-panel");
    await close();
    await turn("compact", false);
    await shown(page, ".widget-box .widget-tab");
    await turn("pocket-widget-views", false);
    await see(page, `!(await import('/keys.js')).actionRow('core:next-widget')`);
    await sameWidget();
    await page.evaluate(`(await import('/store.js')).openSheet({ type: 'widgets' })`);
    await shown(page, "[data-sheet=widgets] .dialog-row");
    await close();
    await turn("pocket-artifact-views", true);
    await page.evaluate(`(await import('/store.js')).openSheet({ type: 'all-artifacts' })`);
    await click(page, ".overview-row");
    await shown(page, ".viewer iframe");
    await sameWidget();

    // The phone sees only authorized saved work, even with every extension blocked in this tab.
    const phone = await login(2, app.config.addUser("River", "viewer").token, true);

    await see(phone, `(await import('/safe-mode.js')).safeMode()`);
    await phone.evaluate(`(await import('/store.js')).openSheet({ type: 'artifacts' })`);
    // The bottom sheet slides in. Do not aim at a coordinate that is moving.
    const row = "[data-sheet=artifacts] .dialog-row";

    await shown(phone, row);
    await phone
        .evaluate(
            `
        const first = document.querySelector('${row}');
        first.click();
        return String((await import('/store.js')).store.state.sheet?.type);
    `,
        )
        .then((value) => assert.equal(value, "viewer"));
    await shown(phone, ".viewer iframe");
    assert.equal(
        await phone.evaluate(`!!document.querySelector('.viewer-actions, .viewer .danger')`),
        "false",
    );
    assert.equal(
        await phone.evaluate(`document.documentElement.scrollWidth <= innerWidth`),
        "true",
    );
    await shown(phone, ".viewer-close");
    await phone.evaluate(`document.querySelector('.viewer-close').click()`);
    await see(phone, `!document.querySelector('.viewer')`);
    assert.deepEqual(
        phone.logs().filter(({ level }) => level === "error"),
        [],
    );
});
