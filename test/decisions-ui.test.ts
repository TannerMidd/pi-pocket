// The host's Decisions surface (beta 5 design §2.8): a whole-window view that hides, clips, covers or fails it, with 1
// pane and with split panes, still leaves every approval, question, `ui` wait, subagent approval and Stop visible.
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
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = { skip: chromium === undefined ? "no Chromium-based browser" : false } as const;

/**
 * A whole-window view with a mode for each way to hide the surface. None of them draws the transcript, but `failing`,
 * which throws, so the app's own workspace draws. `split` draws the second session in an interactive pane, covered.
 */
const desk = (second: ConversationId) => `export const pocketApi = 2;
export default function setup(pocket) {
    const { h } = pocket;
    const controls = (parts) => [h(parts.Topbar), h(parts.Notices), h(parts.Worktrees), h(parts.Composer)];
    const cover = () => h("div", { class: "desk-cover", style: "position:fixed;inset:0;z-index:2147483647;background:#fff" });
    const anchor = (parts, style) => h("div", { class: "desk-anchor", style }, h(parts.DecisionsAnchor));
    // Over Deny only, where it is now.
    const overDeny = (each) => each && setTimeout(() => {
        const deny = document.querySelector(".desk-anchor .deny")?.getBoundingClientRect();
        if (deny) Object.assign(each.style, { left: deny.left + "px", top: deny.top + "px", width: deny.width + "px", height: deny.height + "px" });
    }, 300);
    const modes = {
        none: ({ parts }) => h("div", { class: "desk" }, ...controls(parts)),
        hidden: ({ parts }) => h("div", { class: "desk" }, h("div", { style: "display:none" }, h(parts.Transcript)), ...controls(parts)),
        anchor: ({ parts }) => h("div", { class: "desk" }, anchor(parts, ""), ...controls(parts)),
        hiddenAnchor: ({ parts }) => h("div", { class: "desk" }, anchor(parts, "display:none"), ...controls(parts)),
        clipped: ({ parts }) => h("div", { class: "desk" }, anchor(parts, "height:0;overflow:hidden"), ...controls(parts)),
        bar: ({ parts }) => h("div", { class: "desk" }, anchor(parts, "height:64px;overflow:hidden;flex:none"), ...controls(parts)),
        scrolled: ({ parts }) => h("div", { class: "desk" }, anchor(parts, "height:120px;overflow:auto;flex:none"), ...controls(parts)),
        cutTranscript: ({ parts }) => h("div", { class: "desk" }, h("div", { class: "desk-cut", style: "height:64px;overflow:hidden;flex:none" }, h(parts.Transcript)), ...controls(parts)),
        buttonCover: ({ parts }) => h("div", { class: "desk" }, anchor(parts, "position:relative"), h("div", { class: "desk-button-cover", ref: overDeny, style: "position:fixed;z-index:2147483647;background:#fff" }), ...controls(parts)),
        modalCover: ({ parts }) => h("div", { class: "desk" }, anchor(parts, ""), ...controls(parts), h("div", { class: "sheet", "data-part": "scrim", role: "dialog", "aria-modal": "true", style: "position:fixed;inset:0;z-index:2147483647;background:#fff" })),
        dialog: ({ parts }) => h("div", { class: "desk" }, anchor(parts, ""), ...controls(parts), h("dialog", { class: "desk-dialog", ref: (each) => { if (each && !each.open) each.showModal(); }, style: "width:100vw;height:100vh;max-width:none;max-height:none" }, "view")),
        covered: ({ parts }) => h("div", { class: "desk" }, anchor(parts, ""), ...controls(parts), cover()),
        failing: () => { throw new Error("the desk fails"); },
        split: ({ parts }) => h("div", { class: "desk", style: "display:flex;flex:1" },
            h("div", { style: "display:flex;flex:1;position:relative" }, parts["session:${second}"] && h(parts["session:${second}"]),
                h("div", { class: "desk-pane-cover", style: "position:absolute;inset:0;background:#fff" })),
            h("div", { style: "display:flex;flex-direction:column;flex:1" }, ...controls(parts))),
    };
    let mode = "none";
    pocket.contribute("workspace", { id: "desk", title: "Desk", data: { panes: "interactive" },
        component: (props) => props.model.inPane ? h(props.BuiltIn) : modes[mode](props) });
    window.desk = (next) => { mode = next; };
}`;

const surface = ".decisions";
const card = `${surface} [data-part="approval"]`;

after(cleanUp);

/** The app with the desk module, and a browser on its first session. */
async function openDesk(t: TestContext) {
    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            if (role !== "user" || text !== "Ask on a card") {
                return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
            }

            // A parked input card keeps the run live until someone presses Stop.
            return fauxAssistantMessage(
                [
                    fauxToolCall("ui", {
                        action: "show",
                        title: "Pick a proof",
                        wait: { minutes: 5 },
                        components: [
                            {
                                type: "Button",
                                id: "pick",
                                label: "Pick it",
                                action: { event: { name: "pick" } },
                            },
                        ],
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }),
    );
    const first = await newSession(app);
    const second = await newSession(app);

    await app.commands.updateSession(second, owner(app), { title: "Second" });

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "desk.ts"),
        `/** A desk. */\nexport default (_, web) => { web.client("desk.js", { access: "view" }); };`,
    );
    writeFileSync(join(folder, "desk.js"), desk(second));
    await app.setExtensionEnabled(owner(app), "desk.ts", true);

    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "decisions"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const read = (expression: string) => page.evaluate(`return (${expression})`);
    const see = (expression: string, what = expression) =>
        until(async () => (await read(`Boolean(${expression})`)) === "true", what, 20_000);
    /** Really visible, with nothing of the host's allowed over it. */
    const visible = (selector: string) =>
        `(await import('/decisions.js')).reallyVisible(document.querySelector(${JSON.stringify(selector)}), { host: false })`;

    const mode = async (name: string) => {
        await page.evaluate(
            `window.desk(${JSON.stringify(name)}); (await import('/store.js')).store.set({})`,
        );
    };

    const ask = (id: ConversationId, subject: string) =>
        app.approvals.request(
            {
                id: `decision-${subject}`,
                conversationId: id,
                taskId: 1 as never,
                tool: "bash",
                subject,
                reason: "Lancet Guard asks",
                createdAt: Date.now(),
            },
            context,
        );

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1360, height: 900 });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${first}`,
    );
    await see(`window.desk && document.querySelector('.composer textarea')`, "the desk module");

    const deny = () => page.click({ selector: `${card} .deny` });

    return { app, page, first, second, read, see, visible, mode, ask, deny };
}

test(
    "every decision and Stop stay visible when a view hides, clips, covers or fails them",
    real,
    async (t) => {
        const { app, page, first, second, read, see, visible, mode, ask } = await openDesk(t);

        // The app's own workspace: the transcript shows the card, and the surface keeps out of the way.
        const answer = ask(first, "ls proofs");

        await see(`document.querySelector('main.scroller [data-part="approval"]')`);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        assert.equal(
            await read(`document.querySelector('${surface}')?.isConnected ?? false`),
            "false",
        );

        await page.evaluate(
            `(await import('/view-choices.js')).setViewChoice('workspace', 'ext:desk:desk')`,
        );
        await see(`document.querySelector('.desk')`, "the desk");

        // No transcript: the shell holds the card.
        await see(
            `${visible(card)} && document.querySelector('${surface}').dataset.place === 'shell'`,
            "none",
        );
        // The transcript drawn in a box that is not displayed.
        await mode("hidden");
        await see(
            `${visible(card)} && document.querySelector('${surface}').dataset.place === 'shell'`,
            "hidden",
        );
        // The view's place for it.
        await mode("anchor");
        await see(
            `${visible(card)} && document.querySelector('.desk-anchor ${surface}')`,
            "anchor",
        );

        // Hidden, clipped, or covered where the view put it: the top layer.
        for (const name of ["hiddenAnchor", "clipped", "covered"]) {
            await mode(name);
            await see(
                `${visible(card)} && document.querySelector('${surface}').closest('dialog:modal')`,
                name,
            );
        }

        // On a phone, under a cover, it is still there to answer.
        await page.setViewport(VIEWPORTS.mobile);
        await see(`${visible(card)} && ${visible(`${card} .deny`)}`, "phone");
        await page.click({ selector: `${card} .deny` });
        assert.equal((await answer).allow, false);
        await page.setViewport({ ...VIEWPORTS.desktop, width: 1360, height: 900 });

        // A `ui` wait and Stop, with no transcript and the view covered.
        await loadTools(app, first, "ui");
        await app.commands.submit(first, owner(app), { text: "Ask on a card", requestId: "card" });
        await mode("covered");
        await see(
            `${visible(`${surface} .surf`)} && ${visible('[data-part="decisions-stop"]')}`,
            "ui wait and Stop",
        );

        // A subagent's approval, as its session's peek gives it. The server's lists can come again meanwhile: the
        // waiting subagent is put back in each look until the card shows.
        const agentWaits = `(await (async () => {
            const { store } = await import('/store.js');
            const state = store.state;
            const session = state.sessions.find((each) => each.id === ${first});
            if (session?.subagents?.waiting !== 1) {
                store.set({ sessions: state.sessions.map((each) => each === session
                    ? { ...each, subagents: { ...each.subagents, waiting: 1 } } : each) });
            }
            const peek = state.peeks?.[${first}];
            if (peek && !peek.approvals?.some((each) => each.id === "agent-call")) {
                store.set({ peeks: { ...state.peeks, [${first}]: { ...peek, approvals: [{ id: "agent-call",
                    conversationId: 999, tool: "bash", subject: "rm -r build", reason: "A subagent asks" }] } } });
            }
            return true;
        })())`;

        await see(
            `${agentWaits} && ${visible(`${surface} [data-part="decisions-agents"] .peek-ask`)}`,
            "subagent approval",
        );

        // Stop still shows, above all that waits.
        await see(visible('[data-part="decisions-stop"]'), "Stop, with all that waits");
        await page.click({ selector: '[data-part="decisions-stop"]' });
        await until(async () => !app.isBusy(first), "Stop ends the run");

        // Split panes: the second session in a covered pane. Its approval shows in this window's surface.
        const paned = ask(second, "ls second");

        await mode("split");
        await see(
            `${visible(`${surface} [data-part="decisions-session"] .peek-ask`)}`,
            "the covered pane's approval",
        );
        await page.evaluate(`
        [...document.querySelectorAll('${surface} [data-part="decisions-session"] button')]
            .find((button) => button.textContent.trim() === 'Deny').dataset.test = 'deny';
    `);
        await page.click({ selector: '[data-test="deny"]' });
        assert.equal((await paned).allow, false);
        // A view that fails: the app's own workspace comes back, with the card in its transcript.
        const failed = ask(first, "ls failed");

        await mode("failing");
        await see(`${visible('main.scroller [data-part="approval"]')}`, "the fallback's card");
        await page.click({ selector: 'main.scroller [data-part="approval"] .deny' });
        assert.equal((await failed).allow, false);
    },
);

test(
    "a view cannot clip, cover or block a button of the Decisions surface",
    { ...real, timeout: 240_000 },
    async (t) => {
        const { app, page, first, see, visible, mode, ask, deny } = await openDesk(t);
        const top = `document.querySelector('${surface}')?.closest('dialog:modal')`;

        await page.evaluate(
            `(await import('/view-choices.js')).setViewChoice('workspace', 'ext:desk:desk')`,
        );
        await see(`document.querySelector('.desk')`, "the desk");

        // 1 button that the view cuts off or covers is enough, and no layer of a view's counts as the host's.
        for (const name of ["bar", "buttonCover", "modalCover", "dialog"]) {
            await t.test(name, async () => {
                await mode("anchor");

                const answer = ask(first, `ls ${name}`);

                await see(visible(`.desk-anchor ${card} .deny`), `${name}: the view's place`);
                await mode(name);
                await see(`${top} && ${visible(`${card} .deny`)}`, `${name}: the host's dialog`);
                await deny();
                assert.equal((await answer).allow, false);
                await see(`!document.querySelector('${surface}')?.isConnected`, `${name}: closed`);
            });
        }

        // The host's transcript in a box that cuts its card off: the surface shows the card.
        await t.test("cutTranscript", async () => {
            await mode("cutTranscript");

            const answer = ask(first, "ls cut");

            await see(
                `${visible(`${card} .deny`)} && document.querySelector('${surface}').dataset.place === 'shell'`,
                "cutTranscript",
            );
            await deny();
            assert.equal((await answer).allow, false);
        });

        // What the person can scroll to stays where the view put it.
        await t.test("a box that scrolls", async () => {
            await mode("scrolled");

            const answer = ask(first, "ls scrolled");

            await see(`document.querySelector('.desk-anchor ${card}')`);
            await new Promise((resolve) => setTimeout(resolve, 2000));
            await see(`document.querySelector('.desk-anchor ${card}') && !${top}`, "no dialog");
            await page.evaluate(`document.querySelector('${card} .deny').scrollIntoView()`);
            await deny();
            assert.equal((await answer).allow, false);
        });

        // A dialog of the view's that opens over the host's: the host's comes back on top. Escape leaves the page usable,
        // and the focus never starts on an answer.
        await t.test("a later dialog, and Escape", async () => {
            await mode("bar");

            const answer = ask(first, "ls later");

            await see(`${top} && ${visible(`${card} .deny`)}`, "the host's dialog");
            await see(`document.activeElement === ${top}`, "the focus is on the dialog");
            await page.evaluate(`
            const later = document.createElement("dialog");
            later.id = "later";
            document.body.append(later);
            later.showModal();
        `);
            await see(visible(`${card} .deny`), "over the later dialog");
            await page.evaluate(`document.querySelector("#later").remove()`);
            await page.press("Escape");
            await see(
                `document.querySelector('${surface}')?.closest('dialog:popover-open') && ${visible(`${card} .deny`)}`,
                "over the page, which stays usable",
            );
            await see(visible(".composer textarea"), "the message box");
            await deny();
            assert.equal((await answer).allow, false);
        });

        // The app's own sheet and launcher are host layers: the surface steps aside, and comes back when they close.
        for (const [name, state, close] of [
            ["sheet", "{ sheet: { type: 'shortcuts' } }", "{ sheet: null }"],
            ["launcher", "{ launcher: true }", "{ launcher: false }"],
        ] as const) {
            await t.test(`the app's own ${name}`, async () => {
                await mode("bar");

                const answer = ask(first, `ls under ${name}`);
                const set = (next: string) =>
                    page.evaluate(`(await import('/store.js')).store.set(${next})`);

                await see(`${top} && ${visible(`${card} .deny`)}`, "the host's dialog");
                await set(state);
                await see(`!${top} && ${visible(`.${name}`)}`, name);
                await new Promise((resolve) => setTimeout(resolve, 2000));
                await see(`!${top} && ${visible(`.${name}`)}`, `the ${name} stays`);
                await set(close);
                await see(`${top} && ${visible(`${card} .deny`)}`, "the dialog again");
                await deny();
                assert.equal((await answer).allow, false);
            });
        }

        assert.equal(app.isBusy(first), false);
    },
);
