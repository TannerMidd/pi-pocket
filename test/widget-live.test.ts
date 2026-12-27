// Live data for saved widgets (`pi.live`): who may read what, when it ends, and what such a page cannot do.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import type { User } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";
import type { LiveTopic } from "../src/server/widget-live.ts";
import {
    type App,
    cleanUp,
    fakeTab,
    lastText,
    newSession,
    offerSubagents,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";

const real = { skip: findBrowser() === undefined ? "no Chromium-based browser" : false };
const HEAD = `<!doctype html><meta name="pocket-live" content="1">`;
const ALL: LiveTopic[] = ["agents", "usage", "jobs", "events"];

/** Holds what the subagents answer. */
let release: () => void = () => {};

let held = Promise.resolve();
const hold = () => (held = new Promise<void>((resolve) => (release = resolve)));

const model = scriptedModel(async (context) => {
    const { text } = lastText(context);

    if (JSON.stringify(context.messages).includes("You are the subagent")) {
        await held;

        return fauxAssistantMessage([fauxText("SECRET-ANSWER")]);
    }

    const name = /\bspawn (\w+)/.exec(text)?.[1];

    return name === undefined
        ? fauxAssistantMessage([fauxText("SECRET-REPLY")])
        : fauxAssistantMessage(
              [fauxToolCall("subagent", { action: "spawn", name, message: "SECRET-BRIEF" })],
              { stopReason: "toolUse" },
          );
});

let app: App;

before(async () => {
    app = await openApp(model);
    offerSubagents(app);
});

after(async () => {
    release();
    await app.close();
    cleanUp();
});

type Row = { id: number } & Record<string, unknown>;
type Said = {
    page: number;
    status: string;
    epoch: string;
    seq: number;
    observedFrom: number;
    full: boolean;
    set: Record<string, Row[]>;
    drop: Record<string, number[]>;
    events: { id: number; kind: string; from: number; to: number; at: number }[];
};

const make = async (name: string, html = HEAD, more = {}) =>
    (await app.things.create(owner(app), { name, html, ...more })).thing.id;

let calls = 0;

/** A tab with one widget open, put together from what it hears as the page does it. */
async function follow(user: User, id: string, topics = ALL, version = 1) {
    const tab = fakeTab(undefined, user);
    const said = () =>
        tab.events
            .filter(({ event, data }) => event === "widget" && data.event === "live")
            .map(({ data }) => data.data as unknown as Said);
    let page = 0;
    const ask = (next = version, wanted: LiveTopic[] | null = topics, fresh: string[] = []) =>
        app.setWidgets(
            user,
            tab.client.connection,
            [id],
            ++calls,
            fresh,
            wanted ? { [id]: { version: next, topics: wanted, page: ++page } } : {},
        );

    await app.attach(tab.client);
    ask();

    return {
        tab,
        said,
        ask,
        status: () => said().at(-1)?.status,
        rows(topic: string) {
            const rows = new Map<number, Row>();

            for (const each of said().slice(said().findLastIndex((one) => one.full))) {
                each.set?.[topic]?.forEach((row) => rows.set(row.id, row));
                each.drop?.[topic]?.forEach((gone) => rows.delete(gone));
            }

            return rows;
        },
        events: () => said().flatMap((each) => each.events ?? []),
        end: () => app.detach(tab.client),
    };
}

const allow = (id: string, version = 1, topics = ALL, user = owner(app)) =>
    app.widgetLive.allow(user, id, { version, topics });

test("nothing goes out before the person allows this version and these topics", async () => {
    const id = await make("Any");
    const plain = await make("Plain", "<!doctype html><p>no");
    const page = await follow(owner(app), id, ["agents"]);

    await newSession(app);
    assert.deepEqual(page.said(), [{ page: 1, status: "permission" }]);

    await assert.rejects(allow(plain), { status: 400 });
    await assert.rejects(allow(id, 2), { status: 404 });
    await assert.rejects(app.widgetLive.allow(owner(app), id, { version: 1, topics: ["text"] }), {
        status: 400,
    });

    const guest = app.config.addUser("Guest", "guest").user;

    await assert.rejects(allow(id, 1, ALL, guest), { status: 404 });
    // Nor does a widget that is not theirs tell them whether it asks for live data.
    await assert.rejects(allow(plain, 1, ALL, guest), { status: 404 });

    // Other topics than the page asks for are no permission for it.
    await allow(id, 1, ["usage"]);
    assert.equal(page.status(), "permission");
    await allow(id, 1, ["agents"]);
    assert.equal(page.status(), "online");
    assert.deepEqual(Object.keys(page.said().at(-1)!.set), ["agents"]);

    // A new version asks again, and the permission for it ends that of the page before it.
    await app.things.writeVersion(owner(app), id, { html: `${HEAD}<p>2` });
    const second = await follow(owner(app), id, ["agents"], 2);

    assert.equal(second.status(), "permission");
    await allow(id, 2, ["agents"]);
    assert.equal(second.status(), "online");
    assert.equal(page.status(), "denied");

    // Taken back: every page of it hears that, and then nothing.
    await app.widgetLive.refuse(owner(app), id);
    assert.equal(second.status(), "denied");
    const heard = second.said().length;

    await newSession(app);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(second.said().length, heard);

    // The widget goes, and what was allowed with it.
    await allow(id, 2, ["agents"]);
    await app.things.remove(owner(app), id);
    assert.equal(second.tab.events.at(-1)?.data.event, "deleted");
    page.end();
    second.end();
});

test("agents, their links, usage, jobs, and handoffs, to each person only what they see", async () => {
    const id = await make("Team", HEAD, { scope: "shared" });
    const guest = app.config.addUser("Scoped", "guest", []).user;
    const mine = await follow(owner(app), id);

    await allow(id);
    hold();

    const lead = await newSession(app);
    const other = await newSession(app);

    await say(app, lead, "spawn scout");

    const scout = () => [...mine.rows("agents").values()].find((row) => row.title === "scout");

    await until(() => scout()?.state === "working", "the subagent at work");
    assert.equal(scout()!.kind, "subagent");
    assert.equal(scout()!.parentId, Number(lead));

    const worker = (
        await app.linkedSessions.start(lead, { title: "worker", message: "SECRET-LINKED" }, "live")
    ).session as unknown as ConversationId;

    await until(() => mine.rows("agents").has(Number(worker)), "the linked session");
    assert.equal(mine.rows("agents").get(Number(worker))!.linkedFromId, Number(lead));

    await app.setAccess(owner(app), guest.id, { sessions: [String(worker)] });
    const theirs = await follow(guest, id);

    // The permission of one person is not that of another.
    assert.equal(theirs.status(), "permission");
    await allow(id, 1, ALL, guest);
    release();
    await until(() => scout()?.state === "idle", "the answer");

    const kinds = () => mine.events().map(({ kind, from, to }) => `${kind} ${from} ${to}`);
    const agent = scout()!.id;

    await until(() => kinds().includes(`report ${agent} ${lead}`), "the report");
    await until(() => kinds().includes(`report ${worker} ${lead}`), "the linked report");
    assert.ok(kinds().includes(`brief ${lead} ${agent}`));
    assert.ok(kinds().includes(`brief ${lead} ${worker}`));
    assert.equal(new Set(kinds()).size, kinds().length, "each handoff once");

    const used = mine.rows("usage").get(Number(lead))! as unknown as Record<string, number>;

    assert.ok(used.input! + used.output! + used.cacheRead! + used.cacheWrite! > 0);
    assert.equal(used.cost, app.spend.conversationSpent(lead));

    const job = await app.background.start(lead, {
        requestedBy: owner(app).id,
        command: "sleep 30 # SECRET-COMMAND",
    });

    await until(() => mine.rows("jobs").get(Number(lead))?.active === 1, "the job");
    await app.background.stop(lead, job.id);
    await until(() => !mine.rows("jobs").has(Number(lead)), "the job's end");

    // The guest: one session, no word of another one, and no handoff with an end that they cannot see.
    await until(() => theirs.rows("agents").size === 1, "the guest's session");
    const row = theirs.rows("agents").get(Number(worker))!;

    assert.equal(row.linkedOrigin, true);
    assert.ok(!("linkedFromId" in row));
    assert.deepEqual(theirs.events(), []);
    assert.deepEqual([...theirs.rows("jobs").keys()], []);
    assert.ok([...theirs.rows("usage").keys()].every((each) => each === Number(worker)));

    for (const text of [JSON.stringify(mine.said()), JSON.stringify(theirs.said())]) {
        assert.doesNotMatch(text, /SECRET|pi-pocket-test|"(cwd|step|failure|approval|asked)"/);
    }

    // Lost access empties the page at once, not at the next look.
    await app.setAccess(owner(app), guest.id, { sessions: [] });
    assert.equal(theirs.rows("agents").size, 0);
    assert.ok(mine.rows("agents").has(Number(other)));

    // Only the owner hears that it waits, when only the owner may answer.
    const { liveRows } = app;

    await app.setAccess(owner(app), guest.id, { sessions: [String(worker)] });
    app.liveRows = () => liveRows.call(app).map((each) => ({ ...each, ask: "owner" }));
    app.widgetLive.recheck();
    assert.equal(mine.rows("agents").get(Number(worker))!.needsAttention, true);
    assert.equal(theirs.rows("agents").get(Number(worker))!.needsAttention, false);
    app.liveRows = liveRows;

    // A connection that comes back starts again: another epoch, all rows, and no old event.
    const before = mine.said().at(-1)!;

    mine.ask(1, ALL, [id]);
    const again = mine.said().at(-1)!;

    assert.notEqual(again.epoch, before.epoch);
    assert.deepEqual([again.full, again.seq, again.events], [true, 1, []]);
    assert.ok(again.observedFrom >= before.observedFrom);

    // The assistant of a person is in no feed, not even their own.
    const pip = await app.pip.ensure(owner(app));

    app.widgetLive.recheck();
    assert.ok(!mine.rows("agents").has(Number(pip)));

    // With no page open, nothing is read.
    let reads = 0;

    mine.end();
    theirs.end();
    app.liveRows = () => (reads++, []);
    await say(app, other, "hello");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(reads, 0);
    app.liveRows = liveRows;
});

test("errors of such a page are kept nowhere", async () => {
    const id = await make("Errors");
    const errors = [{ kind: "console", text: "SECRET" }];

    assert.equal((await app.things.reportErrors(owner(app), id, { version: 1, errors })).kept, 0);
    const plain = await make("Plain errors", "<!doctype html>");

    assert.equal(
        (await app.things.reportErrors(owner(app), plain, { version: 1, errors })).kept,
        1,
    );
});

/** It does what a test posts to it, and posts back what comes out. */
const DOES = `<script>
    window.heard = [];
    const back = (value) => parent.postMessage({ came: value }, "*");
    addEventListener("message", async ({ data }) => {
        if (!data?.do) return;
        try { back(await new (Object.getPrototypeOf(async () => {}).constructor)(data.do)()); } catch (error) { back("Error: " + error.message); }
    });
</script>`;
const COUNTER =
    `${HEAD}<meta name="pocket-kit" content="1"><main class="center"><div class="big">0</div></main><script>
    pi.live.watch({ version: 1, topics: ["agents"] }, (now) => {
        heard.push(now);
        document.querySelector(".big").textContent = now.data ? now.data.agents.length : now.status;
        pi.short(now.data ? now.data.agents.length + " here" : now.status);
    });
</script>`.replace("<main", `${DOES}<main`);

test(
    "in the app: the question, a page with no network that shares nothing, and agents at work",
    real,
    async () => {
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "widget-live-")),
            load: async () => undefined,
            save: () => {},
        });
        const shots = process.env.LIVE_SHOTS;
        const me = owner(app);
        let tab: BrowserPage;
        const run = (code: string) => tab.evaluate(code);
        const see = (code: string) =>
            until(async () => (await run(`return String(!!(${code}))`)) === "true", code);
        const box = (id: string) => `.widget-box[data-id="${id}"]`;
        const frame = (id: string) =>
            `document.querySelector('${box(id)} .widget-frame[data-ready]')`;

        const show = async (id: string) => {
            await run(`layer.openWidget("${id}"); return 1`);
            await see(frame(id));
        };

        const inside = async (id: string, code: string) =>
            JSON.parse(
                (await run(`return await new Promise((resolve) => {
                addEventListener("message", ({ data }) => "came" in Object(data) && resolve(JSON.stringify(data.came ?? null)), { once: true });
                ${frame(id)}.contentWindow.postMessage({ do: ${JSON.stringify(code)} }, "*");
            })`)) as string,
            );
        const press = (words: string) =>
            run(
                `[...document.querySelectorAll(".widget-page button, .widget-moves button")].find((each) => each.textContent.trim() === "${words}").click(); return 1`,
            );

        const shoot = async (name: string) => {
            if (shots) {
                mkdirSync(shots, { recursive: true });
                writeFileSync(join(shots, `${name}.jpg`), (await tab.screenshot()).data, "base64");
            }
        };

        const enter = async (path = "/") => {
            await tab.navigate(`${base}${path}`);
            await see(`document.querySelector(".composer")`);
            await run(
                `window.layer = await import("/widget-target.js"); window.said = (await import("/widget-said.js")).saidOf; return 1`,
            );
        };

        let base = "";

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            tab = await browsers.open(1);
            await tab.setViewport(VIEWPORTS.desktop);
            await tab.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);

            const session = await newSession(app);

            await enter(`/s/${session}`);

            // ── A small widget of its own ──
            const id = await make("Counter", COUNTER, { scope: "shared" });

            await show(id);
            await see(`document.querySelector('${box(id)} [aria-label="Let it read live data?"]')`);
            await shoot("question");
            assert.equal(await inside(id, "return heard.at(-1).status"), "permission");
            await press("Not now");
            assert.equal(await inside(id, "return heard.at(-1).status"), "denied");
            await run(
                `(await import("/widget-said.js")).say("${id}", { asksLive: true }); return 1`,
            );
            await see(`document.querySelector('${box(id)} [aria-label="Let it read live data?"]')`);
            await press("Allow");
            await see(`said("${id}").short?.text.endsWith(" here")`);
            assert.equal(
                await inside(id, "return heard.at(-1).data.agents.length"),
                app.sessions().length + app.subagents().length,
            );
            assert.deepEqual(await inside(id, "return Object.keys(heard.at(-1).data)"), ["agents"]);

            // No network, no shared data: the script says no, and so does the app to a message made by hand.
            for (const code of [
                `await fetch("https://example.com")`,
                `await new Promise((yes, no) => { const image = new Image(); image.onload = yes; image.onerror = () => no(new Error("image")); image.src = "https://example.com/a.png"; })`,
                `await import("https://esm.sh/preact")`,
                `await pi.state.change((draft) => { draft.stolen = 1; })`,
                `pi.presence.set("stolen")`,
            ]) {
                assert.match(String(await inside(id, code)), /^Error: /, code);
            }

            await inside(
                id,
                `const real = MessagePort.prototype.postMessage; let port;
            MessagePort.prototype.postMessage = function (...all) { port = this; return real.apply(this, all); };
            pi.needs(false);
            const say = (more) => real.call(port, { channel: "pocket-html-widget", ...more });
            say({ kind: "change", id: "x", ops: [["s", ["stolen"], 1]], revision: 0 });
            say({ kind: "presence-set", json: '"stolen"' });
            say({ kind: "drafts", value: { drafts: [{ way: "#a", kind: "text", value: "stolen", words: "stolen", base: 0 }], aside: [] } });
            say({ kind: "error", source: "console", text: "stolen" });
            console.error("stolen too"); pi.memory.set({ mine: 1 });`,
            );
            await new Promise((resolve) => setTimeout(resolve, 600));
            assert.deepEqual((await app.things.getState(me, id)).value, {});
            assert.ok(app.things.hub.people(id).every((each) => each.value === null));
            assert.equal((await app.things.get(me, id, {})).thing.errors, undefined);
            assert.equal(
                await run(
                    `return Object.values(sessionStorage).filter((each) => each.includes("stolen")).length`,
                ),
                "0",
            );
            assert.equal(
                await run(
                    `const { onDisk } = await import("/widget-copies.js"); await (await import("/widget-picture.js")).takePicture("${id}"); return (await onDisk("readonly", (pile) => pile.getAllKeys()))?.filter((key) => String(key).endsWith("${id}")).length ?? 0`,
                ),
                "0",
            );

            // The next version, one that does not ask: it gets no memory of this one, and the old way of a widget.
            await app.things.writeVersion(me, id, {
                html: `<!doctype html><script>heard = []; pi.live.watch({ version: 1, topics: ["agents"] }, (now) => heard.push(now.status));</script>${DOES.replace("window.heard = [];", "")}`,
            });
            await see(`document.querySelector('${box(id)} iframe').title.endsWith("v2")`);
            await see(frame(id));
            await until(
                async () => (await inside(id, "return heard.join()")) === "unsupported",
                "no live data",
            );
            assert.equal(await inside(id, "return pi.memory.value"), null);
            await inside(id, `await pi.state.change((draft) => { draft.old = "way"; })`);
            assert.deepEqual((await app.things.getState(me, id)).value, { old: "way" });

            // A public link has no line to the app.
            const { path } = await app.things.createShare(me, id, { version: 1 });
            const shared = await (await fetch(new URL(path, base))).text();

            assert.ok(shared.includes("pocket-live") && !shared.includes("pocket-html-widget"));
            await run(`layer.closeWidget("${id}"); return 1`);

            // ── Agents at work, seen in two tabs ──
            const live = await make("Live", COUNTER);
            const atWork = async () =>
                until(
                    async () =>
                        await inside(
                            live,
                            `return heard.at(-1).data?.agents.some((each) => each.state === "working")`,
                        ),
                    "an agent at work",
                );

            await show(live);
            await see(
                `document.querySelector('${box(live)} [aria-label="Let it read live data?"]')`,
            );
            await press("Allow");
            await see(`said("${live}").short?.text.endsWith(" here")`);
            hold();

            const lead = await newSession(app);

            await say(app, lead, "spawn builder");
            await app.linkedSessions.start(lead, { title: "Docs", message: "go" }, "live");
            await atWork();
            await see(
                `said("${live}").short?.text === "${app.sessions().length + app.subagents().length} here"`,
            );
            await shoot("live-desktop");

            // Without a connection it says so, and it goes on after.
            await run(
                `const { store } = await import("/store.js"); window.was = store.state.streamId; store.set({ connection: "closed" }); return 1`,
            );
            await see(`said("${live}").short?.text === "offline"`);
            await run(
                `const { store } = await import("/store.js"); store.set({ connection: "open" }); return 1`,
            );
            await see(`said("${live}").live?.on === true`);

            // A tab of its own: and at a density of 1, as a sandboxed frame does not follow the emulated one.
            tab = await browsers.open(2);
            await tab.setViewport({ ...VIEWPORTS.mobile, scale: 1 });
            await tab.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await enter(`/s/${session}`);
            await run(`layer.openWidget("${live}"); return 1`);
            await see(`said("${live}").short?.text.endsWith(" here")`);
            await atWork();
            await shoot("live-phone");

            // Taken back in its menu: the page hears it.
            await run(
                `document.querySelector('${box(live)} [aria-label="More"]').click(); return 1`,
            );
            await see(`document.querySelector(".widget-moves")`);
            await press("Live data");
            await see(
                `said("${live}").live?.on === false && said("${live}").short?.text === "denied"`,
            );
            assert.equal(await inside(live, "return heard.at(-1).data"), null);
            assert.equal((await app.things.get(me, live, {})).thing.errors, undefined);
        } finally {
            release();
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
        }
    },
);
