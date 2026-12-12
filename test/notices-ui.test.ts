import { type App, cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

type Box = { top: number; bottom: number; left: number; right: number };

const overlaps = (a: Box, b: Box) =>
    a.top < b.bottom && b.top < a.bottom && a.left < b.right && b.left < a.right;

/** The session at phone size, with no notice and no sheet. */
async function fresh(): Promise<void> {
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/s/${session}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".topbar .title-main")?.textContent.length > 0)`,
            )) === true,
        "the session's top bar",
        20_000,
    );
}

/** Show notices, then wait until the stack has measured its room. */
async function show(notices: [string, string][]): Promise<void> {
    await page.evaluate(`
        const { notify } = await import("/notices.js");

        for (const [level, message] of ${JSON.stringify(notices)}) {
            notify(level, message);
        }
    `);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".notices")?.style.getPropertyValue("--notice-top") !== "")`,
            )) === true,
        "the notices",
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
}

const clear = () =>
    page.evaluate(`
        const { dismiss } = await import("/notices.js");
        const { store } = await import("/store.js");

        for (const notice of store.state.notices) {
            dismiss(notice.id);
        }
    `);

/** The boxes of the notices that show, and of the controls they must leave clear. */
const boxes = (selectors: string[]) =>
    inPage<{ notices: Box[]; more: string | null; controls: (Box | null)[] }>(`
        const box = (element) => {
            const { top, bottom, left, right } = element.getBoundingClientRect();

            return { top, bottom, left, right };
        };

        return JSON.stringify({
            notices: [...document.querySelectorAll(".notice:not([hidden], .leaving)")].map(box),
            more: document.querySelector(".notices-more")?.textContent.trim() ?? null,
            controls: ${JSON.stringify(selectors)}.map((selector) => {
                const element = document.querySelector(selector);

                return element ? box(element) : null;
            }),
        });
    `);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "notices-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    session = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await fresh();
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("notices leave the top bar clear, show two on a phone, and keep an error", real, async () => {
    await fresh();
    await show([
        ["error", "Could not reach the server."],
        ["info", "Copied the link."],
        ["info", "Show thinking: open"],
        ["warning", "Update available."],
        ["info", "Archived the session."],
    ]);

    const { notices, more, controls } = await boxes([
        ".topbar-back",
        ".topbar .title-open",
        '.topbar [aria-label="Menu"]',
    ]);

    assert.equal(notices.length, 2);
    assert.equal(more, "+3 more");

    for (const control of controls) {
        assert.ok(control, "the top bar's controls");

        for (const notice of notices) {
            assert.equal(overlaps(notice, control), false, "a notice over the top bar");
        }
    }

    const error = await inPage<{ sign: boolean; word: string; hidden: boolean }>(`
        const error = document.querySelector(".notice.error");

        return JSON.stringify({
            sign: error.querySelector(".notice-sign") !== null,
            word: error.querySelector(".notice-level")?.textContent ?? "",
            hidden: error.hidden,
        });
    `);

    assert.deepEqual(error, { sign: true, word: "Error: ", hidden: false });
    await page.evaluate(`document.querySelector(".notices-more").click()`);
    await until(async () => (await boxes([])).notices.length === 5, "all five, after +3 more");
    await clear();
});

/** A fork that failed, then Fork and Archive: two errors, then notices that offer Undo and Show. */
const forkAndArchive = `
    const { notify } = await import("/notices.js");

    notify("error", "Read-only trial.");
    notify("error", "The session is busy.");
    notify("info", "Forked “Measure the walk to the quay”.");
    notify("info", "Archived “Measure the walk to the quay”. Tap to undo.", () => {});
    notify("info", "“Measure the walk to the quay” keeps 2 repeating schedules running. Tap to see them.", () => {});
`;

/** The texts of the notices that show. */
const shownTexts = () =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".notice:not([hidden], .leaving)")].map((each) => each.textContent))`,
    );

for (const size of ["desktop", "mobile"] as const) {
    test(
        `after Fork and Archive, an Undo stays in sight over older errors (${size})`,
        real,
        async () => {
            await page.setViewport(VIEWPORTS[size]);
            await page.navigate(`${base}/`);
            await until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".splash-actions, .home-list .session-tabs") !== null)`,
                    )) === true,
                "Home",
                20_000,
            );
            await page.evaluate(forkAndArchive);
            await new Promise((resolve) => setTimeout(resolve, 600));

            const texts = await shownTexts();

            assert.ok(
                texts.some((text) => text.includes("Tap to undo")),
                `Undo in sight: ${texts.join(" | ")}`,
            );

            const { notices, controls } = await boxes([
                ".splash-actions",
                ".splash-heading",
                ".home-list .session-tabs",
                ".home-list .sessions-head",
            ]);

            for (const control of controls.filter((each) => each !== null)) {
                for (const notice of notices) {
                    assert.equal(overlaps(notice, control), false, "a notice over Home's controls");
                }
            }

            await page.evaluate(`document.querySelector(".notices-more").click()`);
            await until(
                async () =>
                    (await shownTexts()).filter((text) => text.includes("Error")).length === 2,
                "both errors, after +N more",
            );
            await clear();
        },
    );
}

test("with a sheet open, notices leave its title row clear", real, async () => {
    await fresh();
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "menu" })`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".sheet-head") !== null)`,
            )) === true,
        "the menu",
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    await show([
        ["info", "Copied the link."],
        ["error", "Could not rename the session."],
    ]);

    const { notices, controls } = await boxes([".sheet-head"]);

    assert.ok(notices.length >= 1);

    for (const notice of notices) {
        assert.equal(overlaps(notice, controls[0]!), false, "a notice over the sheet's title");
    }

    await clear();
    await page.evaluate(`(await import("/store.js")).closeSheet()`);
});

test(
    "over a modal sheet on a wide screen, notices go above the sheet, not over the sidebar",
    real,
    async () => {
        await fresh();
        await page.setViewport(VIEWPORTS.desktop);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "notifications" })`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".sheet-head") !== null)`,
                )) === true,
            "the Notifications sheet",
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        await show([["error", "Could not fork: the session is busy."]]);

        const { notices, controls } = await boxes([".sheet-head", ".sheet"]);
        const [head, sheet] = controls;

        assert.equal(notices.length, 1);
        assert.ok(head && sheet);

        const middle = (notices[0]!.left + notices[0]!.right) / 2;

        assert.ok(middle > sheet.left && middle < sheet.right, "the notice is not over the sheet");
        assert.equal(overlaps(notices[0]!, head), false, "a notice over the sheet's title");

        // More of them: only the room above the sheet, one notice (the Undo first) with "+N more" beside it, and Tab
        // reaches both from the sheet. At the widest and at a short laptop screen, where that room is the smallest.
        for (const viewport of [
            VIEWPORTS.desktop,
            { width: 1280, height: 720, scale: 1, mobile: false },
        ]) {
            await page.setViewport(viewport);
            await page.evaluate(`
                const { notify } = await import("/notices.js");

                notify("error", "Read-only trial.");
                notify("info", "Forked the session.");
                notify("info", "Archived the session. Click to undo.", () => {});
            `);
            await new Promise((resolve) => setTimeout(resolve, 600));

            const seen = await boxes([".sheet", ".notices-more"]);
            const [box, more] = seen.controls;
            const shown = await inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll(".notice:not([hidden], .leaving)")].map((each) => each.textContent))`,
            );

            assert.equal(seen.notices.length, 1, `${viewport.width}: one notice`);
            assert.match(shown[0]!, /undo/, `${viewport.width}: the Undo shows first`);
            assert.ok(box && more);
            assert.match(seen.more ?? "", /^\+[23] more$/);
            assert.equal(
                overlaps(seen.notices[0]!, box),
                false,
                `${viewport.width}: notice over sheet`,
            );
            assert.equal(overlaps(more, box), false, `${viewport.width}: "+N more" over the sheet`);
            assert.ok(
                more.left >= seen.notices[0]!.right,
                `${viewport.width}: "+N more" beside it`,
            );

            const reached = await inPage<string[]>(`
                const stops = [...document.querySelectorAll(".sheet button:not(:disabled)")];

                stops.at(-1).focus();

                const tab = () => {
                    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });

                    document.activeElement.dispatchEvent(event);

                    return document.activeElement.className;
                };

                return JSON.stringify([tab(), tab(), tab()]);
            `);

            assert.match(reached[0]!, /\bnotice\b/, `${viewport.width}: Tab reaches the notice`);
            assert.match(reached[1]!, /notices-more/, `${viewport.width}: Tab reaches "+N more"`);
            assert.doesNotMatch(
                reached[2]!,
                /notice/,
                `${viewport.width}: Tab goes back into the sheet`,
            );

            await clear();
            await new Promise((resolve) => setTimeout(resolve, 300));
        }

        await page.evaluate(`(await import("/store.js")).closeSheet()`);
    },
);

test(
    "on a phone in safe mode, its notice leaves the list's search and tabs clear",
    real,
    async () => {
        await fresh();
        await page.navigate(`${base}/?noext=1`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".notices")?.style.getPropertyValue("--notice-top") !== "" && document.querySelector(".notice") !== null)`,
                )) === true,
            "the safe mode notice",
            20_000,
        );
        await new Promise((resolve) => setTimeout(resolve, 400));

        const { notices, controls } = await boxes([
            ".sessions-head",
            "label.search",
            ".session-tabs",
        ]);

        assert.equal(notices.length, 1);

        for (const control of controls) {
            assert.ok(control);
            assert.equal(
                overlaps(notices[0]!, control),
                false,
                "the notice covers the list's controls",
            );
        }

        await clear();
        await page.navigate(`${base}/?noext=0`);
    },
);

/** Each width from 700px with a modal sheet (Invite, and the wide Gallery), each set of notices over it: what shows. */
async function overModalSheets(
    sets: [string, string, boolean][][],
    check: (
        where: string,
        seen: { covers: boolean; coversHead: boolean; cut: boolean; hover: boolean; first: string },
    ) => void,
): Promise<void> {
    await fresh();

    const sizes = [
        [700, 900],
        [768, 1024],
        [820, 1180],
        [933, 700],
        [1024, 768],
        [1280, 720],
        [1440, 900],
        [1666, 1000],
        [1920, 1080],
    ];

    for (const [width, height] of sizes) {
        await page.setViewport({ width: width!, height: height!, scale: 1, mobile: false });

        for (const type of ["invite", "gallery"]) {
            for (const set of sets) {
                await page.evaluate(`(await import("/store.js")).openSheet({ type: "${type}" })`);
                await until(
                    async () =>
                        (await inPage<boolean>(
                            `return JSON.stringify(document.querySelector(".sheet-head") !== null)`,
                        )) === true,
                    `the ${type} sheet`,
                );
                await new Promise((resolve) => setTimeout(resolve, 450));
                await page.evaluate(`
                    const { notify } = await import("/notices.js");

                    for (const [level, message, acts] of ${JSON.stringify(set)}) {
                        notify(level, message, acts ? () => {} : undefined);
                    }
                `);
                await new Promise((resolve) => setTimeout(resolve, 500));
                check(
                    `${width}x${height} ${type}, ${set.length} notices`,
                    await inPage(`
                        const sheet = [...document.querySelectorAll(".sheet")].at(-1).getBoundingClientRect();
                        const parts = [...document.querySelectorAll(".notice:not([hidden], .leaving), .notices-more")];
                        const covers = parts.some((part) => {
                            const box = part.getBoundingClientRect();

                            return box.bottom > sheet.top + 1 && box.right > sheet.left && box.left < sheet.right;
                        });

                        const head = [...document.querySelectorAll(".sheet")].at(-1).querySelector(".sheet-head").getBoundingClientRect();
                        const text = document.querySelector(".notice:not([hidden], .leaving) .notice-text");

                        return JSON.stringify({
                            covers,
                            coversHead: parts.some((part) => {
                                const box = part.getBoundingClientRect();

                                return box.top < head.bottom - 1 && head.top < box.bottom - 1 && box.right > head.left && box.left < head.right;
                            }),
                            cut: text ? text.scrollWidth > text.clientWidth + 1 : false,
                            hover: matchMedia("(hover: hover)").matches,
                            first: document.querySelector(".notice:not([hidden], .leaving)")?.textContent ?? "",
                        });
                    `),
                );
                await clear();
                await page.evaluate(`(await import("/store.js")).closeSheet()`);
                await new Promise((resolve) => setTimeout(resolve, 300));
            }
        }
    }
}

const UNDO: [string, string, boolean] = ["info", "Archived the session. Click to undo.", true];

test("over any modal sheet, at every width from 700px, notices stay above it", real, async () => {
    await overModalSheets(
        [
            [["error", "Could not fork: the session is busy.", false]],
            [
                ["error", "Could not fork: the session is busy.", false],
                ["error", "Read-only trial.", false],
                UNDO,
                ["info", "Copied the link.", false],
            ],
        ],
        (where, seen) => assert.equal(seen.covers, false, `${where}: a notice over the sheet`),
    );
});

test(
    "a notice long enough for two lines stays readable and clear of a modal sheet's title",
    real,
    async () => {
        const long =
            "Could not turn on notifications for this device. This browser did not keep its notification sign-in. Turn notifications on again, then try once more from this sheet.";

        // Where a pointer can hover, it takes one cut line above the sheet; on touch it shows whole, under the sheet's title
        // row when the room above is too small. This test browser has no hover: a mouse's case is checked by hand.
        await overModalSheets([[["error", long, false]]], (where, seen) => {
            if (seen.hover) {
                assert.equal(seen.covers, false, `${where}: a long notice over the sheet`);
            } else {
                assert.equal(seen.cut, false, `${where}: a long notice cut on touch`);
                assert.equal(
                    seen.coversHead,
                    false,
                    `${where}: a long notice over the sheet's title`,
                );
            }
        });
    },
);

test("above a modal sheet, an Undo shows before a newer notice", real, async () => {
    await overModalSheets([[UNDO, ["info", "Copied the link.", false]]], (where, seen) =>
        assert.match(seen.first, /undo/, `${where}: the Undo shows first`),
    );
});

/** Open the Invite sheet at a size, show notices over it, and say where they are against it. */
async function overInvite(
    viewport: { width: number; height: number; scale: number; mobile: boolean },
    set: [string, string, boolean][],
): Promise<{
    over: string;
    shown: number;
    coversHead: boolean;
    coversSheet: boolean;
    cut: boolean;
}> {
    await page.setViewport(viewport);
    await page.navigate(`${base}/s/${session}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".topbar .title-main")?.textContent.length > 0)`,
            )) === true,
        "the session",
        20_000,
    );
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "invite" })`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".sheet-head") !== null)`,
            )) === true,
        "the Invite sheet",
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    await page.evaluate(`
        const { notify } = await import("/notices.js");

        for (const [level, message, acts] of ${JSON.stringify(set)}) {
            notify(level, message, acts ? () => {} : undefined);
        }
    `);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const seen = await inPage<{
        over: string;
        shown: number;
        coversHead: boolean;
        coversSheet: boolean;
        cut: boolean;
    }>(`
        const sheet = [...document.querySelectorAll(".sheet")].at(-1);
        const box = sheet.getBoundingClientRect();
        const head = sheet.querySelector(".sheet-head").getBoundingClientRect();
        const parts = [...document.querySelectorAll(".notice:not([hidden], .leaving), .notices-more")].map((part) =>
            part.getBoundingClientRect(),
        );
        const meets = (a, b) => a.top < b.bottom - 1 && b.top < a.bottom - 1 && a.left < b.right && b.left < a.right;
        const text = document.querySelector(".notice:not([hidden], .leaving) .notice-text");

        return JSON.stringify({
            over: document.querySelector(".notices").dataset.over ?? "",
            shown: document.querySelectorAll(".notice:not([hidden], .leaving)").length,
            coversHead: parts.some((part) => meets(part, head)),
            coversSheet: parts.some((part) => meets(part, box)),
            cut: text ? text.scrollWidth > text.clientWidth + 1 || text.scrollHeight > text.clientHeight + 1 : false,
        });
    `);

    await clear();
    await page.evaluate(`(await import("/store.js")).closeSheet()`);
    await new Promise((resolve) => setTimeout(resolve, 300));

    return seen;
}

const THREE: [string, string, boolean][] = [
    ["error", "Could not fork: the session is busy.", false],
    ["error", "Read-only trial.", false],
    UNDO,
];
const LONG =
    "Could not turn on notifications for this device. This browser did not keep its notification sign-in. Turn notifications on again, then try once more from this sheet.";

test(
    "a phone on its side keeps the phone's sheet rule, and a short screen keeps the sheet's title clear",
    real,
    async () => {
        for (const [width, height] of [
            [568, 320],
            [667, 375],
            [699, 400],
        ]) {
            for (const set of [[THREE[0]!], THREE, [["error", LONG, false]] as typeof THREE]) {
                const seen = await overInvite(
                    { width: width!, height: height!, scale: 2, mobile: true },
                    set,
                );
                const where = `${width}x${height}, ${set[0]![1] === LONG ? "a long notice" : `${set.length} notices`}`;

                assert.notEqual(
                    seen.over,
                    "sheet",
                    `${where}: a bottom sheet taken for a modal one`,
                );
                assert.equal(seen.coversHead, false, `${where}: a notice over the sheet's title`);
            }
        }

        for (const [width, height] of [
            [700, 400],
            [844, 390],
        ]) {
            for (const set of [[THREE[0]!], THREE]) {
                const seen = await overInvite(
                    { width: width!, height: height!, scale: 2, mobile: true },
                    set,
                );

                assert.equal(
                    seen.coversHead,
                    false,
                    `${width}x${height}, ${set.length}: over the sheet's title`,
                );
            }
        }

        const portrait = await overInvite(VIEWPORTS.mobile, THREE);

        assert.equal(portrait.over, "", "390x844: a phone's sheet is no modal one");
        assert.equal(portrait.coversHead, false);
    },
);

test(
    "on a touch tablet, a long notice by a modal sheet shows whole, clear of the sheet's title",
    real,
    async () => {
        for (const [width, height] of [
            [820, 1180],
            [1180, 820],
        ]) {
            const seen = await overInvite(
                { width: width!, height: height!, scale: 2, mobile: true },
                [["error", LONG, false]],
            );
            const where = `${width}x${height}`;

            assert.equal(
                seen.cut,
                false,
                `${where}: the notice is cut, with no way to read it on touch`,
            );
            assert.equal(seen.coversHead, false, `${where}: a notice over the sheet's title`);
        }
    },
);

test('"+N more" is not in the live region, so it is not read out', real, async () => {
    await fresh();
    await show([
        ["error", "Could not reach the server."],
        ["info", "Copied the link."],
        ["info", "Archived the session."],
    ]);

    const live = await inPage<boolean>(
        `return JSON.stringify(Boolean(document.querySelector(".notices-more")?.closest("[aria-live], [role=status]")))`,
    );
    const region = await inPage<number>(
        `return JSON.stringify(document.querySelectorAll("[role=status] .notice").length)`,
    );

    assert.equal(live, false);
    assert.ok(region >= 1, "the notices themselves are still read out");
    await clear();
});

test(
    'an error pushed out while it waits behind "+N more" leaves no countdown behind',
    real,
    async () => {
        await fresh();

        const left = await inPage<number>(`
        const { notify, noticeLeft } = await import("/notices.js");
        const first = notify("error", "The first error.");

        notify("error", "The second error.");
        notify("error", "The third error.");
        await new Promise((resolve) => setTimeout(resolve, 400));

        for (let n = 4; n <= 10; n++) {
            notify("error", "Error " + n + ".");
        }

        await new Promise((resolve) => setTimeout(resolve, 400));

        return JSON.stringify(noticeLeft(first));
    `);

        assert.equal(left, 0);
        await clear();
    },
);

test("the first swipe up puts a new notice away", real, async () => {
    await fresh();
    await show([["error", "Could not reach the server."]]);

    // A touch also points at the notice, which holds its countdown: the drag must go on through that draw.
    const left = await inPage<number>(`
        const notice = document.querySelector(".notice");
        const { left, width, bottom } = notice.getBoundingClientRect();
        const at = (y) => new Touch({ identifier: 1, target: notice, clientX: left + width / 2, clientY: y });
        const send = (type, y) =>
            notice.dispatchEvent(
                new TouchEvent(type, {
                    touches: type === "touchend" ? [] : [at(y)],
                    changedTouches: [at(y)],
                    bubbles: true,
                    cancelable: true,
                }),
            );
        const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 30)));

        notice.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "touch" }));
        send("touchstart", bottom - 6);
        await frame();

        for (let step = 1; step <= 8; step++) {
            send("touchmove", bottom - 6 - step * 8);
            await frame();
        }

        send("touchend", bottom - 70);
        await new Promise((resolve) => setTimeout(resolve, 600));

        const { store } = await import("/store.js");

        return JSON.stringify(store.state.notices.length);
    `);

    assert.equal(left, 0);
});

test("a drag to close goes on when its element draws again as the touch starts", real, async () => {
    await fresh();

    // As a notice does: the touch points at the element, and it draws again, while the finger is down.
    const closed = await inPage<boolean>(`
        const { h, render } = await import("/vendor/preact.mjs");
        const { useRef, useState } = await import("/vendor/preact-hooks.mjs");
        const { useDragToClose } = await import("/gestures.js");
        const host = document.body.appendChild(document.createElement("div"));
        let closed = false;

        function Tile() {
            const ref = useRef(null);
            const [pointed, setPointed] = useState(false);

            useDragToClose(ref, { dir: "up", onClose: () => (closed = true), scrim: ref });

            return h("div", {
                ref,
                class: pointed ? "pointed" : "",
                onPointerEnter: () => setPointed(true),
                style: "position: fixed; top: 200px; left: 20px; width: 300px; height: 44px",
            });
        }

        const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 30)));

        render(h(Tile), host);
        await frame();
        await frame();

        const tile = host.firstChild;
        const at = (y) => new Touch({ identifier: 1, target: tile, clientX: 100, clientY: y });
        const send = (type, y) =>
            tile.dispatchEvent(
                new TouchEvent(type, {
                    touches: type === "touchend" ? [] : [at(y)],
                    changedTouches: [at(y)],
                    bubbles: true,
                    cancelable: true,
                }),
            );

        tile.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "touch" }));
        send("touchstart", 238);
        await frame();

        for (let step = 1; step <= 8; step++) {
            send("touchmove", 238 - step * 8);
            await frame();
        }

        send("touchend", 174);
        render(null, host);
        host.remove();

        return JSON.stringify(closed);
    `);

    assert.equal(closed, true);
});
