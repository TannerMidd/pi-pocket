import { waitForModules } from "./browser-modules.ts";
import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { Chromium } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { issueUpload } from "../src/server/upload-references.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;

/** Run a script in the page and read back the JSON it returns. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** Launch a separate Chromium profile and attach one tab over the DevTools pipe. */
async function separateTab(profile: string, scheme: "dark" | "light" = "dark") {
    const chrome = await Chromium.launch(chromium!, join(root, profile), []);
    const cdp = chrome.connection;
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const send = (method: string, params: Record<string, unknown> = {}) =>
        cdp.send(method, params, sessionId);

    const run = async (expression: string) => {
        const { result, exceptionDetails } = await send("Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: true,
        });

        assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));

        return result.value;
    };

    const poll = async (expression: string) => {
        try {
            return await run(expression);
        } catch {
            return undefined;
        }
    };

    const emulate = (value: "dark" | "light") =>
        send("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-color-scheme", value }],
        });

    await send("Page.enable");
    await send("Runtime.enable");
    await emulate(scheme);

    return { chrome, cdp, sessionId, send, run, poll, emulate };
}

/** Sign a separate tab in and wait until the server's themes are listed. */
async function openTabApp(tab: Awaited<ReturnType<typeof separateTab>>, themeId: string) {
    await tab.send("Page.navigate", {
        url: `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
    });
    await until(
        async () => {
            const state = await tab.poll(
                `JSON.stringify({
                href: location.href,
                ready: document.readyState,
                map: Boolean(document.querySelector('script[type="importmap"]')),
            })`,
            );

            if (state === undefined) {
                return false;
            }

            const page = JSON.parse(state);

            return page.href.startsWith(base) && page.ready !== "loading";
        },
        "the separate tab's app page",
        20_000,
    );
    await until(
        async () =>
            (await tab.poll(`(async () => {
                const { store } = await import("/store.js");

                return Boolean(
                    store.state.me &&
                    Array.isArray(store.state.themeList) &&
                    store.state.themeList.some((each) => each.id === ${JSON.stringify(themeId)}) &&
                    document.querySelector(".home-list .session-row")
                );
            })()`)) === true,
        `the app with ${themeId}`,
        20_000,
    );
}

type Where = {
    path: string;
    layers: number;
    sheet: string | null;
    section: string | null;
    files: boolean;
    file: string | null;
};

/** Where the app is: its address, how many layers its history entry stands for, and what is open (a menu's section too). */
const where = () =>
    inPage<Where>(`
        const { store } = await import("/store.js");

        return JSON.stringify({
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            sheet: store.state.sheet?.type ?? null,
            section: store.state.sheet?.section ?? null,
            files: document.querySelector(".files-tile:not(.leaving)") !== null,
            file: document.querySelector(".ft-view:not(.leaving) .ft-view-name")?.textContent ?? null,
        });
    `);

/** Wait until the app is where `expected` says, in the fields it names. */
async function reach(expected: Partial<Where>, what: string): Promise<void> {
    let last: Where | undefined;

    try {
        await until(async () => {
            last = await where();

            return Object.entries(expected).every(
                ([key, value]) => last![key as keyof Where] === value,
            );
        }, what);
    } catch {
        assert.fail(`${what}: the app is at ${JSON.stringify(last)}`);
    }
}

/** Back, as a phone's back gesture or button does it. */
const back = () => page.evaluate(`history.back()`);

const tap = async (selector: string) => {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        selector,
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};

const row = (id: ConversationId) => `.home-list .session-row[data-id="${id}"] .session`;

/** Open the Files tile from the menu's tiles, where the top bar keeps it while it is closed. */
async function openFiles(): Promise<void> {
    await tap('.topbar [aria-label="Menu"]');
    await reach({ sheet: "menu" }, "the menu");
    await tap('.place[data-place="files"]');
}

/** The session list, freshly loaded at phone size with no panel open: each test starts from here. */
async function fresh(): Promise<void> {
    await page.setViewport(VIEWPORTS.mobile);
    await page.evaluate(`
        for (const key of Object.keys(sessionStorage)) {
            if (/^pocket\.(files|browser)/.test(key)) {
                sessionStorage.removeItem(key);
            }
        }
    `);
    await page.evaluate(`(await import("/store.js")).closeSheet()`);
    await until(async () => (await where()).layers === 0, "the layers closed", 10_000);
    await page.navigate(`${base}/`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
}

/** Go to a session from inside the app, as a peek tile or a subagent's link does. */
const goTo = (id: ConversationId) =>
    page.evaluate(`(await import("/store.js")).navigate(${Number(id)})`);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(join(work, "README.md"), "# Hello\n\nA file to read.\n");
    const dataThemes = join(root, "data", "themes");

    mkdirSync(join(dataThemes, "duo"), { recursive: true });
    writeFileSync(
        join(dataThemes, "duo", "colors.toml"),
        'background = "#222233"\nforeground = "#e6e6ff"\n',
    );
    writeFileSync(
        join(dataThemes, "duo", "colors-light.toml"),
        'background = "#ddeeff"\nforeground = "#112233"\n',
    );
    mkdirSync(join(dataThemes, "tinted"), { recursive: true });
    writeFileSync(
        join(dataThemes, "tinted", "theme.json"),
        JSON.stringify({ themeApi: 1, name: "Tinted" }),
    );
    writeFileSync(join(dataThemes, "tinted", "theme.css"), ":root { --bg: #abcdef; }\n");
    mkdirSync(join(dataThemes, "empty"), { recursive: true });
    writeFileSync(
        join(dataThemes, "empty", "theme.json"),
        JSON.stringify({ themeApi: 1, name: "Empty" }),
    );
    writeFileSync(join(dataThemes, "empty", "theme.css"), ":root { --bg: ; }\n");
    mkdirSync(join(dataThemes, "slow"), { recursive: true });
    writeFileSync(
        join(dataThemes, "slow", "theme.json"),
        JSON.stringify({ themeApi: 1, name: "Slow" }),
    );
    writeFileSync(join(dataThemes, "slow", "theme.css"), ":root { --bg: #a1b2c3; }\n");
    mkdirSync(join(dataThemes, "slowb"), { recursive: true });
    writeFileSync(
        join(dataThemes, "slowb", "theme.json"),
        JSON.stringify({ themeApi: 1, name: "Slow B" }),
    );
    writeFileSync(join(dataThemes, "slowb", "theme.css"), ":root { --bg: #b2c3d4; }\n");
    mkdirSync(join(dataThemes, "paired-css"), { recursive: true });
    writeFileSync(
        join(dataThemes, "paired-css", "theme.json"),
        JSON.stringify({ themeApi: 1, name: "Paired CSS" }),
    );
    writeFileSync(
        join(dataThemes, "paired-css", "colors.toml"),
        'background = "#222233"\nforeground = "#e6e6ff"\n',
    );
    writeFileSync(
        join(dataThemes, "paired-css", "colors-light.toml"),
        'background = "#ddeeff"\nforeground = "#112233"\n',
    );
    writeFileSync(
        join(dataThemes, "paired-css", "theme.css"),
        [
            ':root[data-mode="dark"] { --bg: #123456; }',
            ':root[data-mode="light"] { --bg: #654321; }',
            "",
        ].join("\n"),
    );

    for (const id of ["duoa", "duob"]) {
        mkdirSync(join(dataThemes, id), { recursive: true });
        writeFileSync(
            join(dataThemes, id, "colors.toml"),
            'background = "#222233"\nforeground = "#e6e6ff"\n',
        );
        writeFileSync(
            join(dataThemes, id, "colors-light.toml"),
            'background = "#ddeeff"\nforeground = "#112233"\n',
        );
    }

    mkdirSync(join(dataThemes, "pairid"), { recursive: true });
    writeFileSync(
        join(dataThemes, "pairid", "theme.json"),
        JSON.stringify({ themeApi: 1, name: "Pair by id" }),
    );
    writeFileSync(
        join(dataThemes, "pairid", "theme.css"),
        ':root[data-colors="duoa"][data-mode="dark"] { --bg: #123456; }\n',
    );
    app = await openApp(
        scriptedModel((context) => {
            const text = lastText(context as never).text;

            return fauxAssistantMessage([
                fauxText(
                    text === "stream-500"
                        ? `StreamBegin. ${"Inspect the batch of records. ".repeat(3200)}`
                        : `echo: ${text}`,
                ),
            ]);
        }),
    );
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    first = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("the served SVG icon decodes as an image", real, async () => {
    const [width, height] = await inPage<[number, number]>(`
        const image = new Image();

        image.src = "/icon.svg";
        await image.decode();

        return JSON.stringify([image.naturalWidth, image.naturalHeight]);
    `);

    assert.ok(width > 0 && height > 0, "the icon has image dimensions");
});

test("Home keeps New in place while sessions arrive", real, async () => {
    await fresh();
    await page.setViewport(VIEWPORTS.desktop);
    assert.ok(await page.waitFor({ selector: ".splash-recent" }));
    const positions = await inPage<number[][]>(`
        const { store } = await import("/store.js");
        const { sessions } = store.state;
        const at = async (rows, loaded) => {
            store.set({ sessions: rows, sessionsLoaded: loaded });
            await new Promise(requestAnimationFrame);
            const bar = document.querySelector(".splash-actions");
            return [bar.offsetLeft, bar.offsetTop];
        };
        return JSON.stringify([await at([], false), await at([], true), await at(sessions, true)]);
    `);

    assert.deepEqual(positions[0], positions[1]);
    assert.deepEqual(positions[1], positions[2]);
});

test("a sheet enters once per opening, not on a new level or Back", real, async () => {
    // Read the CSS names even if a slow browser has already finished the animations.
    const entrance = () =>
        inPage<string[]>(`
            const sheet = document.querySelector('.sheet-host .sheet');
            const scrim = sheet.closest('.overlay');

            return JSON.stringify([getComputedStyle(scrim).animationName, getComputedStyle(sheet).animationName]);
        `);

    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await tap('.topbar [aria-label="Menu"]');
    await reach({ sheet: "menu", layers: 1 }, "the menu");
    const initial = await entrance();

    assert.ok(initial.every((name) => name !== "none"));
    await clickNavigation(page, { row: "Appearance" });
    await reach({ sheet: "appearance", layers: 2 }, "Appearance over the menu");
    assert.deepEqual(await entrance(), ["none", "none"]);
    await back();
    await reach({ sheet: "menu", layers: 1 }, "back to the menu");
    assert.deepEqual(await entrance(), ["none", "none"]);
    assert.equal(
        await page.evaluate("return document.activeElement.textContent.trim()"),
        "Appearance",
    );

    await page.evaluate(`
        const { closeSheet, openSheet } = await import('/store.js');

        closeSheet();
        openSheet({ type: 'menu' });
    `);
    assert.deepEqual(await entrance(), initial);
    await back();
    await reach({ sheet: null, layers: 0, path: `/s/${first}` }, "back to the conversation");
});

test(
    "Pocket Models fits a phone and pairs the cards under Assistant on desktop",
    real,
    async () => {
        await fresh();
        await page.setViewport({ ...VIEWPORTS.mobile, width: 320 });
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "models" })`);
        assert.ok(await page.waitFor({ selector: ".models-go" }));

        const layout = () =>
            inPage<{ rows: number[]; fits: boolean; full: boolean }>(`
                await document.fonts.ready;
                const body = document.querySelector(".models-sheet .sheet-body");
                const hero = body.querySelector(".models-hero");
                const cards = [...body.querySelectorAll(".models-card")];
                const fields = [body, ...body.querySelectorAll("dd")];

                return JSON.stringify({
                    rows: cards.map(card => card.offsetTop),
                    fits: fields.every(el => el.scrollWidth <= el.clientWidth),
                    full: hero.offsetWidth === body.querySelector(".models-cards").offsetWidth,
                });
            `);
        const phone = await layout();

        assert.ok(phone.fits && phone.full);
        assert.equal(new Set(phone.rows).size, 4);
        await page.setViewport(VIEWPORTS.desktop);
        const desktop = await layout();

        assert.ok(desktop.fits && desktop.full);
        const [hush, voice, pulse, guard] = desktop.rows;

        assert.equal(hush, voice);
        assert.equal(pulse, guard);
        assert.ok(hush! < pulse!);
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await page.setViewport(VIEWPORTS.mobile);
    },
);

test("back closes the open file, then the Files tile, then leaves the session", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await openFiles();
    await reach({ files: true, layers: 1 }, "the Files tile");
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file, over the tree");

    await back();
    await reach({ files: true, file: null, layers: 1 }, "back to the tree");
    await back();
    await reach({ files: false, layers: 0, path: `/s/${first}` }, "back to the conversation");
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("Escape from a short file search returns to the same part of the tree", real, async () => {
    const dir = mkdtempSync(join(work, "survey-"));

    for (let i = 0; i < 48; i++) {
        writeFileSync(join(dir, `station-${i}.ts`), "");
    }

    const id = await newSession(app, dir);
    const last = '.ft-row[data-path$="/station-47.ts"]';
    const offset = `return document.querySelector(".ft-tree").scrollTop`;

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the survey");
    await openFiles();
    assert.ok(await page.waitFor({ selector: last }));
    await page.evaluate('document.querySelector(".ft-tree").scrollTop = 420');
    assert.equal(await page.evaluate(offset), "420");
    await page.type({ selector: ".ft-filter" }, "station-23");
    assert.ok(await page.waitFor({ selector: ".ft-row.match" }));
    assert.equal(await page.evaluate(offset), "0");
    await page.press("Escape");
    assert.ok(await page.waitFor({ selector: last }));
    assert.equal(await page.evaluate(offset), "420");
    await back();
    await reach({ files: false, layers: 0 }, "back to the survey");
});

test("clearing a Changes filter restores the file and its reading offset", real, async () => {
    const cwd = mkdtempSync(join(work, "review-"));

    execFileSync("git", ["init", "-q"], { cwd });

    for (const name of ["first", "second", "third"]) {
        writeFileSync(join(cwd, `${name}.txt`), "Station notes\n".repeat(42));
    }

    const id = await newSession(app, cwd);
    const second = '.dr-file[data-path="second.txt"]';
    const read = `
        const file = document.querySelector('${second}');
        const box = file.closest('.files-body');
    `;
    const offset = `return Math.round(file.getBoundingClientRect().top - box.getBoundingClientRect().top)`;

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the review session");
    await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").show("changes")`);
    assert.ok(await page.waitFor({ selector: `${second} .dv-row` }));
    const before = await page.evaluate(`
        ${read}
        file.scrollIntoView({ block: 'start', behavior: 'instant' });
        box.scrollBy(0, 140);
        await new Promise(requestAnimationFrame);
        ${offset}
    `);

    assert.ok(Number(before) < 0, `start ${before}`);
    await page.type({ selector: ".dr-filter" }, "absent");
    assert.ok(await page.waitFor({ selector: ".dr [role=status]" }));
    await page.press("Escape");
    assert.ok(await page.waitFor({ selector: second }));
    assert.equal(await page.evaluate(read + offset), before);
    await back();
    await reach({ files: false, layers: 0 }, "back to the session");
});

test("Changes keeps the reading line on wrap, split and rotation", real, async () => {
    const cwd = mkdtempSync(join(work, "reflow-"));
    const text = "Follow the path from the dry dock to the old ferry landing. ".repeat(3);

    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(
        join(cwd, "harbor.md"),
        Array.from({ length: 100 }, (_, i) => `${i}. ${text}\n`).join(""),
    );

    const id = await newSession(app, cwd);
    const read = `
        const file = document.querySelector('.dr-file');
        const box = file.closest('.files-body');
        const line = file.querySelector('.dv-go[data-n="60"]');
        const offset = () => Math.round(line.closest('tr').getBoundingClientRect().top -
            box.getBoundingClientRect().top - file.querySelector('.dv-head').offsetHeight);
        const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    `;

    const check = async () => {
        const top = Number(await page.evaluate(`${read} await settle(); return offset()`));

        assert.ok(Math.abs(top - 3) <= 2, `line 60 at ${top}`);
    };

    await fresh();
    await goTo(id);
    await reach({ path: `/s/${id}` }, "the review session");
    await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").show("changes")`);
    assert.ok(await page.waitFor({ selector: '.dr .dv-go[data-n="60"]' }));
    await page.evaluate(`${read}
        await document.fonts.ready;
        await settle();
        box.scrollTop += offset() - 3;
        line.focus({ preventScroll: true });
        await settle();
    `);
    await page.press("w");
    await check();
    await page.press("w");
    await page.press("s");
    assert.ok(await page.waitFor({ selector: ".dr .dv-table.split" }));
    assert.equal(await page.evaluate("return document.activeElement.dataset.n"), "60");
    await check();
    await page.press("s");
    await page.press("s");
    await page.setViewport({ ...VIEWPORTS.mobile, width: 844, height: 390 });
    await check();
    await page.type({ selector: ".dr-filter" }, "absent");
    assert.ok(await page.waitFor({ selector: ".dr [role=status]" }));
    await page.setViewport(VIEWPORTS.mobile);
    await page.press("Escape");
    assert.ok(await page.waitFor({ selector: '.dr .dv-go[data-n="60"]' }));
    await check();
    await back();
    await reach({ files: false, layers: 0 }, "back to the session");
});

test(
    "500-file Changes paints diffs while streaming and restores deep filter offsets",
    real,
    async () => {
        const cwd = mkdtempSync(join(work, "stream500-"));
        const note = (tag: string) => `${tag}\n`.repeat(40);
        const git = (...args: string[]) => execFileSync("git", args, { cwd });

        git("init", "-q");
        writeFileSync(join(cwd, "a-note.txt"), note("SEED_LINE"));
        git("add", "a-note.txt");
        git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
        writeFileSync(join(cwd, "a-note.txt"), note("LIVE_DIFF_V1"));

        for (let i = 0; i < 500; i++) {
            writeFileSync(join(cwd, `filler${String(i).padStart(3, "0")}.txt`), `Filler ${i}\n`);
        }

        const id = await newSession(app, cwd);

        const bounded = <T>(label: string, script: string) => {
            let timer: ReturnType<typeof setTimeout> | undefined;

            return Promise.race([
                inPage<T>(script),
                new Promise<never>((_, rej) => {
                    timer = setTimeout(() => rej(new Error(`stalled: ${label}`)), 4000);
                }),
            ]).finally(() => clearTimeout(timer));
        };

        const readState = (label: string) =>
            bounded<{ diff: string; busy: boolean; text: string }>(
                label,
                `
                const { store } = await import("/store.js");
                return JSON.stringify({
                    diff: document.querySelector('.dr-file[data-path="a-note.txt"] .dv-row.add')?.textContent ?? "",
                    busy: store.state.view.live?.busy === true,
                    text: document.querySelector(".transcript")?.innerText ?? "",
                });
            `,
            );
        const noteTop = (label: string) =>
            bounded<number>(
                label,
                `
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const el = document.querySelector('.dr-file[data-path="a-note.txt"]');
                return JSON.stringify(Math.round(el.getBoundingClientRect().top - el.closest(".files-body").getBoundingClientRect().top));
            `,
            );

        await fresh();
        await goTo(id);
        await reach({ path: `/s/${id}` }, "the 500-file session");
        assert.ok(await page.waitFor({ selector: ".changes-button" }));

        let closed = false;

        try {
            await app.commands.submit(id, owner(app), {
                text: "stream-500",
                requestId: crypto.randomUUID(),
            });
            await until(
                async () => (await readState("stream")).text.includes("StreamBegin."),
                "stream",
                5000,
            );
            await tap(".changes-button");
            let snap = { diff: "", busy: false, text: "" };

            await until(
                async () => (snap = await readState("live diff")).diff.includes("LIVE_DIFF_V1"),
                "live diff",
                5000,
            );
            assert.equal(snap.busy, true, "diff must paint before stream completes");
            await until(
                async () => (await readState("advances")).text.length > snap.text.length,
                "advances",
                4000,
            );
            await page.evaluate(`
                const el = document.querySelector('.dr-file[data-path="a-note.txt"]');
                el.scrollIntoView({ block: "start", behavior: "instant" });
                el.closest(".files-body").scrollBy(0, 240);
            `);
            const beforeTop = await noteTop("before filter");

            assert.ok(beforeTop < -180, `deep scroll ${beforeTop}`);
            await page.type({ selector: ".dr-filter" }, "absent");
            assert.ok(await page.waitFor({ selector: ".dr [role=status]" }));
            await page.press("Escape");
            assert.ok(await page.waitFor({ selector: '.dr-file[data-path="a-note.txt"]' }));
            assert.ok(
                Math.abs((await noteTop("after filter")) - beforeTop) <= 2,
                "deep filter restore",
            );
            writeFileSync(join(cwd, "a-note.txt"), note("LIVE_DIFF_V2"));
            await tap('.dr-actions [aria-label="Refresh"]');
            await until(
                async () => (await readState("refresh")).diff.includes("LIVE_DIFF_V2"),
                "refresh",
                5000,
            );
            await back();
            await reach({ files: false, layers: 0 }, "back from 500-file Changes");
            closed = true;
        } finally {
            await app.commands.abort(id, owner(app)).catch(() => undefined);

            if (!closed) {
                await page
                    .evaluate(`(await import("/points.js")).serviceOf("pocket-files").hide()`)
                    .catch(() => undefined);
            }
        }
    },
);

test(
    "Changes updates the wide tree when a viewed file changes or matches again",
    real,
    async (t) => {
        const cwd = mkdtempSync(join(work, "viewed-tree-"));

        const write = (name: string, edition: number) => {
            const path = join(cwd, name);

            writeFileSync(path, `edition ${edition} of note\n`);
            utimesSync(path, 1_700_000_000, 1_700_000_000);
        };

        execFileSync("git", ["init", "-q"], { cwd });
        write("apple.txt", 1);
        write("berry.txt", 1);

        const id = await newSession(app, cwd);

        type FileState = {
            seen: boolean;
            tail: string;
            checked: boolean;
            stale: boolean;
            folded: boolean;
            text: string;
        };

        const flags = ({ seen, tail, checked, stale, folded }: FileState) => ({
            seen,
            tail,
            checked,
            stale,
            folded,
        });
        const snapshot = () =>
            inPage<{ summary: string; apple: FileState; berry: FileState }>(`
                const read = (name) => {
                    const card = document.querySelector(\`.dr-file[data-path="\${name}"]\`);
                    const row = document.querySelector(\`.dr.wide .dr-row[title="\${name}"]\`);

                    return {
                        seen: row?.classList.contains("seen") ?? false,
                        tail: row?.querySelector(".dr-tail")?.textContent ?? "",
                        checked: card?.querySelector(".dv-viewed input")?.checked ?? false,
                        stale: card?.querySelector(".dv-chip.warn") !== null,
                        folded: card?.querySelector(".dv.folded") !== null,
                        text: card?.querySelector(".dv-table")?.textContent ?? "",
                    };
                };

                return JSON.stringify({
                    summary: document.querySelector(".dr-viewed")?.textContent ?? "",
                    apple: read("apple.txt"),
                    berry: read("berry.txt"),
                });
            `);

        await fresh();
        await page.setViewport(VIEWPORTS.tablet);
        await goTo(id);
        await reach({ path: `/s/${id}` }, "the viewed-tree session");
        let closed = false;

        t.after(async () => {
            if (!closed) {
                await page
                    .evaluate(`(await import("/points.js")).serviceOf("pocket-files").hide()`)
                    .catch(() => undefined);
            }
        });
        await page.evaluate(
            `(await import("/points.js")).serviceOf("pocket-files").show("changes")`,
        );
        assert.ok(await page.waitFor({ selector: '.dr.wide .dr-row[title="apple.txt"]' }));
        assert.ok(await page.waitFor({ selector: '.dr-file[data-path="berry.txt"] .dv-row' }));

        await tap('.dr-file[data-path="apple.txt"] .dv-viewed');
        await tap('.dr-file[data-path="berry.txt"] .dv-viewed');
        await until(
            async () => (await snapshot()).summary === "2 of 2 viewed",
            "both files marked viewed",
        );

        let state = await snapshot();

        assert.equal(state.apple.seen, true);
        assert.equal(state.berry.seen, true);

        // Replace apple.txt with equal-size text and the same mtime, then Refresh (no new entry).
        write("apple.txt", 2);
        await tap('.dr-actions [aria-label="Refresh"]');
        await until(
            async () => (await snapshot()).apple.text.includes("edition 2"),
            "apple.txt reloaded with edition 2",
        );
        state = await snapshot();
        assert.equal(state.summary, "1 of 2 viewed");
        assert.deepEqual(
            flags(state.apple),
            { seen: false, tail: "+1", checked: false, stale: true, folded: false },
            "changed file clears its tree checkmark and reopens as changed",
        );
        assert.equal(state.berry.seen, true);

        write("apple.txt", 1);
        write("berry.txt", 2);
        await tap('.dr-actions [aria-label="Refresh"]');
        await until(async () => {
            const next = await snapshot();

            return next.berry.text.includes("edition 2") && next.apple.folded && next.apple.seen;
        }, "swapped editions reloaded");
        state = await snapshot();
        assert.equal(state.summary, "1 of 2 viewed", "totals stay equal across the swap");
        assert.deepEqual(
            flags(state.apple),
            { seen: true, tail: "", checked: true, stale: false, folded: true },
            "reverted file regains its tree checkmark from the preserved mark",
        );
        assert.deepEqual(
            flags(state.berry),
            { seen: false, tail: "+1", checked: false, stale: true, folded: false },
            "newly stale file clears its tree checkmark even when totals stay equal",
        );

        writeFileSync(join(cwd, "apple.txt"), "edition 1 of note\nsecond line\n");
        await say(app, id, "automatic update");
        await until(async () => {
            const { apple } = await snapshot();

            return apple.text.includes("second line") && apple.tail === "+2";
        }, "apple.txt and its tree count reloaded automatically");
        state = await snapshot();
        assert.equal(state.summary, "0 of 2 viewed");
        assert.deepEqual(
            flags(state.apple),
            { seen: false, tail: "+2", checked: false, stale: true, folded: false },
            "automatic update clears the tree checkmark and shows the updated line count",
        );
        await back();
        await reach({ files: false, layers: 0 }, "back from viewed-tree Changes");
        closed = true;
    },
);

function focusedField() {
    return inPage(`
        const box = document.activeElement;

        return JSON.stringify([box.value, box.selectionStart, box.selectionEnd]);
    `);
}

function waitPanePopin() {
    return page.evaluate(`
        await new Promise(requestAnimationFrame);
        const pane = document.querySelector(".pane");
        const popins = (pane?.getAnimations() ?? []).filter((each) => each.animationName === "popin");

        await Promise.allSettled(popins.map((each) => each.finished));
    `);
}

/** On a Mac, Option+E in a text field types an accent, as the app means it to: it does not leave or return to a draft. */
const altInText = {
    skip:
        real.skip || (process.platform === "darwin" ? "Option+E types an accent on a Mac" : false),
} as const;

test("Alt+E sends typing to Go to file and returns to the selected draft", altInText, async () => {
    const id = await newSession(app);
    const draft = "Compare these steps";

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the session");
    await page.setViewport(VIEWPORTS.desktop);
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    await waitPanePopin();
    await page.type({ selector: ".composer textarea" }, draft);
    await page.evaluate(`document.activeElement.setSelectionRange(8, 13)`);
    await page.press("Alt+E");
    await reach({ files: true, layers: 0 }, "the Files dock");
    await page.type(undefined, "read", { append: true });
    assert.equal(await page.evaluate(`return document.activeElement.value`), "read");
    assert.ok(await page.waitFor({ selector: '.ft-row.match[title="README.md"]' }));
    await page.press("Alt+E");
    await reach({ files: false }, "back to the draft");
    assert.deepEqual(await focusedField(), [draft, 8, 13]);
});

test(
    "resizing Files keeps typing in its filter until Alt+E returns to the draft",
    altInText,
    async () => {
        const id = await newSession(app);
        const resize = (width: number) => page.setViewport({ ...VIEWPORTS.desktop, width });

        await fresh();
        await tap(row(id));
        await resize(1099);
        assert.ok(await page.waitFor({ selector: ".composer textarea" }));
        await waitPanePopin();
        await page.type({ selector: ".composer textarea" }, "Keep this draft");
        await page.evaluate(`document.activeElement.setSelectionRange(5, 9)`);
        await page.press("Alt+E");
        await reach({ files: true, layers: 1 }, "Files over the draft");
        await page.type(undefined, "fe", { append: true });
        await page.press("ArrowLeft");
        await resize(1100);
        await reach({ files: true, layers: 0 }, "Files beside the draft");
        await page.type(undefined, "i", { append: true });
        assert.deepEqual(await focusedField(), ["fie", 2, 2]);
        await resize(1099);
        await reach({ files: true, layers: 1 }, "Files over the draft again");
        await page.type(undefined, "l", { append: true });
        assert.deepEqual(await focusedField(), ["file", 3, 3]);
        await page.press("Alt+E");
        await reach({ files: false, layers: 0 }, "the selected draft");
        assert.deepEqual(await focusedField(), ["Keep this draft", 5, 9]);
    },
);

test("a docked menu does not become a closing modal when Files replaces it", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1199 });
    await tap('.topbar [aria-label="Menu"]');
    const menu = '.sheet-host[data-navigation="beside"] .sheet[role="region"]';

    assert.ok(
        await page.waitFor({
            selector: '.sheet-host[data-navigation="over"] .sheet[role="dialog"]',
        }),
    );
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1200 });
    assert.ok(await page.waitFor({ selector: menu }));
    const replaced = await inPage(`
        document.querySelector('.sheet-host [data-place="files"]').click();
        await new Promise(requestAnimationFrame);

        return JSON.stringify(!!document.querySelector('.files-tile') && !document.querySelector('.sheet-host'));
    `);

    assert.equal(replaced, true);
    await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").hide()`);
});

/** Let the newly drawn screen finish moving before the first press, never between taps of a gesture. */
async function waitForEntrance(): Promise<void> {
    await page.evaluate(`
        await new Promise(requestAnimationFrame);
        await Promise.allSettled(
            document
                .getAnimations()
                .filter((each) => Number.isFinite(each.effect.getComputedTiming().endTime))
                .map((each) => each.finished),
        );
    `);
}

test(
    "a quick click on another session row wins, and a double tap opens one session",
    real,
    async () => {
        const second = await newSession(app);
        const side = (id: ConversationId) => `aside.sidebar .session-row[data-id="${id}"] .session`;

        // The plain list has the same selectors but its rows go away when the installed views arrive.
        const ready = async (selector: string) => {
            await waitForModules(page, "pocket-workspace", "pocket-home", "pocket-sessions");
            assert.ok(await page.waitFor({ selector }));
            await waitForEntrance();
        };

        await fresh();
        await page.setViewport(VIEWPORTS.desktop);
        await ready(side(second));

        // Queue the real presses in order, without a DevTools round trip between them. Waiting for
        // the first click to finish drawing the session can take longer than the 280 ms tap guard.
        const pair = async (selector: string, other?: string) => {
            const start = await page.locate({ selector });
            const end = other ? await page.locate({ selector: other }) : start;
            const mouse = (at: typeof start, action: string, count = 1) =>
                page.input([{ type: "mouse", x: at.x, y: at.y, action, count }]);
            const count = other ? 1 : 2;

            await mouse(start, "move");
            await Promise.all([
                mouse(start, "down"),
                mouse(start, "up"),
                ...(other ? [mouse(end, "move")] : []),
                mouse(end, "down", count),
                mouse(end, "up", count),
            ]);
        };

        await pair(side(first), side(second));
        await reach({ path: `/s/${second}` }, "the row clicked last");

        // A double tap stays one: its second press is held, beside the list and where the session slid in.
        for (const [viewport, selector] of [
            [VIEWPORTS.desktop, side(first)],
            [VIEWPORTS.mobile, row(first)],
        ] as const) {
            await fresh();
            await page.setViewport(viewport);
            await ready(selector);
            await page.evaluate(`
                window.__held = [];
                addEventListener("click", (event) => __held.push(event.defaultPrevented), true);
            `);
            await pair(selector);
            await reach({ path: `/s/${first}`, sheet: null, files: false }, "the tapped session");
            assert.deepEqual(await inPage(`return JSON.stringify(window.__held)`), [false, true]);
        }
    },
);

test(
    "a session opened while a closed sheet's history entry comes off stays open",
    real,
    async () => {
        const second = await newSession(app);

        await fresh();
        await tap(row(first));
        await reach({ path: `/s/${first}` }, "the session");
        await tap('.topbar [aria-label="Menu"]');
        await reach({ sheet: "menu", layers: 1 }, "the menu");

        // The next session is chosen after the step back is asked for, and before its popstate arrives.
        const shown = await inPage<{ path: string; id: number; view: number | null }>(`
            const { closeSheet, navigate, store } = await import("/store.js");

            await new Promise((resolve) => {
                history.go = (delta) => {
                    delete history.go;
                    history.go(delta);
                    navigate(${Number(second)});
                    resolve();
                };
                closeSheet();
            });

            while (location.pathname !== "/s/${second}") {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }

            await new Promise((resolve) => setTimeout(resolve, 1500));

            return JSON.stringify({
                path: location.pathname,
                id: store.state.conversationId,
                view: store.state.view.conversation?.id ?? null,
            });
        `);

        assert.deepEqual(shown, { path: `/s/${second}`, id: Number(second), view: Number(second) });
    },
);

test("a swipe reversed at lift leaves Files open", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await openFiles();
    await reach({ files: true, layers: 1 }, "the Files tile");
    const state = await inPage(`
        const target = document.querySelector(".files-tile");
        const fire = (type, clientX) => {
            const finger = new Touch({ target, identifier: 1, clientX, clientY: 310 });

            target.dispatchEvent(new TouchEvent(type, {
                bubbles: true,
                changedTouches: [finger],
                touches: type === "touchend" ? [] : [finger],
            }));
        };

        fire("touchstart", 70);
        fire("touchmove", 190);
        const moved = target.style.translate !== "";

        // The browser can send the last position only with touchend.
        fire("touchend", 83);
        await new Promise(requestAnimationFrame);

        return JSON.stringify([moved, target.style.translate, target.isConnected && !target.inert]);
    `);

    assert.deepEqual(state, [true, "", true]);
    await back();
    await reach({ files: false, layers: 0 }, "the conversation");
});

test("the Files dock releases its space and reverses in place", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1100, height: 560 });
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    const checks = await inPage(`
        const files = (await import("/points.js")).serviceOf("pocket-files");
        const setFilesOpen = (open, tab) => (open ? files.show(tab) : files.hide());
        const { setPrefs, prefs } = await import("/theme.js");
        const { motion } = prefs();
        const frame = () => new Promise(requestAnimationFrame);
        const pane = document.querySelector(".pane");
        const wide = pane.offsetWidth;

        try {
            setPrefs({ motion: "full" });
            setFilesOpen(true, "files");
            await frame();
            await frame();
            const dock = document.querySelector(".files-tile");
            const tree = dock.querySelector(".ft-pane");
            const width = dock.offsetWidth;
            const fits = pane.offsetWidth >= 320 && dock.offsetLeft + width <= innerWidth;

            setFilesOpen(false);
            await frame();
            const floats = dock.isConnected && dock.inert && dock.offsetWidth === width;
            const released = pane.offsetWidth === wide;

            setFilesOpen(true);
            await frame();
            const reversed = tree.isConnected && !dock.inert && pane.offsetWidth < wide;

            setPrefs({ motion: "reduced" });
            setFilesOpen(false);
            await frame();

            return JSON.stringify({ fits, floats, released, reversed, gone: !dock.isConnected });
        } finally {
            setFilesOpen(false);
            setPrefs({ motion });
        }
    `);

    assert.deepEqual(checks, {
        fits: true,
        floats: true,
        released: true,
        reversed: true,
        gone: true,
    });
});

test("Files keeps the reading line in a paragraph taller than the screen", real, async () => {
    const id = await newSession(app);

    await say(app, id, "Describe the coast.");
    await fresh();
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1460, height: 760 });
    await goTo(id);
    assert.ok(await page.waitFor({ selector: ".reply .md p" }));
    const positions = await inPage<number[]>(`
        const files = (await import("/points.js")).serviceOf("pocket-files");
        const setFilesOpen = (open, tab) => (open ? files.show(tab) : files.hide());
        const frame = () => new Promise(requestAnimationFrame);
        const pane = document.querySelector(".scroller");
        const paragraph = pane.querySelector(".reply .md p");
        const text = "A headland of pale sandstone separates the beaches. ".repeat(120);
        paragraph.textContent = text + text;
        const word = document.createRange();
        word.setStart(paragraph.firstChild, text.length);
        word.collapse(true);
        const line = () => Math.round(word.getBoundingClientRect().top - pane.getBoundingClientRect().top);
        await document.fonts.ready;
        await frame();
        await frame();
        pane.scrollTop += line() - 4;
        await frame();
        await frame();
        const before = line();
        setFilesOpen(true, "files");
        await frame();
        await frame();
        const during = line();
        setFilesOpen(false);
        await frame();
        await frame();
        return JSON.stringify([before, during, line()]);
    `);

    assert.ok(
        positions.every((y) => Math.abs(y - 4) <= 25),
        positions.join(", "),
    );
});

test("Mention returns from the file and tree to the visible draft", real, async () => {
    const id = await newSession(app);

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the session");
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    await page.type({ selector: ".composer textarea" }, "Read the opening of ");
    await openFiles();
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file over the tree");
    await tap('.file-tools [title="Mention it in the message box"]');
    await reach({ path: `/s/${id}`, files: false, layers: 0 }, "back to the conversation");
    await until(
        () =>
            inPage<boolean>(`
                const box = document.querySelector(".composer textarea");
                const r = box.getBoundingClientRect();

                return JSON.stringify(document.activeElement === box &&
                    document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === box &&
                    box.value === "Read the opening of @README.md " &&
                    box.selectionStart === box.value.length && box.selectionEnd === box.value.length);
            `),
        "one mention in the visible message box, with the caret after it",
    );
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("Assistant opens with the focused setup action in view on a short phone", real, async () => {
    await fresh();

    try {
        await page.setViewport({ ...VIEWPORTS.mobile, width: 568, height: 320 });
        const trigger = { selector: '[data-assistant-trigger="rail"]' };

        await waitForModules(page, "pocket-workspace", "pocket-navigation", "pip");
        assert.ok(await page.waitFor(trigger));
        await waitForEntrance();
        assert.equal((await page.click(trigger)).covered, undefined);
        assert.ok(await page.waitFor({ selector: ".assistant-overlay.is-open" }));
        // The app's own part, wherever the view that draws the screen puts it.
        const setup = { selector: ".assistant-overlay .button.primary" };
        const actions = await inPage<string[]>(`
            return JSON.stringify([...document.querySelectorAll("${setup.selector}")]
                .map((each) => each.textContent.trim()));
        `);

        assert.deepEqual(actions, ["Set up dictation"]);
        const visible = await inPage<boolean>(`
            const action = document.querySelector("${setup.selector}");
            const rect = action.getBoundingClientRect();
            const x = rect.left + rect.width / 2;

            return JSON.stringify(document.activeElement === action &&
                action.contains(document.elementFromPoint(x, rect.top + 2)) &&
                action.contains(document.elementFromPoint(x, rect.bottom - 2)));
        `);

        assert.ok(visible, "the setup action has focus and is visible from top to bottom");
        // is-open starts the entrance. Back still holds a second tap on the screen sliding in.
        await waitForEntrance();
        assert.equal((await page.click(setup)).covered, undefined);
        await reach({ sheet: "models" }, "the setup in Pocket Models");
    } finally {
        await page.evaluate(`(await import("/assistant-mode.js")).closeAssistant()`);
        await fresh();
    }
});

test(
    "Places navigation: a scoped viewer sees Find but no file tools or owner controls",
    real,
    async () => {
        const viewer = app.config.addUser("Navigation reader", "viewer", [String(first)]);
        const guests = new Browsers({
            dataDir: mkdtempSync(join(root, "places-viewer-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const guest = await guests.open(1);
            const places = async () =>
                JSON.parse(
                    await guest.evaluate(
                        `return JSON.stringify([...document.querySelectorAll('.nav-menu .place')].map(el => el.dataset.place))`,
                    ),
                ) as string[];

            await guest.setViewport(VIEWPORTS.mobile);
            await guest.navigate(`${base}/login?token=${encodeURIComponent(viewer.token)}`);
            await guest.navigate(`${base}/s/${first}`);
            assert.ok(await guest.waitFor({ selector: '.topbar [aria-label="Menu"]' }));
            await guest.click({ selector: '.topbar [aria-label="Menu"]' });
            assert.ok(await guest.waitFor({ selector: '.nav-menu .place[data-place="find"]' }));
            assert.deepEqual(await places(), ["browser", "artifacts", "find", "peeks"]);
            await clickNavigation(guest, { selector: ".nav-menu .menu-all" });
            assert.ok(
                await guest.waitFor({ selector: '.nav-menu .place[data-place="artifacts"]' }),
            );

            for (const id of ["files", "changes", "pip"]) {
                assert.ok(!(await places()).includes(id), `no ${id} for the viewer`);
            }

            await guest.press("Escape");
            await clickNavigation(guest, { label: "App settings" });
            assert.ok(await guest.waitFor({ selector: '.nav-menu[aria-label="App settings"]' }));
            const settings = await guest.evaluate(
                `return document.querySelector('.nav-menu').innerText`,
            );

            assert.match(settings, /Appearance/);
            assert.doesNotMatch(settings, /Providers|Restart server|Refresh models/);
        } finally {
            await guests.closeAll({ final: true });
            app.config.removeUser(viewer.user.id);
        }
    },
);

test("a delayed Chat send clears only the draft it sent", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await tap(".topbar .people-button");
    assert.ok(await page.waitFor({ selector: ".chat-compose textarea" }));
    const results = await inPage<string[][]>(`
        const { actions, drafts, store } = await import("/store.js");
        const chat = actions.chat;
        const box = document.querySelector(".chat-compose textarea");
        const button = document.querySelector(".chat-compose .send");
        const tick = () => new Promise(requestAnimationFrame);
        const edit = async (value) => {
            box.value = value;
            box.dispatchEvent(new InputEvent("input", { bubbles: true }));
            await tick();
        };
        const results = [];

        try {
            for (const replacement of ["next", "sent", null]) {
                let finish;

                actions.chat = () => new Promise((resolve) => { finish = resolve; });
                await edit("sent");
                button.click();
                await tick();

                if (replacement !== null) {
                    await edit("");
                    await edit(replacement);
                }

                finish({ ok: true });
                await tick();
                results.push([box.value, drafts.get("chat-" + store.state.conversationId)]);
            }
        } finally {
            actions.chat = chat;
        }

        return JSON.stringify(results);
    `);

    assert.deepEqual(results, [
        ["next", "next"],
        ["sent", "sent"],
        ["", ""],
    ]);
});

test(
    "a Chat notification focuses the docked Chat, an ordinary visit focuses Pi",
    real,
    async () => {
        await fresh();
        await page.setViewport(VIEWPORTS.desktop);
        const session = `${base}/s/${first}`;
        const focused = (selector: string) =>
            inPage<boolean>(`return JSON.stringify(document.activeElement.matches("${selector}"))`);

        await page.navigate(`${session}?chat=1`);
        await until(() => focused(".chat-compose textarea"), "focus in Chat");
        assert.equal(
            await page.evaluate("return location.pathname + location.search"),
            `/s/${first}`,
        );

        await page.navigate(session);
        await until(() => focused(".composer textarea"), "focus in Pi's box");
        assert.ok(await page.waitFor({ selector: ".people .chat-compose" }));
        await tap(".people-head button");
        await fresh();
    },
);

test("Chat keeps the active mention and the field visible in a short sheet", real, async () => {
    await fresh();
    await page.setViewport({ width: 568, height: 320, scale: 1, mobile: true });
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await tap(".topbar .people-button");
    assert.ok(await page.waitFor({ selector: ".chat-compose textarea" }));
    await page.evaluate(`
        const { store } = await import("/store.js");
        const names = ["Jo", "Kay", "Lia", "Max", "Noor"];
        const users = names.map(name => ({ name, id: name, role: "guest" }));

        store.set({ users: [store.state.me, ...users] });
        await new Promise(requestAnimationFrame);
        const box = document.querySelector(".chat-compose textarea");

        box.focus();
        box.value = "@";
        box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    `);
    await page.press("ArrowUp");
    await until(
        () =>
            inPage<boolean>(`
                const box = document.activeElement;
                const option = document.getElementById(box.getAttribute("aria-activedescendant"));
                const visible = (element) => {
                    const r = element.getBoundingClientRect();

                    return [2, r.height - 2].every(y =>
                        element.contains(document.elementFromPoint(r.x + r.width / 2, r.top + y)));
                };

                return JSON.stringify(!!option && option.textContent.includes("Noor") &&
                    visible(option) && visible(box) && visible(document.querySelector(".chat-compose .send")));
            `),
        "the last mention, Chat field and Send button",
    );
    await page.press("Enter");
    assert.equal(await page.evaluate("return document.activeElement.value"), "@Noor ");
    await fresh();
});

test("a session no longer shared is not kept, whatever the tab hears first", real, async () => {
    const other = await newSession(app);
    const theirs = await newSession(app);
    const guest = app.config.addUser("Ivy", "guest", [String(theirs), String(other)]);
    const owners = page;
    const guests = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-guest-")),
        load: async () => undefined,
        save: () => {},
    });

    await say(app, theirs, "shared for now");

    try {
        page = await guests.open(1);
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.me?.id === ${JSON.stringify(guest.user.id)} &&
                        store.state.sessions.some((each) => each.id === ${Number(theirs)}));
                `)) === true,
            "the guest's list",
            20_000,
        );
        await goTo(theirs);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");
                    const { view, connection } = store.state;

                    return JSON.stringify(connection === "open" && view.conversation?.id === ${Number(theirs)} &&
                        view.entries.size > 0 && ![...view.entries.values()].some((each) => each.partial));
                `)) === true,
            "the shared session, whole",
        );
        await goTo(other);
        await reach({ path: `/s/${other}` }, "another session");

        await inPage<boolean>(`
            const { connect } = await import("/store.js");
            const Source = window.EventSource;

            window.__lost = 0;
            window.EventSource = class extends Source {
                constructor(url) {
                    super(url);
                    this.addEventListener("missing", (event) => {
                        window.__lost++;
                        event.stopImmediatePropagation();
                    });
                }
            };
            connect();
            window.EventSource = Source;

            return "true";
        `);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.connection === "open" && store.state.view.conversation?.id === ${Number(other)});
                `)) === true,
            "connected again",
        );

        const shownAgain = await inPage<boolean>(`
            const { navigate, store } = await import("/store.js");

            navigate(${Number(theirs)});

            return JSON.stringify(store.state.view.conversation?.id === ${Number(theirs)});
        `);

        assert.ok(shownAgain, "kept while it is shared");
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.view.conversation?.id === ${Number(theirs)} &&
                        ![...store.state.view.entries.values()].some((each) => each.partial));
                `)) === true,
            "the session, from the server",
        );

        app.setAccess(owner(app), guest.user.id, { sessions: [String(other)] });
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(window.__lost > 0 && !store.state.sessions.some((each) => each.id === ${Number(theirs)}));
                `)) === true,
            "the list without it",
        );
        const keptAfter = await inPage<boolean>(`
            const { navigate, store } = await import("/store.js");

            navigate(${Number(other)});
            navigate(${Number(theirs)});

            return JSON.stringify(store.state.view.entries.size > 0);
        `);

        assert.ok(!keptAfter, "not kept once it is no longer shared");
    } finally {
        await guests.closeAll({ final: true });
        page = owners;
        app.config.removeUser(guest.user.id);
    }
});

test("finishing streamed Markdown keeps a selection across unchanged blocks", real, async () => {
    await fresh();
    await goTo(first);
    const kept = await inPage<boolean[]>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const box = document.body.appendChild(document.createElement("div"));
        const selection = getSelection();
        const draw = (text, cache, conversationId = 1) =>
            render(h(Markdown, { text, cache, conversationId }), box);
        const text = "Take the **ridge**.\\n\\nUse the *boardwalk*.\\n\\nReturn by";
        const results = [];
        for (const backwards of [false, true]) {
            draw(text, false);
            const start = box.querySelector("strong").firstChild;
            const end = box.querySelector("em").firstChild;
            const [anchor, focus] = backwards ? [end, start] : [start, end];
            selection.setBaseAndExtent(anchor, 1, focus, 3);
            const selected = selection.toString();
            draw(text + " noon.", true);
            results.push(selected.length > 0 && selection.toString() === selected &&
                selection.anchorNode === anchor && selection.focusNode === focus &&
                box.textContent.includes("noon."));
        }
        draw("See [map][link].", false);
        selection.selectAllChildren(box.querySelector("p"));
        draw("See [map][link].\\n\\n[link]: https://example.org/", true);
        results.push(box.querySelector("a")?.textContent === "map");
        draw(text, false);
        selection.selectAllChildren(box.querySelector("strong"));
        draw(text, true, 2);
        results.push(selection.isCollapsed && !box.querySelector(".md-part"));
        render(null, box);
        box.remove();
        return JSON.stringify(results);
    `);

    assert.deepEqual(kept, [true, true, true, true]);
});

test("the sanitizer still takes out what is unsafe, every time", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${Number(first)})`,
            ),
        "the session's view",
    );

    const unsafe = [
        "<script>window.hit = 1</script>",
        '<img src="x" onerror="window.hit = 2">',
        '<a href=" JaVaScRiPt:window.hit = 3">a</a>',
        '<div data-part="approval" class="sheet" style="position:fixed" id="app">b</div>',
        "![shot](file:///tmp/shot.png)",
    ].join("\n\n");
    const drawn = await inPage<{ first: string; second: string }>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const draw = () => {
            const box = document.createElement("div");

            render(h(Markdown, { text: ${JSON.stringify(unsafe)}, cache: false }), box);

            return box.innerHTML;
        };
        return JSON.stringify({ first: draw(), second: draw() });
    `);

    assert.equal(drawn.second, drawn.first, "the same result each time");

    for (const gone of ["<script", "onerror", "JaVaScRiPt", "data-part=", "position:fixed"]) {
        assert.ok(!drawn.first.includes(gone), `${gone} is taken out`);
    }

    assert.match(drawn.first, /<img[^>]+src="\/api\/c\/\d+\/file\?path=%2Ftmp%2Fshot\.png"/);
    assert.equal(await inPage<unknown>(`return JSON.stringify(window.hit ?? null)`), null);
});

test("a sent HEIC photo shows the JPEG the model got", real, async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const photo = readFileSync(new URL("./fixtures/photo.heic", import.meta.url));
    const path = join(app.workspace.uploadDirectory(id), "photo.heic");
    const file = { path, name: "photo.heic", mime: "image/heic", size: photo.length };

    writeFileSync(path, photo);
    await issueUpload(app, id, file);
    await say(app, id, "look at this", [file]);

    await fresh();
    await goTo(id);
    await until(
        async () =>
            (await inPage<string>(
                `return JSON.stringify(document.querySelector(".thumbs .thumb img")?.alt ?? "")`,
            )) === "photo.heic",
        "the HEIC photo's thumbnail",
    );
    const thumbnail = await inPage<{ path: string; width: number }>(`
        const image = document.querySelector(".thumbs .thumb img");

        await image.decode();

        return JSON.stringify({ path: new URL(image.src).pathname, width: image.naturalWidth });
    `);

    assert.match(thumbnail.path, /\/image\/\d+\/0$/, "the image stored in the message");
    assert.ok(thumbnail.width > 0);
});

test(
    "browser theme-color and color-scheme stay synced across CSS overrides, previews, and reloads",
    real,
    async () => {
        await fresh();

        const savedCache = await inPage<string | null>(
            `return JSON.stringify(localStorage.getItem("pocket.themeCache"))`,
        );

        try {
            const result = await inPage<{
                before: string;
                beforeMode: string;
                coldFallback: string;
                override: string;
                cachedOverride: string;
                firstPaintColor: string;
                firstPaintMode: string;
                previewColor: string;
                previewMode: string;
                previewCacheUnchanged: boolean;
                afterPreviewNullColor: string;
                afterPreviewNullMode: string;
                restored: string;
                restoredMode: string;
            }>(`
            const { apply, preview } = await import("/theme.js");
            const tint = () => document.querySelector('meta[name="theme-color"]').content;
            const scheme = () => document.querySelector('meta[name="color-scheme"]').content;

            apply();

            const before = tint();
            const beforeMode = scheme();
            const style = document.createElement("style");

            style.id = "test-theme-override";
            document.head.append(style);

            try {
                document.querySelector('meta[name="theme-color"]').setAttribute("content", "#000000");
                style.textContent = "@layer theme { :root { --bg: ; } }";
                apply();

                const coldFallback = tint();

                style.textContent = "@layer theme { :root { --bg: #123456; } }";
                document.dispatchEvent(new Event("pocket:theme"));

                const override = tint();
                const cached = JSON.parse(localStorage.getItem("pocket.themeCache"));
                const cachedOverride = cached.color;

                localStorage.setItem(
                    "pocket.themeCache",
                    JSON.stringify({
                        ...cached,
                        attrs: { ...cached.attrs, mode: "light" },
                        color: "#123456",
                    }),
                );

                const html = (await (await fetch("/")).text()).replace(
                    '<script type="module" src="/app.js"></script>',
                    "",
                );
                const frame = document.createElement("iframe");

                frame.hidden = true;

                let firstPaintColor = "";
                let firstPaintMode = "";

                try {
                    await new Promise((resolve, reject) => {
                        frame.onload = resolve;
                        frame.onerror = reject;
                        frame.srcdoc = html;
                        document.body.append(frame);
                    });
                    firstPaintColor =
                        frame.contentDocument.querySelector('meta[name="theme-color"]').content;
                    firstPaintMode =
                        frame.contentDocument.querySelector('meta[name="color-scheme"]').content;
                } finally {
                    frame.remove();
                }

                style.remove();
                apply();

                const cacheBeforePreview = localStorage.getItem("pocket.themeCache");

                preview("catppuccin-latte");
                document.dispatchEvent(new Event("pocket:theme"));

                const previewColor = tint();
                const previewMode = scheme();
                const previewCacheUnchanged =
                    localStorage.getItem("pocket.themeCache") === cacheBeforePreview;

                preview(null);

                const afterPreviewNullColor = tint();
                const afterPreviewNullMode = scheme();

                apply();

                return JSON.stringify({
                    before,
                    beforeMode,
                    coldFallback,
                    override,
                    cachedOverride,
                    firstPaintColor,
                    firstPaintMode,
                    previewColor,
                    previewMode,
                    previewCacheUnchanged,
                    afterPreviewNullColor,
                    afterPreviewNullMode,
                    restored: tint(),
                    restoredMode: scheme(),
                });
            } finally {
                style.remove();
                preview(null);
                apply();
            }
        `);

            assert.equal(result.coldFallback, result.before);
            assert.equal(result.override, "#123456");
            assert.equal(result.cachedOverride, "#123456");
            assert.equal(result.firstPaintColor, "#123456");
            assert.equal(result.firstPaintMode, "light");
            assert.equal(result.previewColor, "#eff1f5");
            assert.equal(result.previewMode, "light");
            assert.equal(result.previewCacheUnchanged, true);
            assert.equal(result.afterPreviewNullColor, result.before);
            assert.equal(result.afterPreviewNullMode, result.beforeMode);
            assert.equal(result.restored, result.before);
            assert.equal(result.restoredMode, result.beforeMode);

            await page.evaluate(`
            const cached = JSON.parse(localStorage.getItem("pocket.themeCache"));

            localStorage.setItem(
                "pocket.themeCache",
                JSON.stringify({ ...cached, color: "#123456" }),
            );
        `);
            await page.navigate(`${base}/?noext=1`);
            await until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
                    )) === true,
                "the session list in safe mode",
                20_000,
            );

            const safeReload = await inPage<{ color: string; cachedColor: string; mode: string }>(`
            return JSON.stringify({
                color: document.querySelector('meta[name="theme-color"]').content,
                cachedColor: JSON.parse(localStorage.getItem("pocket.themeCache")).color,
                mode: document.querySelector('meta[name="color-scheme"]').content,
            });
        `);

            assert.equal(safeReload.color, result.before);
            assert.equal(safeReload.cachedColor, result.before);
            assert.equal(safeReload.mode, result.beforeMode);
        } finally {
            await page.evaluate(`
            sessionStorage.removeItem("pocket.noext");
            document.getElementById("test-theme-override")?.remove();
            document.documentElement.style.removeProperty("--bg");

            const saved = ${JSON.stringify(savedCache)};

            if (saved === null) {
                localStorage.removeItem("pocket.themeCache");
            } else {
                localStorage.setItem("pocket.themeCache", saved);
            }
        `);
            await fresh();
            await page.evaluate(`
            const { apply, preview } = await import("/theme.js");

            preview(null);
            apply();
        `);
        }
    },
);

test(
    "a paired palette keeps the system's half when apply runs before themes are listed",
    real,
    async () => {
        const chrome = await Chromium.launch(chromium!, join(root, "theme-pair-browser"), []);

        try {
            const cdp = chrome.connection;
            const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
            const { sessionId } = await cdp.send("Target.attachToTarget", {
                targetId,
                flatten: true,
            });
            const send = (method: string, params: Record<string, unknown> = {}) =>
                cdp.send(method, params, sessionId);

            await send("Page.enable");
            await send("Runtime.enable");

            const run = async (expression: string) => {
                const { result, exceptionDetails } = await send("Runtime.evaluate", {
                    expression,
                    returnByValue: true,
                    awaitPromise: true,
                });

                assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));

                return result.value;
            };

            await send("Emulation.setEmulatedMedia", {
                features: [{ name: "prefers-color-scheme", value: "dark" }],
            });

            const poll = async (expression: string) => {
                try {
                    return await run(expression);
                } catch {
                    return undefined;
                }
            };

            await send("Page.navigate", {
                url: `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
            });
            await until(
                async () => {
                    const state = await poll(
                        `JSON.stringify({
                        href: location.href,
                        ready: document.readyState,
                        map: Boolean(document.querySelector('script[type="importmap"]')),
                    })`,
                    );

                    if (state === undefined) {
                        return false;
                    }

                    const page = JSON.parse(state);

                    return page.href.startsWith(base) && page.ready !== "loading";
                },
                "the app page",
                20_000,
            );
            await until(
                async () =>
                    (await poll(`(async () => {
                        const { store } = await import("/store.js");

                        return Boolean(
                            store.state.me &&
                            Array.isArray(store.state.themeList) &&
                            store.state.themeList.some((each) => each.id === "duo") &&
                            document.querySelector(".home-list .session-row")
                        );
                    })()`)) === true,
                "the app with the paired theme",
                20_000,
            );
            const darkCache = JSON.parse(
                await run(`(async () => {
                    const { apply, setPrefs } = await import("/theme.js");

                    setPrefs({ theme: "duo" });
                    apply();

                    return localStorage.getItem("pocket.themeCache");
                })()`),
            );

            assert.equal(darkCache.attrs.mode, "dark");
            assert.equal(darkCache.color, "#222233");
            assert.equal(darkCache.pair?.dark?.color, "#222233");
            assert.equal(darkCache.pair?.light?.color, "#ddeeff");

            // Close the app, switch the system to light, and load it again.
            await send("Page.navigate", { url: "about:blank" });
            await until(
                async () => (await poll(`location.href === "about:blank"`)) === true,
                "the app to close",
                10_000,
            );
            await send("Emulation.setEmulatedMedia", {
                features: [{ name: "prefers-color-scheme", value: "light" }],
            });
            await send("Page.addScriptToEvaluateOnNewDocument", {
                source: `
                    window.__themeStates = [];
                    const record = () => {
                        const root = document.documentElement;

                        if (!root) {
                            return;
                        }

                        window.__themeStates.push({
                            mode: root.dataset.mode ?? null,
                            scheme:
                                document.querySelector('meta[name="color-scheme"]')?.content ?? null,
                            tint:
                                document.querySelector('meta[name="theme-color"]')?.content ?? null,
                            bg: getComputedStyle(root).getPropertyValue("--bg").trim(),
                        });
                    };

                    new MutationObserver(record).observe(document, {
                        attributes: true,
                        attributeFilter: ["data-mode", "content"],
                        subtree: true,
                    });
                `,
            });
            await send("Page.navigate", { url: `${base}/` });
            await until(
                async () =>
                    (await poll(`Boolean(
                        location.origin === ${JSON.stringify(base)} &&
                        document.querySelector('script[type="importmap"]') &&
                        document.querySelector(".home-list .session-row")
                    )`)) === true,
                "the reopened app page",
                20_000,
            );
            await until(
                async () =>
                    (await poll(`(async () => {
                        const { store } = await import("/store.js");
                        const root = document.documentElement;

                        return Boolean(
                            store.state.me &&
                            Array.isArray(store.state.themeList) &&
                            document.querySelector(".home-list .session-row") &&
                            root.dataset.mode === "light" &&
                            getComputedStyle(root).getPropertyValue("--bg").trim() === "#ddeeff"
                        );
                    })()`)) === true,
                "the app reopened in light mode",
                20_000,
            );
            const result = JSON.parse(
                await run(`JSON.stringify({
                    states: window.__themeStates,
                    mode: document.documentElement.dataset.mode,
                    scheme: document.querySelector('meta[name="color-scheme"]').content,
                    tint: document.querySelector('meta[name="theme-color"]').content,
                    bg: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
                    cache: JSON.parse(localStorage.getItem("pocket.themeCache")),
                })`),
            );

            assert.deepEqual(
                result.states.filter((each: { mode: string | null }) => each.mode === "dark"),
                [],
                "early apply must not restore the cached dark mode over the light first paint",
            );
            assert.equal(result.mode, "light");
            assert.equal(result.scheme, "light");
            assert.equal(result.tint, "#ddeeff");
            assert.equal(result.bg, "#ddeeff");
            assert.equal(result.cache.attrs.mode, "light");
            assert.equal(result.cache.color, "#ddeeff");

            const flip = JSON.parse(
                await run(`(async () => {
                    const { store } = await import("/store.js");
                    const { apply } = await import("/theme.js");
                    const root = document.documentElement;
                    const meta = document.querySelector('meta[name="theme-color"]');

                    store.set({ themeList: undefined });
                    apply();

                    const cache = JSON.parse(localStorage.getItem("pocket.themeCache"));
                    const dark = cache.pair.dark.palette;

                    localStorage.setItem(
                        "pocket.themeCache",
                        JSON.stringify({ ...cache, palette: dark, color: "#222233" }),
                    );

                    const style = document.createElement("style");

                    style.id = "test-pair-empty-bg";
                    style.textContent = "@layer theme { :root { --bg: ; } }";
                    document.head.append(style);
                    meta.setAttribute("content", "#000000");
                    document.dispatchEvent(new Event("pocket:theme"));
                    const fallbackTint = meta.content;

                    style.remove();

                    return JSON.stringify({
                        fallbackTint,
                        cachedFallback: JSON.parse(localStorage.getItem("pocket.themeCache"))
                            .color,
                    });
                })()`),
            );

            assert.equal(flip.fallbackTint, "#ddeeff");
            assert.equal(flip.cachedFallback, "#ddeeff");

            await send("Emulation.setEmulatedMedia", {
                features: [{ name: "prefers-color-scheme", value: "dark" }],
            });
            const flipped = JSON.parse(
                await run(`(async () => {
                    const { apply } = await import("/theme.js");
                    const root = document.documentElement;

                    apply();
                    await new Promise(requestAnimationFrame);

                    return JSON.stringify({
                        mode: root.dataset.mode,
                        bg: getComputedStyle(root).getPropertyValue("--bg").trim(),
                        tint: document.querySelector('meta[name="theme-color"]').content,
                    });
                })()`),
            );

            assert.equal(flipped.mode, "dark");
            assert.equal(flipped.bg, "#222233");
            assert.equal(flipped.tint, "#222233");
        } finally {
            chrome.kill();
            await chrome.exited;
        }
    },
);

test(
    "canceling a preview after a theme stylesheet loads caches the resolved background",
    real,
    async () => {
        await fresh();
        const saved = await inPage<{
            cache: string | null;
            appearance: string | null;
            chosen: string | null;
        }>(`
            return JSON.stringify({
                cache: localStorage.getItem("pocket.themeCache"),
                appearance: localStorage.getItem("pocket.appearance"),
                chosen: localStorage.getItem("pocket.themeChosen"),
            });
        `);

        try {
            const result = await inPage<{
                before: string;
                previewCache: string;
                previewMeta: string;
                resolved: string;
                settledCache: string;
                afterMeta: string;
                cached: string;
            }>(`
                const { apply, prefs, preview, setPrefs } = await import("/theme.js");
                const root = document.documentElement;
                const meta = document.querySelector('meta[name="theme-color"]');
                const resolved = () => getComputedStyle(root).getPropertyValue("--bg").trim().toLowerCase();

                preview(null);

                if (prefs().look !== "pocket") {
                    let switched = false;
                    const onPocket = () => {
                        switched = true;
                    };

                    document.addEventListener("pocket:theme", onPocket);
                    setPrefs({ look: "pocket" });
                    await new Promise((resolve) => {
                        const started = performance.now();
                        const check = () => {
                            if (switched || performance.now() - started > 5000) {
                                resolve();
                            } else {
                                setTimeout(check, 20);
                            }
                        };

                        check();
                    });
                    document.removeEventListener("pocket:theme", onPocket);
                }

                apply();
                const before = JSON.parse(localStorage.getItem("pocket.themeCache")).color;
                let settled = false;
                const onTheme = () => {
                    if (resolved() === "#abcdef") {
                        settled = true;
                    }
                };

                document.addEventListener("pocket:theme", onTheme);

                try {
                    setPrefs({ look: "tinted" });
                    preview("catppuccin-latte");
                    const previewCache = JSON.parse(
                        localStorage.getItem("pocket.themeCache"),
                    ).color;
                    const previewMeta = meta.content;

                    await new Promise((resolve) => {
                        const started = performance.now();
                        const check = () => {
                            if (settled || performance.now() - started > 5000) {
                                resolve();
                            } else {
                                setTimeout(check, 20);
                            }
                        };

                        check();
                    });
                    const resolvedNow = resolved();
                    const settledCache = JSON.parse(
                        localStorage.getItem("pocket.themeCache"),
                    ).color;

                    preview(null);

                    return JSON.stringify({
                        before,
                        previewCache,
                        previewMeta,
                        resolved: resolvedNow,
                        settledCache,
                        afterMeta: meta.content,
                        cached: JSON.parse(localStorage.getItem("pocket.themeCache")).color,
                    });
                } finally {
                    document.removeEventListener("pocket:theme", onTheme);
                    preview(null);
                    setPrefs({ look: "pocket" });
                    apply();
                }
            `);

            assert.equal(result.resolved, "#abcdef");
            assert.equal(result.previewMeta, "#eff1f5");
            assert.equal(result.previewCache, result.before);
            assert.equal(result.settledCache, result.before);
            assert.equal(result.afterMeta.toLowerCase(), "#abcdef");
            assert.equal(result.cached.toLowerCase(), "#abcdef");
        } finally {
            await page.evaluate(`
                const saved = ${JSON.stringify(saved)};
                const { apply, preview } = await import("/theme.js");

                for (const [key, value] of [
                    ["pocket.themeCache", saved.cache],
                    ["pocket.appearance", saved.appearance],
                    ["pocket.themeChosen", saved.chosen],
                ]) {
                    if (value === null) {
                        localStorage.removeItem(key);
                    } else {
                        localStorage.setItem(key, value);
                    }
                }

                preview(null);
                apply();
            `);
        }
    },
);

test(
    "a pocket:theme event with an empty --bg falls back to the current palette background",
    real,
    async () => {
        await fresh();
        const result = await inPage<{ before: string; expected: string; tint: string }>(`
            const { apply, paletteOf, preview, themeVars } = await import("/theme.js");
            const root = document.documentElement;
            const meta = document.querySelector('meta[name="theme-color"]');
            const style = document.createElement("style");

            preview(null);
            apply();
            const expected = themeVars(paletteOf())["--o-bg"];
            const before = meta.content;
            style.id = "test-empty-bg";

            document.head.append(style);

            try {
                style.textContent = "@layer theme { :root { --bg: ; } }";
                meta.setAttribute("content", "#000000");
                document.dispatchEvent(new Event("pocket:theme"));

                return JSON.stringify({ before, expected, tint: meta.content });
            } finally {
                style.remove();
                apply();
            }
        `);

        assert.equal(result.expected, result.before);
        assert.equal(result.tint, result.expected);
    },
);

test(
    "two tabs do not overwrite each other's cached palette color after a preview",
    real,
    async () => {
        const chrome = await Chromium.launch(chromium!, join(root, "theme-tabs-browser"), []);

        try {
            const cdp = chrome.connection;

            const openTab = async () => {
                const { targetId } = await cdp.send("Target.createTarget", {
                    url: "about:blank",
                });
                const { sessionId } = await cdp.send("Target.attachToTarget", {
                    targetId,
                    flatten: true,
                });
                const send = (method: string, params: Record<string, unknown> = {}) =>
                    cdp.send(method, params, sessionId);

                const run = async (expression: string) => {
                    const { result, exceptionDetails } = await send("Runtime.evaluate", {
                        expression,
                        returnByValue: true,
                        awaitPromise: true,
                    });

                    assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));

                    return result.value;
                };

                const poll = async (expression: string) => {
                    try {
                        return await run(expression);
                    } catch {
                        return undefined;
                    }
                };

                await send("Page.enable");
                await send("Runtime.enable");
                await send("Emulation.setEmulatedMedia", {
                    features: [{ name: "prefers-color-scheme", value: "dark" }],
                });

                return { send, run, poll };
            };

            const ready = `(async () => {
                const { store } = await import("/store.js");

                return Boolean(
                    store.state.me &&
                    Array.isArray(store.state.themeList) &&
                    store.state.themeList.some((each) => each.id === "tinted") &&
                    document.querySelector(".home-list .session-row")
                );
            })()`;

            const first = await openTab();

            await first.send("Page.navigate", {
                url: `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
            });
            await until(
                async () => {
                    const state = await first.poll(
                        `JSON.stringify({
                        href: location.href,
                        ready: document.readyState,
                        map: Boolean(document.querySelector('script[type="importmap"]')),
                    })`,
                    );

                    if (state === undefined) {
                        return false;
                    }

                    const page = JSON.parse(state);

                    return page.href.startsWith(base) && page.ready !== "loading";
                },
                "the first tab's app page",
                20_000,
            );
            await until(async () => (await first.poll(ready)) === true, "the first tab", 20_000);

            const second = await openTab();

            await second.send("Page.navigate", { url: `${base}/` });
            await until(
                async () => {
                    const page = await second.poll(
                        `Boolean(document.querySelector('script[type="importmap"]'))`,
                    );

                    return page === true;
                },
                "the second tab's app page",
                20_000,
            );
            await until(async () => (await second.poll(ready)) === true, "the second tab", 20_000);

            const chosen = JSON.parse(
                await second.run(`(async () => {
                    const { prefs, setPrefs } = await import("/theme.js");

                    setPrefs({ theme: "catppuccin-latte" });

                    return JSON.stringify({
                        theme: prefs().theme,
                        cache: JSON.parse(localStorage.getItem("pocket.themeCache")),
                    });
                })()`),
            );

            assert.equal(chosen.theme, "catppuccin-latte");
            assert.equal(chosen.cache.attrs.colors, "catppuccin-latte");
            assert.equal(chosen.cache.color, "#eff1f5");

            const afterCancel = JSON.parse(
                await first.run(`(async () => {
                    const { prefs, preview } = await import("/theme.js");
                    const meta = document.querySelector('meta[name="theme-color"]');

                    preview("tokyo-night");
                    const previewColor = meta.content;
                    preview(null);

                    const cache = JSON.parse(localStorage.getItem("pocket.themeCache"));

                    return JSON.stringify({
                        theme: prefs().theme,
                        previewColor,
                        meta: meta.content,
                        color: cache.color,
                        colors: cache.attrs.colors,
                        paletteBg: cache.palette["--o-bg"],
                    });
                })()`),
            );

            assert.equal(afterCancel.theme, "pocket-neutral");
            assert.equal(afterCancel.previewColor, "#1a1b26");
            assert.equal(afterCancel.meta, "#14161b");
            assert.equal(afterCancel.colors, "catppuccin-latte");
            assert.equal(afterCancel.paletteBg, "#eff1f5");
            assert.equal(afterCancel.color, "#eff1f5");

            const firstPaint = JSON.parse(
                await second.run(`(async () => {
                    const html = (await (await fetch("/")).text()).replace(
                        '<script type="module" src="/app.js"></script>',
                        "",
                    );
                    const frame = document.createElement("iframe");

                    frame.hidden = true;

                    try {
                        await new Promise((resolve, reject) => {
                            frame.onload = resolve;
                            frame.onerror = reject;
                            frame.srcdoc = html;
                            document.body.append(frame);
                        });

                        return JSON.stringify({
                            color: frame.contentDocument.querySelector(
                                'meta[name="theme-color"]',
                            ).content,
                            mode: frame.contentDocument.querySelector(
                                'meta[name="color-scheme"]',
                            ).content,
                        });
                    } finally {
                        frame.remove();
                    }
                })()`),
            );

            assert.equal(firstPaint.color, "#eff1f5");
            assert.equal(firstPaint.mode, "light");
        } finally {
            chrome.kill();
            await chrome.exited;
        }
    },
);

test(
    "canceling a preview while the next theme stylesheet loads keeps the fallback cache",
    real,
    async () => {
        await fresh();
        const saved = await inPage<{
            cache: string | null;
            appearance: string | null;
            chosen: string | null;
        }>(`
            return JSON.stringify({
                cache: localStorage.getItem("pocket.themeCache"),
                appearance: localStorage.getItem("pocket.appearance"),
                chosen: localStorage.getItem("pocket.themeChosen"),
            });
        `);

        try {
            const result = await inPage<{
                before: string;
                tintedResolved: string;
                afterCancel: string;
                settledResolved: string;
                meta: string;
                cached: string;
                look: string;
            }>(`
                const { apply, prefs, preview, setPrefs } = await import("/theme.js");
                const root = document.documentElement;
                const meta = document.querySelector('meta[name="theme-color"]');
                const resolved = () =>
                    getComputedStyle(root).getPropertyValue("--bg").trim().toLowerCase();
                const cacheColor = () =>
                    JSON.parse(localStorage.getItem("pocket.themeCache")).color;
                const waitForTheme = (match) =>
                    new Promise((resolve) => {
                        const timer = setTimeout(done, 5000);
                        const on = () => {
                            const current = document.getElementById("pocket-theme");

                            if ((current?.textContent ?? "").includes(match)) {
                                done();
                            }
                        };
                        function done() {
                            clearTimeout(timer);
                            document.removeEventListener("pocket:theme", on);
                            resolve();
                        }
                        document.addEventListener("pocket:theme", on);
                    });

                preview(null);

                if (prefs().look !== "pocket") {
                    const back = waitForTheme("/themes/pocket/");

                    setPrefs({ look: "pocket" });
                    await back;
                }

                let ready = waitForTheme("/themes/tinted/");

                setPrefs({ look: "tinted" });
                await ready;
                apply();

                const before = cacheColor();
                const tintedResolved = resolved();

                const settled = waitForTheme("/themes/empty/");

                setPrefs({ look: "empty" });
                preview("tokyo-night");
                preview(null);

                const afterCancel = cacheColor();

                await settled;
                await new Promise((resolve) => setTimeout(resolve, 0));

                return JSON.stringify({
                    before,
                    tintedResolved,
                    afterCancel,
                    settledResolved: resolved(),
                    meta: meta.content,
                    cached: cacheColor(),
                    look: prefs().look,
                });
            `);

            assert.equal(result.before, "#abcdef");
            assert.equal(result.tintedResolved, "#abcdef");
            assert.equal(result.look, "empty");
            assert.equal(result.afterCancel, "#14161b");
            assert.equal(result.settledResolved, "");
            assert.equal(result.meta, "#14161b");
            assert.equal(result.cached, "#14161b");
        } finally {
            await page.evaluate(`
                const { apply, preview, setPrefs } = await import("/theme.js");

                preview(null);

                if ((await import("/theme.js")).prefs().look !== "pocket") {
                    setPrefs({ look: "pocket" });
                }

                apply();
            `);
            await page.evaluate(`
                const saved = ${JSON.stringify(saved)};

                for (const [key, value] of [
                    ["pocket.themeCache", saved.cache],
                    ["pocket.appearance", saved.appearance],
                    ["pocket.themeChosen", saved.chosen],
                ]) {
                    if (value === null) {
                        localStorage.removeItem(key);
                    } else {
                        localStorage.setItem(key, value);
                    }
                }
            `);
        }
    },
);

test(
    "theme cache with the same palette and look names but changed values or CSS is not overwritten",
    real,
    async () => {
        await fresh();
        const saved = await inPage<string | null>(
            `return JSON.stringify(localStorage.getItem("pocket.themeCache"))`,
        );

        try {
            const result = await inPage<{
                paletteColor: string;
                paletteBg: string;
                cssColor: string;
                cssUrl: string;
            }>(`
                const { apply, paletteOf, preview, themeVars } = await import("/theme.js");
                const raw = (() => {
                    preview(null);
                    apply();

                    return JSON.parse(localStorage.getItem("pocket.themeCache"));
                })();
                const active = themeVars(paletteOf());
                const otherPalette = { ...raw.palette, "--o-bg": "#112233" };

                localStorage.setItem(
                    "pocket.themeCache",
                    JSON.stringify({ ...raw, palette: otherPalette, color: "#112233" }),
                );
                preview("tokyo-night");
                preview(null);

                const afterPalette = JSON.parse(localStorage.getItem("pocket.themeCache"));
                const otherCss = ["/themes/tinted/AAAAAAAAAAAA/theme.css"];

                localStorage.setItem(
                    "pocket.themeCache",
                    JSON.stringify({
                        ...raw,
                        palette: active,
                        css: otherCss,
                        color: "#445566",
                    }),
                );
                preview("tokyo-night");
                preview(null);

                const afterCss = JSON.parse(localStorage.getItem("pocket.themeCache"));
                preview(null);
                apply();

                return JSON.stringify({
                    paletteColor: afterPalette.color,
                    paletteBg: afterPalette.palette["--o-bg"],
                    cssColor: afterCss.color,
                    cssUrl: afterCss.css[0],
                });
            `);

            assert.equal(result.paletteColor, "#112233");
            assert.equal(result.paletteBg, "#112233");
            assert.equal(result.cssColor, "#445566");
            assert.equal(result.cssUrl, "/themes/tinted/AAAAAAAAAAAA/theme.css");
        } finally {
            await page.evaluate(`
                const saved = ${JSON.stringify(saved)};
                const { apply, preview } = await import("/theme.js");

                if (saved === null) {
                    localStorage.removeItem("pocket.themeCache");
                } else {
                    localStorage.setItem("pocket.themeCache", saved);
                }

                preview(null);
                apply();
            `);
        }
    },
);

test(
    "a late theme stylesheet load updates meta and cache after the load timeout",
    real,
    async () => {
        const tab = await separateTab("theme-slow-browser", "dark");

        try {
            const paused: string[] = [];

            tab.cdp.listen(tab.sessionId, (method, params) => {
                if (
                    method === "Fetch.requestPaused" &&
                    String(params.request?.url ?? "").includes("/themes/slow/")
                ) {
                    paused.push(String(params.request.url));
                    setTimeout(() => {
                        void tab.cdp
                            .send(
                                "Fetch.continueRequest",
                                { requestId: params.requestId },
                                tab.sessionId,
                            )
                            .catch(() => {});
                    }, 5200);
                }
            });
            await tab.send("Fetch.enable", {
                patterns: [{ urlPattern: "*themes/slow*", requestStage: "Request" }],
            });
            await openTabApp(tab, "slow");
            await tab.run(`(() => {
                window.__themeEvents = [];
                const root = document.documentElement;
                const meta = document.querySelector('meta[name="theme-color"]');

                document.addEventListener("pocket:theme", () => {
                    window.__themeEvents.push({
                        at: performance.now(),
                        resolved: getComputedStyle(root).getPropertyValue("--bg").trim(),
                        meta: meta.content,
                        cache: JSON.parse(localStorage.getItem("pocket.themeCache")).color,
                    });
                });

                return "ok";
            })()`);
            await tab.run(`(async () => {
                const { setPrefs } = await import("/theme.js");

                window.__slowSet = performance.now();
                setPrefs({ look: "slow" });

                return "ok";
            })()`);
            await until(
                async () =>
                    (await tab.poll(`Boolean(
                        window.__themeEvents?.length >= 1 &&
                        performance.now() >= window.__slowSet + 3900
                    )`)) === true,
                "the stylesheet load timeout",
                10_000,
            );
            const timedOut = JSON.parse(
                await tab.run(`JSON.stringify({
                    events: window.__themeEvents.length,
                    paused: ${JSON.stringify(paused)},
                    resolved: window.__themeEvents[0]?.resolved ?? null,
                    meta: document.querySelector('meta[name="theme-color"]').content,
                    cache: JSON.parse(localStorage.getItem("pocket.themeCache")).color,
                })`),
            );

            assert.equal(timedOut.events, 1);
            assert.equal(timedOut.resolved, "#14161b");
            assert.equal(timedOut.meta, "#14161b");
            assert.equal(timedOut.cache, "#14161b");

            await new Promise((resolve) => setTimeout(resolve, 3000));

            const loaded = JSON.parse(
                await tab.run(`JSON.stringify({
                    events: window.__themeEvents.length,
                    paused: ${JSON.stringify(paused)},
                    resolved: window.__themeEvents[1]?.resolved ?? null,
                    meta: document.querySelector('meta[name="theme-color"]').content,
                    cache: JSON.parse(localStorage.getItem("pocket.themeCache")).color,
                })`),
            );

            assert.ok(loaded.paused.length > 0);
            assert.equal(loaded.events, 2);
            assert.equal(loaded.resolved, "#a1b2c3");
            assert.equal(loaded.meta, "#a1b2c3");
            assert.equal(loaded.cache, "#a1b2c3");

            await tab.run(`(async () => {
                const { setPrefs } = await import("/theme.js");

                setPrefs({ look: "tinted" });

                return "ok";
            })()`);
            await until(
                async () =>
                    (await tab.poll(
                        `window.__themeEvents.length >= 3 &&
                        document.querySelector('meta[name="theme-color"]').content === "#abcdef"`,
                    )) === true,
                "the fast stylesheet load",
                5_000,
            );
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.equal(
                JSON.parse(await tab.run(`JSON.stringify(window.__themeEvents.length)`)),
                3,
            );
        } finally {
            tab.chrome.kill();
            await tab.chrome.exited;
        }
    },
);

test(
    "apply keeps the inactive pair half's resolved override when switching modes",
    real,
    async () => {
        const tab = await separateTab("theme-pair-override-browser", "dark");

        try {
            await openTabApp(tab, "paired-css");
            await tab.run(`(async () => {
                const { setPrefs } = await import("/theme.js");

                setPrefs({ look: "paired-css", theme: "paired-css" });

                return "ok";
            })()`);
            await until(
                async () =>
                    (await tab.poll(`(async () => {
                        const root = document.documentElement;
                        const cache = JSON.parse(
                            localStorage.getItem("pocket.themeCache") || "null",
                        );

                        return Boolean(
                            cache?.pair?.dark?.color === "#123456" &&
                            cache.attrs?.theme === "paired-css" &&
                            cache.attrs?.colors === "paired-css" &&
                            getComputedStyle(root).getPropertyValue("--bg").trim() ===
                                "#123456" &&
                            document.querySelectorAll("style[data-urls]").length <= 1
                        );
                    })()`)) === true,
                "the paired theme's dark override",
                20_000,
            );
            await tab.emulate("light");
            const light = JSON.parse(
                await tab.run(`(async () => {
                    const { apply } = await import("/theme.js");
                    const root = document.documentElement;

                    apply();
                    await new Promise(requestAnimationFrame);

                    const cache = JSON.parse(localStorage.getItem("pocket.themeCache"));

                    return JSON.stringify({
                        mode: root.dataset.mode,
                        bg: getComputedStyle(root).getPropertyValue("--bg").trim(),
                        tint: document.querySelector('meta[name="theme-color"]').content,
                        darkColor: cache.pair?.dark?.color ?? null,
                        lightColor: cache.pair?.light?.color ?? null,
                    });
                })()`),
            );

            assert.equal(light.mode, "light");
            assert.equal(light.bg, "#654321");
            assert.equal(light.tint, "#654321");
            assert.equal(light.lightColor, "#654321");
            assert.equal(light.darkColor, "#123456");

            await tab.send("Page.navigate", { url: "about:blank" });
            await until(
                async () => (await tab.poll(`location.href === "about:blank"`)) === true,
                "the app to close",
                10_000,
            );
            await tab.emulate("dark");
            await tab.send("Page.addScriptToEvaluateOnNewDocument", {
                source: `
                    window.__themeStates = [];
                    const record = () => {
                        const root = document.documentElement;

                        if (!root) {
                            return;
                        }

                        window.__themeStates.push({
                            mode: root.dataset.mode ?? null,
                            tint:
                                document.querySelector('meta[name="theme-color"]')?.content ?? null,
                            bg: getComputedStyle(root).getPropertyValue("--bg").trim(),
                        });
                    };

                    new MutationObserver(record).observe(document, {
                        attributes: true,
                        attributeFilter: ["data-mode", "content"],
                        subtree: true,
                    });
                `,
            });
            await tab.send("Page.navigate", { url: `${base}/` });
            await until(
                async () =>
                    (await tab.poll(`Boolean(
                        location.origin === ${JSON.stringify(base)} &&
                        document.querySelector('script[type="importmap"]') &&
                        document.readyState !== "loading"
                    )`)) === true,
                "the reopened app page",
                20_000,
            );
            await until(
                async () =>
                    (await tab.poll(`(async () => {
                        const { store } = await import("/store.js");

                        return Boolean(
                            store.state.me &&
                            Array.isArray(store.state.themeList) &&
                            document.querySelector(".home-list .session-row") &&
                            window.__themeStates.length > 0
                        );
                    })()`)) === true,
                "the app reopened in dark mode",
                20_000,
            );
            const reopened = JSON.parse(
                await tab.run(`JSON.stringify({
                    first: window.__themeStates[0] ?? null,
                    mode: document.documentElement.dataset.mode,
                    cache: JSON.parse(localStorage.getItem("pocket.themeCache")),
                })`),
            );

            assert.equal(reopened.first?.mode, "dark");
            assert.equal(reopened.first?.tint, "#123456");
            assert.equal(reopened.mode, "dark");
            assert.equal(reopened.cache.pair.dark.color, "#123456");
            assert.equal(reopened.cache.pair.light.color, "#654321");
        } finally {
            tab.chrome.kill();
            await tab.chrome.exited;
        }
    },
);

test(
    "switching to an identically valued paired palette rebuilds the inactive half",
    real,
    async () => {
        const tab = await separateTab("theme-pair-id-browser", "dark");

        try {
            await openTabApp(tab, "duoa");
            await tab.run(`(async () => {
                const { setPrefs } = await import("/theme.js");

                setPrefs({ look: "pairid", theme: "duoa" });

                return "ok";
            })()`);
            await until(
                async () =>
                    (await tab.poll(`(async () => {
                        const root = document.documentElement;
                        const cache = JSON.parse(
                            localStorage.getItem("pocket.themeCache") || "null",
                        );

                        return Boolean(
                            cache?.pair?.dark?.color === "#123456" &&
                            cache.attrs?.theme === "pairid" &&
                            cache.attrs?.colors === "duoa" &&
                            getComputedStyle(root).getPropertyValue("--bg").trim() ===
                                "#123456" &&
                            document.querySelectorAll("style[data-urls]").length <= 1
                        );
                    })()`)) === true,
                "the first paired palette's dark override",
                20_000,
            );
            await tab.emulate("light");
            const afterLight = JSON.parse(
                await tab.run(`(async () => {
                    const { apply } = await import("/theme.js");
                    const root = document.documentElement;

                    apply();
                    await new Promise(requestAnimationFrame);

                    const cache = JSON.parse(localStorage.getItem("pocket.themeCache"));

                    return JSON.stringify({
                        mode: root.dataset.mode,
                        colors: cache.attrs?.colors,
                        darkColor: cache.pair?.dark?.color ?? null,
                    });
                })()`),
            );

            assert.equal(afterLight.mode, "light");
            assert.equal(afterLight.colors, "duoa");
            assert.equal(afterLight.darkColor, "#123456");

            const switched = JSON.parse(
                await tab.run(`(async () => {
                    const { setPrefs } = await import("/theme.js");
                    const root = document.documentElement;

                    setPrefs({ theme: "duob" });
                    await new Promise(requestAnimationFrame);

                    const cache = JSON.parse(localStorage.getItem("pocket.themeCache"));

                    return JSON.stringify({
                        mode: root.dataset.mode,
                        colors: cache.attrs?.colors,
                        darkColor: cache.pair?.dark?.color ?? null,
                        lightColor: cache.pair?.light?.color ?? null,
                        bg: getComputedStyle(root).getPropertyValue("--bg").trim(),
                    });
                })()`),
            );

            assert.equal(switched.mode, "light");
            assert.equal(switched.colors, "duob");
            assert.equal(switched.darkColor, "#222233");
            assert.equal(switched.lightColor, "#ddeeff");
            assert.equal(switched.bg, "#ddeeff");

            await tab.send("Page.navigate", { url: "about:blank" });
            await until(
                async () => (await tab.poll(`location.href === "about:blank"`)) === true,
                "the app to close",
                10_000,
            );
            await tab.emulate("dark");
            await tab.send("Page.addScriptToEvaluateOnNewDocument", {
                source: `
                    window.__themeStates = [];
                    const record = () => {
                        const root = document.documentElement;

                        if (!root) {
                            return;
                        }

                        window.__themeStates.push({
                            mode: root.dataset.mode ?? null,
                            tint:
                                document.querySelector('meta[name="theme-color"]')?.content ?? null,
                            bg: getComputedStyle(root).getPropertyValue("--bg").trim(),
                        });
                    };

                    new MutationObserver(record).observe(document, {
                        attributes: true,
                        attributeFilter: ["data-mode", "content"],
                        subtree: true,
                    });
                `,
            });
            await tab.send("Page.navigate", { url: `${base}/` });
            await until(
                async () =>
                    (await tab.poll(`Boolean(
                        location.origin === ${JSON.stringify(base)} &&
                        document.querySelector('script[type="importmap"]') &&
                        document.readyState !== "loading"
                    )`)) === true,
                "the reopened app page",
                20_000,
            );
            await until(
                async () =>
                    (await tab.poll(`(async () => {
                        const { store } = await import("/store.js");

                        return Boolean(
                            store.state.me &&
                            Array.isArray(store.state.themeList) &&
                            document.querySelector(".home-list .session-row") &&
                            window.__themeStates.length > 0
                        );
                    })()`)) === true,
                "the app reopened in dark mode",
                20_000,
            );
            const reopened = JSON.parse(
                await tab.run(`JSON.stringify({
                    first: window.__themeStates[0] ?? null,
                    mode: document.documentElement.dataset.mode,
                    cache: JSON.parse(localStorage.getItem("pocket.themeCache")),
                })`),
            );

            assert.equal(reopened.first?.mode, "dark");
            assert.equal(reopened.first?.tint, "#222233");
            assert.equal(reopened.mode, "dark");
            assert.equal(reopened.cache.pair.dark.color, "#222233");
        } finally {
            tab.chrome.kill();
            await tab.chrome.exited;
        }
    },
);

test(
    "a superseded late stylesheet load does not remove it or dispatch a premature theme event",
    real,
    async () => {
        const tab = await separateTab("theme-superseded-browser", "dark");

        try {
            await openTabApp(tab, "slow");
            const paused = new Map<string, string>();

            tab.cdp.listen(tab.sessionId, (method, params) => {
                if (method !== "Fetch.requestPaused") {
                    return;
                }

                const url = String(params.request?.url ?? "");
                const name = url.includes("/themes/slowb/")
                    ? "slowb"
                    : url.includes("/themes/slow/")
                      ? "slow"
                      : null;

                if (name !== null) {
                    paused.set(name, String(params.requestId));
                } else {
                    void tab.cdp
                        .send(
                            "Fetch.continueRequest",
                            { requestId: params.requestId },
                            tab.sessionId,
                        )
                        .catch(() => {});
                }
            });
            await tab.send("Fetch.enable", {
                patterns: [{ urlPattern: "*themes/slow*", requestStage: "Request" }],
            });
            await tab.run(`(() => {
                window.__themeEvents = [];
                const root = document.documentElement;
                const meta = document.querySelector('meta[name="theme-color"]');

                document.addEventListener("pocket:theme", () => {
                    window.__themeEvents.push({
                        resolved: getComputedStyle(root).getPropertyValue("--bg").trim(),
                        meta: meta.content,
                    });
                });

                return "ok";
            })()`);
            await tab.run(`(async () => {
                const { setPrefs } = await import("/theme.js");

                setPrefs({ look: "slow" });

                return "ok";
            })()`);
            await until(async () => paused.has("slow"), "the first stylesheet request", 5_000);
            await until(
                async () => (await tab.poll(`Boolean(window.__themeEvents?.length >= 1)`)) === true,
                "the first stylesheet timeout",
                10_000,
            );
            assert.equal(
                JSON.parse(
                    await tab.run(`JSON.stringify({
                        events: window.__themeEvents.length,
                        resolved: window.__themeEvents[0].resolved,
                    })`),
                ).resolved,
                "#14161b",
            );
            await tab.run(`(() => {
                window.__aLoaded = false;
                document
                    .getElementById("pocket-theme")
                    .addEventListener("load", () => {
                        window.__aLoaded = true;
                    }, { once: true });

                return "ok";
            })()`);
            await tab.run(`(async () => {
                const { setPrefs } = await import("/theme.js");

                setPrefs({ look: "slowb" });

                return "ok";
            })()`);
            await until(async () => paused.has("slowb"), "the second stylesheet request", 5_000);
            await tab.run(`(() => {
                window.__bLoaded = false;
                document
                    .getElementById("pocket-theme")
                    .addEventListener("load", () => {
                        window.__bLoaded = true;
                    }, { once: true });

                return "ok";
            })()`);
            await tab.cdp.send(
                "Fetch.continueRequest",
                { requestId: paused.get("slow")! },
                tab.sessionId,
            );
            await until(
                async () => (await tab.poll(`window.__aLoaded === true`)) === true,
                "the late load of the first stylesheet",
                5_000,
            );
            await new Promise((resolve) => setTimeout(resolve, 100));
            const intermediate = JSON.parse(
                await tab.run(`JSON.stringify({
                    events: window.__themeEvents.length,
                    styles: document.querySelectorAll("style[data-urls]").length,
                    meta: document.querySelector('meta[name="theme-color"]').content,
                    resolved: getComputedStyle(document.documentElement)
                        .getPropertyValue("--bg")
                        .trim(),
                })`),
            );

            assert.equal(intermediate.events, 1);
            assert.equal(intermediate.styles, 2);
            assert.equal(intermediate.meta, "#14161b");
            assert.equal(intermediate.resolved, "#a1b2c3");

            await tab.cdp.send(
                "Fetch.continueRequest",
                { requestId: paused.get("slowb")! },
                tab.sessionId,
            );
            await until(
                async () =>
                    (await tab.poll(`Boolean(
                        window.__bLoaded === true &&
                        window.__themeEvents.length === 2 &&
                        document.querySelector('meta[name="theme-color"]').content ===
                            "#b2c3d4"
                    )`)) === true,
                "the second stylesheet load",
                5_000,
            );
            const loaded = JSON.parse(
                await tab.run(`JSON.stringify({
                    events: window.__themeEvents.length,
                    styles: document.querySelectorAll("style[data-urls]").length,
                    meta: document.querySelector('meta[name="theme-color"]').content,
                    cache: JSON.parse(localStorage.getItem("pocket.themeCache")).color,
                })`),
            );

            assert.equal(loaded.events, 2);
            assert.equal(loaded.styles, 1);
            assert.equal(loaded.meta, "#b2c3d4");
            assert.equal(loaded.cache, "#b2c3d4");
        } finally {
            tab.chrome.kill();
            await tab.chrome.exited;
        }
    },
);

test(
    "with forced colors, the top bar's active button has the system's Highlight",
    real,
    async () => {
        const tab = await separateTab("forced-colors");

        try {
            await tab.send("Emulation.setDeviceMetricsOverride", {
                width: 1440,
                height: 900,
                deviceScaleFactor: 1,
                mobile: false,
            });
            await tab.send("Page.navigate", {
                url: `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
            });
            await until(
                async () =>
                    (await tab.poll(`Boolean(document.querySelector(".session-row"))`)) === true,
                "the signed-in app",
                20_000,
            );
            await tab.send("Emulation.setEmulatedMedia", {
                features: [{ name: "forced-colors", value: "active" }],
            });
            await tab.send("Page.navigate", { url: `${base}/s/${first}` });
            await until(
                async () =>
                    (await tab.poll(
                        `Boolean(document.querySelector('.topbar [aria-label="Menu"]'))`,
                    )) === true,
                "the top bar",
                20_000,
            );
            await tab.run(`document.querySelector('.topbar [aria-label="Menu"]').click()`);
            await until(
                async () =>
                    (await tab.poll(`(() => {
                    const probe = document.createElement("i");

                    probe.style.cssText =
                        "forced-color-adjust: none; background: Highlight; color: HighlightText";
                    document.body.append(probe);
                    const [wanted, shown] = [
                        probe,
                        document.querySelector('.topbar [aria-label="Menu"][aria-expanded="true"]'),
                    ].map((each) => {
                        const { backgroundColor, color } = getComputedStyle(each);

                        return backgroundColor + color;
                    });

                    probe.remove();

                    return matchMedia("(forced-colors: active)").matches && shown === wanted;
                })()`)) === true,
                "Highlight on the open Menu's button",
                10_000,
            );
        } finally {
            tab.chrome.kill();
            await tab.chrome.exited;
        }
    },
);
