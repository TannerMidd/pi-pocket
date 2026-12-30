/** A held Session tags edit after an update. The installed B is this checkout, A is a private test fixture. */
import {
    cleanUp,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { ConfigStore, type ModuleReach } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";
import { ModuleEdits } from "../src/server/module-edits.ts";

const name = "session-tags";
const file = `${name}.ts`;
const data = join(root, "data");
const folder = join(data, "extensions", ".edits");
const draft = join(folder, name, "draft");
const source = new URL("../src/server/extensions/", import.meta.url);
const installed = readFileSync(new URL(file, source), "utf8");
const version = (word: string) =>
    installed.replace("tags: Object.fromEntries(", `word: "${word}", tags: Object.fromEntries(`);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

after(cleanUp);

test("an identical overlay on a different base needs a new approval digest; old revision names still open", () => {
    const base = join(root, "synthetic");
    const store = new ConfigStore(join(root, "fixture"));
    const open = () => new ModuleEdits(join(root, "legacy"), base, store);
    const a = open();

    mkdirSync(base);
    mkdirSync(a.draft(file), { recursive: true });
    writeFileSync(join(base, file), "A");
    writeFileSync(join(a.draft(file), file), "overlay");
    const edit = a.prepare(file, "first");
    const legacy = sha(JSON.stringify([[file, sha("overlay")]])).slice(0, 32);
    const saved = join(root, "legacy", name, "revisions", legacy);

    renameSync(edit.directory, saved);
    a.select(file, { ...edit, revision: legacy, directory: saved }, {} as ModuleReach, "owner");
    a.settle();
    const original = open();

    original.open();
    assert.equal(original.running(file)?.revision, legacy);
    original.settle();
    writeFileSync(join(base, file), "B");
    const b = open();

    b.open();
    const pending = b.prepare(file, "B review");

    assert.equal(b.reapplying(file, pending), legacy);
    assert.equal(b.confirms(file, pending, legacy), true);
    writeFileSync(join(base, file), "C");
    assert.equal(b.confirms(file, pending, legacy), false, "the B card is stale on C");
    assert.equal(b.choice(file)?.revision, legacy);
    assert.equal(b.info(file)?.conflicts?.[0]?.installed, sha("C"));
    assert.equal(b.info(file)?.summary, "first");
    assert.equal(b.running(file), undefined);
    writeFileSync(join(base, file), "B");
    b.back(file, undefined, false);
    assert.equal(
        b.confirms(file, pending, legacy),
        false,
        "the hold is gone, even with the same files",
    );
});

const model = scriptedModel((request) => {
    if (lastText(request).role !== "user") {
        return fauxAssistantMessage("Ready.");
    }

    const apply = fauxToolCall("apply_customization", {
        kind: "extension",
        file,
        summary: "Keep the shared tags and show a source label.",
    });

    return fauxAssistantMessage([apply], { stopReason: "toolUse" });
});

const api = (base: string, token: string) => (path: string, body?: unknown) =>
    fetch(`${base}/api/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });
const tags = "x/session-tags/tags";

/** Seed a previously approved edit on A through the loader, then write with its real route before the update. */
async function prior() {
    const base = join(root, "installed-A");

    cpSync(new URL(`${name}/`, source), join(base, name), { recursive: true });
    writeFileSync(join(base, file), version("A"));
    mkdirSync(draft, { recursive: true });
    writeFileSync(join(draft, file), version("my A"));
    const app = await openApp(model, data, undefined, undefined, { newProfile: true });
    const edits = new ModuleEdits(folder, base, app.config);
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));

    try {
        await app.setExtensionEnabled(owner(app), file, true);
        const session = await newSession(app);
        const edit = edits.prepare(file, "My old label");
        const allowed = { ...app.moduleEdits.allowed(file)!, server: true };

        await app.loader.edit(file, edit, {
            expected: undefined,
            allowed,
            choose: () => edits.select(file, edit, allowed, owner(app).id),
        });
        await new Promise<void>((done) => server.listen(listen, done));
        const call = api(
            `http://${loopback}:${(server.address() as { port: number }).port}`,
            app.config.ownerToken,
        );

        assert.equal((await call(tags, { ids: [session], add: ["before"] })).status, 200);
        assert.deepEqual(await (await call(tags)).json(), {
            word: "my A",
            tags: { [session]: ["before"] },
        });
        edits.loaded(file);
        utimesSync(edit.directory, 0, 0); // Old enough for pruning.

        return { edit, session };
    } finally {
        edits.settle();
        server.closeAllConnections();
        server.close();
        await app.close();
    }
}

test("review the held edit without sending, decline, approve a revised draft, then Undo without losing writes", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const { edit, session } = await prior();
    const metadata = () => readFileSync(join(edit.directory, "edit.json"), "utf8");
    const original = metadata();
    const { app, page, base, id, see, type, open } = await screenBrowser(t, model);
    const call = api(base, app.config.ownerToken);
    const guest = api(base, app.config.addUser("Guest", "guest").token);
    const status = () => app.moduleEdits.info(file);
    const review = `customize?file=${file}&held=${edit.revision}`;
    const path = `extensions/${file}`;
    const box = ".composer textarea";
    const choice = structuredClone(app.moduleEdits.choice(file));

    const unchanged = () => {
        assert.deepEqual(app.moduleEdits.choice(file), choice);
        assert.equal(metadata(), original);
        assert.equal(readFileSync(join(edit.directory, file), "utf8"), version("my A"));
    };

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await page.evaluate(
            `await Promise.allSettled(document.getAnimations().filter(a => a.effect.getComputedTiming().endTime < 500).map(a => a.finished))`,
        );
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const ask = async () => {
        await click(".send-button.ready");
        await see(
            "document.querySelector('.approval')?.innerText.includes('Reapply after an update?')",
        );
        const card = app.approvals.forConversation(id)[0]!;

        assert.equal(card.ownerOnly, true);
        assert.deepEqual(card.customization?.edit?.files, [file]);
        unchanged();

        return `approvals/${encodeURIComponent(card.id)}`;
    };

    assert.deepEqual(status()?.conflicts, [
        {
            path: file,
            base: sha(version("A")),
            installed: sha(installed),
            held: sha(version("my A")),
            draft: sha(version("my A")),
        },
    ]);
    assert.equal((await guest(review)).status, 403);
    assert.equal((await call(tags, { ids: [session], add: ["fallback"] })).status, 200);
    const fallback = { tags: { [session]: ["before", "fallback"] } };

    assert.deepEqual(await (await call(tags)).json(), fallback);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(`document.querySelector('${box}')`);
    await open("Extensions");
    await click('[data-file="session-tags.ts"]');
    await see(
        "document.querySelector('.ext-inspector')?.innerText.includes('Draft matches held edit')",
    );
    await see(
        `document.querySelector('.ext-inspector')?.innerText.includes('${sha(installed).slice(0, 8)}')`,
    );
    await page.evaluate(
        `[...document.querySelectorAll('.ext-inspector button')].find(b => b.innerText === 'Review with Pi').focus()`,
    );
    await page.press("Enter");
    await see(`document.querySelector('${box}')?.value.includes('${edit.revision}')`);
    assert.equal(app.isBusy(id), false);
    assert.equal(app.approvals.forConversation(id).length, 0);
    unchanged();

    await ask(); // Unchanged draft on B: previously this could rewrite A's metadata and apply silently.
    await click(".approval .deny");
    await until(() => !app.isBusy(id), "decline");
    unchanged();
    assert.deepEqual(await (await call(tags)).json(), fallback);

    // Owner approval of a new draft still does not permit wider access than B.
    writeFileSync(
        join(draft, file),
        version("wide").replace('{ access: "steer" }', '{ access: "view" }'),
    );
    await type(box, "Review a draft that would reach more people");
    await ask();
    await click(".approval .primary");
    await until(() => !app.isBusy(id), "the access check");
    assert.match(status()?.error ?? "", /can call POST tags/);
    unchanged();
    assert.deepEqual(await (await call(tags)).json(), fallback);

    writeFileSync(join(draft, file), version("pending"));
    assert.equal(status()?.conflicts?.[0]?.draft, sha(version("pending")));
    await type(box, "Review the pending draft");
    const approval = await ask();
    const allow = { source: "app", allow: true, customization: true };

    assert.equal((await guest(approval, allow)).status, 403);
    writeFileSync(join(draft, file), version("my B"));
    assert.equal((await call(approval, allow)).status, 409);
    await until(() => !app.isBusy(id), "stale card refused");
    unchanged();
    await type(box, "Review the adapted draft");
    await ask();
    await click(".approval .primary");
    await until(
        () => status()?.state === "running" && !status()?.trial && !app.isBusy(id),
        "B confirmed",
    );
    assert.notEqual(status()?.revision, edit.revision);
    assert.equal(metadata(), original);
    assert.equal((await call(review)).status, 409);
    assert.equal((await call(path, { edit: "undo", revision: edit.revision })).status, 409);
    assert.equal((await call(tags, { ids: [session], add: ["reapplied"] })).status, 200);
    const all = { tags: { [session]: ["before", "fallback", "reapplied"] } };

    assert.deepEqual(await (await call(tags)).json(), { word: "my B", ...all });
    await click(".notice:not([hidden]):not(.leaving) .notice-action");
    await until(() => status() === undefined, "Undo to the installed B, not the held A");
    assert.deepEqual(await (await call(tags)).json(), all);
    assert.equal(metadata(), original);
    assert.equal(readFileSync(join(edit.directory, file), "utf8"), version("my A"));
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
