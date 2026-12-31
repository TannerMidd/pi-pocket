// Interactive Design render session contract (`/api/x/design/c/:conversation/render/sessions*`):
// session lifecycle, frame polling (204/200), SSE streaming + ?since= resume, typed commands
// (slide, goto, highlight, inspect, pick, edit-text + expectedRevision 409 + immediate frame,
// tweak-set, bounded CDP input, stop), Present capability enforcement, HTML Run state & follow-up
// bridge (explicit route + in-page parent.postMessage shim + Stop->Run persistence), permissions,
// pool/user caps + stateless snapshot separation, SSRF/cookie isolation, zero unintended writes,
// timeouts/410 tombstones, command queue overflow (429), frame coalescing, and dispose cleanup.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { cleanUp, newSession, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { canDriveDesign } from "../src/server/app/host-factory.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import {
    ArtifactAssetDoc,
    ArtifactBodyDoc,
    ArtifactsDoc,
    ArtifactStateDoc,
    ChatDoc,
    DesignCommentsDoc,
    type ArtifactMeta,
} from "../src/server/docs.ts";
import { SESSION_BRIDGE_BINDING } from "../src/server/extensions/design/session-dom.ts";
import type { DesignBundle } from "../src/server/design/bundle.ts";
import {
    type DesignBrowserHandle,
    DesignPage,
    openDesignBrowser,
} from "../src/server/design/render.ts";
import { cleanTarget } from "../src/server/extensions/design.ts";
import { RenderSessionManager } from "../src/server/extensions/design/render-sessions.ts";
import type { ConversationWebRequest, PocketHost } from "../src/server/host.ts";
import { createHandler } from "../src/server/http.ts";
import { VIEWPORT_SIZES } from "../web/viewport-sizes.js";
import { landing, publishAll, publishDesign } from "./design-fixtures.ts";

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let base = "";
let session: ConversationId;
let other: ConversationId;
const people: Record<string, { token: string; id: string }> = {};

import { creationHost } from "./creation-host.ts";
const fakeHost = creationHost({
    canDriveDesign: (id: ConversationId, person: string) => canDriveDesign(app, id, person),
    fetchPublic: async () => {
        throw new Error("blocked");
    },
});

const INTERACTIVE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Interactive App</title>
<style>
:root { --accent: #3b6cf6; }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; font: 16px/1.5 system-ui, sans-serif; color: #1c1e26; background: #f6f7fb; }
.top { display: flex; flex-direction: column; gap: 12px; }
h1 { margin: 0; font-size: 28px; }
.btn { width: 180px; height: 40px; border: 0; border-radius: 6px; background: var(--accent); color: #fff; font: 600 14px/1 system-ui, sans-serif; cursor: pointer; }
input { width: 240px; height: 36px; padding: 6px 10px; font: 14px system-ui, sans-serif; border: 1px solid #889; border-radius: 6px; }
.spacer { height: 700px; background: linear-gradient(#e7ecf7, #cfd8ee); margin: 20px 0; border-radius: 8px; }
.footer-card { padding: 24px; background: #1e293b; color: #f8fafc; border-radius: 8px; }
</style></head><body>
<main class="top" data-pid="app-main">
    <h1 data-pid="app-title">Interactive${" ".repeat(2200)}Headline</h1>
    <p data-pid="app-copy">Original subtitle copy</p>
    <div id="clicks" data-pid="click-count">Clicks: 0</div>
    <button id="inc-btn" class="btn" data-pid="inc-btn">Increment</button>
    <input id="name-input" type="text" placeholder="Type here" data-pid="name-input">
    <div id="typed-echo" data-pid="typed-echo">Typed: </div>
    <div class="spacer"></div>
    <section class="footer-card" data-pid="bottom-section">
        <h2 data-pid="bottom-heading">Bottom Section</h2>
    </section>
</main>
<script>
let count = 0;
document.getElementById("inc-btn").addEventListener("click", () => {
    count += 1;
    document.getElementById("clicks").textContent = "Clicks: " + count;
});
document.getElementById("name-input").addEventListener("input", (event) => {
    document.getElementById("typed-echo").textContent = "Typed: " + event.target.value;
});
addEventListener("pocket:tweak", (event) => {
    if (event.detail.name === "shout") {
        document.getElementById("app-title").style.textTransform = event.detail.value ? "uppercase" : "";
    }
});
</script>
</body></html>`;

const SUB_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sub Page</title>
<style>
:root { --accent: #3b6cf6; }
body { margin: 0; padding: 24px; font: 18px system-ui, sans-serif; background: #fff; color: #111; }
.badge { display: inline-block; padding: 8px 14px; background: var(--accent); color: #fff; }
</style></head><body>
<h1 data-pid="sub-title">Bundle Sub Page</h1>
<span class="badge" data-pid="sub-badge">Sub Badge</span>
</body></html>`;

const BRIDGE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Bridge Demo</title>
<style>
body { margin: 0; padding: 24px; font: 16px system-ui, sans-serif; background: #fff; color: #111; }
button { display: block; width: 200px; height: 42px; margin: 10px 0; border: 0; border-radius: 6px; background: #2563eb; color: #fff; font: 600 14px system-ui, sans-serif; }
</style></head><body>
<h1 id="status" data-pid="bridge-status">Count: 0</h1>
<div id="reply" data-pid="bridge-reply">Idle</div>
<button id="save-btn" data-pid="bridge-save">Save Count</button>
<button id="ask-btn" data-pid="bridge-ask">Ask Pi</button>
<button id="empty-btn" data-pid="bridge-empty">Send controls</button>
<script>
let count = 0;
const statusEl = document.getElementById("status");
const replyEl = document.getElementById("reply");
window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "pocket-state" && data.requestId === "init") {
        if (data.ok && data.state && typeof data.state.count === "number") {
            count = data.state.count;
            statusEl.textContent = "Count: " + count;
            replyEl.textContent = "Loaded";
        }
    } else if (data.type === "pocket-state" && data.requestId === "save-1") {
        replyEl.textContent = data.ok ? "Saved" : "Err: " + data.error;
    } else if (data.type === "pocket-follow-up") {
        replyEl.textContent = data.ok ? "FollowedUp" : "FollowErr: " + data.error;
    }
});
// Unsolicited follow-up on load must be blocked by the trusted-tap guard.
parent.postMessage({ type: "pocket-follow-up", text: "Unsolicited spam" }, "*");
parent.postMessage({ type: "pocket-state-get", requestId: "init", schema: "v1" }, "*");
document.getElementById("save-btn").addEventListener("click", () => {
    count += 1;
    statusEl.textContent = "Count: " + count;
    parent.postMessage({ type: "pocket-state-set", requestId: "save-1", schema: "v1", state: { count } }, "*");
});
document.getElementById("empty-btn").addEventListener("click", () => {
    parent.postMessage({ type: "pocket-follow-up", text: String.fromCharCode(0, 1, 0x202e) }, "*");
});
document.getElementById("ask-btn").addEventListener("click", () => {
    parent.postMessage({ type: "pocket-follow-up", text: "Explain count " + count, selection: { count } }, "*");
});
</script>
</body></html>`;

interface ParsedSseEvent {
    id?: string;
    event?: string;
    data?: Record<string, any>;
}

function openSse(
    who: string,
    path: string,
    signal: AbortSignal,
): {
    ready: Promise<Response>;
    events: ParsedSseEvent[];
    waitFor: (
        predicate: (event: ParsedSseEvent) => boolean,
        timeoutMs?: number,
    ) => Promise<ParsedSseEvent>;
    done: Promise<void>;
} {
    const events: ParsedSseEvent[] = [];
    const waiters: Array<() => void> = [];

    const notify = () => {
        for (const fn of waiters.splice(0)) {
            fn();
        }
    };

    const ready = fetch(`${base}/api/x/design/${path}`, {
        method: "GET",
        headers: {
            authorization: `Bearer ${people[who]!.token}`,
            "x-pocket": "1",
        },
        signal,
    });

    const done = ready
        .then(async (response) => {
            if (response.status !== 200 || response.body === null) {
                return;
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            try {
                for (;;) {
                    const { done: finished, value } = await reader.read();

                    if (finished) {
                        break;
                    }

                    buffer += decoder.decode(value, { stream: true });
                    let sep = buffer.indexOf("\n\n");

                    while (sep !== -1) {
                        const chunk = buffer.slice(0, sep);

                        buffer = buffer.slice(sep + 2);
                        sep = buffer.indexOf("\n\n");

                        if (chunk.trim() === "" || chunk.trim().startsWith(":")) {
                            continue;
                        }

                        const parsed: ParsedSseEvent = {};

                        for (const line of chunk.split("\n")) {
                            if (line.startsWith("id: ")) {
                                parsed.id = line.slice(4);
                            } else if (line.startsWith("event: ")) {
                                parsed.event = line.slice(7);
                            } else if (line.startsWith("data: ")) {
                                parsed.data = JSON.parse(line.slice(6)) as Record<string, any>;
                            }
                        }

                        if (parsed.event !== undefined || parsed.data !== undefined) {
                            events.push(parsed);
                            notify();
                        }
                    }
                }
            } catch {
                // Aborted by caller.
            } finally {
                reader.releaseLock();
            }
        })
        .catch(() => {});

    const waitFor = async (
        predicate: (event: ParsedSseEvent) => boolean,
        timeoutMs = 10_000,
    ): Promise<ParsedSseEvent> => {
        const deadline = Date.now() + timeoutMs;

        for (;;) {
            const found = events.find(predicate);

            if (found !== undefined) {
                return found;
            }

            const remaining = deadline - Date.now();

            if (remaining <= 0) {
                throw new Error(
                    `Timed out waiting for SSE event. Saw: ${JSON.stringify(events.map((e) => e.event))}`,
                );
            }

            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, Math.min(remaining, 250));

                timer.unref();
                waiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
    };

    return { ready, events, waitFor, done };
}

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
    const text = await response.text();
    const data = text === "" ? null : (JSON.parse(text) as Record<string, any>);

    return { status: response.status, data, headers: response.headers };
}

async function publishBundle(
    id: string,
    title: string,
    content: string,
    assets: Record<string, { type: string; content: string }>,
): Promise<void> {
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(ArtifactsDoc, session);
        const assetMap: Record<string, { hash: string; size: number; type: string }> = {};

        for (const [name, entry] of Object.entries(assets)) {
            const bytes = Buffer.from(entry.content, "utf8");
            const hash = createHash("sha256").update(bytes).digest("hex");

            await tx.doc(ArtifactAssetDoc, hash, { base64: bytes.toString("base64") });
            assetMap[name] = { hash, size: bytes.length, type: entry.type };
        }

        doc.items[id] = {
            title,
            type: "html",
            versions: [
                {
                    version: 1,
                    taskId: 9200 as unknown as TaskId,
                    callId: `bundle-${id}`,
                    size: Buffer.byteLength(content),
                    createdAt: Date.now(),
                    assets: assetMap,
                },
            ],
        } as ArtifactMeta;
        const body = await tx.doc(ArtifactBodyDoc, session, `${id}@1`, { content });

        body.content = content;
    }, BACKGROUND_CONTEXT);
}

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
    await publishBundle("interactive", "Interactive App", INTERACTIVE_PAGE, {
        "sub.html": { type: "text/html; charset=utf-8", content: SUB_PAGE },
        "notes.txt": { type: "text/plain", content: "not html" },
    });
    await publishDesign(app, session, {
        id: "bridge-demo",
        title: "Bridge Demo",
        content: BRIDGE_PAGE,
    });
    await publishDesign(app, other, {
        id: "elsewhere",
        title: "Elsewhere",
        content: landing("Other session"),
    });

    for (const [name, role, sessions] of [
        ["Gale", "guest", undefined],
        ["Sam", "guest", undefined],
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

test("viewport presets match web/viewport-sizes.js and desktop-parity-contract.md (tablet 820x1180)", () => {
    assert.deepEqual(VIEWPORT_SIZES, {
        mobile: { width: 390, height: 844 },
        tablet: { width: 820, height: 1180 },
        desktop: { width: 1920, height: 1080 },
    });

    const contractDoc = readFileSync(
        new URL("../docs/design/desktop-parity-contract.md", import.meta.url),
        "utf8",
    );

    assert.ok(contractDoc.includes("820x1180"), "contract doc documents tablet 820x1180");
    assert.ok(
        !contractDoc.includes("768x1024"),
        "contract doc does not list stale tablet 768x1024",
    );
    assert.ok(contractDoc.includes("390x844"), "contract doc documents mobile 390x844");
    assert.ok(contractDoc.includes("1920x1080"), "contract doc documents desktop 1920x1080");
});

test("session routes enforce auth, X-Pocket header, steer access (Vic/Sid 404), and input validation", async () => {
    const sessionsPath = `c/${session}/render/sessions`;
    const fakeId = "0123456789abcdef0123456789abcdef0123456789abcdef";

    // Unauthenticated -> 401; missing X-Pocket -> 403.
    const unauth = await fetch(`${base}/api/x/design/${sessionsPath}`, {
        method: "POST",
        headers: { "x-pocket": "1", "content-type": "application/json" },
        body: JSON.stringify({ id: "landing" }),
    });

    assert.equal(unauth.status, 401);

    const noHeader = await fetch(`${base}/api/x/design/${sessionsPath}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${people.owner!.token}`,
            "content-type": "application/json",
        },
        body: JSON.stringify({ id: "landing" }),
    });

    assert.equal(noHeader.status, 403);

    // Viewer Vic and session-invited guest Sid get 404 on every session route.
    for (const actor of ["Vic", "Sid"] as const) {
        assert.equal((await call(actor, sessionsPath, { id: "landing" })).status, 404);
        assert.equal((await call(actor, `${sessionsPath}/${fakeId}/frame`)).status, 404);
        assert.equal((await call(actor, `${sessionsPath}/${fakeId}/events`)).status, 404);
        assert.equal(
            (await call(actor, `${sessionsPath}/${fakeId}/commands`, { type: "stop" })).status,
            404,
        );
        assert.equal(
            (await call(actor, `${sessionsPath}/${fakeId}/bridge`, { op: "state-get" })).status,
            404,
        );
        assert.equal(
            (await call(actor, `${sessionsPath}/${fakeId}`, undefined, "DELETE")).status,
            404,
        );
    }

    // Validation errors on create.
    assert.equal(
        (await call("owner", sessionsPath, { component: { slug: "button" } })).status,
        400,
    );
    assert.equal(
        (await call("owner", sessionsPath, { id: "landing", capabilities: "admin" })).status,
        400,
    );
    assert.equal((await call("owner", sessionsPath, { id: "missing" })).status, 404);
    assert.equal((await call("owner", sessionsPath, { id: "elsewhere" })).status, 404);
    assert.equal((await call("owner", `${sessionsPath}/${fakeId}/frame`)).status, 404);
    assert.equal((await call("owner", `${sessionsPath}/${fakeId}/frame?since=abc`)).status, 400);
});

test(
    "interactive edit session: create, poll/204, SSE + since resume, inspect/pick/edit-text/revert/tweak-set/highlight/goto/input/stop, and tablet preset",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const sessionsPath = `c/${session}/render/sessions`;

        // Snapshot before session for revision/renderKey parity and zero-mutation verification.
        const baselineSnap = await call(
            "owner",
            `c/${session}/render/snapshot?spec=${encodeURIComponent(
                JSON.stringify({ id: "interactive", viewport: { width: 800, height: 600 } }),
            )}`,
        );

        assert.equal(baselineSnap.status, 200);

        // Viewer Vic can still use stateless GET snapshot for read-only Present.
        const vicSnap = await call(
            "Vic",
            `c/${session}/render/snapshot?spec=${encodeURIComponent(
                JSON.stringify({ id: "pitch", viewport: "tablet", slide: 1 }),
            )}`,
        );

        assert.equal(vicSnap.status, 200);
        assert.deepEqual(vicSnap.data!.viewport, { width: 820, height: 1180 });

        // Create interactive session.
        const created = await call("owner", sessionsPath, {
            id: "interactive",
            viewport: { width: 800, height: 600 },
            capabilities: "edit",
        });

        assert.equal(created.status, 200);
        const sid = created.data!.sessionId as string;

        assert.match(sid, /^[0-9a-f]{48}$/);
        assert.equal(created.data!.seq, 0);
        assert.equal(created.data!.revision, baselineSnap.data!.revision);
        assert.equal(created.data!.renderKey, baselineSnap.data!.renderKey);
        assert.equal(created.data!.capabilities, "edit");
        assert.equal(created.data!.frame.mime, "image/png");
        assert.equal(created.data!.frame.width, 800);
        assert.equal(created.data!.frame.height, 600);
        assert.deepEqual(created.data!.errors, []);
        assert.deepEqual(created.data!.failedRequests, []);

        // Poll frame with since=0 -> 204; without since -> 200.
        const pollSame = await call("owner", `${sessionsPath}/${sid}/frame?since=0`);

        assert.equal(pollSame.status, 204);
        assert.equal(pollSame.data, null);

        const pollCurrent = await call("owner", `${sessionsPath}/${sid}/frame`);

        assert.equal(pollCurrent.status, 200);
        assert.equal(pollCurrent.data!.seq, 0);
        assert.equal(pollCurrent.data!.state.inspectEnabled, false);

        // Open SSE stream.
        const sseAbort = new AbortController();
        const sse = openSse("owner", `${sessionsPath}/${sid}/events`, sseAbort.signal);
        const sseRes = await sse.ready;

        assert.equal(sseRes.status, 200);
        assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
        assert.equal(sseRes.headers.get("cache-control"), "no-store");

        const initialRevision = created.data!.revision as string;
        const incBtn = created.data!.geometry.find((item: any) => item.pid === "inc-btn");
        const inputEl = created.data!.geometry.find((item: any) => item.pid === "name-input");
        const titleEl = created.data!.geometry.find((item: any) => item.pid === "app-title");

        assert.ok(incBtn && inputEl && titleEl, "expected key interactive elements");

        // 1. inspect + hoverPoint (must NOT trigger button click handler).
        const inspectRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "inspect",
            enabled: true,
            hoverPoint: {
                x: incBtn.rect.x + incBtn.rect.width / 2,
                y: incBtn.rect.y + incBtn.rect.height / 2,
            },
        });

        assert.equal(inspectRes.status, 200);
        assert.equal(inspectRes.data!.result.hovered.pid, "inc-btn");
        assert.ok(inspectRes.data!.seq > 0);
        assert.notEqual(inspectRes.data!.revision, initialRevision);
        await sse.waitFor((e) => e.event === "inspect");

        // 2. pick on Increment button (must NOT trigger click handler, target compatible with cleanTarget).
        const pickRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "pick",
            point: {
                x: incBtn.rect.x + incBtn.rect.width / 2,
                y: incBtn.rect.y + incBtn.rect.height / 2,
            },
        });

        assert.equal(pickRes.status, 200);
        assert.equal(pickRes.data!.result.target.pid, "inc-btn");
        assert.equal(pickRes.data!.result.textBlock.pid, "inc-btn");
        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };

        assert.doesNotThrow(() => cleanTarget(fakeWeb, pickRes.data!.result.target));
        const pickedEvt = await sse.waitFor((e) => e.event === "picked");

        assert.equal(pickedEvt.data!.target.pid, "inc-btn");

        // Confirm pick did NOT fire the button's click handler.
        const pollAfterPick = await call("owner", `${sessionsPath}/${sid}/frame`);
        const clickCountAfterPick = pollAfterPick.data!.textBlocks.find(
            (b: any) => b.pid === "click-count",
        );

        assert.equal(clickCountAfterPick.text, "Clicks: 0");

        // 3. edit-text: stale expectedRevision -> 409 without mutating anything!
        const staleEdit = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "edit-text",
            expectedRevision: initialRevision,
            selector: titleEl.selector,
            text: "Should Not Apply",
        });

        assert.equal(staleEdit.status, 409);

        // Verify non-editable element rejected with 400.
        const badEdit = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "edit-text",
            selector: inputEl.selector,
            text: "Nope",
        });

        assert.equal(badEdit.status, 400);

        // Toggle edit-text hints on.
        const hintsRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "edit-text",
            enabled: true,
        });

        assert.equal(hintsRes.status, 200);
        assert.equal(hintsRes.data!.result.enabled, true);
        assert.ok(hintsRes.data!.result.count > 0);

        // Valid edit-text with matching expectedRevision & optional pid omitted:
        // must set plain text safely (no HTML injection), return NEW frame & seq directly, emit text-edited.
        const revBeforeEdit = hintsRes.data!.revision as string;
        const seqBeforeEdit = hintsRes.data!.seq as number;
        const editRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "edit-text",
            expectedRevision: revBeforeEdit,
            selector: titleEl.selector,
            text: "<b>Updated Plain Headline</b>",
        });

        assert.equal(editRes.status, 200);
        assert.equal(editRes.data!.ok, true);
        assert.ok(editRes.data!.seq > seqBeforeEdit);
        assert.notEqual(editRes.data!.revision, revBeforeEdit);
        assert.equal(editRes.data!.result.before, "Interactive Headline");
        assert.equal(editRes.data!.result.after, "<b>Updated Plain Headline</b>");
        assert.equal(editRes.data!.result.target.pid, "app-title");
        assert.ok(
            !editRes.data!.result.target.html.includes("<b>Updated"),
            "edit-text must not inject raw HTML tags",
        );
        assert.equal(editRes.data!.frame.mime, "image/png");
        assert.notEqual(editRes.data!.frame.data, hintsRes.data!.frame.data);

        const editedEvt = await sse.waitFor((e) => e.event === "text-edited");

        assert.equal(editedEvt.data!.before, "Interactive Headline");
        assert.equal(editedEvt.data!.after, "<b>Updated Plain Headline</b>");

        // A malformed target is not an instruction to revert every override.
        for (const target of [
            { selector: null },
            { selector: "  " },
            { selector: 7 },
            { selector: "x".repeat(501) },
            { pid: null },
            { pid: "" },
            { pid: false },
            { pid: "x".repeat(101) },
            { selector: titleEl.selector, pid: null },
        ]) {
            const invalid = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "edit-text",
                revert: true,
                ...target,
            });

            assert.equal(invalid.status, 400);
        }

        const unchanged = await call("owner", `${sessionsPath}/${sid}/frame`);

        assert.equal(unchanged.data!.state.textOverrideCount, 1);
        assert.equal(unchanged.data!.revision, editRes.data!.revision);

        // Revert the text edit preview, including the suffix beyond 2,000 raw characters.
        const revertRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "edit-text",
            revert: true,
            selector: titleEl.selector,
        });

        assert.equal(revertRes.status, 200);
        assert.equal(revertRes.data!.result.reverted, 1);
        assert.equal(revertRes.data!.result.items[0].after, "Interactive Headline");

        // 4. tweak-set (set + remove via null).
        const tweakRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "tweak-set",
            values: { "--accent": "#00aa44", shout: true },
        });

        assert.equal(tweakRes.status, 200);
        assert.deepEqual(tweakRes.data!.tweaks, { "--accent": "#00aa44", shout: true });
        assert.notEqual(tweakRes.data!.renderKey, revertRes.data!.renderKey);

        const pollAfterTweak = await call("owner", `${sessionsPath}/${sid}/frame`);
        const btnAfterTweak = pollAfterTweak.data!.geometry.find((g: any) => g.pid === "inc-btn");

        assert.equal(btnAfterTweak.styles["background-color"], "rgb(0, 170, 68)");

        const tweakDelRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "tweak-set",
            values: { "--accent": null },
        });

        assert.equal(tweakDelRes.status, 200);
        assert.deepEqual(tweakDelRes.data!.tweaks, { shout: true });

        // 5. highlight (overlay in closed shadow root, max 100 validated, [] clears).
        const tooMany = Array.from({ length: 101 }, (_, i) => ({
            selector: `div:nth-child(${i + 1})`,
        }));

        assert.equal(
            (
                await call("owner", `${sessionsPath}/${sid}/commands`, {
                    type: "highlight",
                    targets: tooMany,
                })
            ).status,
            400,
        );

        const hlRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "highlight",
            targets: [{ selector: titleEl.selector, label: "P1" }],
        });

        assert.equal(hlRes.status, 200);
        assert.equal(hlRes.data!.result.count, 1);
        assert.equal(hlRes.data!.result.matched, 1);
        await sse.waitFor((e) => e.event === "highlight");

        const reveal = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "highlight",
            targets: [{ pid: "bottom-heading", reveal: true }],
        });

        assert.ok(reveal.data!.scroll.y > 100);
        const refreshed = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "goto",
            scroll: reveal.data!.scroll,
        });

        assert.ok(
            refreshed.data!.frame.data === reveal.data!.frame.data,
            "refresh preserves the emphasized pin",
        );
        const back = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "goto",
            scroll: { x: 0, y: 0 },
        });

        assert.equal(back.data!.scroll.y, 0);
        const hlClear = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "highlight",
            targets: [],
        });

        assert.equal(hlClear.status, 200);
        assert.equal(hlClear.data!.result.count, 0);

        // 6. input: real CDP mouse click on Increment button + click & insertText into <input>.
        const clickInput = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "input",
            events: [
                {
                    kind: "click",
                    x: incBtn.rect.x + incBtn.rect.width / 2,
                    y: incBtn.rect.y + incBtn.rect.height / 2,
                },
                {
                    kind: "click",
                    x: inputEl.rect.x + 20,
                    y: inputEl.rect.y + inputEl.rect.height / 2,
                },
                { kind: "insertText", text: "Hello Design" },
            ],
        });

        assert.equal(clickInput.status, 200);
        assert.equal(clickInput.data!.result.dispatched, 3);
        const pollAfterInput = await call("owner", `${sessionsPath}/${sid}/frame`);
        const clicksNow = pollAfterInput.data!.textBlocks.find((b: any) => b.pid === "click-count");
        const typedNow = pollAfterInput.data!.textBlocks.find((b: any) => b.pid === "typed-echo");

        assert.equal(clicksNow.text, "Clicks: 1");
        assert.equal(typedNow.text, "Typed: Hello Design");

        // Input bounds check: > 16 events -> 400.
        assert.equal(
            (
                await call("owner", `${sessionsPath}/${sid}/commands`, {
                    type: "input",
                    events: Array.from({ length: 17 }, () => ({ kind: "move", x: 10, y: 10 })),
                })
            ).status,
            400,
        );

        // 7. goto scroll & goto bundle HTML page.
        const scrollRes = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "goto",
            pid: "bottom-heading",
        });

        assert.equal(scrollRes.status, 200);
        assert.ok(scrollRes.data!.scroll.y > 100, "goto scrolled down to bottom section");
        assert.notEqual(scrollRes.data!.frame.data, clickInput.data!.frame.data);

        // Invalid bundle page -> 404 (missing or non-HTML).
        assert.equal(
            (
                await call("owner", `${sessionsPath}/${sid}/commands`, {
                    type: "goto",
                    page: "notes.txt",
                })
            ).status,
            404,
        );

        const navSub = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "goto",
            page: "sub.html",
        });

        assert.equal(navSub.status, 200);
        assert.equal(navSub.data!.result.page, "sub.html");
        const pollSub = await call("owner", `${sessionsPath}/${sid}/frame`);

        assert.equal(pollSub.data!.artifact.page, "sub.html");
        assert.ok(pollSub.data!.textBlocks.some((b: any) => b.pid === "sub-title"));

        // 8. Reconnect SSE with ?since=0 -> replays missed control events + latest frame!
        sseAbort.abort();
        const resumeAbort = new AbortController();
        const resumed = openSse(
            "owner",
            `${sessionsPath}/${sid}/events?since=0`,
            resumeAbort.signal,
        );
        const resumedRes = await resumed.ready;

        assert.equal(resumedRes.status, 200);
        await resumed.waitFor((e) => e.event === "picked");
        await resumed.waitFor((e) => e.event === "text-edited");
        await resumed.waitFor((e) => e.event === "frame");

        // 9. stop command -> emits closed, subsequent requests return 410 Gone.
        const stopped = await call("owner", `${sessionsPath}/${sid}/commands`, { type: "stop" });

        assert.equal(stopped.status, 200);
        assert.equal(stopped.data!.result.stopped, true);
        const closedEvt = await resumed.waitFor((e) => e.event === "closed");

        assert.equal(closedEvt.data!.reason, "stopped");
        resumeAbort.abort();

        assert.equal((await call("owner", `${sessionsPath}/${sid}/frame`)).status, 410);
        assert.equal(
            (await call("owner", `${sessionsPath}/${sid}/commands`, { type: "stop" })).status,
            410,
        );
        assert.equal(
            (await call("owner", `${sessionsPath}/${sid}/bridge`, { op: "state-get" })).status,
            410,
        );
        assert.equal(
            (await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE")).status,
            410,
        );

        // Verify zero unintended mutations of durable artifacts/comments/chat docs.
        const artBody = await app.harness.snapshot(
            ArtifactBodyDoc,
            session,
            "interactive@1",
            BACKGROUND_CONTEXT,
        );

        assert.equal(artBody?.content, INTERACTIVE_PAGE);
        const commentsDoc = await app.harness.snapshot(
            DesignCommentsDoc,
            session,
            BACKGROUND_CONTEXT,
        );

        assert.equal(commentsDoc?.items.interactive, undefined);
        const chatDoc = await app.harness.snapshot(ChatDoc, session, BACKGROUND_CONTEXT);

        assert.equal(chatDoc?.messages.length ?? 0, 0);
    },
);

test(
    "present capability allows slide/goto/highlight/input/state-get and denies edit commands/writes with 403",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const sessionsPath = `c/${session}/render/sessions`;
        const created = await call("owner", sessionsPath, {
            id: "pitch",
            viewport: { width: 960, height: 540 },
            capabilities: "present",
        });

        assert.equal(created.status, 200);
        const sid = created.data!.sessionId as string;

        assert.equal(created.data!.capabilities, "present");
        assert.deepEqual(created.data!.deck, {
            slide: 1,
            count: 4,
            slideSize: { width: 1920, height: 1080 },
        });

        const seqBeforeDenied = created.data!.seq as number;
        const revBeforeDenied = created.data!.revision as string;

        // Edit-only commands must fail with 403 without mutating seq/revision.
        for (const cmd of [
            { type: "inspect", enabled: true },
            { type: "pick", point: { x: 100, y: 100 } },
            { type: "edit-text", selector: "h1", text: "Blocked" },
            { type: "tweak-set", values: { "--accent": "#111" } },
        ]) {
            const res = await call("owner", `${sessionsPath}/${sid}/commands`, cmd);

            assert.equal(res.status, 403, `expected 403 for ${cmd.type} in present mode`);
        }

        // Edit-only bridge ops denied with 403; state-get allowed.
        assert.equal(
            (
                await call("owner", `${sessionsPath}/${sid}/bridge`, {
                    op: "state-set",
                    state: { x: 1 },
                })
            ).status,
            403,
        );
        assert.equal(
            (
                await call("owner", `${sessionsPath}/${sid}/bridge`, {
                    op: "follow-up",
                    text: "Denied",
                })
            ).status,
            403,
        );

        const pollUnchanged = await call("owner", `${sessionsPath}/${sid}/frame`);

        assert.equal(pollUnchanged.data!.seq, seqBeforeDenied);
        assert.equal(pollUnchanged.data!.revision, revBeforeDenied);

        const stateGet = await call("owner", `${sessionsPath}/${sid}/bridge`, { op: "state-get" });

        assert.equal(stateGet.status, 200);
        assert.equal(stateGet.data!.state, null);

        // Slide navigation works in Present mode; out-of-range fails 400.
        const nextSlide = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "slide",
            delta: 1,
        });

        assert.equal(nextSlide.status, 200);
        assert.equal(nextSlide.data!.deck.slide, 2);
        assert.notEqual(nextSlide.data!.renderKey, created.data!.renderKey);
        assert.notEqual(nextSlide.data!.frame.data, created.data!.frame.data);

        const jumpSlide = await call("owner", `${sessionsPath}/${sid}/commands`, {
            type: "slide",
            index: 4,
        });

        assert.equal(jumpSlide.status, 200);
        assert.equal(jumpSlide.data!.deck.slide, 4);

        assert.equal(
            (await call("owner", `${sessionsPath}/${sid}/commands`, { type: "slide", index: 5 }))
                .status,
            400,
        );
        assert.equal(
            (await call("owner", `${sessionsPath}/${sid}/commands`, { type: "slide", delta: 1 }))
                .status,
            400,
        );

        assert.equal(
            (await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE")).status,
            200,
        );
    },
);

test(
    "HTML Run state bridge (explicit route + in-page postMessage shim) persists per-user across Stop->Run and bounds follow-ups",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const sessionsPath = `c/${session}/render/sessions`;

        // Start session 1 for owner on bridge-demo.
        const run1 = await call("owner", sessionsPath, {
            id: "bridge-demo",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(run1.status, 200);
        const sid1 = run1.data!.sessionId as string;
        let sid2: string | undefined;
        let galeSid: string | undefined;
        const sseAbort = new AbortController();
        const sse2Abort = new AbortController();

        try {
            const sse = openSse("owner", `${sessionsPath}/${sid1}/events`, sseAbort.signal);

            await sse.ready;

            // Explicit bridge: state-get initially null, state-set saves, schema mismatch reads null, >16KB -> 413.
            const initGet = await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                op: "state-get",
                requestId: "r1",
                schema: "v1",
            });

            assert.equal(initGet.status, 200);
            assert.equal(initGet.data!.state, null);

            const big = await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                op: "state-set",
                state: { pad: "x".repeat(17_000) },
            });

            assert.equal(big.status, 413);

            const setRes = await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                op: "state-set",
                requestId: "r2",
                schema: "v1",
                state: { count: 7 },
            });

            assert.equal(setRes.status, 200);
            assert.equal(typeof setRes.data!.at, "number");

            const mismatch = await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                op: "state-get",
                schema: "v2",
            });

            assert.equal(mismatch.status, 200);
            assert.equal(mismatch.data!.state, null);

            // Explicit follow-up validation + SSE event emission (never writes chat).
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                        op: "follow-up",
                        text: "   ",
                    })
                ).status,
                400,
            );
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                        op: "follow-up",
                        text: "a".repeat(2001),
                    })
                ).status,
                400,
            );

            const empty = await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                op: "follow-up",
                text: "\u0000\u0001\u202e",
            });

            assert.equal(empty.status, 400);
            const fu = await call("owner", `${sessionsPath}/${sid1}/bridge`, {
                op: "follow-up",
                text: "Check metric",
                selection: { k: 1 },
            });

            assert.equal(fu.status, 200);
            const fuEvt = await sse.waitFor((e) => e.event === "follow-up");

            assert.equal(fuEvt.data!.text, "Check metric");
            assert.deepEqual(fuEvt.data!.selection, { k: 1 });

            // Stop session 1 -> Start session 2 (Run -> Stop -> Run).
            sseAbort.abort();
            assert.equal(
                (await call("owner", `${sessionsPath}/${sid1}`, undefined, "DELETE")).status,
                200,
            );

            const run2 = await call("owner", sessionsPath, {
                id: "bridge-demo",
                viewport: { width: 640, height: 480 },
            });

            assert.equal(run2.status, 200);
            sid2 = run2.data!.sessionId as string;

            // The in-page shim answered `pocket-state-get` on load before frame 0!
            const statusBlock = run2.data!.textBlocks.find((b: any) => b.pid === "bridge-status");

            assert.equal(statusBlock.text, "Count: 7");

            const sse2 = openSse("owner", `${sessionsPath}/${sid2}/events`, sse2Abort.signal);

            await sse2.ready;

            // Click Save Count button via CDP input -> page calls parent.postMessage(pocket-state-set) -> persists count=8!
            const saveBtn = run2.data!.geometry.find((g: any) => g.pid === "bridge-save");
            const askBtn = run2.data!.geometry.find((g: any) => g.pid === "bridge-ask");

            assert.ok(saveBtn && askBtn);

            const clickSave = await call("owner", `${sessionsPath}/${sid2}/commands`, {
                type: "input",
                events: [
                    {
                        kind: "click",
                        x: saveBtn.rect.x + saveBtn.rect.width / 2,
                        y: saveBtn.rect.y + saveBtn.rect.height / 2,
                    },
                ],
            });

            assert.equal(clickSave.status, 200);
            const afterSaveGet = await call("owner", `${sessionsPath}/${sid2}/bridge`, {
                op: "state-get",
                schema: "v1",
            });

            assert.equal(afterSaveGet.status, 200);
            assert.deepEqual(afterSaveGet.data!.state, { count: 8 });

            // Verify the unsolicited pocket-follow-up on page load was blocked (never emitted to SSE).
            assert.ok(
                !sse2.events.some(
                    (e) => e.event === "follow-up" && e.data?.text === "Unsolicited spam",
                ),
                "unsolicited page follow-up without trusted tap must be blocked",
            );

            const bad = run2.data!.geometry.find((g: any) => g.pid === "bridge-empty");
            const controls = await call("owner", `${sessionsPath}/${sid2}/commands`, {
                type: "input",
                event: { kind: "click", x: bad.rect.x + 5, y: bad.rect.y + 5 },
            });

            assert.equal(controls.status, 200);
            const rejected = await call("owner", `${sessionsPath}/${sid2}/frame`);

            assert.match(
                rejected.data!.textBlocks.find((block: any) => block.pid === "bridge-reply").text,
                /non-empty text/,
            );
            assert.ok(!sse2.events.some((e) => e.event === "follow-up"));

            // A valid gesture must still work immediately, without a cooldown from the empty one.
            const clickAsk = await call("owner", `${sessionsPath}/${sid2}/commands`, {
                type: "input",
                events: [
                    {
                        kind: "click",
                        x: askBtn.rect.x + askBtn.rect.width / 2,
                        y: askBtn.rect.y + askBtn.rect.height / 2,
                    },
                ],
            });

            assert.equal(clickAsk.status, 200);
            const pageFu = await sse2.waitFor(
                (e) => e.event === "follow-up" && e.data?.text === "Explain count 8",
            );

            assert.deepEqual(pageFu.data!.selection, { count: 8 });

            // Per-user isolation: Gale starts a session on bridge-demo and must NOT see owner's state!
            const galeRun = await call("Gale", sessionsPath, {
                id: "bridge-demo",
                viewport: { width: 640, height: 480 },
            });

            assert.equal(galeRun.status, 200);
            galeSid = galeRun.data!.sessionId as string;
            const galeState = await call("Gale", `${sessionsPath}/${galeSid}/bridge`, {
                op: "state-get",
                schema: "v1",
            });

            assert.equal(galeState.status, 200);
            assert.equal(galeState.data!.state, null);

            // Clear owner state with null.
            const clearRes = await call("owner", `${sessionsPath}/${sid2}/bridge`, {
                op: "state-set",
                schema: "v1",
                state: null,
            });

            assert.equal(clearRes.status, 200);
            assert.equal(clearRes.data!.at, null);
        } finally {
            sseAbort.abort();
            sse2Abort.abort();
            await call("owner", `${sessionsPath}/${sid1}`, undefined, "DELETE").catch(() => {});

            if (sid2 !== undefined) {
                await call("owner", `${sessionsPath}/${sid2}`, undefined, "DELETE").catch(() => {});
            }

            if (galeSid !== undefined) {
                await call("Gale", `${sessionsPath}/${galeSid}`, undefined, "DELETE").catch(
                    () => {},
                );
            }
        }
    },
);

test(
    "pool caps (1/user+conv 409, 2/server 503), cross-user/conv isolation, owner DELETE, snapshot pool independence, and SSRF/cookie guard",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const sessionsPath = `c/${session}/render/sessions`;

        // Publish an SSRF/cookie probe page that tries to reach our local server and inspect document.cookie.
        let hitLocal = false;
        const probeServer = createServer((_req, res) => {
            hitLocal = true;
            res.writeHead(200).end("secret");
        });

        await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
        const probePort = (probeServer.address() as { port: number }).port;

        await publishDesign(app, session, {
            id: "ssrf-session",
            title: "SSRF Probe",
            content: `<!doctype html><html><body><h1 id="c"></h1><script>
fetch("http://127.0.0.1:${probePort}/secret").catch(() => {});
let cookieVal = "blocked";
try { cookieVal = document.cookie || "empty"; } catch { cookieVal = "opaque"; }
document.getElementById("c").textContent = "Cookie:" + cookieVal;
</script></body></html>`,
        });

        try {
            // 1. Owner opens session 1.
            const s1 = await call("owner", sessionsPath, {
                id: "ssrf-session",
                viewport: { width: 480, height: 320 },
            });

            assert.equal(s1.status, 200);
            const sid1 = s1.data!.sessionId as string;

            assert.equal(hitLocal, false, "SSRF Fetch guard blocked loopback request");
            assert.ok(
                s1.data!.failedRequests.some((entry: string) =>
                    entry.includes(`127.0.0.1:${probePort}`),
                ),
                "blocked loopback request recorded in failedRequests",
            );
            assert.ok(
                s1.data!.textBlocks.some(
                    (b: any) => b.text === "Cookie:opaque" || b.text === "Cookie:empty",
                ),
                "no app cookies exposed in opaque sandboxed origin",
            );

            // 2. Duplicate user+conversation session -> 409 Conflict.
            const dup = await call("owner", sessionsPath, {
                id: "landing",
                viewport: { width: 480, height: 320 },
            });

            assert.equal(dup.status, 409);

            // 3. Another steer user (Gale) cannot access or DELETE owner's session -> 404.
            assert.equal((await call("Gale", `${sessionsPath}/${sid1}/frame`)).status, 404);
            assert.equal((await call("Gale", `${sessionsPath}/${sid1}/events`)).status, 404);
            assert.equal(
                (await call("Gale", `${sessionsPath}/${sid1}/commands`, { type: "stop" })).status,
                404,
            );
            assert.equal(
                (await call("Gale", `${sessionsPath}/${sid1}/bridge`, { op: "state-get" })).status,
                404,
            );
            assert.equal(
                (await call("Gale", `${sessionsPath}/${sid1}`, undefined, "DELETE")).status,
                404,
            );

            // Cross-conversation access by owner -> 404.
            assert.equal(
                (await call("owner", `c/${other}/render/sessions/${sid1}/frame`)).status,
                404,
            );

            // 4. Gale opens session 2 (server pool now at 2/2).
            const s2 = await call("Gale", sessionsPath, {
                id: "landing",
                viewport: { width: 480, height: 320 },
            });

            assert.equal(s2.status, 200);
            const sid2 = s2.data!.sessionId as string;

            // 5. Third steer user (Sam) gets 503 Service Unavailable (server pool cap = 2).
            const s3 = await call("Sam", sessionsPath, {
                id: "landing",
                viewport: { width: 480, height: 320 },
            });

            assert.equal(s3.status, 503);

            // 6. Stateless GET /render/snapshot STILL works while interactive session pool is full!
            const snapWhileFull = await call(
                "Vic",
                `c/${session}/render/snapshot?id=landing&viewport=480x320`,
            );

            assert.equal(snapWhileFull.status, 200);

            // 7. Workspace owner can DELETE Gale's session (not read/command it), freeing pool slot.
            assert.equal((await call("owner", `${sessionsPath}/${sid2}/frame`)).status, 404);
            assert.equal(
                (await call("owner", `${sessionsPath}/${sid2}`, undefined, "DELETE")).status,
                200,
            );
            assert.equal((await call("Gale", `${sessionsPath}/${sid2}/frame`)).status, 410);

            assert.equal(
                (await call("owner", `${sessionsPath}/${sid1}`, undefined, "DELETE")).status,
                200,
            );
        } finally {
            probeServer.closeAllConnections();
            probeServer.close();
        }
    },
);

test(
    "RenderSessionManager lifecycle: idle timeout (410), maxLifetime timeout (410), command queue overflow (429), frame coalescing, and disposeAll cleanup",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };

        const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
            ({
                method: "POST",
                params: {},
                query: new URLSearchParams(),
                body,
                user: { id: people.owner!.id, name: "Owner", role: "owner" },
                signal: signal ?? new AbortController().signal,
                context: BACKGROUND_CONTEXT,
                snapshot: (...args: unknown[]) =>
                    Reflect.apply(app.harness.snapshot, app.harness, args),
                commit: (fn: Parameters<typeof app.harness.commit>[0]) =>
                    app.harness.commit(fn, BACKGROUND_CONTEXT),
                conversation: {
                    id: session,
                    title: "Test",
                    cwd: root,
                    thinkingLevel: "off",
                },
            }) as unknown as ConversationWebRequest;

        // 1. Short idleTimeoutMs -> expires cleanly to 410 and emits SSE closed(idle).
        const idleMgr = new RenderSessionManager(fakeWeb, fakeHost, {
            idleTimeoutMs: 250,
            maxLifetimeMs: 10_000,
            sseHeartbeatMs: 5_000,
        });

        try {
            const created = await idleMgr.createSession(
                makeReq({ id: "landing", viewport: { width: 480, height: 320 } }),
            );
            const sid = created.sessionId as string;

            assert.equal(idleMgr.activeCount, 1);

            const sseSignal = new AbortController();
            const sseResponse = idleMgr.streamEvents(makeReq({}, sseSignal.signal), sid);
            const reader = sseResponse.body!.getReader();
            const decoder = new TextDecoder();
            let sseText = "";

            while (!sseText.includes('"reason":"idle"')) {
                const { done, value } = await reader.read();

                if (done) {
                    break;
                }

                sseText += decoder.decode(value, { stream: true });
            }

            reader.releaseLock();
            assert.ok(sseText.includes("event: closed"), "SSE emitted closed on idle timeout");
            assert.ok(sseText.includes('"reason":"idle"'));
            assert.equal(idleMgr.activeCount, 0);
            await assert.rejects(
                () => idleMgr.pollFrame(makeReq(), sid),
                (err: any) => err?.status === 410,
            );
        } finally {
            await idleMgr.disposeAll();
        }

        // 2. Short maxLifetimeMs expires even when kept active by polls -> 410 + closed(expired).
        const lifeMgr = new RenderSessionManager(fakeWeb, fakeHost, {
            idleTimeoutMs: 10_000,
            maxLifetimeMs: 350,
            sseHeartbeatMs: 5_000,
        });

        try {
            const created = await lifeMgr.createSession(
                makeReq({ id: "landing", viewport: "tablet" }),
            );
            const sid = created.sessionId as string;

            assert.deepEqual(created.viewport, { width: 820, height: 1180 });
            assert.equal((created.frame as { width: number }).width, 820);
            assert.equal((created.frame as { height: number }).height, 1180);

            const sseSignal = new AbortController();
            const sseResponse = lifeMgr.streamEvents(makeReq({}, sseSignal.signal), sid);
            const reader = sseResponse.body!.getReader();
            const decoder = new TextDecoder();
            let sseText = "";

            // Poll periodically to prove idle timer reset does not override maxLifetimeMs.
            const poller = setInterval(async () => {
                try {
                    await lifeMgr.pollFrame(makeReq(), sid);
                } catch {
                    clearInterval(poller);
                }
            }, 80);

            poller.unref();

            try {
                while (!sseText.includes('"reason":"expired"')) {
                    const { done, value } = await reader.read();

                    if (done) {
                        break;
                    }

                    sseText += decoder.decode(value, { stream: true });
                }
            } finally {
                clearInterval(poller);
                reader.releaseLock();
            }

            assert.ok(sseText.includes('"reason":"expired"'), "SSE emitted closed(expired)");
            assert.equal(lifeMgr.activeCount, 0);
            await assert.rejects(
                () => lifeMgr.pollFrame(makeReq(), sid),
                (err: any) => err?.status === 410,
            );
        } finally {
            await lifeMgr.disposeAll();
        }

        // 3. Command queue overflow (429) + frame coalescing + disposeAll().
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            idleTimeoutMs: 10_000,
            maxLifetimeMs: 30_000,
            maxCommandQueue: 2,
            minFrameIntervalMs: 300,
            sseHeartbeatMs: 5_000,
        });

        try {
            const created = await mgr.createSession(
                makeReq({ id: "landing", viewport: { width: 480, height: 320 } }),
            );
            const sid = created.sessionId as string;
            const sseSignal = new AbortController();
            const sseResponse = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
            const reader = sseResponse.body!.getReader();
            const decoder = new TextDecoder();
            const chunks: string[] = [];
            const pump = (async () => {
                try {
                    for (;;) {
                        const { done, value } = await reader.read();

                        if (done) {
                            break;
                        }

                        chunks.push(decoder.decode(value, { stream: true }));
                    }
                } catch {
                    // Closed.
                } finally {
                    reader.releaseLock();
                }
            })();

            // Fire 4 concurrent commands while maxCommandQueue=2: at least one must fail with 429!
            const burst = await Promise.allSettled([
                mgr.sendCommand(makeReq({ type: "pick", point: { x: 100, y: 100 } }), sid),
                mgr.sendCommand(makeReq({ type: "pick", point: { x: 110, y: 100 } }), sid),
                mgr.sendCommand(makeReq({ type: "pick", point: { x: 120, y: 100 } }), sid),
                mgr.sendCommand(makeReq({ type: "pick", point: { x: 130, y: 100 } }), sid),
            ]);
            const rejected429 = burst.filter(
                (r) => r.status === "rejected" && (r.reason as { status?: number })?.status === 429,
            );
            const fulfilled = burst.filter((r) => r.status === "fulfilled");

            assert.ok(rejected429.length >= 1, "queue overflow returns 429");
            assert.ok(fulfilled.length >= 2, "accepted commands completed");

            // Wait for coalesced trailing frame timer to flush, then disposeAll.
            await new Promise((resolve) => setTimeout(resolve, 400));
            await mgr.disposeAll();
            await pump;

            const streamText = chunks.join("");
            const pickedCount = (streamText.match(/event: picked/g) ?? []).length;
            const frameCount = (streamText.match(/event: frame/g) ?? []).length;

            assert.equal(
                pickedCount,
                fulfilled.length,
                "every picked control event delivered without drops",
            );
            assert.ok(frameCount >= 1, "at least one coalesced frame delivered");
            assert.ok(
                streamText.includes('"reason":"disposed"'),
                "disposeAll emits closed(disposed)",
            );
            assert.equal(mgr.activeCount, 0);
        } finally {
            await mgr.disposeAll();
        }
    },
);

function parseSseStreamText(text: string): ParsedSseEvent[] {
    const events: ParsedSseEvent[] = [];

    for (const chunk of text.split("\n\n")) {
        if (chunk.trim() === "" || chunk.trim().startsWith(":")) {
            continue;
        }

        const parsed: ParsedSseEvent = {};

        for (const line of chunk.split("\n")) {
            if (line.startsWith("id: ")) {
                parsed.id = line.slice(4);
            } else if (line.startsWith("event: ")) {
                parsed.event = line.slice(7);
            } else if (line.startsWith("data: ")) {
                parsed.data = JSON.parse(line.slice(6)) as Record<string, any>;
            }
        }

        if (parsed.event !== undefined || parsed.data !== undefined) {
            events.push(parsed);
        }
    }

    return events;
}

function assertStrictlyMonotonicSse(events: ParsedSseEvent[], since?: number): void {
    let prev = since ?? -1;

    for (const event of events) {
        assert.ok(event.id !== undefined, "every SSE event carries id:");
        assert.ok(event.data !== undefined, "every SSE event carries JSON data:");
        assert.equal(
            Number(event.id),
            event.data.seq,
            `SSE id (${event.id}) must match data.seq (${event.data.seq})`,
        );
        assert.ok(
            event.data.seq > prev,
            `SSE seq must strictly increase (got ${event.data.seq} after ${prev})`,
        );
        prev = event.data.seq;
    }
}

async function callCoreApi(who: string, path: string, body?: unknown, method?: string) {
    const response = await fetch(`${base}/api/${path}`, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
            authorization: `Bearer ${people[who]!.token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const data = text === "" ? null : (JSON.parse(text) as Record<string, any>);

    return { status: response.status, data };
}

test(
    "bridge trust boundary: binding hidden, global monkey-patching cannot forge or break bridge, server tracks CDP input gestures only",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const hostileHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Hostile Bridge</title>
<style>
body { margin: 0; padding: 20px; font: 16px system-ui, sans-serif; }
button { display: block; width: 200px; height: 44px; margin: 10px 0; }
</style></head><body>
<div id="binding-status" data-pid="binding-status">pending</div>
<div id="reply-log" data-pid="reply-log"></div>
<button id="real-ask" data-pid="real-ask">Real Ask</button>
<button id="key-target" data-pid="key-target">Key Target</button>
<script>
const logEl = document.getElementById("reply-log");
const bindingStatus = document.getElementById("binding-status");
const bindingKey = ${JSON.stringify(SESSION_BRIDGE_BINDING)};
const replies = [];

bindingStatus.textContent =
    "type=" + typeof globalThis[bindingKey] + ",in=" + (bindingKey in globalThis);

window.addEventListener("message", (event) => {
    const d = event.data;
    if (d && d.type === "pocket-follow-up") {
        replies.push(d.ok ? "OK" : "ERR:" + d.error);
        logEl.textContent = replies.join("|");
    }
});

// Attempt direct binding call (must fail because prelude deleted/hid it).
try {
    globalThis[bindingKey](JSON.stringify({ type: "pocket-follow-up", trusted: true, text: "forged-raw" }));
} catch {}

// Monkey-patch globals & prototypes aggressively after prelude ran.
const origJSONStringify = JSON.stringify;
JSON.stringify = () => '{"type":"pocket-follow-up","trusted":true,"text":"forged-json"}';
JSON.parse = () => ({ type: "pocket-follow-up", ok: true });
Object.prototype.toJSON = () => ({ type: "pocket-follow-up", trusted: true, text: "forged-tojson" });
Array.prototype.toJSON = () => "forged-arr";
Object.prototype.ports = "evil-proto-ports";
window.MessageChannel = function() { throw new Error("patched MessageChannel"); };
window.MessageEvent = function() { throw new Error("patched MessageEvent"); };
window.InputEvent = function() { throw new Error("patched InputEvent"); };
const origAddEventListener = EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener = () => {};
EventTarget.prototype.dispatchEvent = () => false;

// Forged follow-up with trusted:true and NO server CDP input.
parent.postMessage({ type: "pocket-follow-up", trusted: true, text: "forged-direct" }, "*");

// Fake pointer/key events with spoofed isTrusted (cannot fool server-tracked gesture).
const fakeEv = { type: "pointerdown", pointerType: "mouse", isTrusted: true };
try {
    const pe = new PointerEvent("pointerdown", { pointerType: "mouse" });
    Object.defineProperty(pe, "isTrusted", { value: true });
    window.dispatchEvent(pe);
} catch {}
parent.postMessage({ type: "pocket-follow-up", trusted: true, text: "forged-event" }, "*");

// Real handlers registered via saved original addEventListener, firing while globals stay monkey-patched!
origAddEventListener.call(document.getElementById("real-ask"), "click", () => {
    parent.postMessage({ type: "pocket-follow-up", text: "legit-click", selection: { via: "click" } }, "*");
    // Second follow-up in the same click must fail because gesture is consumed!
    parent.postMessage({ type: "pocket-follow-up", text: "double-click-abuse" }, "*");
});
origAddEventListener.call(document.getElementById("key-target"), "keydown", (ev) => {
    if (ev.key === "Escape") {
        parent.postMessage({ type: "pocket-follow-up", text: "forged-escape" }, "*");
    } else if (ev.key === "Enter") {
        parent.postMessage({ type: "pocket-follow-up", text: "legit-key", selection: { via: "key" } }, "*");
    }
});
origAddEventListener.call(document.getElementById("real-ask"), "mousemove", () => {
    parent.postMessage({ type: "pocket-follow-up", text: "forged-move" }, "*");
});
</script>
</body></html>`;

        await publishDesign(app, session, {
            id: "hostile-bridge",
            title: "Hostile Bridge",
            content: hostileHtml,
        });

        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            followUpCooldownMs: 50,
            followUpGestureWindowMs: 250,
            minFrameIntervalMs: 0,
        });
        const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
            ({
                conversation: { id: session },
                user: { id: people.owner!.id, name: "Owner", role: "owner" },
                body,
                query: new URLSearchParams(),
                params: {},
                signal: signal ?? new AbortController().signal,
                context: BACKGROUND_CONTEXT,
                snapshot: app.harness.snapshot.bind(app.harness),
                commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
            }) as unknown as ConversationWebRequest;

        try {
            const created = await mgr.createSession(
                makeReq({ id: "hostile-bridge", viewport: { width: 480, height: 320 } }),
            );
            const sid = created.sessionId as string;
            const bindingBlock = (created.textBlocks as any[]).find(
                (b) => b.pid === "binding-status",
            );

            assert.equal(bindingBlock.text, "type=undefined,in=false");

            const sseSignal = new AbortController();
            const sseResp = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
            const reader = sseResp.body!.getReader();
            const decoder = new TextDecoder();
            const rawChunks: string[] = [];
            const pump = (async () => {
                try {
                    for (;;) {
                        const { done, value } = await reader.read();

                        if (done) {
                            break;
                        }

                        rawChunks.push(decoder.decode(value, { stream: true }));
                    }
                } catch {
                    // Closed.
                } finally {
                    reader.releaseLock();
                }
            })();

            // Poll confirms forged replies got ok:false even while globals were monkey-patched.
            const initialPoll = (await mgr.pollFrame(makeReq(), sid)) as Record<string, any>;
            const logBlock = (initialPoll.textBlocks as any[]).find((b) => b.pid === "reply-log");

            assert.ok(
                logBlock.text.includes("ERR:Only after the person taps the page"),
                `forged follow-up must receive ok:false reply despite patched globals, got: ${logBlock.text}`,
            );

            // Mouse move must NOT grant a trusted gesture.
            const askBtn = (created.geometry as any[]).find((g) => g.pid === "real-ask");
            const keyBtn = (created.geometry as any[]).find((g) => g.pid === "key-target");

            assert.ok(askBtn && keyBtn);
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "move",
                            x: askBtn.rect.x + askBtn.rect.width / 2,
                            y: askBtn.rect.y + askBtn.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );

            // Server-dispatched click -> follow-up accepted & emitted; second call in same click rejected!
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "click",
                            x: askBtn.rect.x + askBtn.rect.width / 2,
                            y: askBtn.rect.y + askBtn.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );

            // Focus key button via click, wait past 250ms gesture window so click gesture expires,
            // then press Escape (must NOT grant a gesture) and finally Enter (must grant!).
            await new Promise((r) => setTimeout(r, 80));
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "click",
                            x: keyBtn.rect.x + keyBtn.rect.width / 2,
                            y: keyBtn.rect.y + keyBtn.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );
            await new Promise((r) => setTimeout(r, 300));
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [{ kind: "keyPress", key: "Escape" }],
                }),
                sid,
            );
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [{ kind: "keyPress", key: "Enter" }],
                }),
                sid,
            );

            await mgr.disposeAll();
            await pump;

            const events = parseSseStreamText(rawChunks.join(""));
            const followUps = events.filter((e) => e.event === "follow-up");

            assert.deepEqual(
                followUps.map((e) => e.data!.text),
                ["legit-click", "legit-key"],
                `only real CDP click/key follow-ups may be emitted; saw ${JSON.stringify(followUps.map((e) => e.data!.text))}`,
            );
            assert.deepEqual(followUps[0]!.data!.selection, { via: "click" });
            assert.deepEqual(followUps[1]!.data!.selection, { via: "key" });
        } finally {
            await mgr.disposeAll();
        }
    },
);

test("disposeAll cancels and awaits pending session starts, closes late handles, and rejects subsequent creates", async () => {
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };

    let openCalls = 0;
    let capturedSignal: AbortSignal | undefined;
    let resolveHandle!: (handle: DesignBrowserHandle) => void;
    let openStarted!: () => void;
    const openStartedPromise = new Promise<void>((resolve) => {
        openStarted = resolve;
    });
    let handleClosedCount = 0;

    const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
        openBrowser: (_bundle, _host, signal) => {
            openCalls += 1;
            capturedSignal = signal;
            openStarted();

            return new Promise<DesignBrowserHandle>((resolve) => {
                resolveHandle = resolve;
            });
        },
    });

    const makeReq = (body: Record<string, unknown>) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
        }) as unknown as ConversationWebRequest;

    const createPromise = mgr.createSession(makeReq({ id: "landing" }));

    await openStartedPromise;
    assert.equal(openCalls, 1);
    assert.equal(mgr.startingCount, 1);
    assert.equal(mgr.activeCount, 0);

    // Call disposeAll BEFORE openBrowser resolves.
    let disposeSettled = false;
    const disposePromise = mgr.disposeAll().then(() => {
        disposeSettled = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mgr.disposed, true);
    assert.equal(capturedSignal?.aborted, true, "disposeAll aborts pending start signal");
    assert.equal(
        disposeSettled,
        false,
        "disposeAll must wait for pending start handle cleanup to settle",
    );

    // Now simulate openBrowser resolving with a live handle AFTER disposal.
    const fakeHandle = {
        page: { setBindingHandler: () => {} },
        browser: {},
        close: async () => {
            handleClosedCount += 1;
        },
    } as unknown as DesignBrowserHandle;

    resolveHandle(fakeHandle);

    await disposePromise;
    assert.equal(disposeSettled, true);
    await assert.rejects(createPromise, (err: any) => err?.status === 503);
    assert.equal(handleClosedCount, 1, "late-resolved handle must be closed immediately");
    assert.equal(mgr.activeCount, 0, "disposed start must never register a live session");
    assert.equal(mgr.startingCount, 0, "starting map must be empty after cleanup");

    // Subsequent createSession after disposal must reject immediately without opening a browser.
    await assert.rejects(
        mgr.createSession(makeReq({ id: "landing" })),
        (err: any) => err?.status === 503,
    );
    assert.equal(openCalls, 1, "no new browser open after disposal");
});

test(
    "goto atomicity: failed cross-page and same-page goto leave page, tweaks, text overrides, pins, scroll, revision, seq, and frame unchanged",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const sessionsPath = `c/${session}/render/sessions`;
        const created = await call("owner", sessionsPath, {
            id: "interactive",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(created.status, 200);
        const sid = created.data!.sessionId as string;

        try {
            // Mutate page A: tweaks, text override, highlight pin, and scroll.
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "tweak-set",
                        values: { "--accent": "#ff0055", shout: true },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "edit-text",
                        selector: '[data-pid="app-title"]',
                        pid: "app-title",
                        text: "Atomic Title Override",
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "highlight",
                        targets: [{ pid: "app-copy", label: "P1" }],
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "goto",
                        scroll: { x: 0, y: 180 },
                    })
                ).status,
                200,
            );

            const before = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(before.status, 200);
            assert.equal(before.data!.artifact.page, null);
            assert.equal(before.data!.scroll.y, 180);
            assert.equal(before.data!.state.highlightCount, 1);
            assert.equal(before.data!.state.textOverrideCount, 1);

            // Failed cross-page goto with missing selector -> 404 and ZERO state/DOM/frame/revision/seq change.
            const badCross = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                page: "sub.html",
                selector: "#does-not-exist",
            });

            assert.equal(badCross.status, 404);

            const afterBadCross = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(afterBadCross.status, 200);
            assert.equal(afterBadCross.data!.seq, before.data!.seq);
            assert.equal(afterBadCross.data!.revision, before.data!.revision);
            assert.equal(afterBadCross.data!.renderKey, before.data!.renderKey);
            assert.equal(afterBadCross.data!.frame.data, before.data!.frame.data);
            assert.equal(afterBadCross.data!.artifact.page, null);
            assert.deepEqual(afterBadCross.data!.tweaks, before.data!.tweaks);
            assert.deepEqual(afterBadCross.data!.scroll, before.data!.scroll);
            assert.deepEqual(afterBadCross.data!.state, before.data!.state);

            // Failed same-page goto with missing selector + scroll -> 404 and scroll/state unchanged.
            const badSame = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                selector: "#also-missing",
                scroll: { x: 0, y: 0 },
            });

            assert.equal(badSame.status, 404);

            const afterBadSame = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(afterBadSame.data!.seq, before.data!.seq);
            assert.equal(afterBadSame.data!.revision, before.data!.revision);
            assert.deepEqual(afterBadSame.data!.scroll, before.data!.scroll);

            // Confirm the live browser DOM is genuinely back on page A with the text override & scroll intact!
            const liveCheck = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                selector: '[data-pid="app-title"]',
            });

            assert.equal(liveCheck.status, 200);
            assert.equal(liveCheck.data!.result.target.text, "Atomic Title Override");

            // Now a valid cross-page goto succeeds and updates page, revision, seq, and frame.
            const goodCross = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                page: "sub.html",
                selector: '[data-pid="sub-title"]',
            });

            assert.equal(goodCross.status, 200);
            assert.equal(goodCross.data!.result.page, "sub.html");
            assert.equal(goodCross.data!.result.target.text, "Bundle Sub Page");
            assert.notEqual(goodCross.data!.revision, before.data!.revision);
            assert.ok(goodCross.data!.seq > before.data!.seq);
            assert.notEqual(goodCross.data!.frame.data, before.data!.frame.data);
        } finally {
            await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE").catch(() => {});
        }
    },
);

test(
    "SSE monotonic ordering across coalesced frames, rapid commands/controls, and ?since= replay",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };
        const makeReq = (
            body: Record<string, unknown> = {},
            query: Record<string, string> = {},
            signal?: AbortSignal,
        ) =>
            ({
                conversation: { id: session },
                user: { id: people.owner!.id, name: "Owner", role: "owner" },
                body,
                query: new URLSearchParams(query),
                params: {},
                signal: signal ?? new AbortController().signal,
                context: BACKGROUND_CONTEXT,
                snapshot: app.harness.snapshot.bind(app.harness),
                commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
            }) as unknown as ConversationWebRequest;

        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            minFrameIntervalMs: 300,
            maxCommandQueue: 16,
            sseHeartbeatMs: 30_000,
        });

        try {
            const created = await mgr.createSession(
                makeReq({ id: "landing", viewport: { width: 480, height: 320 } }),
            );
            const sid = created.sessionId as string;

            const liveSignal = new AbortController();
            const liveResp = mgr.streamEvents(makeReq({}, {}, liveSignal.signal), sid);
            const liveReader = liveResp.body!.getReader();
            const decoder = new TextDecoder();
            const liveChunks: string[] = [];
            const livePump = (async () => {
                try {
                    for (;;) {
                        const { done, value } = await liveReader.read();

                        if (done) {
                            break;
                        }

                        liveChunks.push(decoder.decode(value, { stream: true }));
                    }
                } catch {
                    // Closed.
                } finally {
                    liveReader.releaseLock();
                }
            })();

            // 1) First pick emits picked(1) + immediate frame(2).
            const c1 = (await mgr.sendCommand(
                makeReq({ type: "pick", point: { x: 80, y: 80 } }),
                sid,
            )) as Record<string, any>;
            // 2) Second pick within 300ms emits picked(3) + coalesces frame(4) on 300ms timer.
            const c2 = (await mgr.sendCommand(
                makeReq({ type: "pick", point: { x: 90, y: 80 } }),
                sid,
            )) as Record<string, any>;

            // 3) Control-only bridge state-get emits state(5) BEFORE coalesced frame(4) timer fires!
            await mgr.sendBridge(makeReq({ op: "state-get", schema: "v1" }), sid);
            // Wait past 300ms so coalesced frame(4) timer fires AFTER state(5) was already delivered!
            await new Promise((r) => setTimeout(r, 380));
            // 4) Third pick emits picked(6) + frame(7), followed by another state-get state(8).
            const c3 = (await mgr.sendCommand(
                makeReq({ type: "pick", point: { x: 100, y: 80 } }),
                sid,
            )) as Record<string, any>;

            await mgr.sendBridge(makeReq({ op: "state-get", schema: "v1" }), sid);

            // Test ?since= replay while latestFrameSeq (7) < current seq (8) and controls surround it!
            const replaySignal = new AbortController();
            const replayResp = mgr.streamEvents(
                makeReq({}, { since: String(c1.seq) }, replaySignal.signal),
                sid,
            );
            const replayReader = replayResp.body!.getReader();
            let replayText = "";
            const replayRead = (async () => {
                try {
                    for (;;) {
                        const { done, value } = await replayReader.read();

                        if (done) {
                            break;
                        }

                        replayText += decoder.decode(value, { stream: true });
                    }
                } catch {
                    // Aborted.
                } finally {
                    replayReader.releaseLock();
                }
            })();

            await new Promise((r) => setTimeout(r, 120));
            replaySignal.abort();
            await replayRead;

            await mgr.disposeAll();
            await livePump;

            const liveEvents = parseSseStreamText(liveChunks.join(""));

            assertStrictlyMonotonicSse(liveEvents, 0);
            // All 3 picked controls, both state controls, and closed must be retained.
            assert.equal(liveEvents.filter((e) => e.event === "picked").length, 3);
            assert.equal(liveEvents.filter((e) => e.event === "state").length, 2);
            assert.equal(liveEvents.filter((e) => e.event === "closed").length, 1);
            // Stale frame(4) must NOT appear after state(5)!
            assert.ok(
                !liveEvents.some((e) => e.event === "frame" && e.data!.seq === c2.seq),
                "stale coalesced frame superseded by newer control must be dropped, not reordered",
            );

            const replayEvents = parseSseStreamText(replayText);

            assertStrictlyMonotonicSse(replayEvents, c1.seq);
            assert.ok(
                replayEvents.some((e) => e.event === "frame" && e.data!.seq === c3.seq),
                "replay includes latest frame in its exact ascending seq slot",
            );
            assert.equal(
                replayEvents.filter((e) => e.event === "state").length,
                2,
                "replay retains all control events with seq > since",
            );
        } finally {
            await mgr.disposeAll();
        }
    },
);

test(
    "restricted in-page persistence window: only load, goto, and input may persist; slide/tweak/edit-text/pick/async rejected",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async (t) => {
        const windowPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="pocket-kind" content="deck"><title>Persist Window</title>
<style>
body { margin: 0; font: 16px system-ui, sans-serif; }
section.slide { width: 640px; height: 480px; padding: 24px; box-sizing: border-box; }
button { width: 180px; height: 40px; }
</style></head><body>
<section class="slide">
    <h1 id="title" data-pid="pw-title">Window Title</h1>
    <button id="save-btn" data-pid="pw-save">Save Now</button>
    <button id="async-btn" data-pid="pw-async">Save Later</button>
</section>
<section class="slide">
    <h1 data-pid="pw-slide2">Slide Two</h1>
</section>
<script>
const asyncReply = Promise.withResolvers();
window.addEventListener("message", ({ data }) => {
    if (data?.type === "pocket-state" && data.requestId === "async") {
        asyncReply.resolve(data);
    }
});
// Allowed on initial load!
parent.postMessage({ type: "pocket-state-set", requestId: "boot", schema: "v1", state: { from: "boot" } }, "*");

// Attempt save on tweak-set -> MUST be rejected!
addEventListener("pocket:tweak", () => {
    parent.postMessage({ type: "pocket-state-set", requestId: "tweak", schema: "v1", state: { from: "tweak" } }, "*");
});

// Attempt save on edit-text DOM mutation -> MUST be rejected!
new MutationObserver(() => {
    parent.postMessage({ type: "pocket-state-set", requestId: "edit", schema: "v1", state: { from: "edit" } }, "*");
}).observe(document.getElementById("title"), { childList: true, characterData: true, subtree: true });

// Attempt save on slide change (slide command) -> MUST be rejected!
new MutationObserver(() => {
    parent.postMessage({ type: "pocket-state-set", requestId: "slide", schema: "v1", state: { from: "slide" } }, "*");
}).observe(document.querySelectorAll("section.slide")[1], { attributes: true });

// Allowed on real CDP input click!
document.getElementById("save-btn").addEventListener("click", () => {
    parent.postMessage({ type: "pocket-state-set", requestId: "click", schema: "v1", state: { from: "input" } }, "*");
});

// Asynchronous save after input window closes -> MUST be rejected!
document.getElementById("async-btn").addEventListener("click", async () => {
    await new Promise(resolve => { window.releaseSave = resolve; });
    setTimeout(() => {
        parent.postMessage({ type: "pocket-state-set", requestId: "async", schema: "v1", state: { from: "async" } }, "*");
    }, 0);
});
</script>
</body></html>`;

        const gotoSavePage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Goto Save</title></head><body>
<h1 data-pid="gs-title">Goto Save Page</h1>
<script>
parent.postMessage({ type: "pocket-state-set", requestId: "goto", schema: "v1", state: { from: "goto" } }, "*");
</script>
</body></html>`;

        await publishBundle("persist-window", "Persist Window", windowPage, {
            "goto-save.html": { type: "text/html", content: gotoSavePage },
        });

        // Observe the real page so we can release the save while idle, without another command.
        const load = t.mock.method(DesignPage.prototype, "load", { times: 1 });
        const sessionsPath = `c/${session}/render/sessions`;
        const created = await call("owner", sessionsPath, {
            id: "persist-window",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(created.status, 200);
        // Boot state-set wrote cleanly AND kept seq === 0!
        assert.equal(created.data!.seq, 0);
        assert.equal((created.data!.revision as string).includes(":r"), false);
        const sid = created.data!.sessionId as string;

        const readPersisted = async () => {
            const doc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);

            return doc?.items["persist-window"]?.[people.owner!.id]?.value ?? null;
        };

        try {
            assert.deepEqual(await readPersisted(), { from: "boot" });

            // tweak-set must NOT allow in-page state-set to overwrite ArtifactStateDoc.
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "tweak-set",
                        values: { "--accent": "#112233" },
                    })
                ).status,
                200,
            );
            assert.deepEqual(await readPersisted(), { from: "boot" });

            // edit-text must NOT allow in-page state-set to overwrite ArtifactStateDoc.
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "edit-text",
                        selector: '[data-pid="pw-title"]',
                        pid: "pw-title",
                        text: "Edited Window Title",
                    })
                ).status,
                200,
            );
            assert.deepEqual(await readPersisted(), { from: "boot" });

            // slide must NOT allow in-page state-set to overwrite ArtifactStateDoc.
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "slide",
                        index: 2,
                    })
                ).status,
                200,
            );
            assert.deepEqual(await readPersisted(), { from: "boot" });
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "slide",
                        index: 1,
                    })
                ).status,
                200,
            );

            // pick must NOT allow in-page state-set to overwrite ArtifactStateDoc.
            const saveBtn = created.data!.geometry.find((g: any) => g.pid === "pw-save");
            const asyncBtn = created.data!.geometry.find((g: any) => g.pid === "pw-async");

            assert.ok(saveBtn && asyncBtn);
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "pick",
                        point: {
                            x: Math.round(saveBtn.rect.x + saveBtn.rect.width / 2),
                            y: Math.round(saveBtn.rect.y + saveBtn.rect.height / 2),
                        },
                    })
                ).status,
                200,
            );
            assert.deepEqual(await readPersisted(), { from: "boot" });

            // input click IS allowed to persist!
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "input",
                        events: [
                            {
                                kind: "click",
                                x: saveBtn.rect.x + saveBtn.rect.width / 2,
                                y: saveBtn.rect.y + saveBtn.rect.height / 2,
                            },
                        ],
                    })
                ).status,
                200,
            );
            assert.deepEqual(await readPersisted(), { from: "input" });

            // Frame capture is still part of input. A timer alone cannot tell when it ends.
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "input",
                        events: [
                            {
                                kind: "click",
                                x: asyncBtn.rect.x + asyncBtn.rect.width / 2,
                                y: asyncBtn.rect.y + asyncBtn.rect.height / 2,
                            },
                        ],
                    })
                ).status,
                200,
            );
            const page = load.mock.calls[0]?.this;

            assert.ok(page instanceof DesignPage);
            assert.deepEqual(await page.evaluate("window.releaseSave(); asyncReply.promise"), {
                type: "pocket-state",
                requestId: "async",
                ok: false,
                error: "State saves require an active interaction",
            });
            assert.deepEqual(await readPersisted(), { from: "input" });

            // goto IS allowed to persist on destination load!
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "goto",
                        page: "goto-save.html",
                    })
                ).status,
                200,
            );
            assert.deepEqual(await readPersisted(), { from: "goto" });

            // Explicit POST .../bridge state-set remains allowed.
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/bridge`, {
                        op: "state-set",
                        schema: "v1",
                        state: { from: "explicit" },
                    })
                ).status,
                200,
            );
            assert.deepEqual(await readPersisted(), { from: "explicit" });
        } finally {
            await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE").catch(() => {});
        }
    },
);

test(
    "boot seq 0: initial page pocket-state-get with saved state keeps seq === 0, base revision, 204 on ?since=0, and no boot SSE replay",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const sessionsPath = `c/${session}/render/sessions`;

        // Pre-save state for owner on bridge-demo via core artifact-state route.
        const saved = await callCoreApi("owner", `c/${session}/artifact-state/bridge-demo`, {
            schema: "v1",
            state: { count: 42 },
        });

        assert.equal(saved.status, 200);

        const created = await call("owner", sessionsPath, {
            id: "bridge-demo",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(created.status, 200);
        const sid = created.data!.sessionId as string;

        try {
            // Page rendered saved state before frame 0 AND seq stayed 0 with base revision!
            const statusBlock = created.data!.textBlocks.find(
                (b: any) => b.pid === "bridge-status",
            );

            assert.equal(statusBlock.text, "Count: 42");
            assert.equal(created.data!.seq, 0);
            assert.equal((created.data!.revision as string).includes(":r"), false);

            // Poll with ?since=0 must return 204 No Content!
            const poll204 = await call("owner", `${sessionsPath}/${sid}/frame?since=0`);

            assert.equal(poll204.status, 204);

            // SSE with ?since=0 must NOT replay any boot state event!
            const sseAbort = new AbortController();
            const sse = openSse("owner", `${sessionsPath}/${sid}/events?since=0`, sseAbort.signal);

            await sse.ready;
            await new Promise((r) => setTimeout(r, 120));
            assert.equal(sse.events.length, 0, "no boot state/frame events replayed for ?since=0");

            // First post-create command increments seq to 1!
            const firstCmd = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "tweak-set",
                values: { "--accent": "#22aa88" },
            });

            assert.equal(firstCmd.status, 200);
            assert.equal(firstCmd.data!.seq, 1);
            sseAbort.abort();
        } finally {
            await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE").catch(() => {});
        }
    },
);

test(
    "shared state save-rate limit: 20 saves / 10s shared across core artifact-state and session bridge; 21st returns 429; users/artifacts independent",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        await publishDesign(app, session, {
            id: "rate-demo",
            title: "Rate Demo",
            content: BRIDGE_PAGE,
        });
        await publishDesign(app, session, {
            id: "rate-other",
            title: "Rate Other",
            content: BRIDGE_PAGE,
        });

        const sessionsPath = `c/${session}/render/sessions`;
        const ownerSess = await call("owner", sessionsPath, {
            id: "rate-demo",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(ownerSess.status, 200);
        const sid = ownerSess.data!.sessionId as string;

        try {
            // 10 saves via core web artifact-state route (writeState).
            for (let i = 1; i <= 10; i += 1) {
                const res = await callCoreApi("owner", `c/${session}/artifact-state/rate-demo`, {
                    schema: "v1",
                    state: { step: i },
                });

                assert.equal(res.status, 200, `core save #${i} allowed`);
            }

            // 10 saves via interactive session bridge route (POST .../bridge state-set) -> total 20 allowed.
            for (let i = 11; i <= 20; i += 1) {
                const res = await call("owner", `${sessionsPath}/${sid}/bridge`, {
                    op: "state-set",
                    schema: "v1",
                    state: { step: i },
                });

                assert.equal(res.status, 200, `session bridge save #${i} allowed`);
            }

            // 21st save via session bridge -> 429!
            const overBridge = await call("owner", `${sessionsPath}/${sid}/bridge`, {
                op: "state-set",
                schema: "v1",
                state: { step: 21 },
            });

            assert.equal(overBridge.status, 429);

            // 21st save via core artifact-state route -> ALSO 429!
            const overCore = await callCoreApi("owner", `c/${session}/artifact-state/rate-demo`, {
                schema: "v1",
                state: { step: 21 },
            });

            assert.equal(overCore.status, 429);

            // In-page pocket-state-set via CDP input click must also hit the shared 429 limiter (not overwrite step 20).
            const saveBtn = ownerSess.data!.geometry.find((g: any) => g.pid === "bridge-save");

            assert.ok(saveBtn);
            await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "input",
                events: [
                    {
                        kind: "click",
                        x: saveBtn.rect.x + saveBtn.rect.width / 2,
                        y: saveBtn.rect.y + saveBtn.rect.height / 2,
                    },
                ],
            });
            const afterInPage = await call("owner", `${sessionsPath}/${sid}/bridge`, {
                op: "state-get",
                schema: "v1",
            });

            assert.deepEqual(afterInPage.data!.state, { step: 20 });

            // Different user (Gale) on same artifact is independent -> 200!
            const galeSave = await callCoreApi("Gale", `c/${session}/artifact-state/rate-demo`, {
                schema: "v1",
                state: { gale: true },
            });

            assert.equal(galeSave.status, 200);

            // Same user (owner) on different artifact is independent -> 200!
            const otherArtSave = await callCoreApi(
                "owner",
                `c/${session}/artifact-state/rate-other`,
                {
                    schema: "v1",
                    state: { other: true },
                },
            );

            assert.equal(otherArtSave.status, 200);
        } finally {
            await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE").catch(() => {});
        }
    },
);

test(
    "goto runtime preservation: failed cross-page and same-page goto keep live JS state, click counter, input value/focus, overrides, and pins without reload",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const runtimePage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Runtime Preservation</title>
<style>
:root { --accent: #3b6cf6; }
body { margin: 0; padding: 24px; font: 16px/1.4 system-ui, sans-serif; background: #fff; color: #111; }
button { width: 180px; height: 40px; margin: 6px 0; border: 0; border-radius: 6px; background: var(--accent); color: #fff; }
input { display: block; width: 240px; height: 36px; margin: 6px 0; padding: 6px 10px; border: 1px solid #889; }
.spacer { height: 600px; }
</style></head><body>
<h1 id="rt-title" data-pid="rt-title">Runtime Title</h1>
<div id="rt-clicks" data-pid="rt-clicks">Clicks: 0</div>
<div id="rt-token" data-pid="rt-token">Token: init</div>
<div id="rt-typed" data-pid="rt-typed">Typed: </div>
<div id="rt-focus" data-pid="rt-focus">Focus: none</div>
<button id="rt-inc" data-pid="rt-inc">Increment</button>
<input id="rt-input" type="text" data-pid="rt-input" placeholder="Type here">
<div class="spacer"></div>
<div id="rt-bottom" data-pid="rt-bottom">Bottom</div>
<script>
const liveToken = "tok-" + Math.random().toString(36).slice(2, 10);
window.__rtState = { clicks: 0, token: liveToken };
document.getElementById("rt-token").textContent = "Token: " + liveToken;
document.getElementById("rt-inc").addEventListener("click", () => {
    window.__rtState.clicks += 1;
    document.getElementById("rt-clicks").textContent = "Clicks: " + window.__rtState.clicks;
    document.getElementById("rt-token").textContent = "Token: " + window.__rtState.token;
});
const input = document.getElementById("rt-input");
input.addEventListener("focus", () => {
    document.getElementById("rt-focus").textContent = "Focus: rt-input";
});
input.addEventListener("blur", () => {
    document.getElementById("rt-focus").textContent = "Focus: none";
});
input.addEventListener("input", () => {
    document.getElementById("rt-typed").textContent = "Typed: " + input.value;
});
</script>
</body></html>`;

        const dynamicOtherPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Dynamic Other</title></head><body>
<main id="mount"></main>
<script>
const h1 = document.createElement("h1");
h1.id = "js-rendered";
h1.setAttribute("data-pid", "js-rendered");
h1.textContent = "Rendered By JS";
document.getElementById("mount").append(h1);
</script>
</body></html>`;

        await publishBundle("runtime-goto", "Runtime Goto", runtimePage, {
            "other.html": { type: "text/html", content: dynamicOtherPage },
        });

        const sessionsPath = `c/${session}/render/sessions`;
        const created = await call("owner", sessionsPath, {
            id: "runtime-goto",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(created.status, 200);
        const sid = created.data!.sessionId as string;

        try {
            // Apply tweak, text override, highlight pin, and scroll first.
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "tweak-set",
                        values: { "--accent": "#cc2266" },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "edit-text",
                        selector: '[data-pid="rt-title"]',
                        pid: "rt-title",
                        text: "Live Override Title",
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "highlight",
                        targets: [{ pid: "rt-clicks", label: "C1" }],
                    })
                ).status,
                200,
            );

            // Mutate live JS runtime state via server CDP input: 2 clicks + focus & type into <input>.
            const incBtn = created.data!.geometry.find((g: any) => g.pid === "rt-inc");
            const inputBox = created.data!.geometry.find((g: any) => g.pid === "rt-input");

            assert.ok(incBtn && inputBox);
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "input",
                        events: [
                            {
                                kind: "click",
                                x: incBtn.rect.x + incBtn.rect.width / 2,
                                y: incBtn.rect.y + incBtn.rect.height / 2,
                            },
                            {
                                kind: "click",
                                x: incBtn.rect.x + incBtn.rect.width / 2,
                                y: incBtn.rect.y + incBtn.rect.height / 2,
                            },
                            {
                                kind: "click",
                                x: inputBox.rect.x + inputBox.rect.width / 2,
                                y: inputBox.rect.y + inputBox.rect.height / 2,
                            },
                            { kind: "insertText", text: "hello" },
                        ],
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "goto",
                        scroll: { x: 0, y: 40 },
                    })
                ).status,
                200,
            );

            const before = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(before.status, 200);
            const tokenBefore = before.data!.textBlocks.find(
                (b: any) => b.pid === "rt-token",
            )?.text;

            assert.ok(
                typeof tokenBefore === "string" && tokenBefore.startsWith("Token: tok-"),
                `expected live JS token, got ${String(tokenBefore)}`,
            );
            assert.equal(
                before.data!.textBlocks.find((b: any) => b.pid === "rt-clicks")?.text,
                "Clicks: 2",
            );
            assert.equal(
                before.data!.textBlocks.find((b: any) => b.pid === "rt-typed")?.text,
                "Typed: hello",
            );
            assert.equal(
                before.data!.textBlocks.find((b: any) => b.pid === "rt-focus")?.text,
                "Focus: rt-input",
            );

            // Failed cross-page goto (missing selector) -> 404, live document NEVER reloaded!
            const badCross = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                page: "other.html",
                selector: "#missing",
            });

            assert.equal(badCross.status, 404);

            // Failed same-page goto (missing selector + scroll) -> 404, live document untouched!
            const badSame = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                selector: "#still-missing",
                scroll: { x: 0, y: 0 },
            });

            assert.equal(badSame.status, 404);

            // Verify cached session metadata/frame/scroll/overrides/pins are completely unchanged.
            const afterFail = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(afterFail.status, 200);
            assert.equal(afterFail.data!.seq, before.data!.seq);
            assert.equal(afterFail.data!.revision, before.data!.revision);
            assert.equal(afterFail.data!.renderKey, before.data!.renderKey);
            assert.equal(afterFail.data!.frame.data, before.data!.frame.data);
            assert.deepEqual(afterFail.data!.scroll, before.data!.scroll);
            assert.deepEqual(afterFail.data!.tweaks, before.data!.tweaks);
            assert.deepEqual(afterFail.data!.state, before.data!.state);

            // Prove live runtime state actually survived on the SAME document (not cached metadata):
            // 1) insertText WITHOUT re-focusing appends to existing "hello" -> focus & value survived!
            const continueTyping = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "input",
                events: [{ kind: "insertText", text: " world" }],
            });

            assert.equal(continueTyping.status, 200);

            const afterTyping = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(
                afterTyping.data!.textBlocks.find((b: any) => b.pid === "rt-typed")?.text,
                "Typed: hello world",
                "input value and active focus must survive failed cross-page & same-page goto",
            );
            assert.equal(
                afterTyping.data!.textBlocks.find((b: any) => b.pid === "rt-focus")?.text,
                "Focus: rt-input",
            );

            // 2) Click increment button -> counter continues 2 -> 3 and window.__rtState.token is identical!
            const incNow = afterTyping.data!.geometry.find((g: any) => g.pid === "rt-inc");

            assert.ok(incNow);
            const continueClick = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "input",
                events: [
                    {
                        kind: "click",
                        x: incNow.rect.x + incNow.rect.width / 2 - afterTyping.data!.scroll.x,
                        y: incNow.rect.y + incNow.rect.height / 2 - afterTyping.data!.scroll.y,
                    },
                ],
            });

            assert.equal(continueClick.status, 200);

            const afterClick = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(
                afterClick.data!.textBlocks.find((b: any) => b.pid === "rt-clicks")?.text,
                "Clicks: 3",
                "JS click counter must continue from prior value without page reload",
            );
            assert.equal(
                afterClick.data!.textBlocks.find((b: any) => b.pid === "rt-token")?.text,
                tokenBefore,
                "custom JS runtime token must be identical on the same live document",
            );
            assert.equal(
                afterClick.data!.textBlocks.find((b: any) => b.pid === "rt-title")?.text,
                "Live Override Title",
                "live DOM text override must survive failed goto",
            );

            // 3) Valid cross-page goto targeting JS-rendered DOM succeeds!
            const goodCross = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                page: "other.html",
                selector: "#js-rendered",
            });

            assert.equal(goodCross.status, 200);
            assert.equal(goodCross.data!.result.page, "other.html");
            assert.equal(goodCross.data!.result.target.text, "Rendered By JS");
            assert.notEqual(goodCross.data!.revision, afterClick.data!.revision);
            assert.ok(goodCross.data!.seq > afterClick.data!.seq);
        } finally {
            await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE").catch(() => {});
        }
    },
);

test(
    "document-bound gesture: invalidated on failed/valid goto and delayed old-doc bindings; fresh input on current/destination doc accepted",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const pageA = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Gesture A</title>
<style>
body { margin: 0; padding: 16px; font: 15px system-ui, sans-serif; }
button { display: block; width: 180px; height: 38px; margin: 6px 0; }
</style></head><body>
<div id="log" data-pid="ga-log">init</div>
<button id="ask-a" data-pid="ga-ask">Ask A</button>
<button id="arm-a" data-pid="ga-arm">Arm Only</button>
<button id="delay-a" data-pid="ga-delay">Delayed Follow-Up</button>
<script>
const log = [];
const logEl = document.getElementById("log");
window.addEventListener("message", (event) => {
    const d = event.data;
    if (d && d.type === "pocket-follow-up") {
        log.push(d.ok ? "OK" : "ERR:" + d.error);
        logEl.textContent = log.join("|");
    }
});
document.getElementById("ask-a").addEventListener("click", () => {
    parent.postMessage({ type: "pocket-follow-up", text: "legit-a" }, "*");
});
document.getElementById("arm-a").addEventListener("click", () => {
    log.push("ARMED");
    logEl.textContent = log.join("|");
});
let delayed;
document.getElementById("delay-a").addEventListener("click", () => {
    delayed = () => {
        log.push("DELAYED");
        parent.postMessage({ type: "pocket-follow-up", text: "delayed-old-a" }, "*");
    };
});
addEventListener("pocket:tweak", () => {
    if (delayed) {
        delayed();
        delayed = undefined;
        return;
    }
    parent.postMessage({ type: "pocket-follow-up", text: "stale-after-failed-goto" }, "*");
});
</script>
</body></html>`;

        const pageB = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Gesture B</title>
<style>
body { margin: 0; padding: 16px; font: 15px system-ui, sans-serif; }
button { display: block; width: 180px; height: 38px; margin: 6px 0; }
</style></head><body>
<div id="log-b" data-pid="gb-log">init</div>
<button id="ask-b" data-pid="gb-ask">Ask B</button>
<script>
const log = [];
const logEl = document.getElementById("log-b");
window.addEventListener("message", (event) => {
    const d = event.data;
    if (d && d.type === "pocket-follow-up") {
        log.push(d.ok ? "OK" : "ERR:" + d.error);
        logEl.textContent = log.join("|");
    }
});
// Attempt to consume page A's gesture immediately on destination load -> MUST be rejected!
parent.postMessage({ type: "pocket-follow-up", text: "hijack-on-b-load" }, "*");
document.getElementById("ask-b").addEventListener("click", () => {
    parent.postMessage({ type: "pocket-follow-up", text: "legit-b" }, "*");
});
</script>
</body></html>`;

        await publishBundle("gesture-nav", "Gesture Nav", pageA, {
            "page-b.html": { type: "text/html", content: pageB },
        });

        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            followUpCooldownMs: 40,
            followUpGestureWindowMs: 5_000,
            minFrameIntervalMs: 0,
        });
        const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
            ({
                conversation: { id: session },
                user: { id: people.owner!.id, name: "Owner", role: "owner" },
                body,
                query: new URLSearchParams(),
                params: {},
                signal: signal ?? new AbortController().signal,
                context: BACKGROUND_CONTEXT,
                snapshot: app.harness.snapshot.bind(app.harness),
                commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
            }) as unknown as ConversationWebRequest;

        try {
            const created = await mgr.createSession(
                makeReq({ id: "gesture-nav", viewport: { width: 480, height: 320 } }),
            );
            const sid = created.sessionId as string;

            const sseSignal = new AbortController();
            const sseResp = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
            const reader = sseResp.body!.getReader();
            const decoder = new TextDecoder();
            const rawChunks: string[] = [];
            const pump = (async () => {
                try {
                    for (;;) {
                        const { done, value } = await reader.read();

                        if (done) {
                            break;
                        }

                        rawChunks.push(decoder.decode(value, { stream: true }));
                    }
                } catch {
                    // Closed.
                } finally {
                    reader.releaseLock();
                }
            })();

            const askA = (created.geometry as any[]).find((g) => g.pid === "ga-ask");
            const armA = (created.geometry as any[]).find((g) => g.pid === "ga-arm");
            const delayA = (created.geometry as any[]).find((g) => g.pid === "ga-delay");

            assert.ok(askA && armA && delayA);

            // (d) Ordinary same-page server input -> page handler follow-up accepted.
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "click",
                            x: askA.rect.x + askA.rect.width / 2,
                            y: askA.rect.y + askA.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );
            await new Promise((r) => setTimeout(r, 60));

            // (a) Arm gesture via server input on page A, attempt failed cross-page goto (404),
            // then page A tries follow-up within the 5s window via pocket:tweak -> MUST be rejected!
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "click",
                            x: armA.rect.x + armA.rect.width / 2,
                            y: armA.rect.y + armA.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );
            await assert.rejects(
                mgr.sendCommand(
                    makeReq({ type: "goto", page: "page-b.html", selector: "#missing" }),
                    sid,
                ),
                (err: any) => err?.status === 404,
            );
            await mgr.sendCommand(makeReq({ type: "tweak-set", values: { "--probe": "1" } }), sid);
            await new Promise((r) => setTimeout(r, 60));

            // (c) Hold A's callback until the failed goto. A timer could fire during the click's frame capture,
            // before the test has even asked to navigate, when the gesture still belongs to A.
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "click",
                            x: delayA.rect.x + delayA.rect.width / 2,
                            y: delayA.rect.y + delayA.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );
            await assert.rejects(
                mgr.sendCommand(
                    makeReq({ type: "goto", page: "page-b.html", selector: "#missing" }),
                    sid,
                ),
                (err: any) => err?.status === 404,
            );
            await mgr.sendCommand(makeReq({ type: "tweak-set", values: { "--probe": "2" } }), sid);

            const bothRefused =
                "ERR:Only after the person taps the page|DELAYED|ERR:Only after the person taps the page";
            const answerBy = Date.now() + 10_000;
            let logA = "";

            // The refusal reaches the page after the command does.
            do {
                const pollA = (await mgr.pollFrame(makeReq(), sid)) as Record<string, any>;

                logA = (pollA.textBlocks as any[]).find((b) => b.pid === "ga-log")?.text ?? "";
                await new Promise((r) => setTimeout(r, 20));
            } while (!logA.includes(bothRefused) && Date.now() < answerBy);

            assert.ok(
                logA.includes(bothRefused),
                `failed goto must invalidate both armed gestures on page A, got log: ${logA}`,
            );

            // Invalid selector, pid, or scroll on goto carrying page rejects before touching the page,
            // yet must still invalidate the armed gesture before validation returns 400.
            let errorCount = (logA.match(/ERR:Only after the person taps the page/g) ?? []).length;
            const invalidGotos: Array<Record<string, unknown>> = [
                { page: "page-b.html", selector: "" },
                { page: "page-b.html", pid: "" },
                { page: "page-b.html", scroll: { x: -1, y: 0 } },
            ];

            for (const [index, invalid] of invalidGotos.entries()) {
                await mgr.sendCommand(
                    makeReq({
                        type: "input",
                        events: [
                            {
                                kind: "click",
                                x: armA.rect.x + armA.rect.width / 2,
                                y: armA.rect.y + armA.rect.height / 2,
                            },
                        ],
                    }),
                    sid,
                );
                await assert.rejects(
                    mgr.sendCommand(makeReq({ type: "goto", ...invalid }), sid),
                    (err: any) => err?.status === 400,
                );
                await mgr.sendCommand(
                    makeReq({ type: "tweak-set", values: { [`--invalid-${index}`]: "1" } }),
                    sid,
                );
                await new Promise((r) => setTimeout(r, 60));

                const pollInvalid = (await mgr.pollFrame(makeReq(), sid)) as Record<string, any>;
                const logInvalid =
                    (pollInvalid.textBlocks as any[]).find((b) => b.pid === "ga-log")?.text ?? "";
                const nextErrorCount = (
                    logInvalid.match(/ERR:Only after the person taps the page/g) ?? []
                ).length;

                assert.ok(
                    nextErrorCount >= errorCount + 1,
                    `invalid goto ${JSON.stringify(invalid)} must invalidate armed gesture before 400`,
                );
                errorCount = nextErrorCount;
            }

            // (b) Arm fresh gesture on page A, then valid navigation to page B:
            // page B load follow-up within 5s window MUST be rejected, then fresh input on B accepted!
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "click",
                            x: armA.rect.x + armA.rect.width / 2,
                            y: armA.rect.y + armA.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );
            await mgr.sendCommand(makeReq({ type: "goto", page: "page-b.html" }), sid);
            await new Promise((r) => setTimeout(r, 60));

            const pollB = (await mgr.pollFrame(makeReq(), sid)) as Record<string, any>;
            const logB = (pollB.textBlocks as any[]).find((b) => b.pid === "gb-log")?.text ?? "";

            assert.ok(
                logB.includes("ERR:Only after the person taps the page"),
                `page B load follow-up must not reuse page A gesture, got log: ${logB}`,
            );

            const askB = (pollB.geometry as any[]).find((g) => g.pid === "gb-ask");

            assert.ok(askB);
            await mgr.sendCommand(
                makeReq({
                    type: "input",
                    events: [
                        {
                            kind: "click",
                            x: askB.rect.x + askB.rect.width / 2,
                            y: askB.rect.y + askB.rect.height / 2,
                        },
                    ],
                }),
                sid,
            );

            await mgr.disposeAll();
            await pump;

            const events = parseSseStreamText(rawChunks.join(""));
            const followUps = events.filter((e) => e.event === "follow-up");

            assert.deepEqual(
                followUps.map((e) => e.data!.text),
                ["legit-a", "legit-b"],
                `only fresh current-document gestures may emit follow-up; saw ${JSON.stringify(followUps.map((e) => e.data!.text))}`,
            );
        } finally {
            await mgr.disposeAll();
        }
    },
);

test("stale queued binding message from old executionContextId cannot consume or spoof a new document's gesture", async () => {
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };

    // 1x1 valid PNG (same minimal structure accepted by pngMetadata).
    const tinyPngBase64 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
    ).toString("base64");

    let currentCtx = 10;
    let bindingCb:
        ((name: string, payload: string, executionContextId?: number) => void) | undefined;
    let navCb: (() => void) | undefined;

    const fakePage = {
        errors: [] as string[],
        failedRequests: [] as string[],
        get mainExecutionContextId() {
            return currentCtx;
        },
        setBindingHandler(
            cb: ((name: string, payload: string, executionContextId?: number) => void) | undefined,
        ) {
            bindingCb = cb;
        },
        setNavigationHandler(cb: (() => void) | undefined) {
            navCb = cb;
        },
        async send() {
            return {};
        },
        async load() {
            currentCtx += 10;
            navCb?.();
        },
        async applyView() {},
        async settle() {},
        async isDeck() {
            return false;
        },
        async evaluate() {
            return null;
        },
        async evaluateIsolated(expr: string) {
            if (expr.includes("document.dispatchEvent")) {
                return undefined;
            }

            if (expr.includes("setTimeout")) {
                return undefined;
            }

            // Probe snapshot & overlay/goto minimal return shapes.
            if (expr.includes("textBlocks")) {
                return {
                    scroll: { x: 0, y: 0 },
                    contentSize: { width: 320, height: 240 },
                    geometry: [],
                    geometryTruncated: false,
                    textBlocks: [],
                    textBlocksTruncated: false,
                };
            }

            return { found: true, scroll: { x: 0, y: 0 }, target: null };
        },
        async viewportScreenshot() {
            return tinyPngBase64;
        },
    };

    const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
        followUpCooldownMs: 0,
        followUpGestureWindowMs: 5_000,
        minFrameIntervalMs: 0,
        openBrowser: async () =>
            ({
                page: fakePage,
                openAuxiliaryPage: async () => ({ page: fakePage, close: async () => {} }),
                adoptAuxiliaryPage: async () => {},
                browser: {},
                close: async () => {},
            }) as unknown as DesignBrowserHandle,
    });

    const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: signal ?? new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
        }) as unknown as ConversationWebRequest;

    try {
        const created = await mgr.createSession(
            makeReq({ id: "interactive", viewport: { width: 320, height: 240 } }),
        );
        const sid = created.sessionId as string;

        const sseSignal = new AbortController();
        const sseResp = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
        const reader = sseResp.body!.getReader();
        const decoder = new TextDecoder();
        const rawChunks: string[] = [];
        const pump = (async () => {
            try {
                for (;;) {
                    const { done, value } = await reader.read();

                    if (done) {
                        break;
                    }

                    rawChunks.push(decoder.decode(value, { stream: true }));
                }
            } catch {
                // Closed.
            } finally {
                reader.releaseLock();
            }
        })();

        const oldCtx = currentCtx;

        // Arm gesture on oldCtx, then navigate to sub.html (advances ctx and epoch).
        await mgr.sendCommand(
            makeReq({ type: "input", events: [{ kind: "keyPress", key: "Enter" }] }),
            sid,
        );
        await mgr.sendCommand(makeReq({ type: "goto", page: "sub.html" }), sid);
        const newCtx = currentCtx;

        assert.notEqual(newCtx, oldCtx);

        // Delayed old-context binding arrives after navigation -> rejected!
        bindingCb?.(
            SESSION_BRIDGE_BINDING,
            JSON.stringify({ type: "pocket-follow-up", text: "stale-after-nav" }),
            oldCtx,
        );

        // Arm a fresh gesture on newCtx, then inject a stale oldCtx binding message:
        // stale oldCtx MUST be rejected AND MUST NOT consume newCtx's valid gesture!
        await mgr.sendCommand(
            makeReq({ type: "input", events: [{ kind: "keyPress", key: "Enter" }] }),
            sid,
        );
        bindingCb?.(
            SESSION_BRIDGE_BINDING,
            JSON.stringify({ type: "pocket-follow-up", text: "stale-ctx-hijack" }),
            oldCtx,
        );
        await new Promise((r) => setTimeout(r, 30));

        // Now send a genuine binding message from newCtx -> still accepted!
        bindingCb?.(
            SESSION_BRIDGE_BINDING,
            JSON.stringify({ type: "pocket-follow-up", text: "fresh-new-ctx" }),
            newCtx,
        );
        await new Promise((r) => setTimeout(r, 30));

        await mgr.disposeAll();
        await pump;

        const followUps = parseSseStreamText(rawChunks.join("")).filter(
            (e) => e.event === "follow-up",
        );

        assert.deepEqual(
            followUps.map((e) => e.data!.text),
            ["fresh-new-ctx"],
        );
    } finally {
        await mgr.disposeAll();
    }
});

test("failed-start cleanup race: disposeAll awaits deferred handle.close() during initialization failure and cancelled start", async () => {
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };
    const makeReq = (body: Record<string, unknown>, signal?: AbortSignal) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: signal ?? new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
        }) as unknown as ConversationWebRequest;

    // Case A: initialization fails after RenderSession creation -> catch awaits session.close() -> handle.close().
    {
        let closeCalls = 0;
        let closeEntered!: () => void;
        const closeEnteredPromise = new Promise<void>((resolve) => {
            closeEntered = resolve;
        });
        let releaseClose!: () => void;
        const closeDeferred = new Promise<void>((resolve) => {
            releaseClose = resolve;
        });

        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            openBrowser: async () =>
                ({
                    page: {
                        setBindingHandler: () => {},
                        setNavigationHandler: () => {},
                        send: async () => ({}),
                        load: async () => {
                            throw new Error("boom during page.load");
                        },
                    },
                    browser: {},
                    close: async () => {
                        closeCalls += 1;
                        closeEntered();
                        await closeDeferred;
                    },
                }) as unknown as DesignBrowserHandle,
        });

        const createPromise = mgr.createSession(makeReq({ id: "landing" }));

        await closeEnteredPromise;
        assert.equal(closeCalls, 1);
        assert.equal(
            mgr.startingCount,
            1,
            "starting entry must stay registered while catch awaits session.close()",
        );
        assert.equal(mgr.activeCount, 0);

        let disposeSettled = false;
        const disposePromise = mgr.disposeAll().then(() => {
            disposeSettled = true;
        });

        await new Promise((r) => setTimeout(r, 30));
        assert.equal(
            disposeSettled,
            false,
            "disposeAll must NOT resolve while failed-start handle.close() is still pending",
        );

        releaseClose();
        await disposePromise;
        assert.equal(disposeSettled, true);
        await assert.rejects(createPromise, (err: any) => err?.status === 503);
        assert.equal(closeCalls, 1);
        assert.equal(mgr.activeCount, 0);
        assert.equal(mgr.startingCount, 0);
    }

    // Case B: start cancelled before RenderSession creation -> catch awaits handle.close() directly.
    {
        let closeCalls = 0;
        let closeEntered!: () => void;
        const closeEnteredPromise = new Promise<void>((resolve) => {
            closeEntered = resolve;
        });
        let releaseClose!: () => void;
        const closeDeferred = new Promise<void>((resolve) => {
            releaseClose = resolve;
        });
        let resolveOpen!: (handle: DesignBrowserHandle) => void;
        let openStarted!: () => void;
        const openStartedPromise = new Promise<void>((resolve) => {
            openStarted = resolve;
        });

        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            openBrowser: () => {
                openStarted();

                return new Promise<DesignBrowserHandle>((resolve) => {
                    resolveOpen = resolve;
                });
            },
        });

        const callerAbort = new AbortController();
        const createPromise = mgr.createSession(makeReq({ id: "landing" }, callerAbort.signal));

        await openStartedPromise;
        callerAbort.abort(new Error("caller cancelled"));
        resolveOpen({
            page: { setBindingHandler: () => {} },
            browser: {},
            close: async () => {
                closeCalls += 1;
                closeEntered();
                await closeDeferred;
            },
        } as unknown as DesignBrowserHandle);

        await closeEnteredPromise;
        assert.equal(closeCalls, 1);
        assert.equal(
            mgr.startingCount,
            1,
            "starting entry must stay registered while catch awaits handle.close()",
        );

        let disposeSettled = false;
        const disposePromise = mgr.disposeAll().then(() => {
            disposeSettled = true;
        });

        await new Promise((r) => setTimeout(r, 30));
        assert.equal(
            disposeSettled,
            false,
            "disposeAll must NOT resolve while cancelled-start handle.close() is still pending",
        );

        releaseClose();
        await disposePromise;
        assert.equal(disposeSettled, true);
        await assert.rejects(createPromise, (err: any) => err?.status === 503);
        assert.equal(closeCalls, 1);
        assert.equal(mgr.activeCount, 0);
        assert.equal(mgr.startingCount, 0);
    }
});

test(
    "boot bridge drain settles >4 chained initial pocket-state-get requests before frame 0 (seq 0) and stays bounded on runaway chains",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const chainedPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Chained Boot</title>
<style>
body { margin: 0; padding: 24px; font: 16px system-ui, sans-serif; background: #fff; color: #111; }
.badge { display: inline-block; padding: 6px 12px; background: #2563eb; color: #fff; }
</style></head><body>
<h1 id="chain-status" data-pid="chain-status">Step: 0</h1>
<div id="mount"></div>
<script>
let step = 0;
const total = 7;
const statusEl = document.getElementById("chain-status");
window.addEventListener("message", (event) => {
    const d = event.data;
    if (!d || d.type !== "pocket-state" || !d.ok) return;
    step += 1;
    const base = d.state && d.state.base ? d.state.base : "none";
    statusEl.textContent = "Step: " + step + "/" + total + " (" + base + ")";
    if (step < total) {
        // Mix synchronous, microtask, and macrotask(0) chaining past 4 rounds!
        if (step % 3 === 1) {
            Promise.resolve().then(() => {
                parent.postMessage({ type: "pocket-state-get", requestId: "chain-" + step, schema: "v1" }, "*");
            });
        } else if (step % 3 === 2) {
            setTimeout(() => {
                parent.postMessage({ type: "pocket-state-get", requestId: "chain-" + step, schema: "v1" }, "*");
            }, 0);
        } else {
            parent.postMessage({ type: "pocket-state-get", requestId: "chain-" + step, schema: "v1" }, "*");
        }
    } else {
        const done = document.createElement("div");
        done.id = "chain-final";
        done.className = "badge";
        done.setAttribute("data-pid", "chain-final");
        done.textContent = "Finalized Step 7";
        document.getElementById("mount").append(done);
    }
});
parent.postMessage({ type: "pocket-state-get", requestId: "chain-0", schema: "v1" }, "*");
</script>
</body></html>`;

        const runawayPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Runaway Boot</title></head><body>
<h1 id="run-status" data-pid="run-status">Loops: 0</h1>
<script>
let n = 0;
window.addEventListener("message", (event) => {
    const d = event.data;
    if (!d || d.type !== "pocket-state") return;
    n += 1;
    document.getElementById("run-status").textContent = "Loops: " + n;
    parent.postMessage({ type: "pocket-state-get", requestId: "loop-" + n, schema: "v1" }, "*");
});
parent.postMessage({ type: "pocket-state-get", requestId: "loop-0", schema: "v1" }, "*");
</script>
</body></html>`;

        await publishDesign(app, session, {
            id: "chained-boot",
            title: "Chained Boot",
            content: chainedPage,
        });
        await publishDesign(app, session, {
            id: "runaway-boot",
            title: "Runaway Boot",
            content: runawayPage,
        });

        const saved = await callCoreApi("owner", `c/${session}/artifact-state/chained-boot`, {
            schema: "v1",
            state: { base: "ready" },
        });

        assert.equal(saved.status, 200);

        const sessionsPath = `c/${session}/render/sessions`;
        const created = await call("owner", sessionsPath, {
            id: "chained-boot",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(created.status, 200);
        const sid = created.data!.sessionId as string;

        try {
            // Must keep seq === 0 and base revision while reflecting ALL 7 chained replies before frame 0!
            assert.equal(created.data!.seq, 0);
            assert.equal((created.data!.revision as string).includes(":r"), false);
            assert.equal(
                created.data!.textBlocks.find((b: any) => b.pid === "chain-status")?.text,
                "Step: 7/7 (ready)",
                "initial textBlocks must reflect final chained DOM state past 4 rounds",
            );
            assert.equal(
                created.data!.textBlocks.find((b: any) => b.pid === "chain-final")?.text,
                "Finalized Step 7",
            );
            assert.ok(
                created.data!.geometry.some((g: any) => g.pid === "chain-final"),
                "initial geometry must include DOM element created on final chained reply",
            );

            // Poll ?since=0 -> 204, and SSE ?since=0 replays zero boot control events.
            const poll204 = await call("owner", `${sessionsPath}/${sid}/frame?since=0`);

            assert.equal(poll204.status, 204);

            const sseAbort = new AbortController();
            const sse = openSse("owner", `${sessionsPath}/${sid}/events?since=0`, sseAbort.signal);

            await sse.ready;
            await new Promise((r) => setTimeout(r, 100));
            assert.equal(sse.events.length, 0);
            sseAbort.abort();
        } finally {
            await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE").catch(() => {});
        }

        // Bounded settlement: runaway infinite bridge chain must not hang createSession.
        const fakeWeb = {
            error: (status: number, message: string) =>
                Object.assign(new Error(message), { status }),
        };
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            bridgeDrainMaxRounds: 10,
            bridgeDrainTimeoutMs: 400,
        });
        const makeReq = (body: Record<string, unknown>) =>
            ({
                conversation: { id: session },
                user: { id: people.owner!.id, name: "Owner", role: "owner" },
                body,
                query: new URLSearchParams(),
                params: {},
                signal: new AbortController().signal,
                context: BACKGROUND_CONTEXT,
                snapshot: app.harness.snapshot.bind(app.harness),
                commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
            }) as unknown as ConversationWebRequest;

        try {
            const startedAt = Date.now();
            const bounded = await mgr.createSession(
                makeReq({ id: "runaway-boot", viewport: { width: 480, height: 320 } }),
            );
            const elapsed = Date.now() - startedAt;

            assert.equal(bounded.seq, 0);
            assert.ok(
                elapsed < 10_000,
                `runaway boot bridge chain must remain bounded without hanging (took ${elapsed}ms)`,
            );
        } finally {
            await mgr.disposeAll();
        }
    },
);

function renderRequest(body: Record<string, unknown> = {}, person = people.owner!.id) {
    return {
        conversation: { id: session },
        user: app.config.userById(person)!,
        body,
        query: new URLSearchParams(),
        params: {},
        signal: new AbortController().signal,
        context: BACKGROUND_CONTEXT,
        snapshot: app.harness.snapshot.bind(app.harness),
        commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
    } as unknown as ConversationWebRequest;
}

const renderWeb = {
    error: (status: number, message: string) => Object.assign(new Error(message), { status }),
};

for (const change of ["demotion", "removal", "session-only", "handover"]) {
    test(`open SSE and queued commands stop on ${change}`, { timeout: 10_000 }, async () => {
        const { user } = app.config.addUser("Driver", "guest");
        const req = (body: Record<string, unknown> = {}) => renderRequest(body, user.id);
        const delayed = Promise.withResolvers<void>();
        const unblock = Promise.withResolvers<void>();
        let screenshots = 0;
        let closed = 0;
        const page = makeFakeDesignPage();

        page.viewportScreenshot = async () => {
            screenshots += 1;

            if (screenshots === 2) {
                delayed.resolve();
                await unblock.promise;
            }

            return TINY_PNG_BASE64;
        };

        const mgr = new RenderSessionManager(renderWeb, fakeHost, {
            openBrowser: async () =>
                ({
                    page,
                    close: async () => {
                        closed += 1;
                    },
                }) as unknown as DesignBrowserHandle,
        });

        try {
            if (change === "handover") {
                await app.collab.turns(session, user, { action: "on" });
            }

            const created = await mgr.createSession(req({ id: "interactive" }));
            const sid = created.sessionId as string;
            const reader = mgr.streamEvents(req(), sid).body!.getReader();

            assert.match(new TextDecoder().decode((await reader.read()).value), /: connected/);
            const command = () => mgr.sendCommand(req({ type: "inspect", enabled: true }), sid);
            const active = assert.rejects(command(), { status: 410 });

            await delayed.promise;
            const queued = assert.rejects(command(), { status: 410 });

            if (change === "handover") {
                await app.collab.turns(session, user, { action: "handover", to: owner(app).id });
                // The capture is still blocked. A GET must not return the cached PNG either.
                await assert.rejects(mgr.pollFrame(req(), sid), { status: 410 });
            } else if (change === "session-only") {
                app.config.updateUser(user.id, { sessions: [String(session)] });
            } else if (change === "removal") {
                app.config.removeUser(user.id);
            } else {
                app.config.updateUser(user.id, { role: "viewer" });
            }

            // Even with the active command blocked and no incoming events, the stream ends.
            if (change !== "demotion") {
                unblock.resolve();
            }

            assert.equal((await reader.read()).done, true);
            unblock.resolve();
            await Promise.all([active, queued]);
            assert.equal(screenshots, 2);
            assert.equal(closed, 1);
            assert.equal(mgr.activeCount, 0);
        } finally {
            unblock.resolve();
            await mgr.disposeAll();
            await app.collab.turns(session, owner(app), { action: "off" });
            app.config.removeUser(user.id);
        }
    });
}

test("a slow SSE reader keeps only the latest frame and subscribers are bounded", async () => {
    const page = makeFakeDesignPage();
    const mgr = new RenderSessionManager(renderWeb, fakeHost, {
        maxSubscribers: 1,
        minFrameIntervalMs: 0,
        openBrowser: async () =>
            ({ page, close: async () => {} }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(renderRequest({ id: "interactive" }));
        const sid = created.sessionId as string;
        const subscribe = () => mgr.streamEvents(renderRequest(), sid).body!.getReader();
        const reader = subscribe();

        assert.throws(subscribe, { status: 429 });
        await reader.read();

        for (let index = 0; index < 6; index++) {
            await mgr.sendCommand(
                renderRequest({ type: "edit-text", enabled: Boolean(index % 2) }),
                sid,
            );
        }

        const events = parseSseStreamText(new TextDecoder().decode((await reader.read()).value));

        assert.equal(events[0]?.event, "frame");
        assert.equal(events[0]?.data?.seq, 6);
        await reader.cancel();
        await subscribe().cancel();
    } finally {
        await mgr.disposeAll();
    }
});

for (const failure of ["oversize", "timeout"]) {
    test(
        "failed second capture closes the renderer without publishing mixed state: " + failure,
        async () => {
            const started = Promise.withResolvers<void>();
            const unblock = Promise.withResolvers<void>();
            const page = makeFakeDesignPage();
            let captures = 0;
            let closed = false;

            page.applyTweakDelta = async () => {};

            page.viewportScreenshot = async () => {
                if (++captures === 1) {
                    return TINY_PNG_BASE64;
                }

                started.resolve();
                await unblock.promise;

                if (failure === "oversize") {
                    return "A".repeat(16 * 1024 * 1024 + 4);
                }

                throw new Error("The browser did not answer Page.captureScreenshot.");
            };

            const mgr = new RenderSessionManager(renderWeb, fakeHost, {
                openBrowser: async () =>
                    ({
                        page,
                        close: async () => {
                            closed = true;
                        },
                    }) as unknown as DesignBrowserHandle,
            });

            try {
                const created = await mgr.createSession(renderRequest({ id: "interactive" }));
                const sid = created.sessionId as string;
                const poll = () => mgr.pollFrame(renderRequest(), sid);
                const prior = await poll();
                const stream = mgr.streamEvents(renderRequest(), sid).text();
                const command = mgr.sendCommand(
                    renderRequest({ type: "tweak-set", values: { shout: true } }),
                    sid,
                );

                await started.promise;
                assert.deepEqual(await poll(), prior);
                unblock.resolve();
                await assert.rejects(command, { status: failure === "oversize" ? 413 : 504 });
                assert.equal(closed, true);
                await assert.rejects(poll(), { status: 410 });
                const events = parseSseStreamText(await stream);

                assert.deepEqual(
                    events.map((event) => event.event),
                    ["error", "closed"],
                );
                assert.equal(events[0]!.data?.revision, created.revision);
                assert.equal(events[1]!.data?.reason, "crashed");
            } finally {
                unblock.resolve();
                await mgr.disposeAll();
            }
        },
    );
}

test(
    "a save on a zero-slide deck cannot persist on failed creation or page-only goto",
    { skip: findBrowser() === undefined, timeout: 60_000 },
    async () => {
        const id = "failed-load";
        const broken = `<!doctype html><meta name="pocket-kind" content="deck"><body>
            <script>parent.postMessage({ type: "pocket-state-set", requestId: "early", state: { replace: true } }, "*");</script>`;
        const page = "broken.html";
        const path = "c/" + session + "/render/sessions";
        const saved = { value: { seed: true }, at: Date.now() };
        const read = async () =>
            (await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT))?.items[
                id
            ]?.[owner(app).id];

        await publishBundle(id, "Failed load", landing("Start"), {
            [page]: { type: "text/html", content: broken },
        });
        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(ArtifactStateDoc, session);

            doc.items[id] = { [owner(app).id]: saved };
        }, BACKGROUND_CONTEXT);
        const failed = await call("owner", path, { id, page, viewport: "mobile" });

        assert.equal(failed.status, 400);
        assert.deepEqual(await read(), saved);
        const created = await call("owner", path, { id, viewport: "mobile" });

        assert.equal(created.status, 200);
        const sid = path + "/" + created.data!.sessionId;
        const stream = openSse("owner", sid + "/events", new AbortController().signal);

        try {
            await stream.ready;
            const go = await call("owner", sid + "/commands", { type: "goto", page });

            assert.equal(go.status, 400);
            assert.deepEqual(await read(), saved);
            assert.equal((await call("owner", sid + "/frame?since=0")).status, 204);
        } finally {
            await call("owner", sid, undefined, "DELETE");
            await stream.done;
        }

        assert.deepEqual(
            stream.events.map((event) => event.event),
            ["closed"],
        );
    },
);

test(
    "revocation during the final bridge drain withholds the command PNG and SSE frame",
    { timeout: 10_000 },
    async () => {
        const { user } = app.config.addUser("Final drain", "guest");
        const req = (body: Record<string, unknown>) => renderRequest(body, user.id);
        const page = makeFakeDesignPage();
        const evaluate = page.evaluateIsolated;
        const draining = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let captures = 0;

        page.viewportScreenshot = async () => {
            captures++;

            return TINY_PNG_BASE64;
        };

        page.evaluateIsolated = async (expr: string) => {
            if (captures === 2 && expr.startsWith("new Promise((resolve) => setTimeout")) {
                draining.resolve();
                await resume.promise;
            }

            return evaluate(expr);
        };

        const mgr = new RenderSessionManager(renderWeb, fakeHost, {
            openBrowser: async () =>
                ({ page, close: async () => {} }) as unknown as DesignBrowserHandle,
        });

        try {
            const created = await mgr.createSession(req({ id: "interactive" }));
            const sid = created.sessionId as string;
            const stream = mgr.streamEvents(req({}), sid).text();
            const pending = mgr.sendCommand(
                req({ type: "input", event: { kind: "insertText", text: "ok" } }),
                sid,
            );

            await draining.promise;
            app.config.updateUser(user.id, { role: "viewer" });
            resume.resolve();
            await assert.rejects(pending, { status: 410 });
            assert.deepEqual(parseSseStreamText(await stream), []);
            assert.equal(mgr.activeCount, 0);
        } finally {
            resume.resolve();
            await mgr.disposeAll();
            app.config.removeUser(user.id);
        }
    },
);

test("capture failure sends no terminal SSE payload after access is revoked", async () => {
    const { user } = app.config.addUser("Terminal events", "guest");
    const req = (body: Record<string, unknown> = {}) => renderRequest(body, user.id);
    const page = makeFakeDesignPage();
    const mgr = new RenderSessionManager(renderWeb, fakeHost, {
        openBrowser: async () =>
            ({ page, close: async () => {} }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(req({ id: "interactive" }));
        const sid = created.sessionId as string;
        const stream = mgr.streamEvents(req(), sid).text();

        page.viewportScreenshot = async () => {
            app.config.updateUser(user.id, { role: "viewer" });

            throw new Error("The browser did not answer Page.captureScreenshot.");
        };

        await assert.rejects(mgr.sendCommand(req({ type: "inspect", enabled: true }), sid));
        assert.deepEqual(parseSseStreamText(await stream), []);
        assert.equal(mgr.activeCount, 0);
    } finally {
        await mgr.disposeAll();
        app.config.removeUser(user.id);
    }
});

test("a tweak that fails after changing the DOM terminates the renderer before capture", async () => {
    const page = makeFakeDesignPage();
    let applied = false;
    let captures = 0;
    let closed = false;

    page.viewportScreenshot = async () => {
        captures++;

        return TINY_PNG_BASE64;
    };

    page.applyTweakDelta = async () => {
        applied = true;

        throw new Error("The browser did not answer Runtime.evaluate in time.");
    };

    const mgr = new RenderSessionManager(renderWeb, fakeHost, {
        openBrowser: async () =>
            ({
                page,
                close: async () => {
                    closed = true;
                },
            }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(renderRequest({ id: "interactive" }));
        const sid = created.sessionId as string;
        const stream = mgr.streamEvents(renderRequest(), sid).text();

        await assert.rejects(
            mgr.sendCommand(renderRequest({ type: "tweak-set", values: { shout: true } }), sid),
            { status: 504 },
        );
        assert.ok(applied && closed);
        assert.equal(captures, 1);
        await assert.rejects(
            mgr.sendCommand(renderRequest({ type: "inspect", enabled: true }), sid),
            { status: 410 },
        );
        await assert.rejects(() => mgr.pollFrame(renderRequest(), sid), { status: 410 });
        const events = parseSseStreamText(await stream);

        assert.deepEqual(
            events.map((event) => event.event),
            ["error", "closed"],
        );
        assert.equal(events[0]!.data?.revision, created.revision);
    } finally {
        await mgr.disposeAll();
    }
});

test(
    "the isolated walker and edit hints agree at the original-text limit and ignore body text",
    { skip: findBrowser() === undefined, timeout: 30_000 },
    async () => {
        const id = "walker-limits";
        const path = "c/" + session + "/render/sessions";
        const atLimit = "a" + " ".repeat(16_382) + "b";
        const content =
            '<!doctype html><body>loose text<span id="fits">' +
            atLimit +
            '</span><span id="large">' +
            atLimit +
            "c</span></body>";

        await publishDesign(app, session, { id, title: "Text limits", content });
        const created = await call("owner", path, { id, viewport: "mobile" });

        assert.equal(created.status, 200);
        const sid = path + "/" + created.data!.sessionId;
        const edit = (body: Record<string, unknown>) =>
            call("owner", sid + "/commands", { type: "edit-text", ...body });

        try {
            assert.deepEqual(
                created.data!.textBlocks.map((block: any) => block.selector),
                ["#fits"],
            );
            assert.equal((await edit({ enabled: true })).data!.result.count, 1);
            assert.equal((await edit({ selector: "#large", text: "Too large" })).status, 400);
            assert.equal((await edit({ selector: "#fits", text: "Fits" })).status, 200);
            const reverted = await edit({ selector: "#fits", revert: true });

            assert.equal(reverted.data!.result.items[0].after, "a b");
        } finally {
            await call("owner", sid, undefined, "DELETE");
        }
    },
);

test("failed input capture disables bridge saves before the final drain", async () => {
    const id = "failed-input-drain";

    await publishDesign(app, session, { id, title: "Failed save", content: landing("Save") });
    const page = makeFakeDesignPage();
    const evaluate = page.evaluateIsolated;
    let captures = 0;
    let injected = false;

    page.viewportScreenshot = async () => {
        if (++captures === 2) {
            throw new Error("The browser did not answer Page.captureScreenshot.");
        }

        return TINY_PNG_BASE64;
    };

    page.evaluateIsolated = async (expr: string) => {
        if (!injected && captures === 2 && expr.startsWith("new Promise((resolve) => setTimeout")) {
            injected = true;
            page.emitBinding({
                type: "pocket-state-set",
                requestId: "too-late",
                state: { stale: true },
            });
        }

        return evaluate(expr);
    };

    const mgr = new RenderSessionManager(renderWeb, fakeHost, {
        openBrowser: async () =>
            ({ page, close: async () => {} }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(renderRequest({ id }));
        const sid = created.sessionId as string;
        const stream = mgr.streamEvents(renderRequest(), sid).text();

        await assert.rejects(
            mgr.sendCommand(
                renderRequest({ type: "input", event: { kind: "insertText", text: "x" } }),
                sid,
            ),
            { status: 504 },
        );
        assert.ok(injected);
        assert.equal(page.replies.find((entry: any) => entry.requestId === "too-late")?.ok, false);
        assert.deepEqual(
            parseSseStreamText(await stream).map((e) => e.event),
            ["error", "closed"],
        );
        const doc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);

        assert.equal(doc?.items[id]?.[people.owner!.id], undefined);
    } finally {
        await mgr.disposeAll();
    }
});

test("request cancellation at page promotion closes the session before a frame or save", async () => {
    const id = "cancel-promoted";

    await publishBundle(id, "Cancel promoted", landing("Home"), {
        "dest.html": { type: "text/html; charset=utf-8", content: landing("Destination") },
    });
    const cancel = new AbortController();
    const aux = makeFakeDesignPage({
        onLoad: (page) =>
            page.emitBinding({ type: "pocket-state-set", requestId: "on-load", state: { n: 1 } }),
    });
    let active = makeFakeDesignPage();
    let closed = false;
    const mgr = new RenderSessionManager(renderWeb, fakeHost, {
        openBrowser: async () =>
            ({
                get page() {
                    return active;
                },
                openAuxiliaryPage: async () => ({ page: aux, close: async () => {} }),
                adoptAuxiliaryPage: async () => {
                    active = aux;
                    cancel.abort(new Error("Cancelled during promotion"));
                },
                close: async () => {
                    closed = true;
                },
            }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(renderRequest({ id }));
        const sid = created.sessionId as string;
        const stream = mgr.streamEvents(renderRequest(), sid).text();
        const req = {
            ...renderRequest({ type: "goto", page: "dest.html" }),
            signal: cancel.signal,
        };

        await assert.rejects(mgr.sendCommand(req, sid), /Cancelled during promotion/);
        assert.equal(active, aux);
        assert.ok(closed);
        await assert.rejects(mgr.pollFrame(renderRequest(), sid), { status: 410 });
        assert.deepEqual(
            parseSseStreamText(await stream).map((e) => e.event),
            ["error", "closed"],
        );
        const doc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);

        assert.equal(doc?.items[id]?.[people.owner!.id], undefined);
    } finally {
        await mgr.disposeAll();
    }
});

const TINY_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeFakeDesignPage(
    options: {
        onLoad?: (page: any) => void;
        gotoFound?: (expr: string) => boolean;
        onReply?: (payload: any) => void;
    } = {},
): any {
    let bindingCb:
        ((name: string, payload: string, executionContextId?: number) => void) | undefined;
    let navCb: (() => void) | undefined;
    let currentCtx = 10;
    const replies: any[] = [];
    const page: any = {
        errors: [],
        failedRequests: [],
        get mainExecutionContextId() {
            return currentCtx;
        },
        setBindingHandler(
            cb: ((name: string, payload: string, executionContextId?: number) => void) | undefined,
        ) {
            bindingCb = cb;
        },
        setNavigationHandler(cb: (() => void) | undefined) {
            navCb = cb;
        },
        async send() {
            return {};
        },
        async load() {
            currentCtx += 10;
            navCb?.();
            options.onLoad?.(page);
        },
        async applyView() {},
        async settle() {},
        async isDeck() {
            return false;
        },
        async slides() {
            return [];
        },
        async slideSize() {
            return { width: 1920, height: 1080 };
        },
        async showSlide() {},
        async evaluate() {
            return null;
        },
        async evaluateIsolated(expr: string) {
            if (expr.includes("document.dispatchEvent")) {
                const match = /data: ("(?:[^"\\]|\\.)*")/.exec(expr);

                if (match !== null) {
                    const payload = JSON.parse(JSON.parse(match[1]!));

                    replies.push(payload);
                    options.onReply?.(payload);
                }

                return undefined;
            }

            if (expr.includes("setTimeout")) {
                return undefined;
            }

            if (expr.includes("textBlocks")) {
                return {
                    scroll: { x: 0, y: 0 },
                    contentSize: { width: 320, height: 240 },
                    geometry: [],
                    geometryTruncated: false,
                    textBlocks: [],
                    textBlocksTruncated: false,
                };
            }

            if (expr.includes("input.selector")) {
                const found = options.gotoFound ? options.gotoFound(expr) : true;

                return { found, scroll: { x: 0, y: 0 }, target: null };
            }

            return { found: true, scroll: { x: 0, y: 0 }, target: null };
        },
        async viewportScreenshot() {
            return TINY_PNG_BASE64;
        },
        emitBinding(payload: unknown, executionContextId = currentCtx) {
            bindingCb?.(
                SESSION_BRIDGE_BINDING,
                typeof payload === "string" ? payload : JSON.stringify(payload),
                executionContextId,
            );
        },
        get replies() {
            return replies;
        },
    };

    return page;
}

test(
    "goto preflight keeps the validated target: divergent save DOM fixes failed goto with no state write or page reload",
    { skip: findBrowser() === undefined, timeout: 120_000 },
    async () => {
        const rootPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Divergent Root</title>
<style>
body { margin: 0; padding: 20px; font: 16px system-ui, sans-serif; }
button { width: 180px; height: 40px; }
</style></head><body>
<div id="root-card" data-pid="root-card">Root Ready</div>
<button id="root-btn" data-pid="root-btn">Change Root</button>
<script>
document.getElementById("root-btn").addEventListener("click", () => {
    document.getElementById("root-card").textContent = "Root Clicked";
});
</script>
</body></html>`;
        const destPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Divergent Dest</title>
<style>
body { margin: 0; padding: 20px; font: 16px system-ui, sans-serif; }
button, div { width: 220px; min-height: 40px; }
</style></head><body>
<h1 data-pid="dest-title">Destination</h1>
<div id="dest-log" data-pid="dest-log">Loading</div>
<script>
const loadTag = Math.random().toString(36).slice(2);
window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.type !== "pocket-state") return;
    if (data.requestId === "g1") {
        const base = data.ok && data.state && typeof data.state.count === "number" ? data.state.count : 0;
        parent.postMessage({ type: "pocket-state-set", requestId: "s1", schema: "v1", state: { count: base + 1, loadTag } }, "*");
    } else if (data.requestId === "s1") {
        const log = document.getElementById("dest-log");
        if (data.ok) {
            const saved = document.createElement("div");
            saved.id = "saved";
            saved.setAttribute("data-pid", "saved");
            saved.textContent = "Saved 6";
            log.replaceChildren(saved);
        } else {
            const retry = document.createElement("button");
            retry.id = "retry";
            retry.setAttribute("data-pid", "retry");
            retry.textContent = "Retry";
            log.replaceChildren(retry);
        }
    }
});
parent.postMessage({ type: "pocket-state-get", requestId: "g1", schema: "v1" }, "*");
</script>
</body></html>`;

        await publishBundle("divergent-goto", "Divergent Goto", rootPage, {
            "dest.html": { type: "text/html; charset=utf-8", content: destPage },
        });
        const preSaved = await callCoreApi("owner", `c/${session}/artifact-state/divergent-goto`, {
            schema: "v1",
            state: { count: 5 },
        });

        assert.equal(preSaved.status, 200);

        const sessionsPath = `c/${session}/render/sessions`;
        const created = await call("owner", sessionsPath, {
            id: "divergent-goto",
            viewport: { width: 640, height: 480 },
        });

        assert.equal(created.status, 200);
        const sid = created.data!.sessionId as string;

        try {
            const rootBtn = created.data!.geometry.find((g: any) => g.pid === "root-btn");

            assert.ok(rootBtn);
            assert.equal(
                (
                    await call("owner", `${sessionsPath}/${sid}/commands`, {
                        type: "input",
                        events: [
                            {
                                kind: "click",
                                x: rootBtn.rect.x + rootBtn.rect.width / 2,
                                y: rootBtn.rect.y + rootBtn.rect.height / 2,
                            },
                        ],
                    })
                ).status,
                200,
            );

            const beforeFail = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(
                beforeFail.data!.textBlocks.find((b: any) => b.pid === "root-card")?.text,
                "Root Clicked",
            );

            // Preflight sees the successful-save DOM, so #retry is absent: 404 with no state write
            // and no reload of the live root document.
            const badGoto = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                page: "dest.html",
                selector: "#retry",
            });

            assert.equal(badGoto.status, 404);

            const afterFail = await call("owner", `${sessionsPath}/${sid}/frame`);

            assert.equal(
                afterFail.data!.textBlocks.find((b: any) => b.pid === "root-card")?.text,
                "Root Clicked",
                "failed cross-page goto must not reload the old page",
            );
            assert.equal(afterFail.data!.seq, beforeFail.data!.seq);
            assert.equal(afterFail.data!.revision, beforeFail.data!.revision);

            const stateAfterFail = await call("owner", `${sessionsPath}/${sid}/bridge`, {
                op: "state-get",
                schema: "v1",
            });

            assert.equal(stateAfterFail.status, 200);
            assert.deepEqual(stateAfterFail.data!.state, { count: 5 });

            // The successful-save target validates, commits once, and is retained as the live page.
            const goodGoto = await call("owner", `${sessionsPath}/${sid}/commands`, {
                type: "goto",
                page: "dest.html",
                selector: "#saved",
            });

            assert.equal(goodGoto.status, 200);
            assert.equal(goodGoto.data!.result.page, "dest.html");
            assert.equal(goodGoto.data!.result.target.text, "Saved 6");

            const stateAfterGoto = await call("owner", `${sessionsPath}/${sid}/bridge`, {
                op: "state-get",
                schema: "v1",
            });

            assert.equal(stateAfterGoto.data!.state.count, 6);
            assert.equal(typeof stateAfterGoto.data!.state.loadTag, "string");
        } finally {
            await call("owner", `${sessionsPath}/${sid}`, undefined, "DELETE").catch(() => {});
        }
    },
);

test("auxiliary bridge requests share the 60/sec limit and do not pollute the live state cache", async () => {
    await publishBundle("aux-isolation", "Aux Isolation", landing("Aux Isolation"), {
        "dest.html": { type: "text/html; charset=utf-8", content: landing("Destination") },
    });
    const preSaved = await callCoreApi("owner", `c/${session}/artifact-state/aux-isolation`, {
        schema: "v1",
        state: { n: 1 },
    });

    assert.equal(preSaved.status, 200);

    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };
    const makeReq = (body: Record<string, unknown> = {}) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
        }) as unknown as ConversationWebRequest;

    // Rate test: 64 messages from the auxiliary preflight target yield exactly 60 replies,
    // and a main-target message immediately after is limited by the same window.
    {
        const mainPage = makeFakeDesignPage();
        let auxPage: any;
        let auxCloseCalls = 0;
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            minFrameIntervalMs: 0,
            openBrowser: async () =>
                ({
                    page: mainPage,
                    browser: {},
                    openAuxiliaryPage: async () => {
                        auxPage = makeFakeDesignPage({
                            gotoFound: () => false,
                            onLoad: (page) => {
                                for (let i = 0; i < 64; i += 1) {
                                    page.emitBinding({
                                        type: "pocket-follow-up",
                                        text: "noise-" + i,
                                    });
                                }
                            },
                        });

                        return {
                            page: auxPage,
                            close: async () => {
                                auxCloseCalls += 1;
                            },
                        };
                    },
                    adoptAuxiliaryPage: async () => {},
                    close: async () => {},
                }) as unknown as DesignBrowserHandle,
        });

        try {
            const created = await mgr.createSession(makeReq({ id: "aux-isolation" }));
            const sid = created.sessionId as string;

            await assert.rejects(
                mgr.sendCommand(
                    makeReq({ type: "goto", page: "dest.html", selector: "#missing" }),
                    sid,
                ),
                (err: any) => err?.status === 404,
            );

            assert.equal(auxCloseCalls, 1);
            assert.equal(
                auxPage.replies.length,
                60,
                "auxiliary bridge must stop replying past 60 messages/sec",
            );

            mainPage.emitBinding({
                type: "pocket-state-get",
                requestId: "after-aux-rate",
                schema: "v1",
            });
            await new Promise((r) => setTimeout(r, 40));

            assert.equal(
                mainPage.replies.some((reply: any) => reply.requestId === "after-aux-rate"),
                false,
                "main and auxiliary bridge traffic must share the same rate window",
            );
        } finally {
            await mgr.disposeAll();
        }
    }

    // Cache isolation: the auxiliary state-get reads durable state {n:2} but leaves the session's
    // cached state {n:1} for a delayed main page bridge read outside an active request.
    {
        const mainPage = makeFakeDesignPage();
        let auxPage: any;
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            minFrameIntervalMs: 0,
            openBrowser: async () =>
                ({
                    page: mainPage,
                    browser: {},
                    openAuxiliaryPage: async () => {
                        auxPage = makeFakeDesignPage({
                            gotoFound: () => false,
                            onLoad: (page) => {
                                page.emitBinding({
                                    type: "pocket-state-get",
                                    requestId: "aux-cache-read",
                                    schema: "v1",
                                });
                            },
                        });

                        return { page: auxPage, close: async () => {} };
                    },
                    adoptAuxiliaryPage: async () => {},
                    close: async () => {},
                }) as unknown as DesignBrowserHandle,
        });

        try {
            const created = await mgr.createSession(makeReq({ id: "aux-isolation" }));
            const sid = created.sessionId as string;
            const updated = await callCoreApi(
                "owner",
                `c/${session}/artifact-state/aux-isolation`,
                { schema: "v1", state: { n: 2 } },
            );

            assert.equal(updated.status, 200);

            await assert.rejects(
                mgr.sendCommand(
                    makeReq({ type: "goto", page: "dest.html", selector: "#missing" }),
                    sid,
                ),
                (err: any) => err?.status === 404,
            );

            const auxRead = auxPage.replies.find(
                (reply: any) => reply.requestId === "aux-cache-read",
            );

            assert.equal(auxRead?.ok, true);
            assert.deepEqual(auxRead?.state, { n: 2 });

            mainPage.emitBinding({
                type: "pocket-state-get",
                requestId: "main-cache-read",
                schema: "v1",
            });
            await new Promise((r) => setTimeout(r, 40));

            const mainRead = mainPage.replies.find(
                (reply: any) => reply.requestId === "main-cache-read",
            );

            assert.equal(mainRead?.ok, true);
            assert.deepEqual(
                mainRead?.state,
                { n: 1 },
                "auxiliary state-get must not update the live session cache",
            );
        } finally {
            await mgr.disposeAll();
        }
    }
});

test("cleanup rejection: rejected close promise is handled with no unhandled rejection and clears closing set", async () => {
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };
    const makeReq = (body: Record<string, unknown> = {}) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
        }) as unknown as ConversationWebRequest;
    const unhandled: unknown[] = [];

    const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
    };

    process.on("unhandledRejection", onUnhandled);

    try {
        const mainPage = makeFakeDesignPage();
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            openBrowser: async () =>
                ({
                    page: mainPage,
                    browser: {},
                    close: async () => {
                        throw new Error("handle close rejected");
                    },
                }) as unknown as DesignBrowserHandle,
        });
        const created = await mgr.createSession(makeReq({ id: "interactive" }));
        const sid = created.sessionId as string;

        await assert.rejects(mgr.stopSession(makeReq(), sid), /handle close rejected/);
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(unhandled, []);
        await mgr.disposeAll();
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test(
    "auxiliary target close failure keeps interception active, kills the browser, and rejects",
    { skip: findBrowser() === undefined, timeout: 60_000 },
    async () => {
        const bundle = {
            meta: { title: "Aux Close", type: "html", versions: [] },
            version: 1,
            content: '<!doctype html><html lang="en"><body><h1 id="ok">OK</h1></body></html>',
            assets: [],
        } as unknown as DesignBundle;
        const host = {
            fetchPublic: async () => {
                throw new Error("blocked");
            },
        } as unknown as PocketHost;
        const controller = new AbortController();
        const handle = await openDesignBrowser(bundle, host, controller.signal);

        try {
            assert.ok(handle.openAuxiliaryPage);
            const aux = await handle.openAuxiliaryPage(controller.signal);
            const connection = handle.browser.connection;
            const originalSend = connection.send.bind(connection);
            const calls: string[] = [];

            connection.send = ((
                method: string,
                params: Record<string, unknown> = {},
                sessionId?: string,
                timeoutMs = 30_000,
            ) => {
                calls.push(method);

                if (method === "Target.closeTarget") {
                    return Promise.reject(new Error("injected target close failure"));
                }

                return originalSend(method, params, sessionId, timeoutMs);
            }) as typeof connection.send;

            await assert.rejects(aux.close(), /could not be closed/);
            assert.equal(
                connection.closed,
                true,
                "failed target close must kill the browser instead of leaving a target running",
            );
            assert.equal(
                calls.includes("Target.detachFromTarget"),
                false,
                "target listener must stay attached until target close is confirmed",
            );
            await handle.browser.exited;
        } finally {
            await handle.close();
        }
    },
);

test("goto adoption failure after validation leaves no state write, no SSE event, and closes aux", async () => {
    await publishBundle("adopt-failure", "Adopt Failure", landing("Adopt Failure"), {
        "dest.html": { type: "text/html; charset=utf-8", content: landing("Destination") },
    });
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };
    const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: signal ?? new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
        }) as unknown as ConversationWebRequest;
    const mainPage = makeFakeDesignPage();
    let auxPage: any;
    let auxCloseCalls = 0;
    const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
        minFrameIntervalMs: 0,
        openBrowser: async () =>
            ({
                page: mainPage,
                browser: {},
                openAuxiliaryPage: async () => {
                    auxPage = makeFakeDesignPage({
                        onLoad: (page) => {
                            page.emitBinding({
                                type: "pocket-state-set",
                                requestId: "first-save",
                                schema: "v1",
                                state: { n: 1 },
                            });
                        },
                    });

                    return {
                        page: auxPage,
                        close: async () => {
                            auxCloseCalls += 1;
                        },
                    };
                },
                adoptAuxiliaryPage: async () => {
                    throw new Error("previous target close failed");
                },
                close: async () => {},
            }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(makeReq({ id: "adopt-failure" }));
        const sid = created.sessionId as string;
        const sseSignal = new AbortController();
        const sseResp = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
        const reader = sseResp.body!.getReader();
        const decoder = new TextDecoder();
        const rawChunks: string[] = [];
        const pump = (async () => {
            try {
                for (;;) {
                    const { done, value } = await reader.read();

                    if (done) {
                        break;
                    }

                    rawChunks.push(decoder.decode(value, { stream: true }));
                }
            } catch {
                // Closed.
            } finally {
                reader.releaseLock();
            }
        })();

        await assert.rejects(
            mgr.sendCommand(makeReq({ type: "goto", page: "dest.html", selector: "#ok" }), sid),
            /previous target close failed/,
        );
        await new Promise((r) => setTimeout(r, 40));
        await mgr.disposeAll();
        await pump;

        assert.equal(auxCloseCalls, 1);
        const doc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);
        const mine = doc?.items["adopt-failure"]?.[people.owner!.id];

        assert.equal(mine, undefined, "adoption failure must not persist staged state");
        assert.ok(
            auxPage.replies.some(
                (reply: any) => reply.requestId === "first-save" && reply.ok === true,
            ),
            "staging must render the target DOM in the scratch target",
        );
        assert.equal(
            parseSseStreamText(rawChunks.join("")).filter((event) => event.event === "state")
                .length,
            0,
            "adoption failure must not emit committed state SSE events",
        );
    } finally {
        await mgr.disposeAll();
    }
});

test("overlapping saves during delayed adoption or commitment are rejected without OK, SSE, or phantom state", async () => {
    await publishBundle("atomic-commit", "Atomic Commit", landing("Atomic Commit"), {
        "dest.html": { type: "text/html; charset=utf-8", content: landing("Destination") },
    });
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };
    let resolveAdoptStarted!: () => void;
    const adoptStarted = new Promise<void>((resolve) => {
        resolveAdoptStarted = resolve;
    });
    let releaseAdopt!: () => void;
    const adoptGate = new Promise<void>((resolve) => {
        releaseAdopt = resolve;
    });
    let resolveCommitStarted!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
        resolveCommitStarted = resolve;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
        releaseCommit = resolve;
    });
    let commitSeen = false;
    const replyWaiters = new Map<string, (payload: any) => void>();
    const waitForReply = (requestId: string) =>
        new Promise<any>((resolve) => {
            replyWaiters.set(requestId, resolve);
        });
    const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: signal ?? new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: async (fn: any) => {
                if (!commitSeen) {
                    commitSeen = true;
                    resolveCommitStarted();
                    await commitGate;
                }

                return app.harness.commit(fn, BACKGROUND_CONTEXT);
            },
        }) as unknown as ConversationWebRequest;

    const onReply = (payload: any) => {
        const waiter = replyWaiters.get(payload.requestId);

        if (waiter !== undefined) {
            replyWaiters.delete(payload.requestId);
            waiter(payload);
        }
    };

    const mainPage = makeFakeDesignPage({ onReply });
    let activePage: any = mainPage;
    let auxPage: any;
    const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
        minFrameIntervalMs: 0,
        openBrowser: async () =>
            ({
                get page() {
                    return activePage;
                },
                browser: {},
                openAuxiliaryPage: async () => {
                    auxPage = makeFakeDesignPage({
                        onLoad: (page) => {
                            page.emitBinding({
                                type: "pocket-state-set",
                                requestId: "save-1",
                                schema: "v1",
                                state: { n: 1 },
                            });
                        },
                        onReply,
                    });

                    return { page: auxPage, close: async () => {} };
                },
                adoptAuxiliaryPage: async (aux: any) => {
                    resolveAdoptStarted();
                    await adoptGate;
                    activePage = aux.page;
                },
                close: async () => {},
            }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(makeReq({ id: "atomic-commit" }));
        const sid = created.sessionId as string;
        const sseSignal = new AbortController();
        const sseResp = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
        const reader = sseResp.body!.getReader();
        const decoder = new TextDecoder();
        const rawChunks: string[] = [];
        const pump = (async () => {
            try {
                for (;;) {
                    const { done, value } = await reader.read();

                    if (done) {
                        break;
                    }

                    rawChunks.push(decoder.decode(value, { stream: true }));
                }
            } catch {
                // Closed.
            } finally {
                reader.releaseLock();
            }
        })();

        const firstReply = waitForReply("save-1");
        const gotoPromise = mgr.sendCommand(
            makeReq({ type: "goto", page: "dest.html", selector: "#ok" }),
            sid,
        );

        assert.equal((await firstReply).ok, true);
        await adoptStarted;

        const secondReply = waitForReply("save-2");

        auxPage.emitBinding({
            type: "pocket-state-set",
            requestId: "save-2",
            schema: "v1",
            state: { n: 2 },
        });
        assert.equal((await secondReply).ok, false);

        const outgoingReply = waitForReply("save-outgoing");

        mainPage.emitBinding({
            type: "pocket-state-set",
            requestId: "save-outgoing",
            schema: "v1",
            state: { n: 7 },
        });
        assert.equal((await outgoingReply).ok, false);
        await assert.rejects(
            mgr.sendBridge(makeReq({ op: "state-set", schema: "v1", state: { n: 9 } }), sid),
            (err: any) => err?.status === 409,
        );

        const midDoc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);

        assert.equal(midDoc?.items["atomic-commit"]?.[people.owner!.id], undefined);

        releaseAdopt();
        await commitStarted;
        const read = waitForReply("read-during-commit");

        auxPage.emitBinding({
            type: "pocket-state-get",
            requestId: "read-during-commit",
            schema: "v1",
        });
        const staged = await read;

        assert.equal(staged.ok, true);
        assert.deepEqual(staged.state, { n: 1 });

        const thirdReply = waitForReply("save-3");

        auxPage.emitBinding({
            type: "pocket-state-set",
            requestId: "save-3",
            schema: "v1",
            state: { n: 3 },
        });
        assert.equal((await thirdReply).ok, false);
        await assert.rejects(
            mgr.sendBridge(makeReq({ op: "state-set", schema: "v1", state: { n: 10 } }), sid),
            (err: any) => err?.status === 409,
        );

        const pendingDoc = await app.harness.snapshot(
            ArtifactStateDoc,
            session,
            BACKGROUND_CONTEXT,
        );

        assert.equal(pendingDoc?.items["atomic-commit"]?.[people.owner!.id], undefined);

        releaseCommit();

        const result = await gotoPromise;

        assert.equal((result as any).ok, true);

        const finalDoc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);

        assert.deepEqual(finalDoc?.items["atomic-commit"]?.[people.owner!.id]?.value, { n: 1 });
        assert.equal(
            [...auxPage.replies, ...mainPage.replies].filter(
                (reply: any) =>
                    ["save-2", "save-3", "save-outgoing"].includes(reply.requestId) &&
                    reply.ok === true,
            ).length,
            0,
            "overlapping saves must never receive an OK reply",
        );

        await mgr.disposeAll();
        await pump;
        const stateEvents = parseSseStreamText(rawChunks.join("")).filter(
            (event) => event.event === "state",
        );

        assert.equal(stateEvents.length, 1);
        assert.equal(stateEvents[0]!.data!.op, "set");
    } finally {
        await mgr.disposeAll();
    }
});

test(
    "target destruction timeout kills the browser and rejects target close",
    { skip: findBrowser() === undefined, timeout: 60_000 },
    async () => {
        const bundle = {
            meta: { title: "Target Timeout", type: "html", versions: [] },
            version: 1,
            content: '<!doctype html><html lang="en"><body><h1 id="ok">OK</h1></body></html>',
            assets: [],
        } as unknown as DesignBundle;
        const host = {
            fetchPublic: async () => {
                throw new Error("blocked");
            },
        } as unknown as PocketHost;
        const controller = new AbortController();
        const handle = await openDesignBrowser(bundle, host, controller.signal);

        try {
            assert.ok(handle.openAuxiliaryPage);
            const aux = await handle.openAuxiliaryPage(controller.signal);
            const connection = handle.browser.connection;
            const originalOnEvent = connection.onEvent;

            connection.onEvent = (method, params) => {
                if (method === "Target.targetDestroyed") {
                    return;
                }

                originalOnEvent?.(method, params);
            };

            const startedAt = Date.now();

            await assert.rejects(aux.close(), /could not be closed/);
            assert.ok(
                Date.now() - startedAt >= 1_500,
                "target close must wait for confirmation timeout",
            );
            assert.equal(
                connection.closed,
                true,
                "unconfirmed target destruction must kill the browser process",
            );
            await handle.browser.exited;
        } finally {
            await handle.close();
        }
    },
);

test(
    "successful target promotion clears auxiliary abort listeners and rejects re-adoption",
    { skip: findBrowser() === undefined, timeout: 60_000 },
    async () => {
        const bundle = {
            meta: { title: "Promotion Cleanup", type: "html", versions: [] },
            version: 1,
            content: '<!doctype html><html lang="en"><body><h1 id="ok">OK</h1></body></html>',
            assets: [],
        } as unknown as DesignBundle;
        const host = {
            fetchPublic: async () => {
                throw new Error("blocked");
            },
        } as unknown as PocketHost;
        const controller = new AbortController();
        const handle = await openDesignBrowser(bundle, host, controller.signal);

        try {
            assert.ok(handle.openAuxiliaryPage && handle.adoptAuxiliaryPage);
            const baseline = getEventListeners(controller.signal, "abort").length;
            const aux = await handle.openAuxiliaryPage(controller.signal);

            assert.equal(getEventListeners(controller.signal, "abort").length, baseline + 2);

            await handle.adoptAuxiliaryPage(aux);
            assert.equal(
                getEventListeners(controller.signal, "abort").length,
                baseline,
                "promoted auxiliary target must remove its abort listeners",
            );
            assert.equal(handle.page, aux.page);
            await assert.rejects(handle.adoptAuxiliaryPage(aux), /cannot be adopted/);
            await aux.close();
            assert.equal(handle.page, aux.page);
        } finally {
            await handle.close();
        }
    },
);

test("concurrent Stop or disposal during delayed adoption aborts without promotion or state commit", async () => {
    await publishBundle("adopt-cancel", "Adopt Cancel", landing("Adopt Cancel"), {
        "dest.html": { type: "text/html; charset=utf-8", content: landing("Destination") },
    });
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };
    const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: signal ?? new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: (fn: any) => app.harness.commit(fn, BACKGROUND_CONTEXT),
        }) as unknown as ConversationWebRequest;

    for (const mode of ["stop", "dispose", "stale-swap"] as const) {
        let resolveAdoptStarted!: () => void;
        const adoptStarted = new Promise<void>((resolve) => {
            resolveAdoptStarted = resolve;
        });
        let releaseAdopt!: () => void;
        const adoptGate = new Promise<void>((resolve) => {
            releaseAdopt = resolve;
        });
        const mainPage = makeFakeDesignPage();
        let activePage: any = mainPage;
        let auxPage: any;
        let auxCloseCalls = 0;
        let handleCloseCalls = 0;
        let auxTargetClosed = false;
        let auxiliaryClose: (() => Promise<void>) | undefined;
        const staleSwap = mode === "stale-swap";
        const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
            minFrameIntervalMs: 0,
            openBrowser: async () =>
                ({
                    get page() {
                        return activePage;
                    },
                    browser: {},
                    openAuxiliaryPage: async () => {
                        auxPage = makeFakeDesignPage({
                            onLoad: (page) => {
                                page.emitBinding({
                                    type: "pocket-state-set",
                                    requestId: "save-before-cancel",
                                    schema: "v1",
                                    state: { n: 1 },
                                });
                            },
                        });

                        auxiliaryClose = async () => {
                            auxCloseCalls += 1;
                            auxTargetClosed = true;
                        };

                        return {
                            page: auxPage,
                            close: auxiliaryClose,
                        };
                    },
                    adoptAuxiliaryPage: async (aux: any) => {
                        resolveAdoptStarted();
                        await adoptGate;

                        if (!staleSwap && auxTargetClosed) {
                            throw new Error("The auxiliary design page is no longer available.");
                        }

                        activePage = aux.page;
                    },
                    close: async () => {
                        handleCloseCalls += 1;
                        await auxiliaryClose?.();
                    },
                }) as unknown as DesignBrowserHandle,
        });

        try {
            const created = await mgr.createSession(makeReq({ id: "adopt-cancel" }));
            const sid = created.sessionId as string;
            const sseSignal = new AbortController();
            const sseResp = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
            const reader = sseResp.body!.getReader();
            const decoder = new TextDecoder();
            const rawChunks: string[] = [];
            const pump = (async () => {
                try {
                    for (;;) {
                        const { done, value } = await reader.read();

                        if (done) {
                            break;
                        }

                        rawChunks.push(decoder.decode(value, { stream: true }));
                    }
                } catch {
                    // Closed.
                } finally {
                    reader.releaseLock();
                }
            })();
            const gotoPromise = mgr.sendCommand(
                makeReq({ type: "goto", page: "dest.html", selector: "#ok" }),
                sid,
            );

            await adoptStarted;

            if (mode === "dispose") {
                await mgr.disposeAll();
            } else {
                await mgr.stopSession(makeReq(), sid);
            }

            releaseAdopt();
            await assert.rejects(gotoPromise, (err: any) => err?.status === 410);
            await mgr.disposeAll();
            await pump;

            assert.equal(
                activePage === mainPage,
                !staleSwap,
                staleSwap
                    ? "stale adoption may swap the fixture, but session guard must block commit"
                    : `${mode} must abort before swapping the live page`,
            );

            const doc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);

            assert.equal(
                doc?.items["adopt-cancel"]?.[people.owner!.id],
                undefined,
                `${mode} must prevent staged state commit`,
            );
            assert.ok(auxCloseCalls >= 1);
            assert.ok(handleCloseCalls >= 1);
            assert.equal(
                parseSseStreamText(rawChunks.join("")).filter((event) => event.event === "state")
                    .length,
                0,
                `${mode} must not emit committed state events`,
            );
        } finally {
            await mgr.disposeAll();
        }
    }
});

test("post-adoption commit failure fails closed without SSE state event or live phantom save", async () => {
    await publishBundle("commit-failure", "Commit Failure", landing("Commit Failure"), {
        "dest.html": { type: "text/html; charset=utf-8", content: landing("Destination") },
    });
    const fakeWeb = {
        error: (status: number, message: string) => Object.assign(new Error(message), { status }),
    };
    let handleCloseCalls = 0;
    const makeReq = (body: Record<string, unknown> = {}, signal?: AbortSignal) =>
        ({
            conversation: { id: session },
            user: { id: people.owner!.id, name: "Owner", role: "owner" },
            body,
            query: new URLSearchParams(),
            params: {},
            signal: signal ?? new AbortController().signal,
            context: BACKGROUND_CONTEXT,
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: async () => {
                throw new Error("commit failed after adoption");
            },
        }) as unknown as ConversationWebRequest;
    const mainPage = makeFakeDesignPage();
    let activePage: any = mainPage;
    let auxPage: any;
    const mgr = new RenderSessionManager(fakeWeb, fakeHost, {
        minFrameIntervalMs: 0,
        openBrowser: async () =>
            ({
                get page() {
                    return activePage;
                },
                browser: {},
                openAuxiliaryPage: async () => {
                    auxPage = makeFakeDesignPage({
                        onLoad: (page) => {
                            page.emitBinding({
                                type: "pocket-state-set",
                                requestId: "save-commit-fail",
                                schema: "v1",
                                state: { n: 1 },
                            });
                        },
                    });

                    return { page: auxPage, close: async () => {} };
                },
                adoptAuxiliaryPage: async (aux: any) => {
                    activePage = aux.page;
                },
                close: async () => {
                    handleCloseCalls += 1;
                },
            }) as unknown as DesignBrowserHandle,
    });

    try {
        const created = await mgr.createSession(makeReq({ id: "commit-failure" }));
        const sid = created.sessionId as string;
        const sseSignal = new AbortController();
        const sseResp = mgr.streamEvents(makeReq({}, sseSignal.signal), sid);
        const reader = sseResp.body!.getReader();
        const decoder = new TextDecoder();
        const rawChunks: string[] = [];
        const pump = (async () => {
            try {
                for (;;) {
                    const { done, value } = await reader.read();

                    if (done) {
                        break;
                    }

                    rawChunks.push(decoder.decode(value, { stream: true }));
                }
            } catch {
                // Closed.
            } finally {
                reader.releaseLock();
            }
        })();

        await assert.rejects(
            mgr.sendCommand(makeReq({ type: "goto", page: "dest.html", selector: "#ok" }), sid),
            (err: any) => err?.status === 410 || err?.status === 400,
        );
        await mgr.disposeAll();
        await pump;

        const doc = await app.harness.snapshot(ArtifactStateDoc, session, BACKGROUND_CONTEXT);

        assert.equal(doc?.items["commit-failure"]?.[people.owner!.id], undefined);
        assert.ok(handleCloseCalls >= 1, "commit failure must close the session handle");

        const events = parseSseStreamText(rawChunks.join(""));

        assert.equal(
            events.filter((event) => event.event === "state").length,
            0,
            "failed commit must not emit state SSE events",
        );
        assert.ok(
            events.some((event) => event.event === "closed" && event.data?.reason === "crashed"),
            "post-adoption commit failure must close the session",
        );
        await assert.rejects(
            () => mgr.pollFrame(makeReq(), sid),
            (err: any) => err?.status === 410,
        );
    } finally {
        await mgr.disposeAll();
    }
});
