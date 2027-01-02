/** Keyboard and context menu actions. session-menu.test.ts checks the stock row policy. */
import { cleanUp, newSession, owner, say, scriptedModel, work } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { waitForModules } from "./browser-modules.ts";

after(cleanUp);

const real = { skip: !findBrowser() && "no Chromium-based browser" };
const DESKTOP = { width: 1280, height: 850, scale: 1, mobile: false };

test("the session menu shows its rows and does what they say", real, async (t) => {
    const { app, page, id, see, base } = await screenBrowser(
        t,
        scriptedModel(() => fauxAssistantMessage("Ready.")),
    );
    const ids = [Number(id)];

    for (const title of ["Second", "Third", "Fourth"]) {
        const next = await newSession(app);

        await app.commands.updateSession(next, owner(app), { title });
        ids.push(Number(next));
    }

    const [first, second, third, fourth] = ids as [number, number, number, number];

    await say(app, second as never, "Hello");

    await page.setViewport(DESKTOP);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${second}`,
    );
    await see(`document.querySelector('.composer textarea')`);
    await waitForModules(page, "pocket-sessions");
    await page.evaluate(`(await import('/theme.js')).setPrefs({ motion: 'reduced' });
        window.opened = []; window.copied = [];
        window.open = (...given) => { opened.push(given); };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });`);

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

    await press(third, "Mark unread");
    await see(`(await import('/store.js')).isUnread(${third})`);
    await press(third, "Mark read", false);
    await see(`!(await import('/store.js')).isUnread(${third})`);

    for (const each of [first, third, fourth]) {
        await press(each, "Pin to the top");
        await see(`(await import('/theme.js')).isPinned(${each})`);
    }

    const pinned = JSON.parse(
        await page.evaluate(`JSON.stringify(${"(await import('/store.js')).store.state.pinned"})`),
    );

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
    await see("copied.length === 1");
    await press(second, "Copy folder path", false);
    await see("copied.length === 2");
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
    await press(third, "Unarchive");
    await see(
        `!(await import('/store.js')).store.state.sessions.find((each) => each.id === ${third})?.archived`,
    );

    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});
