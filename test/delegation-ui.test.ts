// Throwaway-browser (real Chromium) verification of delegation UI:
// 1. Source (lead) view renders server-verified two-part originating handoff card (resolved text + notes + disclosures),
//    not raw `request: ["m1"]`.
// 2. Target (worker) view renders server-verified two-part worker AgentCard with approved-plan banner and exact request/notes.
// 3. Pending DelegationPlanCard renders full uncut request + exact slot notes and approves cleanly via the real Approve button.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import {
    type App,
    cleanUp,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};

let pendingToolCall: { name: string; args: Record<string, unknown> } | undefined;

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`Tool done: ${text.slice(0, 200)}`)]);
    }

    if (role === "user" && pendingToolCall !== undefined) {
        const call = pendingToolCall;

        pendingToolCall = undefined;

        return fauxAssistantMessage([fauxToolCall(call.name, call.args as never)], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`Ack: ${text.slice(0, 120)}`)]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let dataDir = "";
let browserDir = "";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (script: string, what: string, timeoutMs = 15_000) =>
    until(async () => (await inPage<boolean>(script)) === true, what, timeoutMs);

before(async () => {
    if (real.skip) {
        return;
    }

    dataDir = mkdtempSync(join(tmpdir(), "pi-pocket-delegation-ui-data-"));
    browserDir = mkdtempSync(join(tmpdir(), "pi-pocket-delegation-ui-chrome-"));
    app = await openApp(scriptedModel(route), dataDir);
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
    browsers = new Browsers({
        dataDir: browserDir,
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

    if (dataDir !== "") {
        rmSync(dataDir, { recursive: true, force: true });
    }

    if (browserDir !== "") {
        rmSync(browserDir, { recursive: true, force: true });
    }

    cleanUp();
});

test(
    "source lead view, target worker view, and pending DelegationPlanCard render server-verified text in Chromium",
    real,
    async () => {
        const me = owner(app);
        const lead = await newSession(app);

        await loadTools(app, lead, "team");

        // 1) Originating unconfirmed team start: verify lead source view & target worker view both show
        //    the resolved verbatim request text and agent notes (not just raw `request: ["m1"]`).
        const originalWords = "Check authentication edge cases without altering unrelated routes.";
        const leadNotes = "Focus on src/server/auth.ts and session cookies.";

        pendingToolCall = {
            name: "team",
            args: {
                action: "start",
                name: "AuthAuditor",
                request: ["m1"],
                notes: leadNotes,
            },
        };
        await say(app, lead, originalWords);
        await until(() => !app.isBusy(lead), "lead handoff turn finished");

        // Find the spawned worker session id from DelegationDoc handoffs.
        let workerId: ConversationId | undefined;

        await until(async () => {
            const st = await app.delegation.status(lead);
            const h = st.handoffs.find((each) => each.target === "team");

            if (h !== undefined && !h.workerId.startsWith("pending:")) {
                workerId = Number(h.workerId) as unknown as ConversationId;

                return h.status === "finished";
            }

            return false;
        }, "worker handoff settled");
        assert.ok(workerId !== undefined, "worker session created");

        // Navigate real Chromium to the LEAD (source) session.
        await page.navigate(`${base}/s/${String(lead)}`);
        await see(
            `return JSON.stringify(document.body.innerText.includes(${JSON.stringify(originalWords)}) && document.querySelectorAll(".acard-delegation").length > 0)`,
            "lead source view renders originating DelegationCard with resolved request text",
        );

        const leadCardText = await inPage<string>(
            `return JSON.stringify([...document.querySelectorAll(".acard-delegation")].map((el) => el.innerText).join("\\n"))`,
        );

        assert.ok(
            leadCardText.includes(originalWords),
            "lead originating handoff card displays exact resolved human request text",
        );
        assert.ok(
            leadCardText.includes(leadNotes),
            "lead originating handoff card displays agent notes",
        );

        // Navigate real Chromium to the WORKER (target) session.
        await page.navigate(`${base}/s/${String(workerId)}`);
        await see(
            `return JSON.stringify(document.querySelectorAll(".acard-delegation").length > 0 && document.body.innerText.includes(${JSON.stringify(originalWords)}))`,
            "worker target view renders two-part DelegationCard",
        );

        const workerCardText = await inPage<string>(
            `return JSON.stringify([...document.querySelectorAll(".acard-delegation")].map((el) => el.innerText).join("\\n"))`,
        );

        assert.ok(workerCardText.includes(originalWords));
        assert.ok(workerCardText.includes(leadNotes));

        // 2) Propose a Step 2 delegation plan -> verify DelegationPlanCard renders in real Chromium
        //    with full uncut request + exact slot notes, and clicking Approve approves it cleanly!
        const { plan } = await app.delegation.proposePlan(lead, {
            summary: "Browser-verified two-worker plan.",
            slots: [
                {
                    slot: "server-check",
                    target: "team",
                    title: "Server check",
                    request: ["m1"],
                    notes: "Verify HTTP status codes and auth cookies.",
                },
                {
                    slot: "web-check",
                    target: "team",
                    title: "Web check",
                    request: ["m1"],
                    dependsOn: ["server-check"],
                    notes: "Verify plan card buttons and accessibility.",
                },
            ],
            requestedBy: me.id,
            requireConfirmation: true,
        });

        await page.navigate(`${base}/s/${String(lead)}`);
        await see(
            `return JSON.stringify(document.querySelector(".delegation-plan-card") !== null)`,
            "pending DelegationPlanCard rendered in transcript",
        );

        const planCardText = await inPage<string>(
            `return JSON.stringify(document.querySelector(".delegation-plan-card")?.innerText ?? "")`,
        );

        assert.ok(planCardText.includes("Browser-verified two-worker plan."));
        assert.ok(planCardText.includes(originalWords));
        assert.ok(planCardText.includes("Verify HTTP status codes and auth cookies."));
        assert.ok(planCardText.includes("Verify plan card buttons and accessibility."));

        // Click the real Approve button on the DelegationPlanCard!
        await inPage<null>(
            `const btn = [...document.querySelectorAll(".delegation-plan-card button")].find((b) => /Approve/i.test(b.innerText)); if (!btn) throw new Error("No Approve button"); btn.click(); return "null"`,
        );

        await until(async () => {
            const st = await app.delegation.status(lead);

            return st.plans.find((p) => p.id === plan.id)?.status === "approved";
        }, "clicking real Approve button in Chromium approved the plan");
        await until(() => !app.isBusy(lead), "plan approval wake turn finished");

        // Dispatch slot 1 and verify the target worker's card shows the approved-plan banner in Chromium!
        pendingToolCall = {
            name: "team",
            args: {
                action: "start",
                name: "ServerWorker",
                plan: plan.id,
                slot: "server-check",
            },
        };
        await say(app, lead, "Start server-check slot now.");
        await until(() => !app.isBusy(lead), "planned slot dispatch turn finished");

        let plannedWorkerId: ConversationId | undefined;

        await until(async () => {
            const st = await app.delegation.status(lead);
            const slot = st.plans.find((p) => p.id === plan.id)?.slots[0];

            if (slot?.workerId !== undefined && slot.status === "finished") {
                plannedWorkerId = Number(slot.workerId) as unknown as ConversationId;

                return true;
            }

            return false;
        }, "planned slot worker settled");

        await page.navigate(`${base}/s/${String(plannedWorkerId)}`);
        await see(
            `return JSON.stringify(document.querySelector(".acard-plan-banner") !== null)`,
            "planned worker target view renders approved-plan banner",
        );

        const bannerText = await inPage<string>(
            `return JSON.stringify(document.querySelector(".acard-plan-banner")?.innerText ?? "")`,
        );

        assert.ok(bannerText.includes(plan.id));
        assert.ok(bannerText.includes("server-check"));
    },
);

test(
    "Astra Step 1C #3 & Step 2 #10/#11: clipped originating team start reveals full 8450-char request on click, and DelegationPlanCard keeps literal JSON/whitespace and truthful fidelity labels",
    real,
    async () => {
        const me = owner(app);
        const lead = await newSession(app);

        await loadTools(app, lead, "team");

        // 1) Step 1C #3: 8,450-char request clipped at 8,000 in initial projection exposes "Show full request"
        // button on the originating team start card; clicking reveals the clipped middle marker in real Chromium DOM.
        const middleMarker = "MIDDLE-MARKER-8450-COMPLETE";
        const longReq = `${"A".repeat(4200)}${middleMarker}${"B".repeat(4250 - middleMarker.length)}`;

        pendingToolCall = {
            name: "team",
            args: {
                action: "start",
                title: "LongReqWorker",
                request: ["m1"],
                notes: "Check the full request text.",
            },
        };
        await say(app, lead, longReq);
        await until(() => !app.isBusy(lead), "long team start settled");

        await page.navigate(`${base}/s/${String(lead)}`);
        await see(
            `return JSON.stringify(document.querySelector('[data-part="delegation-load-full"]') !== null)`,
            "clipped originating delegation card shows Show full request button",
        );

        const beforeClick = await inPage<string>(
            `return JSON.stringify(document.querySelector('[data-part="step-delegation"]')?.innerText ?? "")`,
        );

        assert.equal(
            beforeClick.includes(middleMarker),
            false,
            "initial clipped card omits the clipped middle portion",
        );

        await inPage<null>(
            `document.querySelector('[data-part="delegation-load-full"]').click(); return "null"`,
        );
        await see(
            `return JSON.stringify((document.querySelector('[data-part="step-delegation"]')?.innerText ?? "").includes(${JSON.stringify(middleMarker)}))`,
            "clicking Show full request loads and renders full 8,450-char request",
        );

        // 2) Step 2 #10 & #11: DelegationPlanCard must NOT pretty-print compact JSON or alter literal whitespace,
        // and must omit "(exact words)" and show fidelity badges when a ref is marked trimmed.
        const jsonLead = await newSession(app);
        const compactJson = '{"a":1,"b":2}';
        const paddedJson = `  ${compactJson}  `;

        // Sending padded text triggers trimmed: true on the RequestRef; body is compactJson.
        await say(app, jsonLead, paddedJson);
        await until(() => !app.isBusy(jsonLead), "json message settled");

        const spacedNotes = '  {"k":1,"v":"x"}\n    keep-indent  ';
        const jsonSummary = '{"plan":true,"count":2}';

        await app.delegation.proposePlan(jsonLead, {
            summary: jsonSummary,
            slots: [
                {
                    slot: "json-slot",
                    target: "team",
                    title: "JSON Slot",
                    request: ["m1"],
                    notes: spacedNotes,
                },
            ],
            requestedBy: me.id,
        });

        await page.navigate(`${base}/s/${String(jsonLead)}`);
        await see(
            `return JSON.stringify(document.querySelector(".delegation-plan-card") !== null)`,
            "JSON DelegationPlanCard rendered",
        );

        const cardDom = await inPage<{
            summary: string;
            reqHeading: string;
            reqText: string;
            badges: string[];
            notesText: string;
        }>(`return JSON.stringify({
            summary: document.querySelector(".delegation-plan-card .dplan-summary")?.textContent ?? "",
            reqHeading: document.querySelector(".delegation-plan-card .dplan-requests .dplan-section-label")?.textContent ?? "",
            reqText: document.querySelector(".delegation-plan-card .dplan-requests .dplan-quote")?.textContent ?? "",
            badges: [...document.querySelectorAll(".delegation-plan-card .acard-request-badge")].map((el) => el.textContent ?? ""),
            notesText: document.querySelector(".delegation-plan-card .dplan-notes")?.textContent ?? "",
        })`);

        // Compact JSON must remain exact single-line compact JSON (never pretty-printed by readable()).
        assert.equal(cardDom.summary, jsonSummary);
        assert.equal(cardDom.reqText, compactJson);
        assert.equal(cardDom.notesText, spacedNotes.trim());
        assert.ok(
            !cardDom.reqText.includes("\n"),
            "compact JSON request must not be pretty-printed",
        );
        assert.ok(
            !cardDom.summary.includes("\n"),
            "compact JSON summary must not be pretty-printed",
        );

        // Truthful fidelity label: trimmed ref must NOT show "(exact words)" and must show "trimmed" badge.
        assert.equal(cardDom.reqHeading, "Original request");
        assert.ok(cardDom.badges.includes("trimmed"));
    },
);
