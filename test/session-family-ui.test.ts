import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { waitForModules } from "./browser-modules.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { before, after, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { ChatDoc, SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const real = { skip: findBrowser() === undefined ? "Chromium not installed" : false };
let app: App, server: Server, browsers: Browsers, base: string;
let workspace: Promise<void> | undefined;
let lead: ConversationId, branch: ConversationId, proof: ConversationId, other: ConversationId;
const extra = 1476;
const q = JSON.stringify;
const explorer = ".family-explorer";
const result = (id: number) => explorer + ' .session-row[data-id="' + id + '"] > .session';
const get = async <T>(p: BrowserPage, expression: string): Promise<T> =>
    JSON.parse(await p.evaluate("return JSON.stringify(" + expression + ")")) as T;
const wait = async (p: BrowserPage, selector: string) =>
    assert.ok(await p.waitFor({ selector }), selector + " shows");
const run = async (p: BrowserPage, source: string) => p.evaluate(source);

/** Recent's Linked shortcuts group: the count in its head, and its "+N more" row. */
const shortcutsGroup = (p: BrowserPage, host: string) =>
    get<{ count: string; more: string | null; label: string | null } | null>(
        p,
        `(() => {
            const group = [...document.querySelectorAll(${q(host + " .session-group")})].find(
                (each) => each.querySelector(".group-name")?.textContent.trim() === "Linked shortcuts",
            );
            const more = group?.querySelector('[data-family-open="more-shortcuts"]');

            return group ? {
                count: group.querySelector(".group-count").textContent.trim(),
                more: more?.textContent.trim() ?? null,
                label: more?.getAttribute("aria-label") ?? null,
            } : null;
        })()`,
    );
const indexState = (p: BrowserPage) =>
    get<{ heading: string; filter: string; range: string }>(
        p,
        `({
            heading: document.querySelector(".family-heading").textContent.trim(),
            filter: document.querySelector(".family-filters select").value,
            range: document.querySelector(".family-range").textContent.trim(),
        })`,
    );
const focused = (p: BrowserPage, selector: string) =>
    until(
        () => get<boolean>(p, `document.activeElement?.matches(${q(selector)}) ?? false`),
        selector + " focused",
    );

/** The app's own shortcuts take ⌘ where the page says it is a Mac, and Ctrl elsewhere. */
const shortcut = async (p: BrowserPage, key: string) =>
    p.press(
        `${(await get<boolean>(p, "/Mac|iPhone|iPad/.test(navigator.platform)")) ? "Meta" : "Control"}+${key}`,
    );

const enter = async (p: BrowserPage, selector: string) => {
    await wait(p, selector);
    await run(p, "document.querySelector(" + q(selector) + ").focus()");
    await p.press("Enter");
};

async function shot(p: BrowserPage, name: string) {
    const path = process.env.POCKET_FAMILY_SHOTS;

    if (path) {
        // Keep transition frames out of the evidence; do not wait for infinite activity indicators.
        await run(
            p,
            "await Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getComputedTiming().endTime < 2000).map(a=>a.finished))",
        );
        mkdirSync(path, { recursive: true });
        writeFileSync(
            join(path, name + ".jpg"),
            Buffer.from((await p.screenshot()).data, "base64"),
        );
    }
}

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    lead = await newSession(app);
    branch = await newSession(app);
    proof = await newSession(app);
    other = await newSession(app);
    await say(
        app,
        proof,
        "Review the proof.\n\n" +
            Array.from(
                { length: 45 },
                (_, i) => "Print check " + (i + 1) + ": verify the line spacing.",
            ).join("\n\n"),
    );
    await app.harness.commit(async (tx) => {
        const items = (await tx.doc(SessionsDoc)).items;
        const t = Date.UTC(2023, 2, 8);

        Object.assign(items[String(lead)]!, { title: "Atlas proofs" });
        Object.assign(items[String(branch)]!, {
            title: "South plates",
            linkedFrom: { id: Number(lead) },
            updatedAt: t + 1800,
        });
        Object.assign(items[String(proof)]!, {
            title: "Night legend",
            linkedFrom: { id: Number(branch) },
            updatedAt: t + extra - 28.5,
        });
        Object.assign(items[String(other)]!, { title: "Night legend", updatedAt: t });

        for (let i = 0; i < extra; i++) {
            items[String(100000 + i)] = {
                title: i === 0 ? "Night legend" : "Sheet " + (i + 1),
                cwd: "/proofs",
                createdAt: t + i,
                updatedAt: t + i,
                linkedFrom: { id: Number(i % 3 === 0 ? branch : lead) },
                archived: i % 17 === 0,
            };
        }
    }, context);
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        if (workspace && request.url?.startsWith("/x/pocket-workspace/")) {
            void workspace.then(() => handle(request, response));
        } else {
            handle(request, response);
        }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "family-ui-")),
        load: async () => undefined,
        save: () => {},
    });
});
after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "Strict lead follows the Agent Teams setting and never labels a linked worker",
    real,
    async () => {
        const page = await browsers.open(12);
        const title = () =>
            get<string>(page, "document.querySelector('.title-main')?.textContent ?? ''");
        const strict = (strictDelegation: boolean) =>
            app.setExtensionSettings(owner(app), "agent-teams", { strictDelegation });

        await page.setViewport({ width: 390, height: 844, mobile: true, scale: 1 });
        await page.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
        await page.navigate(base + "/s/" + lead);
        await wait(page, ".composer textarea");
        strict(true);

        try {
            await until(
                async () => (await title()) === "Strict lead · Atlas proofs",
                "the lead indicator",
            );
            assert.match(
                await get<string>(page, "document.querySelector('.title-open').title"),
                /^Strict lead · Atlas proofs/,
            );
            await app.setExtensionEnabled(owner(app), "freehand.ts", true);

            try {
                await until(
                    async () => (await title()) === "Atlas proofs",
                    "Freehand to hide Strict lead",
                );
            } finally {
                await app.setExtensionEnabled(owner(app), "freehand.ts", false);
            }

            await until(
                async () => (await title()) === "Strict lead · Atlas proofs",
                "Strict lead to return",
            );
            await page.navigate(base + "/s/" + branch);
            await wait(page, ".composer textarea");
            assert.equal(await title(), "South plates");
            await page.navigate(base + "/s/" + lead);
            await until(
                async () => (await title()) === "Strict lead · Atlas proofs",
                "the lead again",
            );
            await app.setExtensionEnabled(owner(app), "agent-teams.ts", false);
            await until(async () => (await title()) === "Atlas proofs", "the module to turn off");
            await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
            await until(
                async () => (await title()) === "Strict lead · Atlas proofs",
                "the module to turn on",
            );
        } finally {
            strict(false);
        }

        await until(async () => (await title()) === "Atlas proofs", "the ordinary title");
    },
);

for (const mobile of [false, true]) {
    test("browse and return at " + (mobile ? "390×844" : "1920×1080"), real, async () => {
        const p = await browsers.open(mobile ? 2 : 1);
        const device = mobile ? "phone" : "desktop";

        await p.setViewport({
            width: mobile ? 390 : 1920,
            height: mobile ? 844 : 1080,
            scale: 1,
            mobile,
        });
        await p.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
        await p.navigate(base + "/s/" + proof);
        await wait(p, ".scroller .transcript");
        await wait(p, ".family-context .lead-route");
        assert.equal(
            await get(
                p,
                "document.querySelector('.family-context .lead-route strong').textContent",
            ),
            "South plates",
        );
        assert.equal(await get(p, "document.querySelector('.scroller .family-context')"), null);
        await run(
            p,
            `const {togglePin,isPinned}=await import('/theme.js');for(const id of [100001,100002,100003,100004]) if(!isPinned(id)) togglePin(id);`,
        );
        const sidebar = mobile ? ".drawer" : ".sidebar";

        if (mobile) {
            await shortcut(p, "b");
        }

        const toggle = sidebar + ' [data-family-toggle="' + lead + '"]';

        await wait(p, toggle);
        assert.equal(
            await get(
                p,
                `document.querySelectorAll(${q(sidebar + " .session-row[data-id]")}).length`,
            ),
            5,
            "two roots, two shortcuts and the open child",
        );
        // The two other pins are +2 more, in the lead's index filtered to Pinned; Back returns to the row.
        const moreShortcuts = sidebar + ' [data-family-open="more-shortcuts"]';

        assert.deepEqual(await shortcutsGroup(p, sidebar), {
            count: "5",
            more: "+2 more",
            label: "2 more pinned linked sessions of Atlas proofs",
        });
        await enter(p, moreShortcuts);
        await wait(p, explorer + " .session-row");
        assert.deepEqual(await indexState(p), {
            heading: "Atlas proofs",
            filter: "pinned",
            range: "1–4 of 4",
        });
        await enter(p, '[aria-label="Back from session index"]');

        // A computer puts the caret back in the open session's message box; the drawer gives the row its focus.
        if (mobile) {
            await focused(p, moreShortcuts);
        } else {
            await wait(p, moreShortcuts);
        }

        await p.press("Tab");
        await run(p, "document.querySelector(" + q(toggle) + ").focus()");
        assert.equal(
            await get(p, "document.querySelector(" + q(toggle) + ").getAttribute('aria-label')"),
            "Expand 1391 linked sessions",
        );
        const control = await get<{
            hit: number;
            ring: string;
            radius: number;
            border: string;
            inside: boolean;
        }>(
            p,
            `(() => {
                const btn = document.querySelector(${q(toggle)});
                const label = btn.querySelector('.family-browse-label');
                const style = getComputedStyle(label);
                const hit = btn.getBoundingClientRect();
                const box = label.getBoundingClientRect();
                const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
                // Layout size, not the drawn box: a row that is still sliding in is transformed.
                return {
                    hit: Math.min(btn.offsetHeight, btn.offsetWidth),
                    ring: style.outlineStyle,
                    radius: parseFloat(style.borderRadius),
                    border: style.borderStyle,
                    inside: box.right + ring <= hit.right && box.left - ring >= hit.left &&
                        box.top - ring >= hit.top && box.bottom + ring <= hit.bottom,
                };
            })()`,
        );

        assert.ok(control.hit >= 44);
        assert.equal(control.ring, "solid");
        assert.equal(control.border, "none");
        assert.ok(control.inside && control.radius <= 4);
        await shot(p, device + "-recent");
        await enter(p, sidebar + ' [data-family-open="work"]');
        await wait(p, explorer + " .session-row");
        assert.equal(
            await get(p, "document.querySelectorAll('.family-explorer .session-row').length"),
            4,
        );
        await enter(p, '[aria-label="Back from session index"]');
        await enter(p, toggle);
        const direct = sidebar + ' [data-linked-depth="1"]';
        const nested = sidebar + ' [data-linked-depth="2"]';

        // The last direct child is pinned. Wait for the list to draw all batches, then open its sibling's branch.
        await wait(p, direct + '[data-id="100001"]');
        assert.equal(await get(p, `document.querySelectorAll(${q(direct)}).length`), 927);
        assert.equal(await get(p, `document.querySelector(${q(nested)})`), null);
        assert.equal(await get(p, `document.querySelector(${q(sidebar + " .family-more")})`), null);
        await shot(p, device + "-expanded");
        await enter(p, direct + ' [data-family-toggle="' + branch + '"]');
        await wait(p, nested + '[data-id="100003"]');
        assert.equal(await get(p, `document.querySelectorAll(${q(nested)}).length`), 464);
        assert.equal(await shortcutsGroup(p, sidebar), null);
        assert.equal(await get(p, "location.pathname"), "/s/" + proof);
        assert.equal(await get(p, "document.querySelector('.family-explorer')"), null);
        await enter(p, toggle);
        await wait(p, moreShortcuts);
        assert.equal(await get(p, `document.querySelector(${q(direct)})`), null);

        // The separate shortcut index still pages through the family.
        await enter(p, moreShortcuts);
        await wait(p, explorer + " .session-row");
        const filterState = (value: string) =>
            run(
                p,
                `const el=document.querySelector('.family-filters select');el.value=${q(value)};el.dispatchEvent(new Event('change',{bubbles:true}));`,
            );

        await filterState("all");
        await enter(p, '[aria-label="Next page"]');
        assert.equal((await indexState(p)).range, "13–24 of 1,391");
        await filterState("archived");
        assert.equal(
            await get(p, "document.querySelector('.family-range').textContent"),
            "1–12 of 87",
        );
        assert.equal(
            await get(
                p,
                "[...document.querySelectorAll('.family-explorer .session-row')].every(el=>el.textContent.includes('Archived'))",
            ),
            true,
        );
        await filterState("all");
        await enter(p, '[aria-label="Next page"]');
        await enter(p, '[aria-label="Next page"]');
        await wait(p, result(proof));
        const y = await get<number>(
            p,
            "(document.querySelector('.family-explorer .session-items').scrollTop=64,document.querySelector('.family-explorer .session-items').scrollTop)",
        );

        await shot(p, device + "-index");
        await enter(p, result(proof));
        await wait(p, ".scroller .transcript");
        await enter(p, '[aria-label="Back to results"]');
        await wait(p, result(proof));
        assert.equal(
            await get(p, "document.querySelector('.family-pager span').textContent"),
            "Page 3 of 116",
        );
        assert.equal(
            await get(p, "document.activeElement.matches(" + q(result(proof)) + ")"),
            true,
        );
        assert.equal(
            await get(p, "document.querySelector('.family-explorer .session-items').scrollTop"),
            y,
        );
        await p.type({ selector: explorer + " input" }, "Night legend");
        assert.equal(
            await get(p, "document.querySelectorAll('.family-explorer .session-row').length"),
            1,
        );
        assert.match(
            await get<string>(p, "document.querySelector(" + q(result(proof)) + ").innerText"),
            /Atlas proofs › South plates/,
        );
        await enter(p, result(proof));
        await wait(p, ".scroller .transcript");
        await run(p, "history.back()");
        await wait(p, result(proof));
        assert.equal(
            await get(p, "document.querySelector('.family-explorer input').value"),
            "Night legend",
        );
        await run(p, "history.back()");
        await wait(p, toggle);

        if (mobile) {
            await p.press("Escape");
            await wait(p, ".family-context .lead-route");
        }

        // Leave follow mode before moving up. A live view can replace the cached one between a bare
        // scrollTop write and the scroll event that records the reader's place.
        const scrolled = 95;

        await run(
            p,
            `
            const pane = document.querySelector('.scroller');
            pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
            const ended = new Promise(resolve => pane.addEventListener('scrollend', resolve, { once: true }));
            pane.scrollTop = ${scrolled};
            await ended;
        `,
        );
        assert.equal(await get(p, "document.querySelector('.scroller').scrollTop"), scrolled);
        const message = "Update the plate register for " + device + ".";

        await say(app, branch, message);
        await wait(p, ".lead-unread");
        assert.equal(
            await get(
                p,
                "document.querySelector('.transcript').textContent.includes(" + q(message) + ")",
            ),
            false,
        );
        await shot(p, device + "-child");
        await enter(p, ".lead-route");
        await wait(p, '.family-context [data-family-open="header-family"]');
        assert.ok(await p.waitFor({ text: message }));
        assert.equal(await get(p, "document.querySelectorAll('.family-context button').length"), 2);
        await run(p, "history.back()");
        await wait(p, ".scroller .transcript");
        assert.equal(await get(p, "document.querySelector('.lead-unread')"), null);
        assert.equal(await get(p, "document.querySelector('.scroller').scrollTop"), scrolled);

        if (mobile) {
            await shortcut(p, "b");
        }

        await enter(p, sidebar + ' [data-family-open="all"]');
        await p.type({ selector: explorer + " input" }, "Night legend");
        assert.equal(
            await get(p, "document.querySelectorAll('.family-explorer .session-row').length"),
            2,
        );
        assert.equal(await get(p, "document.documentElement.scrollWidth > innerWidth"), false);
        await run(p, "history.back()");
        await enter(p, toggle);
        await enter(p, direct + '[data-id="' + branch + '"] > .session');
        await wait(p, '.family-context [data-family-open="header-family"]');
        assert.equal(await get(p, "location.pathname"), "/s/" + branch);
    });
}

test("waiting is not unread for an unrestricted viewer", real, async () => {
    const guest = app.config.addUser("Team reader", "viewer");
    const p = await browsers.open(4);

    await p.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await p.navigate(base + "/login?token=" + encodeURIComponent(guest.token));
    await p.navigate(base + "/s/" + branch);
    await wait(p, ".family-context");
    const pending = app.approvals.request(
        {
            id: "family-call",
            conversationId: proof,
            taskId: 1 as never,
            callId: "review",
            tool: "write",
            subject: "Save proof notes",
            reason: "Review changes",
            createdAt: Date.now(),
        },
        context,
    );

    try {
        await wait(p, ".family-attn");
        assert.match(
            await get<string>(p, "document.querySelector('.family-attn').innerText"),
            /1 waiting/,
        );
        assert.equal(await get(p, "!!document.querySelector('.lead-unread')"), false);
        await enter(p, '.family-context [data-family-open="header-family"]');
        await wait(p, explorer + " .session-row");
        await p.type({ selector: explorer + " input" }, "Night legend");
        await wait(p, result(proof));
        assert.match(
            await get<string>(p, "document.querySelector(" + q(result(proof)) + ").innerText"),
            /Waiting/,
        );
        assert.equal(
            await get(p, "!!document.querySelector('.family-explorer [aria-label=Archive]')"),
            false,
        );
    } finally {
        app.approvals.answer("family-call", { allow: false, by: "test" });
        await pending;
    }
});

test(
    "a restricted viewer gets no parent identity, counts or inaccessible search hits",
    real,
    async () => {
        const guest = app.config.addUser("Reader", "viewer", [String(proof)]);
        const p = await browsers.open(3);

        await p.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await p.navigate(base + "/login?token=" + encodeURIComponent(guest.token));
        await p.navigate(base + "/s/" + proof);
        await wait(p, ".scroller .transcript");
        assert.equal(await get(p, "!!document.querySelector('.family-context')"), false);
        await p.navigate(base + "/s/index/all");
        await wait(p, result(proof));
        assert.equal(
            await get(p, "document.querySelectorAll('.family-explorer .session-row').length"),
            1,
        );
        assert.doesNotMatch(
            await get<string>(p, "document.body.innerText"),
            /Atlas proofs|South plates|1,391/,
        );
        await p.type({ selector: explorer + " input" }, "South plates");
        assert.equal(
            await get(p, "document.querySelectorAll('.family-explorer .session-row').length"),
            0,
        );
        await p.navigate(base + "/s/index/" + lead);
        await wait(p, ".family-range");
        assert.equal(
            await get(p, "document.querySelector('.family-range').innerText"),
            "0 results",
        );
    },
);

const desktop = { width: 1920, height: 1080, scale: 1, mobile: false };

test("the index keeps a search in progress when the shipped workspace arrives", real, async () => {
    const p = await browsers.open(13);
    const held = Promise.withResolvers<void>();
    const search = explorer + " .search input";
    const field = `document.querySelector(${q(search)})`;

    await p.setViewport(desktop);
    workspace = held.promise;

    try {
        await p.navigate(
            base +
                "/login?token=" +
                encodeURIComponent(app.config.ownerToken) +
                "&next=/s/index/all",
        );
        await wait(p, explorer + " .family-pager");
        assert.equal(await get(p, "!!document.querySelector('.sidebar .resize-handle')"), false);
        // Click in recovery once its pane has stopped moving. Do not refocus after the handoff.
        await run(
            p,
            `await Promise.allSettled(${field}.closest('.pane').getAnimations()
            .filter(a => a.animationName === 'popin').map(a => a.finished))`,
        );
        await p.click({ selector: search });
        await focused(p, search);
        await p.type(undefined, "Sheep");
        await run(p, `${field}.setSelectionRange(3, 5, 'backward')`);
    } finally {
        workspace = undefined;
        held.resolve();
    }

    await wait(p, ".sidebar .resize-handle");
    assert.deepEqual(
        await get(
            p,
            `((el) => [el === document.activeElement, el.value, el.selectionStart,
            el.selectionEnd, el.selectionDirection])(${field})`,
        ),
        [true, "Sheep", 3, 5, "backward"],
    );
    await p.type(undefined, "et", { append: true });
    assert.equal(await get(p, `${field}.value`), "Sheet");
    assert.equal((await indexState(p)).range, "1–12 of 1,389");
});

async function browseAndReturn(p: BrowserPage): Promise<void> {
    // The recovery workspace can already show the pager, then replace its search field on load.
    const search = explorer + " .search input";

    await waitForModules(p, "pocket-workspace", "pocket-sessions");
    await wait(p, explorer + " .family-pager");
    // Focus the field directly while the desktop pane scales into place.
    await run(p, "document.querySelector(" + q(search) + ").focus()");
    await focused(p, search);
    await p.type(undefined, "Sheet");
    await wait(p, explorer + " .search.filled input");
    await wait(p, explorer + " .session-row");
    assert.equal((await indexState(p)).range, "1–12 of 1,389");
    await enter(p, '[aria-label="Next page"]');
    await enter(p, '[aria-label="Next page"]');
    await wait(p, explorer + " .session-row");
    const pager = await get<string>(p, "document.querySelector('.family-pager span').textContent");
    const id = await get<string>(
        p,
        "document.querySelector('.family-explorer .session-row').dataset.id",
    );
    const y = await get<number>(
        p,
        "(document.querySelector('.family-explorer .session-items').scrollTop=64,document.querySelector('.family-explorer .session-items').scrollTop)",
    );

    assert.match(pager, /^Page 3 of /);
    // A click keeps the scroll: focusing the row first would bring it into view.
    await run(p, "document.querySelector(" + q(result(Number(id))) + ").click()");
    await wait(p, '[aria-label="Back to results"]');
    await enter(p, '[aria-label="Back to results"]');
    await wait(p, result(Number(id)));
    assert.equal(await get(p, "document.querySelector('.family-explorer input').value"), "Sheet");
    assert.equal(await get(p, "document.querySelector('.family-pager span').textContent"), pager);
    assert.equal(
        await get(p, "document.activeElement.matches(" + q(result(Number(id))) + ")"),
        true,
    );
    assert.equal(
        await get(p, "document.querySelector('.family-explorer .session-items').scrollTop"),
        y,
    );
}

test("back to an index opened directly or reloaded keeps its results", real, async () => {
    const p = await browsers.open(5);

    await p.setViewport(desktop);
    await p.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
    await p.navigate(base + "/s/index/all");
    await browseAndReturn(p);
    await p.reload();
    await browseAndReturn(p);
});

test(
    "on a phone, back to an index opened directly or reloaded keeps its results",
    real,
    async () => {
        // A phone puts the list's entry under the route at the first tap or key: that must keep the visit's key.
        const p = await browsers.open(8);

        await p.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await p.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
        await p.navigate(base + "/s/index/all");
        // A reload before the first tap or key: the entry still waits for the list to go under it.
        await wait(p, ".family-explorer");
        await p.reload();
        await browseAndReturn(p);
        await p.reload();
        await browseAndReturn(p);
    },
);

test(
    "a new sidebar search replaces the open index's results, and back leaves it once",
    real,
    async () => {
        const p = await browsers.open(6);

        await p.setViewport(desktop);
        await p.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
        await p.navigate(base + "/s/" + proof);
        await wait(p, ".scroller .transcript");
        await enter(p, '.sidebar [data-family-open="all"]');
        await wait(p, explorer + " .session-row");
        await p.type({ selector: explorer + " input" }, "Sheet");
        await enter(p, '[aria-label="Next page"]');
        await p.type({ selector: ".sidebar .search input" }, "Night legend");
        await enter(p, '.sidebar [data-family-open="all"]');
        await until(
            async () =>
                (await get<string>(p, "document.querySelector('.family-explorer input').value")) ===
                "Night legend",
            "the index to take the new search",
        );
        assert.equal(
            await get(p, "document.querySelectorAll('.family-explorer .session-row').length"),
            2,
        );
        assert.equal(
            await get(
                p,
                "document.querySelector('.family-pager span')?.textContent ?? 'Page 1 of 1'",
            ),
            "Page 1 of 1",
        );
        await run(p, "history.back()");
        await wait(p, ".scroller .transcript");
        assert.equal(await get(p, "document.querySelector('.family-explorer')"), null);
    },
);

test(
    "a lead with only new chat shows Unread in a child's header until it is read",
    real,
    async () => {
        const head = await newSession(app);
        const child = await newSession(app);

        await app.harness.commit(async (tx) => {
            const items = (await tx.doc(SessionsDoc)).items;

            Object.assign(items[String(head)]!, { title: "Chat-only lead" });
            Object.assign(items[String(child)]!, {
                title: "Chat-only child",
                linkedFrom: { id: Number(head) },
            });
        }, context);
        const p = await browsers.open(7);

        await p.setViewport(desktop);
        await p.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
        await p.navigate(base + "/s/" + child);
        await wait(p, ".family-context .lead-route");
        assert.equal(await get(p, "!!document.querySelector('.lead-unread')"), false);
        await app.harness.commit(async (tx) => {
            (await tx.doc(ChatDoc, head)).messages.push({
                id: "guest-chat-1",
                userId: "someone-else",
                name: "Someone",
                text: "Check the plates.",
                at: Date.now(),
            });
        }, context);
        await wait(p, ".lead-unread");
        assert.equal(await get(p, "document.querySelector('.lead-unread').textContent"), "Unread");
        await enter(p, ".lead-route");
        await run(p, "const m = await import('/store.js'); m.openSheet({ type: 'chat' });");
        await p.waitFor({ text: "Check the plates." });
        // The chat marks itself read just after it draws the message: leave only once it has.
        await until(
            async () =>
                await get<boolean>(
                    p,
                    "(await import('/store.js')).store.state.chatReads[" + Number(head) + "] > 0",
                ),
            "the lead's chat to be marked read",
        );
        await run(p, "const m = await import('/store.js'); m.navigate(" + Number(child) + ");");
        await wait(p, ".family-context .lead-route");
        await until(
            async () => !(await get<boolean>(p, "!!document.querySelector('.lead-unread')")),
            "the lead's chat to count as read",
        );
    },
);

test(
    "five working linked sessions show two shortcuts, the true count, and +3 more that opens the rest",
    real,
    async () => {
        const boss = await newSession(app);
        const workers = [] as ConversationId[];

        for (let at = 0; at < 5; at++) {
            workers.push(await newSession(app));
        }

        await app.harness.commit(async (tx) => {
            const items = (await tx.doc(SessionsDoc)).items;

            Object.assign(items[String(boss)]!, { title: "Shortcut lead" });

            for (const [at, id] of workers.entries()) {
                Object.assign(items[String(id)]!, {
                    title: `Worker ${at + 1}`,
                    linkedFrom: { id: Number(boss) },
                });
            }
        }, context);
        const p = await browsers.open(9);

        await p.setViewport(desktop);
        await p.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
        await p.navigate(base + "/");
        await until(
            () =>
                get<boolean>(
                    p,
                    `(await import("/store.js")).store.state.sessions.filter((s) => s.linkedFrom?.id === ${Number(boss)}).length === 5`,
                ),
            "the linked sessions in the list",
        );

        // No run works in them on the server: the browser's list says they work.
        const work = (ids: ConversationId[], also = {}) =>
            run(
                p,
                `const { store } = await import("/store.js");
                const ids = ${q(ids.map(Number))};

                store.set((state) => ({
                    sessions: state.sessions.map((s) =>
                        ids.includes(s.id) ? { ...s, busy: true, ...${q(also)} } : s,
                    ),
                }));`,
            );
        const more = '.sidebar [data-family-open="more-shortcuts"]';

        await work(workers);
        await wait(p, more);
        assert.deepEqual(await shortcutsGroup(p, ".sidebar"), {
            count: "5",
            more: "+3 more",
            label: "3 more working linked sessions of Shortcut lead",
        });
        assert.deepEqual(
            await get(
                p,
                `[...document.querySelector(${q(more)}).closest(".session-group").querySelectorAll(".session-row[data-id]")].map((row) => Number(row.dataset.id))`,
            ),
            [Number(workers[4]), Number(workers[3])],
            "the two newest",
        );
        await enter(p, more);
        await wait(p, explorer + " .session-row");
        assert.deepEqual(await indexState(p), {
            heading: "Shortcut lead",
            filter: "working",
            range: "1–5 of 5",
        });
        await enter(p, '[aria-label="Back from session index"]');
        await focused(p, more);

        // Workers of two leads: their +N more opens Pinned & working.
        await work([proof]);
        await until(
            async () => (await shortcutsGroup(p, ".sidebar"))?.more === "+4 more",
            "+4 more",
        );
        assert.deepEqual(await shortcutsGroup(p, ".sidebar"), {
            count: "6",
            more: "+4 more",
            label: "4 more working linked sessions",
        });
        await enter(p, more);
        await wait(p, explorer + " .session-row");
        assert.deepEqual(await indexState(p), {
            heading: "Pinned & working",
            filter: "working",
            range: "1–6 of 6",
        });
        await enter(p, '[aria-label="Back from session index"]');
        await focused(p, more);

        // One past the first two that waits for you still marks the folded group.
        await work([workers[0]!], { waiting: true });
        await run(
            p,
            `document.querySelector(${q(more)}).closest(".session-group").querySelector(".group-head").click()`,
        );
        await wait(p, ".sidebar .session-group.closed .group-trouble.waiting");
    },
);

test("a landscape phone keeps session search results and paging in reach", real, async () => {
    const p = await browsers.open(11);

    await p.setViewport({ width: 568, height: 320, scale: 1, mobile: true });
    await p.navigate(base + "/login?token=" + encodeURIComponent(app.config.ownerToken));
    await wait(p, ".home-list .session-row");
    await p.type({ selector: ".home-list .search input" }, "Sheet");
    const filters = '.home-list [data-family-open="all"]';

    await wait(p, filters);
    assert.match(
        await get<string>(p, `document.querySelector(${q(filters)}).innerText`),
        /not messages/i,
    );
    await enter(p, filters);
    await wait(p, explorer + " .session-row");
    assert.equal(await get(p, "document.querySelector('.family-explorer input').value"), "Sheet");
    assert.equal(
        await get(
            p,
            `(() => {
                const box = document.querySelector('.family-explorer');
                const list = box.querySelector('.session-items').getBoundingClientRect();
                const row = box.querySelector('.session-row').getBoundingClientRect();
                const pager = box.querySelector('.family-pager').getBoundingClientRect();

                return row.top >= list.top && row.bottom <= list.bottom &&
                    list.bottom <= pager.top && pager.bottom <= box.getBoundingClientRect().bottom;
            })()`,
        ),
        true,
    );
    await enter(p, '[aria-label="Next page"]');
    assert.match((await indexState(p)).range, /^13–24 of /);
});

test("a viewer can search the open session's messages and see its pins", real, async () => {
    const guest = app.config.addUser("Proof reader", "viewer", [String(proof)]);
    const reply = (await app.transcripts.allEntries(proof, true)).at(-1)!;

    await app.collab.pin(proof, owner(app), { entryId: reply.id });
    const p = await browsers.open(10);
    const search = ".sidebar .search input";
    const find = ".sidebar .sessions-empty button";

    // Wide enough for the sidebar, narrow enough for Pinned to open over Find.
    await p.setViewport({ ...desktop, width: 1024 });
    await p.navigate(base + "/login?token=" + encodeURIComponent(guest.token));
    await p.navigate(base + "/s/" + proof);
    await wait(p, ".scroller .transcript");
    await p.type({ selector: search }, "line spacing");
    await wait(p, ".sidebar .sessions-empty");
    assert.equal(
        await get(p, "document.querySelector('.sidebar .session-group:not(.kept)')"),
        null,
    );

    // The shortcut does not copy a sidebar search. Only the explicit action uses those words.
    await shortcut(p, "f");
    await focused(p, ".find-input");
    assert.equal(await get(p, "document.activeElement.value"), "");
    await p.press("Escape");
    await enter(p, find);
    await focused(p, ".find-input");
    assert.equal(await get(p, "document.activeElement.value"), "line spacing");
    await wait(p, ".find-result mark");
    await p.type(undefined, "spacing");
    await enter(p, '.sheet-head [aria-label="Pinned messages"]');
    await wait(p, ".pin-main");
    assert.equal(await get(p, "document.querySelector('.tabs .on').innerText"), "Pinned 1");
    await enter(p, ".sheet-back");
    await focused(p, ".find-input");
    assert.equal(await get(p, "document.activeElement.value"), "spacing");
    await p.press("Escape");
    await focused(p, find);
    assert.equal(await get(p, `document.querySelector(${q(search)}).value`), "line spacing");
});
