/**
 * Track 5 contract: the Knots layer. A knot is a typed, shared object with a place, roles, and sharing; a knot type
 * declares one kind of knot. Types only. Owned by Track 5 after Day 0. Nothing here runs while the `universalKnots`
 * depth flag is off (`depth-flags.ts`). Legacy widgets (`things.ts`, `thg_` ids) stay as they are.
 */
import type { RecordField, ToolCallRef, WebRequest } from "pi-pocket";
import type { RecordValues, RecordWhere } from "./records-v2.ts";

/** `knt_<uuidv7>`; an adapted legacy widget keeps its `thg_<uuidv7>`. */
export type KnotId = string;
/** `<module>.<short>`, or `pocket.<short>` for built-ins. */
export type KnotTypeId = string;
export type KnotRole = "none" | "viewer" | "participant" | "editor" | "admin";
export type KnotSummary = Record<string, string | number | boolean>;
export type KnotCaller = WebRequest | ToolCallRef;

export interface KnotRef {
    readonly id: KnotId;
    readonly type: KnotTypeId;
}

export interface KnotEnvelope<S extends KnotSummary = KnotSummary> {
    readonly id: KnotId;
    readonly type: KnotTypeId;
    readonly schemaVersion: number;
    readonly name: string;
    readonly description?: string;
    readonly ownerId: string;
    readonly placeId?: string;
    readonly conversationId?: number;
    readonly archivedAt?: number;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly revision: number;
    readonly summary: Readonly<S>;
    /** The caller's live effective role and capabilities. */
    readonly access: {
        readonly role: KnotRole;
        readonly capabilities: readonly string[];
        readonly via: string;
    };
    /** False while the declaring extension is off or gone. */
    readonly available: boolean;
}

export interface KnotCapabilitySpec {
    readonly label: string;
    readonly atLeast: Exclude<KnotRole, "none">;
    /** Default `"all"`. */
    readonly for?: "people" | "agents" | "all";
    readonly implies?: readonly string[];
}

export interface KnotActionContext {
    /** The module's request or the running tool call; absent when the app's own route or sheet calls. */
    readonly request?: KnotCaller;
    /** Who acts: a person, or an agent for the people of a session. */
    readonly principal: "people" | "agents";
    readonly actorId: string;
    readonly role: KnotRole;
    readonly capabilities: ReadonlySet<string>;
    readonly knot: KnotEnvelope;
}

export interface KnotActionSpec<I = unknown, O = unknown> {
    readonly capability: string;
    readonly inputSchema?: Record<string, unknown>;
    readonly replay?: "safe" | "unsafe";
    handler(ctx: KnotActionContext, input: I): O | Promise<O>;
}

export type KnotStorage =
    | { readonly mode: "envelope" }
    | { readonly mode: "records"; readonly collection: string }
    | { readonly mode: "store" }
    | { readonly mode: "durable-state" };

export interface KnotTypeSpec<S extends KnotSummary = KnotSummary> {
    /** Short kebab-case name; the host makes it `<module>.<name>`. */
    readonly name: string;
    readonly schemaVersion: number;
    readonly title: string;
    readonly description: string;
    readonly icon?: string;
    readonly category: "content" | "configuration";
    /** True: at most 1 live knot of this type per place; the nearest ancestor wins. */
    readonly override?: boolean;
    /** Interfaces (`cap:<name>`) this knot type implements. */
    readonly interfaces?: readonly string[];
    /** Live presence and state (`/api/knots/:id/stream`). */
    readonly liveHub?: boolean;
    /** Up to 8 scalar summary fields, indexed on the envelope. */
    readonly summaryFields?: Readonly<Record<keyof S & string, RecordField>>;
    readonly make?: {
        readonly atLeast: Exclude<KnotRole, "none">;
        readonly for?: "people" | "agents" | "all";
    };
    readonly capabilities: Readonly<Record<string, KnotCapabilitySpec>>;
    readonly actions: Readonly<Record<string, KnotActionSpec>>;
    readonly storage: KnotStorage;
    readonly lifecycle?: {
        onCreate?(ctx: {
            knot: KnotEnvelope<S>;
            input: unknown;
            actorId: string;
        }): Promise<{ summary?: Partial<S> } | void>;
        /** Retried by a durable cleanup job. */
        onDelete?(ctx: { knotId: KnotId; type: KnotTypeId }): Promise<void>;
        onMove?(ctx: { knotId: KnotId; fromPlaceId?: string; toPlaceId?: string }): Promise<void>;
    };
}

export interface KnotInterfaceSpec {
    /** `cap:<kebab-name>`. */
    readonly capability: string;
    readonly version: string;
    readonly requiredCapabilities: readonly string[];
    readonly requiredActions: readonly string[];
}

export interface KnotTypeHandle<S extends KnotSummary = KnotSummary> {
    readonly type: KnotTypeId;
    updateSummary(request: KnotCaller, id: KnotId, summary: Partial<S>): Promise<KnotEnvelope<S>>;
}

export interface KnotQuery {
    readonly type?: KnotTypeId;
    readonly interface?: string;
    readonly placeId?: string;
    readonly includeAncestors?: boolean;
    readonly includeArchived?: boolean;
    readonly whereSummary?: RecordWhere<RecordValues>;
    readonly q?: string;
    readonly orderBy?: "updatedAt" | "createdAt" | "name";
    readonly direction?: "asc" | "desc";
    readonly limit?: number;
    readonly after?: string;
}

export interface KnotCreate {
    readonly type: KnotTypeId;
    readonly name: string;
    readonly description?: string;
    readonly placeId?: string;
    readonly conversationId?: number;
    readonly input?: unknown;
}

/** `web.knots` and `host.knots`: every call is checked against the caller's live role. */
export interface KnotsApi {
    query(
        request: KnotCaller,
        filter?: KnotQuery,
    ): Promise<{
        readonly items: readonly KnotEnvelope[];
        readonly next?: string;
        readonly revision: string;
    }>;
    get(
        request: KnotCaller,
        id: KnotId,
        options?: { readonly throughPlaceId?: string },
    ): Promise<KnotEnvelope>;
    create(request: KnotCaller, input: KnotCreate): Promise<KnotEnvelope>;
    invoke<O = unknown>(
        request: KnotCaller,
        id: KnotId,
        action: string,
        input?: unknown,
        options?: { readonly throughPlaceId?: string },
    ): Promise<O>;
    move(request: KnotCaller, id: KnotId, toPlaceId: string | null): Promise<KnotEnvelope>;
    archive(request: KnotCaller, id: KnotId, archived: boolean): Promise<KnotEnvelope>;
    remove(request: KnotCaller, id: KnotId): Promise<void>;
    setGrant(
        request: WebRequest,
        id: KnotId,
        target: { readonly userId: string } | { readonly groupId: string },
        role: KnotRole,
    ): Promise<KnotEnvelope>;
}
