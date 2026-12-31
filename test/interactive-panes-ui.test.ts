// Only the harness inspects documents, requests and rooms. The alternative below uses public parts alone.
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
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const wide = { width: 1500, height: 960, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 1, mobile: true };
const box = ".composer textarea";
const send = ".composer .send-button.ready";
const stop = ".composer .stop-button";
const frame = ".session-pane iframe";

after(cleanUp);

test("split geometry has no session data and no more than four editors", async () => {
    const { parsePaneLayout: parse } = await import(
        new URL("../web/pane-layout.js", import.meta.url).href
    );
    const session = { mode: "session" };
    const reader = { mode: "reader" };
    const pair = { axis: "row", ratio: 0.2, first: session, second: reader };

    assert.deepEqual(parse(pair), pair);
    assert.ok(Object.isFrozen(parse(pair).first));

    for (const bad of [
        reader,
        { ...pair, ratio: 0.81 },
        { ...pair, id: 1 },
        { ...pair, second: { ...reader, title: "Private" } },
    ]) {
        assert.equal(parse(bad), null);
    }

    const four = {
        ...pair,
        first: { ...pair, second: session },
        second: { ...pair, second: session },
    };

    assert.deepEqual(parse(four), four);
    assert.equal(parse({ ...pair, second: four }), null);
});

test("a workspace can compose independently navigable, interactive sessions and release them", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(
        scriptedModel((request) => {
            const { text, role } = lastText(request as never);

            if (role === "user" && text === "Start helper") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("subagent", {
                            action: "spawn",
                            name: "scout",
                            message: "Check notes",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (role !== "user" || text.includes("Check notes") || text.includes("scout")) {
                return fauxAssistantMessage("Checked the notes.");
            }

            return fauxAssistantMessage(`Reply to ${text} ` + "ongoing ".repeat(3000));
        }),
    );
    const a = await newSession(app);
    const b = await newSession(app);
    const c = await newSession(app);
    const d = await newSession(app);
    const e = await newSession(app);

    for (const [index, id] of [a, b, c, d, e].entries()) {
        await app.commands.updateSession(id, owner(app), {
            title: ["Work notes", "Shopping", "UI review", "Field notes", "Code"][index]!,
        });
    }

    const listen = { host: loopback, port: 0 };
    const handle = createHandler({ app, listen, restart: () => {} });
    const stops: string[] = [];
    const server = createServer((request, response) => {
        if (request.url?.endsWith("/abort")) {
            stops.push(request.url);
        }

        return handle(request, response);
    });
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

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "pair.ts"),
        `/** A second workspace. */\nexport default (_, web) => { web.client("pair.js", {access:"view"}); };`,
    );
    writeFileSync(
        join(folder, "pair.js"),
        `export const pocketApi = 2;
export default function setup(pocket) {
    const { h } = pocket;
    let old;
    pocket.page({ id: "notes", title: "Notes", component: () => h("p", { class:"pair-page" }, "Notes") });
    pocket.contribute("workspace", { id:"compare", title:"Compare", data:{panes:"interactive"},
        component({ model, actions, parts, BuiltIn }) {
            if (model.inPane && model.session) {
                const id = model.session.id;
                old ??= actions;
                if (!Object.isFrozen(model.session) || !actions.find || actions.approve || model.panes.length) throw Error("bad local session");
                return h("div", {class:"pane window", "data-part":"pane"},
                    h(parts.Topbar), h(parts.Notices), h(parts.Worktrees),
                    h("button", {class:"switch", onClick: () => id === ${c} ? actions.back() : actions.open(${c})}, "From " + id),
                    h("button", {class:"old", onClick: () => old.open(${d})}, "First visit"),
                    h(parts.Transcript), model.ready && h(parts.Composer));
            }
            if (!parts["session:${b}"]) return h(BuiltIn);
            if (parts["session:" + model.conversationId] || !Object.isFrozen(model.paneRoutes) ||
                actions.send || actions.approve || actions.stop) throw Error("wrong scope");
            return [h(parts["session:${b}"]), h(parts.Main)];
        }});
    pocket.contribute("composer", { id:"write", title:"Write", component:({ parts }) =>
        [h(parts.Editor), h("div", {class:"delivery"}, h(parts.Attach), h(parts.Delivery))] });
    pocket.contribute("conversation", { id:"read", title:"Read", component:({model, parts}) =>
        h("div", {class:"read-" + model.conversationId}, h(parts.Transcript)) });
}`,
    );
    const turn = (on: boolean) => app.setExtensionEnabled(owner(app), "pair.ts", on);

    await turn(true);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const read = (expression: string) => page.evaluate(`return (${expression})`);
    const see = (expression: string) =>
        until(async () => (await read(`Boolean(${expression})`)) === "true", expression, 20000);
    const choose = (choices: Record<string, string>) =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoices(${JSON.stringify(choices)})`,
        );
    const doc = (index: number) =>
        index ? `document.querySelectorAll('${frame}')[${index - 1}]?.contentDocument` : "document";
    const q = (selector: string, index = 0) =>
        `${doc(index)}?.querySelector(${JSON.stringify(selector)})`;
    const click = (selector: string, index = 0) => page.evaluate(`${q(selector, index)}.click()`);
    const write = (index: number, text: string) =>
        page.evaluate(`
        const box = ${q(box, index)};
        box.focus();
        box.value = ${JSON.stringify(text)};
        box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    `);
    const main = q(box);
    const side = q(box, 1);

    await page.setViewport(wide);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${a}`,
    );
    await see(
        `${main} && (await import('/extension-ui.js')).browserModuleState('pair')?.status === 'ready'`,
    );
    const appTab = await read("sessionStorage.getItem('pocket.appTab')");
    const history = await read("window.history.length");

    await write(0, "Amber");
    await choose({
        workspace: "ext:pair:compare",
        composer: "ext:pair:write",
        conversation: "ext:pair:read",
    });
    await see(`${side} && ${q(".switch", 1)}?.textContent === 'From ${b}' && ${q(".delivery", 1)}`);
    assert.equal(await read("sessionStorage.getItem('pocket.appTab')"), appTab);
    assert.equal(await read(`${main}.value`), "Amber");
    app.notice("error", "Local error", b);
    app.notice("warning", "Server notice");
    await see(
        `${q(".notices", 1)}?.textContent.includes('Local error') && ${q(".notices")}?.textContent.includes('Server notice')`,
    );
    assert.equal(await read(`${q(".notices", 1)}.textContent.includes('Server notice')`), "false");
    await write(1, "Blue");
    await see(`document.activeElement === ${q(frame)} && ${doc(1)}.activeElement === ${side}`);
    await page.evaluate(`
        const data = new DataTransfer();
        data.items.add(new File(['separate'], 'blue.txt', {type:'text/plain'}));
        ${q(".composer", 1)}.dispatchEvent(new DragEvent('drop', {dataTransfer:data, bubbles:true}));
    `);
    await see(`${q('.files[aria-busy="false"] .chip-name', 1)}?.textContent === 'blue.txt'`);
    assert.equal(await read(`!!${q(".composer .chip")}`), "false");
    await click(".switch", 1);
    await see(`${q(".switch", 1)}?.textContent === 'From ${c}' && ${side}?.value === ''`);
    assert.equal(await read(`${main}.value`), "Amber");
    assert.equal(await read("location.pathname"), `/s/${a}`);
    assert.equal(await read("window.history.length"), history);
    // The primary page must not replace the document, local draft or Back stack of the other pane.
    await write(1, "Local draft");
    await page.evaluate(
        `window.other = ${doc(1)}; (await import('/extension-ui.js')).openPage('pair','notes')`,
    );
    await see(q(".pair-page"));
    assert.equal(
        await read(`window.other === ${doc(1)} && ${side}.value === 'Local draft'`),
        "true",
    );
    await page.evaluate(`(await import('/extension-ui.js')).closePage(); delete window.other`);
    await see(`${main}?.value === 'Amber'`);
    await write(1, "");
    await click(".switch", 1);
    await see(`${side}?.value === 'Blue' && ${q(".chip-name", 1)}?.textContent === 'blue.txt'`);
    await click(".old", 1);
    assert.equal(await read(`${doc(1)}.location.pathname`), `/s/${b}`);
    await see(`${q(send)} && ${q(send, 1)}`);
    await page.evaluate(`${q(send, 1)}.click(); ${q(send)}.click();`);
    await see(
        `${q(stop)} && ${q(stop, 1)} && ${q(`.read-${a}`)}?.textContent.includes('Reply to Amber') && ${q(`.read-${b}`, 1)}?.textContent.includes('Reply to Blue')`,
    );
    assert.equal(
        await read(
            `${q(".transcript")}.textContent.includes('Blue') || ${q(".transcript", 1)}.textContent.includes('Amber')`,
        ),
        "false",
    );
    await click(stop, 1);
    await until(
        () => !app.isBusy(b) && app.isBusy(a),
        "secondary Stop leaves primary stream alone",
    );
    await click(stop);
    await until(() => !app.isBusy(a), "primary stopped");
    assert.deepEqual(stops, [`/api/c/${b}/abort`, `/api/c/${a}/abort`]);

    const review = (conversationId: typeof a) =>
        app.approvals.request(
            {
                id: `review-${conversationId}`,
                conversationId,
                taskId: 1 as never,
                tool: "team",
                ownerOnly: true,
                subject: `Only ${conversationId}`,
                reason: "Once",
                createdAt: Date.now(),
            },
            context,
        );
    const first = review(a);
    const other = review(b);

    await see(
        `${q(".approval .cmd")}?.textContent === 'Only ${a}' && ${q(".approval .cmd", 1)}?.textContent === 'Only ${b}'`,
    );
    await click(".approval .deny", 1);
    assert.equal((await other).allow, false);
    assert.equal(app.approvals.forConversation(a).length, 1);
    await click(".approval .primary");
    assert.equal((await first).allow, true);
    await write(0, "Keep me");
    await turn(false);
    await see(`!${q(frame)} && ${main}?.value === 'Keep me' && !${q(".delivery")}`);
    await until(() => app.clients.size === 1, "provider removal releases the session");

    await choose({ workspace: "ext:pocket-workspace:split" });

    const pick = async (pane: number, value: string | number) => {
        const control = q(`[aria-label="Pane ${pane} options"]`);

        await see(control);
        await page.evaluate(
            `const select = ${control}; select.value = '${value}'; select.dispatchEvent(new Event('change',{bubbles:true}));`,
        );
    };

    await pick(1, "square");
    const divider = q(".workspace-divider.down");

    await see(divider);
    await page.evaluate(`${divider}.focus()`);
    await page.press("ArrowDown");
    await see(`${divider}.ariaValueNow === "55"`);
    await pick(2, Number(b));
    await pick(3, Number(c));
    await pick(4, Number(d));
    await see(`${side} && ${q(box, 2)} && ${q(box, 3)}`);
    assert.equal(app.clients.size, 4);
    await page.click({ selector: '[aria-label="Pane 2"] .workspace-tabs button' });
    await see(`document.activeElement === ${q(frame)}`);
    await write(1, "On tab B");
    await pick(2, Number(e));
    await see(`${side}?.value === '' && ${doc(1)}?.location.pathname === '/s/${e}'`);
    await write(1, "On tab E");
    await click('[aria-label="Pane 2"] .workspace-tabs button:first-child');
    await see(`${side}?.value === 'On tab B'`);
    await pick(2, "toggle");
    await see(
        `document.querySelectorAll('${frame}').length === 2 && ${q(".workspace-reader-scroll")}`,
    );
    // The reader uses the primary connection. The other two panes have independent connections.
    await loadTools(app, e, "subagent");
    await say(app, e, "Start helper");
    const child = app.subagents(owner(app)).find((entry) => entry.name === "scout")!.conversationId;
    const go = (id: number | null) => page.evaluate(`(await import('/store.js')).navigate(${id})`);
    const reader = q(".workspace-reader-scroll");
    const paused = q('[aria-label="Pane 2"] [role="status"]');
    const stream = q(".transcript", 1);
    const room = await app.room(b);

    await see(`${reader}?.textContent.includes('Blue')`);
    await write(1, "Stay active");
    await see(q(send, 1));
    await click(send, 1);
    await see(`${q(stop, 1)} && ${stream}?.textContent.includes('Reply to Stay active')`);
    await write(1, "Next message");
    await page.evaluate(
        `window.sides = [${doc(1)}, ${doc(2)}]; (await import('/store.js')).store.set({board:'running'})`,
    );
    await see(`${q(".pane.boarded")} && ${reader}`);
    const length = Number(await read(`${stream}.textContent.length`));

    await go(null);
    await see(
        `${q(".layout.home")} && ${paused}?.textContent.includes('resume this reader') && !${reader}`,
    );
    await until(() => room.panes.size === 0, "Home releases the reader subscription");
    await see(`${stream}?.textContent.length > ${length} && ${side}?.value === 'Next message'`);
    await go(Number(child));
    await see(
        `(await import('/store.js')).store.state.view.conversation?.id === ${child} && ${paused} && !${reader}`,
    );
    assert.equal(
        await read(
            `document.querySelectorAll('[aria-label="Pane 1"] .workspace-tabs button').length`,
        ),
        "1",
    );
    await click('[aria-label="Pane 1"] .workspace-tabs button');
    await see(
        `${main}?.value === 'Keep me' && ${reader}?.textContent.includes('Blue') && !${paused}`,
    );
    assert.equal(
        await read(
            `window.sides[0] === ${doc(1)} && window.sides[1] === ${doc(2)} && ${side}.value === 'Next message'`,
        ),
        "true",
    );
    await page.evaluate("delete window.sides");
    await click(stop, 1);
    await until(() => !app.isBusy(c), "Stop still targets the streaming pane after navigation");
    await write(1, "");
    await pick(2, "toggle");
    await see(`${side}?.value === 'On tab B'`);
    await pick(2, "move:2");
    await see(`${side}?.value === 'On tab E' && ${q(box, 2)}?.value === 'On tab B'`);
    await pick(3, "remove");
    await see(`${q(box, 2)}?.value === ''`);
    await pick(2, Number(b));
    await see(`${side}?.value === 'On tab B'`);
    await pick(2, "remove");
    await pick(2, "remove");
    await pick(2, Number(b));
    await see(`${side}?.value === 'On tab B'`);
    assert.equal(await read(`${main}.value`), "Keep me");
    await app.commands.updateSession(b, owner(app), { archived: true });
    const [removed] = await app.sessionCleanup.remove(owner(app).id, [b]);

    assert.equal(removed?.done, true);
    await see(`document.querySelectorAll('${frame}').length === 2 && ${main}.value === 'Keep me'`);
    assert.equal(app.canSee(owner(app), b), false);
    await page.setViewport(phone);
    await see(`!${q(frame)} && ${main}?.value === 'Keep me'`);
    await until(() => app.clients.size === 1, "phone releases extra streams");
    await page.setViewport(wide);
    await see(`${side} && ${q(box, 2)}`);
    await page.evaluate(`void (await import('/store.js')).signOut()`);
    await until(() => app.clients.size === 0, "sign-out releases every session");
    await see(`!${q(frame)} && !${main} && location.pathname === '/'`);

    const guest = app.config.addUser("Visitor", "guest");

    await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}&next=/s/${a}`);
    await see(
        `${main} && (await import('/extension-ui.js')).browserModuleState('pocket-workspace')?.status === 'ready'`,
    );
    await choose({ workspace: "ext:pocket-workspace:split" });
    await pick(2, Number(c));
    await see(side);
    await write(0, "Guest's A");
    await write(1, "Guest's C");
    await app.setAccess(owner(app), guest.user.id, { sessions: [String(a)] });
    await see(
        `!${q(frame)} && ${main}?.value === "Guest's A" && !(await import('/store.js')).store.state.sessions.some(s => s.id === ${c})`,
    );
    await until(() => app.clients.size === 1, "revocation releases the extra session");
    assert.equal(await read(`location.pathname`), `/s/${a}`);
    assert.equal(app.canSee(app.config.userById(guest.user.id)!, c), false);
    assert.match(
        await read(
            `(await fetch('/api/c/${c}/abort',{method:'POST',headers:{'X-Pocket':'1','content-type':'application/json'},body:'{}'})).status`,
        ),
        /^(403|404)$/,
    );
    await see(q(send));
    await click(send);
    await see(
        `${q(stop)} && ${q(".transcript")}?.textContent.includes("Reply to [from: Visitor] Guest's A")`,
    );
    await click(stop);
    await until(() => !app.isBusy(a), "A still works after C is revoked");
});
