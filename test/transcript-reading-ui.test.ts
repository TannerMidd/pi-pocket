import {
    cleanUp,
    lastText,
    loadTools,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

after(cleanUp);

test(
    "skill reads are visible in folded activity and deduplicated within a turn",
    { skip: findBrowser() === undefined ? "Chromium not installed" : false },
    async (t) => {
        const manual = join(work, "skills", "visual-explainer", "SKILL.md");
        const batch = join(work, "skills", "artifact-design", "SKILL.md");
        const missing = join(work, "skills", "missing", "SKILL.md");

        for (const [name, path] of [
            ["visual-explainer", manual],
            ["artifact-design", batch],
        ] as const) {
            mkdirSync(join(path, ".."), { recursive: true });
            writeFileSync(
                path,
                `---\nname: ${name}\ndescription: A test skill.\n---\nTest instructions.`,
            );
        }

        let round = 0;
        const model = scriptedModel((request) => {
            if (lastText(request as never).role === "user") {
                round = 0;

                return fauxAssistantMessage([fauxToolCall("read", { path: manual })], {
                    stopReason: "toolUse",
                });
            }

            if (round++ === 0) {
                const code = `await Promise.allSettled(${JSON.stringify([manual, batch, missing])}.map(path => tools.read({path})));`;

                return fauxAssistantMessage(
                    [fauxText("I'll check one more skill."), fauxToolCall("codemode", { code })],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("Done.")]);
        });
        const app = await openApp(model);
        const host = "127.0.0.1";
        const server = createServer(
            createHandler({ app, listen: { host, port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: join(root, "skill-chips"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });

        const id = await newSession(app);

        await loadTools(app, id, "codemode");
        await say(app, id, "Make a visual explanation.");
        await say(app, id, "Make another one.");
        await new Promise<void>((resolve) => server.listen(0, host, resolve));
        const base = `http://${host}:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        assert.ok(await page.waitFor({ selector: ".session-row" }));
        await page.evaluate(`
            (await import("/theme.js")).setPrefs({ foldActivity: true, motion: "reduced" });
            (await import("/store.js")).navigate(${Number(id)});
        `);
        assert.ok(await page.waitFor({ selector: ".activity-skills" }));
        const visible = await page.evaluate(`JSON.stringify(
            [...document.querySelectorAll('.activity-skills .chip')].map(chip => ({
                text: chip.textContent.trim().replace(/\\s+/g, ' '),
                folded: chip.closest('.activity').querySelector('.activity-head').ariaExpanded,
                visible: chip.getBoundingClientRect().height > 0,
            }))
        )`);

        assert.deepEqual(
            JSON.parse(visible),
            ["visual-explainer", "artifact-design", "visual-explainer", "artifact-design"].map(
                (name) => ({ text: `Loaded skill: ${name}`, folded: "false", visible: true }),
            ),
        );
    },
);

test(
    "tool steps hold position, and a two-finger release restores follow for the next reply",
    { skip: findBrowser() === undefined ? "Chromium not installed" : false },
    async (t) => {
        const path = "west_line_inspection_summary_and_outstanding_platform_repairs.csv";
        const model = scriptedModel((request) =>
            lastText(request as never).role === "user"
                ? fauxAssistantMessage([fauxToolCall("read", { path })], { stopReason: "toolUse" })
                : fauxAssistantMessage([fauxText("All platforms are accessible.")]),
        );
        const app = await openApp(model);
        const host = "127.0.0.1";
        const handle = createHandler({ app, listen: { host, port: 0 }, restart: () => {} });
        const identity = Promise.withResolvers<void>();
        let hold = false;
        const server = createServer(async (request, response) => {
            if (hold && request.url === "/api/me") {
                await identity.promise;
            }

            await handle(request, response);
        });
        const browsers = new Browsers({
            dataDir: join(root, "reading"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });
        writeFileSync(join(work, path), "Central,1,level access\n".repeat(80));
        const id = await newSession(app);

        await say(app, id, "Check these stops:\n" + "Central, West End, North Park\n".repeat(40));
        await new Promise<void>((resolve) => server.listen(0, host, resolve));
        const base = `http://${host}:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        assert.ok(await page.waitFor({ selector: ".session-row" }));
        await page.evaluate(`
            (await import("/theme.js")).setPrefs({ motion: "reduced" });
            (await import("/store.js")).navigate(${Number(id)});
        `);
        assert.ok(await page.waitFor({ selector: ".step-head" }));
        const state = await page.evaluate(`
            const { store } = await import("/store.js");
            const frame = () => new Promise(requestAnimationFrame);
            const scroller = document.querySelector(".scroller");
            const step = scroller.querySelector(".step-head");
            const bottom = () => scroller.scrollHeight - scroller.clientHeight;

            await document.fonts.ready;
            await frame();
            await frame();
            scroller.scrollTop = bottom();
            const before = step.getBoundingClientRect().top;
            step.focus();
            step.click();
            await frame();
            await frame();
            store.set({ view: { ...store.state.view } });
            await frame();
            const toolbar = scroller.querySelector(".step-toolbar");
            const held = step.getBoundingClientRect().top;
            const open = bottom();
            const jump = document.querySelector(".topbar .jump");

            jump?.focus();
            jump?.click();
            await frame();
            await frame();
            return JSON.stringify({
                drift: held - before,
                clipped: toolbar.scrollWidth > toolbar.clientWidth,
                offered: !!jump,
                focused: document.activeElement === scroller,
                movedBottom: bottom() - open,
                remaining: bottom() - scroller.scrollTop,
            });
        `);

        assert.deepEqual(JSON.parse(state), {
            drift: 0,
            clipped: false,
            offered: true,
            focused: true,
            movedBottom: 0,
            remaining: 0,
        });
        assert.ok(await page.waitFor({ selector: '.reply-status[role="status"]:empty' }));
        await page.evaluate(`
            const status = document.querySelector(".reply-status");
            window.notices = [];
            new MutationObserver(() => {
                if (status.textContent) window.notices.push(status.textContent);
            }).observe(status, { childList: true, subtree: true, characterData: true });
        `);
        await say(app, id, "Check again.");
        assert.ok(await page.waitFor({ selector: ".reply-status:not(:empty)" }));
        const notices = await page.evaluate("return JSON.stringify(window.notices)");

        assert.deepEqual(JSON.parse(notices), ["Pi replied."]);
        await page.evaluate(`
            const make = (selector, identifier) => new Touch({
                target: document.querySelector(selector), identifier,
            });
            const first = make(".transcript", 1);
            const second = make(".composer-wrap textarea", 2);
            const fire = (touch, type, touches) => touch.target.dispatchEvent(
                new TouchEvent(type, { bubbles: true, changedTouches: [touch], touches }),
            );
            fire(first, "touchstart", [first]);
            fire(second, "touchstart", [first, second]);
            fire(first, "touchend", [second]);
            fire(second, "touchend", []);
        `);
        await say(app, id, "Also check the next stops:\n" + "North Park, Central\n".repeat(45));
        assert.ok(await page.waitFor({ text: "Also check the next stops" }));
        const remaining = await page.evaluate(`
            const scroller = document.querySelector(".scroller");
            return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
        `);

        assert.equal(Number(remaining), 0, "the composer contact must not block follow");

        await until(
            async () => (await page.evaluate("return window.notices.length")) === "2",
            "reply",
        );
        await page.evaluate(`
            document.querySelector(".scroller").scrollTop -= 240;
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
            (await import("/view-cache.js")).saveShown();
        `);
        await until(async () => {
            const saved = await page.evaluate(`
                const { readDevice } = await import("/view-cache.js");
                return !!(await readDevice(${Number(id)}))?.record.place;
            `);

            return saved === "true";
        }, "saved reading position");
        // Let the cached transcript open before identity supplies the actions under each reply.
        hold = true;
        await page.navigate(`${base}/s/${id}`);
        assert.ok(await page.waitFor({ selector: ".scroller .reply" }));
        await until(
            async () =>
                (await page.evaluate(`
                    const scroller = document.querySelector(".scroller");
                    return scroller.scrollTop > 0 && !scroller.querySelector(".answer-actions");
                `)) === "true",
            "the saved place in the offline preview",
        );
        identity.resolve();
        await until(
            async () =>
                (await page.evaluate(`
                    const { viewSynced } = await import("/store.js");
                    return viewSynced(${id});
                `)) === "true",
            "the live transcript",
        );
        const positions = await page.evaluate(`
            const { store } = await import("/store.js");
            const scroller = document.querySelector(".scroller");
            const position = () => [scroller.scrollTop, !!document.querySelector(".topbar .jump")];
            const frame = () => new Promise(requestAnimationFrame);
            await document.fonts.ready;
            await frame();
            const expected = scroller.scrollHeight - scroller.clientHeight - 240;
            const restored = position();

            // Deliver a user row and its short answer together, first for someone else and then for us.
            const append = async (author) => {
                const { view } = store.state;
                const entries = new Map(view.entries);
                const user = view.order.at(-1) + 1;
                const answer = user + 1;
                const prior = Array.from(entries.values()).findLast(row => row.kind === "user");
                entries.set(user, { ...prior, id: user, text: "One more stop?" });
                entries.set(answer, { ...entries.get(user - 1), id: answer });
                store.set({ view: { ...view, entries, order: [...view.order, user, answer],
                    authors: { ...view.authors, [user]: author } } });
                await frame();
                await frame();
            };
            await append("someone-else");
            const remote = position();
            await append(store.state.me.id);
            const end = scroller.scrollHeight - scroller.clientHeight;
            return JSON.stringify({ expected, restored, remote, end, sent: position() });
        `);
        const { expected, end, ...actual } = JSON.parse(positions);

        assert.deepEqual(actual, {
            restored: [expected, true],
            remote: [expected, true],
            sent: [end, false],
        });

        const controls = await page.evaluate(`
            const { setPrefs } = await import("/theme.js");
            setPrefs({ motion: "full" });
            const frame = () => new Promise(requestAnimationFrame);
            const chat = document.querySelector(".scroller");
            const place = async (button) => {
                chat.scrollTop += button.getBoundingClientRect().top - chat.getBoundingClientRect().top - 8;
                button.focus({ preventScroll: true });
                await frame();
            };
            const react = chat.querySelector(".reaction.add");
            await place(react);
            react.click();
            await frame();
            const menu = chat.querySelector(".reaction-picker");
            const choices = [...menu.querySelectorAll("button")];
            const visible = choices.every(button => {
                const r = button.getBoundingClientRect();
                return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            });
            choices[0].focus();
            choices[0].dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
            await frame();
            const restored = menu.inert && document.activeElement === react;
            const head = chat.querySelector(".activity-head");
            const column = chat.querySelector(".transcript");
            await place(head);
            const top = head.getBoundingClientRect().top;
            head.click();
            await frame();
            const moving = column.hasAttribute("data-shifting");
            chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
            const stopped = !column.hasAttribute("data-shifting");
            head.click();
            await frame();
            const closing = column.hasAttribute("data-shifting");
            setPrefs({ motion: "reduced" });
            await frame();
            const interrupted = !column.hasAttribute("data-shifting");
            setPrefs({ motion: "full" });
            head.click();
            setPrefs({ motion: "reduced" });
            await frame();
            return JSON.stringify({ visible, restored, moving, stopped, closing, interrupted,
                skipped: !column.hasAttribute("data-shifting"), drift: head.getBoundingClientRect().top - top });
        `);

        assert.deepEqual(JSON.parse(controls), {
            visible: true,
            restored: true,
            moving: true,
            stopped: true,
            closing: true,
            interrupted: true,
            skipped: true,
            drift: 0,
        });
    },
);

test(
    "a reload at a saved place keeps the reader's row while late pictures draw",
    { skip: findBrowser() === undefined ? "Chromium not installed" : false },
    async (t) => {
        let chart = "";
        const model = scriptedModel(() =>
            fauxAssistantMessage([fauxText(`A chart.\n\n![chart](${chart})\n\nThe crossings.`)]),
        );
        const app = await openApp(model);
        const host = "127.0.0.1";
        const handle = createHandler({ app, listen: { host, port: 0 }, restart: () => {} });
        const server = createServer(async (request, response) => {
            if (request.url?.includes("chart.svg")) {
                await new Promise((resolve) => setTimeout(resolve, 1500));
            }

            await handle(request, response);
        });
        const browsers = new Browsers({
            dataDir: join(root, "pictures"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        });
        writeFileSync(
            join(work, "chart.svg"),
            '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"></svg>',
        );
        const id = await newSession(app);

        chart = `/api/c/${id}/file?path=chart.svg`;

        for (let day = 1; day <= 12; day++) {
            await say(app, id, `Chart ${day}, please.`);
        }

        await new Promise<void>((resolve) => server.listen(0, host, resolve));
        const base = `http://${host}:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const reading = `
            const scroller = document.querySelector(".scroller");
            const top = scroller.getBoundingClientRect().top;
            const row = [...document.querySelectorAll(".transcript > [id]")].find(
                (each) => each.getBoundingClientRect().bottom > top + 8,
            );

            return JSON.stringify([row.id, Math.round(row.getBoundingClientRect().top - top)]);
        `;

        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        assert.ok(await page.waitFor({ selector: ".session-row" }));
        await page.navigate(`${base}/s/${id}`);
        assert.ok(await page.waitFor({ selector: ".md img" }));
        await new Promise((resolve) => setTimeout(resolve, 2500));
        await page.evaluate(`
            document.querySelector(".scroller").scrollTop -= 1000;
            await new Promise((resolve) => setTimeout(resolve, 300));
            (await import("/view-cache.js")).saveShown();
        `);
        const saved = await page.evaluate(reading);

        await until(async () => {
            const keep = await page.evaluate(`
                const { readDevice } = await import("/view-cache.js");
                return (await readDevice(${Number(id)}))?.record.place?.keep ?? 0;
            `);

            return Number(keep) > 1000;
        }, "the saved place");
        await page.navigate(`${base}/s/${id}`);
        await until(
            async () =>
                (await page.evaluate(`
                    const view = document.querySelector(".scroller").getBoundingClientRect();
                    const pictures = [...document.querySelectorAll(".md img")].filter((each) => {
                        const { top, bottom } = each.getBoundingClientRect();

                        return bottom >= view.top && top < view.bottom;
                    });

                    return pictures.length > 0 && pictures.every((each) => each.complete);
                `)) === "true",
            "the late pictures",
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.equal(await page.evaluate(reading), saved);
    },
);
