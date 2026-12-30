/**
 * The menu of a session as Pi Pocket ships it, in both forms and for each kind of person: which rows there are, in what
 * order and words, and what each press does. It knows nothing of who gives the rows, so it holds before and after they
 * move to a module. `SESSION_MENU_HTML` names a file for the exact markup, to compare 2 versions.
 */
import { cleanUp, newSession, owner, say, scriptedModel, until, work } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { after, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { waitForModules } from "./browser-modules.ts";

after(cleanUp);

const real = { skip: !findBrowser() && "no Chromium-based browser" };
const DESKTOP = { width: 1280, height: 850, scale: 1, mobile: false };
const OPEN = ["Open in new tab", "Copy link", "Copy folder path"];

test("the session menu shows its rows and does what they say", real, async (t) => {
    const { app, page, id, see, base, browsers } = await screenBrowser(
        t,
        scriptedModel(() => fauxAssistantMessage("Ready.")),
    );
    const html: Record<string, string> = {};
    const ids = [Number(id)];

    for (const title of ["Second", "Third", "Fourth"]) {
        const next = await newSession(app);

        await app.commands.updateSession(next, owner(app), { title });
        ids.push(Number(next));
    }

    const [first, second, third, fourth] = ids as [number, number, number, number];

    await say(app, second as never, "Hello");
    const { token: viewer } = app.config.addUser("Vera", "viewer");
    const { token: guest } = app.config.addUser("Sid", "guest", [String(second)]);

    await page.setViewport(DESKTOP);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${second}`,
    );
    await see(`document.querySelector('.composer textarea')`);
    await waitForModules(page, "pocket-sessions");
    await waitForModules(page, "session-tags");
    await page.evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' });
        window.opened = []; window.copied = [];
        window.open = (...given) => { opened.push(given); };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });`);

    const inTab = (tab: typeof page) => {
        const until1 = (condition: string) =>
            until(async () => (await tab.evaluate(`Boolean(${condition})`)) === "true", condition);

        return {
            see: until1,
            async rows(session: number, name: string) {
                const shown: string[][][] = [];

                for (const at of [", null, { x: 200, y: 120 }", ""]) {
                    await tab.evaluate(
                        `(await import('/sessions.js')).openRowMenu(${session}${at})`,
                    );
                    const root = at ? ".session-menu" : ".sheet-body";

                    await until1(`document.querySelector('${root} button')`);
                    shown.push(
                        JSON.parse(
                            await tab.evaluate(
                                `JSON.stringify([...document.querySelectorAll('${root} [role=group]')].map((each) => [...each.querySelectorAll('button')].map((row) => row.children[0].innerText + (row.children[1] ? ' | ' + row.children[1].innerText : ''))))`,
                            ),
                        ),
                    );
                    html[`${name}${at ? " menu" : " sheet"}`] = await tab.evaluate(
                        `document.querySelector('${root}').innerHTML`,
                    );
                    await tab.press("Escape");
                    await until1("!document.querySelector('.sheet-host')");
                }

                assert.deepEqual(shown[0], shown[1], `${name}: both forms have the same rows`);

                return shown[0];
            },
        };
    };

    const mine = inTab(page);

    const press = async (session: number, label: string, at = true) => {
        await page.evaluate(
            `(await import('/sessions.js')).openRowMenu(${session}, null${at ? ", { x: 200, y: 120 }" : ""})`,
        );
        const row = `[...document.querySelectorAll('.session-menu-item, .session-sheet-group .list-item')].find((each) => each.children[0].innerText === '${label}')`;

        await see(row);
        await page.evaluate(`${row}.focus()`);
        await page.press("Enter");
    };

    const state = (what: string) =>
        page.evaluate(`(await import('/store.js')).store.state.${what}`);
    const notice = (text: string) =>
        see(
            `[...document.querySelectorAll('.notice')].some((each) => each.innerText.includes(${JSON.stringify(text)}))`,
        );
    const tail = [["Edit tags | Session tags"], ["Select"], ["Archive"]];
    const session = ["Rename", "Fork", "New session in this folder", "Share"];

    // Which rows there are, for what the session and the person are.
    assert.deepEqual(await mine.rows(third, "plain"), [
        OPEN,
        session,
        ["Pin to the top | this browser", "Mark unread | this browser"],
        ...tail,
    ]);
    await press(third, "Mark unread");
    await see(`(await import('/store.js')).isUnread(${third})`);
    assert.deepEqual((await mine.rows(third, "unread"))![2], [
        "Pin to the top | this browser",
        "Mark read | this browser",
    ]);
    await press(third, "Mark read", false);
    await see(`!(await import('/store.js')).isUnread(${third})`);

    for (const each of [first, third, fourth]) {
        await press(each, "Pin to the top");
        await see(`(await import('/theme.js')).isPinned(${each})`);
    }

    const pinned = JSON.parse(
        await page.evaluate(`JSON.stringify(${"(await import('/store.js')).store.state.pinned"})`),
    );
    const labels = async (at: number) => (await mine.rows(pinned[at]!, `pin ${at}`))![2];

    assert.deepEqual(await labels(0), [
        "Unpin from the top | this browser",
        "Move pin to bottom",
        "Mark unread | this browser",
    ]);
    assert.deepEqual(await labels(1), [
        "Unpin from the top | this browser",
        "Move pin to top",
        "Move pin to bottom",
        "Mark unread | this browser",
    ]);
    assert.deepEqual(await labels(2), [
        "Unpin from the top | this browser",
        "Move pin to top",
        "Mark unread | this browser",
    ]);
    await press(pinned[2], "Move pin to top");
    await see(`(await import('/store.js')).store.state.pinned[0] === ${pinned[2]}`);
    await press(pinned[2], "Move pin to bottom");
    await see(`(await import('/store.js')).store.state.pinned.at(-1) === ${pinned[2]}`);
    await press(pinned[2], "Unpin from the top");
    await see(`!(await import('/theme.js')).isPinned(${pinned[2]})`);

    // Open and copy. The first press of each is what the person sees said, too.
    await press(second, "Open in new tab");
    await see("opened.length === 1");
    assert.deepEqual(JSON.parse(await page.evaluate("JSON.stringify(opened[0])")), [
        `${base}/s/${second}`,
        "_blank",
        "noopener",
    ]);
    await press(second, "Copy link");
    await notice("Copied the link.");
    await press(second, "Copy folder path", false);
    await notice("Copied the folder path.");
    assert.deepEqual(JSON.parse(await page.evaluate("JSON.stringify(copied)")), [
        `${base}/s/${second}`,
        work,
    ]);

    // Rename and Share go to the app's own forms, a step back from the menu.
    await press(second, "Rename");
    await see(`(await import('/store.js')).store.state.sheet?.type === 'rename'`);
    await page.evaluate(`(await import('/store.js')).closeSheet()`);
    await press(second, "Share");
    await see(`(await import('/store.js')).store.state.sheet?.type === 'invite'`);
    await page.evaluate(`(await import('/store.js')).closeSheet()`);
    await see("!document.querySelector('.sheet-host')");

    // Select goes on in the list that opened the menu, here with a real right-click.
    const row = `.session-row[data-id="${third}"]`;

    await see(`document.querySelector('${row}')`);
    await page.evaluate(
        `document.querySelector('${row} button').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 200 }))`,
    );
    await see("document.querySelector('.session-menu')");
    await page.evaluate(
        `[...document.querySelectorAll('.session-menu-item')].find((each) => each.innerText === 'Select').focus()`,
    );
    await page.press("Enter");
    await see(`document.querySelector('${row}.selected')`);
    await page.press("Escape");

    // New sessions: the same folder, and a fork with its history.
    await press(second, "New session in this folder");
    await see(
        `!${JSON.stringify(ids)}.includes((await import('/store.js')).store.state.conversationId)`,
    );
    const made = Number(await state("conversationId"));

    await see(
        `(await import('/store.js')).store.state.sessions.find((each) => each.id === ${made})?.cwd === ${JSON.stringify(work)}`,
    );
    await press(second, "Fork");
    await notice("Opened the fork. The original is unchanged.");
    const fork = Number(await state("conversationId"));

    assert.ok(![...ids, made].includes(fork));
    await see(`document.body.innerText.includes('Ready.')`);
    await see(
        `(await import('/store.js')).store.state.sessions.some((each) => each.id === ${fork})`,
    );

    // Archive of the open session: Home, and Undo comes back to it.
    await press(fork, "Archive");
    await see(`(await import('/store.js')).store.state.conversationId === null`);
    await notice("Archived");
    await see(
        `(await import('/store.js')).store.state.sessions.find((each) => each.id === ${fork})?.archived`,
    );
    await page.evaluate(
        `[...document.querySelectorAll('.notice:not(.leaving):has(.notice-action)')].find((each) => each.innerText.includes('Archived')).click()`,
    );
    await see(`(await import('/store.js')).store.state.conversationId === ${fork}`);
    await press(third, "Archive", false);
    await see(
        `(await import('/store.js')).store.state.sessions.find((each) => each.id === ${third})?.archived`,
    );
    assert.equal(
        Number(await state("conversationId")),
        fork,
        "another session's archive stays here",
    );
    assert.deepEqual(await mine.rows(third, "archived"), [
        OPEN,
        session,
        ...tail.slice(0, 2),
        ["Unarchive"],
    ]);
    await press(third, "Unarchive");
    await see(
        `!(await import('/store.js')).store.state.sessions.find((each) => each.id === ${third})?.archived`,
    );

    // A viewer, and a person invited to 1 session.
    for (const [at, name, token] of [
        [2, "viewer", viewer],
        [3, "guest", guest],
    ] as const) {
        const tab = await browsers.open(at, { viewport: DESKTOP });
        const theirs = inTab(tab);

        await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${second}`);
        await theirs.see(`(await import('/store.js')).store.state.sessions.length > 0`);
        await waitForModules(tab, "pocket-sessions");
        await tab.evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' })`);
        assert.deepEqual(await theirs.rows(second, name), [
            OPEN,
            ...(name === "guest" ? [["Rename"]] : []),
            ["Pin to the top | this browser", "Mark unread | this browser"],
            ["Select"],
            ...(name === "guest" ? [["Archive"]] : []),
        ]);
    }

    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );

    if (process.env.SESSION_MENU_HTML) {
        writeFileSync(process.env.SESSION_MENU_HTML, JSON.stringify(html, null, 4));
    }
});
