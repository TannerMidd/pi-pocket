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
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Chromium } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

const WEB = join(import.meta.dirname, "..", "web");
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

/** A keyboard as on iOS: it shrinks only the visual viewport, and the inset of the home screen's bar stays. */
async function keyboardOver(visible: number | null) {
    await run(`(() => {
        if (${visible} === null) {
            delete visualViewport.height;
        } else {
            Object.defineProperty(visualViewport, "height", { value: ${visible}, configurable: true });
        }

        visualViewport.dispatchEvent(new Event("resize"));
    })()`);
}

async function type(text: string) {
    await run(`document.querySelector(".composer textarea").select()`);
    await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
    });
    await send("Input.insertText", { text });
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

test("the stylesheets ask for a large touch screen in wide.js's words", () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const query = /TOUCH_WIDE_QUERY =\s*"([^"]+)"/.exec(
        readFileSync(join(WEB, "wide.js"), "utf8"),
    )![1]!;
    const files = [
        ...readdirSync(WEB).filter((name) => name.endsWith(".css")),
        "themes/pocket/theme.css",
    ];

    for (const name of files) {
        const css = flat(readFileSync(join(WEB, name), "utf8"));

        assert.equal(
            css.split("min-device-width").length,
            css.split(query).length,
            `${name} has another query`,
        );
    }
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

    await size(UNFOLDED);
    await run(`navigate(${Number(lead)})`);
    await see(shows(".topbar .family-context"), "the linked sessions in the top bar");
    await tap(".composer textarea");
    await send("Input.insertText", { text: draft });
    await run(`(() => {
        const pane = document.querySelector(".pane > .scroller");
        pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
        // The app notes the place as the scroll ends.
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

test(
    "a long model name or an extension's button leaves the empty box room for its words",
    real,
    async () => {
        const words = `document.querySelector(".composer.resting textarea").clientWidth`;

        await size(UNFOLDED);
        await run(`navigate(${Number(await newSession(app))})`);
        await see(`${words} > 160`, "the empty box");
        await run(
            `document.querySelector(".model-name").firstChild.data = "a-model-with-a-long-name-32b"`,
        );
        await see(`${words} > 160`, "room beside a long name");
        await run(`document.querySelector(".model-name").firstChild.data = "m"`);
        await run(`(() => {
        const button = document.querySelector(".attach-button");
        button.after(...Array.from({ length: 8 }, () => button.cloneNode(true)));
    })()`);
        await see(`${words} > 160`, "room beside more buttons");
    },
);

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
        [[385, 850], true],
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
        // The bar gives its room to a person who types on a short screen.
        await run("document.activeElement.blur()");
        await resize([594, 368], "bottom");
        await resize([951, 585], "rail and list");
        await resize(closed, "bottom");
        await resize([669, 867], "rail");

        await tap(".rail-sessions");
        await see(shows(".drawer .session-row"), "the list over the conversation");
        await tap(".rail-sessions");
        await see(`!document.querySelector(".drawer")`, "the list gone");
    },
);

const box = `document.querySelector(".composer").getBoundingClientRect()`;
const scroller = `document.querySelector(".pane > .scroller")`;

const toEnd = `(${scroller}.scrollHeight - ${scroller}.scrollTop - ${scroller}.clientHeight)`;
const inReach = (selector: string) => `(() => {
    const each = document.querySelector("${selector}");
    const { x, y, width, height } = each.getBoundingClientRect();
    return each.contains(document.elementFromPoint(x + width / 2, y + height / 2));
})()`;

/** A phone with the bar of its home screen: unfolded and on its side, or as `at`. The box is empty, and nobody types. */
async function duo(at: readonly [number, number] = [867, 669]) {
    await send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34, bottomMax: 34 } });
    await size(at, true, 0, DUO_SCREEN);
    await run(`navigate(${Number(lead)})`);
    await type("");
    await run("document.activeElement.blur()");
    await see(shows(".composer.resting"), "the empty box");
    // A home folder with skills, above the temporary one, has Pi Pocket ask for trust over the box.
    await run(`document.querySelector(".trust-actions .icon-button")?.click()`);
    // The session opens at the place where an earlier test left it, some frames late: the end has to hold.
    await run(`(async () => {
        for (let still = 0; still < 20; still++) {
            if (${toEnd} >= 2) {
                ${scroller}.scrollTop = ${scroller}.scrollHeight;
                still = 0;
            }

            await new Promise(requestAnimationFrame);
        }
    })()`);
}

/** Back to a screen with no such bar, and no keyboard over it. */
async function noKeyboard() {
    await keyboardOver(null);
    await type("");
    await run("document.activeElement.blur()");
    await send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
}

test("a keyboard over a screen on its side leaves room to read", real, async () => {
    await duo();

    // From the tap on, the box is never taller than its row: nothing moves twice, or from under the next tap.
    await run(`(() => {
        window.tallest = 0;
        const watch = () => {
            window.tallest = Math.max(window.tallest, ${box}.height);
            window.watching = requestAnimationFrame(watch);
        };

        watch();
    })()`);
    await tap(".composer textarea");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await keyboardOver(333);
    await see(`!${shows(".pane .status-line")}`, "no status line");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok((await run<number>("window.tallest")) < 60, "the box kept its row");
    await run("cancelAnimationFrame(window.watching)");

    for (const text of ["", "One short line"]) {
        if (text) {
            await type(text);
        }

        await see(`${scroller}.clientHeight >= 180`, `room for the messages over "${text}"`);
        await see(`${toEnd} < 2`, "the newest text");
        assert.ok(await run(`${box}.height < 60 && 333 - ${box}.bottom < 24`), "the box's place");
        assert.ok(await run(inReach(".composer .model-chip")), "the model");
        assert.ok(!text || (await run(inReach(".composer .send-button.ready"))), "Send");
    }

    await type("One line after another\n".repeat(6));
    await see(`${box}.height > 120 && 333 - ${box}.bottom < 24`, "the box as the text grows");
    assert.ok(await run(inReach(".composer .send-button.ready")), "Send under a long text");
    await type("Short");
    await see(`${box}.height < 60`, "one row again");
    await run(
        `(document.querySelector(".model-name").firstChild.data = "a-model-with-a-long-name-32b-and-more")`,
    );
    await type("Shorter");
    await see(
        `${box}.height < 60 && document.querySelector(".composer textarea").clientWidth > 160`,
        "room beside a long name",
    );
    await run(`(document.querySelector(".model-name").firstChild.data = "m")`);
    await tap(".model-chip");
    await see(`store.state.sheet?.type === "model"`, "the model sheet from the short box");
    await run(`(await import("/store.js")).closeSheet()`);
    await run(`document.querySelector(".composer textarea").focus()`);
    await see(`!${shows(".pane .status-line")}`, "the keyboard's layout again");

    // A reader keeps the place as the keyboard goes, and comes back.
    await run(`(() => {
        ${scroller}.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
        ${scroller}.scrollTop = 300;
    })()`);
    await keyboardOver(null);
    await see(shows(".pane .status-line"), "the status line");
    await run(`document.querySelector(".composer textarea").focus()`);
    await keyboardOver(333);
    await see(`!${shows(".pane .status-line")}`, "no status line");
    assert.equal(await run(`${scroller}.scrollTop`), 300);

    // A keyboard that shrinks the window (Android) gets the same.
    await size(UNFOLDED, true, KEYBOARD);
    await see(`${box}.height < 60 && !${shows(".pane .status-line")}`, "one row in a short window");
    await noKeyboard();
});

test("a keyboard over an upright phone leaves room to read", real, async () => {
    const bars = `(${shows(".mobile-rail")} && ${shows(".pane .status-line")})`;
    const noBars = `(!${shows(".mobile-rail")} && !${shows(".pane .status-line")})`;

    // The pill of the widget that is open here stays: most sessions have none.
    const room = `(${scroller}.clientHeight + document.querySelector(".widget-pills").offsetHeight)`;

    await duo([382, 678]);
    await see(bars, "the bars");
    await tap(".composer textarea");
    await keyboardOver(306);
    await see(noBars, "no bars");
    await type("One short line");
    await see(`${room} >= 140`, "room for the messages");
    await see(`${toEnd} < 2`, "the newest text");
    assert.ok(await run(`306 - ${box}.bottom < 16`), "the box at the keyboard");

    for (const selector of [
        ".topbar-back",
        ".attach-button",
        ".model-chip",
        ".send-button.ready",
    ]) {
        assert.ok(await run(inReach(selector)), selector);
    }

    // The button that the tap was for, though the bars come back as the text loses the focus.
    await tap(".model-chip");
    await see(`store.state.sheet?.type === "model"`, "the model sheet");
    await run(`(await import("/store.js")).closeSheet()`);
    await noKeyboard();
    await see(bars, "the bars again");

    // A keyboard that shrinks the window (Android) gets the same; one that leaves much height changes nothing.
    await run(`document.querySelector(".composer textarea").focus()`);
    await keyboardOver(560);
    await see(bars, "the bars where there is room");
    await keyboardOver(null);
    await size([360, 640], true, 260);
    await see(`${noBars} && ${room} >= 200`, "room in a short window");
    await noKeyboard();
});

test("over a keyboard, the rail's places scroll under Account and not past it", real, async () => {
    await duo();
    await tap(".composer textarea");
    await keyboardOver(333);
    await see(`${box}.bottom < 333`, "the keyboard's layout");

    for (const end of [0, 999]) {
        assert.equal(
            await run(`(() => {
                const rail = document.querySelector(".desktop-rail");
                const account = rail.querySelector(".rail-account");
                rail.scrollTop = ${end};
                const { x, width, top } = account.getBoundingClientRect();
                const { bottom } = rail.getBoundingClientRect();

                for (let y = top + 1; y < bottom - 1; y += 4) {
                    const at = document.elementFromPoint(x + width / 2, y);

                    if (at !== rail && !account.contains(at)) {
                        return at.outerHTML.slice(0, 80);
                    }
                }

                return bottom - top < 70 ? "" : "Account is not at the foot";
            })()`),
            "",
            `what shows from Account down, scrolled to ${end}`,
        );
    }

    await noKeyboard();
});

test("the bar of the home screen takes no room while a keyboard covers it", real, async () => {
    const foot = `(innerHeight - document.querySelector(".pane .status-line").getBoundingClientRect().bottom)`;

    // Upright, where there is room for all else.
    await duo([669, 867]);
    await see(`${foot} > 34`, "room for the bar");
    await tap(".composer textarea");
    await keyboardOver(520);
    await see(
        `${foot} - (innerHeight - 520) < 24 && ${shows(".pane .status-line")}`,
        "no room for a bar that the keyboard covers",
    );
    await keyboardOver(null);
    await see(`${foot} > 34`, "room for the bar again");
    await noKeyboard();
});
