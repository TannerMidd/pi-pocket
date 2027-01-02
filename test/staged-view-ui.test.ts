/** Real owner calls, writes, approval cards and mounts. Only the model is scripted. */
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import { noDirectoryWatch } from "./directory-watch.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

// Neither part understands the other's previous protocol. The button makes a fresh request on each press.
const route = (key: string) => `export default function dial(host, web) {
    web.client("dial.js");
    web.route("GET", "read", async () => ({ ${key}: "${key} pair" }));
}`;
const client = (key: string, extra = "", broken = false) => `export const pocketApi = 2;
export default async function setup(pocket) {
    const { h, useRef, useState } = pocket;
    pocket.page({ id: "notes", title: "Notes", draftVersion: "1", component({ useDraft }) {
        const ref = useRef(null);
        const [value, set] = useDraft("note", "", ref);
        return h("textarea", { ref, id: "note-${key}", value, onInput: e => set(e.currentTarget.value) });
    }});
    pocket.contribute("composer", { id: "dial", title: "Read the dial", component({ BuiltIn }) {
        const [text, set] = useState("Read");
        const read = () => pocket.api("read").then(result => set(result.${key} ?? "mixed"));
        return h("div", {}, h("button", { id: "read-pair", onClick: read }, text), ${broken ? "null" : "h(BuiltIn)"});
    }});
    pocket.layer({ id: "bar", title: "My bar", screens: ["screen:core:panel:launcher"],
        place: "row", component: () => h("span", { class: "flag" }, "${key}") });
    ${extra}
}`;

after(cleanUp);

test(
    "staged Apply checks one new public mount, never a private setup, another tab or a later visit",
    { skip: noDirectoryWatch || !findBrowser() },
    async (t) => {
        let next: { name: string; args: object } | undefined;
        const results: string[] = [];
        const model = scriptedModel((request) => {
            const { role, text } = lastText(request);

            if (role === "toolResult") {
                results.push(text);
            } else if (role === "user" && text.endsWith("Make the change.") && next) {
                const { name, args } = next;

                next = undefined;

                return fauxAssistantMessage([fauxToolCall(name, args as never)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage("Done.");
        });
        const { app, id, page, browsers, base, see, server, type } = await screenBrowser(t, model);
        const url = `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`;
        const folder = join(root, "data", "extensions");
        const file = "dial.ts";
        const draft = join(folder, ".staged", "dial", "files");
        const live = () => app.webs.clients(owner(app)).find((row) => row.module === "dial")?.url;
        const posts: string[] = [];
        let reads = 0;

        server.on("request", (request) => {
            if (request.url === "/api/extensions/dial.ts/browser") {
                let text = "";

                request.on("data", (part) => (text += part));
                request.on("end", () => {
                    const { nonce, outcome } = JSON.parse(text);

                    if (nonce) {
                        posts.push(outcome);
                    }
                });
            } else if (request.url?.startsWith("/api/x/dial/read")) {
                reads++;
            }
        });

        const visit = async (tab: typeof page, address: string) => {
            const { error } = await tab.navigate(address);
            const ready = `document.querySelector('.composer textarea') && (await import('/store.js')).viewSynced(${id})`;

            assert.equal(error, undefined);
            await until(
                async () => (await tab.evaluate(`Boolean(${ready})`)) === "true",
                "the session to sync in the tab that navigated",
            );
        };

        await visit(page, url);

        const approve = (answer: typeof page) => async () => {
            await until(
                async () =>
                    (await answer.evaluate(
                        `Boolean(document.querySelector('.approval')?.innerText.includes('Turn on dial.ts?'))`,
                    )) === "true",
                "the owner's card",
            );
            assert.equal(live(), undefined);
            await answer.evaluate(`document.querySelector('.approval .primary').focus()`);
            await answer.press("Enter");
        };

        const send = async (name: string, args: object, afterSubmit?: () => Promise<void>) => {
            const count = results.length;

            next = { name, args };
            await page.evaluate(
                `await (await import('/actions.js')).actions.submit('Make the change.', [], undefined)`,
            );
            await afterSubmit?.();
            await until(
                () => results.length > count && !app.isBusy(id),
                `result of ${name}`,
                15000,
            );

            return results.at(-1)!;
        };

        const stage = async (
            action: string,
            target?: string,
            afterSubmit?: () => Promise<void>,
        ) => {
            const result = await send(
                "apply_customization",
                {
                    kind: "extension_staged",
                    file,
                    action,
                    ...(target && { id: target }),
                    summary: "Read the dial beside the message",
                },
                afterSubmit,
            );

            return result;
        };

        const write = (name: string, content: string) =>
            send("write", { path: join(draft, name), content });

        const read = async (key: string) => {
            const before = reads;

            await see(`document.querySelector('#read-pair')`);
            await page.evaluate(`document.querySelector('#read-pair').focus()`);
            await page.press("Enter");
            await until(() => reads > before, "fresh read");
            await see(`document.querySelector('#read-pair')?.innerText === '${key} pair'`);
        };

        assert.match(await stage("begin", "view:dial"), /Give id only on apply/);
        assert.equal(existsSync(draft), false);
        assert.ok((await stage("begin")).includes(draft));
        await write(file, route("old"));
        await write("dial.js", client("old"));
        assert.equal(existsSync(join(folder, file)), false);
        assert.match(await stage("apply", "view:dial", approve(page)), /view check: rendered:/);
        await read("old");
        const old = live();
        // A second owner has an unsent page draft during the two-part replacement.
        const other = await browsers.open(2);

        await visit(other, url);
        await until(
            async () =>
                (await other.evaluate(
                    "(await import('/extension-ui.js')).browserModuleState('dial')?.status",
                )) === "ready",
            "the other tab to load the old module",
        );
        await other.evaluate("(await import('/extension-ui.js')).openPage('dial','notes')");
        assert.ok(await other.waitFor({ selector: "#note-old" }));
        await other.evaluate("document.querySelector('#note-old').focus()");
        await other.type(undefined, "Check the map");
        await other.evaluate("document.querySelector('#note-old').setSelectionRange(2,5)");
        assert.match(await stage("begin"), /which is on/);
        await write(file, route("newer"));
        await write("dial.js", client("newer"));
        await sleep(900);
        await read("old");
        assert.equal(live(), old);
        assert.match(await stage("apply", "view:"), /view:<local-id>/);
        assert.match(
            await stage("apply", "view:dial"),
            /prepared setup privately[\s\S]+view check: rendered:/,
        );
        assert.notEqual(live(), old);
        await read("newer");
        await until(
            async () =>
                (await other.evaluate(
                    "const field = document.querySelector('#note-newer'); return String(field && field === document.activeElement && field.value === 'Check the map' && field.selectionStart === 2 && field.selectionEnd === 5)",
                )) === "true",
            "the same draft and selection in the updated page",
        );
        assert.equal(
            await page.evaluate(
                "return String(await (await import('/store.js')).api('x/dial/read', undefined, { moduleLoad: '1' }).catch(error => error.status))",
            ),
            "409",
            "a stale browser cannot invoke the new route",
        );
        assert.deepEqual(posts.slice(0, 3).sort(), ["prepared", "rendered", "started"]);
        assert.deepEqual(posts.slice(3).sort(), ["prepared", "rendered", "started"]);

        await stage("begin");
        await write("dial.js", client("newer", `throw new Error("private detail");`));
        const refused = await stage("apply", "view:bar");

        assert.match(refused, /Not applied: .*threw/);
        assert.doesNotMatch(refused, /private detail|view check/);
        await read("newer");
        await write("dial.js", client("newer") + "\n");
        // A private command is not a public row, even while the launcher is open.
        const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(".launcher input", ">Appearance");
        await see(
            "document.querySelector('.launcher-item') && !document.querySelector('.launcher .row-extra')",
        );
        assert.match(await stage("apply", "view:bar"), /view check: not_shown:/);
        const before = posts.length;

        await type(".launcher input", "#");
        await see("document.querySelector('.launcher .row-extra .flag')?.textContent === 'newer'");
        assert.equal(posts.length, before, "no report on a later opening");
        await stage("begin");
        await write("dial.js", client("newer"));
        assert.match(await stage("apply", "view:bar"), /view check: rendered:/);
        await page.press("Escape");
        await see(`!document.querySelector('.launcher')`);

        await stage("begin");
        await write("dial.js", client("newer", "", true));
        assert.match(await stage("apply", "view:dial"), /view check: fallback:/);
        await see(
            `!document.querySelector('#read-pair') && document.querySelector('.composer textarea')`,
        );
        assert.match(await stage("undo"), /version from before/);
        await read("newer");
        const after = live();

        await stage("begin");
        assert.match(await stage("apply"), /same as the live ones/);
        assert.equal(live(), after);
        await write(
            "dial.js",
            client("newer", "await new Promise(resolve => setTimeout(resolve, 2000));"),
        );
        let requested = false;

        server.on("request", ({ url }) => {
            if (url?.startsWith("/x/dial/")) {
                requested = true;
            }
        });

        // The candidate request can precede the submit response. Leave only after the old
        // document has answered submit, but while the candidate is still preparing.
        const refusedOnLeave = await stage("apply", "view:dial", async () => {
            await until(() => requested, "the new candidate");
            await visit(page, `${base}/s/${id}`);
        });

        assert.match(refusedOnLeave, /Not applied:/);
        assert.equal(live(), after);
        await read("newer");

        // The other owner tab can still approve. It must never get proof for this visit.
        await visit(other, `${base}/s/${id}`);
        await app.setExtensionEnabled(owner(app), file, false);
        await see(`!document.querySelector('#read-pair')`);
        await write("dial.js", client("newer"));
        const last = posts.length;

        assert.match(await stage("apply", "view:dial", approve(other)), /view check: unknown:/);
        assert.deepEqual(posts.slice(last), ["prepared", "started"]);
        assert.doesNotMatch(
            readFileSync(join(folder, ".status.json"), "utf8"),
            /nonce|proveView|rendered|not_shown/,
        );
    },
);
