/** One request on a phone, a linked report, one tap and a reload. No follow-up message. */
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { beginStage } from "../src/server/staged-dropins.ts";

after(cleanUp);

test(
    "a staged change resumes in the asking phone tab after a report, a switch, reconnect and reload",
    { skip: !findBrowser() },
    async (t) => {
        const file = "returning.ts";
        const gate = Promise.withResolvers<void>();
        const folder = join(root, "data", "extensions");
        const counter = globalThis as { returning?: number };
        let phase = 0;
        let result = "";

        t.after(() => gate.resolve());
        const model = scriptedModel(async (request) => {
            const { role, text } = lastText(request);

            if (phase === 0 && text.endsWith("Make the change.")) {
                phase++;
                await gate.promise;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("read", {
                            path: join(folder, ".staged", "returning", "files", file),
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (phase === 1 && text.includes("worker finished")) {
                phase++;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("apply_customization", {
                            kind: "extension_staged",
                            file,
                            action: "apply",
                            id: "view:wrap",
                            summary: "Wrap the composer",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "toolResult") {
                result = text;
            }

            return fauxAssistantMessage("Done.");
        });
        const { app, id, page, base, see, server } = await screenBrowser(t, model);
        const draft = beginStage(folder, file, true).folder;
        const sent: string[] = [];
        const enabled = () => app.loader.enabled(file);

        app.customizations.returnMs = 20000;
        writeFileSync(
            join(draft, file),
            `export default function returning(_host, web) {
        globalThis.returning = (globalThis.returning ?? 0) + 1;
        web.client("returning.js");
    }`,
        );
        writeFileSync(
            join(draft, "returning.js"),
            `export default function setup(pocket) {
        window.started = (window.started ?? 0) + 1;
        pocket.contribute("composer", { id: "wrap", title: "Wrapped", component({ BuiltIn }) {
            return pocket.h("div", { id: "resumed" }, pocket.h(BuiltIn));
        }});
    }`,
        );
        server.on("request", ({ method, url }) => {
            if (
                method === "POST" &&
                url &&
                (url.endsWith("/submit") || url.startsWith("/api/approvals/"))
            ) {
                sent.push(url);
            }
        });
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        const synced = `(await import('/store.js')).viewSynced(${id})`;

        await see(synced);
        const [original] = app.clients;

        await page.evaluate(
            `await (await import('/actions.js')).actions.submit('Make the change.', [])`,
        );
        await until(() => phase === 1, "the owner's request");
        await app.commands.submit(
            id,
            owner(app),
            { text: "worker finished", mode: "steer", requestId: crypto.randomUUID() },
            "linked session worker",
        );
        await page.evaluate(`(await import('/store.js')).navigate(null)`);
        await until(() => original!.conversationId === undefined, "the session list");
        gate.resolve();
        await until(
            () => !!app.approvals.forConversation(id).length || !app.isBusy(id),
            "the staged call",
        );
        assert.equal(app.approvals.forConversation(id).length, 1, result);
        assert.equal(counter.returning, undefined);
        await page.evaluate(`(await import('/store.js')).navigate(${id})`);
        await see(synced);
        await page.evaluate(`(await import('/store.js')).reconnectNow()`);
        await until(() => !app.clients.has(original!) && app.clients.size === 1, "a new stream");
        await see(
            `${synced} && document.querySelector('.approval .primary')?.innerText.trim() === 'Turn on'`,
        );
        const [connected] = app.clients;

        // Sleep immediately after the tap. The disconnected HTTP response cannot deliver the choice or Undo.
        await page.evaluate(
            `document.querySelector('.approval .primary').click(); Object.defineProperty(document, 'visibilityState', { value: 'hidden' });`,
        );
        await see(
            `document.querySelector('.approval .deny')?.innerText.trim() === 'Cancel' && !document.querySelector('.approval .primary')`,
        );
        assert.equal(enabled(), false);
        assert.equal(counter.returning, undefined);
        await page.evaluate(`setTimeout(() => location.reload(), 10)`);
        await until(
            () => !app.clients.has(connected!) && app.clients.size === 1,
            "the phone reload",
        );
        await until(() => !app.isBusy(id), "the single approved apply", 20000);
        assert.match(
            result,
            /went live, in one step[\s\S]*started in the tab that asked[\s\S]*view check: unknown/,
        );
        await see(`document.querySelector('#resumed textarea')`);
        assert.equal(counter.returning, 1);
        assert.equal(await page.evaluate("window.started"), "1");
        assert.equal(enabled(), true);
        assert.equal(sent.length, 2);
        assert.equal(app.approvals.forConversation(id).length, 0);
        await page.evaluate(
            `[...document.querySelectorAll('.notice')].find(x => /returning[\\s\\S]*Undo/i.test(x.innerText)).click()`,
        );
        await until(() => !enabled(), "Undo from the reloaded phone");
    },
);
