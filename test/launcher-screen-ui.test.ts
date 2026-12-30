/** A real launcher with a locally chosen results layout. Only the drop-in and the model are fixtures. */
import { cleanUp, lastText, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";

const target = "screen:core:panel:launcher";
const view = `export default function setup({ contribute, h }) {
    const headings = { action: "Go to", theme: "Change colors", session: "Jump to a session", widget: "Open a widget" };
    let first;
    contribute("${target}", {
        id: "jumps", title: "Group by destination",
        component({ model, parts, actions }) {
            first ??= model.results[0].id;
            if (!Object.isFrozen(model.results) || !model.results.every(Object.isFrozen) ||
                Object.keys(actions).sort().join() !== "choose,clear,close" ||
                Object.keys(parts).length !== model.results.length) throw Error("Unexpected contract");
            const groups = [];
            for (const [kind, label] of Object.entries(headings)) {
                const rows = model.results.filter(row => row.kind === kind).reverse();
                if (!rows.length) continue;
                groups.push(h("div", { role: "group", key: kind, "aria-label": label },
                    h("div", { class: "small muted", style: { padding: "8px 10px" } }, label),
                    rows.map(({ id }) => h("div", {
                        key: id, "data-row": id,
                        onClickCapture(event) {
                            event.stopPropagation();
                            actions.choose(id);
                        },
                    }, h(parts["result:" + id])))));
            }
            return h("div", { id: "jumps", "data-model": JSON.stringify(model) }, groups);
        },
    });
}`;
const input = ".launcher-input input";
const box = ".composer textarea";
const active = ".launcher-item.on";
const reset = '[aria-label="Reset Launcher view"]';
const shots = process.env.POCKET_SHOTS;

after(cleanUp);

test("the launcher keeps its field, authority and recovery while the results move", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser");

        return;
    }

    const folder = join(root, "data", "extensions");
    const edit = (source: string) => writeFileSync(join(folder, "jumps.js"), source);

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "jumps.ts"),
        `export default (_, web) => { web.client("jumps.js", { access: "owner" }); };`,
    );
    edit(view);
    const model = scriptedModel((request) =>
        lastText(request).role !== "user"
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: "jumps.ts",
                          summary: "Group launcher results by destination",
                      }),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const { app, page, id, base, see, type } = await screenBrowser(t, model);
    const read = (selector: string) => `document.querySelector('${selector}')`;

    const press = async (selector: string) => {
        await see(read(selector));
        await page.evaluate(`${read(selector)}.focus()`);
        await page.press("Enter");
    };

    const launch = async () => {
        const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await see(read("#jumps"));
    };

    const check = async (name: string) => {
        const data = await page.evaluate(`${read("#jumps")}.dataset.model`);
        const facts = JSON.parse(data);

        assert.deepEqual(Object.keys(facts).sort(), [
            "activeId",
            "conversationId",
            "id",
            "kind",
            "module",
            "results",
            "title",
        ]);
        assert.equal(facts.kind, "panel");
        assert.equal(facts.id, "launcher");
        assert.doesNotMatch(data, /cedar|brief|project|draft|private|session:|action:|\/|@/i);

        for (const [i, row] of facts.results.entries()) {
            assert.deepEqual(Object.keys(row).sort(), ["id", "kind", "position"]);
            assert.equal(row.position, i + 1);
        }

        await see(`${read(input)}.getAttribute('aria-activedescendant') === ${read(active)}.id`);
        await see(
            `${read(".launcher-list")}.scrollWidth <= ${read(".launcher-list")}.clientWidth + 1`,
        );
        await see(
            `document.querySelectorAll('#jumps [role=option]').length === ${facts.results.length}`,
        );

        if (shots) {
            mkdirSync(shots, { recursive: true });
            await page.evaluate(
                `await Promise.all(${read(".launcher")}.getAnimations().map(a => a.finished))`,
            );
            writeFileSync(join(shots, `${name}.jpg`), (await page.screenshot()).data, "base64");
        }
    };

    const other = await newSession(app);

    await app.commands.updateSession(other, owner(app), { title: "Cedar brief" });
    await app.commands.updateSession(await newSession(app), owner(app), {
        title: "Cedar sketches",
    });
    await app.commands.updateSession(id, owner(app), { title: "Cedar notes" });
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await type(box, "Change my launcher");
    await press(".send-button.ready");
    await see(`${read(".approval")}?.innerText.includes('Turn on jumps.ts?')`);
    await press(".approval .primary");
    await until(() => !app.isBusy(id), "the owner's choice");
    await see(`${read(".notice-action")}?.innerText === 'Undo'`);
    await type(box, "private draft");
    await launch();
    await see(`document.activeElement === ${read(input)}`);
    await see(`${read("#jumps [role=group]")}.ariaLabel === 'Go to'`);
    await check("wide");
    await type(input, "@Cedar");
    await page.evaluate(`window.field = ${read(input)}`);
    await see(`document.querySelectorAll('#jumps [role=option]').length === 3`);
    await check("sessions");
    // The highest-ranked match is now last. Arrows must wrap in the rendered order, not rank order.
    const options = `Array.from(document.querySelectorAll('#jumps [role=option]'))`;

    await see(`${options}.at(-1) === ${read(active)}`);
    await page.press("ArrowDown");
    await see(`${options}[0] === ${read(active)} && document.activeElement === field`);
    await page.press("ArrowDown");
    await see(`${options}[1] === ${read(active)}`);
    await type(input, ">Providers");
    await see(`${read(active)}?.ariaLabel.startsWith('Providers') && !${read("#jumps")}`);
    await see(read(reset));
    await type(input, "@not-a-real-session");
    await see(
        `${read(".launcher-empty")} && !${read("#jumps")} && !field.hasAttribute('aria-activedescendant')`,
    );
    await press(".launcher-empty button");
    await see(`${read("#jumps")} && !field.value && field === document.activeElement`);
    await page.press("Escape");
    await see(`!${read(".launcher")} && ${read(box)}.value === 'private draft'`);

    await page.setViewport(VIEWPORTS.mobile);
    await launch();
    await see(`document.activeElement === ${read(".launcher")}`);
    await see(`!${read(input)}.value`);
    await type(input, ">Find in this session");
    await check("narrow");
    await page.evaluate(`${read(active)}.click()`);
    await see(`${read(input)}?.value === '>Find in this session' && !${read(".find-input")}`);
    assert.equal((await page.click({ selector: active })).covered, undefined);
    await see(read(".find-input"));
    await page.press("Escape");
    await see(`!${read(".sheet-host")} && !${read(".launcher")}`);

    // A previous search's real id, followed by a second action on the same trusted click.
    edit(
        view
            .replace("actions.choose(id);", "actions.choose(first); actions.clear();")
            .replace("Go to", "Old id"),
    );
    await launch();
    await see(read('#jumps [aria-label="Old id"]'));
    await type(input, ">Find in this session");
    await page.evaluate(`window.field = ${read(input)}`);
    await page.click({ selector: active });
    await see(
        `field === document.activeElement && field.value === '>Find in this session' && !${read(".find-input")}`,
    );

    // A broken live edit cannot lose the search or the selected option. Reset works even after recovery.
    edit(view.replace("}, groups);", "}, []);"));
    await see(
        `!${read("#jumps")} && ${read(active)}?.ariaLabel.startsWith('Find in this session')`,
    );
    await see(`field === document.activeElement && field.value === '>Find in this session'`);
    edit(view);
    await see(read("#jumps"));
    await type(input, "@Cedar brief");
    await see(`${read(active)}?.ariaLabel.startsWith('Cedar brief')`);
    await page.evaluate(`${read(reset)}.click()`);
    await see(`${read(reset)} && ${read("#jumps")} && field === document.activeElement`);
    await press(reset);
    await see(
        `!${read(reset)} && !${read("#jumps")} && field === ${read(input)} && field.value === '@Cedar brief'`,
    );
    await see(
        `document.activeElement === ${read(".launcher")} || document.activeElement === field`,
    );
    await page.press("Enter");
    await see(`location.pathname === '/s/${other}' && !${read(".launcher")}`);
    assert.deepEqual(
        page
            .logs()
            .filter(({ level, text }) => level === "error" && !text.includes("ext:jumps:jumps")),
        [],
    );
});
