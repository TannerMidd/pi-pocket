// A new drop-in with no host imports. Real edit and write, real Git, and a second writer while Pi is idle.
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
import { execFileSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Auth } from "../src/server/auth.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const client = `export const pocketApi = 2;
export default function setup(pocket) {
    const { h, useEffect, useState } = pocket;
    const files = pocket.use("core:files");
    const version = "first";
    const state = globalThis[version] = { reads: 0, stopped: 0, wrong: 0, extra: 0, models: [], files };

    pocket.contribute("pocket-transcript.step-extra", {
        id: "file", title: "Inspect file", data: { needs: "File" },
        component({ model, actions, parts }) {
            const id = model.conversationId;
            const [names, show] = useState("");
            state.models.push([model, Object.keys(parts)]);
            state.open ??= actions.open;
            useEffect(() => {
                if (model.tool !== "edit") return;
                files.onChanges(id + 1, () => state.wrong++);
                const stop = files.onChanges(id, () => state.stopped++);
                stop(); stop();
                // Deliberately forget this one. Its module revision must stop it, even if its author did not.
                files.onChanges(id, () => state.extra++);
                return files.onChanges(id, (...args) => {
                    state.args = args;
                    state.reads++;
                    files.changes(id).then(list => show(list.files.map(f => f.path).join(",")));
                });
            }, [id]);
            return h("div", { class: "file-flow " + version },
                h("button", { type:"button", class: "open-" + model.tool, onClick: actions.open }, "Inspect " + model.tool),
                h("button", { type:"button", class: "other", onClick: () => globalThis.first.open() }, "Old action"),
                h("button", { type:"button", class: "wrong", onClick: () => actions.open("another-id") }, "Wrong target"),
                h("span", {}, names));
        },
    });
    state.panel = () => pocket.use("pocket-files").show("files");
}`;

after(cleanUp);

test("a file step opens only its own target; the visible view learns of an outside edit", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium");

        return;
    }

    const target = "notes/line.txt";
    const written = process.platform === "win32" ? "other.txt" : "other.txt:42";
    const drop = join(root, "data", "extensions");
    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
            cwd: work,
        });

    mkdirSync(drop, { recursive: true });
    mkdirSync(join(work, "notes"));
    mkdirSync(join(work, "another", "notes"), { recursive: true });
    writeFileSync(join(work, target), "First version\n");
    writeFileSync(join(work, "another", target), "Wrong sibling file\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "Notes");
    writeFileSync(
        join(drop, "inspect.ts"),
        `export default (_, web) => { web.client("inspect.js", { access: "owner" }); };`,
    );
    writeFileSync(join(drop, "inspect.js"), client);

    const app = await openApp(
        scriptedModel((request) => {
            if (lastText(request as never).role === "user") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("edit", {
                            path: target,
                            edits: [{ oldText: "First version", newText: "Edited in place" }],
                        }),
                        fauxToolCall("write", { path: written, content: "Other content" }),
                        fauxToolCall("edit", {
                            path: "absent.txt",
                            edits: [{ oldText: "a", newText: "b" }],
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage("Finished.");
        }),
    );
    const server = createServer(
        createHandler({ app, listen: { host: loopback, port: 0 }, restart: () => {} }),
    );
    const tabs = new Browsers({
        dataDir: join(root, "file-flow"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await tabs.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await app.setExtensionEnabled(owner(app), "inspect.ts", true);
    const id = await newSession(app);

    await say(app, id, "Update the notes");
    const auth = new Auth(app.config);
    let checks = 0;
    let nonOwnerChecks = 0;
    const views: string[] = [];

    server.on("request", (request) => {
        const { url } = request;

        if (url === `/api/c/${id}/changes`) {
            checks++;

            // The owner's open Files panel can refresh while the guest subscribes.
            if (auth.user(request)?.role !== "owner") {
                nonOwnerChecks++;
            }
        } else if (url?.startsWith(`/api/c/${id}/view?`)) {
            views.push(url);
        }
    });
    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await tabs.open(1, {
        viewport: { width: 1440, height: 900, scale: 1, mobile: false },
    });
    const read = async (expression: string) =>
        JSON.parse(await page.evaluate(`return JSON.stringify(${expression})`));
    const see = (expression: string) =>
        until(() => read(`Boolean(${expression})`), expression, 15_000);

    const click = async (selector: string) => {
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const dialog = `document.querySelector('[role="dialog"]')`;

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('.activity-head') && window.first`);
    await page.evaluate(`document.querySelector('.activity-head[aria-expanded="false"]')?.click()`);
    await see(`document.querySelector('.first span')?.textContent.includes('other.txt')`);
    assert.equal(await read(`document.querySelectorAll('.file-flow').length`), 2, "no failed edit");
    assert.doesNotMatch(
        await read(`JSON.stringify(first.models)`),
        /line\.txt|Edited in place|Other content|other\.txt/,
    );
    assert.deepEqual(await read(`[first.args, first.stopped, first.wrong]`), [[], 0, 0]);
    await page.evaluate(`document.querySelector('.open-edit').click()`);
    await click(".wrong");
    await wait(150);
    assert.equal(await read(`Boolean(${dialog})`), false);
    assert.equal(views.length, 0);
    await click(".open-edit");
    await see(`${dialog}?.innerText.includes('Edited in place')`);
    assert.equal(views.at(-1), `/api/c/${id}/view?path=${encodeURIComponent(target)}`);
    await page.press("Escape");
    await see(`!${dialog}`);
    t.diagnostic(
        "A real press opened the edited file. Failed steps, synthetic clicks and forged targets gave no access.",
    );

    writeFileSync(join(drop, "inspect.js"), client.replace('"first"', '"second"'));
    await app.loader.reload("inspect.ts");
    await see(`document.querySelector('.second span')?.textContent.includes('other.txt')`);
    await page.evaluate(`first.files.onChanges(${id}, () => first.wrong++)`);
    await click(".second .other");
    await wait(200);
    assert.equal(await read(`Boolean(${dialog})`), false, "an old action cannot spend a new press");
    const old = await read(`[first.reads, first.extra]`);

    // Nothing else changes in this session. Do not simulate a focus event, advance the clock, or tap Refresh.
    await wait(1800);
    const before = checks;
    const started = Date.now();

    assert.equal(app.isBusy(id), false);
    writeFileSync(join(work, "notes", "outside.txt"), "Outside writer\n");
    await wait(28_000);
    await see(`document.querySelector('.second span')?.textContent.includes('outside.txt')`);
    assert.equal(checks - before, 1, "one Git check, including the listener's read");
    assert.deepEqual(await read(`[first.reads, first.extra]`), old);
    assert.deepEqual(
        await read(`[first.wrong, second.wrong, second.stopped, second.reads, second.extra]`),
        [0, 0, 0, 2, 2],
    );
    t.diagnostic(
        `Outside writer visible within ${Date.now() - started} ms. Two listeners shared one check; stopped and retired listeners stayed silent.`,
    );

    // Emulate backgrounding the tab. A new listener must not start a scan until the view is back.
    const seen = checks;

    await page.evaluate(`
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
        second.restored = 0;
        second.stop = second.files.onChanges(${id}, () => second.restored++);
    `);
    await wait(300);
    assert.equal(checks, seen);
    await page.evaluate(`
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    `);
    await see(`second.restored === 1`);
    await page.evaluate(`second.stop()`);
    assert.equal(checks, seen + 1, "one check on return");
    assert.equal(await read(`second.reads`), 2, "no invalidation of an unchanged list");
    t.diagnostic("A listener added while hidden waited for the page to show again.");

    await page.evaluate(`second.panel()`);
    await see(`document.querySelector('.files-tile .ft-tree')`);
    await click(".open-write");
    await see(`document.querySelector('.files-tile')?.innerText.includes('Other content')`);
    assert.ok(views.includes(`/api/c/${id}/view?path=${encodeURIComponent(written)}`));
    unlinkSync(join(work, target));
    await click(".open-edit");
    await see(`document.querySelector('.files-tile')?.innerText.includes('is not there')`);
    assert.equal(
        await read(
            `document.querySelector('.files-tile').innerText.includes('Wrong sibling file')`,
        ),
        false,
    );
    t.diagnostic(
        "The panel opened the literal write; a removed edit target did not open a same-name sibling.",
    );

    // The app withholds this drop-in from a session-only invitation. Exercise the underlying service too.
    const guest = app.config.addUser("One session", "guest", [String(id)]);
    const other = new Browsers({
        dataDir: join(root, "file-guest"),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const tab = await other.open(1);

        await tab.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}&next=/s/${id}`);
        await until(
            () =>
                tab
                    .evaluate(`Boolean(document.querySelector('.activity-head'))`)
                    .then((value) => value === "true"),
            "guest session",
        );
        // The guest's built-in Changes button reads once on load. Count that before subscribing.
        await until(() => nonOwnerChecks > 0, "guest's initial Changes read");
        assert.equal(await tab.evaluate(`Boolean(window.second)`), "false");
        const initial = nonOwnerChecks;

        await tab.evaluate(`
            const { serviceOf } = await import('/points.js');
            window.notified = 0;
            window.stopGuest = serviceOf('core:files').onChanges(${id}, () => window.notified++);
        `);
        await wait(300);
        assert.equal(await tab.evaluate(`window.notified`), "0");
        assert.equal(nonOwnerChecks - initial, 0, "no new check from the scoped guest");
        await tab.evaluate(`stopGuest()`);
        t.diagnostic(
            "A scoped guest could see the session but gained no new file action or check.",
        );
    } finally {
        await other.closeAll({ final: true });
    }
});
