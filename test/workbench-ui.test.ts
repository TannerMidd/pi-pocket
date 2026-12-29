/**
 * The Workbench example and its companion, made by Pi in the owner's open conversation. Only the model is scripted: it
 * writes the example's own files. The tools, the owner's tap, the live loader, the briefs and the browser are real.
 */
import {
    cleanUp,
    context,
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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const EXAMPLES = fileURLToPath(new URL("../docs/examples/", import.meta.url));
const dropIns = join(root, "data", "extensions");
const next = join(dropIns, "workbench-next", "index.js");

/** An example's file as Pi writes it in the drop-in folder: an unchanged copy. */
const example = (file: string) =>
    fauxToolCall("write", {
        path: join(dropIns, file),
        content: readFileSync(join(EXAMPLES, file), "utf8"),
    });
const apply = (file: string, summary: string) =>
    fauxToolCall("apply_customization", { kind: "extension", file, summary });

let saved = "";
let problem = "";
let pending: ReturnType<typeof fauxToolCall>[] = [];
const wishes: Record<string, () => typeof pending> = {
    "Put my sessions side by side, each with a brief.": () => [
        example("workbench/workbench.css"),
        example("workbench/index.js"),
        example("workbench.ts"),
        apply("workbench.ts", "Sessions side by side under tabs, each with a brief."),
    ],
    "Show it again.": () => [
        apply("workbench.ts", "Sessions side by side under tabs, each with a brief."),
    ],
    "And show me there what waits for me.": () => [
        example("workbench-next/next.css"),
        example("workbench-next/index.js"),
        example("workbench-next.ts"),
        apply("workbench-next.ts", "Next up: the sessions that want you, in the workbench."),
    ],
    "Call it Waiting.": () => [
        fauxToolCall("read", { path: next }),
        fauxToolCall("edit", {
            path: next,
            edits: [{ oldText: 'title: "Next up"', newText: 'title: "Waiting"' }],
        }),
    ],
    "Undo that.": () => [fauxToolCall("write", { path: next, content: saved })],
    "Are we done?": () => [fauxToolCall("workbench_brief", {})],
    "Run the check.": () => [
        fauxToolCall("bash", { command: "printf '%s cm is too wide' 61; exit 3" }),
    ],
};
const model = scriptedModel((request) => {
    const last = request.messages.findLast((message) => message.role !== "system");
    const { text } = lastText(request as never);

    if (last?.role === "user") {
        const wish = Object.keys(wishes).find((each) => text.endsWith(each));

        pending = wish === undefined ? [] : wishes[wish]!();

        if (wish === undefined) {
            return fauxAssistantMessage(`echo: ${text}`);
        }
    } else if (last?.role === "toolResult") {
        // The check fails by itself: the way that a failed command shows is a part of the example.
        if (last.isError && last.toolName !== "bash") {
            problem = `${last.toolName}: ${text}`;
        } else if (last.toolName === "read") {
            saved = text;
        }
    }

    const call = pending.shift();

    return call && !problem
        ? fauxAssistantMessage([call], { stopReason: "toolUse" })
        : fauxAssistantMessage(problem || text);
});

const box = ".composer textarea";
const drawn = `document.querySelector(".workbench")`;
const chosen = {
    workspace: "ext:workbench:bench",
    "pocket-home.welcome": "ext:workbench:resume",
    "pocket-transcript.tool/bash": "ext:workbench:step",
    "pocket-transcript.tool/edit": "ext:workbench:step",
};

after(cleanUp);

test(
    "the owner asks for a workbench, gets it with 1 tap, uses it, changes it, and gets back",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async (t) => {
        mkdirSync(dropIns, { recursive: true });
        writeFileSync(join(work, "beds.md"), "# Beds\n");
        const app = await openApp(model, undefined, undefined, undefined, { newProfile: true });
        const server = createServer(
            createHandler({ app, listen: { host: loopback, port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: join(root, "workbench-ui"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await app.answerApproval("workbench-wait", false, owner(app)).catch(() => {});
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });
        await app.setOnboarding(owner(app), "done");
        app.loader.watch();

        const start = async (title: string) => {
            const id = await newSession(app);

            await say(app, id, `${title}: where do I start?`);
            await app.commands.updateSession(id, owner(app), { title });

            return id;
        };

        const waits = await start("Map tiles load twice");
        const seeds = await start("Seed order for spring");
        const id = await start("Plan the raised beds");

        void app.approvals.request(
            {
                id: "workbench-wait",
                conversationId: waits,
                taskId: 999 as never,
                tool: "bash",
                subject: "npm publish",
                reason: "it publishes a package",
                createdAt: Date.now(),
            },
            context,
        );
        await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
        const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        const read = async <T>(script: string) =>
            JSON.parse(
                await page.evaluate(
                    `return JSON.stringify((await (async () => { return ${script} })()) ?? null)`,
                ),
            ) as T;

        const see = (expression: string) =>
            until(
                () => {
                    assert.equal(problem, "");

                    return read<boolean>(`Boolean(${expression})`).catch(() => false);
                },
                expression,
                45_000,
            );

        const count = (selector: string) =>
            read<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);

        const click = async (target: { selector: string } | { label: string }) =>
            assert.equal((await page.click(target)).covered, undefined);

        /**
         * Only right after a route or a layer moved at a tap: for 280 ms the app lets go of a press there, so that a
         * double tap does not land on what slid in (`SETTLING_MS` in `web/back.js`).
         */
        const settled = () => new Promise((resolve) => setTimeout(resolve, 300));

        const send = async (text: string) => {
            await page.type({ selector: box }, text);
            await see(`document.querySelector(".send-button.ready")`);
            await click({ selector: ".send-button.ready" });
        };

        const rest = () => until(() => !app.isBusy(id), "Pi to finish");
        const choices = () => read(`(await import("/view-choices.js")).viewChoices()`);
        const brief = () =>
            page.evaluate(
                `return (await (await fetch("/api/x/workbench/briefs/${id}", { headers: { "x-pocket": "1" } })).text())`,
            );

        const shot = async (name: string) => {
            const folder = process.env.POCKET_SHOTS;

            if (folder) {
                mkdirSync(folder, { recursive: true });
                await new Promise((resolve) => setTimeout(resolve, 700));
                writeFileSync(
                    join(folder, `workbench-${name}.jpg`),
                    Buffer.from((await page.screenshot()).data, "base64"),
                );
            }
        };

        /** The app's own parts, 1 of each, whoever arranges them. */
        const whole = async () => {
            await see(`document.querySelector("${box}")`);
            assert.deepEqual(
                [await count(box), await count('[data-part~="transcript"]')],
                [1, 1],
                "1 message box and 1 transcript",
            );
        };

        const wide = { ...VIEWPORTS.desktop, width: 1440, height: 900 };

        await page.setViewport(wide);
        await page.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
        );
        await see(`document.querySelector("${box}")`);
        await page.evaluate(`window.stayed = true`);

        // 1 tap, in the conversation where the owner asked.
        await send("Put my sessions side by side, each with a brief.");
        await see(
            `document.querySelector(".approval")?.innerText.includes("Turn on workbench.ts?")`,
        );
        assert.equal(app.loader.enabled("workbench.ts"), false);
        assert.deepEqual(await choices(), {});
        await page.type({ selector: box }, "Keep this draft");
        await click({ label: "Turn on" });
        await see(drawn);
        assert.deepEqual(await choices(), chosen);
        await whole();
        assert.equal(await read(`document.querySelector("${box}").value`), "Keep this draft");
        await rest();

        // Undo, while nothing newer was chosen, takes back the views and the switch. Asked again, it comes back.
        const undo = ".notice:not([hidden]):not(.leaving) .notice-action";

        await see(`document.querySelector("${undo}")?.innerText === "Undo"`);
        await click({ selector: undo });
        await see(`!${drawn}`);
        await until(() => !app.loader.enabled("workbench.ts"), "Undo to turn it off");
        assert.deepEqual(await choices(), {});
        await whole();
        await send("Show it again.");
        await see(`document.querySelector(".approval")`);
        await click({ label: "Turn on" });
        await see(`document.querySelector(".workbench-brief textarea")`);
        await rest();

        // The brief: the person writes it, and Pi reads the same one with its tool.
        await page.type({ selector: ".workbench-brief textarea" }, "Beds that a child can reach");
        // Another session works while the person writes: the app draws again, and the words that are not saved yet stay.
        await say(app, seeds, "Which seeds do I have?");
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(
            await read(`document.querySelector(".workbench-brief textarea").value`),
            "Beds that a child can reach",
        );
        await page.type({ selector: ".workbench-brief form input" }, "No bed is over 60 cm", {
            submit: true,
        });
        await see(`document.querySelector(".workbench-point input")`);
        await click({ selector: ".workbench-point input" });
        await until(async () => /"done":true/.test(await brief()), "the point to be done");
        await send("Are we done?");
        await see(`document.querySelector(".transcript").innerText.includes("1 of 1 done")`);
        await rest();
        assert.match(await brief(), /Beds that a child can reach/);

        // A second drop-in fills the first one's point, with its own tap. It asks both services: the brief, and the tab.
        await send("And show me there what waits for me.");
        await see(
            `document.querySelector(".approval")?.innerText.includes("Turn on workbench-next.ts?")`,
        );
        await click({ label: "Turn on" });
        const heads = `[...document.querySelectorAll(".workbench-panel header button")].map((each) => each.innerText)`;

        await see(`${heads}.join() === "Brief,Next up"`);
        await rest();
        await shot("brief");

        // An edit of what is on: live, with no question. Then back.
        await send("Call it Waiting.");
        await see(`${heads}.join() === "Brief,Waiting"`);
        await rest();
        assert.equal(await count(".approval"), 0);
        await send("Undo that.");
        await see(`${heads}.join() === "Brief,Next up"`);
        await rest();
        assert.equal(readFileSync(next, "utf8"), saved);
        await shot("wide");
        assert.equal(await read(`window.stayed && location.pathname`), `/s/${id}`);

        // A command that fails, as the example draws it, live. A tap puts it in the brief, and a tap opens its output.
        const failed = '.workbench-step[data-state="error"]';

        await send("Run the check.");
        await see(`document.querySelector('${failed}')`);
        await rest();
        await page.evaluate(
            `[...document.querySelectorAll('${failed} button')].find((each) => each.innerText === "Must pass").click()`,
        );
        await until(async () => /that failed passes/.test(await brief()), "the check in the brief");

        if (await read(`!document.querySelector('${failed}').innerText.includes("61 cm is")`)) {
            await page.evaluate(`document.querySelector('${failed} .workbench-line').click()`);
        }

        await see(`document.querySelector('${failed}').innerText.includes("61 cm is too wide")`);
        await shot("steps");

        // Other sessions beside this one: from the companion's row, then from a row of the app's list. Both are live.
        const panes = `[...document.querySelectorAll(".workbench-pane")].map((each) => each.getAttribute("aria-label")).join()`;
        const tabs = `[...document.querySelectorAll(".workbench-tab")].map((each) => each.innerText.trim() + (each.dataset.place && ":" + each.dataset.place)).join()`;

        await click({ label: "Next up" });
        await see(`document.querySelector(".workbench-next")?.innerText.includes("Waits for you")`);
        await click({ selector: ".workbench-next button:last-child" });
        await see(`${panes} === "Map tiles load twice"`);
        // The app's own list, over the window: the button of a row, with the keyboard.
        await click({ label: "Sessions" });
        const row = `[...document.querySelectorAll('[data-part~="session-row"]')].find((each) => each.innerText.includes("Seed order"))`;
        const beside = `${row}.querySelector('[aria-label="Open beside"]')`;

        // Even without hover, the keyboard must reach the action. Hidden buttons must not take taps.
        await page.setViewport({ ...wide, mobile: true });
        await see(`matchMedia('(hover: none)').matches && ${beside}`);
        assert.equal(await read(`getComputedStyle(${beside}).pointerEvents`), "none");
        await page.evaluate(`${row}.querySelector('[data-part~="session-button"]').focus()`);
        await page.press("Tab");
        assert.equal(
            await read(`document.activeElement === ${beside}`),
            true,
            "Tab reaches Open beside",
        );
        await see(`getComputedStyle(${beside}).opacity === "1"`);
        await page.press("Enter");
        await see(`${panes} === "Map tiles load twice,Seed order for spring"`);
        await page.press("Escape");
        await page.setViewport(wide);
        await see(
            `document.querySelectorAll(".workbench-pane .workspace-reader-scroll p").length >= 4`,
        );
        await whole();
        await say(app, seeds, "Garlic first, then onions.");
        await see(`document.querySelector(".workbench-side").innerText.includes("Garlic first")`);
        // From under the tabs to the end of the window: the session in front, its message box, and the side.
        assert.deepEqual(
            await read(`(() => {
                const box = (selector) => document.querySelector(selector).getBoundingClientRect();
                const split = box(".workbench-split");
                const { bottom } = box(".workbench");
                const fills = (selector) => Math.abs(box(selector).top - split.top) <= 1 && Math.abs(box(selector).bottom - split.bottom) <= 1;

                return [fills(".workbench-front"), fills(".workbench-side"), split.bottom - box("${box}").bottom < 120, Math.abs(split.bottom - bottom) <= 1 && bottom > innerHeight - 24];
            })()`),
            [true, true, true, true],
        );
        await shot("panes");

        // Open in a pane: that session comes to the front, with the one message box, and this one takes its place.
        const main = `document.querySelector(".workbench-front")`;

        await page.type({ selector: box }, "A draft for the beds");
        await page.evaluate(`${main}.firstElementChild.dataset.kept = "yes"`);
        await page.evaluate(
            `[...document.querySelectorAll('.workbench-pane[aria-label="Seed order for spring"] button')].find((each) => each.innerText === "Open").click()`,
        );
        await see(`location.pathname === "/s/${seeds}"`);
        await see(`${panes} === "Map tiles load twice,Plan the raised beds"`);
        await see(
            `${tabs} === "Plan the raised beds:beside,Map tiles load twice:beside,Seed order for spring:front"`,
        );
        await whole();
        assert.equal(await read(`document.querySelector("${box}").value`), "");
        assert.equal(
            await read(`${main}.firstElementChild.dataset.kept`),
            "yes",
            "not mounted again",
        );
        // The tab leads back, and the draft is there. Open changed the route just now.
        await settled();
        await click({ selector: ".workbench-tab .workbench-name" });
        await see(`location.pathname === "/s/${id}"`);
        await see(`document.querySelector("${box}").value === "A draft for the beds"`);
        await see(`${panes} === "Map tiles load twice,Seed order for spring"`);

        // A file goes to the brief from the bar over it.
        await page.evaluate(
            `(await import("/points.js")).serviceOf("pocket-files").open({ path: "beds.md" })`,
        );
        await see(`document.querySelector('[aria-label="Add to the brief"]')`);
        // The file's sheet opened just after the tap on the tab.
        await settled();
        await click({ selector: '[aria-label="Add to the brief"]' });
        await until(async () => /beds\.md is right/.test(await brief()), "the file in the brief");
        await shot("files");
        await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").hide()`);

        // The width is the person's: with the keyboard, and kept in this browser.
        const width = `Math.round(document.querySelector(".workbench-side").getBoundingClientRect().width)`;

        await see(`document.querySelector(".workbench-grip")`);
        const before = await read<number>(width);

        await page.evaluate(`document.querySelector(".workbench-grip").focus()`);
        await page.press("ArrowRight");
        await see(`${width} === ${before - 24}`);
        // The mouse drags the edge away and back to where it was: the width stays.
        await page.evaluate(`(() => {
            const grip = document.querySelector(".workbench-grip");
            const { x, y } = grip.getBoundingClientRect();
            const at = (type, clientX, buttons) =>
                grip.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX, clientY: y + 9, buttons }));

            at("pointerdown", x, 1);
            at("pointermove", x - 40, 1);
            window.dragged = ${width};
            at("pointermove", document.querySelector(".workbench-split").getBoundingClientRect().right - ${before - 24}, 1);
            at("pointerup", x, 0);
        })()`);
        await see(`dragged > ${before} && ${width} === ${before - 24}`);
        await page.navigate(`${base}/s/${id}`);
        await see(`document.querySelector(".workbench-grip") && ${width} === ${before - 24}`);
        // The earlier call of the tool, from the stored session: its group, its line, and what the module draws of it.
        const group = `[...document.querySelectorAll(".transcript button")].find((each) => each.innerText.startsWith("Read the brief"))`;

        await see(group);
        await page.evaluate(`${group}.scrollIntoView({ block: "center" }); ${group}.click()`);
        const step = `[...document.querySelectorAll(".transcript button")].find((each) => each.innerText.includes("1 of 1 done"))`;

        await see(step);
        await page.evaluate(`${step}.click()`);
        await see(`document.querySelector(".transcript .workbench-brief li[data-done=true]")`);
        await shot("tool");
        // The edit and the failed command too, in the groups of the stored session.
        await page.evaluate(
            `for (const each of document.querySelectorAll('.transcript [aria-expanded="false"]')) { each.click(); }`,
        );
        await see(`document.querySelector('${failed}')`);
        await see(
            `[...document.querySelectorAll('.workbench-step[data-state="done"]')].some((each) => each.innerText.includes("+1 −1"))`,
        );

        // Home has the way back.
        await page.navigate(`${base}/`);
        await see(`document.querySelector(".workbench-resume")`);
        await shot("home");
        await click({ selector: ".workbench-resume" });
        await see(`location.pathname === "/s/${id}" && ${drawn}`);

        // A phone keeps the app's own window, and the brief is a panel of the app.
        await page.setViewport(VIEWPORTS.mobile);
        await see(`!${drawn}`);
        await whole();
        assert.equal(await read(`document.documentElement.scrollWidth <= innerWidth`), true);
        await shot("phone");
        await page.setViewport(wide);
        await see(drawn);

        // Safe mode runs no drop-in, and the app works. Out of it, the choice is still there.
        await page.navigate(`${base}/s/${id}?noext=1`);
        await whole();
        assert.equal(await read(`(await import("/safe-mode.js")).safeMode()`), true);
        assert.equal(await read(`!${drawn}`), true);
        await page.evaluate(`(await import("/safe-mode.js")).leaveSafeMode()`);
        await see(drawn);
        await whole();

        // Off: the app's own window at once, and the companion waits for its point without an error.
        await page.type({ selector: box }, "Still here");
        await app.setExtensionEnabled(owner(app), "workbench.ts", false);
        await see(`!${drawn}`);
        await whole();
        assert.equal(await read(`document.querySelector("${box}").value`), "Still here");
        await app.setExtensionEnabled(owner(app), "workbench.ts", true);
        await see(`${drawn} && ${heads}.join() === "Brief,Next up"`);
        await until(
            async () => /beds\.md is right/.test(await brief()),
            "the brief to be there again",
        );
        assert.deepEqual(
            page.logs().filter(({ level }) => level === "error"),
            [],
        );
    },
);
