/**
 * `testWeb()` of `pi-pocket/testing` (beta 5 design §2.10): a module's `web` and `host` for a test, with no server. The
 * tables of both tiers are in memory, with the frozen rules of `beta5-contracts.md`: the tier rule, the refusals of a
 * transaction and a job, retry keys, and the load rule. Knots have owners, places, roles and grants. `agent()` gives
 * Pi's `ctx` for 1 tool call, with the declared reads of contract 1 (fields, tools, owner-alone and per-row rules, and a
 * check before the read and before the answer). It is a test double: the server's engine is the authority.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallRef, WebAccess, WebMethod } from "pi-pocket";
import {
    type DataCaller,
    type DataField,
    type DataPage,
    type DataQuery,
    type DataReadSpec,
    type DataResult,
    type DataRow,
    type DataTable,
    type DataTableSchema,
    type DataTier,
    type DataWatchEvent,
    type DataJobWrites,
    type DataWrites,
    dataReadRule,
    dataTier,
} from "../api/data.ts";
import type {
    KnotActionSpec,
    KnotCreate,
    KnotEnvelope,
    KnotRole,
    KnotSummary,
    KnotTypeSpec,
} from "../api/knots.ts";
import { MANIFEST_FILE, type ModuleManifest } from "../api/manifest.ts";
import { FeatureUnavailable, HttpError } from "../errors.ts";

export type TestRole = "owner" | "guest" | "viewer";

export interface TestPerson {
    readonly id: string;
    readonly name: string;
    readonly role: TestRole;
}

export interface TestReply<T = unknown> {
    readonly status: number;
    readonly body: T;
}

export interface TestWebOptions {
    /** The module's name. */
    readonly module: string;
    /** The drop-in folder: the manifest is `<folder>/<module>/pocket.json`, unless `manifest` gives it. */
    readonly folder?: string;
    readonly manifest?: ModuleManifest;
}

/** Pi's `ctx` for 1 step of the agent entry. */
export interface TestAgentOptions {
    /** The tool that runs, without the `<module>__` prefix. */
    readonly tool?: string;
    /** `section` or `hook`: a step with no tool call, where `ctx.data` refuses. Default `tool`. */
    readonly step?: "tool" | "section" | "hook";
    /** The person who asked for the turn. Default: the owner. */
    readonly requester?: string;
    /** The other people who see the session. */
    readonly audience?: readonly string[];
}

const ROLES: readonly KnotRole[] = ["none", "viewer", "participant", "editor", "admin"];
const rank = (role: KnotRole) => ROLES.indexOf(role);
const lowest = (roles: readonly KnotRole[]) =>
    roles.reduce((low, role) => (rank(role) < rank(low) ? role : low), "admin" as KnotRole);
const NOT_LIVE = "the table opens when the module is live";
const OWNER: TestPerson = { id: "owner", name: "Owner", role: "owner" };

interface Caller {
    readonly person: TestPerson;
    /** An agent: the role is the lowest of these people's. */
    readonly agent?: { readonly people: readonly string[]; live: boolean };
}

interface StoredKnot {
    envelope: Omit<KnotEnvelope, "access" | "available">;
    grants: Map<string, KnotRole>;
}

interface Place {
    readonly id: string;
    readonly name: string;
    readonly parent?: string;
    readonly grants: Map<string, KnotRole>;
}

/** What `testWeb` gives. */
export interface TestWeb {
    /** The module's `web`. A member that the kit does not have throws `feature_unavailable`. */
    readonly web: any;
    readonly host: { readonly dataDir: string; log(message: string): void };
    readonly manifest: ModuleManifest;
    readonly owner: TestPerson;
    /** The version goes live: tables open, and `web.data.onReady` callbacks run. */
    ready(): Promise<void>;
    /** A person who can sign in; returns the id. */
    person(name: string, role?: TestRole): string;
    /** A place with roles for people (`{ [personId]: role }`), under `parent`. Returns its id. */
    place(name: string, grants?: Readonly<Record<string, KnotRole>>, parent?: string): string;
    /** Calls a route of the module, as the owner or as a person (`as`: an id from `person`). */
    call<T = any>(
        method: WebMethod,
        path: string,
        options?: { as?: string; body?: Readonly<Record<string, unknown>>; query?: string },
    ): Promise<TestReply<T>>;
    /** Pi's `ctx` for 1 step of the agent entry. `end()` ends the tool call. */
    agent(options?: TestAgentOptions): any;
    /** A read grant of a `share: "rows"` row for a person. */
    grantRow(table: string, key: string | readonly unknown[], person: string): void;
    /** The rows of a table as stored, for assertions. */
    rows(table: string): DataRow[];
    /** The tier the rule gave a table. */
    tier(table: string): DataTier;
    close(): void;
}

function readOwnManifest(options: TestWebOptions): ModuleManifest {
    if (options.manifest) {
        return options.manifest;
    }

    const path = join(options.folder ?? ".", options.module, MANIFEST_FILE);

    if (!existsSync(path)) {
        throw new Error(`pi-pocket/testing: no manifest at ${path}. Give folder or manifest.`);
    }

    return JSON.parse(readFileSync(path, "utf8")) as ModuleManifest;
}

const scalar = (field: DataField) =>
    typeof field === "string" ? field : "ref" in field ? "str" : field.type;
const optional = (field: DataField) => typeof field === "object" && field.optional === true;

function fits(type: string, value: unknown): boolean {
    switch (type) {
        case "str":
            return typeof value === "string";
        case "int":
            return Number.isSafeInteger(value);
        case "num":
            return typeof value === "number" && Number.isFinite(value);
        case "bool":
            return typeof value === "boolean";
        default:
            return value !== undefined;
    }
}

function compare(a: unknown, b: unknown): number {
    if (a === b) {
        return 0;
    }

    if (a === undefined || a === null) {
        return -1;
    }

    if (b === undefined || b === null) {
        return 1;
    }

    return (a as number) < (b as number) ? -1 : 1;
}

/** A module's `web` and `host` for a test, with no server. */
export function testWeb(options: TestWebOptions): TestWeb {
    const module = options.module;
    const manifest = readOwnManifest(options);
    const schemas = manifest.data?.tables ?? {};
    const targeted = new Set(
        Object.values(schemas).flatMap((schema) =>
            Object.values(schema.fields).flatMap((field) =>
                typeof field === "object" && "ref" in field ? [field.ref] : [],
            ),
        ),
    );
    const tiers = new Map<string, DataTier>(
        Object.entries(schemas).map(([name, schema]) => [
            name,
            dataTier(schema, { targeted: targeted.has(name) }),
        ]),
    );
    const people = new Map<string, TestPerson>([[OWNER.id, OWNER]]);
    const places = new Map<string, Place>();
    const rows = new Map<string, Map<string, DataRow>>();
    const rowGrants = new Map<string, Set<string>>();
    const watchers = new Map<string, Set<(event: DataWatchEvent) => void>>();
    const keys = new Map<string, DataResult>();
    const routes: {
        method: WebMethod;
        parts: string[];
        handle: (request: any) => unknown;
        access: WebAccess;
    }[] = [];
    const types = new Map<string, KnotTypeSpec>();
    const knots = new Map<string, StoredKnot>();
    const readies: (() => unknown)[] = [];
    const rpc = new Map<string, (payload: unknown, ctx: unknown) => unknown>();
    const services = new Map<string, unknown>();
    const callers = new WeakMap<object, Caller>();
    let live = false;
    let dataDir: string | undefined;

    const schemaOf = (name: string): DataTableSchema => {
        const schema = schemas[name];

        if (!schema) {
            throw new HttpError(400, `The manifest declares no table "${name}".`);
        }

        return schema;
    };

    const keyFields = (name: string) => schemaOf(name).key ?? ["id"];

    const keyOf = (name: string, row: DataRow | string | readonly unknown[]) => {
        const values =
            typeof row === "string"
                ? [row]
                : Array.isArray(row)
                  ? row
                  : keyFields(name).map((field) => (row as DataRow)[field]);

        return JSON.stringify(values);
    };

    const tableRows = (name: string) => rows.get(name) ?? rows.set(name, new Map()).get(name)!;
    const grantOrRef = (name: string) =>
        schemaOf(name).share === "rows" ||
        targeted.has(name) ||
        Object.values(schemaOf(name).fields).some(
            (field) => typeof field === "object" && "ref" in field,
        );

    const callerOf = (caller: DataCaller | undefined): Caller => {
        const found = caller && typeof caller === "object" ? callers.get(caller) : undefined;

        if (!found) {
            throw new HttpError(400, "Give a live route request or a running tool call.");
        }

        if (found.agent && !found.agent.live) {
            throw new HttpError(409, "The tool call ended.");
        }

        return found;
    };

    const opened = () => {
        if (!live) {
            throw new HttpError(409, NOT_LIVE);
        }
    };

    function check(name: string, row: DataRow): DataRow {
        const { fields } = schemaOf(name);

        for (const key of Object.keys(row)) {
            if (!(key in fields)) {
                throw new HttpError(400, `${name}: no field "${key}".`);
            }
        }

        for (const [key, field] of Object.entries(fields)) {
            const value = row[key];

            if (value === undefined && optional(field)) {
                continue;
            }

            if (!fits(scalar(field), value)) {
                throw new HttpError(400, `${name}.${key} is ${scalar(field)}.`);
            }
        }

        return structuredClone(row);
    }

    function tell(name: string, put: DataRow[], removed: string[]): void {
        const delta = schemaOf(name).live === "deltas";

        for (const listener of watchers.get(name) ?? []) {
            listener(delta ? { type: "delta", put, removed } : { type: "changed" });
        }
    }

    function select(name: string, query: DataQuery = {}): DataPage {
        let found = [...tableRows(name).values()].filter((row) =>
            Object.entries(query.where ?? {}).every(([key, value]) => row[key] === value),
        );

        for (const order of [...(query.orderBy ?? [])].reverse()) {
            const field = order.replace(/^-/, "");
            const sign = order.startsWith("-") ? -1 : 1;

            found = found.sort((a, b) => sign * compare(a[field], b[field]));
        }

        const start = query.after === undefined ? 0 : Number(query.after);
        const limit = Math.max(1, Math.min(query.limit ?? 100, 1000));
        const page = found.slice(start, start + limit).map((row) => structuredClone(row));

        return start + limit < found.length
            ? { rows: page, after: String(start + limit) }
            : { rows: page };
    }

    type Write =
        | { kind: "put"; table: string; row: DataRow }
        | { kind: "delete"; table: string; key: string }
        | { kind: "summary"; type: string; id: string; summary: Readonly<Record<string, unknown>> };

    function apply(writes: readonly Write[]): void {
        const changed = new Map<string, { put: DataRow[]; removed: string[] }>();
        const note = (table: string) =>
            changed.get(table) ?? changed.set(table, { put: [], removed: [] }).get(table)!;

        for (const write of writes) {
            if (write.kind === "put") {
                tableRows(write.table).set(keyOf(write.table, write.row), write.row);
                note(write.table).put.push(write.row);
            } else if (write.kind === "delete") {
                tableRows(write.table).delete(write.key);
                note(write.table).removed.push(write.key);
            } else {
                const knot = knots.get(write.id)!;

                knot.envelope = {
                    ...knot.envelope,
                    summary: { ...knot.envelope.summary, ...write.summary } as KnotSummary,
                    updatedAt: Date.now(),
                    revision: knot.envelope.revision + 1,
                };
            }
        }

        for (const [table, { put, removed }] of changed) {
            tell(table, put, removed);
        }
    }

    /** A job queries only on an index: its `where` fields first, then its `orderBy` fields (as the server). */
    function indexed(name: string, query: DataQuery = {}): void {
        const schema = schemaOf(name);
        const where = Object.keys(query.where ?? {});
        const order = (query.orderBy ?? []).map((field) => field.replace(/^-/, ""));
        const key = tiers.get(name) === "records" ? ["id"] : (schema.key ?? ["id"]);
        const served = [key, ...Object.values(schema.indexes ?? {})].some((fields) => {
            const head = fields.slice(0, where.length);

            return (
                head.length === where.length &&
                where.every((field) => head.includes(field)) &&
                order.every((field, at) => fields[where.length + at] === field)
            );
        });

        if (!served) {
            throw new HttpError(400, `A job queries ${name} only on an index.`);
        }
    }

    function collect(job: boolean): { tx: DataJobWrites; writes: Write[] } {
        const writes: Write[] = [];

        const name = (table: DataTable) => {
            schemaOf(table.name);

            if (job && grantOrRef(table.name)) {
                throw new HttpError(
                    400,
                    `A job cannot write ${table.name}: it has row grants or references.`,
                );
            }

            return table.name;
        };

        const tx: DataWrites & Partial<DataJobWrites> = {
            put: (table, row) => {
                const at = name(table as DataTable);

                writes.push({ kind: "put", table: at, row: check(at, row) });
            },
            delete: (table, key) => {
                const at = name(table);

                writes.push({ kind: "delete", table: at, key: keyOf(at, key) });
            },
            knot: (type) => ({
                summary: (id, summary) => {
                    const typeId = typeof type === "string" ? qualified(type) : type.type;
                    const knot = knots.get(id);

                    if (!types.has(typeId) || knot?.envelope.type !== typeId) {
                        throw new HttpError(400, "Only a knot of a type of this module.");
                    }

                    writes.push({ kind: "summary", type: typeId, id, summary });
                },
            }),
        };

        // A job reads the tables that it may write, with no caller.
        if (job) {
            tx.get = async (table, key) => {
                const row = tableRows(name(table as DataTable)).get(keyOf(table.name, key));

                return row === undefined ? undefined : (structuredClone(row) as never);
            };

            tx.query = async (table, query) => {
                indexed(name(table as DataTable), query as DataQuery);

                return select(table.name, query as DataQuery) as never;
            };
        }

        return { tx: tx as DataJobWrites, writes };
    }

    function mixed(writes: readonly Write[]): boolean {
        const tables = new Set(writes.flatMap((write) => ("table" in write ? [write.table] : [])));
        const guarded = [...tables].some(grantOrRef);
        const store = [...tables].some((table) => tiers.get(table) === "store");

        return guarded && store;
    }

    function table<R extends DataRow>(name: string): DataTable<R> {
        schemaOf(name);

        const handle: DataTable<R> = {
            name,
            get: async (caller, key) => {
                opened();
                callerOf(caller);

                const row = tableRows(name).get(keyOf(name, key));

                return row === undefined ? undefined : (structuredClone(row) as R);
            },
            query: async (caller, query) => {
                opened();
                callerOf(caller);

                return select(name, query as DataQuery) as DataPage<R>;
            },
            put: async (caller, row) => {
                opened();
                callerOf(caller);
                apply([{ kind: "put", table: name, row: check(name, row) }]);

                return { outcome: "applied", key: randomUUID() };
            },
            delete: async (caller, key) => {
                opened();
                callerOf(caller);
                apply([{ kind: "delete", table: name, key: keyOf(name, key) }]);

                return { outcome: "applied", key: randomUUID() };
            },
            watch: (_query, listener) => {
                const set = watchers.get(name) ?? watchers.set(name, new Set()).get(name)!;
                const each = listener as (event: DataWatchEvent) => void;

                set.add(each);

                return () => set.delete(each);
            },
        };

        return handle;
    }

    const data = {
        table,
        async transaction(caller: DataCaller, fn: (tx: DataWrites) => unknown) {
            opened();
            callerOf(caller);

            const { tx, writes } = collect(false);

            await fn(tx);

            if (mixed(writes)) {
                throw new HttpError(
                    400,
                    "A transaction cannot mix a table with row grants or references and a store table.",
                );
            }

            apply(writes);

            return { outcome: "applied", key: randomUUID() } satisfies DataResult;
        },
        async job(key: string | undefined, fn: (tx: DataJobWrites) => unknown) {
            opened();

            const used = key === undefined ? undefined : keys.get(key);

            if (used) {
                return used;
            }

            const { tx, writes } = collect(true);

            await fn(tx);
            apply(writes);

            const result: DataResult = { outcome: "applied", key: key ?? randomUUID() };

            keys.set(result.key, result);

            return result;
        },
        onReady(fn: () => unknown) {
            readies.push(fn);
        },
    };

    // ─── Knots ────────────────────────────────────────────────────────────────────────────────────────────────────

    const qualified = (name: string) => (name.includes(".") ? name : `${module}.${name}`);

    function placeRole(placeId: string | undefined, person: string): KnotRole {
        let best: KnotRole = "none";

        for (let at = placeId; at !== undefined; at = places.get(at)?.parent) {
            const role = places.get(at)?.grants.get(person) ?? "none";

            best = rank(role) > rank(best) ? role : best;
        }

        return best;
    }

    function personRole(knot: StoredKnot, person: string): KnotRole {
        if (people.get(person)?.role === "owner" || knot.envelope.ownerId === person) {
            return "admin";
        }

        const direct = knot.grants.get(person) ?? "none";
        const placed = placeRole(knot.envelope.placeId, person);

        return rank(direct) > rank(placed) ? direct : placed;
    }

    function access(knot: StoredKnot, caller: Caller) {
        const principal = caller.agent ? "agents" : "people";
        const role = caller.agent
            ? lowest(caller.agent.people.map((person) => personRole(knot, person)))
            : personRole(knot, caller.person.id);
        const spec = types.get(knot.envelope.type);
        const capabilities = Object.entries(spec?.capabilities ?? {})
            .filter(
                ([, capability]) =>
                    rank(role) >= rank(capability.atLeast) &&
                    (capability.for ?? "all") !== (principal === "agents" ? "people" : "agents"),
            )
            .map(([name]) => name)
            .sort();

        return { role, capabilities, principal } as const;
    }

    function view(knot: StoredKnot, caller: Caller): KnotEnvelope {
        const { role, capabilities } = access(knot, caller);

        if (role === "none") {
            throw new HttpError(404, "No such knot.");
        }

        return {
            ...structuredClone(knot.envelope),
            access: { role, capabilities, via: "test" },
            available: true,
        };
    }

    const knotOf = (id: string) => {
        const knot = knots.get(id);

        if (!knot) {
            throw new HttpError(404, "No such knot.");
        }

        return knot;
    };

    const knotsApi = {
        async create(caller: DataCaller, input: KnotCreate) {
            const who = callerOf(caller);
            const spec = types.get(input.type);

            if (!spec) {
                throw new HttpError(400, `No knot type ${input.type}.`);
            }

            const may = who.agent
                ? lowest(who.agent.people.map((person) => placeRoleOrOwner(input.placeId, person)))
                : placeRoleOrOwner(input.placeId, who.person.id);

            if (rank(may) < rank(spec.make?.atLeast ?? "editor")) {
                throw new HttpError(403, "Your role here does not allow that.");
            }

            const now = Date.now();
            const knot: StoredKnot = {
                envelope: {
                    id: `knt_${randomUUID()}`,
                    type: input.type,
                    schemaVersion: spec.schemaVersion,
                    name: input.name,
                    ...(input.description === undefined ? {} : { description: input.description }),
                    ownerId: who.agent ? (who.agent.people[0] ?? OWNER.id) : who.person.id,
                    ...(input.placeId === undefined ? {} : { placeId: input.placeId }),
                    createdAt: now,
                    updatedAt: now,
                    revision: 1,
                    summary: {},
                },
                grants: new Map(),
            };

            knots.set(knot.envelope.id, knot);

            return view(knot, who);
        },
        get: async (caller: DataCaller, id: string) => view(knotOf(id), callerOf(caller)),
        async query(caller: DataCaller, filter: { type?: string; placeId?: string } = {}) {
            const who = callerOf(caller);
            const items = [...knots.values()]
                .filter(
                    (knot) =>
                        (filter.type === undefined || knot.envelope.type === filter.type) &&
                        (filter.placeId === undefined ||
                            knot.envelope.placeId === filter.placeId) &&
                        access(knot, who).role !== "none",
                )
                .map((knot) => view(knot, who));

            return { items, revision: String(items.length) };
        },
        async invoke(caller: DataCaller, id: string, action: string, input?: unknown) {
            const who = callerOf(caller);
            const knot = knotOf(id);
            const envelope = view(knot, who);
            const spec = types.get(knot.envelope.type)?.actions[action] as
                KnotActionSpec | undefined;
            const { role, capabilities, principal } = access(knot, who);

            if (!spec) {
                throw new HttpError(404, `No action ${action}.`);
            }

            if (!capabilities.includes(spec.capability)) {
                throw new HttpError(403, "Your role on this knot does not allow that.");
            }

            return spec.handler(
                {
                    request: caller,
                    principal,
                    actorId: who.person.id,
                    role,
                    capabilities: new Set(capabilities),
                    knot: envelope,
                    updateSummary: async (summary) => {
                        apply([{ kind: "summary", type: knot.envelope.type, id, summary }]);

                        return view(knot, who);
                    },
                },
                input,
            );
        },
        async setGrant(
            caller: DataCaller,
            id: string,
            target: { userId?: string; groupId?: string },
            role: KnotRole,
        ) {
            const who = callerOf(caller);
            const knot = knotOf(id);

            if (who.agent || access(knot, who).role !== "admin") {
                throw new HttpError(403, "Only a manager of the knot can change its grants.");
            }

            if (target.userId === undefined) {
                throw new FeatureUnavailable("pi-pocket/testing group grants");
            }

            if (role === "none") {
                knot.grants.delete(target.userId);
            } else {
                knot.grants.set(target.userId, role);
            }

            return view(knot, who);
        },
        async move(caller: DataCaller, id: string, placeId: string | null) {
            const who = callerOf(caller);
            const knot = knotOf(id);

            if (access(knot, who).role !== "admin") {
                throw new HttpError(403, "Only a manager can move the knot.");
            }

            const { placeId: _, ...rest } = knot.envelope;

            knot.envelope = placeId === null ? rest : { ...rest, placeId };

            return view(knot, who);
        },
        async remove(caller: DataCaller, id: string) {
            const who = callerOf(caller);

            if (access(knotOf(id), who).role !== "admin") {
                throw new HttpError(403, "Only a manager can delete the knot.");
            }

            knots.delete(id);
        },
    };

    function placeRoleOrOwner(placeId: string | undefined, person: string): KnotRole {
        return people.get(person)?.role === "owner" || placeId === undefined
            ? "admin"
            : placeRole(placeId, person);
    }

    // ─── web ──────────────────────────────────────────────────────────────────────────────────────────────────────

    const members: Record<string, unknown> = {
        data,
        knots: knotsApi,
        error: (status: number, message: string) => new HttpError(status, message),
        route(
            method: WebMethod,
            path: string,
            handle: (request: any) => unknown,
            options?: { access?: WebAccess },
        ) {
            routes.push({
                method,
                parts: path.split("/").filter(Boolean),
                handle,
                access: options?.access ?? "owner",
            });
        },
        defineKnotType(spec: KnotTypeSpec) {
            const type = qualified(spec.name);

            types.set(type, spec);

            return {
                type,
                async updateSummary(caller: DataCaller, id: string, summary: KnotSummary) {
                    const who = callerOf(caller);
                    const knot = knotOf(id);

                    if (rank(access(knot, who).role) < rank("participant")) {
                        throw new HttpError(403, "Your role on this knot does not allow that.");
                    }

                    apply([{ kind: "summary", type, id, summary }]);

                    return view(knot, who);
                },
                publish: () => {},
            };
        },
        agentRpc(method: string, handle: (payload: unknown, ctx: unknown) => unknown) {
            rpc.set(method, handle);
        },
        provide(service: object, provided?: { capability: string }) {
            services.set(provided ? `cap:${provided.capability}` : module, service);
        },
        use: (name: string) => services.get(name),
        client: () => {},
        agentFacet: () => {},
        settings: () => {},
        onDispose: () => {},
        native: (name: string) => {
            throw new FeatureUnavailable(`pi-pocket/testing web.native ${name}`);
        },
    };
    const web = new Proxy(members, {
        get(target, key) {
            if (typeof key === "string" && !(key in target)) {
                return () => {
                    throw new FeatureUnavailable(`pi-pocket/testing web.${key}`);
                };
            }

            return target[key as string];
        },
    });

    // ─── Pi's ctx ─────────────────────────────────────────────────────────────────────────────────────────────────

    function agent(options: TestAgentOptions = {}) {
        const requester = options.requester ?? OWNER.id;
        const audience = [...new Set([requester, ...(options.audience ?? [])])];
        const step = options.step ?? "tool";
        const call = { agent: { people: audience, live: true }, person: people.get(requester)! };
        const ref = {
            conversationId: 1,
            taskId: 1,
            callId: randomUUID(),
        } as unknown as ToolCallRef;
        const ownerAlone = () =>
            audience.length === 1 && people.get(audience[0]!)?.role === "owner";

        callers.set(ref, call);

        /** The checks of contract 1, before the read and again before the answer. */
        function admit(name: string): { fields: readonly string[]; read: DataReadSpec } {
            if (step !== "tool") {
                throw new HttpError(
                    403,
                    "ctx.data reads only in the agent entry's own tool calls.",
                );
            }

            if (!call.agent.live) {
                throw new HttpError(409, "The tool call ended.");
            }

            if (!people.has(requester)) {
                throw new HttpError(403, "The person who asked can no longer steer the session.");
            }

            const read = manifest.agent?.reads?.[name];

            if (read === undefined) {
                throw new HttpError(403, `agent.reads does not declare "${name}".`);
            }

            const spec = (Array.isArray(read) ? { fields: read } : read) as {
                readonly fields: readonly string[];
                readonly tools?: readonly string[];
            };
            const tools = spec.tools;

            if (
                tools !== undefined &&
                (options.tool === undefined || !tools.includes(options.tool))
            ) {
                throw new HttpError(403, `The tool ${options.tool} may not read "${name}".`);
            }

            if (dataReadRule(schemaOf(name), read) === "owner-alone" && !ownerAlone()) {
                throw new HttpError(
                    403,
                    `"${name}" has no row grants: Pi reads it only when the owner alone sees the session.`,
                );
            }

            return { fields: spec.fields, read };
        }

        function visible(name: string, read: DataReadSpec, row: DataRow): boolean {
            if (ownerAlone() || dataReadRule(schemaOf(name), read) === "owner-alone") {
                return true;
            }

            const rule = !Array.isArray(read) && "knot" in read ? read.knot : undefined;

            if (rule) {
                const knot = knots.get(String(row[rule.field]));

                return (
                    knot !== undefined && access(knot, call).capabilities.includes(rule.capability)
                );
            }

            const grants = rowGrants.get(`${name} ${keyOf(name, row)}`) ?? new Set();

            return audience.every(
                (person) => people.get(person)?.role === "owner" || grants.has(person),
            );
        }

        const pick = (fields: readonly string[], row: DataRow) =>
            Object.fromEntries(
                fields.flatMap((field) => (field in row ? [[field, row[field]]] : [])),
            );

        return {
            module,
            session: { id: ref.conversationId },
            call: ref,
            end: () => {
                call.agent.live = false;
            },
            knots: {
                get: (id: string) => knotsApi.get(ref, id),
                query: (filter?: { type?: string; placeId?: string }) =>
                    knotsApi.query(ref, filter),
                invoke: (id: string, action: string, input?: unknown) =>
                    knotsApi.invoke(ref, id, action, input),
            },
            data: {
                table: (name: string) => ({
                    async get(key: string | readonly unknown[]) {
                        opened();

                        const { fields, read } = admit(name);
                        const row = tableRows(name).get(keyOf(name, key));
                        const answer =
                            row && visible(name, read, row) ? pick(fields, row) : undefined;

                        admit(name);

                        return answer;
                    },
                    async query(query?: DataQuery) {
                        opened();

                        const { fields, read } = admit(name);
                        const page = select(name, query);
                        const answer = {
                            ...page,
                            rows: page.rows
                                .filter((row) => visible(name, read, row))
                                .map((row) => pick(fields, row)),
                        };

                        admit(name);

                        return answer;
                    },
                }),
            },
            async serverCall(method: string, payload?: unknown) {
                const handle = rpc.get(method);

                if (!handle) {
                    throw new HttpError(404, `No agentRpc handler ${method}.`);
                }

                return handle(payload, {
                    conversationId: ref.conversationId,
                    requesterId: requester,
                    requesterRole: people.get(requester)?.role,
                    call: ref,
                });
            },
            use: (name: string) => services.get(name),
            settings: () => ({}),
            log: () => {},
        };
    }

    // ─── Routes ───────────────────────────────────────────────────────────────────────────────────────────────────

    async function call(
        method: WebMethod,
        path: string,
        {
            as = OWNER.id,
            body = {},
            query = "",
        }: { as?: string; body?: Readonly<Record<string, unknown>>; query?: string } = {},
    ): Promise<TestReply> {
        const person = people.get(as);
        const parts = path.split("/").filter(Boolean);
        const route = routes.find(
            (each) =>
                each.method === method &&
                each.parts.length === parts.length &&
                each.parts.every((part, index) => part.startsWith(":") || part === parts[index]),
        );

        if (!person) {
            return { status: 401, body: { error: "Sign in first." } };
        }

        if (!route) {
            return { status: 404, body: { error: "Not found." } };
        }

        if (
            (route.access === "owner" && person.role !== "owner") ||
            (route.access === "steer" && person.role === "viewer")
        ) {
            return { status: 403, body: { error: "Not allowed." } };
        }

        const request = {
            method,
            path,
            params: Object.fromEntries(
                route.parts.flatMap((part, index) =>
                    part.startsWith(":") ? [[part.slice(1), parts[index]!]] : [],
                ),
            ),
            query: new URLSearchParams(query),
            body,
            user: person,
            signal: new AbortController().signal,
            sessions: () => [],
        };

        callers.set(request, { person });

        try {
            const answer = await route.handle(request);

            return { status: 200, body: answer === undefined ? {} : structuredClone(answer) };
        } catch (error) {
            const status = (error as { status?: unknown }).status;

            if (typeof status !== "number") {
                throw error;
            }

            return { status, body: { error: (error as Error).message } };
        }
    }

    return {
        web,
        get host() {
            return {
                get dataDir() {
                    return (dataDir ??= mkdtempSync(join(tmpdir(), "pocket-testweb-")));
                },
                log: () => {},
            };
        },
        manifest,
        owner: OWNER,
        async ready() {
            live = true;

            for (const ready of readies.splice(0)) {
                await ready();
            }
        },
        person(name, role = "guest") {
            const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${people.size}`;

            people.set(id, { id, name, role });

            return id;
        },
        place(name, grants = {}, parent) {
            const id = randomUUID();

            places.set(id, {
                id,
                name,
                ...(parent === undefined ? {} : { parent }),
                grants: new Map(Object.entries(grants)),
            });

            return id;
        },
        call: call as TestWeb["call"],
        agent,
        grantRow(name, key, person) {
            const at = `${name} ${keyOf(name, key)}`;

            (rowGrants.get(at) ?? rowGrants.set(at, new Set()).get(at)!).add(person);
        },
        rows: (name) => [...tableRows(name).values()].map((row) => structuredClone(row)),
        tier: (name) => {
            schemaOf(name);

            return tiers.get(name)!;
        },
        close() {
            if (dataDir !== undefined) {
                rmSync(dataDir, { recursive: true, force: true });
            }
        },
    };
}
