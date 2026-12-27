/**
 * Saved Widget Things: reusable, versioned HTML widgets with a stable global identity independent of any conversation
 * (Roam `pi.html-widgets.widget` parity). A Thing has an owner, a scope, explicit per-person grants, immutable HTML
 * versions, a shared revisioned JSON state, per-person ephemeral presence (`thing-hub.ts`), one-use signed frame
 * addresses, read-only public shares, error reports, and attributed sends into a conversation's transcript.
 *
 * All durable data lives in global Pi Durable documents (`docs.ts`): a commit creates, changes, or retires the index,
 * version body and state together. Every mutation re-reads the Thing and the caller's fresh role in its commit.
 */
import { createHash, randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { apply, assertValidOp, type Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Cursor, TaskId, Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import {
    ThingBodyDoc,
    ThingFrameTicketsDoc,
    ThingLiveGrantsDoc,
    ThingSharesDoc,
    ThingStateDoc,
    ThingsDoc,
    WidgetCallsDoc,
    type ThingError,
    type ThingErrorKind,
    type ThingFrameTicket,
    type ThingRecord,
    type ThingRole,
    type ThingScope,
    type ThingShare,
    type ThingVersionMeta,
} from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { type HubConnection, type PresencePerson, ThingHub, PRESENCE_MAX } from "./thing-hub.ts";
import { asksLive } from "./widget-live.ts";

const context = BACKGROUND_CONTEXT;

/** A version's HTML, in UTF-8 bytes. */
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
/** A Thing's shared state, as UTF-8 JSON. */
export const MAX_STATE_BYTES = 1024 * 1024;
/** Ops one state change carries. */
export const MAX_STATE_OPS = 4096;
/** Exact replacements one edit carries. */
export const MAX_EDITS = 100;
/** A widget send's JSON text, in UTF-16 code units. */
export const MAX_SEND_CHARS = 64 * 1024;
/** A widget send's JSON nesting depth. */
export const MAX_SEND_DEPTH = 32;
/** Things one server keeps. */
export const MAX_THINGS = 500;
/** Immutable versions one Thing keeps. */
export const MAX_VERSIONS = 500;
/** Public shares one Thing keeps. */
export const MAX_SHARES_PER_THING = 100;
/** Live one-use frame tickets at once. */
export const MAX_FRAME_TICKETS = 2000;
/** How long a signed frame address works. */
export const FRAME_TICKET_TTL_MS = 60_000;
/** Errors kept for a Thing's newest version, and the longest text of one. */
export const MAX_ERRORS = 20;
export const ERROR_MAX = 2000;
/** Share durations, in hours. */
export const SHARE_HOURS = [24, 168, 720] as const;

export type { ThingRole, ThingScope } from "./docs.ts";

const ROLE_RANK: Readonly<Record<ThingRole, number>> = {
    none: 0,
    viewer: 1,
    participant: 2,
    editor: 3,
    admin: 4,
};

const ROLE_NAMES: readonly ThingRole[] = ["none", "viewer", "participant", "editor", "admin"];

/** The caller's effective role on one Thing. */
export type ThingAccess = {
    role: ThingRole;
    source: "owner" | "grant" | "shared" | "session" | "none";
    capabilities: { read: boolean; write: boolean; admin: boolean };
};

/** A Thing's metadata as the API shows it, apart from its version list. */
export type ThingDetail = {
    id: string;
    kind: "html-widget";
    name: string;
    description?: string;
    ownerId: string;
    ownerName: string;
    scope: ThingScope;
    conversationId?: number;
    newestVersion: number;
    versionCount: number;
    errors?: ThingRecord["errors"];
    createdAt: number;
    updatedAt: number;
    revision: number;
};

export type ThingSummary = ThingDetail & {
    size: number;
    effectiveRole: ThingRole;
};

export type ThingGrantView = {
    personId: string;
    name: string;
    role: ThingRole;
    owner: boolean;
};

export type ThingShareView = {
    token: string;
    path: string;
    thingId: string;
    name: string;
    version: number | null;
    createdAt: number;
    expiresAt: number | null;
};

export type ThingVersionView = ThingVersionMeta & { html: string };

const THING_ID = /^thg_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[0-9a-f]{64}$/;
const SHARE_TOKEN = /^[0-9a-f]{32}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Whether `value` names a Thing id in its canonical form. */
export function isThingId(value: unknown): value is string {
    return typeof value === "string" && THING_ID.test(value);
}

/** A fresh Thing id: `thg_` followed by a UUIDv7. */
export function newThingId(): string {
    const bytes = randomBytes(16);
    const now = BigInt(Date.now());

    for (let index = 0; index < 6; index++) {
        bytes[index] = Number((now >> BigInt(8 * (5 - index))) & 0xffn);
    }

    bytes[6] = (bytes[6]! & 0x0f) | 0x70;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.toString("hex");

    return `thg_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sha256(value: string | Buffer): string {
    return createHash("sha256").update(value).digest("hex");
}

function checkedName(value: unknown): string {
    if (typeof value !== "string") {
        throw new HttpError(400, "A name is required");
    }

    const name = value.trim();

    if (name === "" || name.length > 80) {
        throw new HttpError(400, "A name is 1 to 80 characters");
    }

    if (CONTROL.test(name)) {
        throw new HttpError(400, "A name cannot contain control characters");
    }

    return name;
}

function checkedDescription(value: unknown): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "string") {
        throw new HttpError(400, "A description must be text");
    }

    const text = value.trim();

    if (text.length > 500) {
        throw new HttpError(400, "A description is 500 characters at most");
    }

    if (/[\u0000\u2028\u2029]/.test(text)) {
        throw new HttpError(400, "A description cannot contain control characters");
    }

    return text === "" ? undefined : text;
}

function checkedHtml(value: unknown): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new HttpError(400, "HTML is required");
    }

    if (value.includes("\u0000")) {
        throw new HttpError(400, "HTML cannot contain NUL");
    }

    if (Buffer.byteLength(value, "utf8") > MAX_HTML_BYTES) {
        throw new HttpError(413, "A widget version is limited to 2 MiB");
    }

    return value;
}

function checkedScope(value: unknown, fallback: ThingScope): ThingScope {
    if (value === undefined) {
        return fallback;
    }

    if (value !== "private" && value !== "shared" && value !== "session") {
        throw new HttpError(400, "scope must be private, shared, or session");
    }

    return value;
}

function checkedVersion(value: unknown, required = false): number | undefined {
    if (value === undefined || value === null) {
        if (required) {
            throw new HttpError(400, "A version is required");
        }

        return undefined;
    }

    const version =
        typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;

    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        throw new HttpError(400, "A version is a positive whole number");
    }

    return version;
}

function checkedRole(value: unknown): ThingRole {
    if (typeof value !== "string" || !(ROLE_NAMES as readonly string[]).includes(value)) {
        throw new HttpError(400, "role must be none, viewer, participant, editor, or admin");
    }

    return value as ThingRole;
}

type WidgetCall = {
    taskId: TaskId;
    callId: string;
    conversationId: ConversationId;
    commit<T>(change: (tx: Tx) => Promise<T>): Promise<T>;
};

type ThingEdit = { old: string; new: string };

function checkedEdits(value: unknown): ThingEdit[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_EDITS) {
        throw new HttpError(400, `edits must be a list of 1 to ${MAX_EDITS} replacements`);
    }

    return value.map((entry, index) => {
        if (typeof entry !== "object" || entry === null) {
            throw new HttpError(400, `Edit ${index + 1} must be { old, new }`);
        }

        const { old: before, new: after } = entry as { old?: unknown; new?: unknown };

        if (typeof before !== "string" || before.length === 0) {
            throw new HttpError(400, `Edit ${index + 1}: old must be non-empty text`);
        }

        if (typeof after !== "string") {
            throw new HttpError(400, `Edit ${index + 1}: new must be text`);
        }

        if (Buffer.byteLength(before, "utf8") > MAX_HTML_BYTES) {
            throw new HttpError(413, "An edit is limited to 2 MiB");
        }

        if (Buffer.byteLength(after, "utf8") > MAX_HTML_BYTES) {
            throw new HttpError(413, "An edit is limited to 2 MiB");
        }

        return { old: before, new: after };
    });
}

/** Applies exact, unique replacements in order to `html`; leaves nothing on refusal. */
export function applyThingEdits(html: string, edits: readonly ThingEdit[]): string {
    let next = html;

    for (const [index, edit] of edits.entries()) {
        const at = next.indexOf(edit.old);

        if (at < 0) {
            throw new HttpError(400, `Edit ${index + 1}: old was not found in the newest version`);
        }

        if (next.indexOf(edit.old, at + 1) >= 0) {
            throw new HttpError(
                400,
                `Edit ${index + 1}: old matches more than once; include more context`,
            );
        }

        next = next.slice(0, at) + edit.new + next.slice(at + edit.old.length);
    }

    if (next.length === 0) {
        throw new HttpError(400, "The edits would leave the widget empty");
    }

    if (Buffer.byteLength(next, "utf8") > MAX_HTML_BYTES) {
        throw new HttpError(413, "A widget version is limited to 2 MiB");
    }

    return next;
}

/** Validated Delta ops for one state change: no whole-root replace, and bounded count. */
export function checkedStateOps(value: unknown): Op[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_STATE_OPS) {
        throw new HttpError(400, `ops must be a list of 1 to ${MAX_STATE_OPS} operations`);
    }

    return value.map((op, index) => {
        try {
            assertValidOp(op);

            if (op[0] === "r") {
                throw new TypeError("a change cannot replace the whole state");
            }

            return op;
        } catch (error) {
            throw new HttpError(400, `Op ${index + 1}: ${describe(error)}`);
        }
    });
}

/** Validates a state value after ops: a JSON object of at most 1 MiB of UTF-8 JSON. */
function checkedStateValue(value: unknown): JsonValue {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new HttpError(400, "The widget state must remain a JSON object");
    }

    let text: string;

    try {
        const serialized = JSON.stringify(value);

        if (serialized === undefined) {
            throw new TypeError("not JSON");
        }

        text = serialized;
    } catch {
        throw new HttpError(400, "The widget state must be JSON");
    }

    if (Buffer.byteLength(text, "utf8") > MAX_STATE_BYTES) {
        throw new HttpError(413, "The widget state is limited to 1 MiB");
    }

    return JSON.parse(text) as JsonValue;
}

/** Depth of a JSON value (scalars 0), stopping past `MAX_SEND_DEPTH`. */
function jsonDepth(value: unknown): number {
    let deepest = 0;
    const stack: [unknown, number][] = [[value, 0]];

    while (stack.length > 0) {
        const [part, depth] = stack.pop()!;

        if (typeof part !== "object" || part === null) {
            continue;
        }

        deepest = Math.max(deepest, depth + 1);

        if (deepest > MAX_SEND_DEPTH) {
            return deepest;
        }

        for (const child of Array.isArray(part) ? part : Object.values(part)) {
            stack.push([child, depth + 1]);
        }
    }

    return deepest;
}

/** Compact JSON text of a widget send, checked for depth and size. */
export function checkedSendJson(text: string): string {
    let parsed: unknown;

    try {
        parsed = JSON.parse(text);
    } catch {
        throw new HttpError(400, "A widget send must be JSON");
    }

    if (jsonDepth(parsed) > MAX_SEND_DEPTH) {
        throw new HttpError(400, `A widget send nests at most ${MAX_SEND_DEPTH} deep`);
    }

    const compact = JSON.stringify(parsed);

    if (compact === undefined) {
        throw new HttpError(400, "A widget send must be JSON");
    }

    if (compact.length > MAX_SEND_CHARS) {
        throw new HttpError(
            413,
            `A widget send is limited to ${MAX_SEND_CHARS} characters of JSON`,
        );
    }

    return compact;
}

/** Validates presence JSON text or value: any JSON value of at most 4096 UTF-16 characters. */
function checkedPresence(value: unknown): JsonValue {
    let json: string;

    try {
        json = JSON.stringify(value === undefined ? null : value);
    } catch {
        throw new HttpError(400, "Presence must be JSON");
    }

    if (json === undefined) {
        throw new HttpError(400, "Presence must be JSON");
    }

    if (json.length > PRESENCE_MAX) {
        throw new HttpError(413, `Presence is limited to ${PRESENCE_MAX} characters of JSON`);
    }

    return JSON.parse(json) as JsonValue;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function conversationFrom(value: unknown): ConversationId {
    const number = typeof value === "string" ? Number(value) : value;

    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
        throw new HttpError(400, "conversationId must be a positive session id");
    }

    return number as unknown as ConversationId;
}

export class Things {
    readonly #app: PocketApp;
    readonly #hub: ThingHub;

    constructor(app: PocketApp, hub: ThingHub = new ThingHub(app)) {
        this.#app = app;
        this.#hub = hub;
    }

    /** The live presence/stream hub (also readable from the app). */
    get hub(): ThingHub {
        return this.#hub;
    }

    /** Whether `id` names a session that exists (or a subagent of one) and `user` may see it. */
    #seesConversation(user: User, id: ConversationId): boolean {
        return (
            this.#app.sessionMeta(this.#app.rootOf(id)) !== undefined && this.#app.canSee(user, id)
        );
    }

    /** The caller's effective role on `record`, evaluated with live user data. */
    #role(record: ThingRecord, user: User | undefined): ThingAccess {
        const none: ThingAccess = {
            role: "none",
            source: "none",
            capabilities: { read: false, write: false, admin: false },
        };

        if (user === undefined) {
            return none;
        }

        let role: ThingRole = "none";
        let source: ThingAccess["source"] = "none";

        const raise = (candidate: ThingRole, from: ThingAccess["source"]): void => {
            if (ROLE_RANK[candidate] > ROLE_RANK[role]) {
                role = candidate;
                source = from;
            }
        };

        if (record.ownerId === user.id) {
            raise("admin", "owner");
        }

        if (user.role === "owner") {
            raise("admin", "owner");
        }

        const granted = Object.hasOwn(record.grants, user.id) ? record.grants[user.id] : undefined;

        if (granted !== undefined && (ROLE_NAMES as readonly string[]).includes(granted)) {
            raise(granted, "grant");
        }

        if (record.scope === "shared") {
            raise("viewer", "shared");
        }

        if (
            record.scope === "session" &&
            record.conversationId !== undefined &&
            this.#seesConversation(user, record.conversationId as unknown as ConversationId)
        ) {
            raise("viewer", "session");
        }

        return {
            role,
            source,
            capabilities: {
                read: ROLE_RANK[role] >= ROLE_RANK.viewer,
                write: ROLE_RANK[role] >= ROLE_RANK.participant,
                admin: ROLE_RANK[role] >= ROLE_RANK.admin,
            },
        };
    }

    /** Throws 404 for hidden/missing, 403 for a visible Thing the caller may not change. */
    #require(
        record: ThingRecord | undefined,
        user: User | undefined,
        min: ThingAccess["role"],
    ): ThingAccess {
        if (record === undefined) {
            throw new HttpError(404, "No such thing");
        }

        const access = this.#role(record, user);

        if (ROLE_RANK[access.role] >= ROLE_RANK[min]) {
            return access;
        }

        if (access.role === "none") {
            throw new HttpError(404, "No such thing");
        }

        throw new HttpError(
            403,
            min === "admin"
                ? "Only an admin of this widget can do that."
                : "You can read this widget but not change it.",
        );
    }

    /** Re-reads the Thing and the fresh role inside a commit, then checks the required role. */
    async #inside(
        tx: Tx,
        thingId: string,
        userId: string | undefined,
        min: ThingAccess["role"],
    ): Promise<{ record: ThingRecord; user: User; access: ThingAccess }> {
        const doc = await tx.doc(ThingsDoc);
        const user = userId === undefined ? undefined : this.#app.config.userById(userId);
        const record = Object.hasOwn(doc.items, thingId) ? doc.items[thingId] : undefined;
        const access = this.#require(record, user, min);

        return { record: record!, user: user!, access };
    }

    #detail(record: ThingRecord): ThingDetail {
        const owner = this.#app.config.userById(record.ownerId);

        return {
            id: record.id,
            kind: record.kind,
            name: record.name,
            ...(record.description === undefined ? {} : { description: record.description }),
            ownerId: record.ownerId,
            ownerName: owner?.name ?? "Someone",
            scope: record.scope,
            ...(record.conversationId === undefined
                ? {}
                : { conversationId: record.conversationId }),
            newestVersion: record.newestVersion,
            versionCount: record.versions.length,
            ...(record.errors === undefined
                ? {}
                : {
                      errors: {
                          version: record.errors.version,
                          items: record.errors.items.map((each) => ({ ...each })),
                      },
                  }),
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            revision: record.revision,
        };
    }

    #snapshot(thingId: string): Promise<ThingRecord | undefined> {
        return this.#app.harness
            .snapshot(ThingsDoc, context)
            .then((doc) =>
                doc !== undefined && Object.hasOwn(doc.items, thingId)
                    ? doc.items[thingId]
                    : undefined,
            );
    }

    // Store only the tool's result, never a whole state snapshot. Publish once, after the commit.
    async #mutation<T extends JsonValue>(
        call: WidgetCall | undefined,
        user: User,
        change: (tx: Tx) => Promise<{ result: T; publish?: () => void }>,
    ): Promise<T> {
        const mutate = async (tx: Tx): Promise<{ result: T; publish?: () => void }> => {
            if (call === undefined) {
                return change(tx);
            }

            const saved = await tx.doc(WidgetCallsDoc, call.taskId);
            const key = "call:" + call.callId;
            const previous = saved.calls[key];

            if (
                !this.#app.steeringUser(call.conversationId, user.id) ||
                (previous !== undefined && previous.by !== user.id)
            ) {
                throw new HttpError(403, "You cannot steer this session.");
            }

            if (previous !== undefined) {
                return { result: JSON.parse(JSON.stringify(previous.result)) as T };
            }

            const changed = await change(tx);

            saved.calls[key] = { by: user.id, result: changed.result };

            return changed;
        };

        const changed =
            call === undefined
                ? await this.#app.harness.commit(mutate, context)
                : await call.commit(mutate);

        changed.publish?.();

        return changed.result;
    }

    async create(
        user: User,
        input: {
            name?: unknown;
            description?: unknown;
            html?: unknown;
            scope?: unknown;
            conversationId?: unknown;
        },
        call?: WidgetCall,
    ): Promise<{ thing: ThingDetail; version: ThingVersionMeta }> {
        const name = checkedName(input.name);
        const description = checkedDescription(input.description);
        const html = checkedHtml(input.html);
        const scope = checkedScope(input.scope, "private");
        const pinned = scope === "session" ? conversationFrom(input.conversationId) : undefined;
        const size = Buffer.byteLength(html, "utf8");
        const digest = sha256(html);

        return this.#mutation(call, user, async (tx) => {
            const fresh = this.#app.config.userById(user.id);

            if (fresh === undefined) {
                throw new HttpError(401, "Sign in first");
            }

            if (fresh.role === "viewer") {
                throw new HttpError(403, "You can view this server but not create widgets.");
            }

            if (pinned !== undefined && !this.#seesConversation(fresh, pinned)) {
                throw new HttpError(404, "No such session");
            }

            const doc = await tx.doc(ThingsDoc);

            if (call?.taskId !== undefined && call.callId !== undefined) {
                const replay = Object.values(doc.items).find(
                    (item) =>
                        item.ownerId === fresh.id &&
                        item.taskId === call.taskId &&
                        item.callId === call.callId,
                );

                if (replay !== undefined) {
                    return {
                        result: {
                            thing: this.#detail(replay),
                            version: { ...replay.versions[0]! },
                        },
                    };
                }
            }

            if (Object.keys(doc.items).length >= MAX_THINGS) {
                throw new HttpError(409, `This server keeps ${MAX_THINGS} widgets at most.`);
            }

            let id = newThingId();

            while (Object.hasOwn(doc.items, id)) {
                id = newThingId();
            }

            const now = this.#app.now();
            const version: ThingVersionMeta = {
                version: 1,
                size,
                sha256: digest,
                createdAt: now,
                by: fresh.id,
                ...(call?.taskId === undefined ? {} : { taskId: call.taskId }),
                ...(call?.callId === undefined ? {} : { callId: call.callId }),
            };
            const record: ThingRecord = {
                id,
                kind: "html-widget",
                name,
                ...(description === undefined ? {} : { description }),
                ownerId: fresh.id,
                scope,
                ...(pinned === undefined ? {} : { conversationId: Number(pinned) }),
                grants: {},
                versions: [version],
                newestVersion: 1,
                ...(call?.taskId === undefined ? {} : { taskId: call.taskId }),
                ...(call?.callId === undefined ? {} : { callId: call.callId }),
                createdAt: now,
                updatedAt: now,
                revision: 1,
            };

            doc.items[id] = record;

            const body = await tx.doc(ThingBodyDoc, `${id}@1`, { html });

            if (body.html !== html) {
                body.html = html;
            }

            await tx.doc(ThingStateDoc, id, { value: {}, revision: 0, updatedAt: now });

            return { result: { thing: this.#detail(record), version: { ...version } } };
        });
    }

    async list(
        user: User,
        query: {
            q?: string | null;
            kind?: string | null;
            scope?: string | null;
            owner?: string | null;
            cursor?: string | null;
            limit?: number;
        },
    ): Promise<{ items: ThingSummary[]; nextCursor: string | null }> {
        const q = (query.q ?? "").trim().toLowerCase().slice(0, 200);
        const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 50)));
        const offset = Math.max(0, Math.trunc(Number(query.cursor ?? 0)) || 0);
        const doc = await this.#app.harness.snapshot(ThingsDoc, context);
        const fresh = this.#app.config.userById(user.id);

        if (fresh === undefined) {
            throw new HttpError(401, "Sign in first");
        }

        const items: ThingSummary[] = [];

        for (const record of Object.values(doc?.items ?? {})) {
            const access = this.#role(record, fresh);

            if (!access.capabilities.read) {
                continue;
            }

            if (query.kind !== undefined && query.kind !== null && query.kind !== record.kind) {
                continue;
            }

            if (query.scope !== undefined && query.scope !== null && query.scope !== record.scope) {
                continue;
            }

            if (
                query.owner !== undefined &&
                query.owner !== null &&
                query.owner !== record.ownerId
            ) {
                continue;
            }

            if (q !== "") {
                const haystack =
                    `${record.name}\n${record.description ?? ""}\n${record.id}`.toLowerCase();

                if (!haystack.includes(q)) {
                    continue;
                }
            }

            const detail = this.#detail(record);

            items.push({
                ...detail,
                size: record.versions.at(-1)?.size ?? 0,
                effectiveRole: access.role,
            });
        }

        items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
        const page = items.slice(offset, offset + limit);
        const next = offset + limit < items.length ? String(offset + limit) : null;

        return { items: page, nextCursor: next };
    }

    async get(
        user: User,
        thingId: string,
        options: { html?: boolean } = {},
    ): Promise<{
        thing: ThingDetail;
        access: ThingAccess;
        versions: ThingVersionMeta[];
        newest: ThingVersionMeta;
        latestHtml?: string;
    }> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);
        const access = this.#require(record, fresh, "viewer");
        const newest = record!.versions.at(-1)!;
        let latestHtml: string | undefined;

        if (options.html === true) {
            const body = await this.#app.harness.snapshot(
                ThingBodyDoc,
                `${thingId}@${newest.version}`,
                context,
            );

            latestHtml = body?.html ?? "";
        }

        return {
            thing: this.#detail(record!),
            access,
            versions: record!.versions,
            newest,
            ...(latestHtml === undefined ? {} : { latestHtml }),
        };
    }

    async update(
        user: User,
        thingId: string,
        patch: {
            name?: unknown;
            description?: unknown;
            scope?: unknown;
            conversationId?: unknown;
            expectedRevision?: unknown;
        },
    ): Promise<ThingDetail> {
        const name = patch.name === undefined ? undefined : checkedName(patch.name);
        const description =
            patch.description === undefined ? undefined : checkedDescription(patch.description);
        const expectedRevision =
            patch.expectedRevision === undefined ? undefined : Number(patch.expectedRevision);

        if (
            expectedRevision !== undefined &&
            (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
        ) {
            throw new HttpError(400, "expectedRevision must be a positive whole number");
        }

        const detail = await this.#app.harness.commit(async (tx) => {
            const { record: found, user: fresh } = await this.#inside(
                tx,
                thingId,
                user.id,
                "admin",
            );

            if (expectedRevision !== undefined && found.revision !== expectedRevision) {
                throw new HttpError(409, `The widget changed (now revision ${found.revision})`);
            }

            if (name !== undefined) {
                found.name = name;
            }

            if (patch.description !== undefined) {
                if (description === undefined) {
                    delete found.description;
                } else {
                    found.description = description;
                }
            }

            if (patch.scope !== undefined) {
                const scope = checkedScope(patch.scope, found.scope);
                let conversationId = found.conversationId;

                if (scope === "session") {
                    const wanted =
                        patch.conversationId === undefined
                            ? conversationId
                            : conversationFrom(patch.conversationId);

                    if (wanted === undefined) {
                        throw new HttpError(
                            400,
                            "scope session needs a conversationId the caller can see",
                        );
                    }

                    if (!this.#seesConversation(fresh, wanted as unknown as ConversationId)) {
                        throw new HttpError(404, "No such session");
                    }

                    conversationId = Number(wanted);
                } else {
                    conversationId = undefined;
                }

                found.scope = scope;

                if (conversationId === undefined) {
                    delete found.conversationId;
                } else {
                    found.conversationId = conversationId;
                }
            } else if (patch.conversationId !== undefined && found.scope === "session") {
                const wanted = conversationFrom(patch.conversationId);

                if (!this.#seesConversation(fresh, wanted)) {
                    throw new HttpError(404, "No such session");
                }

                found.conversationId = Number(wanted);
            }

            found.revision += 1;
            found.updatedAt = this.#app.now();

            return this.#detail(found);
        }, context);

        this.#publishThing(thingId);

        return detail;
    }

    async remove(user: User, thingId: string): Promise<{ versions: number }> {
        const versions = await this.#app.harness.commit(async (tx) => {
            const { record } = await this.#inside(tx, thingId, user.id, "admin");
            const doc = await tx.doc(ThingsDoc);
            const count = record.versions.length;

            delete doc.items[thingId];

            for (const version of record.versions) {
                await tx.retireDoc(ThingBodyDoc, `${thingId}@${version.version}`);
            }

            await tx.retireDoc(ThingStateDoc, thingId);

            const shares = await tx.doc(ThingSharesDoc);

            for (const [token, share] of Object.entries(shares.items)) {
                if (share.thingId === thingId) {
                    delete shares.items[token];
                }
            }

            const tickets = await tx.doc(ThingFrameTicketsDoc);

            for (const [hash, ticket] of Object.entries(tickets.items)) {
                if (ticket.thingId === thingId) {
                    delete tickets.items[hash];
                }
            }

            const { items: grants } = await tx.doc(ThingLiveGrantsDoc);

            for (const [key, grant] of Object.entries(grants)) {
                if (grant.thingId === thingId) {
                    delete grants[key];
                }
            }

            return count;
        }, context);

        this.#hub.deleted(thingId);

        return { versions };
    }

    async listGrants(user: User, thingId: string): Promise<ThingGrantView[]> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "admin");
        const items: ThingGrantView[] = [
            {
                personId: record!.ownerId,
                name: this.#app.config.userById(record!.ownerId)?.name ?? "Someone",
                role: "admin",
                owner: true,
            },
        ];

        for (const [personId, role] of Object.entries(record!.grants)) {
            const person = this.#app.config.userById(personId);

            if (person === undefined) {
                continue;
            }

            items.push({ personId, name: person.name, role, owner: false });
        }

        return items;
    }

    async setGrant(
        user: User,
        thingId: string,
        personId: string,
        rawRole: unknown,
    ): Promise<{ grant: ThingGrantView }> {
        const role = checkedRole(rawRole);

        if (this.#app.config.userById(personId) === undefined) {
            throw new HttpError(404, "No such person");
        }

        const saved = await this.#app.harness.commit(async (tx) => {
            const { record } = await this.#inside(tx, thingId, user.id, "admin");
            const person = this.#app.config.userById(personId);

            if (person === undefined) {
                throw new HttpError(404, "No such person");
            }

            if (personId === record.ownerId || person.role === "owner") {
                throw new HttpError(409, "The owner already has full access");
            }

            if (role === "none") {
                delete record.grants[personId];
            } else {
                record.grants[personId] = role;
            }

            record.revision += 1;
            record.updatedAt = this.#app.now();

            return role;
        }, context);

        this.#publishThing(thingId);

        return {
            grant: {
                personId,
                name: this.#app.config.userById(personId)?.name ?? "Someone",
                role: saved,
                owner: false,
            },
        };
    }

    async removeGrant(
        user: User,
        thingId: string,
        personId: string,
    ): Promise<{ removed: boolean }> {
        const removed = await this.#app.harness.commit(async (tx) => {
            const { record } = await this.#inside(tx, thingId, user.id, "admin");

            if (!Object.hasOwn(record.grants, personId)) {
                return false;
            }

            delete record.grants[personId];
            record.revision += 1;
            record.updatedAt = this.#app.now();

            return true;
        }, context);

        this.#publishThing(thingId);

        return { removed };
    }

    async listVersions(user: User, thingId: string): Promise<ThingVersionMeta[]> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "viewer");

        return record!.versions;
    }

    async readVersion(
        user: User,
        thingId: string,
        rawVersion?: unknown,
    ): Promise<ThingVersionView> {
        const requested = checkedVersion(rawVersion);
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "viewer");
        const version = requested ?? record!.newestVersion;
        const meta = record!.versions.find((each) => each.version === version);

        if (meta === undefined) {
            throw new HttpError(404, "No such version");
        }

        const body = await this.#app.harness.snapshot(
            ThingBodyDoc,
            `${thingId}@${version}`,
            context,
        );

        if (body === undefined) {
            throw new HttpError(404, "No such version");
        }

        return { ...meta, html: body.html };
    }

    async writeVersion(
        user: User,
        thingId: string,
        input: { html?: unknown; edits?: unknown; expectedVersion?: unknown },
        call?: WidgetCall,
    ): Promise<ThingVersionMeta> {
        const hasHtml = input.html !== undefined;
        const hasEdits = input.edits !== undefined;

        if (hasHtml === hasEdits) {
            throw new HttpError(400, "Give exactly one of html or edits");
        }

        const html = hasHtml ? checkedHtml(input.html) : undefined;
        const edits = hasEdits ? checkedEdits(input.edits) : undefined;
        const expectedVersion =
            input.expectedVersion === undefined || input.expectedVersion === null
                ? undefined
                : checkedVersion(input.expectedVersion, true);

        return this.#mutation(call, user, async (tx) => {
            const { record, user: fresh } = await this.#inside(tx, thingId, user.id, "participant");

            if (call?.taskId !== undefined && call.callId !== undefined) {
                const replay = record.versions.find(
                    (version) => version.taskId === call.taskId && version.callId === call.callId,
                );

                if (replay !== undefined) {
                    return { result: { ...replay } };
                }
            }

            if (record.versions.length >= MAX_VERSIONS) {
                throw new HttpError(409, `One widget keeps ${MAX_VERSIONS} versions at most.`);
            }

            const newest = record.versions.at(-1);

            if (newest === undefined) {
                throw new HttpError(404, "No such thing");
            }

            if (expectedVersion !== undefined && expectedVersion !== newest.version) {
                throw new HttpError(
                    409,
                    `The widget changed (newest version is ${newest.version})`,
                );
            }

            let content: string;

            if (html !== undefined) {
                content = html;
            } else {
                const body = await tx.doc(ThingBodyDoc, `${thingId}@${newest.version}`, {
                    html: "",
                });

                if (body.html === "") {
                    throw new HttpError(500, "The widget's newest version is missing");
                }

                content = applyThingEdits(body.html, edits!);
            }

            const now = this.#app.now();
            const next = newest.version + 1;
            const meta: ThingVersionMeta = {
                version: next,
                size: Buffer.byteLength(content, "utf8"),
                sha256: sha256(content),
                createdAt: now,
                by: fresh.id,
                ...(call?.taskId === undefined ? {} : { taskId: call.taskId }),
                ...(call?.callId === undefined ? {} : { callId: call.callId }),
            };

            record.versions.push(meta);
            record.newestVersion = next;
            const hadErrors = record.errors !== undefined;

            delete record.errors;
            record.revision += 1;
            record.updatedAt = now;

            const body = await tx.doc(ThingBodyDoc, `${thingId}@${next}`, { html: content });

            if (body.html !== content) {
                body.html = content;
            }

            const thingRevision = record.revision;

            return {
                result: { ...meta },
                publish: () => {
                    this.#hub.publishVersion(thingId, {
                        version: meta,
                        newestVersion: next,
                        updatedAt: now,
                        thingRevision,
                    });

                    if (hadErrors) {
                        this.#hub.publishErrors(thingId, null);
                    }
                },
            };
        });
    }

    #shareView(token: string, share: ThingShare, name: string): ThingShareView {
        return {
            token,
            path: `/widget/share/${token}`,
            thingId: share.thingId,
            name,
            version: share.version ?? null,
            createdAt: share.createdAt,
            expiresAt: share.expiresAt ?? null,
        };
    }

    async listShares(user: User, thingId: string): Promise<ThingShareView[]> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "admin");
        const doc = await this.#app.harness.snapshot(ThingSharesDoc, context);
        const now = this.#app.now();

        return Object.entries(doc?.items ?? {})
            .filter(([, share]) => share.thingId === thingId && (share.expiresAt ?? Infinity) > now)
            .map(([token, share]) => this.#shareView(token, share, record!.name))
            .sort((a, b) => b.createdAt - a.createdAt);
    }

    async createShare(
        user: User,
        thingId: string,
        input: { version?: unknown; hours?: unknown },
    ): Promise<ThingShareView> {
        const pinned = checkedVersion(input.version);
        let hours: number | undefined;

        if (input.hours !== undefined && input.hours !== null) {
            hours = SHARE_HOURS.find((each) => each === input.hours);

            if (hours === undefined) {
                throw new HttpError(
                    400,
                    "A share lasts 24, 168, or 720 hours, or until you end it",
                );
            }
        }

        const now = this.#app.now();
        const expiresAt = hours === undefined ? undefined : now + hours * 60 * 60 * 1000;
        const token = randomBytes(16).toString("hex");
        const made = await this.#app.harness.commit(async (tx) => {
            const { record, user: fresh } = await this.#inside(tx, thingId, user.id, "admin");

            if (pinned !== undefined && !record.versions.some((each) => each.version === pinned)) {
                throw new HttpError(404, "No such version");
            }

            const doc = await tx.doc(ThingSharesDoc);
            const things = (await tx.doc(ThingsDoc)).items;

            for (const [old, share] of Object.entries(doc.items)) {
                if (
                    (share.expiresAt !== undefined && share.expiresAt <= now) ||
                    !Object.hasOwn(things, share.thingId)
                ) {
                    delete doc.items[old];
                }
            }

            const mine = Object.values(doc.items).filter((share) => share.thingId === thingId);

            if (mine.length >= MAX_SHARES_PER_THING) {
                throw new HttpError(
                    409,
                    `One widget keeps ${MAX_SHARES_PER_THING} shares at most.`,
                );
            }

            const share: ThingShare = {
                thingId,
                ...(pinned === undefined ? {} : { version: pinned }),
                by: fresh.id,
                createdAt: now,
                ...(expiresAt === undefined ? {} : { expiresAt }),
            };

            doc.items[token] = share;

            return { share, name: record.name };
        }, context);

        return this.#shareView(token, made.share, made.name);
    }

    async revokeShare(user: User, thingId: string, token: string): Promise<void> {
        if (typeof token !== "string" || !SHARE_TOKEN.test(token)) {
            throw new HttpError(404, "No such share");
        }

        await this.#app.harness.commit(async (tx) => {
            await this.#inside(tx, thingId, user.id, "admin");
            const doc = await tx.doc(ThingSharesDoc);

            if (!Object.hasOwn(doc.items, token) || doc.items[token]!.thingId !== thingId) {
                throw new HttpError(404, "No such share");
            }

            delete doc.items[token];
        }, context);
    }

    async openShare(
        token: string,
    ): Promise<{ name: string; version: number; html: string } | undefined> {
        if (typeof token !== "string" || !SHARE_TOKEN.test(token)) {
            return undefined;
        }

        const doc = await this.#app.harness.snapshot(ThingSharesDoc, context);
        const share =
            doc !== undefined && Object.hasOwn(doc.items, token) ? doc.items[token] : undefined;

        if (
            share === undefined ||
            (share.expiresAt !== undefined && share.expiresAt <= this.#app.now())
        ) {
            return undefined;
        }

        const record = await this.#snapshot(share.thingId);

        if (record === undefined) {
            return undefined;
        }

        const version = share.version ?? record.newestVersion;
        const meta = record.versions.find((each) => each.version === version);

        if (meta === undefined) {
            return undefined;
        }

        const body = await this.#app.harness.snapshot(
            ThingBodyDoc,
            `${share.thingId}@${version}`,
            context,
        );

        if (body === undefined) {
            return undefined;
        }

        return { name: record.name, version, html: body.html };
    }

    async frameTicket(
        user: User,
        thingId: string,
        rawVersion?: unknown,
    ): Promise<{ version: number; url: string; expiresAt: number; live?: string }> {
        const requested = checkedVersion(rawVersion);
        const now = this.#app.now();
        const expiresAt = now + FRAME_TICKET_TTL_MS;
        const token = randomBytes(32).toString("hex");
        const hash = sha256(token);

        const { version, sha256: page } = await this.#app.harness.commit(async (tx) => {
            const { record, user: fresh } = await this.#inside(tx, thingId, user.id, "viewer");
            const shown = requested ?? record.newestVersion;
            const meta = record.versions.find((each) => each.version === shown);

            if (meta === undefined) {
                throw new HttpError(404, "No such version");
            }

            const doc = await tx.doc(ThingFrameTicketsDoc);

            for (const [old, ticket] of Object.entries(doc.items)) {
                if (ticket.expiresAt <= now) {
                    delete doc.items[old];
                }
            }

            if (Object.keys(doc.items).length >= MAX_FRAME_TICKETS) {
                throw new HttpError(429, "Too many open widget frames: try again in a moment");
            }

            const ticket: ThingFrameTicket = {
                thingId,
                version: shown,
                userId: fresh.id,
                createdAt: now,
                expiresAt,
            };

            doc.items[hash] = ticket;

            return { version: shown, sha256: meta.sha256 };
        }, context);

        return {
            version,
            url: `/widget/frame/${thingId}/${version}?t=${token}`,
            expiresAt,
            ...((await this.#asksLive(thingId, version)) ? { live: page } : {}),
        };
    }

    /**
     * Consumes one signed frame ticket atomically and returns what it shows, rechecking live access outside the
     * commit. A consumed, expired, or unknown ticket never works again, including after a restart.
     */
    async consumeFrame(
        rawThingId: unknown,
        rawVersion: unknown,
        token: unknown,
    ): Promise<{
        thingId: string;
        version: number;
        name: string;
        html: string;
        meta: ThingVersionMeta;
    }> {
        if (!isThingId(rawThingId)) {
            throw new HttpError(400, "Bad widget id");
        }

        const version = checkedVersion(rawVersion, true)!;

        if (typeof token !== "string" || !TOKEN.test(token)) {
            throw new HttpError(403, "This widget frame address is not valid");
        }

        const thingId = rawThingId;
        const hash = sha256(token);
        const now = this.#app.now();
        const taken = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(ThingFrameTicketsDoc);
            const ticket = Object.hasOwn(doc.items, hash) ? doc.items[hash] : undefined;

            if (ticket === undefined) {
                return { status: 410 as const };
            }

            if (ticket.expiresAt <= now) {
                delete doc.items[hash];

                return { status: 410 as const };
            }

            if (ticket.thingId !== thingId || ticket.version !== version) {
                return { status: 403 as const };
            }

            delete doc.items[hash];

            return { status: 200 as const, ticket: { ...ticket } };
        }, context);

        if (taken.status !== 200) {
            throw new HttpError(
                taken.status,
                taken.status === 410
                    ? "The widget frame address has expired"
                    : "This widget frame address is not valid",
            );
        }

        const record = await this.#snapshot(thingId);

        if (record === undefined) {
            throw new HttpError(404, "No such thing");
        }

        const meta = record.versions.find((each) => each.version === version);

        if (meta === undefined) {
            throw new HttpError(404, "No such version");
        }

        const person = this.#app.config.userById(taken.ticket.userId);
        const access = this.#role(record, person);

        if (!access.capabilities.read) {
            throw new HttpError(403, "You can no longer open this widget");
        }

        const body = await this.#app.harness.snapshot(
            ThingBodyDoc,
            `${thingId}@${version}`,
            context,
        );

        if (body === undefined) {
            throw new HttpError(404, "No such version");
        }

        return { thingId, version, name: record.name, html: body.html, meta };
    }

    async getState(user: User, thingId: string): Promise<{ value: JsonValue; revision: number }> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "viewer");
        const state = await this.#app.harness.snapshot(ThingStateDoc, thingId, context);

        return state === undefined
            ? { value: {}, revision: 0 }
            : { value: state.value, revision: state.revision };
    }

    async changeState(
        user: User,
        thingId: string,
        input: { ops?: unknown; expectedRevision?: unknown; requestId?: unknown },
        call?: WidgetCall,
    ): Promise<{ revision: number; value?: JsonValue }> {
        const ops = checkedStateOps(input.ops);
        const expected =
            input.expectedRevision === undefined || input.expectedRevision === null
                ? undefined
                : Number(input.expectedRevision);

        if (!Number.isSafeInteger(expected) && expected !== undefined) {
            throw new HttpError(400, "expectedRevision must be a whole number");
        }

        const requestId =
            input.requestId === undefined || input.requestId === null
                ? undefined
                : typeof input.requestId === "string" &&
                    input.requestId.length >= 1 &&
                    input.requestId.length <= 200
                  ? input.requestId
                  : (() => {
                        throw new HttpError(400, "requestId is 1 to 200 characters");
                    })();

        return this.#mutation(call, user, async (tx) => {
            const { user: fresh } = await this.#inside(tx, thingId, user.id, "viewer");
            const now = this.#app.now();
            const state = await tx.doc(ThingStateDoc, thingId, {
                value: {},
                revision: 0,
                updatedAt: now,
            });

            if (expected !== undefined && state.revision !== expected) {
                throw new HttpError(409, `The state changed (now revision ${state.revision})`);
            }

            let next: unknown;

            try {
                const current = JSON.parse(JSON.stringify(state.value)) as JsonValue;

                // Chord may insert an op payload by reference, then mutate it in a later op.
                next = apply(current, structuredClone(ops));
            } catch (error) {
                throw new HttpError(400, `The state change does not apply: ${describe(error)}`);
            }

            const value = checkedStateValue(next);
            const revision = state.revision + 1;

            state.value = value;
            state.revision = revision;
            state.updatedAt = now;

            return {
                result: { revision, ...(call === undefined ? { value } : {}) },
                publish: () =>
                    this.#hub.publishState(thingId, {
                        revision,
                        value,
                        ops,
                        by: { id: fresh.id, name: fresh.name },
                        ...(requestId === undefined ? {} : { requestId }),
                    }),
            };
        });
    }

    #plainErrors(
        errors: ThingRecord["errors"] | undefined,
    ): { version: number; items: ThingError[] } | null {
        return errors === undefined
            ? null
            : { version: errors.version, items: errors.items.map((each) => ({ ...each })) };
    }

    /** Whether the page of this version may ask for live data: it runs offline then, and shares nothing. */
    async #asksLive(thingId: string, version: number): Promise<boolean> {
        const body = await this.#app.harness.snapshot(
            ThingBodyDoc,
            `${thingId}@${version}`,
            context,
        );

        return body !== undefined && asksLive(body.html);
    }

    async reportErrors(
        user: User,
        thingId: string,
        input: { version?: unknown; errors?: unknown },
    ): Promise<{ kept: number; errors: ThingRecord["errors"] | null }> {
        const version = checkedVersion(input.version, true)!;

        if (!Array.isArray(input.errors) || input.errors.length > 100) {
            throw new HttpError(400, "errors must be a list of at most 100 reports");
        }

        const reports = input.errors.map((entry, index) => {
            if (!isObject(entry)) {
                throw new HttpError(400, `Error ${index + 1} must be an object`);
            }

            const kind = entry.kind;

            if (kind !== "console" && kind !== "uncaught" && kind !== "blocked") {
                throw new HttpError(
                    400,
                    `Error ${index + 1}: kind must be console, uncaught, or blocked`,
                );
            }

            if (typeof entry.text !== "string") {
                throw new HttpError(400, `Error ${index + 1}: text must be a string`);
            }

            return { kind: kind as ThingErrorKind, text: entry.text.slice(0, ERROR_MAX) };
        });

        // An error can hold what the page read, and everyone with the widget reads the errors.
        const offline = await this.#asksLive(thingId, version);

        const changed = await this.#app.harness.commit(async (tx) => {
            const {
                record,
                user: fresh,
                access,
            } = await this.#inside(tx, thingId, user.id, "viewer");

            if (offline || record.newestVersion !== version) {
                return { added: 0, errors: this.#plainErrors(record.errors) };
            }

            const known = record.errors?.version === version ? record.errors.items : [];
            const seen = new Set(known.map((each) => each.text));
            const items: ThingError[] = [...known];
            const now = this.#app.now();
            let added = 0;

            for (const report of reports) {
                if (items.length >= MAX_ERRORS) {
                    break;
                }

                if (seen.has(report.text)) {
                    continue;
                }

                seen.add(report.text);
                items.push({
                    kind: report.kind,
                    text: report.text,
                    at: now,
                    by: fresh.id,
                    name: fresh.name,
                    writes: access.capabilities.write,
                });
                added += 1;
            }

            if (added === 0) {
                return { added: 0, errors: this.#plainErrors(record.errors) };
            }

            record.errors = { version, items };
            record.revision += 1;
            record.updatedAt = now;

            return { added, errors: this.#plainErrors(record.errors) };
        }, context);

        if (changed.added > 0) {
            this.#hub.publishErrors(thingId, changed.errors);
        }

        return { kept: changed.added, errors: changed.errors };
    }

    async send(
        user: User,
        thingId: string,
        input: {
            conversationId?: unknown;
            version?: unknown;
            requestId?: unknown;
            json?: unknown;
            value?: unknown;
        },
    ): Promise<{ submissionId: number; requestId: string; entryId?: number }> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "viewer");
        const version = checkedVersion(input.version, true)!;

        if (!record!.versions.some((each) => each.version === version)) {
            throw new HttpError(404, "No such version");
        }

        const hasJson = input.json !== undefined;
        const hasValue = input.value !== undefined;

        if (hasJson === hasValue) {
            throw new HttpError(400, "Give exactly one of json or value");
        }

        let compact: string;

        if (hasJson) {
            if (typeof input.json !== "string") {
                throw new HttpError(400, "json must be JSON text");
            }

            compact = checkedSendJson(input.json);
        } else {
            let text: string | undefined;

            try {
                text = JSON.stringify(input.value);
            } catch {
                text = undefined;
            }

            if (text === undefined) {
                throw new HttpError(400, "The value must be JSON");
            }

            compact = checkedSendJson(text);
        }

        if (
            typeof input.requestId !== "string" ||
            input.requestId.length < 1 ||
            input.requestId.length > 200
        ) {
            throw new HttpError(400, "requestId is 1 to 200 characters");
        }

        const conversation = conversationFrom(input.conversationId);

        if (fresh === undefined || !this.#seesConversation(fresh, conversation)) {
            throw new HttpError(404, "This session is not shared with you.");
        }

        if (this.#app.steeringUser(conversation, fresh.id) === undefined) {
            throw new HttpError(403, "You can view this session but not send to Pi.");
        }

        const sent = await this.#app.commands.sendWidget(
            conversation,
            fresh,
            {
                thing: record!.id,
                name: record!.name,
                version,
                json: compact,
                requestId: input.requestId,
            },
            async (tx) => {
                const current = await this.#inside(tx, thingId, user.id, "viewer");

                if (!current.record.versions.some((each) => each.version === version)) {
                    throw new HttpError(404, "No such version");
                }

                if (current.record.name !== record!.name) {
                    throw new HttpError(409, "The widget was renamed. Confirm the message again.");
                }

                if (
                    !this.#seesConversation(current.user, conversation) ||
                    !this.#app.steeringUser(conversation, current.user.id)
                ) {
                    throw new HttpError(403, "You cannot send to this session.");
                }
            },
        );

        return sent;
    }

    async people(user: User, thingId: string): Promise<PresencePerson[]> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "viewer");

        return this.#hub.people(thingId);
    }

    async setPresence(user: User, thingId: string, rawValue: unknown): Promise<void> {
        const fresh = this.#app.config.userById(user.id);
        const record = await this.#snapshot(thingId);

        this.#require(record, fresh, "viewer");
        const value = checkedPresence(rawValue);

        this.#hub.setPresence(thingId, fresh!, value);
    }

    // The coordinator replaces this immutable snapshot synchronously, before any queued frame can drain.
    #records: Record<string, ThingRecord> = {};

    indexCommitted(items: Record<string, ThingRecord> | undefined): void {
        this.#records = items ?? {};
    }

    liveAccess(
        thingId: string,
        userId: string,
    ): { user: User; record: ThingRecord; access: ThingAccess } | undefined {
        const user = this.#app.config.userById(userId);

        if (user === undefined) {
            return undefined;
        }

        const record = this.#records[thingId];

        if (record === undefined) {
            return undefined;
        }

        const access = this.#role(record, user);

        return access.capabilities.read ? { user, record, access } : undefined;
    }

    /** Opens one hub connection for a signed-in person's stream (after the HTTP route checked access). */
    addStream(
        thingId: string,
        user: User,
        role: ThingRole,
        connection: Omit<HubConnection, "id">,
    ): HubConnection {
        return this.#hub.add(thingId, user, role, connection);
    }

    /** Sends current metadata/access to every stream of a Thing; closes streams that lost read. */
    #publishThing(thingId: string): void {
        const record = this.#records[thingId];

        if (record === undefined) {
            this.#hub.deleted(thingId);

            return;
        }

        const detail = this.#detail(record);

        this.#hub.revalidate(thingId, (live) => {
            if (live === undefined) {
                return undefined;
            }

            const access = this.#role(record, live);

            return { role: access.role, thing: detail, access };
        });
    }

    /** Access changes take effect before the next event, even inside a commit listener. */
    revalidateAll(): void {
        for (const thingId of this.#hub.activeThings()) {
            this.#publishThing(thingId);
        }

        this.#app.widgetLive.recheck();
    }

    /**
     * One `widget` tool call, acting as the person Pi works for in `conversationId`. Every action checks that the
     * requester can still steer the conversation and applies the requester's Thing role.
     */
    async tool(
        conversationId: ConversationId,
        requesterId: string | undefined,
        action: string,
        args: Record<string, unknown>,
        call: WidgetCall,
    ): Promise<unknown> {
        const actor =
            requesterId === undefined
                ? undefined
                : this.#app.steeringUser(conversationId, requesterId);

        if (actor === undefined) {
            throw new Error(
                "No person who can steer this session is known for this call, so no widget can be read or changed.",
            );
        }

        switch (action) {
            case "make": {
                const scope = checkedScope(args.scope, "private");
                const pinned =
                    scope === "session"
                        ? args.conversationId === undefined || args.conversationId === null
                            ? conversationId
                            : conversationFrom(args.conversationId)
                        : undefined;
                const made = await this.create(
                    actor,
                    {
                        name: args.name,
                        description: args.description,
                        html: args.html,
                        scope,
                        ...(pinned === undefined ? {} : { conversationId: pinned }),
                    },
                    call,
                );

                return {
                    thing: made.thing.id,
                    version: made.version.version,
                    name: made.thing.name,
                };
            }

            case "write": {
                if (!isThingId(args.thing)) {
                    throw new Error("thing is a widget id (thg_...)");
                }

                const meta = await this.writeVersion(actor, args.thing, { html: args.html }, call);
                const name = (await this.#snapshot(args.thing))?.name;

                return { thing: args.thing, version: meta.version, name };
            }

            case "edit": {
                if (!isThingId(args.thing)) {
                    throw new Error("thing is a widget id (thg_...)");
                }

                const meta = await this.writeVersion(
                    actor,
                    args.thing,
                    { edits: args.edits },
                    call,
                );
                const name = (await this.#snapshot(args.thing))?.name;

                return { thing: args.thing, version: meta.version, name };
            }

            // Only names the widget: the person's app decides whether to show it, and never with the focus.
            case "open": {
                if (!isThingId(args.thing)) {
                    throw new Error("thing is a widget id (thg_...)");
                }

                const record = await this.#snapshot(args.thing);

                this.#require(record, this.#app.config.userById(actor.id), "viewer");

                return { thing: args.thing, version: record!.newestVersion, name: record!.name };
            }

            case "read": {
                if (!isThingId(args.thing)) {
                    throw new Error("thing is a widget id (thg_...)");
                }

                const fresh = this.#app.config.userById(actor.id);
                const record = await this.#snapshot(args.thing);

                this.#require(record, fresh, "viewer");
                const read = await this.readVersion(actor, args.thing, args.version);

                return {
                    thing: args.thing,
                    name: record!.name,
                    version: read.version,
                    newestVersion: record!.newestVersion,
                    html: read.html,
                };
            }

            case "state": {
                if (!isThingId(args.thing)) {
                    throw new Error("thing is a widget id (thg_...)");
                }

                return this.getState(actor, args.thing);
            }

            case "change_state": {
                if (!isThingId(args.thing)) {
                    throw new Error("thing is a widget id (thg_...)");
                }

                const changed = await this.changeState(
                    actor,
                    args.thing,
                    {
                        ops: args.ops,
                        expectedRevision: args.expectedRevision,
                    },
                    call,
                );

                return { revision: changed.revision };
            }

            case "errors": {
                if (!isThingId(args.thing)) {
                    throw new Error("thing is a widget id (thg_...)");
                }

                const fresh = this.#app.config.userById(actor.id);
                const record = await this.#snapshot(args.thing);

                this.#require(record, fresh, "viewer");

                return {
                    version: record!.newestVersion,
                    errors:
                        record!.errors?.version === record!.newestVersion
                            ? record!.errors.items
                            : [],
                };
            }

            case "list": {
                const listed = await this.list(actor, {
                    q: typeof args.q === "string" ? args.q : undefined,
                    limit: 100,
                });

                return {
                    items: listed.items.map((each) => ({
                        id: each.id,
                        name: each.name,
                        ...(each.description === undefined
                            ? {}
                            : { description: each.description }),
                        newestVersion: each.newestVersion,
                        updatedAt: each.updatedAt,
                        effectiveRole: each.effectiveRole,
                    })),
                };
            }

            default:
                throw new Error(
                    "action must be make, write, edit, open, read, state, change_state, errors, or list",
                );
        }
    }

    async #sweepOrphans(): Promise<void> {
        const storage = this.#app.durableStorage();

        if (!storage) {
            return;
        }

        for (const family of [ThingBodyDoc, ThingStateDoc]) {
            let cursor: Cursor | undefined;

            do {
                const page = await storage.scanDocuments(
                    { scope: { kind: "session" }, kind: family.definition.kind, at: "current" },
                    256,
                    cursor,
                    context,
                );
                const keys = page.items.flatMap(({ key }) => (key === undefined ? [] : [key]));

                const orphan = (key: string, items: Record<string, ThingRecord>) => {
                    if (family === ThingStateDoc) {
                        return !Object.hasOwn(items, key);
                    }

                    const id = key.slice(0, key.lastIndexOf("@"));
                    const version = key.slice(id.length + 1);

                    return (
                        !Object.hasOwn(items, id) ||
                        !items[id]!.versions.some((meta) => String(meta.version) === version)
                    );
                };

                const candidates = keys.filter((key) => orphan(key, this.#records));

                if (candidates.length > 0) {
                    await this.#app.harness.commit(async (tx) => {
                        const { items } = await tx.doc(ThingsDoc);

                        for (const key of candidates) {
                            if (orphan(key, items)) {
                                if (family === ThingStateDoc) {
                                    await tx.retireDoc(ThingStateDoc, key);
                                } else {
                                    await tx.retireDoc(ThingBodyDoc, key);
                                }
                            }
                        }
                    }, context);
                }

                cursor = page.next;
            } while (cursor !== undefined);
        }
    }

    /** Prunes expired frame tickets and shares (and any left for a Thing that no longer exists). */
    async sweep(): Promise<{ tickets: number; shares: number }> {
        await this.#sweepOrphans();

        return this.#app.harness.commit(async (tx) => {
            const now = this.#app.now();
            const things = (await tx.doc(ThingsDoc)).items;
            const tickets = await tx.doc(ThingFrameTicketsDoc);
            const shares = await tx.doc(ThingSharesDoc);
            let removedTickets = 0;
            let removedShares = 0;

            for (const [hash, ticket] of Object.entries(tickets.items)) {
                if (ticket.expiresAt <= now || !Object.hasOwn(things, ticket.thingId)) {
                    delete tickets.items[hash];
                    removedTickets += 1;
                }
            }

            for (const [token, share] of Object.entries(shares.items)) {
                const record = Object.hasOwn(things, share.thingId)
                    ? things[share.thingId]
                    : undefined;

                if (
                    (share.expiresAt !== undefined && share.expiresAt <= now) ||
                    record === undefined ||
                    (share.version !== undefined &&
                        !record.versions.some((each) => each.version === share.version))
                ) {
                    delete shares.items[token];
                    removedShares += 1;
                }
            }

            return { tickets: removedTickets, shares: removedShares };
        }, context);
    }
}
