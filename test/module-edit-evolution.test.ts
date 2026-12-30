// Focused proof of safe stored-data evolution on a real unhooked built-in web module (`session-tags.ts`)
// under a live owner-approved server edit, using the actual loader, customization flow, routes, and Pi Durable SQLite storage.
import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import { EDIT_LOCKED } from "../src/server/api/module-edits.ts";
import { ConfigStore, type ModuleReach } from "../src/server/config.ts";
import type { CustomizationHint } from "../src/server/customizations.ts";
import { createHandler } from "../src/server/http.ts";
import { ModuleEdits } from "../src/server/module-edits.ts";

const shipped = fileURLToPath(new URL("../src/server/extensions/", import.meta.url));
const data = join(root, "data");
const edits = join(data, "extensions", ".edits");
const FILE = "session-tags.ts";
const source = readFileSync(join(shipped, FILE), "utf8");

/**
 * Synthetic server edit of real unhooked `session-tags.ts`:
 * - Keeps installed `x.session-tags.tags` unchanged in kind, scope, version, and shape, and authoritative.
 * - Adds versioned sidecar `x.session-tags.tag-meta.v1` joined on read and updated in the same atomic commit.
 * - Validates sidecar `schemaVersion` and same-version payload shape at runtime, refusing incompatible state
 *   with HTTP 409 without mutating `x.session-tags.tags`.
 */
function buildSidecarEdit(sidecarKind = "x.session-tags.tag-meta.v1"): string {
    return `/** Session tags (edited): additive versioned sidecar metadata beside authoritative tags. */
import { defineDoc } from "@earendil-works/pi-durable";
import type { Web as ExtensionWeb, Host as PocketHost, WebRequest } from "pi-pocket";

type TagMetaEntry = { note?: string; pinned?: boolean };
type TagMetaState = {
    schemaVersion: number;
    bySession: Record<string, Record<string, TagMetaEntry>>;
};

const Tags = defineDoc<{ tags: Record<string, string[]> }>({
    kind: "x.session-tags.tags",
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ tags: {} }),
});

const TagMeta = defineDoc<TagMetaState>({
    kind: "${sidecarKind}",
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ schemaVersion: 1, bySession: {} }),
});

const MAX_TAGS = 10;
const MAX_LENGTH = 32;
const MAX_IDS = 500;
const MAX_NOTE = 120;

function supported(version: string | undefined): boolean {
    const [major = 0, minor = 0] = (version ?? "0.0.0").split(".").map(Number);

    return major > 0 || minor >= 20;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneEntry(entry: TagMetaEntry): TagMetaEntry {
    return {
        ...(entry.note === undefined ? {} : { note: entry.note }),
        ...(entry.pinned === undefined ? {} : { pinned: entry.pinned }),
    };
}

export default function createSessionTags(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined || !supported(host.pocketVersion)) {
        return;
    }

    web.client("session-tags", { access: "view" });

    const visible = (request: WebRequest): Set<number> => {
        if (typeof request.sessions !== "function") {
            throw web.error(503, "Session tags needs a server restart before it can be used.");
        }

        return new Set(request.sessions().map((session) => session.id));
    };

    const names = (value: unknown): string[] => {
        if (value === undefined) {
            return [];
        }

        if (!Array.isArray(value) || value.length > MAX_TAGS * 2) {
            throw web.error(400, "Tags are a list of names.");
        }

        const out = new Set<string>();

        for (const item of value) {
            const name = typeof item === "string" ? item.trim().toLowerCase() : "";

            if (
                name === "" ||
                [...name].length > MAX_LENGTH ||
                /[\\p{Cc}\\p{Bidi_Control}\\u2028\\u2029]/u.test(name)
            ) {
                throw web.error(400, \`A tag is 1 to \${MAX_LENGTH} characters, on one line.\`);
            }

            out.add(name);
        }

        return [...out];
    };

    const checkSidecar = (doc: unknown): Record<string, Record<string, TagMetaEntry>> => {
        if (doc === undefined) {
            return {};
        }

        if (
            !isPlainObject(doc) ||
            doc.schemaVersion !== 1 ||
            !isPlainObject(doc.bySession)
        ) {
            throw web.error(
                409,
                "Tag metadata sidecar has an incompatible schema or shape. Primary tags were not changed.",
            );
        }

        for (const sessionMap of Object.values(doc.bySession)) {
            if (!isPlainObject(sessionMap)) {
                throw web.error(
                    409,
                    "Tag metadata sidecar has an incompatible session entry. Primary tags were not changed.",
                );
            }

            for (const entry of Object.values(sessionMap)) {
                if (
                    !isPlainObject(entry) ||
                    (entry.note !== undefined && typeof entry.note !== "string") ||
                    (entry.pinned !== undefined && typeof entry.pinned !== "boolean")
                ) {
                    throw web.error(
                        409,
                        "Tag metadata sidecar has an incompatible tag entry. Primary tags were not changed.",
                    );
                }
            }
        }

        return doc.bySession as Record<string, Record<string, TagMetaEntry>>;
    };

    const parseMeta = (raw: unknown): Record<string, TagMetaEntry> | undefined => {
        if (raw === undefined) {
            return undefined;
        }

        if (!isPlainObject(raw)) {
            throw web.error(400, "Tag metadata must be an object keyed by tag name.");
        }

        const parsed: Record<string, TagMetaEntry> = {};

        for (const [rawKey, entry] of Object.entries(raw)) {
            const [key] = names([rawKey]);

            if (!isPlainObject(entry)) {
                throw web.error(400, "Each tag metadata entry must be an object.");
            }

            const clean: TagMetaEntry = {};

            if (entry.note !== undefined) {
                if (typeof entry.note !== "string" || entry.note.length > MAX_NOTE) {
                    throw web.error(400, "Tag note must be a short string.");
                }

                clean.note = entry.note.trim();
            }

            if (entry.pinned !== undefined) {
                if (typeof entry.pinned !== "boolean") {
                    throw web.error(400, "Tag pinned must be a boolean.");
                }

                clean.pinned = entry.pinned;
            }

            parsed[key!] = clean;
        }

        return parsed;
    };

    web.route(
        "GET",
        "tags",
        async (request) => {
            const shown = visible(request);
            const [tagsDoc, metaDoc] = await Promise.all([
                request.snapshot(Tags, request.context),
                request.snapshot(TagMeta, request.context),
            ]);
            const bySession = checkSidecar(metaDoc);
            const visibleTags = Object.fromEntries(
                Object.entries(tagsDoc?.tags ?? {}).filter(([id]) => shown.has(Number(id))),
            );
            const meta: Record<string, Record<string, TagMetaEntry>> = {};

            // Primary tags are authoritative: attach sidecar metadata only for currently active tags.
            for (const [id, sessionTags] of Object.entries(visibleTags)) {
                const stored = bySession[id];

                if (stored === undefined) {
                    continue;
                }

                const active = new Set(sessionTags);
                const entries = Object.entries(stored)
                    .filter(([tag]) => active.has(tag))
                    .map(([tag, entry]) => [tag, cloneEntry(entry)] as const);

                if (entries.length > 0) {
                    meta[id] = Object.fromEntries(entries);
                }
            }

            return { tags: visibleTags, meta };
        },
        { access: "view" },
    );

    web.route(
        "POST",
        "tags",
        async (request) => {
            const { ids, add: added, remove: removed, meta: metaInput } = request.body;

            if (
                !Array.isArray(ids) ||
                ids.length === 0 ||
                !ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0)
            ) {
                throw web.error(400, "Choose the sessions to tag.");
            }

            if (ids.length > MAX_IDS) {
                throw web.error(400, \`Tag \${MAX_IDS} sessions at most at once.\`);
            }

            const add = names(added);
            const remove = new Set(names(removed));
            const metaPatch = parseMeta(metaInput);

            if (add.some((name) => remove.has(name))) {
                throw web.error(400, "A tag cannot be added and removed at once.");
            }

            const shown = visible(request);

            if (!ids.every((id) => shown.has(id))) {
                throw web.error(404, "A session to tag is not there anymore.");
            }

            const result = await request.commit(async (tx) => {
                const doc = await tx.doc(Tags);
                const sidecar = await tx.doc(TagMeta);

                checkSidecar(sidecar);

                const next = new Map<string, string[]>();

                for (const id of new Set(ids as number[])) {
                    const key = String(id);
                    const tags = [
                        ...new Set([
                            ...(doc.tags[key] ?? []).filter((name) => !remove.has(name)),
                            ...add,
                        ]),
                    ].sort();

                    if (tags.length > MAX_TAGS) {
                        throw web.error(
                            409,
                            \`A session can have \${MAX_TAGS} tags at most. Nothing was saved.\`,
                        );
                    }

                    if (metaPatch !== undefined) {
                        const active = new Set(tags);

                        for (const tag of Object.keys(metaPatch)) {
                            if (!active.has(tag)) {
                                throw web.error(
                                    400,
                                    \`Cannot attach metadata to missing tag "\${tag}".\`,
                                );
                            }
                        }
                    }

                    next.set(key, tags);
                }

                const updatedMeta: Record<string, Record<string, TagMetaEntry>> = {};

                for (const [key, tags] of next) {
                    if (tags.length === 0) {
                        delete doc.tags[key];
                        delete sidecar.bySession[key];
                    } else {
                        doc.tags[key] = tags;
                        const active = new Set(tags);
                        const current = sidecar.bySession[key] ?? {};
                        const merged: Record<string, TagMetaEntry> = {};

                        for (const [tag, entry] of Object.entries(current)) {
                            if (active.has(tag)) {
                                merged[tag] = cloneEntry(entry);
                            }
                        }

                        if (metaPatch !== undefined) {
                            for (const [tag, entry] of Object.entries(metaPatch)) {
                                merged[tag] = cloneEntry({ ...(merged[tag] ?? {}), ...entry });
                            }
                        }

                        if (Object.keys(merged).length === 0) {
                            delete sidecar.bySession[key];
                        } else {
                            sidecar.bySession[key] = merged;
                            updatedMeta[key] = Object.fromEntries(
                                Object.entries(merged).map(([tag, entry]) => [
                                    tag,
                                    cloneEntry(entry),
                                ]),
                            );
                        }
                    }
                }

                return {
                    tags: Object.fromEntries([...next].map(([key, tags]) => [key, [...tags]])),
                    meta: updatedMeta,
                };
            });

            web.send("changed");

            return result;
        },
        { access: "steer" },
    );
}
`;
}

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = role === "user" ? /(\w+) (\{.*\})$/.exec(text) : null;

    return call === null
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
              stopReason: "toolUse",
          });
});

let app: App;
let server: Server;
let base = "";
let people: Record<"owner" | "guest" | "viewer" | "invited", string>;
let session1: ConversationId;
let session2: ConversationId;

async function start() {
    app = await openApp(model, data);
    app.customizations.reportMs = 50;
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
}

async function stop() {
    server.closeAllConnections();
    server.close();
    await app.close();
}

before(async () => {
    await start();
    session1 = await newSession(app);
    session2 = await newSession(app);
    people = {
        owner: app.config.ownerToken,
        guest: app.config.addUser("Gale", "guest").token,
        viewer: app.config.addUser("Vic", "viewer").token,
        invited: app.config.addUser("Sid", "guest", [String(session1)]).token,
    };
    await app.setExtensionEnabled(owner(app), FILE, true);
});

after(async () => {
    await stop();
    cleanUp();
});

async function call(path: string, body?: unknown, who: keyof typeof people = "owner") {
    const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${people[who]}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: Record<string, unknown> = {};

    try {
        json = JSON.parse(text) as typeof json;
    } catch {
        // Non-JSON response.
    }

    return { status: response.status, text, body: json };
}

const getTags = (who?: keyof typeof people) => call("api/x/session-tags/tags", undefined, who);
const postTags = (
    payload: {
        ids: ConversationId[];
        add?: string[];
        remove?: string[];
        meta?: Record<string, { note?: string; pinned?: boolean }>;
    },
    who?: keyof typeof people,
) => call("api/x/session-tags/tags", payload, who);

function writeDraft(files: Record<string, string>, module = "session-tags") {
    for (const [path, text] of Object.entries(files)) {
        const to = join(edits, module, "draft", path);

        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, text);
    }
}

const waiting = (id: ConversationId) => app.approvals.forConversation(id)[0];
const info = (file = FILE) => app.loader.list().find((each) => each.file === file)!;
const entry = () => app.webs.clients(owner(app)).find((each) => each.module === "session-tags");

async function submit(id: ConversationId, text: string, who: keyof typeof people = "owner") {
    const sent = await call(`api/c/${id}/submit`, { text, requestId: crypto.randomUUID() }, who);

    assert.equal(sent.status, 200, sent.text);
}

const applyTool = (file = FILE, action?: string) =>
    `apply_customization ${JSON.stringify({ kind: "extension", file, action, summary: "sidecar tag metadata" })}`;

async function hears(id: ConversationId, words: RegExp) {
    await until(
        async () => (await modelTexts(app, id)).some((text) => words.test(text)),
        `Pi to hear ${words}`,
    );
}

async function card(id: ConversationId) {
    await until(() => waiting(id) !== undefined, "approval card");

    return waiting(id)!;
}

async function allow(approval: string, who?: keyof typeof people) {
    const said = await call(
        `api/approvals/${encodeURIComponent(approval)}`,
        { source: "app", allow: true, customization: true },
        who,
    );

    return {
        status: said.status,
        hint: said.body.customization as Extract<CustomizationHint, { kind: "extension" }>,
    };
}

async function approveFirstEdit(file = FILE) {
    const id = await newSession(app);

    await submit(id, applyTool(file));
    const request = await card(id);
    const { status, hint } = await allow(request.id);

    assert.equal(status, 200);
    assert.equal(hint.error, undefined);
    await hears(id, /The owner allowed it/);
    await until(() => !app.isBusy(id), "Pi to finish");

    const current = entry();

    if (file === FILE && current !== undefined) {
        await call(`api/extensions/${FILE}/browser`, { url: current.url, problem: "loaded" });
    }

    return hint.edit!.revision;
}

async function applyHot(words = /took the place|does not run any more|did not load/, file = FILE) {
    const id = await newSession(app);

    await submit(id, applyTool(file));
    await until(() => !app.isBusy(id) || waiting(id) !== undefined, "hot edit call to finish");
    assert.equal(waiting(id), undefined, "expected no approval card on hot edit");
    await hears(id, words);
}

test("additive sidecar evolution on real unhooked session-tags preserves historical data, Undo, post-Undo writes, reapply, and reopen", async () => {
    // 1. Historical writes with untouched installed `session-tags.ts`.
    assert.equal((await postTags({ ids: [session1], add: ["alpha", "beta"] })).status, 200);
    assert.equal((await postTags({ ids: [session2], add: ["keep"] }, "guest")).status, 200);
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "beta"], [session2]: ["keep"] },
    });

    // 2. Owner approves live server edit with additive versioned sidecar `x.session-tags.tag-meta.v1`.
    const sidecarCode = buildSidecarEdit();

    writeDraft({ [FILE]: sidecarCode });
    const rev1 = await approveFirstEdit();

    // Historical records remain readable immediately before any sidecar write exists.
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "beta"], [session2]: ["keep"] },
        meta: {},
    });
    assert.equal(app.loader.list().filter((each) => /tags/.test(each.file)).length, 1);

    // 3. Edit annotates historical `alpha`, adds new `gamma` with metadata, and removes `beta` atomically.
    const editedWrite = await postTags({
        ids: [session1],
        add: ["gamma"],
        remove: ["beta"],
        meta: {
            alpha: { note: "primary" },
            gamma: { note: "release", pinned: true },
        },
    });

    assert.equal(editedWrite.status, 200, editedWrite.text);
    assert.deepEqual((await getTags("viewer")).body, {
        tags: { [session1]: ["alpha", "gamma"], [session2]: ["keep"] },
        meta: {
            [session1]: {
                alpha: { note: "primary" },
                gamma: { note: "release", pinned: true },
            },
        },
    });
    // Existing access boundaries stay intact.
    assert.equal((await postTags({ ids: [session1], add: ["no"] }, "viewer")).status, 405);
    assert.equal((await getTags("invited")).status, 404);

    // 4. Undo to original: installed code runs cleanly and retains all writes made during the edit.
    const reverted = await call(`api/extensions/${FILE}`, { edit: "undo", revision: rev1 });

    assert.equal(reverted.status, 200, reverted.text);
    assert.equal(info().edit, undefined);
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "gamma"], [session2]: ["keep"] },
    });

    // 5. Writes on the original after Undo: guest adds `delta` and removes `gamma`.
    assert.equal(
        (await postTags({ ids: [session1], add: ["delta"], remove: ["gamma"] }, "guest")).status,
        200,
    );
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "delta"], [session2]: ["keep"] },
    });

    // 6. Reapply the edit: post-Undo writes are honored, removed `gamma` is NOT resurrected, zero duplicates.
    writeDraft({ [FILE]: sidecarCode });
    await approveFirstEdit();
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "delta"], [session2]: ["keep"] },
        meta: {
            [session1]: {
                alpha: { note: "primary" },
            },
        },
    });

    // Next write adds `epsilon` (repeating `alpha` to prove no duplicates) and prunes orphaned `gamma` metadata.
    const afterReapply = await postTags({ ids: [session1], add: ["alpha", "epsilon"] });

    assert.equal(afterReapply.status, 200, afterReapply.text);
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "delta", "epsilon"], [session2]: ["keep"] },
        meta: {
            [session1]: {
                alpha: { note: "primary" },
            },
        },
    });

    // 7. Reopen/restart server: edited module reloads cleanly with full primary + sidecar state intact.
    await stop();
    await start();
    assert.equal(info().edit?.state, "running");
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "delta", "epsilon"], [session2]: ["keep"] },
        meta: {
            [session1]: {
                alpha: { note: "primary" },
            },
        },
    });
    assert.equal(readFileSync(join(shipped, FILE), "utf8"), source, "installed source untouched");
});

test("incompatible same-version sidecar state is refused without damaging primary tags, and existing denials remain enforced", async () => {
    const runningRevision = info().edit!.revision!;
    const sidecarCode = buildSidecarEdit();

    // 1. Existing host denials remain enforced without changing the running edit or stored tags.
    const refusedEdits: readonly [string, RegExp][] = [
        [
            sidecarCode.replace(
                'kind: "x.session-tags.tags",\n    version: 1,',
                'kind: "x.session-tags.tags",\n    version: 2,',
            ),
            /could not read it after an Undo/,
        ],
        [
            sidecarCode.replace(
                'kind: "x.session-tags.tag-meta.v1",\n    version: 1,',
                'kind: "x.session-tags.tag-meta.v1",\n    version: 2,',
            ),
            /could not read it after an Undo/,
        ],
        [
            sidecarCode.replace('kind: "x.session-tags.tag-meta.v1"', 'kind: "pocket.sessions"'),
            /is not this module's/,
        ],
        [
            sidecarCode.replace('kind: "x.session-tags.tag-meta.v1"', 'kind: "x.other.meta"'),
            /is not this module's/,
        ],
        [sidecarCode.replace('{ access: "steer" }', '{ access: "view" }'), /can call POST tags/],
        [`${sidecarCode}\nexport const pip = true;\n`, /PiP gets its tools/],
        [`import "../../../src/server/app.ts";\n${sidecarCode}`, /not one of its own files/],
    ];

    for (const [bad, why] of refusedEdits) {
        assert.notEqual(bad, sidecarCode);
        writeDraft({ [FILE]: bad });
        await applyHot(why);
        assert.equal(info().edit?.revision, runningRevision);
        assert.deepEqual((await getTags()).body.tags, {
            [session1]: ["alpha", "delta", "epsilon"],
            [session2]: ["keep"],
        });
    }

    for (const locked of EDIT_LOCKED) {
        writeDraft({ [locked]: "export default () => {};\n" }, locked.replace(".ts", ""));
        assert.throws(() => app.moduleEdits.prepare(locked, "blocked"), { status: 403 });
    }

    // 2. Incompatible runtime state at the SAME Durable version (1):
    //    (a) unexpected newer schemaVersion, and (b) malformed same-version payload shape (`bySession: []`).
    const RawSidecar = defineDoc<{
        schemaVersion: number;
        bySession: Record<string, string> | string[];
    }>({
        kind: "x.session-tags.tag-meta.v1",
        version: 1,
        scope: "session",
        checkpointWhen: () => false,
        initial: () => ({ schemaVersion: 1, bySession: {} }),
    });

    // (a) Unexpected newer schemaVersion:
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RawSidecar);

        doc.schemaVersion = 99;
    }, BACKGROUND_CONTEXT);

    assert.equal((await getTags()).status, 409);
    assert.equal((await postTags({ ids: [session1], add: ["must-not-save"] })).status, 409);

    // (b) Malformed same-version payload shape (`schemaVersion: 1`, but `bySession` is an array):
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RawSidecar);

        doc.schemaVersion = 1;
        doc.bySession = ["bad"];
    }, BACKGROUND_CONTEXT);

    assert.equal((await getTags()).status, 409);
    assert.equal((await postTags({ ids: [session1], add: ["still-must-not-save"] })).status, 409);

    // 3. Pi Durable itself enforces persisted scope/history/fork semantics at runtime without damaging data.
    const ConvDoc = defineDoc<{ ok: boolean }>({
        kind: "x.session-tags.conv-check",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        checkpointWhen: () => false,
        initial: () => ({ ok: true }),
    });
    const WrongForkConvDoc = defineDoc<{ ok: boolean }>({
        kind: "x.session-tags.conv-check",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
        checkpointWhen: () => false,
        initial: () => ({ ok: true }),
    });

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(ConvDoc, session1);

        doc.ok = true;
    }, BACKGROUND_CONTEXT);

    await assert.rejects(
        () => app.harness.snapshot(WrongForkConvDoc, session1, BACKGROUND_CONTEXT),
        /does not match the supplied definition semantics/,
    );
    assert.deepEqual(await app.harness.snapshot(ConvDoc, session1, BACKGROUND_CONTEXT), {
        ok: true,
    });

    // 4. Use original restores installed `session-tags.ts`, which reads and writes authoritative primary tags cleanly.
    assert.equal(
        (await call(`api/extensions/${FILE}`, { edit: "original", revision: runningRevision }))
            .status,
        200,
    );
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "delta", "epsilon"], [session2]: ["keep"] },
    });
    assert.equal((await postTags({ ids: [session2], add: ["after-refusal"] })).status, 200);
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "delta", "epsilon"], [session2]: ["after-refusal", "keep"] },
    });

    // 5. Evolving to a brand-new additive versioned sidecar (`x.session-tags.tag-meta.v2`) works cleanly
    //    without touching the incompatible `.v1` sidecar or the authoritative primary tags.
    writeDraft({ [FILE]: buildSidecarEdit("x.session-tags.tag-meta.v2") });
    await approveFirstEdit();
    assert.deepEqual((await getTags()).body, {
        tags: { [session1]: ["alpha", "delta", "epsilon"], [session2]: ["after-refusal", "keep"] },
        meta: {},
    });
    assert.deepEqual(await app.harness.snapshot(RawSidecar, BACKGROUND_CONTEXT), {
        schemaVersion: 1,
        bySession: ["bad"],
    });
});

test("upstream update rebases untouched files and holds conflicting server edits", () => {
    const folder = join(root, "evolution-update");
    const builtIn = join(folder, "built-in");
    const store = join(folder, "edits");

    const write = (path: string, text: string) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
    };

    const open = () => {
        const instance = new ModuleEdits(store, builtIn, new ConfigStore(join(folder, "data")));

        instance.open();

        return instance;
    };

    const installedServer = 'const Tags = defineDoc({ kind: "x.tags.items", version: 1 });\n';
    const editedServer = `${installedServer}const Meta = defineDoc({ kind: "x.tags.meta.v1", version: 1 });\n`;

    write(join(builtIn, "tags.ts"), installedServer);
    write(join(builtIn, "tags", "index.js"), "// browser v1\n");
    write(join(store, "tags", "draft", "tags.ts"), editedServer);

    const first = open();
    const edit = first.prepare("tags.ts", "add sidecar");

    first.select("tags.ts", edit, {} as ModuleReach, "owner");
    first.settle();

    // Untouched file updated upstream -> edit rebases cleanly onto new files.
    write(join(builtIn, "tags", "index.js"), "// browser v2\n");
    const second = open();
    const rebased = second.running("tags.ts")!;

    second.settle();
    assert.notEqual(rebased.revision, edit.revision);
    assert.equal(
        readFileSync(join(rebased.directory, "tags", "index.js"), "utf8"),
        "// browser v2\n",
    );

    // Same file updated upstream -> edit is held and installed version runs instead.
    write(join(builtIn, "tags.ts"), `${installedServer}// upstream v2\n`);
    const third = open();

    third.settle();
    assert.equal(third.running("tags.ts"), undefined);
    assert.equal(third.info("tags.ts")?.state, "held");
    assert.match(third.info("tags.ts")!.error!, /changed tags\.ts too/);
});
