import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Chromium } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const browser = findBrowser();
const real = { skip: browser === undefined ? "no Chromium-based browser on this machine" : false };

/** A phone that unfolds: opened, opened and turned, and folded. */
const UNFOLDED = [932, 704] as const;
const TURNED = [704, 932] as const;
const FOLDED = [370, 850] as const;
const KEYBOARD = 320;
/** Representative Android cover screen. The window changes first on unfolding. */
const ANDROID_COVER = [416, 657] as const;
/** The screen that an iPhone Duo reports, closed and open: a size that no open window has. */
const DUO_SCREEN = [466, 678] as const;

let app: App;
let server: Server;
let chrome: Chromium;
let send: (method: string, params?: Record<string, unknown>) => Promise<any>;
let lead: ConversationId;
let notes: string;

async function run<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
        expression: `(async () => { const { store, navigate } = await import("/store.js"); return ${expression}; })()`,
        returnByValue: true,
        awaitPromise: true,
    });

    assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));

    return result.value;
}

const see = (expression: string, what = expression) =>
    until(() => run<boolean>(`Boolean(${expression})`).catch(() => false), what, 20_000);
const shows = (selector: string) =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].some((each) => each.checkVisibility())`;

/** The window's size. The screen keeps its own while a keyboard takes room from the window. */
async function size(
    [width, height]: readonly [number, number],
    touch = true,
    keyboard = 0,
    [screenWidth, screenHeight]: readonly [number, number] = [width, height],
) {
    await send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: 5 });
    await send("Emulation.setDeviceMetricsOverride", {
        width,
        height: height - keyboard,
        screenWidth,
        screenHeight,
        deviceScaleFactor: 1,
        mobile: touch,
    });
}

async function tap(selector: string) {
    // As a person: the app ignores a quick second tap (back.js).
    await new Promise((resolve) => setTimeout(resolve, 450));
    await see(shows(selector), selector);
    const point = await run(`(() => {
        const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
    })()`);

    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

before(async () => {
    if (browser === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    lead = await newSession(app);
    await app.commands.updateSession(lead, owner(app), { title: "Receipts" });

    for (let index = 0; index < 8; index++) {
        await say(app, lead, `Line ${index}. ${"Some words about receipts. ".repeat(20)}`);
    }

    await app.linkedSessions.start(lead, { title: "Search", message: "Go" }, crypto.randomUUID());
    const { thing } = (await app.things.create(owner(app), {
        name: "Focus timer",
        html: "<p>Timer</p>",
    })) as unknown as { thing: { id: string } };

    ({
        thing: { id: notes },
    } = (await app.things.create(owner(app), {
        name: "Notes",
        html: "<p>Notes</p>",
    })) as unknown as { thing: { id: string } });

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // Chromium on Linux goes back on a swipe by itself: only the app's own swipes are tested. The last list counts.
    chrome = await Chromium.launch(browser, join(root, "touch-layout"), [
        "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,OverscrollHistoryNavigation",
    ]);
    const cdp = chrome.connection;
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

    send = (method, params = {}) => cdp.send(method, params, sessionId);
    await size(ANDROID_COVER);
    await send("Page.navigate", {
        url: `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
    });
    await until(
        async () =>
            (
                await send("Runtime.evaluate", {
                    expression: "location.origin + document.readyState",
                })
            ).result?.value === `${base}complete`,
        "the page",
        20_000,
    );
    await see("store.state.me && document.querySelector('.rail')", "the app");
    await run(
        `(await import("/widget-target.js")).openWidget(${JSON.stringify(thing.id)}, null, { folded: true, focus: false })`,
    );
});

after(async () => {
    chrome?.kill();
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

/** Start on the cover screen. A stored draft alone would also survive a page reload. */
async function startFolded(screen: readonly [number, number]) {
    const session = Number(await newSession(app));
    const loaded = await run("performance.timeOrigin");
    const draft = "Keep this while unfolding";

    await run(`navigate(${session})`);
    await see(shows(".mobile-rail"), "the bottom bar while closed");
    await tap(".composer textarea");
    await send("Input.insertText", { text: draft });

    return async (at: readonly [number, number], layout: "bottom" | "rail" | "rail and list") => {
        await size(at, true, 0, screen);
        await see(`${shows(".mobile-rail")} === ${layout === "bottom"}`, `the bottom bar at ${at}`);
        await see(`${shows(".desktop-rail")} === ${layout !== "bottom"}`, `the side rail at ${at}`);
        await see(
            `${shows(".sidebar .session-row")} === ${layout === "rail and list"}`,
            `the list at ${at}`,
        );
        assert.equal(await run("document.documentElement.scrollWidth"), at[0]);
        assert.equal(await run("performance.timeOrigin"), loaded);
        assert.equal(await run("store.state.conversationId"), session);
        assert.equal(await run(`document.querySelector(".composer textarea").value`), draft);
    };
}

test("an Android foldable opens before its reported screen changes", real, async () => {
    const resize = await startFolded(ANDROID_COVER);

    await resize([616, 816], "rail");
    await resize([816, 616], "rail");
    await resize(ANDROID_COVER, "bottom");
});

test("each size has its layout, and the session, its place, and its draft stay", real, async () => {
    const draft = "Do not lose this";
    // How far under the pane's top the reader's paragraph starts.
    const place = `(() => {
        const row = [...document.querySelectorAll(".transcript p")].find((each) => /Line 4/.test(each.textContent));
        return row.getBoundingClientRect().top - document.querySelector(".pane > .scroller").getBoundingClientRect().top;
    })()`;
    const kept = `Math.abs(${place} + 30) < 4`;
    // The list can already be hidden while its width and the pane's scale still change.
    // Let the resize observer and the resulting scroll run before reading the final position.
    const settled = `(async () => {
        await new Promise(requestAnimationFrame);
        const parts = document.querySelectorAll(".sidebar, .pane, .transcript");
        const animations = [...parts].flatMap((part) => part.getAnimations());
        await Promise.allSettled(animations.map((animation) => animation.finished));
        await new Promise(requestAnimationFrame);
    })()`;

    await size(UNFOLDED);
    await run(`navigate(${Number(lead)})`);
    await see(shows(".topbar .family-context"), "the linked sessions in the top bar");
    await tap(".composer textarea");
    await send("Input.insertText", { text: draft });
    await run(settled);
    await run(`(() => {
        const pane = document.querySelector(".pane > .scroller");
        pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
        // Wait for the scroll that records the reading line before changing the width.
        const ended = new Promise((resolve) => pane.addEventListener("scrollend", resolve, { once: true }));
        pane.scrollTop += ${place} + 30;
        return ended.then(() => true);
    })()`);
    await see(`${kept}`, "the reader's place");

    for (const [at, list, bottom, pills] of [
        [UNFOLDED, true, false, false],
        [FOLDED, false, true, true],
        [TURNED, false, false, false],
        [UNFOLDED, true, false, false],
    ] as const) {
        await size(at);
        await see(`${shows(".sidebar .session-row")} === ${list}`, `the list at ${at}`);
        await see(`${shows(".mobile-rail")} === ${bottom}`, `the bottom bar at ${at}`);
        await see(`${shows(".widget-pill")} === ${pills}`, `the pills at ${at}`);
        await see(
            `${shows('.desktop-rail [data-pin^="widget:"]')} === ${!pills}`,
            `the widget in the rail at ${at}`,
        );
        await run(settled);
        assert.equal(await run("store.state.conversationId"), Number(lead));
        assert.equal(await run(`document.querySelector(".composer textarea").value`), draft);
        await see(`${kept}`, `the place in the text at ${at}`);
        assert.equal(await run("document.documentElement.scrollWidth"), at[0]);
    }
});

test(
    "an open widget shows after the phone unfolds, and one closed there does not",
    real,
    async () => {
        const box = `.widget-box[data-id="${notes}"]`;
        const is = (place: string) =>
            see(`document.querySelector('${box}').dataset.place === "${place}"`, `Notes: ${place}`);
        const pill = `.widget-pill[data-id="${notes}"]`;

        await size(FOLDED);
        await run(`(await import("/widget-target.js")).openWidget("${notes}")`);
        await is("sheet");

        for (const at of [UNFOLDED, TURNED]) {
            await size(at);
            await is("float");
            assert.equal(await run(shows(box)), true);
        }

        // The menu offers no dock without room.
        await tap(`${box} [aria-label="More"]`);
        await see(shows(".widget-where [aria-label]"), "the places");
        assert.equal(await run(shows('.widget-where [aria-label="Right"]')), false);
        await size(FOLDED);
        await is("sheet");
        await tap(`${box} [aria-label="Fold"]`);
        await see(shows(pill), "its pill");
        await size(UNFOLDED);
        await is("pill");
        // Folded there too, it is no sheet when the phone folds.
        await tap(`.desktop-rail [data-pin="widget:${notes}"]`);
        await is("float");
        await tap(`${box} [aria-label="Fold"]`);
        await size(FOLDED);
        await is("pill");
        await tap(pill);
        await is("sheet");
        // A computer keeps its dock, and its pill in a narrow window.
        await size(UNFOLDED, false);
        await is("right");
        await size(TURNED, false);
        await is("pill");
        assert.equal(await run(shows(pill)), true);
        await run(`(await import("/widget-target.js")).closeWidget("${notes}")`);
    },
);

test("Sessions hides the list, and shows it over the conversation when turned", real, async () => {
    await size(UNFOLDED);
    await tap(".rail-sessions");
    await see(`!${shows(".sidebar .session-row")}`, "the list hidden");
    await tap(".rail-sessions");
    await see(shows(".sidebar .session-row"), "the list again");
    await size(TURNED);
    await tap(".rail-sessions");
    await see(shows(".drawer .session-row"), "the list over the conversation");
    await tap(".rail-sessions");
    await see(`!document.querySelector(".drawer")`, "the list gone");
    await tap(".rail-sessions");
    await see(shows(".drawer .session-row"), "the list over the conversation again");
    await size(UNFOLDED);
    await see(`!document.querySelector(".drawer")`, "one list only");
});

test(
    "the list without its title still says that the connection is lost, and changes workspace",
    real,
    async () => {
        const summary = ".sidebar .sessions-summary";

        await size(UNFOLDED);
        await see(shows(".sidebar .new-button"), "New");
        assert.equal(await run(shows(".sidebar .sessions-name")), false);
        await run(`store.set({ connection: "closed" })`);
        await see(shows(`${summary} .offline`), "Offline in the list");
        await run(`store.set({ connection: "open" })`);
        await run(`(await import("/theme.js")).setPrefs({ sessionsBy: "workspace" })`);
        await see(shows(".sidebar .workspace-title"), "the way to another workspace");
        await run(`(await import("/theme.js")).setPrefs({ sessionsBy: "folder" })`);
    },
);

test("the empty message box is one row, and no tap misses as it changes", real, async () => {
    const height = `document.querySelector(".composer").offsetHeight`;

    await size(UNFOLDED);
    await run(`navigate(${Number(await newSession(app))})`);
    await see(`${height} < 60`, "one row");
    await tap(".model-chip");
    await see(`store.state.sheet?.type === "model"`, "the model sheet");
    await run(`(await import("/store.js")).closeSheet()`);
    await tap(".composer textarea");
    await see(`${height} > 80`, "two rows");
    await size(UNFOLDED, true, KEYBOARD);
    await see(
        `document.querySelector(".composer").getBoundingClientRect().bottom < innerHeight && ${shows(".sidebar .session-row")}`,
        "the same layout over the keyboard",
    );
    await tap(".model-chip");
    await see(`store.state.sheet?.type === "model"`, "the model sheet from the open box");
    await run(`(await import("/store.js")).closeSheet()`);
});

test("the app stands where the browser looks when a keyboard moves the page", real, async () => {
    const off: string[] = [];
    // A keyboard that shrinks only the visual viewport, as on iOS.
    const look = (values: Record<string, number>) => `(() => {
        for (const [key, value] of Object.entries(${JSON.stringify(values)})) {
            Object.defineProperty(visualViewport, key, { value, configurable: true });
        }

        visualViewport.dispatchEvent(new Event("resize"));
    })()`;

    await size([382, 678]);
    await run(`navigate(${Number(lead)})`);
    await run(
        `document.body.append(Object.assign(document.createElement("div"), { id: "below", style: "height: 900px" }))`,
    );
    await tap(".composer textarea");
    await run(look({ height: 306 }));
    await see(`document.querySelector(".layout").offsetHeight === 306`, "the keyboard's height");

    for (const [scroll, offsetTop, pageTop, what] of [
        // As measured on an iPhone: it scrolls the page, and `offsetTop` has the scroll in it.
        [300, 299.7, 299.7, "iOS, as the text gets the focus"],
        [372, 372, 372, "iOS, at the end of the page"],
        [164, 163.7, 163.7, "iOS, scrolled back a part"],
        // As the standard has it: `offsetTop` is from the window's top.
        [0, 120, 120, "a pan"],
        [100, 50, 150, "a pan over a scrolled page"],
    ] as const) {
        // How far the app is from the top of what shows, a few frames later.
        const by = await run<number>(`(async () => {
            scrollTo(0, ${scroll});
            ${look({ offsetTop, pageTop })};

            for (let frame = 0; frame < 4; frame++) {
                await new Promise(requestAnimationFrame);
            }

            const { top } = document.querySelector(".layout").getBoundingClientRect();
            return scrollY === ${scroll} ? top + scrollY - ${pageTop} : NaN;
        })()`);

        if (!(Math.abs(by) < 1)) {
            off.push(`${what}: ${Math.round(by)}px`);
        }
    }

    await run(`(() => {
        for (const key of ["height", "offsetTop", "pageTop"]) {
            delete visualViewport[key];
        }

        document.querySelector("#below").remove();
        document.activeElement.blur();
        scrollTo(0, 0);
        visualViewport.dispatchEvent(new Event("resize"));
    })()`);
    assert.deepEqual(off, []);
    await see(
        `document.querySelector(".layout").getBoundingClientRect().top === 0 && document.querySelector(".layout").offsetHeight === 678`,
        "the whole app again",
    );
});

test("beside the rail, the conversation has none of a phone's swipes", real, async () => {
    const swipe = async (selector: string, dx: number, dy: number) => {
        const from = await run<{ x: number; y: number }>(`(() => {
            const { x, y, width, height } = document.querySelector("${selector}").getBoundingClientRect();
            return { x: x + width / 3, y: y + height / 2 };
        })()`);

        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });

        for (const part of [0.2, 0.6, 1]) {
            const touchPoints = [{ x: from.x + dx * part, y: from.y + dy * part }];

            await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints });
        }

        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await new Promise((resolve) => setTimeout(resolve, 400));
    };

    for (const at of [UNFOLDED, TURNED]) {
        await size(at);
        await run(`navigate(${Number(lead)})`);
        await see(shows(".topbar .family-context"), "the conversation");
        await swipe(".pane .status-line", 0, -120);
        assert.equal(await run("store.state.sheet?.type ?? null"), null, "a swipe up");
        await swipe(".pane > .scroller", 200, 0);
        assert.equal(await run("store.state.conversationId"), Number(lead), "a swipe right");
    }
});

test("a phone on its side and a computer's narrow window keep their layout", real, async () => {
    await run(`navigate(${Number(lead)})`);

    for (const [at, touch] of [
        [[385, 850], true],
        [[850, 385], true],
        [UNFOLDED, false],
    ] as const) {
        await size(at, touch);
        await see(shows(".mobile-rail"), "the bottom bar");
        await see(shows(".topbar-back"), "the way back");
        assert.equal(await run(shows(".sidebar .session-row")), false);
        assert.equal(await run(`${shows(".topbar .family-context")}`), touch);
    }
});

test(
    "a phone that reports its closed screen while open has the layout of its window",
    real,
    async () => {
        const closed = [382, 678] as const;

        await size(closed, true, 0, DUO_SCREEN);

        const resize = await startFolded(DUO_SCREEN);

        await resize([867, 669], "rail and list");
        await resize([594, 368], "bottom");
        await resize(closed, "bottom");
        await resize([669, 867], "rail");

        await tap(".rail-sessions");
        await see(shows(".drawer .session-row"), "the list over the conversation");
        await tap(".rail-sessions");
        await see(`!document.querySelector(".drawer")`, "the list gone");
    },
);

test("a press grants only one tap, never before release or after cancellation", real, async () => {
    // A fresh document has no double-tap guard from closing the previous drawer (back.js).
    const previous = await run<number>("performance.timeOrigin");

    await size(FOLDED);
    // The closed drawer takes its history entry back off a moment later (back.js). Chromium drops
    // a reload that starts while that step back is on its way, and keeps the old document.
    await see("history.state?.pocket?.layers === 0", "the closed drawer's step back");
    await send("Page.reload");
    await see(
        `performance.timeOrigin !== ${previous} && store.state.me && document.querySelector('.rail')`,
        "the reloaded app",
    );
    const [first, second] = await run<{ x: number; y: number; right: number }[]>(`(async () => {
        const host = document.createElement('div');
        host.id = "tap-targets";
        host.style = "position:fixed;z-index:2147483647;left:10px;top:120px;display:flex;gap:40px";
        host.innerHTML = '<button class="icon-button"><span>+</span></button><button class="send-button" disabled>Send</button>';
        document.body.append(host);
        const buttons = host.querySelectorAll("button");
        window.taps = await import("/taps.js");
        taps.spendTap();
        window.clicks = 0;
        buttons.forEach((button) => {
            button.onclick = () => clicks++;
        });
        return Array.from(buttons, button => {
            const { left, right, top, bottom } = button.getBoundingClientRect();
            return { x: (left + right) / 2, y: (top + bottom) / 2, right };
        });
    })()`);
    const edge = { x: first!.right - 1, y: first!.y, button: "left", clickCount: 1 };

    try {
        await send("Input.dispatchMouseEvent", { ...edge, type: "mousePressed" });
        await run(
            "document.querySelector('#tap-targets button').getAnimations().forEach(a=>a.finish())",
        );
        await send("Input.dispatchMouseEvent", { ...edge, type: "mouseReleased" });
        assert.equal(await run("clicks"), 1);
        assert.equal(await run("taps.spendTap()"), true);

        // Passive touch listeners let Chromium acknowledge Input.dispatchTouchEvent before the
        // main thread delivers the pointer/touch event, so wait for the matching DOM event.
        const touch = async (type: string, point?: { x: number; y: number }) => {
            await run(
                `(window.touchDone = new Promise(resolve => addEventListener(${JSON.stringify(type.toLowerCase())}, () => resolve(true), { once: true, passive: true })), null)`,
            );
            await send("Input.dispatchTouchEvent", {
                type,
                touchPoints: point ? [{ x: point.x, y: point.y }] : [],
            });
            await run("window.touchDone");
        };

        await touch("touchStart", first);
        assert.equal(await run("taps.spendTap()"), false);
        await touch("touchMove", second);
        assert.equal(await run("document.querySelector('[data-touch-press]')"), null);
        await touch("touchCancel");
        assert.equal(await run("taps.spendTap()"), false);
        assert.equal(await run("clicks"), 1);

        await touch("touchStart", first);
        await touch("touchEnd");
        assert.equal(await run("document.querySelector('[data-touch-press]')"), null);
        assert.deepEqual(await run("[taps.spendTap(), taps.spendTap()]"), [true, false]);
    } finally {
        await run("document.querySelector('#tap-targets').remove()");
    }
});
