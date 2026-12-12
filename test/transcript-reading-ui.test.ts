import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

// The tests share the folders of `helpers.ts`: remove them after the last one.
after(cleanUp);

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
            // The way to the bottom takes a row under the conversation: measure the content, not its window.
            const open = scroller.scrollHeight;
            const jump = document.querySelector(".jump");

            jump?.click();
            await frame();
            await frame();
            return JSON.stringify({
                drift: held - before,
                clipped: toolbar.scrollWidth > toolbar.clientWidth,
                offered: !!jump,
                movedBottom: scroller.scrollHeight - open,
                remaining: bottom() - scroller.scrollTop,
            });
        `);

        assert.deepEqual(JSON.parse(state), {
            drift: 0,
            clipped: false,
            offered: true,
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
            const position = () => [scroller.scrollTop, !!document.querySelector(".jump")];
            const frame = () => new Promise(requestAnimationFrame);
            await document.fonts.ready;
            await frame();
            // 240 above the bottom as it was saved, before the way to the bottom took its row.
            const row = document.querySelector(".jump-row")?.offsetHeight ?? 0;
            const expected = scroller.scrollHeight - scroller.clientHeight - row - 240;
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

        // The reader scrolls while the restored place still holds for what draws late. A view that comes before the
        // scroll event redraws the rows first: the page stays where the reader sent it, and the hold does not pull it back.
        hold = false;
        // First the server's own rows, without the two written into the store above.
        await page.navigate(`${base}/s/${id}`);
        await until(
            async () =>
                (await page.evaluate(`
                    const { viewSynced } = await import("/store.js");
                    return viewSynced(${id});
                `)) === "true",
            "the server's rows",
        );
        await page.evaluate(`
            await new Promise((resolve) => setTimeout(resolve, 1500));
            document.querySelector(".scroller").scrollTop -= 600;
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
            (await import("/view-cache.js")).saveShown();
        `);
        await until(async () => {
            const keep = await page.evaluate(`
                const { readDevice } = await import("/view-cache.js");
                return (await readDevice(${Number(id)}))?.record.place?.keep ?? 0;
            `);

            return Number(keep) >= 600;
        }, "the place saved again");
        await page.navigate(`${base}/s/${id}`);
        const scrolled = await page.evaluate(`
            const frame = () => new Promise(requestAnimationFrame);
            const { store, viewSynced } = await import("/store.js");
            const until = performance.now() + 5000;
            const holding = () =>
                viewSynced(${id}) && document.querySelector(".scroller")?.style.overflowAnchor === "none";

            while (!holding() && performance.now() < until) {
                await frame();
            }

            const scroller = document.querySelector(".scroller");
            const top = scroller.scrollTop;
            const held = holding();
            const { view } = store.state;

            scroller.scrollTop -= 400;
            store.set({ view: { ...view, entries: new Map(view.entries) } });
            await new Promise((resolve) => setTimeout(resolve, 1500));

            return JSON.stringify({ held, moved: top - scroller.scrollTop });
        `);

        assert.deepEqual(JSON.parse(scrolled), { held: true, moved: 400 });

        // At the end, what draws late keeps coming: also in the time between the scroll to the end and its scroll
        // event. The reader stays at the end, as when End is pressed while it draws; their own scroll up ends that.
        await page.evaluate(`
            const scroller = document.querySelector(".scroller");

            scroller.scrollTop = scroller.scrollHeight;
            await new Promise((resolve) => setTimeout(resolve, 300));
            scroller.tabIndex = -1;
            scroller.focus({ preventScroll: true });
            window.late = document.createElement("div");
            document.querySelector(".transcript > :last-child").append(window.late);
            // Grow after the transcript has scrolled for the last growth, and before its scroll event.
            window.draw = async (times) => {
                for (let grown = 0; grown < times; grown++) {
                    window.late.style.height = window.late.offsetHeight + 150 + "px";
                    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
                }

                await new Promise((resolve) => setTimeout(resolve, 300));
                const left = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;

                return { left: Math.round(left), way: !!document.querySelector(".jump") };
            };
        `);
        const atEnd = await page.evaluate("return JSON.stringify(await window.draw(8))");

        await page.evaluate(`document.querySelector(".scroller").scrollTop -= 700`);
        await page.press("End");
        const ended = await page.evaluate("return JSON.stringify(await window.draw(8))");

        await page.scroll(undefined, -300);
        const away = await page.evaluate("return JSON.stringify(await window.draw(4))");

        assert.deepEqual(
            [JSON.parse(atEnd), JSON.parse(ended), JSON.parse(away).way],
            [{ left: 0, way: false }, { left: 0, way: false }, true],
        );
        assert.ok(JSON.parse(away).left >= 300, `the reader's scroll up stays: ${away}`);

        // A small scroll up, still nearer the end than a follow reaches, ends the follow as well: what grows after it
        // leaves the reader where they put the page.
        await page.press("End");
        await page.evaluate("return JSON.stringify(await window.draw(2))");
        await page.scroll(undefined, -20);
        const small = JSON.parse(
            await page.evaluate(`
                const scroller = document.querySelector(".scroller");

                await new Promise((resolve) => setTimeout(resolve, 300));
                const top = scroller.scrollTop;
                const drawn = await window.draw(4);

                return JSON.stringify({ ...drawn, moved: Math.round(scroller.scrollTop - top) });
            `),
        );

        assert.ok(
            small.left >= 300 && small.way && small.moved === 0,
            `a 20 px scroll up stays: ${JSON.stringify(small)}`,
        );

        // End with the focus on the page, not in the transcript: it goes to the end at once, not at the next word.
        await page.evaluate(`
            document.querySelector(".scroller").scrollTop -= 700;
            document.activeElement?.blur();
            await new Promise((resolve) => setTimeout(resolve, 300));
        `);
        await page.press("End");
        const fromBody = await page.evaluate(`
            const scroller = document.querySelector(".scroller");

            await new Promise((resolve) => setTimeout(resolve, 300));

            // The rows' end is in view: the room held below them for the way to the bottom (\`holdJumpRow\`) is no row.
            const hold = document.querySelector(".transcript").style.getPropertyValue("--jump-hold");
            const left = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;

            return Math.max(0, Math.round(left - (parseFloat(hold) || 0)));
        `);

        assert.equal(Number(fromBody), 0, `End from the page goes to the end: ${fromBody}`);
    },
);

test(
    "Show earlier messages keeps the place after a restored place's hold and a new row, and its own hold ends",
    { skip: findBrowser() === undefined ? "Chromium not installed" : false },
    async (t) => {
        const model = scriptedModel(() => fauxAssistantMessage([fauxText("Noted.")]));
        const app = await openApp(model);
        const host = "127.0.0.1";
        const handle = createHandler({ app, listen: { host, port: 0 }, restart: () => {} });
        const server = createServer((request, response) => handle(request, response));
        const browsers = new Browsers({
            dataDir: join(root, "earlier"),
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

        // More rows than a transcript shows at first, so "Show earlier messages" has rows to add above.
        for (let stop = 1; stop <= 66; stop++) {
            await say(app, id, `Stop ${stop}: check the ramp, the lift and the timetable board.`);
        }

        await new Promise<void>((resolve) => server.listen(0, host, resolve));
        const base = `http://${host}:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);

        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        assert.ok(await page.waitFor({ selector: ".session-row" }));
        await page.evaluate(`
            (await import("/theme.js")).setPrefs({ motion: "reduced" });
            (await import("/store.js")).navigate(${Number(id)});
        `);
        assert.ok(await page.waitFor({ text: "Show earlier messages" }));
        await page.evaluate(`
            const scroller = document.querySelector(".scroller");

            scroller.scrollTop = 0;
            await new Promise((resolve) => setTimeout(resolve, 300));
            (await import("/view-cache.js")).saveShown();
        `);
        await until(async () => {
            const keep = await page.evaluate(`
                const { readDevice } = await import("/view-cache.js");
                return (await readDevice(${Number(id)}))?.record.place?.keep ?? 0;
            `);

            return Number(keep) > 1000;
        }, "the saved place");
        await page.navigate(`${base}/s/${id}`);
        const moved = await page.evaluate(`
            const { store, viewSynced } = await import("/store.js");
            const frame = () => new Promise(requestAnimationFrame);
            const until = performance.now() + 5000;
            const scroller = () => document.querySelector(".scroller");
            const holding = () => viewSynced(${id}) && scroller()?.style.overflowAnchor === "none";

            while (!holding() && performance.now() < until) {
                await frame();
            }

            const held = holding();

            // The hold ends by itself. Then a row comes at the end (a reply, the live line, a question).
            await new Promise((resolve) => setTimeout(resolve, 2000));
            const { view } = store.state;
            const entries = new Map(view.entries);
            const row = view.order.at(-1) + 1;

            entries.set(row, { ...entries.get(row - 1), id: row });
            store.set({ view: { ...view, entries, order: [...view.order, row] } });
            await frame();
            await frame();
            const first = document.querySelector(".transcript > [id^=entry-]");
            const before = first.getBoundingClientRect().top;
            const button = Array.from(document.querySelectorAll("button")).find((each) =>
                each.textContent.includes("Show earlier messages"),
            );

            // The hold's timer can fire a little before its end by the page's clock: the hold must still end.
            const real = window.setTimeout;

            window.setTimeout = (run, ms, ...rest) => real(run, ms === 1200 ? ms - 2 : ms, ...rest);
            button.click();
            await new Promise((resolve) => real(resolve, 1000));
            const moved = Math.round(first.getBoundingClientRect().top - before);

            await new Promise((resolve) => real(resolve, 1500));
            window.setTimeout = real;

            return JSON.stringify({ held, moved, anchor: scroller().style.overflowAnchor });
        `);

        assert.deepEqual(JSON.parse(moved), { held: true, moved: 0, anchor: "" });

        // Earlier rows again, and a jump to a message during their hold: it ends the hold, also when nothing scrolls.
        const revealed = await page.evaluate(`
            const frame = () => new Promise(requestAnimationFrame);
            const scroller = document.querySelector(".scroller");
            const button = Array.from(document.querySelectorAll("button")).find((each) =>
                each.textContent.includes("Show earlier messages"),
            );

            button.click();
            await frame();
            await frame();
            const held = scroller.style.overflowAnchor === "none";

            document.dispatchEvent(new Event("pocket:reveal"));
            await new Promise((resolve) => setTimeout(resolve, 1500));

            return JSON.stringify({ held, anchor: scroller.style.overflowAnchor });
        `);

        assert.deepEqual(JSON.parse(revealed), { held: true, anchor: "" });

        // The way to the bottom in this session, which was never at its end: what draws before the scroll event is
        // followed too.
        const jumped = await page.evaluate(`
            const scroller = document.querySelector(".scroller");
            const late = document.createElement("div");

            document.querySelector(".transcript > :last-child").append(late);
            await new Promise(requestAnimationFrame);
            document.querySelector(".jump").click();
            late.style.height = "400px";
            await new Promise((resolve) => setTimeout(resolve, 600));
            const hold = document.querySelector(".transcript").style.getPropertyValue("--jump-hold");
            const left = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;

            return JSON.stringify({
                left: Math.max(0, Math.round(left - (parseFloat(hold) || 0))),
                way: !!document.querySelector(".jump-row:not([data-place='reached']) .jump"),
            });
        `);

        assert.deepEqual(JSON.parse(jumped), { left: 0, way: false });
    },
);
