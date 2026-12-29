// The work bar (web/team-bar.js): a lead's workers above its message box, at phone width, in a real Chromium. A worker
// at work shows its step and the minutes left; Stop asks once in the row, and the row then says who stopped it; a
// worker's job stops from its row; the team tool's stop line names the worker; a list from an older server draws.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SurfacesDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};

/** A worker asked to HOLD stays at work until it is stopped; a lead asked for a TEAM_CALL makes it; else "Done.". */
const route: FauxResponseStep = (request, options) => {
    const { text, role } = lastText(request as never);
    const call = /TEAM_CALL (\{.*\})/.exec(text);

    if (role === "user" && call !== null) {
        return fauxAssistantMessage([fauxToolCall("team", JSON.parse(call[1]!))], {
            stopReason: "toolUse",
        });
    }

    if (role === "user" && text.includes("HOLD")) {
        return new Promise((resolve) => {
            options?.signal?.addEventListener("abort", () =>
                resolve(fauxAssistantMessage([fauxText("cut")], { stopReason: "aborted" })),
            );
        });
    }

    return fauxAssistantMessage([fauxText("Done.")]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (script: string, what: string, timeoutMs = 10_000) =>
    until(async () => (await inPage<boolean>(script)) === true, what, timeoutMs);

const text = (selector: string) =>
    inPage<string | null>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.innerText ?? null)`,
    );

const click = (selector: string) =>
    inPage(`document.querySelector(${JSON.stringify(selector)}).click(); return "null"`);

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel(route));
    const appHandler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const isolatedHtml = readFileSync(
        join(import.meta.dirname, "../web/index.html"),
        "utf8",
    ).replace('<script type="module" src="/app.js"></script>', "");

    server = createServer((req, res) => {
        // Test-only isolated shell: real stylesheets + importmap without `/app.js` / live SSE.
        if (req.url === "/__test/team-bar") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(isolatedHtml);

            return;
        }

        appHandler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "team-bar-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.me?.role === "owner")`,
        "signed in",
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "at phone width, a worker's step and Stop show in its lead's Team bar, and its job stops from its row",
    real,
    async () => {
        const lead = await newSession(app);

        await say(app, lead, "Lead the team");
        const { session: worker } = await app.linkedSessions.start(
            lead,
            { title: "Count the files", message: "HOLD until stopped" },
            "team-bar-worker",
        );

        await until(() => app.isBusy(worker), "the worker at work");
        await app.linkedSessions.step!(worker, { text: "Counting the files", eta: 5 });
        await until(
            () => app.sessions().find((each) => each.id === Number(worker))?.runAt !== undefined,
            "its run's start in the list",
        );

        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/${lead}`);
        await see(
            `return JSON.stringify(document.querySelector(".team-bar .agents-summary") !== null)`,
            "the Team bar",
        );

        // Folded: the count, and the step of the one at work.
        const label = await inPage<string>(
            `return JSON.stringify(document.querySelector(".team-bar .agents-summary").getAttribute("aria-label"))`,
        );

        assert.match(label, /^Work: 1 works, at work \d+s?/);
        assert.match(label, /Count the files: Counting the files/);

        // Running now: the worker under its lead, though the lead is idle and has nothing on the board.
        await inPage(`(await import("/store.js")).store.set({ board: "running" }); return "null"`);
        await see(
            `return JSON.stringify(document.querySelector('.rb-row.rb-kid[data-row="${worker}"]') !== null && /leads 1/.test(document.querySelector('.rb-row[data-row="${lead}"]')?.textContent ?? ""))`,
            "the worker under its idle lead on the board",
        );
        assert.equal(
            await text(`.rb-row.rb-kid[data-row="${worker}"] .rb-step-text`),
            "Counting the files",
        );
        assert.match(
            (await text(`.rb-row.rb-kid[data-row="${worker}"] .rb-step-eta`)) ?? "",
            /^~[45]m left$/,
        );

        const lateSession = await newSession(app);

        await app.commands.submit(lateSession, owner(app), {
            text: "HOLD late session",
            requestId: "late-session-1",
        });
        await until(() => app.isBusy(lateSession), "late session busy");
        await see(
            `return JSON.stringify(document.querySelector('.rb-row[data-row="${lateSession}"]') !== null)`,
            "late session visible on Running now",
        );
        const replayCheck = await inPage<{
            afterFilter: number;
            afterSearch: number;
            afterHidden: number;
            stillPresent: boolean;
        }>(`
            const filters = [...document.querySelectorAll(".rb-filters .board-filter")];
            filters.find((b) => b.textContent.includes("Paused"))?.click();
            await new Promise((r) => requestAnimationFrame(r));
            filters.find((b) => b.textContent.includes("All"))?.click();
            await new Promise((r) => requestAnimationFrame(r));
            const afterFilter = document.querySelectorAll(".rb-row-enter").length;
            const search = document.querySelector(".board-search input");
            if (search) {
                search.value = "zzz-none";
                search.dispatchEvent(new Event("input", { bubbles: true }));
                await new Promise((r) => requestAnimationFrame(r));
                search.value = "";
                search.dispatchEvent(new Event("input", { bubbles: true }));
                await new Promise((r) => requestAnimationFrame(r));
            }
            const afterSearch = document.querySelectorAll(".rb-row-enter").length;
            Object.defineProperty(document, "hidden", { value: true, configurable: true });
            document.dispatchEvent(new Event("visibilitychange"));
            Object.defineProperty(document, "hidden", { value: false, configurable: true });
            document.dispatchEvent(new Event("visibilitychange"));
            await new Promise((r) => requestAnimationFrame(r));
            const afterHidden = document.querySelectorAll(".rb-row-enter").length;
            const stillPresent = document.querySelector('.rb-row[data-row="${lateSession}"]') !== null;
            return JSON.stringify({ afterFilter, afterSearch, afterHidden, stillPresent });
        `);

        assert.deepEqual(replayCheck, {
            afterFilter: 0,
            afterSearch: 0,
            afterHidden: 0,
            stillPresent: true,
        });
        await app.commands.abort(lateSession, owner(app));
        await until(() => !app.isBusy(lateSession), "late session stopped");

        await inPage(`(await import("/store.js")).store.set({ board: false }); return "null"`);
        await see(
            `return JSON.stringify(document.querySelector(".team-bar .agents-summary") !== null)`,
            "the Team bar again",
        );

        // Unfolded: a row with its step and the minutes left.
        await click(".team-bar .agents-summary");
        await see(
            `return JSON.stringify(document.querySelector(".team-row.working .team-step-text")?.textContent === "Counting the files")`,
            "the worker's step",
        );
        assert.match((await text(".team-row.working .team-eta")) ?? "", /^~[45] min left$/);
        assert.match((await text(".team-row.working .agent-when")) ?? "", /^works \d+s$/);

        // Stop asks once, in the row; with no job, there is nothing to tick.
        await click(".team-row.working .agent-stop");
        await see(
            `return JSON.stringify(document.querySelector(".team-row .team-confirm") !== null)`,
            "the confirm",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".team-confirm input") !== null)`,
            ),
            false,
        );
        assert.match((await text(".team-confirm p")) ?? "", /Stop “Count the files”\?/);
        await click(".team-confirm .button.danger");
        await until(() => !app.isBusy(worker), "the worker to stop");
        // Nothing runs and nothing needs anyone: no bar.
        await see(
            `return JSON.stringify(document.querySelector(".team-bar") === null)`,
            "no bar once it stopped",
        );
        assert.equal(
            app.sessions().find((each) => each.id === Number(worker))?.stopped?.by,
            "person",
        );

        // A job of a stopped worker brings it back in the list: who stopped it, its tag, and Stop for the job alone.
        const job = await app.background.start(worker, {
            command: "sleep 60",
            quietMinutes: 0,
            notify: false,
            requestedBy: owner(app).id,
        });

        try {
            await see(
                `return JSON.stringify([...document.querySelectorAll(".team-row.stopped .team-tag")].some((tag) => tag.textContent === "1 job runs"))`,
                "the job's tag",
                20_000,
            );
            assert.equal(
                await text(".team-row.stopped .team-why"),
                `Stopped by ${owner(app).name}.`,
            );
            // Its job counts as work that runs, not as a stop.
            assert.match(
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".team-bar .agents-summary").getAttribute("aria-label"))`,
                ),
                /^Work: 1 runs a job/,
            );
            await click(".team-row.stopped .agent-stop");
            await see(
                `return JSON.stringify(/^Stop its job sleep 60\\?/.test(document.querySelector(".team-confirm p")?.textContent ?? ""))`,
                "the job's confirm",
            );
            await click(".team-confirm .button.danger");
            await until(
                async () =>
                    (await app.background.list(worker)).find((item) => item.id === job.id)
                        ?.status !== "running",
                "the job to stop",
            );
        } finally {
            for (const item of await app.background.list(worker)) {
                if (item.status === "running") {
                    await app.background.stop(worker, item.id);
                }
            }
        }

        // A worker that gave its answer while a job runs is not finished: it still runs.
        await say(app, worker, "counted");
        const last = await app.background.start(worker, {
            command: "sleep 61",
            quietMinutes: 0,
            notify: false,
            requestedBy: owner(app).id,
        });

        await see(
            `const row = document.querySelector(".team-row.working"); return JSON.stringify(row?.querySelector(".agent-now")?.textContent.trim() === "still running")`,
            "the worker still running",
            20_000,
        );
        await app.background.stop(worker, last.id);
        await until(
            () => !app.linkedSessions.hasPendingReport(worker) && !app.isBusy(lead),
            "its report",
        );

        // The lead's own stop: its line names the worker and says what it did.
        const to = (await app.linkedSessions.list(lead))[0]!.address;

        await say(app, lead, `TEAM_CALL ${JSON.stringify({ action: "stop", to, reason: "done" })}`);
        await until(() => !app.isBusy(lead), "the lead's call");
        await see(
            `return JSON.stringify([...document.querySelectorAll(".step-label")].some((label) => label.textContent === "stop session"))`,
            "the stop line",
        );
        const line = await inPage<{ subject: string; meta: string }>(`
        const head = [...document.querySelectorAll(".step-head")].find((each) => each.querySelector(".step-label")?.textContent === "stop session");
        return JSON.stringify({ subject: head.querySelector(".step-subject").textContent, meta: head.querySelector(".step-meta")?.textContent ?? "" });
    `);

        assert.equal(line.subject, "Count the files · done");
        assert.equal(line.meta, "was idle");

        // A guest who sees the lead but not the worker gets the stop line without the worker's title, and no id for it.
        const { token } = app.config.addUser("Sam", "guest", [String(lead)]);
        const guest = await browsers.open(2);

        try {
            await guest.setViewport(VIEWPORTS.mobile);
            await guest.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
            await guest.navigate(`${base}/s/${lead}`);
            const look = async () =>
                JSON.parse(
                    await guest.evaluate(`
                        const { store } = await import("/store.js");
                        return JSON.stringify({
                            me: store.state.me?.name,
                            lines: [...document.querySelectorAll(".step-head")].map((head) => head.innerText),
                            peers: store.state.view.linkedPeers,
                            bar: document.querySelector(".team-bar") !== null,
                        });
                    `),
                ) as { me?: string; lines: string[]; peers: Record<string, number>; bar: boolean };

            await until(
                async () => (await look()).lines.some((each) => /was idle/.test(each)),
                "the guest's stop line",
            );
            const theirs = await look();

            assert.equal(theirs.me, "Sam");
            assert.ok(theirs.lines.every((each) => !each.includes("Count the files")));
            assert.deepEqual(theirs.peers, {});
            assert.equal(theirs.bar, false, "no worker they may see, so no bar");
        } finally {
            await browsers.close(2);
        }

        // A list from a server before 0.33 has no step, start, stop, or card: render the real TeamBar on an isolated
        // page (no live SSE overwriting store.state.sessions) at phone width and verify the legacy row draws cleanly.
        // `pocket-running` draws the row, as in the app: the server's list says where its browser part is.
        const ui = await inPage<object[]>(
            `return JSON.stringify((await import("/store.js")).store.state.server.ui.filter((each) => each.module === "pocket-running"))`,
        );
        const legacy = await browsers.open(3);

        assert.equal(ui.length, 1);

        try {
            await legacy.setViewport(VIEWPORTS.mobile);
            await legacy.navigate(
                `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/__test/team-bar`,
            );
            const drawn = JSON.parse(
                await legacy.evaluate(`
                    const { h, render } = await import("preact");
                    const { useEffect, useState } = await import("preact/hooks");
                    const { store } = await import("/store.js");
                    const { TeamBar } = await import("/team-bar.js");
                    const { viewKey } = await import("/views.js");

                    await import("/extension-ui.js");
                    const leadId = ${Number(lead)};
                    const now = Date.now();

                    store.set({
                        conversationId: leadId,
                        teamOpen: leadId,
                        me: { id: "owner", name: "Owner", role: "owner" },
                        server: { ui: ${JSON.stringify(ui)} },
                        sessions: [
                            { id: leadId, title: "Lead the team", cwd: "/w", busy: false, waiting: false, updatedAt: now, createdAt: now },
                            { id: 987654, title: "Old worker", cwd: "/w", linkedFrom: { id: leadId }, busy: true, waiting: false, updatedAt: now, createdAt: now },
                        ],
                    });

                    for (let tries = 0; viewKey("work") === "" && tries < 200; tries++) {
                        await new Promise((resolve) => setTimeout(resolve, 25));
                    }

                    function Harness() {
                        const [, setTick] = useState(0);

                        useEffect(() => store.subscribe(() => setTick((n) => n + 1)), []);

                        return h("div", { class: "dock" }, h(TeamBar, null));
                    }

                    const host = document.createElement("div");

                    document.body.append(host);

                    try {
                        render(h(Harness, null), host);
                        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                        const row = host.querySelector(".team-row.working");
                        const rect = row?.getBoundingClientRect();
                        const summary = host.querySelector(".team-bar .agents-summary");
                        const openLabel = summary?.getAttribute("aria-label") ?? null;
                        const name = row?.querySelector(".agent-name")?.textContent?.trim() ?? null;
                        const when = row?.querySelector(".agent-when")?.textContent?.trim() ?? null;
                        const hasStep = row?.querySelector(".team-step") !== null;

                        summary?.click();
                        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                        const foldedLabel =
                            host.querySelector(".team-bar .agents-summary")?.getAttribute("aria-label") ?? null;

                        return JSON.stringify({
                            visible: rect !== undefined && rect.width > 0 && rect.height > 0,
                            name,
                            when,
                            hasStep,
                            openLabel,
                            foldedLabel,
                        });
                    } finally {
                        render(null, host);
                        host.remove();
                    }
                `),
            ) as {
                visible: boolean;
                name: string | null;
                when: string | null;
                hasStep: boolean;
                openLabel: string | null;
                foldedLabel: string | null;
            };

            assert.equal(drawn.visible, true, "the old worker's row is visible");
            assert.equal(drawn.name, "Old worker");
            assert.equal(drawn.when, "works");
            assert.equal(drawn.hasStep, false);
            assert.equal(drawn.openLabel, "Work: 1 works");
            assert.equal(drawn.foldedLabel, "Work: 1 works. Old worker: Working…");
        } finally {
            await browsers.close(3);
        }
    },
);

test(
    "a worker waiting on a card shows Open card in the bar and Open in Needs you",
    real,
    async () => {
        const lead = (await newSession(app)) as ConversationId;

        await say(app, lead, "Lead another team");
        const { session: worker } = await app.linkedSessions.start(
            lead,
            { title: "Release notes", message: "HOLD until card" },
            "card-worker",
        );

        await until(() => app.isBusy(worker), "the card worker at work");

        try {
            // Commit a real waiting surface card on the worker so SSE session broadcasts carry it durably across navigation.
            await app.harness.commit(async (tx) => {
                const now = Date.now();

                (await tx.doc(SurfacesDoc, worker)).items["card-1"] = {
                    v: 1,
                    id: "card-1",
                    title: "Publish 0.33.0",
                    status: "open",
                    who: "owner",
                    by: owner(app).id,
                    taskId: "1",
                    callId: "c1",
                    createdAt: now,
                    updatedAt: now,
                    rev: 1,
                    pv: 1,
                    root: "root",
                    components: { root: { type: "text", text: "Publish 0.33.0?" } },
                    data: {},
                    wait: { taskId: "1", key: "card-1.1", gen: 1 },
                };
            }, context);

            await page.setViewport(VIEWPORTS.mobile);
            await page.navigate(`${base}/s/${lead}`);
            await see(
                `return JSON.stringify(document.querySelector(".team-bar .agents-summary") !== null)`,
                "the Team bar with waiting card",
            );
            await click(".team-bar .agents-summary");
            await see(
                `return JSON.stringify(document.querySelector(".team-row.waiting .team-ask")?.textContent.includes("card: Publish 0.33.0") === true)`,
                "the card in the row",
            );
            assert.equal(await text(".team-row.waiting .team-acts .button"), "Open card");

            // Needs you, in the Priority list: the card's row opens where it waits.
            await click('[aria-label^="Back to sessions"]');
            await see(
                `return JSON.stringify([...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim().startsWith("Priority")))`,
                "the session list",
            );
            await inPage(
                `[...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim().startsWith("Priority")).click(); return "null"`,
            );
            await see(
                `return JSON.stringify(document.querySelector('.session-row[data-id="${Number(worker)}"] [data-part="session-card"]')?.textContent.trim() === "Open")`,
                "the card's Open in Needs you",
            );
        } finally {
            await app.harness.commit(async (tx) => {
                const card = (await tx.doc(SurfacesDoc, worker)).items["card-1"];

                if (card !== undefined) {
                    card.status = "closed";
                    delete card.wait;
                }
            }, context);
            await app.commands.abort(worker, owner(app)).catch(() => {});
            await until(() => !app.isBusy(worker), "the card worker stopped");
        }
    },
);

test(
    "one bar holds workers and subagents: one list by state, finished work in one line",
    real,
    async () => {
        const lead = (await newSession(app)) as ConversationId;

        await say(app, lead, "Lead a mixed team");
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/${lead}`);
        await see(
            `return JSON.stringify(document.querySelector(".composer textarea") !== null)`,
            "the lead",
        );
        // What the server sends for a worker at work and the lead's subagents: one at work, one waiting, one done.
        await inPage(`
        const { store } = await import("/store.js");
        const now = Date.now();
        const agent = (name, id, extra) => ({ name, conversationId: id, busy: false, waiting: false, askedAt: now - 60000, ...extra });
        store.set({
            teamOpen: ${Number(lead)},
            sessions: [
                ...store.state.sessions.map((session) => session.id === ${Number(lead)} ? { ...session, waiting: true, approval: { id: "ask-1", conversationId: 987658, tool: "bash", subject: "npm publish --tag next", reason: "It publishes.", at: now, count: 1 } } : session),
                { id: 987656, title: "Build it", cwd: "/w", linkedFrom: { id: ${Number(lead)} }, busy: true, waiting: false, runAt: now - 120000, step: { text: "Building the app", at: now - 60000 }, updatedAt: now, createdAt: now },
            ],
            view: { ...store.state.view, subagents: [
                agent("runner", 987657, { busy: true }),
                agent("checker", 987658, { busy: true, waiting: true, approval: { tool: "bash", subject: "npm publish --dry-run" } }),
                agent("quick", 987659, { answeredAt: now - 30000 }),
            ] },
        });
        return "null";
    `);
        await see(
            `return JSON.stringify(document.querySelectorAll(".team-row").length === 3)`,
            "three rows",
        );
        const bar = await inPage<{
            bars: number;
            count: string;
            rows: string[];
            finished: string;
        }>(`
        return JSON.stringify({
            bars: document.querySelectorAll(".dock .agents-bar").length,
            count: document.querySelector(".agents-count").textContent.trim(),
            rows: [...document.querySelectorAll(".team-row")].map((row) => row.querySelector(".team-kind") ? "session:" + row.querySelector(".agent-name").textContent.trim() : "subagent:" + row.querySelector(".agent-name").textContent.trim()),
            finished: document.querySelector(".team-finished-words").textContent.replace(/\\s+/g, " ").trim(),
        });
    `);

        assert.equal(bar.bars, 1, "one bar");
        assert.equal(bar.count, "1 waits for you · 2 work");
        // What waits first; then the newest at work.
        assert.deepEqual(bar.rows, ["subagent:checker", "subagent:runner", "session:Build it"]);
        assert.equal(bar.finished, "Finished: 1 done");
        // Expanding Finished must render FinishedRow cleanly without ReferenceError.
        await click(".team-finished .team-link");
        await see(
            `return JSON.stringify(document.querySelector(".team-fin-row .team-fin-name")?.textContent?.trim() === "quick")`,
            "finished row rendered",
        );
        // A subagent's row shows the call that Allow answers: the session list's, when it is that subagent's.
        assert.equal(await text(".team-row.waiting .team-ask code"), "bash npm publish --tag next");
        assert.deepEqual(
            await inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll(".team-row.waiting .team-acts .button")].map((button) => button.textContent.trim()))`,
            ),
            ["Deny", "Allow"],
        );

        // With nothing waiting, the folded line names the newest step, not only the newest at work.
        await inPage(`
            const { store } = await import("/store.js");
            store.set({
                teamOpen: null,
                sessions: store.state.sessions.map((session) => session.id === ${Number(lead)} ? { ...session, waiting: false, approval: undefined } : session),
                view: { ...store.state.view, subagents: store.state.view.subagents.filter((agent) => agent.name !== "checker") },
            });
            return "null";
        `);
        await see(
            `return JSON.stringify(/Build it: Building the app$/.test(document.querySelector(".team-bar .agents-summary").getAttribute("aria-label")))`,
            "the newest step on the folded line",
        );

        // Overdue step ETA shows "+Xm over", 15 workers cap at 10 rows with a toggle, spend & linkedReportsHeld show.
        await inPage(`
            const { store } = await import("/store.js");
            const now = Date.now();
            const many = Array.from({ length: 15 }, (_, i) => ({
                id: 988000 + i,
                title: "Worker " + i,
                cwd: "/w",
                linkedFrom: { id: ${Number(lead)} },
                busy: true,
                waiting: false,
                runAt: now - 120000,
                spend: 0.25,
                ...(i === 0 ? { step: { text: "Overdue step", at: now - 60000, eta: now - 5 * 60000 } } : {}),
                updatedAt: now - i,
                createdAt: now - i,
            }));
            store.set({
                teamOpen: ${Number(lead)},
                sessions: [...store.state.sessions.filter((s) => s.linkedFrom?.id !== ${Number(lead)}), ...many],
                view: { ...store.state.view, subagents: [], subagentsHeld: null, linkedReportsHeld: "session reached its $5.00 spend limit" },
            });
            return "null";
        `);
        await see(
            `return JSON.stringify(document.querySelectorAll(".team-row").length === 10)`,
            "capped at 10 active rows",
        );
        const capInfo = await inPage<{
            eta: string | null;
            spend: string | null;
            held: string | null;
            toggle: string | null;
        }>(`
            return JSON.stringify({
                eta: document.querySelector(".team-row .team-eta")?.textContent ?? null,
                spend: document.querySelector(".team-spend")?.textContent ?? null,
                held: document.querySelector(".agents-held")?.textContent ?? null,
                toggle: document.querySelector(".team-fin-more .team-link")?.textContent ?? null,
            });
        `);

        assert.equal(capInfo.eta, "+5m over");
        assert.equal(capInfo.spend, "$3.75");
        assert.match(capInfo.held ?? "", /Reports wait: session reached its \$5\.00 spend limit/);
        assert.equal(capInfo.toggle, "Show all 15 rows");
    },
);
