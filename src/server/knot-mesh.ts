/**
 * The Knots API (`api/knots.ts`) behind `web.knots`, `host.knots`, `/api/knots/*`, and the agent's knot tools. Every call
 * names its actor by a request or a running tool call, never by a field: the host reads the live role first, and refuses
 * before a knot type's own code runs. A hidden knot and a missing one both answer 404. An agent acts with the lowest
 * role of the person who asked and of everyone else who sees the session. `app.ts` calls `createKnots` once at start,
 * only while the `universalKnots` depth flag is on.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { DurableIntentOp, OwnedStore, OwnedStoreTx } from "./api/owned-store.ts";
import type {
    KnotCaller,
    KnotLinkView,
    KnotCreate,
    KnotEnvelope,
    KnotId,
    KnotQuery,
    KnotsApi,
    KnotSummary,
    KnotTypeHandle,
} from "./api/knots.ts";
import type { PocketApp } from "./app.ts";
import { runningCall } from "./app/tool-call.ts";
import type { User } from "./config.ts";
import {
    KnotCatalogDoc,
    KnotRolesDoc,
    type KnotLink,
    type KnotRoleOverlay,
    type KnotRow,
} from "./docs.ts";
import { HttpError, RefusedForGood } from "./errors.ts";
import type { ToolCallRef } from "pi-pocket";
import type { ExtensionWeb, WebRequest } from "./host.ts";
import {
    KnotCatalog,
    MAX_LINKS,
    MAX_LINKS_PER_KNOT,
    newKnotId,
    newLinkId,
    page,
    summaryFilter,
} from "./knot-catalog.ts";
import {
    agentRole,
    atLeast,
    isGrantRole,
    isKnotRole,
    knotRole,
    placeRole,
    staleOverlays,
    within,
    type KnotDecision,
    type KnotRole,
} from "./knot-roles.ts";
import {
    checkSummary,
    grantedCapabilities,
    KnotTypes,
    type KnotOwner,
    type KnotPrincipal,
    type KnotTypeEntry,
} from "./knot-types.ts";
import { WIDGET_TYPE, WidgetKnots, widgetType } from "./knot-widget-adapter.ts";
import { nameOf, type Tree } from "./record-roles.ts";
import { rowId } from "./record-fields.ts";
import { appGraph, nativeTree, SharingDoc } from "./sharing-docs.ts";
import { KnotLive } from "./knot-live.ts";
import { KnotSharing } from "./knot-sharing.ts";

const context = BACKGROUND_CONTEXT;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_PAGE = 200;
const REL = /^[a-z][a-z0-9-]{0,31}$/;

/** The ops of a store's intent journal that change knots (`api/owned-store.ts`). */
export type KnotIntentOp = Extract<DurableIntentOp, { kind: "knot.upsertSummary" | "knot.retire" }>;

/** A summary from a journal whose type is not loaded: scalars only, 8 fields at most, as any type allows. */
function looseSummary(summary: unknown): KnotSummary {
    if (
        typeof summary !== "object" ||
        summary === null ||
        Object.keys(summary).length > 8 ||
        !Object.values(summary).every(
            (value) =>
                typeof value === "boolean" ||
                (typeof value === "number" && Number.isFinite(value)) ||
                (typeof value === "string" && value.length <= 200),
        )
    ) {
        throw new HttpError(400, "A knot summary is 8 scalar fields at most.");
    }

    return { ...(summary as KnotSummary) };
}

const RETIRE_DELAY_MS = 1000;
const RETIRE_SWEEP_MS = 10 * 60 * 1000;

/** Who acts: a signed-in person, or an agent for the people of one session. */
export type Principal =
    | { readonly kind: "person"; readonly user: User; readonly request?: WebRequest }
    | {
          readonly kind: "agent";
          readonly requester: User;
          readonly viewers: readonly User[];
          readonly conversationId: number;
          readonly request: ToolCallRef;
      };

/** The live sharing graph that roles read: the native tree and the overlays. Detached copies. */
type Graph = { tree: Tree; overlays: Record<string, KnotRoleOverlay> };

/** The app's knots (`app.depth.knots`). */
export interface Knots {
    /** For `host.knots`: any module's request or running tool call. */
    readonly api: KnotsApi;
    readonly types: KnotTypes;
    readonly catalog: KnotCatalog;
    readonly widgets: WidgetKnots;
    readonly sharing: KnotSharing;
    /** A module's `web.knots`: its own requests only. */
    apiFor(web: ExtensionWeb): KnotsApi;
    /** What `web.defineKnotType` gives back: it takes the module's own requests only. */
    handle(entry: KnotTypeEntry, web: ExtensionWeb): KnotTypeHandle;
    /** The person of a signed-in route. */
    person(user: User): Principal;
    /** The agent of a tool call that runs now. */
    agent(call: ToolCallRef): Promise<Principal>;
    readonly service: KnotService;
    /** The live streams of knots whose type has `liveHub`. */
    readonly live: KnotLive;
    /**
     * `SharingDoc` changed (`app.ts`): prune the overlays that no longer match a live edge, and check open streams again.
     * Safe to call at any time; with nothing stale, it writes nothing.
     */
    sharingChanged(): Promise<void>;
    /** The `participate` overlays as stored, by key (`<placeId>:<user|group>:<id>`), stale ones too. For tests. */
    overlays(): Promise<Record<string, KnotRoleOverlay>>;
    /** The knot ops of a module store's intent journal (`withDurable`, Track 2), inside its Durable commit. */
    readonly intents: { apply(tx: Tx, module: string, op: KnotIntentOp): Promise<void> };
    /** The server stops. */
    close(): Promise<void>;
}

const isToolCall = (caller: KnotCaller): caller is ToolCallRef =>
    typeof caller === "object" &&
    caller !== null &&
    !("method" in caller) &&
    "taskId" in caller &&
    "callId" in caller;

const hidden = () => new HttpError(404, "No such knot.");

/** Everyone but the requester and the owner who sees the session now: an agent's audience. */
function sessionViewers(app: PocketApp, conversationId: ConversationId, requester: User): User[] {
    return app.config.users.filter(
        (user) =>
            user.id !== requester.id && user.role !== "owner" && app.canSee(user, conversationId),
    );
}

function checkJson(value: unknown, what: string): void {
    let text: string | undefined;

    try {
        text = JSON.stringify(value);
    } catch {
        text = undefined;
    }

    if (value !== undefined && (text === undefined || Buffer.byteLength(text) > MAX_INPUT_BYTES)) {
        throw new HttpError(400, `${what} is JSON of 256 KiB at most.`);
    }
}

function description(value: unknown): string | undefined {
    if (value === undefined || value === "") {
        return undefined;
    }

    if (
        typeof value !== "string" ||
        value.length > 500 ||
        /[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/.test(value)
    ) {
        throw new HttpError(400, "Use a description of 500 characters at most.");
    }

    return value;
}

/** The knots of the catalog and of the widget adapter, as one service over principals. Routes and APIs use it. */
export class KnotService {
    readonly #app: PocketApp;
    readonly types: KnotTypes;
    readonly catalog: KnotCatalog;
    readonly widgets: WidgetKnots;
    /**
     * The knots that the running action removed, each as the row that its delete commit read. Only these deletes can
     * give an action's outcome: a delete by another caller, or one the host cannot trace, refuses it.
     */
    readonly #removedBy = new AsyncLocalStorage<Map<string, KnotRow>>();

    constructor(app: PocketApp, types: KnotTypes, catalog: KnotCatalog, widgets: WidgetKnots) {
        this.#app = app;
        this.types = types;
        this.catalog = catalog;
        this.widgets = widgets;
    }

    /** The live graph, read from the committed documents. */
    async graph(): Promise<Graph> {
        const [sharing, roles] = await Promise.all([
            this.#app.harness.snapshot(SharingDoc, context),
            this.#app.harness.snapshot(KnotRolesDoc, context),
        ]);

        return {
            tree: appGraph(nativeTree, sharing?.trees).tree,
            overlays: structuredClone(roles?.overlays ?? {}),
        };
    }

    /** The graph as a commit sees it: authority is read again inside the commit that acts on it. */
    static async graphIn(tx: Tx): Promise<Graph> {
        const sharing = await tx.doc(SharingDoc);
        const roles = await tx.doc(KnotRolesDoc);

        return {
            tree: appGraph(nativeTree, sharing.trees).tree,
            overlays: JSON.parse(JSON.stringify(roles.overlays)) as Graph["overlays"],
        };
    }

    /** People are read again each time: a removed person, or a changed role, counts at once. */
    #fresh(user: User): User {
        const fresh = this.#app.config.userById(user.id);

        if (fresh === undefined) {
            throw new HttpError(401, "Sign in first");
        }

        return fresh;
    }

    #sees(user: User): (id: number) => boolean {
        return (id) => {
            const conversation = id as unknown as ConversationId;

            return (
                this.#app.sessionMeta(this.#app.rootOf(conversation)) !== undefined &&
                this.#app.canSee(user, conversation)
            );
        };
    }

    #personRole(user: User, row: KnotRow, graph: Graph, through?: string): KnotDecision {
        if (this.widgets.owns(row.id)) {
            return this.widgets.role(row.id, user);
        }

        return knotRole({
            person: user,
            knot: row,
            tree: graph.tree,
            overlays: graph.overlays,
            seesConversation: this.#sees(user),
            ...(through === undefined ? {} : { through }),
        });
    }

    /** The principal's role. An agent's is the lowest of its requester's and of every viewer's. */
    role(principal: Principal, row: KnotRow, graph: Graph, through?: string): KnotDecision {
        if (principal.kind === "person") {
            return this.#personRole(this.#fresh(principal.user), row, graph, through);
        }

        const requester = this.#personRole(this.#fresh(principal.requester), row, graph, through);
        const viewers = principal.viewers.flatMap((viewer) => {
            const fresh = this.#app.config.userById(viewer.id);

            return fresh === undefined ? [] : [this.#personRole(fresh, row, graph, through)];
        });

        return agentRole(requester, viewers);
    }

    /** The principal's role at a place of the native tree, as for creating there or moving there. */
    #placeRole(principal: Principal, graph: Graph, placeId: string): KnotRole {
        const at = (user: User): KnotRole => {
            const fresh = this.#app.config.userById(user.id);

            if (fresh === undefined || fresh.sessions !== undefined) {
                return "none";
            }

            if (fresh.role === "owner") {
                return "admin";
            }

            const { role } = placeRole(graph.tree, graph.overlays, placeId, fresh.id);

            return fresh.role === "viewer" && atLeast(role, "participant") ? "viewer" : role;
        };

        if (principal.kind === "person") {
            return at(principal.user);
        }

        return agentRole(
            { role: at(principal.requester), via: "" },
            principal.viewers.map((viewer) => ({ role: at(viewer), via: "" })),
        ).role;
    }

    static kindOf(principal: Principal): KnotPrincipal {
        return principal.kind === "person" ? "people" : "agents";
    }

    static actorOf(principal: Principal): User {
        return principal.kind === "person" ? principal.user : principal.requester;
    }

    #spec(type: string) {
        return type === WIDGET_TYPE ? this.#widgetEntry : this.types.live(type);
    }

    get #widgetEntry(): KnotTypeEntry | undefined {
        return this.types.live(WIDGET_TYPE);
    }

    envelope(principal: Principal, row: KnotRow, decision: KnotDecision): KnotEnvelope {
        const entry = this.#spec(row.type);
        const capabilities = grantedCapabilities(
            entry?.spec,
            decision.role,
            KnotService.kindOf(principal),
        );

        return {
            id: row.id,
            type: row.type,
            schemaVersion: row.schemaVersion,
            name: row.name,
            ...(row.description === undefined ? {} : { description: row.description }),
            ownerId: row.ownerId,
            ...(row.placeId === undefined ? {} : { placeId: row.placeId }),
            ...(row.conversationId === undefined ? {} : { conversationId: row.conversationId }),
            ...(row.archivedAt === undefined ? {} : { archivedAt: row.archivedAt }),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            revision: row.revision,
            summary: { ...row.summary },
            access: {
                role: decision.role,
                capabilities: [...capabilities].sort(),
                via: decision.via,
            },
            available: entry !== undefined,
        };
    }

    async #row(id: string): Promise<KnotRow | undefined> {
        if (typeof id !== "string") {
            return undefined;
        }

        return this.widgets.owns(id) ? this.widgets.row(id) : this.catalog.row(id);
    }

    #through(graph: Graph, through: unknown): string | undefined {
        if (through === undefined || through === null) {
            return undefined;
        }

        if (!rowId(through) || !Object.hasOwn(graph.tree.places, through)) {
            throw new HttpError(404, "No such place.");
        }

        return through;
    }

    async query(principal: Principal, filter: KnotQuery = {}) {
        const graph = await this.graph();
        const where = summaryFilter(filter.whereSummary);
        const q = typeof filter.q === "string" ? filter.q.trim().toLowerCase().slice(0, 200) : "";
        const order = filter.orderBy ?? "updatedAt";
        const direction = filter.direction ?? (order === "name" ? "asc" : "desc");
        const limit = Math.min(MAX_PAGE, Math.max(1, Math.trunc(Number(filter.limit ?? 50)) || 50));
        const place = this.#through(graph, filter.placeId);

        if (
            !["updatedAt", "createdAt", "name"].includes(order) ||
            !["asc", "desc"].includes(direction) ||
            (filter.type !== undefined && typeof filter.type !== "string") ||
            (filter.interface !== undefined && typeof filter.interface !== "string")
        ) {
            throw new HttpError(400, "Check the knot query.");
        }

        const rows = [
            ...Object.values(await this.catalog.rows()),
            ...(filter.type === undefined || filter.type === WIDGET_TYPE
                ? this.widgets.rows()
                : []),
        ];
        const items: (KnotEnvelope & { name: string; updatedAt: number; createdAt: number })[] = [];

        for (const row of rows) {
            if (
                (filter.type !== undefined && row.type !== filter.type) ||
                (row.archivedAt !== undefined && filter.includeArchived !== true)
            ) {
                continue;
            }

            let through: string | undefined;

            if (place !== undefined) {
                if (row.placeId === place) {
                    through = undefined;
                } else if (
                    filter.includeAncestors === true &&
                    row.placeId !== undefined &&
                    within(graph.tree, place, row.placeId)
                ) {
                    through = place;
                } else {
                    continue;
                }
            }

            if (filter.interface !== undefined) {
                const entry = this.#spec(row.type);

                if (
                    entry === undefined ||
                    !this.types.implementsInterface(entry.spec, filter.interface)
                ) {
                    continue;
                }
            }

            if (!where(row.summary)) {
                continue;
            }

            if (
                q !== "" &&
                !`${row.name}\n${row.description ?? ""}\n${row.id}`.toLowerCase().includes(q)
            ) {
                continue;
            }

            const decision = this.role(principal, row, graph, through);

            if (decision.role === "none") {
                continue;
            }

            items.push(this.envelope(principal, row, decision));
        }

        const revision = createHash("sha256")
            .update(
                JSON.stringify(
                    items
                        .map((item) => [item.id, item.revision, item.access.role, item.available])
                        .sort(),
                ),
            )
            .digest("hex");
        const result = page(items, order, direction, limit, filter.after);

        return {
            items: result.items,
            ...(result.next === undefined ? {} : { next: result.next }),
            revision,
        };
    }

    /** The knot and the principal's role on it. Hidden and missing both throw 404. */
    async open(principal: Principal, id: string, through?: unknown) {
        const row = await this.#row(id);

        if (row === undefined) {
            throw hidden();
        }

        const graph = await this.graph();
        const decision = this.role(principal, row, graph, this.#through(graph, through));

        if (decision.role === "none") {
            throw hidden();
        }

        return { row, decision, envelope: this.envelope(principal, row, decision) };
    }

    async get(principal: Principal, id: string, through?: unknown): Promise<KnotEnvelope> {
        return (await this.open(principal, id, through)).envelope;
    }

    async create(principal: Principal, input: KnotCreate): Promise<KnotEnvelope> {
        if (typeof input !== "object" || input === null || typeof input.type !== "string") {
            throw new HttpError(400, "Give the knot a type and a name.");
        }

        if (input.type === WIDGET_TYPE) {
            throw new HttpError(409, "Make widgets with the widget tool or the widget sheet.");
        }

        const entry = this.types.live(input.type);

        if (entry === undefined) {
            throw this.types.list().some((each) => each.id === input.type)
                ? new HttpError(503, `Knot type "${input.type}" is currently disabled`)
                : new HttpError(404, "No such knot type.");
        }

        const { spec } = entry;
        const kind = KnotService.kindOf(principal);
        const make = spec.make ?? {
            atLeast: spec.category === "configuration" ? ("admin" as const) : ("editor" as const),
        };

        if ((make.for ?? "all") !== "all" && make.for !== kind) {
            throw new HttpError(403, `Only ${make.for} can make this knot.`);
        }

        const name = nameOf(input.name);
        const about = description(input.description);
        const placeId = input.placeId ?? undefined;
        let conversationId = input.conversationId;

        if (placeId !== undefined && !rowId(placeId)) {
            throw new HttpError(404, "No such place.");
        }

        if (principal.kind === "agent") {
            conversationId ??= placeId === undefined ? principal.conversationId : undefined;

            if (conversationId !== undefined && conversationId !== principal.conversationId) {
                throw new HttpError(403, "An agent anchors a knot to its own session only.");
            }
        }

        if (
            conversationId !== undefined &&
            (!Number.isSafeInteger(conversationId) ||
                conversationId <= 0 ||
                !this.#sees(KnotService.actorOf(principal))(conversationId))
        ) {
            throw new HttpError(404, "No such session.");
        }

        checkJson(input.input, "The knot's input");

        const actor = this.#fresh(KnotService.actorOf(principal));

        const admit = (graph: Graph) => {
            if (actor.role === "viewer" || actor.sessions !== undefined) {
                throw new HttpError(403, "You can view knots here but not make them.");
            }

            if (placeId === undefined) {
                return;
            }

            if (!Object.hasOwn(graph.tree.places, placeId)) {
                throw new HttpError(404, "No such place.");
            }

            const role = this.#placeRole(principal, graph, placeId);

            if (!atLeast(role, make.atLeast)) {
                throw role === "none"
                    ? new HttpError(404, "No such place.")
                    : new HttpError(403, "You cannot make this knot in this place.");
            }
        };

        admit(await this.graph());

        const now = this.#app.now();
        const id = newKnotId(now);
        let row: KnotRow = {
            id,
            type: entry.id,
            schemaVersion: spec.schemaVersion,
            name,
            ...(about === undefined ? {} : { description: about }),
            ownerId: actor.id,
            ...(placeId === undefined ? {} : { placeId }),
            ...(conversationId === undefined ? {} : { conversationId }),
            createdAt: now,
            updatedAt: now,
            revision: 1,
            summary: {},
            storageRef:
                spec.storage.mode === "records"
                    ? {
                          mode: "records",
                          module: entry.module,
                          collection: spec.storage.collection,
                          rowId: id,
                      }
                    : spec.storage.mode === "store"
                      ? { mode: "store", module: entry.module, key: id }
                      : spec.storage.mode === "durable-state"
                        ? { mode: "durable-state", docKey: `${entry.id}/${id}` }
                        : { mode: "envelope" },
            grants: {},
            groupGrants: {},
        };

        // The type's payload comes first; a commit that fails after it schedules its cleanup.
        if (spec.lifecycle?.onCreate !== undefined) {
            const draft = this.envelope(principal, row, { role: "admin", via: "Owner" });
            const made = await spec.lifecycle.onCreate({
                knot: draft,
                input: input.input,
                actorId: actor.id,
            });

            row = { ...row, summary: checkSummary(spec, made?.summary) };
        }

        try {
            await this.catalog.commit(async (tx, items) => {
                const graph = await KnotService.graphIn(tx);

                admit(graph);
                KnotCatalog.room(items);

                if (
                    spec.override === true &&
                    placeId !== undefined &&
                    Object.values(items).some(
                        (each) =>
                            each.type === entry.id &&
                            each.placeId === placeId &&
                            each.archivedAt === undefined,
                    )
                ) {
                    throw new HttpError(409, "This place has a knot of this type already.");
                }

                items[id] = row;
            });
        } catch (error) {
            if (spec.lifecycle?.onDelete !== undefined) {
                void spec.lifecycle.onDelete({ knotId: id, type: entry.id }).catch(() => {});
            }

            throw error;
        }

        return this.envelope(principal, row, this.role(principal, row, await this.graph()));
    }

    async invoke(
        principal: Principal,
        id: string,
        action: string,
        input: unknown,
        through?: unknown,
    ): Promise<unknown> {
        const { row, decision, envelope } = await this.open(principal, id, through);
        // `open` checked the place: the summary change reads the role through it again.
        const place = through === undefined || through === null ? undefined : String(through);
        const entry = this.#spec(row.type);

        if (entry === undefined) {
            throw new HttpError(503, `Knot type "${row.type}" is currently disabled`);
        }

        const spec =
            typeof action === "string" && Object.hasOwn(entry.spec.actions, action)
                ? entry.spec.actions[action]
                : undefined;

        if (spec === undefined) {
            throw new HttpError(404, "No such action.");
        }

        // A GET can come again from a prefetch or a reload: it runs only what the type says is safe to repeat.
        if (
            principal.kind === "person" &&
            principal.request?.method === "GET" &&
            spec.replay !== "safe"
        ) {
            throw new HttpError(403, "Use a non-GET request to run this action.");
        }

        const capabilities = grantedCapabilities(
            entry.spec,
            decision.role,
            KnotService.kindOf(principal),
        );

        if (!capabilities.has(spec.capability)) {
            throw new HttpError(403, "Your role on this knot does not allow that.");
        }

        checkJson(input, "The action's input");

        let result: unknown;
        const removed = new Map<string, KnotRow>();

        try {
            result = await this.#removedBy.run(removed, () =>
                spec.handler(
                    {
                        ...(principal.request === undefined ? {} : { request: principal.request }),
                        principal: KnotService.kindOf(principal),
                        actorId: KnotService.actorOf(principal).id,
                        role: decision.role,
                        capabilities,
                        knot: envelope,
                        updateSummary: (summary) =>
                            this.updateSummary(
                                principal,
                                entry,
                                row.id,
                                summary,
                                spec.capability,
                                place,
                            ),
                    },
                    input,
                ),
            );
        } catch (error) {
            // An error can quote the knot as well: it goes only to the same audience as a result.
            await this.#stillAllowed(
                principal,
                entry.spec,
                row.id,
                removed,
                spec.capability,
                through,
            );

            throw error;
        }

        await this.#stillAllowed(principal, entry.spec, row.id, removed, spec.capability, through);

        return result;
    }

    /**
     * Access can change while an action runs: its outcome, a result or an error, goes only to an audience that may still
     * use the action now. Else it throws the refusal of a knot that is not there (or of a role that lost the action).
     * An action can remove its own knot: then the audience of now counts on the grants of the row that its delete commit
     * read (`removed`). A knot that another caller removed gives no outcome.
     */
    async #stillAllowed(
        principal: Principal,
        spec: KnotTypeEntry["spec"],
        id: string,
        removed: ReadonlyMap<string, KnotRow>,
        capability: string,
        through: unknown,
    ): Promise<void> {
        const now = (await this.#row(id)) ?? removed.get(id);

        if (now === undefined) {
            throw hidden();
        }

        const graph = await this.graph();
        const again = this.role(this.#now(principal), now, graph, this.#through(graph, through));

        if (again === undefined || again.role === "none") {
            throw hidden();
        }

        if (!grantedCapabilities(spec, again.role, KnotService.kindOf(principal)).has(capability)) {
            throw new HttpError(
                403,
                "The action ran, but your role on this knot changed meanwhile: its result is not given.",
            );
        }
    }

    /** The principal as it stands now: an agent's audience is who sees its session now. */
    #now(principal: Principal): Principal {
        if (principal.kind === "person") {
            return principal;
        }

        return {
            ...principal,
            viewers: sessionViewers(
                this.#app,
                principal.request.conversationId,
                this.#fresh(principal.requester),
            ),
        };
    }

    /** One change of a catalog knot, with the role read again inside the commit, through the same place. */
    async #change(
        principal: Principal,
        id: string,
        min: (row: KnotRow) => KnotRole,
        change: (
            row: KnotRow,
            graph: Graph,
            items: Record<string, KnotRow>,
            tx: Tx,
            links: Record<string, KnotLink>,
        ) => Promise<void> | void,
        through?: string,
    ): Promise<KnotRow> {
        if (this.widgets.owns(id)) {
            await this.open(principal, id, through);

            return this.widgets.refuse("move, archive, or share");
        }

        return this.catalog.commit(async (tx, items, links) => {
            const row = typeof id === "string" && Object.hasOwn(items, id) ? items[id] : undefined;

            if (row === undefined) {
                throw hidden();
            }

            const graph = await KnotService.graphIn(tx);
            const { role } = this.role(principal, row, graph, this.#through(graph, through));

            if (role === "none") {
                throw hidden();
            }

            if (!atLeast(role, min(row))) {
                throw new HttpError(403, "Your role on this knot does not allow that.");
            }

            await change(row, graph, items, tx, links);

            return JSON.parse(JSON.stringify(row)) as KnotRow;
        });
    }

    /**
     * Throws when another live knot of `row`'s type is in `placeId`, for a type with `override: true` (the last
     * declaration while its module is off): `row` cannot be live there too. With no declaration since the start, whether
     * the type overrides is not known: it is refused as well, until the type is declared again.
     */
    #checkOverride(
        row: KnotRow,
        placeId: string | undefined,
        items: Record<string, KnotRow>,
    ): void {
        const spec = (
            this.types.live(row.type) ??
            this.types.list().find((each) => each.id === row.type)?.last
        )?.spec;

        if (
            (spec !== undefined && spec.override !== true) ||
            placeId === undefined ||
            !Object.values(items).some(
                (other) =>
                    other.id !== row.id &&
                    other.type === row.type &&
                    other.placeId === placeId &&
                    other.archivedAt === undefined,
            )
        ) {
            return;
        }

        throw new HttpError(
            409,
            spec === undefined
                ? "That place has a live knot of this type, and the type is not declared now: turn its module on first."
                : "That place has a knot of this type already.",
        );
    }

    /**
     * Editor for content, admin for configuration. A type that is off could be either: its knots move for admins only
     * (design §4, a disabled knot type).
     */
    #moveRole(row: KnotRow): KnotRole {
        return this.types.live(row.type)?.spec.category === "content" ? "editor" : "admin";
    }

    async move(principal: Principal, id: string, to: string | null): Promise<KnotEnvelope> {
        if (to !== null && !rowId(to)) {
            throw new HttpError(404, "No such place.");
        }

        let from: string | undefined;

        const row = await this.#change(
            principal,
            id,
            (each) => (to === null ? "admin" : this.#moveRole(each)),
            (each, graph, items) => {
                from = each.placeId;

                // A move takes the knot out of its place too: the role there counts, not only a grant on the knot.
                if (
                    each.placeId !== undefined &&
                    Object.hasOwn(graph.tree.places, each.placeId) &&
                    !atLeast(this.#placeRole(principal, graph, each.placeId), this.#moveRole(each))
                ) {
                    throw new HttpError(403, "You cannot move knots out of that place.");
                }

                if (to !== null) {
                    if (!Object.hasOwn(graph.tree.places, to)) {
                        throw new HttpError(404, "No such place.");
                    }

                    const role = this.#placeRole(principal, graph, to);

                    if (!atLeast(role, this.#moveRole(each))) {
                        throw role === "none"
                            ? new HttpError(404, "No such place.")
                            : new HttpError(403, "You cannot move knots into that place.");
                    }

                    this.#checkOverride(each, to, items);
                }

                if (each.placeId === (to ?? undefined)) {
                    return;
                }

                if (to === null) {
                    delete each.placeId;
                } else {
                    each.placeId = to;
                }

                each.updatedAt = this.#app.now();
                each.revision += 1;
            },
        );
        const onMove = this.types.live(row.type)?.spec.lifecycle?.onMove;

        if (onMove !== undefined && from !== row.placeId) {
            await onMove({
                knotId: row.id,
                ...(from === undefined ? {} : { fromPlaceId: from }),
                ...(row.placeId === undefined ? {} : { toPlaceId: row.placeId }),
            }).catch(() => {});
        }

        return this.envelope(principal, row, this.role(principal, row, await this.graph()));
    }

    async archive(principal: Principal, id: string, archived: boolean): Promise<KnotEnvelope> {
        if (typeof archived !== "boolean") {
            throw new HttpError(400, "archived is true or false.");
        }

        const row = await this.#change(
            principal,
            id,
            () => "admin",
            (each, _graph, items) => {
                if ((each.archivedAt !== undefined) === archived) {
                    return;
                }

                // Back from the archive, as at creation: one live knot of an override type in a place.
                if (!archived) {
                    this.#checkOverride(each, each.placeId, items);
                }

                if (archived) {
                    each.archivedAt = this.#app.now();
                } else {
                    delete each.archivedAt;
                }

                each.updatedAt = this.#app.now();
                each.revision += 1;
            },
        );

        return this.envelope(principal, row, this.role(principal, row, await this.graph()));
    }

    async remove(principal: Principal, id: string): Promise<void> {
        if (this.widgets.owns(id)) {
            const { decision } = await this.open(principal, id);

            if (principal.kind === "agent" || !atLeast(decision.role, "admin")) {
                throw new HttpError(403, "Only an admin of this widget can do that.");
            }

            return this.widgets.remove(principal.user, id);
        }

        const row = await this.#change(
            principal,
            id,
            () => "admin",
            async (each, _graph, items, tx, links) => {
                delete items[each.id];
                KnotCatalog.unlinkAll(links, each.id);
                await KnotCatalog.retire(tx, each.id, each.type, this.#app.now());
            },
        );

        // A remove inside an action marks that action, with the row as the delete commit read it.
        this.#removedBy.getStore()?.set(row.id, row);

        await this.retire(row.type);
    }

    #rowIn(items: Record<string, KnotRow>, id: unknown): KnotRow | undefined {
        if (typeof id !== "string") {
            return undefined;
        }

        return this.widgets.owns(id)
            ? this.widgets.row(id)
            : Object.hasOwn(items, id)
              ? items[id]
              : undefined;
    }

    #linkView(link: KnotLink, other: KnotRow): KnotLinkView {
        return {
            id: link.id,
            from: link.from,
            to: link.to,
            rel: link.rel,
            createdAt: link.createdAt,
            other: { id: other.id, type: other.type, name: other.name },
        };
    }

    async links(
        principal: Principal,
        id: string,
        options: { readonly direction?: unknown; readonly rel?: unknown } = {},
    ): Promise<KnotLinkView[]> {
        const direction = options.direction ?? "both";
        const rel = options.rel;

        if (
            !["from", "to", "both"].includes(direction as string) ||
            (rel !== undefined && (typeof rel !== "string" || !REL.test(rel)))
        ) {
            throw new HttpError(400, "direction is from, to, or both; rel is kebab-case.");
        }

        await this.open(principal, id);

        const [graph, links, items] = await Promise.all([
            this.graph(),
            this.catalog.links(),
            this.catalog.rows(),
        ]);
        const views: KnotLinkView[] = [];

        for (const link of Object.values(links)) {
            const outgoing = link.from === id && direction !== "to";
            const incoming = link.to === id && direction !== "from";

            if ((!outgoing && !incoming) || (rel !== undefined && link.rel !== rel)) {
                continue;
            }

            const other = this.#rowIn(
                items as Record<string, KnotRow>,
                outgoing ? link.to : link.from,
            );

            if (other !== undefined && this.role(principal, other, graph).role !== "none") {
                views.push(this.#linkView(link, other));
            }
        }

        return views.sort(
            (one, two) => one.createdAt - two.createdAt || one.id.localeCompare(two.id),
        );
    }

    async link(principal: Principal, from: string, to: string, rel: string): Promise<KnotLinkView> {
        if (typeof rel !== "string" || !REL.test(rel)) {
            throw new HttpError(400, "rel is kebab-case, such as blocks or cites.");
        }

        if (from === to) {
            throw new HttpError(400, "A knot does not link to itself.");
        }

        return this.catalog.commit(async (tx, items, links) => {
            const graph = await KnotService.graphIn(tx);
            const source = this.#rowIn(items, from);
            const target = this.#rowIn(items, to);
            const sourceRole =
                source === undefined ? "none" : this.role(principal, source, graph).role;

            if (source === undefined || sourceRole === "none") {
                throw hidden();
            }

            if (!atLeast(sourceRole, "editor")) {
                throw new HttpError(403, "Your role on this knot does not allow that.");
            }

            if (target === undefined || this.role(principal, target, graph).role === "none") {
                throw hidden();
            }

            const all = Object.values(links);
            const same = all.find(
                (each) => each.from === from && each.to === to && each.rel === rel,
            );

            if (same !== undefined) {
                return this.#linkView(same, target);
            }

            if (
                all.length >= MAX_LINKS ||
                all.filter((each) => [each.from, each.to].some((end) => end === from || end === to))
                    .length >= MAX_LINKS_PER_KNOT
            ) {
                throw new HttpError(409, "Too many links. Remove some first.");
            }

            const now = this.#app.now();
            const link: KnotLink = {
                id: newLinkId(now),
                from,
                to,
                rel,
                createdBy: KnotService.actorOf(principal).id,
                createdAt: now,
            };

            links[link.id] = link;

            return this.#linkView(link, target);
        });
    }

    async unlink(principal: Principal, linkId: string): Promise<void> {
        await this.catalog.commit(async (tx, items, links) => {
            const link =
                typeof linkId === "string" && Object.hasOwn(links, linkId)
                    ? links[linkId]
                    : undefined;

            if (link === undefined) {
                throw new HttpError(404, "No such link.");
            }

            const graph = await KnotService.graphIn(tx);
            // The end that still exists decides: the source, else the target of a link whose source is gone.
            const end = this.#rowIn(items, link.from) ?? this.#rowIn(items, link.to);
            const role = end === undefined ? "none" : this.role(principal, end, graph).role;

            if (role === "none") {
                throw new HttpError(404, "No such link.");
            }

            if (!atLeast(role, "editor")) {
                throw new HttpError(403, "Your role on this knot does not allow that.");
            }

            delete links[linkId];
        });
    }

    /**
     * Applies an op of a module store's intent journal (`withDurable`) inside its Durable commit. The host runs it, also
     * after a crash, with no module code: so it only changes knots of the module's own types that keep their payload in
     * its store, and it is safe to run again.
     */
    async applyIntent(tx: Tx, module: string, op: KnotIntentOp): Promise<void> {
        const doc = await tx.doc(KnotCatalogDoc);
        const row = Object.hasOwn(doc.items, op.knotId) ? doc.items[op.knotId] : undefined;

        if (row === undefined) {
            return;
        }

        if (
            !row.type.startsWith(`${module}.`) ||
            row.storageRef.mode !== "store" ||
            row.storageRef.module !== module
        ) {
            // Another module's knot, or one whose payload is not in this store: no retry changes that.
            throw new RefusedForGood(
                403,
                `The store of ${module} cannot change knot ${op.knotId}.`,
            );
        }

        if (op.kind === "knot.retire") {
            delete doc.items[op.knotId];
            KnotCatalog.unlinkAll((doc.links ??= {}), op.knotId);

            return;
        }

        const entry = this.types.live(row.type);
        let summary: KnotSummary;

        if (entry === undefined) {
            // The type is not loaded now: recovery applies the summary loosely, so it finishes with the module off.
            summary = looseSummary(op.summary);
        } else {
            try {
                summary = checkSummary(entry.spec, op.summary);
            } catch (error) {
                // The live type refuses it, and no wait changes that: quarantined (the owner can retry it later).
                throw new RefusedForGood(400, (error as Error).message);
            }
        }

        const next = { ...row.summary, ...summary };

        if (JSON.stringify(next) !== JSON.stringify(row.summary)) {
            row.summary = next;
            row.updatedAt = this.#app.now();
            row.revision += 1;
        }
    }

    /** The checks of `updateWithStore` and `removeWithStore`, before the store writes. */
    async storeAccess(
        principal: Principal,
        entry: KnotTypeEntry,
        id: string,
        min: KnotRole,
    ): Promise<void> {
        if (this.types.live(entry.id) !== entry) {
            throw new HttpError(503, `Knot type "${entry.id}" is currently disabled`);
        }

        if (entry.spec.storage.mode !== "store") {
            throw new Error(
                'updateWithStore: declare the knot type with storage: { mode: "store" }',
            );
        }

        const { row, decision } = await this.open(principal, id);

        if (row.type !== entry.id) {
            throw hidden();
        }

        if (!atLeast(decision.role, min)) {
            throw new HttpError(403, "Your role on this knot does not allow that.");
        }
    }

    async setGrant(
        principal: Principal,
        id: string,
        target: { readonly userId: string } | { readonly groupId: string },
        role: KnotRole,
    ): Promise<KnotEnvelope> {
        if (principal.kind !== "person") {
            throw new HttpError(403, "Only people share knots.");
        }

        if (!isKnotRole(role) || typeof target !== "object" || target === null) {
            throw new HttpError(400, "Give a person or a group, and a role.");
        }

        if (this.widgets.owns(id)) {
            await this.widgets.setGrant(principal.user, id, target, role);

            return this.get(principal, id);
        }

        const actor = this.#fresh(principal.user);
        const row = await this.#change(
            principal,
            id,
            () => "admin",
            (each, graph) => {
                if ("userId" in target) {
                    const person = rowId(target.userId)
                        ? this.#app.config.userById(target.userId)
                        : undefined;

                    if (person === undefined || person.sessions !== undefined) {
                        throw new HttpError(404, "No such person.");
                    }

                    if (person.id === each.ownerId || person.role === "owner") {
                        throw new HttpError(409, "The owner already has full access.");
                    }

                    if (role === "admin" && actor.role !== "owner" && actor.id !== each.ownerId) {
                        throw new HttpError(403, "Only the knot's owner makes another admin.");
                    }

                    if (role === "none") {
                        delete each.grants[person.id];
                    } else if (isGrantRole(role)) {
                        each.grants[person.id] = role;
                    }
                } else if ("groupId" in target) {
                    const { groupId } = target;

                    if (!rowId(groupId) || !Object.hasOwn(graph.tree.groups, groupId)) {
                        throw new HttpError(404, "No such group.");
                    }

                    const parent = graph.tree.groups[groupId]!.parent;

                    if (parent !== undefined && parent !== each.placeId) {
                        throw new HttpError(404, "No such group.");
                    }

                    if (role === "admin" && actor.role !== "owner" && actor.id !== each.ownerId) {
                        throw new HttpError(403, "Only the knot's owner makes another admin.");
                    }

                    if (role === "none") {
                        delete each.groupGrants[groupId];
                    } else if (isGrantRole(role)) {
                        each.groupGrants[groupId] = role;
                    }
                } else {
                    throw new HttpError(400, "Give a person or a group.");
                }

                each.updatedAt = this.#app.now();
                each.revision += 1;
            },
        );

        return this.envelope(principal, row, this.role(principal, row, await this.graph()));
    }

    /** A module's type changes the summary of one of its knots: the caller must be at least a participant. */
    async updateSummary(
        principal: Principal,
        entry: KnotTypeEntry,
        id: string,
        summary: unknown,
        capability?: string,
        through?: string,
    ): Promise<KnotEnvelope> {
        if (this.types.live(entry.id) !== entry) {
            throw new HttpError(503, `Knot type "${entry.id}" is currently disabled`);
        }

        const checked = checkSummary(entry.spec, summary);
        const row = await this.#change(
            principal,
            id,
            // From an action: the capability that admitted the action, read again in this commit, is enough.
            () => (capability === undefined ? "participant" : "viewer"),
            (each, graph) => {
                if (each.type !== entry.id) {
                    throw hidden();
                }

                if (
                    capability !== undefined &&
                    !grantedCapabilities(
                        entry.spec,
                        this.role(principal, each, graph, through).role,
                        KnotService.kindOf(principal),
                    ).has(capability)
                ) {
                    throw new HttpError(403, "Your role on this knot does not allow that.");
                }

                each.summary = { ...each.summary, ...checked };
                each.updatedAt = this.#app.now();
                each.revision += 1;
            },
            through,
        );
        const graph = await this.graph();

        return this.envelope(
            principal,
            row,
            this.role(
                principal,
                row,
                graph,
                through !== undefined && Object.hasOwn(graph.tree.places, through)
                    ? through
                    : undefined,
            ),
        );
    }

    /** Runs the cleanup jobs of a type while it is live. A job that fails stays, and runs again later. */
    async retire(type: string): Promise<void> {
        const entry = this.types.live(type);

        if (entry === undefined) {
            return;
        }

        for (const job of await this.catalog.jobs(type)) {
            const onDelete = entry.spec.lifecycle?.onDelete;

            try {
                await onDelete?.({ knotId: job.knotId, type });
                await this.catalog.settle(job.knotId);
            } catch (error) {
                await this.catalog.settle(job.knotId, String((error as Error)?.message ?? error));
            }
        }
    }

    /** The known types, for the generic views. */
    typeList() {
        return this.types.list().map(({ id, entry, last }) => {
            const spec = (entry ?? last).spec;

            return {
                id,
                title: spec.title,
                description: spec.description,
                ...(spec.icon === undefined ? {} : { icon: spec.icon }),
                category: spec.category,
                interfaces: [...(spec.interfaces ?? [])],
                actions: Object.entries(spec.actions).map(([name, action]) => ({
                    name,
                    capability: action.capability,
                    label: spec.capabilities[action.capability]?.label ?? name,
                })),
                available: entry !== undefined,
            };
        });
    }
}

/** Once, when the app opens, with `universalKnots` on. */
export function createKnots(app: PocketApp): Knots {
    const types = new KnotTypes();
    const catalog = new KnotCatalog(app);
    const widgets = new WidgetKnots(app);
    const service = new KnotService(app, types, catalog, widgets);
    const live = new KnotLive(app, service);
    const builtIn: KnotOwner = { module: "pocket", live: () => true };

    const sharingChanged = async () => {
        const graph = await service.graph();

        if (staleOverlays(graph.tree, graph.overlays).length > 0) {
            await app.harness.commit(async (tx) => {
                const fresh = await KnotService.graphIn(tx);
                const roles = await tx.doc(KnotRolesDoc);

                for (const key of staleOverlays(fresh.tree, roles.overlays)) {
                    delete roles.overlays[key];
                }
            }, BACKGROUND_CONTEXT);
        }

        await live.refresh();
    };

    const sharing = new KnotSharing(app, () => void sharingChanged().catch(() => {}));
    const stopCommits = catalog.onCommitted(() => void live.refresh().catch(() => {}));

    types.define("pocket", widgetType(app), builtIn, true);

    // Cleanup jobs run once their type is live: soon after a version declares it, and now and then after that.
    const sweep = () => {
        for (const { id, entry } of types.list()) {
            if (entry !== undefined) {
                void service.retire(id).catch(() => {});
            }
        }
    };

    const timers = new Set<NodeJS.Timeout>();
    const stopListening = types.onChange(() => {
        const timer = setTimeout(() => {
            timers.delete(timer);
            sweep();
        }, RETIRE_DELAY_MS);

        timer.unref();
        timers.add(timer);
    });
    const interval = setInterval(sweep, RETIRE_SWEEP_MS);

    interval.unref();

    const stop = () => {
        stopCommits();
        live.close();
        stopListening();
        clearInterval(interval);
        timers.forEach(clearTimeout);
    };

    const person = (user: User): Principal => ({ kind: "person", user });

    const agent = async (call: ToolCallRef): Promise<Principal> => {
        const { conversationId } = await runningCall(app, call);
        const by = app.attribution.requesterOf(conversationId);
        const requester = app.steeringUser(conversationId, by);

        if (requester === undefined) {
            throw new HttpError(
                403,
                "No person who can steer this session is known for this call.",
            );
        }

        const viewers = sessionViewers(app, conversationId, requester);

        return {
            kind: "agent",
            requester,
            viewers,
            conversationId: Number(conversationId),
            request: { conversationId, taskId: call.taskId, callId: call.callId },
        };
    };

    /** The actor of a call. A request is checked as the module's own when `web` is given. */
    const principal = async (
        caller: KnotCaller,
        write: boolean,
        web?: ExtensionWeb,
    ): Promise<Principal> => {
        if (isToolCall(caller)) {
            return agent(caller);
        }

        const request = caller as WebRequest;
        const user = app.webs.request(request, write ? "steer" : "view", web);

        if (write && request.method === "GET") {
            throw new HttpError(403, "Use a non-GET request to change knots.");
        }

        return { kind: "person", user, request };
    };

    const apiOf = (web?: ExtensionWeb): KnotsApi => {
        const api: KnotsApi = {
            query: async (caller, filter) =>
                service.query(await principal(caller, false, web), filter),
            get: async (caller, id, options) =>
                service.get(await principal(caller, false, web), id, options?.throughPlaceId),
            create: async (caller, input) =>
                service.create(await principal(caller, true, web), input),
            invoke: async <O>(
                caller: KnotCaller,
                id: KnotId,
                action: string,
                input?: unknown,
                options?: { readonly throughPlaceId?: string },
            ) =>
                // The knot's capability decides, not the route: a viewer may run a viewer's action.
                (await service.invoke(
                    await principal(caller, false, web),
                    id,
                    action,
                    input,
                    options?.throughPlaceId,
                )) as O,
            move: async (caller, id, to) =>
                service.move(await principal(caller, true, web), id, to),
            archive: async (caller, id, archived) =>
                service.archive(await principal(caller, true, web), id, archived),
            remove: async (caller, id) => service.remove(await principal(caller, true, web), id),
            setGrant: async (caller, id, target, role) =>
                service.setGrant(await principal(caller, true, web), id, target, role),
            links: async (caller, id, options) =>
                service.links(await principal(caller, false, web), id, options),
            link: async (caller, from, to, rel) =>
                service.link(await principal(caller, true, web), from, to, rel),
            unlink: async (caller, linkId) =>
                service.unlink(await principal(caller, true, web), linkId),
        };

        return Object.freeze(api);
    };

    return {
        api: apiOf(),
        types,
        catalog,
        widgets,
        sharing,
        service,
        apiFor: (web) => apiOf(web),
        handle: (entry, web) =>
            Object.freeze({
                type: entry.id,
                updateSummary: async (
                    caller: KnotCaller,
                    id: KnotId,
                    summary: Partial<KnotSummary>,
                ) => service.updateSummary(await principal(caller, true, web), entry, id, summary),
                updateWithStore: async <T>(
                    caller: KnotCaller,
                    id: KnotId,
                    store: Pick<OwnedStore, "withDurable">,
                    op: string,
                    writeRows: (tx: OwnedStoreTx) => Promise<T>,
                    summary: Partial<KnotSummary>,
                ): Promise<T> => {
                    await service.storeAccess(
                        await principal(caller, true, web),
                        entry,
                        id,
                        "participant",
                    );

                    const checked = checkSummary(entry.spec, summary);
                    const result = await store.withDurable(op, writeRows, {
                        kind: "knot.upsertSummary",
                        knotId: id,
                        summary: checked,
                    });

                    void live.refresh().catch(() => {});

                    return result;
                },
                removeWithStore: async <T>(
                    caller: KnotCaller,
                    id: KnotId,
                    store: Pick<OwnedStore, "withDurable">,
                    op: string,
                    writeRows: (tx: OwnedStoreTx) => Promise<T>,
                ): Promise<T> => {
                    await service.storeAccess(
                        await principal(caller, true, web),
                        entry,
                        id,
                        "admin",
                    );

                    const result = await store.withDurable(op, writeRows, {
                        kind: "knot.retire",
                        knotId: id,
                    });

                    void live.refresh().catch(() => {});

                    return result;
                },
                publish: (id: KnotId, name: string, data: JsonValue) =>
                    live.publish(entry, id, name, data),
            }) as KnotTypeHandle,
        live,
        sharingChanged,
        overlays: async () => (await service.graph()).overlays,
        intents: { apply: (tx, module, op) => service.applyIntent(tx, module, op) },
        person,
        agent,
        close: async () => {
            stop();
        },
    };
}
