// Antigravity's run viewer in Chromium: Pi starts fake runs (a stand-in agy that prints an invented stream), and the
// owner opens the viewer from Background, the tool's card, and the message when a run ends.
import {
    type App,
    cleanUp,
    lastText,
    loadTools,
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
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
import { shellQuote } from "../src/server/extensions/antigravity.ts";
import { createHandler } from "../src/server/http.ts";
import { agyRunLines } from "./agy-stream-fixture.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

/** `ag <json>` calls the antigravity tool with those arguments; anything else is echoed. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("ok")]);
    }

    const args = /ag (\{.*\})\s*$/s.exec(text ?? "")?.[1];

    return args === undefined
        ? fauxAssistantMessage([fauxText("done")])
        : fauxAssistantMessage([fauxToolCall("antigravity", JSON.parse(args))], {
              stopReason: "toolUse",
          });
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (script: string, what: string, timeoutMs = 15_000) =>
    until(async () => (await inPage<boolean>(script)) === true, what, timeoutMs);

/** Something in the viewer, as JSON. */
const tui = <T>(body: string) =>
    inPage<T>(
        `const tui = document.querySelector('[data-part="agy-tui"]'); return JSON.stringify((${body}) ?? null);`,
    );

before(async () => {
    if (chromium === undefined) {
        return;
    }

    const project = join(work, "tidepool");
    const fixtures = join(root, "agy-view-ui");

    mkdirSync(project, { recursive: true });
    mkdirSync(fixtures, { recursive: true });

    for (const kind of ["running", "done"] as const) {
        writeFileSync(
            join(fixtures, `${kind}.ndjson`),
            `${agyRunLines(project, kind).join("\n")}\n`,
        );
    }

    // A stand-in agy: a task that starts with WAIT prints a run that still works, and stays; any other a whole run.
    const fake = join(fixtures, "agy");

    writeFileSync(
        fake,
        [
            "#!/bin/sh",
            'for a in "$@"; do last=$a; done',
            `case "$last" in WAIT*) cat ${shellQuote(join(fixtures, "running.ndjson"))}; exec tail -f /dev/null;; esac`,
            `cat ${shellQuote(join(fixtures, "done.ndjson"))}`,
            "",
        ].join("\n"),
    );
    chmodSync(fake, 0o755);

    app = await openApp(scriptedModel(route));
    app.background.timing = { look: 50, grace: 400, starting: 300, sweep: 60_000 };
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    await app.setExtensionSettings(owner(app), "antigravity", { binary: fake, approve: false });
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "agy-view-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.me?.role === "owner")`,
        "signed in",
    );

    session = await newSession(app);
    await loadTools(app, session, "antigravity");
    await say(
        app,
        session,
        `ag ${JSON.stringify({ action: "start", task: "WAIT add a limiter", folder: "tidepool" })}`,
    );
    await say(
        app,
        session,
        `ag ${JSON.stringify({ action: "start", task: "add a limiter", folder: "tidepool" })}`,
    );
    await until(async () => {
        const statuses = (await app.background.list(session)).map((item) => item.status).sort();

        return statuses.join() === "exited,running";
    }, "one run to end and one to work");
});

after(async () => {
    for (const item of (await app?.background.list(session).catch(() => [])) ?? []) {
        if (item.status === "running") {
            await app.background.stop(session, item.id);
        }
    }

    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the viewer shows a live run's steps, folds them, steers, and shows the raw log",
    real,
    async () => {
        const running = (await app.background.list(session)).find(
            (item) => item.status === "running",
        )!;

        assert.ok(running, "the WAIT run works");
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `return JSON.stringify(document.querySelector(".composer textarea") !== null)`,
            "the session",
        );

        // From Background: the run's row opens the viewer.
        await inPage(
            `(await import("/store.js")).openSheet({ type: "background", task: ${JSON.stringify(running.id)} }); return "null"`,
        );
        await see(
            `return JSON.stringify(document.querySelector('[data-part="open-agy-run"]') !== null)`,
            "the way to the viewer",
        );
        await inPage(`document.querySelector('[data-part="open-agy-run"]').click(); return "null"`);
        await see(
            `return JSON.stringify(document.querySelectorAll('[data-part="agy-tui"] [data-step]').length >= 9)`,
            "the run's steps",
        );

        const steps = await tui<{ kind: string; state: string }[]>(
            `[...tui.querySelectorAll("[data-step]")].map((node) => ({ kind: node.dataset.kind ?? "", state: node.dataset.state ?? "" }))`,
        );

        assert.deepEqual(
            steps.map((step) => step.kind),
            ["text", "plan", "tool", "tool", "text", "tool", "tool", "tool", "tool"],
        );
        assert.equal(steps.at(-1)!.state, "ACTIVE", "the running command is last");
        assert.match(
            await tui<string>(`tui.querySelector('[data-part="agy-status"]').textContent`),
            /● running.*step 9.*8\.6k tok.*gemini-4-neon-high/s,
        );
        assert.match(
            await tui<string>(`tui.querySelector('[data-part="agy-brief"]').textContent`),
            /WAIT add a limiter/,
        );
        assert.match(await tui<string>("tui.textContent"), /Thought for 4\.1s · 212 tok/);
        assert.match(
            await tui<string>(`tui.querySelector('[data-step="s2"] .agt-ar').textContent`),
            /^1\/4 done$/,
            "agy's own `done` counts",
        );
        assert.equal(
            await tui<boolean>(`tui.querySelector(".agt-screen .agt-banner") === null`),
            true,
            "the run's name stays above the steps, not in what scrolls",
        );
        assert.equal(
            await tui<boolean>(`document.activeElement === tui.querySelector(".agt-screen")`),
            true,
            "the screen takes the focus, so keys work at once",
        );
        assert.match(await tui<string>("tui.textContent"), /target content not found in the file/);

        // A running tool and the newest plan are open; a done tool is folded, and opens and folds again.
        const open = (key: string) =>
            tui<string>(
                `tui.querySelector('[data-step="${key}"] > .agt-hdr').getAttribute("aria-expanded")`,
            );

        assert.equal(await open("s9"), "true");
        assert.equal(await open("s2"), "true");
        assert.equal(await open("s3"), "false");
        await tui(`tui.querySelector('[data-step="s3"] > .agt-hdr').click()`);
        await see(
            `return JSON.stringify(document.querySelector('[data-step="s3"] .agt-body')?.textContent.includes("64 lines") === true)`,
            "the read's result",
        );
        await tui(`tui.querySelector('[data-step="s3"] > .agt-hdr').click()`);
        await see(
            `return JSON.stringify(document.querySelector('[data-step="s3"] .agt-body') === null)`,
            "the read folded",
        );

        // Keys: `e` from a block's own line opens every block, and a key with Ctrl is the browser's.
        await tui(`tui.querySelector('[data-step="s3"] > .agt-hdr').focus()`);
        await page.press("e");
        await see(
            `return JSON.stringify([...document.querySelectorAll('.agt-hdr')].every((node) => node.getAttribute("aria-expanded") === "true"))`,
            "every block open from the key",
        );
        await page.press("e");
        await see(
            `return JSON.stringify(document.querySelector('[data-step="s4"] .agt-body') === null)`,
            "blocks folded from the key",
        );
        assert.equal(
            await tui<boolean>(
                `(() => { const event = new KeyboardEvent("keydown", { key: "g", ctrlKey: true, bubbles: true, cancelable: true }); tui.querySelector(".agt-screen").dispatchEvent(event); return event.defaultPrevented; })()`,
            ),
            false,
        );

        // Expand all, and back.
        const key = (words: string) =>
            tui(
                `[...tui.querySelectorAll(".agt-key")].find((button) => button.textContent.includes(${JSON.stringify(words)})).click()`,
            );

        await key("expand");
        await see(
            `return JSON.stringify([...document.querySelectorAll('.agt-hdr')].every((node) => node.getAttribute("aria-expanded") === "true"))`,
            "every block open",
        );
        await key("collapse");
        await see(
            `return JSON.stringify(document.querySelector('[data-step="s4"] .agt-body') === null)`,
            "blocks folded",
        );

        // Steer: the field is there for a pi-worker run, and what is sent shows as queued.
        await tui(
            `(() => { const field = tui.querySelector('input[aria-label="Steer this run"]'); field.value = "Also cap the size."; field.dispatchEvent(new Event("input", { bubbles: true })); })()`,
        );
        await key("steer");
        await see(
            `return JSON.stringify(document.querySelector('[data-part="agy-steer"][data-delivered="false"]')?.textContent.includes("Also cap the size.") === true)`,
            "the steer queued",
        );

        // Closed and opened again, the viewer still shows it: the server keeps it with the run.
        await inPage(`(await import("/store.js")).closeSheet(); return "null"`);
        await inPage(
            `(await import("/store.js")).openSheet({ type: "background", task: ${JSON.stringify(running.id)} }); return "null"`,
        );
        await see(
            `return JSON.stringify(document.querySelector('[data-part="open-agy-run"]') !== null)`,
            "the way to the viewer again",
        );
        await inPage(`document.querySelector('[data-part="open-agy-run"]').click(); return "null"`);
        await see(
            `return JSON.stringify(document.querySelector('[data-part="agy-steer"]')?.textContent.includes("Also cap the size.") === true)`,
            "the steer after a reopen",
        );

        // Raw: the log as agy printed it, one tap away, and back to the steps.
        await key("raw");
        await see(
            `return JSON.stringify(document.querySelector('[data-part="agy-raw"]')?.textContent.includes('"event":"init"') === true)`,
            "the raw log",
        );
        await key("steps");
        await see(
            `return JSON.stringify(document.querySelector('[data-part="agy-raw"]') === null)`,
            "the steps again",
        );
    },
);

test(
    "a finished run opens on its report from the tool's card and from the message when it ended",
    real,
    async () => {
        const done = (await app.background.list(session)).find((item) => item.status === "exited")!;

        assert.ok(done, "the whole run ended");
        await page.setViewport(VIEWPORTS.desktop);

        await page.navigate(`${base}/s/${session}`);
        await see(
            `return JSON.stringify(document.querySelector(".composer textarea") !== null)`,
            "the session",
        );

        const openReport = `return JSON.stringify([...document.querySelectorAll('[data-part~="acard-open"]')].some((node) => node.textContent.includes("Open report")))`;

        // The message when the run ended: Open report.
        await see(openReport, "Open report on the ended run's card", 30_000);

        // The session shows before the antigravity module loads: Open report comes when it does.
        await app.setExtensionEnabled(owner(app), "antigravity.ts", false);
        await page.navigate(`${base}/s/${session}`);
        await see(
            `return JSON.stringify([...document.querySelectorAll('[data-part~="acard"]')].some((node) => node.textContent.includes("Task ${done.id}")))`,
            "the ended run's card",
        );
        assert.equal(
            await inPage<boolean>(openReport),
            false,
            "no Open report while the module is off",
        );
        await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
        await see(openReport, "Open report once the module loads");
        await inPage(
            `[...document.querySelectorAll('[data-part~="acard-open"]')].find((node) => node.textContent.includes("Open report")).click(); return "null"`,
        );
        await see(
            `return JSON.stringify(document.querySelector('[data-part="agy-report"]') !== null)`,
            "the report",
        );
        // A desktop: a window in the middle of the screen, as much room above it as below, and wider than a plain sheet.
        await see(
            `const box = document.querySelector('.sheet:has([data-part="agy-tui"])').getBoundingClientRect(); return JSON.stringify(Math.abs(box.top - (innerHeight - box.bottom)) < 2 && Math.abs(box.left - (innerWidth - box.right)) < 2 && box.width === 1280)`,
            "the viewer in the middle of a desktop",
        );

        const report = await tui<string>(
            `tui.querySelector('[data-part="agy-report"]').textContent`,
        );

        assert.match(report, /agy-report · done/);
        assert.match(report, /per-user fixed-window limiter/);
        assert.match(report, /server\/routes\/upload\.ts/);
        assert.match(report, /npm test -- upload/);
        assert.match(report, /12,000 in/);
        assert.match(
            await tui<string>(`tui.querySelector('[data-part="agy-status"]').textContent`),
            /● done.*step 11/s,
        );
        assert.equal(
            await tui<boolean>(
                `[...tui.querySelectorAll(".agt-key")].some((button) => button.textContent.includes("stop"))`,
            ),
            false,
            "no stop for a run that ended",
        );
        assert.match(
            await tui<string>(`tui.querySelector('[data-part="agy-steer-off"]').textContent`),
            /run ended/,
        );

        // The tool's card: Watch run.
        await inPage(`(await import("/store.js")).closeSheet(); return "null"`);
        await inPage(
            `for (const head of document.querySelectorAll('[data-part~="step-head"], .group-head, button[aria-expanded="false"]')) { if (head.textContent.includes("Antigravity")) head.click(); } return "null"`,
        );
        await see(
            `return JSON.stringify(document.querySelector('[data-part="watch-agy-run"]') !== null)`,
            "Watch run on the tool's card",
        );
        await inPage(
            `document.querySelector('[data-part="watch-agy-run"]').click(); return "null"`,
        );
        await see(
            `return JSON.stringify(document.querySelectorAll('[data-part="agy-tui"] [data-step]').length > 0)`,
            "the viewer from the card",
        );
    },
);
