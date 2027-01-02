/** The real pickers, changed and restored in an owner's session. Only the contribution is a fixture. */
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
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const real = { skip: !findBrowser() && "no Chromium-based browser" };

after(cleanUp);

async function picker(t: TestContext, kind: "folder" | "model", component: string) {
    const data = join(root, kind);
    const dir = join(data, "extensions");
    const file = "picker-proof.ts";

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, file),
        `export default (_, web) => { web.client("picker-proof.js", { access: "owner" }); };`,
    );
    writeFileSync(
        join(dir, "picker-proof.js"),
        `
        export default function setup({ contribute, h }) {
            const button = (id, onClick) => h("button", { id, onClick }, id);
            let previous;
            contribute("screen:core:sheet:${kind}", {
                id: "picker", title: "Picker",
                component({ model, parts, actions }) {
                    if (model.id !== "${kind}" || !Object.isFrozen(model) ||
                        /secret-name|faux|provider|query|password|path/i.test(JSON.stringify(model))) {
                        throw new Error("unexpected picker model");
                    }
                    ${component}
                },
            });
        }`,
    );

    const model = scriptedModel((request) =>
        lastText(request).role !== "user" || lastText(request).text.includes("match ")
            ? fauxAssistantMessage("Ready")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file,
                          summary: "Change this picker",
                      }),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const app = await openApp(model, data, undefined, undefined, { newProfile: true });
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, `${kind}-tab`),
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
    const id = await newSession(app);

    if (kind === "model") {
        for (let i = 1; i <= 3; i++) {
            await say(app, id, `match ${i}`);
        }
    }

    const guest = app.config.addUser("Other driver", "guest").user;
    let writes = 0;

    server.prependListener("request", (request) => {
        if (
            request.method === "POST" &&
            ["/api/folder-favorites", `/api/c/${id}/configure`].includes(request.url ?? "")
        ) {
            writes++;
        }
    });
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);

    const see = async (condition: string) => {
        try {
            await until(
                async () => (await page.evaluate(`Boolean(${condition})`)) === "true",
                condition,
            );
        } catch (error) {
            t.diagnostic(await page.evaluate("document.body.innerText.slice(-800)"));
            t.diagnostic(
                await page.evaluate(
                    `JSON.stringify({ picker: document.querySelector('#proof')?.dataset, focus: document.activeElement?.className })`,
                ),
            );
            t.diagnostic(JSON.stringify(page.logs().slice(-4)));

            throw error;
        }
    };

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);

        // A keyboard activation is a trusted press on this button. It does not depend on where
        // the picker happens to be in its opening animation when the browser locates the target.
        if (selector.startsWith("#")) {
            await page.evaluate(`document.querySelector('${selector}').focus()`);
            await page.press("Enter");
        } else {
            await page.evaluate(`document.querySelector('${selector}').click()`);
        }
    };

    const apply = async () => {
        await see(
            `!document.querySelector('.sheet-host') && document.querySelector('.composer textarea:not(:disabled)')`,
        );
        await page.evaluate(`document.querySelector('.composer textarea').focus()`);
        await page.type(undefined, "Change the picker");
        await click(".send-button.ready");
        await click(".approval .primary");
        await until(() => !app.isBusy(id), "the owner accepted the contribution");
        await see(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    };

    const undo = async () => {
        await page.evaluate(
            `document.querySelector('.notice:not(.leaving):has(.notice-action)').click()`,
        );
        await until(() => !app.loader.enabled(file), "Undo restores the host picker");
        await see(`!document.querySelector('#proof')`);
    };

    const drive = async (driving: boolean) => {
        await app.collab.turns(id, driving ? owner(app) : guest, {
            action: driving ? "off" : "on",
        });
        await see(
            `Boolean((await import('/store.js')).store.state.view.turns?.on) === ${!driving}`,
        );
    };

    await page.setViewport({ width: 1120, height: 850, scale: 1, mobile: false });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('.composer textarea')`);
    await page.evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' })`);

    return { app, id, page, see, click, apply, undo, drive, writes: () => writes };
}

test(
    "folder parts keep keyboard navigation and only open the current authorized selection",
    real,
    async (t) => {
        const folder = join(work, "secret-name");

        mkdirSync(join(folder, "deeper"), { recursive: true });
        const { app, id, page, see, click, apply, undo, drive, writes } = await picker(
            t,
            "folder",
            `
        previous ??= model.entries[0]?.id;
        return [h("div", { id: "proof", "data-open": model.canOpen ? "yes" : "no", "data-up": String(model.canGoUp) },
            button("enter", () => actions.enter(model.entries[0]?.id)),
            button("old", () => actions.enter(previous)),
            button("up", () => actions.up()),
            button("star", () => actions.toggleFavorite(model.targetId)),
            button("open", () => actions.open(model.targetId)),
            button("raw", () => actions.open("/"))),
            h("div", { class: "fp-main" }, h(parts.Entries), h(parts.Places)), h(parts.Footer)];
    `,
        );

        const show = async () => {
            await page.evaluate(
                `(await import('/store.js')).openSheet({ type: 'cwd', mode: 'change' })`,
            );
            await see(
                `document.querySelector('#proof') && document.querySelector('.fp-list + .fp-places') && document.activeElement.matches('.fp-list') && document.querySelector('.fp-row')`,
            );
        };

        await apply();
        await show();
        await page.press("ArrowDown");
        await see(`document.querySelector('.fp-row[aria-selected=true]')`);
        await undo();
        await see(
            `document.activeElement.matches('.fp-list') && document.querySelector('.fp-places + .fp-list .fp-row[aria-selected=true]')`,
        );
        await page.press("Escape");
        await see(`!document.querySelector('.folder-sheet')`);
        await apply();
        await show();
        await see(`document.querySelector('#proof')?.dataset.up === 'true'`);
        await click("#enter");
        await see(`document.querySelector('.fp-row')?.innerText.includes('deeper')`);
        await click("#old");
        await click("#raw");
        await see(`document.querySelector('.fp-row')?.innerText.includes('deeper')`);
        await click("#up");
        await see(
            `document.querySelector('.fp-row[aria-selected=true]')?.innerText.includes('secret-name')`,
        );
        await drive(false);
        await see(`document.querySelector('#proof')?.dataset.open === 'no'`);
        await click("#open");
        await click("#star");
        assert.equal(writes(), 0);
        await drive(true);
        await see(`document.querySelector('#proof')?.dataset.open === 'yes'`);
        await click("#star");
        await until(
            async () => (await app.folderFavorites.list(owner(app))).includes(folder),
            "the host saved its favorite",
        );
        await click("#open");
        await see(`!document.querySelector('.folder-sheet')`);
        assert.equal((await app.agentState(id))?.cwd, folder);
        assert.equal(writes(), 2);
    },
);

test(
    "model parts keep the active option and reject hidden, untrusted and non-driver choices",
    real,
    async (t) => {
        const { app, id, page, see, click, apply, undo, drive, writes } = await picker(
            t,
            "model",
            `
        const next = model.models.find(row => !row.current);
        previous ??= next?.id;
        return [h("div", { id: "proof" },
            button("choose", () => actions.choose(next?.id, next?.levels[0])),
            button("old", () => actions.choose(previous)),
            button("invalid", () => actions.choose(next?.id, "invalid")),
            button("star", () => actions.toggleFavorite(next?.id))),
            ...model.models.map(row => h(parts["model:" + row.id], { key: row.id }))];
    `,
        );

        // The stock pickers expose the active choice while the filter retains focus.
        await page.setViewport({ width: 720, height: 450, scale: 1, mobile: false });
        await page.evaluate(
            `(await import("/store.js")).openSheet({ type: "find", query: "match" })`,
        );
        await see(`document.activeElement.matches(".find-input")`);
        await page.press("ArrowUp");
        await see(`document.querySelector(".find-result:last-child")?.classList.contains("on")`);
        const visible = await page.evaluate(`
            const input = document.activeElement;
            const row = document.getElementById(input.getAttribute("aria-activedescendant"));
            const rect = row?.getBoundingClientRect();
            const field = input.getBoundingClientRect();
            const body = input.closest(".sheet-body").getBoundingClientRect();

            return String(row?.matches(".find-result.on") && field.top >= body.top &&
                rect.top >= field.bottom && rect.bottom <= body.bottom);
        `);

        assert.equal(visible, "true");
        const jumpedMatch = await page.evaluate(
            `return document.querySelector(".find-result.on")?.id ?? ""`,
        );

        await page.press("Enter");
        await see(`!document.querySelector(".find-input")`);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "find" })`);
        await see(`document.activeElement.matches(".find-input")`);
        await see(`document.activeElement.value === "match" &&
            document.activeElement.getAttribute("aria-activedescendant") === ${JSON.stringify(jumpedMatch)}`);
        await page.evaluate(`document.querySelector(".find-clear")?.click()`);
        await see(
            `document.querySelector(".find-input")?.value === "" && document.activeElement.matches(".find-input")`,
        );
        await page.press("Escape");
        await see(`!document.querySelector(".find-input")`);
        await page.setViewport({ width: 1120, height: 850, scale: 1, mobile: false });
        await page.evaluate(`document.querySelector(".model-chip").focus();
            (await import("/store.js")).openSheet({ type: "model" });`);
        await see(`document.activeElement.matches(".model-menu [role=listbox]")`);
        await page.press("ArrowDown");
        await see(`document.getElementById(document.activeElement.getAttribute("aria-activedescendant"))
            ?.matches(".pop-menu-row.on[aria-selected=false]")`);
        await page.press("Escape");
        await see(`document.activeElement.matches(".model-chip")`);

        const show = async () => {
            await page.evaluate(
                `document.querySelector('.model-chip').focus(); (await import('/store.js')).openSheet({ type: 'model', query: 'faux' })`,
            );
            await see(
                `document.querySelector('#proof') && document.activeElement.matches('.pop-menu-search input')`,
            );
        };

        await apply();
        await show();
        await page.press("ArrowDown");
        const selected = await page.evaluate(
            `document.activeElement.getAttribute('aria-activedescendant')`,
        );

        assert.match(selected, /faux-2/);
        await undo();
        await see(
            `document.activeElement.getAttribute('aria-activedescendant') === '${selected}' && document.getElementById('${selected}').matches('.on')`,
        );
        await page.press("Escape");
        await see(
            `!document.querySelector('.model-menu') && document.activeElement.matches('.model-chip')`,
        );
        await apply();
        await show();
        await page.type({ selector: ".pop-menu-search input" }, "faux-1");
        await see(`document.querySelectorAll('.model-row-wrap').length === 1`);
        await click("#old");
        await page.type({ selector: ".pop-menu-search input" }, "faux");
        await see(`document.querySelectorAll('.model-row-wrap').length > 1`);
        await page.evaluate(`document.querySelector('#choose').click()`);
        await click("#invalid");
        await drive(false);
        await click("#choose");
        assert.equal(writes(), 0);
        await drive(true);
        await click("#star");
        await see(`document.querySelector('.model-row-star[aria-pressed=true]')`);
        await click("#choose");
        await see(`!document.querySelector('.model-menu')`);
        assert.equal((await app.agentState(id))?.model?.modelId, "faux-2");
        assert.equal(writes(), 1);
        await page.evaluate(
            `(await import('/store.js')).openSheet({ type: 'model', forDefault: true, id: 'default' })`,
        );
        await see(
            `document.querySelector('.model-menu[aria-label="Default model"]') && !document.querySelector('#proof')`,
        );
    },
);
