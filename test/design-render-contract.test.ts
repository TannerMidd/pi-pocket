// Non-writing Design render contract (`GET c/:conversation/render/snapshot` and `hit-test`):
// exact viewports/scales/versions/modes/tweaks/slides/components, deterministic revision/renderKey,
// geometry/text-block/hit-test alignment, single-render check + accepted findings, role enforcement,
// zero mutations/writes, and Fetch SSRF / cookie isolation.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { cleanUp, newSession, openApp, owner, root, scriptedModel, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { createServer, maxHeaderSize, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { PROBE_LIMITS, sanitizeTarget } from "../src/server/design/probe.ts";
import { buildSpecimenDocument, SPECIMEN_CSP } from "../src/server/design/specimen.ts";
import { writeDesignSystem } from "../src/server/design/tokens.ts";
import {
    ArtifactBodyDoc,
    ArtifactsDoc,
    DesignCommentsDoc,
    type ArtifactMeta,
} from "../src/server/docs.ts";
import { renderFailure } from "../src/server/extensions/design/render-routes.ts";
import { cleanTarget } from "../src/server/extensions/design.ts";
import { createHandler } from "../src/server/http.ts";
import { landing, publishAll, publishDesign } from "./design-fixtures.ts";

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let base = "";
let session: ConversationId;
let other: ConversationId;
const people: Record<string, { token: string; id: string }> = {};

const SYSTEM_TOKENS = {
    color: {
        $type: "color",
        bg: {
            canvas: { $value: "#f6f7fb" },
            surface: { $value: "#ffffff" },
        },
        text: {
            primary: { $value: "#1c1e26" },
        },
        accent: {
            default: { $value: "#3b6cf6" },
        },
    },
    space: {
        $type: "dimension",
        2: { $value: "8px" },
        4: { $value: "16px" },
    },
    radius: {
        $type: "dimension",
        md: { $value: "8px" },
    },
};

const DARK_MODE = {
    color: {
        $type: "color",
        bg: {
            canvas: { $value: "#12131a" },
            surface: { $value: "#1c1e26" },
        },
        text: {
            primary: { $value: "#f6f7fb" },
        },
        accent: {
            default: { $value: "#7aa2f7" },
        },
    },
};

const BUTTON_COMPONENT = `<script type="application/json" id="pocket-component">{"name":"Primary Button","description":"Action trigger","states":["default","hover","disabled"],"tokens":["color.accent.default","space.4"]}</script>
<style>
.btn { display: inline-flex; align-items: center; justify-content: center; padding: var(--space-2) var(--space-4); border: 0; border-radius: var(--radius-md); background: var(--color-accent-default); color: #ffffff; font: 600 14px/1.2 system-ui, sans-serif; }
.btn.is-hover { filter: brightness(1.12); box-shadow: 0 2px 8px rgb(0 0 0 / 0.25); }
.btn.is-disabled { opacity: 0.45; }
</style>
<template data-state="default"><button class="btn" data-pid="btn-default">Save changes</button></template>
<template data-state="hover"><button class="btn is-hover" data-pid="btn-hover">Hovering</button></template>
<template data-state="disabled"><button class="btn is-disabled" data-pid="btn-disabled" disabled>Disabled</button></template>`;

const CHECKABLE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkable</title>
<style>
body { margin: 0; padding: 24px; background: #f6f7fb; color: #1c1e26; font: 16px/1.5 system-ui, sans-serif; }
main { display: flex; flex-direction: column; gap: 16px; }
.bad-color { color: #ff00aa; background: #ffffff; padding: 12px; }
.low-contrast { color: #d8d8d8; background: #ffffff; padding: 12px; }
.tiny-btn { width: 20px; height: 20px; padding: 0; border: 0; background: #3b6cf6; color: #ffffff; }
</style></head><body>
<main data-pid="main">
    <h1 data-pid="title">Audit Page</h1>
    <p class="bad-color" data-pid="off-token-1">Off system text one</p>
    <p class="bad-color" data-pid="off-token-2">Off system text two</p>
    <p class="low-contrast" data-pid="low-contrast">Hard to read</p>
    <button class="tiny-btn" data-pid="tiny">x</button>
    <input type="text" value="ignored by text blocks">
</main>
</body></html>`;

const MODE_AWARE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mode Aware</title>
<style>
body { margin: 0; padding: 32px; background: #f6f7fb; color: #1c1e26; font: 18px/1.4 system-ui, sans-serif; }
html[data-theme="dark"] body { background: #12131a; color: #f6f7fb; }
.panel { width: 320px; height: 120px; padding: 20px; background: #ffffff; }
html[data-theme="dark"] .panel { background: #1c1e26; }
</style></head><body>
<main data-pid="mode-main">
    <div class="panel" data-pid="mode-panel"><h1 data-pid="mode-title">Theme Test</h1></div>
</main>
</body></html>`;

before(async () => {
    app = await openApp(scriptedModel(), join(root, "data"));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    session = await newSession(app);
    other = await newSession(app);

    await publishAll(app, session);
    await publishDesign(app, session, {
        id: "audit",
        title: "Audit page",
        content: CHECKABLE_PAGE,
    });
    await publishDesign(app, session, {
        id: "themed",
        title: "Themed page",
        content: MODE_AWARE_PAGE,
    });
    await publishDesign(app, other, {
        id: "elsewhere",
        title: "Elsewhere",
        content: landing("Other session"),
    });

    // Also add a non-HTML artifact to confirm 404 on non-HTML ids.
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(ArtifactsDoc, session);

        doc.items["notes-md"] = {
            title: "Markdown note",
            type: "markdown",
            versions: [
                {
                    version: 1,
                    taskId: 9100 as unknown as TaskId,
                    callId: "fixture-md",
                    size: 12,
                    createdAt: Date.now(),
                },
            ],
        } as ArtifactMeta;
        await tx.doc(ArtifactBodyDoc, session, "notes-md@1", { content: "# Hello note" });
    }, BACKGROUND_CONTEXT);

    // Create a real project design system in `work/.pi/design` with light & dark modes and a button component.
    writeDesignSystem(work, {
        name: "Contract System",
        tokens: SYSTEM_TOKENS,
        modes: { dark: DARK_MODE },
        components: { button: BUTTON_COMPONENT },
    });

    for (const [name, role, sessions] of [
        ["Gale", "guest", undefined],
        ["Vic", "viewer", undefined],
        ["Sid", "guest", [String(session)]],
    ] as const) {
        const added = app.config.addUser(name, role, sessions ? [...sessions] : undefined);

        people[name] = { token: added.token, id: added.user.id };
    }

    people.owner = { token: app.config.ownerToken, id: owner(app).id };
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

async function call(who: string, path: string, body?: unknown, method?: string) {
    const response = await fetch(`${base}/api/x/design/${path}`, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
            authorization: `Bearer ${people[who]!.token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, any> };
}

/** Call a read-only GET render route with a JSON `spec` payload or raw query string. */
async function renderGet(who: string, path: string, specOrQuery: Record<string, unknown> | string) {
    const query =
        typeof specOrQuery === "string"
            ? specOrQuery
            : `spec=${encodeURIComponent(JSON.stringify(specOrQuery))}`;

    return call(who, `${path}?${query}`, undefined, "GET");
}

test("specimen builder sanitizes untrusted markup, enforces strict no-script/no-network CSP, and hashes deterministically", () => {
    const fakeSystem = {
        name: "Test",
        modes: ["light", "dark"],
        schemes: { light: "light" as const, dark: "dark" as const },
        tokens: [
            {
                path: ["color", "bg", "canvas"],
                name: "color.bg.canvas",
                cssVar: "--color-bg-canvas",
                type: "color" as const,
                tier: "semantic" as const,
                modes: {
                    light: { value: "#f6f7fb", css: "#f6f7fb" },
                    dark: { value: "#12131a", css: "#12131a" },
                },
            },
        ],
        components: [],
        guidelines: "",
        problems: [],
        compiled: { css: "", tailwind: "", json: "", components: "" },
    };
    const malicious = {
        slug: "card",
        name: "Card",
        description: "",
        states: ["default", "hover"],
        markup: {
            default:
                '<div onclick="alert(1)" onload=evil()><script>window.pwn=1</script><iframe src="https://evil.test"></iframe><link rel="stylesheet" href="https://evil.test/x.css"><p>Safe</p></div>',
            hover: '<div class="hover">Hovered</div>',
        },
        css: ".card{color:red}</style><script>alert(2)</script>",
        tokens: [],
    };

    const all = buildSpecimenDocument(fakeSystem, malicious, { mode: "light" });
    const single = buildSpecimenDocument(fakeSystem, malicious, { mode: "dark", state: "hover" });
    const repeat = buildSpecimenDocument(fakeSystem, malicious, { mode: "light" });

    assert.ok(all.html.includes(SPECIMEN_CSP));
    const bodyHtml = all.html.slice(all.html.indexOf("<body>"));

    assert.ok(!/<script\b/i.test(bodyHtml), "no script tags in specimen body");
    assert.ok(!all.html.includes("</style><script"), "CSS cannot close its style tag");
    assert.ok(!/<iframe\b/i.test(bodyHtml));
    assert.ok(!/<link\b/i.test(bodyHtml));
    assert.ok(!/\bonclick\s*=/i.test(bodyHtml));
    assert.ok(!/\bonload\s*=/i.test(bodyHtml));
    assert.ok(bodyHtml.includes("<p>Safe</p>"));
    assert.deepEqual(all.renderedStates, ["default", "hover"]);
    assert.deepEqual(single.renderedStates, ["hover"]);
    assert.equal(single.scheme, "dark");
    assert.equal(all.sourceDigest, repeat.sourceDigest);
    assert.notEqual(all.sourceDigest, single.sourceDigest);
});

test("render queries reject duplicate, mixed and conflicting parameters", async () => {
    const snap = `c/${session}/render/snapshot`;
    const hit = `c/${session}/render/hit-test`;
    const spec = new URLSearchParams({ spec: JSON.stringify({ id: "missing" }) }).toString();
    const component = { slug: "missing", state: "default" };

    for (const query of [
        `${spec}&${spec}`,
        `${spec}&id=missing`,
        "id=missing&id=missing",
        "id=missing&scale=1&scale=2",
        "id=missing&point=1,2",
        "id=missing&x=1&y=2",
        "id=missing&state=hover",
        new URLSearchParams({ component: JSON.stringify(component), state: "hover" }).toString(),
        { component, state: "hover" },
        { id: "missing", state: "hover" },
        { id: "missing", point: { x: 1, y: 2 } },
        { id: "missing", viewport: "desktop", width: 800, height: 600 },
    ]) {
        assert.equal((await renderGet("owner", snap, query)).status, 400, JSON.stringify(query));
    }

    assert.equal((await renderGet("owner", hit, "id=missing&point=1,2&x=3&y=4")).status, 400);
    assert.equal((await renderGet("owner", snap, "component=missing&state=hover")).status, 404);
});

test("the production Node header limit can reject an encoded spec before the route", async () => {
    // Each tab expands to %09, so the URL can exceed the transport limit even for short JSON.
    const spec = JSON.stringify({ id: "missing" }) + "\t".repeat(Math.ceil(maxHeaderSize / 3));
    const query = new URLSearchParams({ spec });
    const response = await fetch(`${base}/api/x/design/c/${session}/render/snapshot?${query}`, {
        headers: { authorization: `Bearer ${people.owner!.token}`, "x-pocket": "1" },
    });

    assert.equal(response.status, 431);
    await response.body?.cancel();
});

test("render spec limit counts decoded UTF-8 bytes on a transport with a larger limit", async () => {
    const listener = createServer(
        { maxHeaderSize: 64 * 1024 },
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));

    try {
        const { port } = listener.address() as { port: number };
        const snap = `http://127.0.0.1:${port}/api/x/design/c/${session}/render/snapshot`;
        const json = JSON.stringify({ id: "missing", tweaks: { label: "世界" } });
        const limit = json + " ".repeat(16_384 - Buffer.byteLength(json));

        for (const [spec, status] of [
            [limit, 404],
            [limit + " ", 400],
        ] as const) {
            const response = await fetch(`${snap}?${new URLSearchParams({ spec })}`, {
                headers: { authorization: `Bearer ${people.owner!.token}`, "x-pocket": "1" },
            });

            assert.equal(response.status, status);
            await response.body?.cancel();
        }
    } finally {
        listener.closeAllConnections();
        listener.close();
    }
});

test("hit-test rejects snapshot flags in both encodings, including disabled or invalid values", async () => {
    const hit = `c/${session}/render/hit-test`;
    const point = { x: 1, y: 2 };

    for (const flag of ["fullPage", "check"]) {
        for (const value of [true, false, null, {}, { enabled: "no" }]) {
            const spec = { id: "missing", point, [flag]: value };
            const flat = new URLSearchParams({
                id: "missing",
                point: "1,2",
                [flag]: JSON.stringify(value),
            });

            assert.equal((await renderGet("owner", hit, spec)).status, 400, JSON.stringify(spec));
            assert.equal(
                (await renderGet("owner", hit, flat.toString())).status,
                400,
                flat.toString(),
            );
        }
    }
});

test("snapshot validates flag types and reserves check for artifacts", async () => {
    const snap = `c/${session}/render/snapshot`;

    for (const query of [
        { id: "missing", fullPage: "true" },
        { id: "missing", fullPage: {} },
        { id: "missing", check: 1 },
        { id: "missing", check: { enabled: "true" } },
        { id: "missing", check: { typo: false } },
        { component: { slug: "missing" }, check: false },
        { component: { slug: "missing" }, check: { enabled: false } },
        "component=missing&check=0",
        'id=missing&check={"enabled":1}',
        "id=missing&fullPage={}",
    ]) {
        assert.equal((await renderGet("owner", snap, query)).status, 400, JSON.stringify(query));
    }

    assert.equal((await renderGet("owner", snap, "id=missing&check=0&fullPage=1")).status, 404);
});

test("renderFailure distinguishes a CDP timeout from a stopped browser", () => {
    const web = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };

    for (const [message, status] of [
        ["The browser did not answer Page.captureScreenshot in time.", 504],
        ["The browser stopped.", 503],
        ["The browser closed.", 503],
        ["Could not start /opt/chromium: spawn EACCES", 503],
        ["The browser exited as it started (code 1).", 503],
    ] as const) {
        const failure = renderFailure(web, new Error(message), "Render failed.");

        assert.equal("status" in failure && failure.status, status);
        assert.equal(failure.message, message);
    }
});

test("request validation, target exclusivity, permissions, and 400/404 status codes", async () => {
    const snap = `c/${session}/render/snapshot`;
    const hit = `c/${session}/render/hit-test`;

    // Target exclusivity & query validation.
    assert.equal((await renderGet("owner", snap, {})).status, 400);
    assert.equal(
        (await renderGet("owner", snap, { id: "landing", component: { slug: "button" } })).status,
        400,
    );
    assert.equal((await renderGet("owner", snap, "spec=%7Bbad")).status, 400);
    assert.equal((await renderGet("owner", snap, "spec=%7B%7D&id=landing")).status, 400);
    assert.equal((await call("owner", snap, { id: "landing" }, "POST")).status, 405);

    // Invalid viewport, scale, colorScheme, mode, tweaks, slide, version, point.
    assert.equal(
        (await renderGet("owner", snap, { id: "landing", viewport: "giant" })).status,
        400,
    );
    assert.equal(
        (await renderGet("owner", snap, { id: "landing", viewport: { width: 100, height: 400 } }))
            .status,
        400,
    );
    assert.equal(
        (await renderGet("owner", snap, { id: "landing", viewport: { width: 800, height: 3000 } }))
            .status,
        400,
    );
    assert.equal(
        (
            await renderGet("owner", snap, {
                id: "landing",
                viewport: { width: "800", height: 600 },
            })
        ).status,
        400,
    );
    assert.equal((await renderGet("owner", snap, { id: "landing", scale: 3 })).status, 400);
    assert.equal((await renderGet("owner", snap, { id: "landing", scale: 0.2 })).status, 400);
    assert.equal(
        (await renderGet("owner", snap, { id: "landing", colorScheme: "sepia" })).status,
        400,
    );
    assert.equal(
        (await renderGet("owner", snap, { id: "landing", mode: "nonexistent" })).status,
        400,
    );
    assert.equal(
        (await renderGet("owner", snap, { id: "landing", tweaks: { a: { nested: 1 } } })).status,
        400,
    );
    assert.equal((await renderGet("owner", snap, { id: "landing", slide: 0 })).status, 400);
    assert.equal((await renderGet("owner", snap, { id: "landing", slide: 101 })).status, 400);
    assert.equal((await renderGet("owner", snap, { id: "landing", version: 0 })).status, 400);
    assert.equal((await renderGet("owner", snap, { id: "landing", version: 99 })).status, 404);

    // Hit-test point validation.
    assert.equal(
        (await renderGet("owner", hit, { id: "landing", viewport: { width: 800, height: 600 } }))
            .status,
        400,
    );
    assert.equal(
        (
            await renderGet("owner", hit, {
                id: "landing",
                viewport: { width: 800, height: 600 },
                point: { x: -1, y: 10 },
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await renderGet("owner", hit, {
                id: "landing",
                viewport: { width: 800, height: 600 },
                point: { x: 800, y: 10 },
            })
        ).status,
        400,
    );

    // Missing, __proto__, non-HTML, and foreign conversation artifacts -> 404.
    assert.equal((await renderGet("owner", snap, { id: "missing" })).status, 404);
    assert.equal((await renderGet("owner", snap, { id: "__proto__" })).status, 404);
    assert.equal((await renderGet("owner", snap, { id: "notes-md" })).status, 404);
    assert.equal((await renderGet("owner", snap, { id: "elsewhere" })).status, 404);
    assert.equal(
        (await renderGet("owner", `c/${other}/render/snapshot`, { id: "landing" })).status,
        404,
    );
    assert.equal(
        (await renderGet("owner", "c/99999/render/snapshot", { id: "landing" })).status,
        404,
    );

    // Component validation.
    assert.equal((await renderGet("owner", snap, { component: { slug: "Bad_Slug" } })).status, 400);
    assert.equal((await renderGet("owner", snap, { component: { slug: "nope" } })).status, 404);
    assert.equal(
        (await renderGet("owner", snap, { component: { slug: "button", state: "pressed" } }))
            .status,
        404,
    );
    assert.equal(
        (await renderGet("owner", snap, { component: { slug: "button" }, mode: "nope" })).status,
        400,
    );
    assert.equal(
        (await renderGet("owner", snap, { component: { slug: "button" }, slide: 1 })).status,
        400,
    );
    assert.equal(
        (await renderGet("owner", snap, { component: { slug: "button" }, check: true })).status,
        400,
    );

    // Session-invited guest (Sid) still receives 404 for extension routes.
    assert.equal((await renderGet("Sid", snap, { id: "landing" })).status, 404);
    assert.equal(
        (await renderGet("Sid", hit, { id: "landing", point: { x: 10, y: 10 } })).status,
        404,
    );

    // Viewer (Vic) cannot bypass steer routes with role/owner fields in body.
    assert.equal(
        (
            await call("Vic", `c/${session}/export`, {
                id: "landing",
                format: "html",
                role: "owner",
                owner: true,
            })
        ).status,
        404,
    );
    assert.equal(
        (
            await call("Vic", `c/${session}/system/check`, {
                id: "landing",
                role: "owner",
                owner: true,
            })
        ).status,
        404,
    );
    assert.equal(
        (
            await call("Vic", `c/${session}/designs/landing/comments`, {
                version: 3,
                text: "spoof",
                target: { selector: "h1", rect: { x: 0, y: 0, width: 10, height: 10 } },
                role: "owner",
                owner: true,
            })
        ).status,
        404,
    );
});

test(
    "snapshot returns exact viewport/scale/version/tweaks/mode frames, stable keys, accurate geometry/textBlocks, and hit-test alignment",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const snap = `c/${session}/render/snapshot`;
        const hit = `c/${session}/render/hit-test`;

        const first = await renderGet("owner", snap, {
            id: "landing",
            version: 3,
            viewport: { width: 800, height: 600 },
            tweaks: { "--accent": "#ff0000", shout: true },
        });

        assert.equal(first.status, 200);
        const body = first.data;

        assert.equal(body.kind, "artifact");
        assert.equal(body.coordinateSpace, "page");
        assert.deepEqual(body.scroll, { x: 0, y: 0 });
        assert.deepEqual(body.viewport, { width: 800, height: 600 });
        assert.equal(body.scale, 1);
        assert.equal(body.fullPage, false);
        assert.equal(body.colorScheme, "light");
        assert.deepEqual(body.tweaks, { "--accent": "#ff0000", shout: true });
        assert.deepEqual(body.artifact, {
            id: "landing",
            version: 3,
            kind: "page",
            title: "Coffee landing page",
            page: null,
        });
        assert.equal(body.component, null);
        assert.equal(body.deck, null);
        assert.equal(body.check, null);
        assert.deepEqual(body.errors, []);
        assert.deepEqual(body.failedRequests, []);

        assert.equal(body.frame.mime, "image/png");
        assert.equal(body.frame.encoding, "base64");
        assert.equal(body.frame.width, 800);
        assert.equal(body.frame.height, 600);
        assert.equal(body.frame.cssWidth, 800);
        assert.equal(body.frame.cssHeight, 600);
        const png = Buffer.from(body.frame.data, "base64");

        assert.equal(png.length, body.frame.bytes);
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [800, 600]);

        // Every geometry entry conforms to Design Target shape (`cleanTarget`).
        assert.ok(Array.isArray(body.geometry) && body.geometry.length > 5);
        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };

        for (const item of body.geometry) {
            assert.doesNotThrow(() => cleanTarget(fakeWeb, item));
        }

        const headline = body.geometry.find((item: any) => item.pid === "headline");
        const cta = body.geometry.find((item: any) => item.pid === "cta");
        const card1Strong = body.geometry.find(
            (item: any) => item.pid === "card-1" && item.tag === "strong",
        );

        assert.ok(headline, "headline geometry present");
        assert.ok(cta, "cta geometry present");
        assert.ok(card1Strong, "nested strong inside card-1 inherits nearest data-pid");
        assert.equal(headline.selector, '[data-pid="headline"]');
        assert.equal(headline.tag, "h1");
        assert.equal(headline.text, "Fresh coffee, roasted on Tuesdays");
        assert.ok(
            headline.html.startsWith("<h1"),
            `expected raw h1 outerHTML, got ${headline.html}`,
        );
        assert.ok(
            headline.html.includes("</h1>"),
            `expected closing </h1> tag, got ${headline.html}`,
        );
        assert.ok(
            !headline.html.includes("\u2039"),
            "html must not replace angle brackets with U+2039",
        );
        // Verify tweaks actually applied to computed styles!
        assert.equal(cta.styles["background-color"], "rgb(255, 0, 0)");

        // Text blocks include headline & CTA, exclude scripts/styles.
        assert.ok(body.textBlocks.some((block: any) => block.pid === "headline"));
        assert.ok(body.textBlocks.some((block: any) => block.pid === "cta"));
        assert.ok(!body.textBlocks.some((block: any) => block.tag === "script"));

        // Repeated call via flat query parameters with reordered tweaks returns identical deterministic renderKey and revision.
        const second = await renderGet(
            "owner",
            snap,
            `id=landing&version=3&viewport=800x600&tweaks=${encodeURIComponent(JSON.stringify({ shout: true, "--accent": "#ff0000" }))}`,
        );

        assert.equal(second.status, 200);
        assert.equal(second.data.renderKey, body.renderKey);
        assert.equal(second.data.revision, body.revision);

        // Changing version changes both revision and renderKey; changing tweaks/viewport/scale changes renderKey.
        const v1 = await renderGet("owner", snap, {
            id: "landing",
            version: 1,
            viewport: { width: 800, height: 600 },
        });

        assert.equal(v1.status, 200);
        assert.equal(v1.data.artifact.version, 1);
        assert.notEqual(v1.data.revision, body.revision);
        assert.notEqual(v1.data.renderKey, body.renderKey);

        const scaled = await renderGet("owner", snap, {
            id: "landing",
            version: 3,
            viewport: { width: 400, height: 300 },
            scale: 2,
        });

        assert.equal(scaled.status, 200);
        assert.equal(scaled.data.frame.width, 800);
        assert.equal(scaled.data.frame.height, 600);
        assert.equal(scaled.data.frame.cssWidth, 400);
        assert.equal(scaled.data.frame.cssHeight, 300);
        assert.notEqual(scaled.data.renderKey, body.renderKey);

        // Mode rendering changes frame and renderKey.
        const lightTheme = await renderGet("owner", snap, {
            id: "themed",
            viewport: { width: 640, height: 360 },
            mode: "light",
        });
        const darkTheme = await renderGet("owner", snap, {
            id: "themed",
            viewport: { width: 640, height: 360 },
            mode: "dark",
        });

        assert.equal(lightTheme.status, 200);
        assert.equal(darkTheme.status, 200);
        assert.equal(lightTheme.data.mode, "light");
        assert.equal(lightTheme.data.colorScheme, "light");
        assert.equal(darkTheme.data.mode, "dark");
        assert.equal(darkTheme.data.colorScheme, "dark");
        assert.notEqual(lightTheme.data.renderKey, darkTheme.data.renderKey);
        assert.notEqual(lightTheme.data.frame.data, darkTheme.data.frame.data);

        // Hit-test exact known elements, nested element, and blank area; verify renderKey & rect alignment.
        const hitHeadline = await renderGet("owner", hit, {
            id: "landing",
            version: 3,
            viewport: { width: 800, height: 600 },
            tweaks: { "--accent": "#ff0000", shout: true },
            point: {
                x: headline.rect.x + headline.rect.width / 2,
                y: headline.rect.y + headline.rect.height / 2,
            },
        });

        assert.equal(hitHeadline.status, 200);
        assert.equal(hitHeadline.data.renderKey, body.renderKey);
        assert.equal(hitHeadline.data.revision, body.revision);
        assert.equal(hitHeadline.data.target.pid, "headline");
        assert.equal(hitHeadline.data.target.selector, headline.selector);
        assert.ok(hitHeadline.data.target.html.includes("</h1>"));
        assert.deepEqual(hitHeadline.data.target.rect, headline.rect);
        assert.equal(hitHeadline.data.textBlock?.pid, "headline");

        // Hit-test target is directly accepted by the comment creation route without adaptation.
        const commentFromHit = await call("owner", `c/${session}/designs/landing/comments`, {
            version: 3,
            text: "Tighten tracking",
            target: hitHeadline.data.target,
        });

        assert.equal(commentFromHit.status, 200);
        assert.equal(commentFromHit.data.comment.target.pid, "headline");

        // Nested element inside card-1 (using flat x/y query params).
        const hitNested = await renderGet(
            "owner",
            hit,
            `id=landing&version=3&width=800&height=600&tweaks=${encodeURIComponent(JSON.stringify({ "--accent": "#ff0000", shout: true }))}&x=${card1Strong.rect.x + card1Strong.rect.width / 2}&y=${card1Strong.rect.y + card1Strong.rect.height / 2}`,
        );

        assert.equal(hitNested.status, 200);
        assert.equal(hitNested.data.target.tag, "strong");
        assert.equal(hitNested.data.target.pid, "card-1");
        assert.deepEqual(hitNested.data.target.rect, card1Strong.rect);

        // Blank area below all content on themed page returns null target.
        const hitBlank = await renderGet("owner", hit, {
            id: "themed",
            viewport: { width: 640, height: 600 },
            point: { x: 600, y: 580 },
        });

        assert.equal(hitBlank.status, 200);
        assert.equal(hitBlank.data.target, null);
        assert.equal(hitBlank.data.textBlock, null);
    },
);

test(
    "snapshot with check: true runs in same render, aligns finding rects with geometry, and honors accepted findings",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const snap = `c/${session}/render/snapshot`;
        const beforeAccept = await renderGet("owner", snap, {
            id: "audit",
            viewport: { width: 800, height: 600 },
            check: true,
        });

        assert.equal(beforeAccept.status, 200);
        const report = beforeAccept.data.check;

        assert.ok(report !== null);
        assert.equal(report.withoutSystem, false);
        assert.ok(report.findings.length > 0, "expected findings on audit page");
        assert.ok(
            !beforeAccept.data.textBlocks.some((block: any) => block.tag === "input"),
            "inputs excluded from textBlocks",
        );

        // Find grouped off-system-color finding and verify both primary rect and elements[].rect align with geometry.
        const offColor = report.findings.find(
            (finding: any) => finding.rule === "off-system-color" && finding.id,
        );

        assert.ok(offColor, "expected off-system-color finding");
        assert.ok(offColor.rect && offColor.rect.width > 0 && offColor.rect.height > 0);
        const geoMatch = beforeAccept.data.geometry.find(
            (item: any) => item.selector === offColor.selector || item.pid === offColor.pid,
        );

        assert.ok(geoMatch, "finding selector/pid matches snapshot geometry");
        assert.ok(Math.abs(offColor.rect.x - geoMatch.rect.x) <= 1);
        assert.ok(Math.abs(offColor.rect.y - geoMatch.rect.y) <= 1);

        if (Array.isArray(offColor.elements)) {
            assert.ok(offColor.elements.every((el: any) => el.rect && el.rect.width > 0));
        }

        // Accept this finding via the steer route, then re-snapshot with check: true.
        const accepted = await call("owner", `c/${session}/designs/audit/accepted`, {
            id: offColor.id,
            rule: offColor.rule,
            message: offColor.message,
        });

        assert.equal(accepted.status, 200);

        const afterAccept = await renderGet("owner", snap, {
            id: "audit",
            viewport: { width: 800, height: 600 },
            check: { enabled: true },
        });

        assert.equal(afterAccept.status, 200);
        assert.ok(
            !afterAccept.data.check.findings.some((finding: any) => finding.id === offColor.id),
            "accepted finding removed from open findings",
        );
        assert.ok(
            afterAccept.data.check.accepted.some((finding: any) => finding.id === offColor.id),
            "accepted finding present in check.accepted",
        );
        assert.equal(afterAccept.data.check.summary.accepted, 1);
        assert.notEqual(afterAccept.data.revision, beforeAccept.data.revision);
        assert.notEqual(afterAccept.data.renderKey, beforeAccept.data.renderKey);
    },
);

test(
    "deck snapshot renders exact slides, returns deck metadata, differs between slide 1 and 4, and rejects out-of-range slides",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const snap = `c/${session}/render/snapshot`;
        const slide1 = await renderGet("owner", snap, {
            id: "pitch",
            viewport: { width: 960, height: 540 },
        });
        const slide4 = await renderGet("owner", snap, {
            id: "pitch",
            viewport: { width: 960, height: 540 },
            slide: 4,
        });

        assert.equal(slide1.status, 200);
        assert.equal(slide4.status, 200);
        assert.equal(slide1.data.artifact.kind, "deck");
        assert.deepEqual(slide1.data.deck, {
            slide: 1,
            count: 4,
            slideSize: { width: 1920, height: 1080 },
        });
        assert.deepEqual(slide4.data.deck, {
            slide: 4,
            count: 4,
            slideSize: { width: 1920, height: 1080 },
        });
        assert.notEqual(slide1.data.renderKey, slide4.data.renderKey);
        assert.notEqual(slide1.data.frame.data, slide4.data.frame.data);
        assert.ok(
            slide1.data.textBlocks.some((block: any) => block.text.includes("Coffee, on time")),
        );
        assert.ok(slide4.data.textBlocks.some((block: any) => block.text.includes("Next")));

        // Out-of-range slide for 4-slide deck and slide on non-deck page reject with 400.
        assert.equal((await renderGet("owner", snap, { id: "pitch", slide: 5 })).status, 400);
        assert.equal((await renderGet("owner", snap, { id: "landing", slide: 1 })).status, 400);
    },
);

test(
    "component-state snapshot & hit-test render all states and single states in light/dark modes for viewers",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const snap = `c/${session}/render/snapshot`;
        const hit = `c/${session}/render/hit-test`;

        const allStates = await renderGet(
            "Vic",
            snap,
            "component=button&viewport=640x300&mode=light",
        );

        assert.equal(allStates.status, 200);
        assert.equal(allStates.data.kind, "component");
        assert.equal(allStates.data.artifact, null);
        assert.equal(allStates.data.mode, "light");
        assert.equal(allStates.data.colorScheme, "light");
        assert.deepEqual(allStates.data.component.states, ["default", "hover", "disabled"]);
        assert.deepEqual(allStates.data.component.renderedStates, ["default", "hover", "disabled"]);
        assert.equal(allStates.data.component.state, null);
        assert.deepEqual(allStates.data.errors, []);
        assert.deepEqual(allStates.data.failedRequests, []);

        const hoverDark = await renderGet("Vic", snap, {
            component: { slug: "button", state: "hover" },
            viewport: { width: 420, height: 240 },
            mode: "dark",
        });

        assert.equal(hoverDark.status, 200);
        assert.equal(hoverDark.data.component.state, "hover");
        assert.deepEqual(hoverDark.data.component.renderedStates, ["hover"]);
        assert.equal(hoverDark.data.mode, "dark");
        assert.equal(hoverDark.data.colorScheme, "dark");
        assert.notEqual(hoverDark.data.renderKey, allStates.data.renderKey);
        assert.notEqual(hoverDark.data.frame.data, allStates.data.frame.data);

        const buttonGeo = hoverDark.data.geometry.find((item: any) => item.pid === "btn-hover");

        assert.ok(buttonGeo, "component button geometry present");

        const hitComp = await renderGet("Vic", hit, {
            component: { slug: "button", state: "hover" },
            viewport: { width: 420, height: 240 },
            mode: "dark",
            point: {
                x: buttonGeo.rect.x + buttonGeo.rect.width / 2,
                y: buttonGeo.rect.y + buttonGeo.rect.height / 2,
            },
        });

        assert.equal(hitComp.status, 200);
        assert.equal(hitComp.data.renderKey, hoverDark.data.renderKey);
        assert.equal(hitComp.data.target.pid, "btn-hover");
        assert.equal(hitComp.data.target.tag, "button");
    },
);

test(
    "viewer snapshot/hit-test perform zero writes to durable docs or session folder, and SSRF guard blocks local HTTP with no cookies",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        let trapHits = 0;
        const trap = createServer((_req, res) => {
            trapHits += 1;
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("secret-local-data");
        });

        await new Promise<void>((resolve) => trap.listen(0, "127.0.0.1", resolve));
        const trapPort = (trap.address() as { port: number }).port;

        try {
            const probeHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SSRF Probe</title></head>
<body>
    <h1 data-pid="cookie-status" id="cookie-status">pending</h1>
    <img src="http://127.0.0.1:${trapPort}/private.png" alt="blocked">
    <iframe src="http://127.0.0.1:${trapPort}/frame"></iframe>
    <script>
        let cookieState = "cookie:empty";
        try {
            cookieState = "cookie:" + (document.cookie || "empty");
        } catch (err) {
            cookieState = "cookie:blocked:" + err.name;
        }
        document.getElementById("cookie-status").textContent = cookieState;
        fetch("http://127.0.0.1:${trapPort}/api/secret").catch(() => {});
    </script>
</body></html>`;

            await publishDesign(app, session, {
                id: "ssrf-probe",
                title: "SSRF Probe",
                content: probeHtml,
            });

            // Capture exact before snapshots of durable docs and session directory.
            const beforeArtifacts = JSON.stringify(
                await app.harness.snapshot(ArtifactsDoc, session, BACKGROUND_CONTEXT),
            );
            const beforeBody = JSON.stringify(
                await app.harness.snapshot(
                    ArtifactBodyDoc,
                    session,
                    "ssrf-probe@1",
                    BACKGROUND_CONTEXT,
                ),
            );
            const beforeComments = JSON.stringify(
                await app.harness.snapshot(DesignCommentsDoc, session, BACKGROUND_CONTEXT),
            );
            const beforeFiles = readdirSync(work, { recursive: true }).sort();

            const snap = await renderGet("Vic", `c/${session}/render/snapshot`, {
                id: "ssrf-probe",
                viewport: { width: 640, height: 360 },
                check: true,
            });

            assert.equal(snap.status, 200);
            assert.equal(trapHits, 0, "private HTTP requests must never reach local server");
            assert.ok(
                snap.data.failedRequests.some((entry: string) =>
                    entry.includes(`127.0.0.1:${trapPort}`),
                ),
                `blocked private request reported in failedRequests: ${JSON.stringify(snap.data.failedRequests)}`,
            );
            assert.ok(
                snap.data.textBlocks.some(
                    (block: any) =>
                        block.text === "cookie:empty" ||
                        block.text === "cookie:blocked:SecurityError",
                ),
                `isolated render context must have no app cookies: ${JSON.stringify(snap.data.textBlocks)}`,
            );

            const hit = await renderGet("Vic", `c/${session}/render/hit-test`, {
                id: "ssrf-probe",
                viewport: { width: 640, height: 360 },
                point: { x: 40, y: 40 },
            });

            assert.equal(hit.status, 200);
            assert.equal(trapHits, 0);

            // Verify zero mutations to durable docs and zero files written to work / exports.
            const afterArtifacts = JSON.stringify(
                await app.harness.snapshot(ArtifactsDoc, session, BACKGROUND_CONTEXT),
            );
            const afterBody = JSON.stringify(
                await app.harness.snapshot(
                    ArtifactBodyDoc,
                    session,
                    "ssrf-probe@1",
                    BACKGROUND_CONTEXT,
                ),
            );
            const afterComments = JSON.stringify(
                await app.harness.snapshot(DesignCommentsDoc, session, BACKGROUND_CONTEXT),
            );
            const afterFiles = readdirSync(work, { recursive: true }).sort();

            assert.equal(afterArtifacts, beforeArtifacts);
            assert.equal(afterBody, beforeBody);
            assert.equal(afterComments, beforeComments);
            assert.deepEqual(afterFiles, beforeFiles);
            assert.equal(existsSync(join(work, "exports")), false);
        } finally {
            trap.closeAllConnections();
            trap.close();
        }
    },
);

test("sanitizeTarget and cleanTarget enforce 4000 UTF-8 byte cap without splitting surrogate pairs", () => {
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };

    // 1000 CJK chars in html + 200 CJK chars in text + styles has UTF-16 length < 4000 but UTF-8 bytes > 4000.
    const cjkHtml = `<div>${"漢".repeat(990)}</div>`;
    const emojiText = "😀".repeat(100);
    const rawOversized = {
        pid: "mb-target",
        selector: '[data-pid="mb-target"]',
        tag: "div",
        text: emojiText,
        html: cjkHtml,
        rect: { x: 10, y: 20, width: 300, height: 100 },
        styles: {
            color: "rgb(17, 17, 17)",
            "font-family": `"${"字".repeat(190)}"`,
            "background-color": "rgb(255, 255, 255)",
        },
    };

    assert.ok(
        JSON.stringify(rawOversized).length < PROBE_LIMITS.targetBytes,
        "precondition: UTF-16 length is below 4000",
    );
    assert.ok(
        Buffer.byteLength(JSON.stringify(rawOversized), "utf8") > PROBE_LIMITS.targetBytes,
        "precondition: UTF-8 byte length exceeds 4000",
    );

    const sanitized = sanitizeTarget(rawOversized);

    assert.ok(sanitized !== null);
    assert.ok(
        Buffer.byteLength(JSON.stringify(sanitized), "utf8") <= PROBE_LIMITS.targetBytes,
        "sanitized target fits within 4000 UTF-8 bytes",
    );
    assert.equal(sanitized.html.isWellFormed(), true, "html has no broken surrogate pairs");
    assert.equal(sanitized.text.isWellFormed(), true, "text has no broken surrogate pairs");

    // Must be directly accepted by cleanTarget without throwing.
    const cleaned = cleanTarget(fakeWeb, sanitized);

    assert.equal(cleaned.selector, sanitized.selector);

    // Raw target exceeding 4000 UTF-8 bytes (even with UTF-16 length < 4000) must be rejected by cleanTarget.
    assert.throws(
        () => cleanTarget(fakeWeb, rawOversized),
        (err: any) => err?.status === 400,
    );

    // Emoji-heavy html right around truncation boundary must never split a surrogate pair.
    const emojiHtml = `<p>${"🚀".repeat(495)}</p>`;
    const sanitizedEmoji = sanitizeTarget({
        selector: "p",
        tag: "p",
        text: "🚀".repeat(100),
        html: emojiHtml,
        rect: { x: 0, y: 0, width: 100, height: 40 },
        styles: { "font-family": `"${"🚀".repeat(95)}"`, color: `"${"漢".repeat(195)}"` },
    });

    assert.ok(sanitizedEmoji !== null);
    assert.ok(
        Buffer.byteLength(JSON.stringify(sanitizedEmoji), "utf8") <= PROBE_LIMITS.targetBytes,
    );
    assert.equal(sanitizedEmoji.html.isWellFormed(), true);
    assert.equal(sanitizedEmoji.text.isWellFormed(), true);
    assert.doesNotThrow(() => cleanTarget(fakeWeb, sanitizedEmoji));

    // Target strictly within <= 4000 UTF-8 bytes is preserved intact.
    const withinCap = {
        selector: "div.ok",
        tag: "div",
        text: "Hello 漢字 😀",
        html: '<div class="ok">Hello 漢字 😀</div>',
        rect: { x: 0, y: 0, width: 100, height: 40 },
        styles: { color: "rgb(0, 0, 0)" },
    };
    const preserved = sanitizeTarget(withinCap);

    assert.ok(preserved !== null);
    assert.equal(preserved.html, withinCap.html);
    assert.equal(preserved.text, withinCap.text);
    assert.doesNotThrow(() => cleanTarget(fakeWeb, preserved));
});

test(
    "snapshot and hit-test enforce 4000 UTF-8 byte target cap on multibyte CJK/emoji DOM elements",
    { skip: findBrowser() === undefined, timeout: 60_000 },
    async () => {
        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };
        const bigCjk = "漢字テスト😀".repeat(220);
        const mbHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
body { margin: 0; padding: 20px; font-family: "${"字".repeat(180)}", sans-serif; }
.mb { width: 320px; height: 120px; padding: 12px; background: #eef2ff; overflow: hidden; }
</style></head><body>
<div class="mb" data-pid="mb-box" data-info="${"漢".repeat(400)}">${bigCjk}</div>
</body></html>`;

        await publishDesign(app, session, {
            id: "multibyte-probe",
            title: "Multibyte Probe",
            content: mbHtml,
        });

        const snap = await renderGet("owner", `c/${session}/render/snapshot`, {
            id: "multibyte-probe",
            viewport: { width: 480, height: 320 },
        });

        assert.equal(snap.status, 200);
        const target = snap.data.geometry.find((g: any) => g.pid === "mb-box");

        assert.ok(target !== undefined, "multibyte target found in geometry");
        assert.ok(
            Buffer.byteLength(JSON.stringify(target), "utf8") <= PROBE_LIMITS.targetBytes,
            "geometry target respects 4000 UTF-8 byte cap",
        );
        assert.equal(target.html.isWellFormed(), true);
        assert.equal(target.text.isWellFormed(), true);
        assert.doesNotThrow(() => cleanTarget(fakeWeb, target));

        const hit = await renderGet("owner", `c/${session}/render/hit-test`, {
            id: "multibyte-probe",
            viewport: { width: 480, height: 320 },
            point: {
                x: Math.round(target.rect.x + target.rect.width / 2),
                y: Math.round(target.rect.y + target.rect.height / 2),
            },
        });

        assert.equal(hit.status, 200);
        assert.ok(hit.data.target !== null);
        assert.ok(
            Buffer.byteLength(JSON.stringify(hit.data.target), "utf8") <= PROBE_LIMITS.targetBytes,
            "hit-test target respects 4000 UTF-8 byte cap",
        );
        assert.equal(hit.data.target.html.isWellFormed(), true);
        assert.equal(hit.data.target.text.isWellFormed(), true);
        assert.doesNotThrow(() => cleanTarget(fakeWeb, hit.data.target));
    },
);
