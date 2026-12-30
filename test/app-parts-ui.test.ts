// Public app and replacement, in their own drop-in folders. Real pins, session navigation and history.
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";

after(cleanUp);

test("addressed views restore on reload and traversal; unavailable targets leave only the base", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const dir = join(root, "data/extensions");

    // The application digest includes the exact declaration paths named in type-only comments.
    for (const name of ["saved", "compact"]) {
        mkdirSync(join(dir, name), { recursive: true });
        copyFileSync(
            new URL("../contrib/app-parts/app-parts.d.ts", import.meta.url),
            join(dir, name, "app-parts.d.ts"),
        );
        copyFileSync(
            new URL("./app-parts/saved.d.ts", import.meta.url),
            join(dir, name, "saved.d.ts"),
        );
        copyFileSync(
            new URL(`./app-parts/${name}.js`, import.meta.url),
            join(dir, name, "index.js"),
        );
    }

    writeFileSync(
        join(dir, "saved.ts"),
        `export default (_, web) => { web.client("saved", { access: "owner" }); };`,
    );
    copyFileSync(
        new URL("../contrib/app-parts/app-parts.js", import.meta.url),
        join(dir, "saved/app-parts.js"),
    );

    writeFileSync(
        join(dir, "compact.ts"),
        `export default (_, web) => { web.client("compact", { access: "owner" }); };`,
    );
    writeFileSync(
        join(dir, "temporary.ts"),
        `export default (_, web) => { web.client("temporary.js", { access: "owner" }); };`,
    );
    writeFileSync(
        join(dir, "temporary.js"),
        `export default function setup(pocket) {
        pocket.page({ id: "temp", title: "Temporary", component: () => "A temporary page" });
        const rejects = (fn) => { try { fn(); return false; } catch { return true; } };
        if (!rejects(() => pocket.pageHref("temp")) || !rejects(() => pocket.pageHref("sessions"))) {
            throw new Error("No link to transient or foreign pages");
        }
        pocket.launcher({ id: "temp", label: "Open temporary", page: "temp" });
    }`,
    );

    const model = scriptedModel((request) => {
        if (lastText(request).role !== "user") {
            return fauxAssistantMessage("Ready.");
        }

        const apply = fauxToolCall("apply_customization", {
            kind: "extension",
            file: "compact.ts",
            summary: "Switch sections with one link",
        });

        return fauxAssistantMessage([apply], { stopReason: "toolUse" });
    });
    const { app, id, page, base, see, open, type, browsers } = await screenBrowser(t, model);
    const session = `/s/${id}`;
    const all = "#x/saved/sessions";
    const pinned = `${all}/pinned`;
    const body = "document.querySelector('[data-section]')";
    const box = "document.querySelector('.composer textarea')";
    const landing = (path: string, hash: string, heading: string) =>
        see(
            `location.pathname === '${path}' && location.hash === '${hash}' && history.state?.pocket?.layers === 0 && ${body}?.querySelector('h3')?.textContent === '${heading}'`,
        );
    const back = async () => assert.equal(await page.go(-1, { wait: false }), true);
    const forward = async () => assert.equal(await page.go(1, { wait: false }), true);

    const press = async (label: string) => {
        const button = `[...${body}.querySelectorAll('button')].find(b => b.textContent === '${label}')`;

        await see(button);
        await page.evaluate(`${button}.click()`);
    };

    await app.commands.updateSession(id, owner(app), { title: "Plan" });
    await app.setExtensionEnabled(owner(app), "saved.ts", true);
    await app.setExtensionEnabled(owner(app), "temporary.ts", true);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${session}`,
    );
    await see(box);
    await open("Open temporary");
    await see(
        `!location.hash && history.state?.pocket?.layers === 1 && document.querySelector('.ext-page')?.innerText.includes('A temporary page')`,
    );
    await back();
    await see(`!location.hash && ${box} && !document.querySelector('.ext-page')`);
    await open("Saved sessions");
    await landing(session, all, "All (1)");
    await press("Pin");
    await see(`${body}.textContent.includes('Unpin')`);
    await see(`${body}.querySelector('a').getAttribute('href') === '${session}${pinned}'`);
    await page.evaluate(`${body}.querySelector('a').click()`);
    await landing(session, pinned, "Pinned (1)");
    await page.reload();
    await landing(session, pinned, "Pinned (1)");
    const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

    await page.press(mac === "true" ? "Meta+k" : "Control+k");
    await see(`document.querySelector('.launcher input') && history.state?.pocket?.layers === 1`);
    await back();
    await see(`!document.querySelector('.launcher input')`);
    await landing(session, pinned, "Pinned (1)");
    await back();
    await landing(session, all, "All (1)");
    await forward();
    await landing(session, pinned, "Pinned (1)");
    await press("All");
    await landing(session, all, "All (1)");
    await press("Show pinned instead");
    await landing(session, pinned, "Pinned (1)");
    await see(`history.state.pocket.from === '${session}${pinned}'`);
    await back();
    await see(`history.state.pocket.from === '${session}${all}'`);
    await landing(session, pinned, "Pinned (1)");
    await back();
    await landing(session, all, "All (1)");
    await back();
    await see(`!location.hash && ${box}`);
    await forward();
    await landing(session, all, "All (1)");
    await press("Plan");
    await see(`!location.hash && ${box}`);
    await back();
    await landing(session, all, "All (1)");
    await press("Home");
    await see(`location.pathname === '/' && !location.hash && !${body}`);
    await open("Saved sessions");
    await landing("/", all, "All (1)");
    await page.navigate(`${base}/${pinned}`, { wait: false });
    await landing("/", pinned, "Pinned (1)");
    await page.press("Escape");
    await see(`!location.hash && !${body}`);

    // Direct document request, not a click or restore from application state.
    await page.navigate(`${base}${session}${pinned}`);
    await landing(session, pinned, "Pinned (1)");
    await page.navigate(`${base}${session}${all}/unexpected`, { wait: false });
    await landing(session, `${all}/unexpected`, "All (1)");
    await app.setExtensionEnabled(owner(app), "saved.ts", false);
    await see(`!location.hash && ${box} && !${body}`);
    await page.navigate(`${base}/${all}`);
    await see(`!location.hash && !${body} && !document.querySelector('.ext-page')`);
    await app.setExtensionEnabled(owner(app), "saved.ts", true);
    await page.navigate(`${base}${session}#x/saved/unknown`);
    await see(`!location.hash && ${box} && !document.querySelector('.ext-page')`);
    await page.navigate(`${base}${session}#x/temporary/temp`, { wait: false });
    await see(`!location.hash && ${box} && !document.querySelector('.ext-page')`);

    // The owner chooses a separately loaded contribution through the real application flow.
    await type(".composer textarea", "Switch sections with one link");
    await see(`document.querySelector('.send-button.ready')`);
    await page.evaluate(`document.querySelector('.send-button.ready').click()`);
    await see(`document.querySelector('.approval')?.innerText.includes('Turn on compact.ts?')`);
    await page.evaluate(`document.querySelector('.approval .primary').click()`);
    await until(() => !app.isBusy(id), "application of the owner's choice");
    await see(`document.querySelector('.notice-action')?.innerText === 'Undo'`);
    await open("Saved sessions");
    await landing(session, all, "All (1)");
    await see(`${body}.querySelector('a')?.textContent === 'See pinned'`);
    await page.evaluate(`${body}.querySelector('a').click()`);
    await landing(session, pinned, "Pinned (1)");
    await see(`${body}.querySelector('a')?.textContent === 'See all'`);
    await page.reload();
    await landing(session, pinned, "Pinned (1)");
    await see(`${body}.querySelector('a')?.textContent === 'See all'`);
    await app.setExtensionEnabled(owner(app), "compact.ts", false);
    await see(`${body}.querySelector('a')?.textContent === 'Pinned'`);
    await landing(session, pinned, "Pinned (1)");
    await page.navigate(`${base}/s/987654321${pinned}`);
    await see(`location.pathname === '/s/987654321' && !location.hash && !${body}`);
    await page.navigate(`${base}${session}?noext=1${pinned}`);
    await see(`!location.hash && ${box} && !document.querySelector('.ext-page')`);
    const { token } = app.config.addUser("One session", "guest", [String(id)]);

    // Use a separate browser profile. The owner session must not be reused for a guest link.
    const guest = await browsers.open(2);

    await guest.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=${session}`);
    assert.equal(
        await guest.evaluate(`return (await (await fetch('/api/me')).json()).user.role`),
        "guest",
    );
    await guest.navigate(`${base}${session}?noext=0${pinned}`);
    await until(
        async () =>
            (await guest.evaluate(
                `location.pathname === '${session}' && !location.hash && !!${box} && !document.querySelector('.ext-page')`,
            )) === "true",
        "only the allowed session, not the owner's page",
    );
    t.diagnostic(
        "Pin, link, reload, launcher layer, Back/Forward, replace, session, Home, direct link, replacement, fallback, opt-out, missing session, safe mode and guest",
    );
});
