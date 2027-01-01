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
import { after, test } from "node:test";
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
    const modes = {
        none: ({ parts }) => h("div", { class: "desk" }, ...controls(parts)),
        hidden: ({ parts }) => h("div", { class: "desk" }, h("div", { style: "display:none" }, h(parts.Transcript)), ...controls(parts)),
        anchor: ({ parts }) => h("div", { class: "desk" }, anchor(parts, ""), ...controls(parts)),
        hiddenAnchor: ({ parts }) => h("div", { class: "desk" }, anchor(parts, "display:none"), ...controls(parts)),
        clipped: ({ parts }) => h("div", { class: "desk" }, anchor(parts, "height:0;overflow:hidden"), ...controls(parts)),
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

test(
    "every decision and Stop stay visible when a view hides, clips, covers or fails them",
    real,
    async (t) => {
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
                `${visible(card)} && document.querySelector('${surface}').matches(':popover-open')`,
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
